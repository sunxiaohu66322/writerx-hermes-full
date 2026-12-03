/**
 * Runtime-layer updates through the NSIS installer (design §5.4, spec §7 选路第 3 步).
 *
 * The installer cannot be checked file by file before it runs, so it carries
 * its own signature over `writerx-hermes-installer:v1\n<product>\n<build>\n<sha256>\n`
 * (keys.mjs). It is verified when the download finishes, and again on the copy
 * that actually runs (copyInstallerForRun, outside the install folder), so a
 * file swapped in between never runs.
 *
 * How it runs "after the app exits" (restart()):
 * 1. While the app is still alive, a hidden Windows PowerShell "launcher" is
 *    spawned as an ordinary child. Its only job is `Start-Process` of a
 *    second, hidden PowerShell (the "waiter") and to exit. Why two steps
 *    (checked on this machine with Node 24 / libuv): a `detached` spawn gets
 *    DETACHED_PROCESS, and powershell.exe without a console exits 0 without
 *    running its script at all; an ordinary child sits in libuv's
 *    kill-on-job-close job and would die with the app. A grandchild started
 *    by the launcher breaks away from that job silently and has its own
 *    (hidden) console. restart() waits for the launcher to exit 0, so a
 *    failure is known before the app quits.
 * 2. The waiter opens a handle to the app's main process and waits for it to
 *    exit (a handle, not PID polling, so a reused PID cannot fool it). Both
 *    scripts travel as -EncodedCommand (base64 UTF-16LE) and the installer
 *    path in an environment variable, so no quoting can go wrong and the
 *    command lines stay short.
 * 3. The app quits through its normal before-quit cleanup (engine stop).
 * 4. When the process is gone the waiter runs `<installer> /S --updated --force-run`
 *    and ends. NSIS's `--updated` mode waits a moment more and closes any
 *    straggler itself; `--force-run` starts the new version when it is done.
 *    If the app is still running after `waitMs` (quit cancelled), the waiter
 *    gives up instead of letting NSIS kill a live app; the downloaded
 *    installer stays, and the next restart() schedules it again.
 *
 * spawn and fs are injected; this module does not import electron.
 */
import nodeFs from 'node:fs'
import path from 'node:path'
import { MANIFEST_PRODUCT, sha256File } from './manifest.mjs'
import { verifyInstaller } from './keys.mjs'

/** Arguments electron-builder's NSIS installer takes for an unattended update. */
export const INSTALLER_ARGS = Object.freeze(['/S', '--updated', '--force-run'])
/** How long the waiter waits for the app to exit before giving up. */
export const INSTALLER_WAIT_MS = 10 * 60_000
/** The launcher only starts the waiter; it must be done well before the app quits. */
const LAUNCHER_TIMEOUT_MS = 20_000
const INSTALLER_ENV = 'WRITERX_HERMES_INSTALLER'
const WAITER_ENV = 'WRITERX_HERMES_WAITER'
const POWERSHELL_ENV = 'WRITERX_HERMES_POWERSHELL'
const POWERSHELL_ARGS = Object.freeze(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'])
const DROP_ENV_RE = /KEY|TOKEN|PASSWORD|PASSWD|SECRET|CREDENTIAL|COOKIE|AUTH|SESSION|^ELECTRON_|^NODE_OPTIONS$|^DSH_|^WRITERX_/iu
const SHA256_RE = /^[0-9a-f]{64}$/u

/**
 * Where a verified installer waits for restart(): `<downloads>\installer-<build>.exe`.
 * downloadVerified names every package `<sha256>.zip`; an .exe has to keep its
 * extension or Windows would open it with the zip handler.
 * @param {string} downloadsDir
 * @param {number} build
 * @returns {string}
 */
export function installerPath(downloadsDir, build) {
  return path.join(downloadsDir, `installer-${build}.exe`)
}

/**
 * Check an installer on disk: size and sha256 against the version info, then
 * the release signature with the boot's public keys. Never throws.
 * @param {{ file: string, size: number, sha256: string, build: number, sig: string, publicKeys: string[], fs?: typeof import('node:fs') }} input
 * @returns {Promise<{ ok: boolean, code?: 'INSTALLER_MISSING' | 'INSTALLER_HASH' | 'INSTALLER_SIG' }>}
 */
export async function verifyInstallerFile({ file, size, sha256, build, sig, publicKeys, fs = nodeFs } = {}) {
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) return { ok: false, code: 'INSTALLER_HASH' }
  let digest
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return { ok: false, code: 'INSTALLER_MISSING' }
    if (stat.size !== size) return { ok: false, code: 'INSTALLER_HASH' }
    digest = await sha256File(file, { fs })
  } catch {
    return { ok: false, code: 'INSTALLER_MISSING' }
  }
  if (digest.size !== size || digest.hash !== sha256) return { ok: false, code: 'INSTALLER_HASH' }
  // Signed over product + build + hash: a genuine installer of another build or product does not pass.
  if (!verifyInstaller({ product: MANIFEST_PRODUCT, build, sha256 }, sig, publicKeys)) return { ok: false, code: 'INSTALLER_SIG' }
  return { ok: true }
}

