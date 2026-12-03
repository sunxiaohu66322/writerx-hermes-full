/**
 * Login-gated workbench lifecycle, independent from Electron for race tests.
 * The local DSH server is treated as part of the protected app surface: no
 * confirmed WriterX login/admission means no listener and no app navigation.
 */

export function isHermesAdmitted(status) {
  return status?.ready === true
    && status?.loggedIn === true
    && status?.hermesAccess?.allowed === true
}

function cancelled(error, signal) {
  return signal.aborted || error?.name === 'AbortError' || error?.code === 'ENGINE_START_CANCELLED'
}

export function createAuthenticatedLifecycle({ readStatus, startEngine, stopEngine, showLogin, showApp, onError = () => {} }) {
  let revision = 0
  let queue = Promise.resolve()
  let boot = null
  let running = false
  let desired = false
  let disposed = false

  async function ensureRunning(localRevision) {
    if (running) return
    if (boot !== null) return boot.promise
    const controller = new AbortController()
    const promise = (async () => {
      await startEngine(controller.signal)
      // A newer admitted reconciliation may arrive while the same boot is in
      // flight. Reuse that successful engine; only denial/disposal aborts it.
      if (controller.signal.aborted || disposed || !desired) {
        const error = new Error('engine start cancelled')
        error.code = 'ENGINE_START_CANCELLED'
        throw error
      }
      running = true
    })()
    const flight = { controller, promise }
    boot = flight
    promise.finally(() => { if (boot === flight) boot = null }).catch(() => {})
    return promise
  }

  function reconcile(snapshot) {
    if (disposed) return Promise.resolve()
    const localRevision = ++revision
    if (snapshot !== undefined) {
      desired = isHermesAdmitted(snapshot)
      if (!desired) boot?.controller.abort()
    }
    const current = () => !disposed && localRevision === revision
    /**
     * Stop the engine and show the sign-in page (`reason`: the workbench could not be shown). Resolves
     * whether it is up; a failure has gone to onError, so nothing escapes as a rejection that leaves
     * the window covered by the opening.
     */
    const toLogin = async (status, reason) => {
      desired = false
      try { await stopEngine() } catch (error) { onError(error); return false }
      running = false
      if (!current()) return true
      try {
        await showLogin(status, reason)
        return true
      } catch (error) {
        if (current()) onError(error)
        return false
      }
    }
    const run = async () => {
      if (!current()) return
      const status = snapshot ?? await readStatus()
      if (!current()) return
      if (!isHermesAdmitted(status)) {
        boot?.controller.abort()
        await toLogin(status)
        return
      }
      desired = true
      try {
        await ensureRunning(localRevision)
      } catch (error) {
        if (disposed || localRevision !== revision || cancelled(error, boot?.controller.signal ?? { aborted: false })) return
        if (await toLogin(status)) onError(error)
        return
      }
      if (!current() || !desired) return
      const latest = await readStatus()
      if (!current()) return
      if (!isHermesAdmitted(latest)) {
        await toLogin(latest)
        return
      }
      try {
        await showApp(latest)
      } catch (error) {
        // A workbench that did not load (a failed navigation): back to the sign-in page, which says so.
        if (current()) await toLogin(latest, error)
      }
    }
    const task = queue.then(run, run)
    queue = task.catch(() => {})
    return task
  }

  function engineExited() {
    running = false
    if (!disposed && desired) return reconcile()
    return Promise.resolve()
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    desired = false
    revision += 1
    boot?.controller.abort()
    await stopEngine()
    running = false
  }

  return {
    reconcile,
    engineExited,
    dispose,
    snapshot: () => ({ revision, running, desired, booting: boot !== null, disposed }),
  }
}