/**
 * Move a verified download (`<sha256>.zip` from downloadVerified) to its .exe
 * name and check it again there. A bad file is deleted. Never throws.
 * @param {{ downloaded: string, downloadsDir: string, size: number, sha256: string, build: number, sig: string,
 *   publicKeys: string[], fs?: typeof import('node:fs') }} input
 * @returns {Promise<{ ok: boolean, path?: string, code?: string }>}
 */
export async function prepareInstaller({ downloaded, downloadsDir, size, sha256, build, sig, publicKeys, fs = nodeFs } = {}) {
  const dest = installerPath(downloadsDir, build)
  try {
    if (path.resolve(downloaded) !== path.resolve(dest)) {
      try { fs.rmSync(dest, { force: true }) } catch { /* replaced by the rename below */ }
      fs.renameSync(downloaded, dest)
    }
  } catch (error) {
    return { ok: false, code: error?.code === 'ENOENT' ? 'INSTALLER_MISSING' : 'INSTALLER_IO' }
  }
  const check = await verifyInstallerFile({ file: dest, size, sha256, build, sig, publicKeys, fs })
  if (!check.ok) {
    try { fs.rmSync(dest, { force: true }) } catch { /* cleaned up with the downloads later */ }
    return check
  }
  return { ok: true, path: dest }
}

/**
 * Copy a verified installer out of the install folder before it runs, and check
 * the copy. The installer must not run from `<install>\update\downloads`: NSIS
 * removes the old version's files, and a running exe (and a process's working
 * directory) inside them cannot be deleted. electron-updater runs it from
 * outside the install folder for the same reason. Never throws.
 * @param {{ file: string, tempDir: string, build: number, version: string, size: number, sha256: string, sig: string,
 *   publicKeys: string[], fs?: typeof import('node:fs') }} input
 * @returns {Promise<{ ok: boolean, path?: string, code?: string }>}
 */
export async function copyInstallerForRun({ file, tempDir, build, version, size, sha256, sig, publicKeys, fs = nodeFs } = {}) {
  let dir
  let dest
  try {
    dir = fs.mkdtempSync(path.join(tempDir, `writerx-hermes-setup-${build}-`))
    // An ASCII name: what the author sees if Windows asks about it.
    dest = path.join(dir, `WriterX-Hermes-Setup-${/^[0-9A-Za-z.-]{1,40}$/u.test(String(version)) ? version : build}.exe`)
    fs.copyFileSync(file, dest)
  } catch (error) {
    if (dir) try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* temp folder */ }
    return { ok: false, code: error?.code === 'ENOENT' ? 'INSTALLER_MISSING' : 'INSTALLER_IO' }
  }
  const check = await verifyInstallerFile({ file: dest, size, sha256, build, sig, publicKeys, fs })
  if (!check.ok) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* temp folder */ }
    return check
  }
  return { ok: true, path: dest }
}

/**
 * The PowerShell the waiter runs (see the module comment). Exit 3 means the
 * app was still running after `waitMs` and nothing was started.
 * @param {{ pid: number, waitMs?: number, args?: readonly string[] }} input
 * @returns {string}
 */
export function waiterScript({ pid, waitMs = INSTALLER_WAIT_MS, args = INSTALLER_ARGS } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError('waiterScript: pid must be a positive integer')
  if (!Number.isSafeInteger(waitMs) || waitMs <= 0) throw new TypeError('waiterScript: waitMs must be a positive integer')
  const list = args.map(arg => `'${String(arg).replace(/'/g, "''")}'`).join(',')
  return [
    "$ErrorActionPreference = 'Stop'",
    `try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}) } catch { $p = $null }`,
    `if ($p -ne $null) { if (-not $p.WaitForExit(${waitMs})) { exit 3 } }`,
    `Start-Process -FilePath $env:${INSTALLER_ENV} -ArgumentList ${list}`,
  ].join('\n')
}

/**
 * The PowerShell the launcher runs: start the waiter (its -EncodedCommand is in
 * an environment variable) in a hidden window of its own, then exit.
 * @returns {string}
 */
export function launcherScript() {
  const args = [...POWERSHELL_ARGS, '-EncodedCommand'].map(arg => `'${arg}'`).join(',')
  return `Start-Process -FilePath $env:${POWERSHELL_ENV} -WindowStyle Hidden -ArgumentList ${args},$env:${WAITER_ENV}`
}

/**
 * Start the waiter that launches the installer once `pid` has exited (see the
 * module comment). Call it right before quitting; it resolves once the
 * launcher has handed over to the waiter, or failed to. Never rejects.
 * @param {{ installer: string, pid: number, spawn: typeof import('node:child_process').spawn,
 *   env?: Record<string, string | undefined>, platform?: string, waitMs?: number,
 *   timers?: { setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout } }} input
 * @returns {Promise<{ ok: boolean, code?: 'UNSUPPORTED' | 'SPAWN_FAILED' }>}
 */
export async function scheduleInstallerAfterExit({
  installer, pid, spawn, env = process.env, platform = process.platform, waitMs = INSTALLER_WAIT_MS, timers = { setTimeout, clearTimeout },
} = {}) {
  if (platform !== 'win32') return { ok: false, code: 'UNSUPPORTED' }
  if (typeof installer !== 'string' || installer === '' || typeof spawn !== 'function') return { ok: false, code: 'SPAWN_FAILED' }
  let script
  try {
    script = waiterScript({ pid, waitMs })
  } catch {
    return { ok: false, code: 'SPAWN_FAILED' }
  }
  const childEnv = {}
  for (const [name, value] of Object.entries(env ?? {})) {
    // The installer and the app it relaunches start from the user's normal
    // environment: nothing of ours, and never ELECTRON_RUN_AS_NODE.
    if (typeof value === 'string' && !DROP_ENV_RE.test(name)) childEnv[name] = value
  }
  const systemRoot = env?.SystemRoot ?? env?.SYSTEMROOT ?? 'C:\\Windows'
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  childEnv[INSTALLER_ENV] = installer
  childEnv[POWERSHELL_ENV] = powershell
  childEnv[WAITER_ENV] = Buffer.from(script, 'utf16le').toString('base64')
  let child
  try {
    child = spawn(powershell, [...POWERSHELL_ARGS, '-EncodedCommand', Buffer.from(launcherScript(), 'utf16le').toString('base64')], {
      stdio: 'ignore', windowsHide: true, env: childEnv, cwd: path.dirname(installer),
    })
  } catch {
    return { ok: false, code: 'SPAWN_FAILED' }
  }
  if (typeof child?.once !== 'function') return { ok: false, code: 'SPAWN_FAILED' }
  // The launcher is done once it exits 0: the waiter is running on its own by then.
  const handedOver = await new Promise(resolve => {
    const timer = timers.setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      resolve(false)
    }, LAUNCHER_TIMEOUT_MS)
    child.once('error', () => { timers.clearTimeout(timer); resolve(false) })
    child.once('exit', code => { timers.clearTimeout(timer); resolve(code === 0) })
  })
  child.on('error', () => {})
  return handedOver ? { ok: true } : { ok: false, code: 'SPAWN_FAILED' }
}
