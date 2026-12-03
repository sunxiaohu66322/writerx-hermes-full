/**
 * Pre-launch self-check C (implementation spec §7「自检 C」).
 *
 * Runs the NEW build's own node.exe on the NEW build's selfcheck\probe.cjs:
 *   <root>\node\node.exe <root>\selfcheck\probe.cjs <root>
 * The probe (shipped as a plain file in the payload, because the payload's
 * node.exe cannot read inside app.asar) loads the native modules and starts
 * Python; exit code 0 within 60 s is a pass, anything else a failure.
 *
 * The child never sees the author's data or secrets: the environment is an
 * allowlist (no tokens, keys, WRITERX_* / DSH_* / ELECTRON_* / NODE_OPTIONS),
 * HOME-like variables, TEMP, DSH_HOME and DSH_AGENTS_HOME point into a fresh
 * temp folder that is also the working directory, and Python is told not to
 * write bytecode into the payload (that would show up as extra files).
 *
 * spawn and fs are injected; this module does not import electron.
 */
import nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SELFCHECK_TIMEOUT_MS = 60_000
export const SELFCHECK_PROBE = path.join('selfcheck', 'probe.cjs')
export const SELFCHECK_NODE = path.join('node', 'node.exe')
const OUTPUT_LIMIT = 4000

// Only what a Windows process needs to start and find system DLLs.
const PASS_THROUGH = new Set([
  'systemroot', 'windir', 'systemdrive', 'comspec', 'pathext', 'path',
  'number_of_processors', 'processor_architecture', 'processor_identifier', 'processor_level', 'processor_revision',
  'os', 'lang', 'lc_all',
])
// Even an allowlisted name never passes when it looks like a credential.
const SECRET_RE = /KEY|TOKEN|PASSWORD|PASSWD|SECRET|CREDENTIAL|COOKIE|AUTH|SESSION/iu

/**
 * The child's environment: allowlisted system variables plus private homes under `scratch`.
 * @param {Record<string, string | undefined>} env the shell's environment
 * @param {string} scratch a fresh temp folder owned by this run
 * @returns {Record<string, string>}
 */
export function selfcheckEnv(env, scratch) {
  const out = {}
  for (const [name, value] of Object.entries(env ?? {})) {
    if (typeof value !== 'string') continue
    if (!PASS_THROUGH.has(name.toLowerCase()) || SECRET_RE.test(name)) continue
    out[name] = value
  }
  const home = path.join(scratch, 'home')
  Object.assign(out, {
    TEMP: path.join(scratch, 'tmp'),
    TMP: path.join(scratch, 'tmp'),
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    DSH_HOME: path.join(scratch, 'dsh-home'),
    DSH_AGENTS_HOME: path.join(scratch, 'agents-home'),
    DSH_TELEMETRY_DISABLED: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    WRITERX_SELFCHECK: '1',
  })
  return out
}

function tail(text) {
  return text.length > OUTPUT_LIMIT ? text.slice(-OUTPUT_LIMIT) : text
}

function isFile(fs, file) {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/**
 * @typedef {{ ok: boolean, code: string | null, exitCode: number | null, signal: string | null,
 *   timedOut: boolean, durationMs: number, output: string }} SelfcheckResult
 *   code: null when ok; SELFCHECK_MISSING, SELFCHECK_SPAWN, SELFCHECK_TIMEOUT, SELFCHECK_ABORTED or SELFCHECK_FAILED otherwise
 */

/** The probe's own report, the last line of its output that is one: { ok, checks: [{ name, ok, ms, error? }] }. */
function probeReport(output) {
  for (const line of String(output ?? '').split(/\r?\n/u).reverse()) {
    const text = line.trim()
    if (!text.startsWith('{')) continue
    try {
      const report = JSON.parse(text)
      if (Array.isArray(report?.checks)) return report
    } catch { /* not the report */ }
  }
  return null
}

/**
 * What a self-check says about the build:
 * - 'pass';
 * - 'fail': the probe ran and one of its checks failed, so the build does not work on this computer;
 * - 'unfinished': nothing is known about the build. The probe or its scratch folder was missing, it could
 *   not start, it was stopped, or it ran out of time (a slow disk, antivirus scanning the new files; the
 *   probe gives up by itself after 50 s, 15 s for each program it starts). Worth another try later.
 * @param {SelfcheckResult} result
 * @returns {'pass' | 'fail' | 'unfinished'}
 */
export function selfcheckVerdict(result) {
  if (result?.ok === true) return 'pass'
  // Killed without an exit status of its own: stopped from outside, not a failed check.
  if (result?.code !== 'SELFCHECK_FAILED' || result.exitCode === null) return 'unfinished'
  const failed = probeReport(result.output)?.checks.filter(check => check?.ok !== true) ?? []
  const outOfTime = check => check?.name === 'timeout' || /\btimed out\b/u.test(String(check?.error ?? ''))
  return failed.length > 0 && failed.every(outOfTime) ? 'unfinished' : 'fail'
}

/**
 * Run the probe of an assembled build. Never throws for anything the build or
 * the machine does; a missing `root` or `spawn` (a caller bug) is a TypeError.
 * @param {object} options
 * @param {string} options.root                the assembled <appDir>\<build>
 * @param {typeof import('node:child_process').spawn} options.spawn
 * @param {Record<string, string | undefined>} [options.env]  the shell's environment (filtered)
 * @param {string} [options.tempDir]           parent of the scratch folder (default os.tmpdir())
 * @param {typeof import('node:fs')} [options.fs]
 * @param {number} [options.timeoutMs]
 * @param {{ setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }} [options.timers]
 * @param {string} [options.platform]
 * @param {() => number} [options.now]
 * @param {string} [options.nodePath]          override of <root>\node\node.exe (tests)
 * @param {string} [options.probePath]         override of <root>\selfcheck\probe.cjs (tests)
 * @param {AbortSignal} [options.signal]       stops the probe (its whole process tree): SELFCHECK_ABORTED
 * @returns {Promise<SelfcheckResult>}
 */
export async function runSelfCheck({
  root, spawn, env = process.env, tempDir = os.tmpdir(), fs = nodeFs, timeoutMs = SELFCHECK_TIMEOUT_MS,
  timers = { setTimeout, clearTimeout }, platform = process.platform, now = Date.now, nodePath, probePath, signal,
} = {}) {
  const started = now()
  const result = (fields) => ({
    ok: false, code: null, exitCode: null, signal: null, timedOut: false, output: '', ...fields, durationMs: Math.max(0, now() - started),
  })
  // A caller bug, not a broken build: the service must not mark anything bad over it.
  if (typeof root !== 'string' || root === '' || typeof spawn !== 'function') throw new TypeError('runSelfCheck: root and spawn are required')
  const node = nodePath ?? path.join(root, SELFCHECK_NODE)
  const probe = probePath ?? path.join(root, SELFCHECK_PROBE)
  if (signal?.aborted) return result({ code: 'SELFCHECK_ABORTED' })
  if (!isFile(fs, node) || !isFile(fs, probe)) {
    return result({ code: 'SELFCHECK_MISSING', output: !isFile(fs, node) ? 'node.exe missing' : 'probe.cjs missing' })
  }

  let scratch
  try {
    scratch = fs.mkdtempSync(path.join(tempDir, 'writerx-selfcheck-'))
    for (const dir of ['tmp', 'home', 'dsh-home', 'agents-home']) fs.mkdirSync(path.join(scratch, dir), { recursive: true })
  } catch (error) {
    return result({ code: 'SELFCHECK_SPAWN', output: `scratch: ${error?.code ?? error?.message ?? error}` })
  }

  try {
    return await new Promise(resolve => {
      let output = ''
      let settled = false
      let timedOut = false
      let child
      const collect = chunk => { output = tail(output + chunk.toString('utf8')) }
      const finish = fields => {
        if (settled) return
        settled = true
        timers.clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        resolve(result({ output, timedOut, ...fields }))
      }
      // The probe starts rg and a pty shell: take the whole tree down, not just node.exe.
      const stop = () => {
        if (platform === 'win32' && Number.isInteger(child?.pid)) {
          try {
            const taskkill = path.join(env?.SystemRoot ?? env?.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'taskkill.exe')
            const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
            killer?.on?.('error', () => {})
          } catch { /* fall back to kill() below */ }
        }
        try { child?.kill() } catch { /* already gone */ }
      }
      const timer = timers.setTimeout(() => {
        timedOut = true
        stop()
        finish({ code: 'SELFCHECK_TIMEOUT' })
      }, timeoutMs)
      // The app is going down (the updater's dispose): the probe must not outlive it.
      const onAbort = () => {
        stop()
        finish({ code: 'SELFCHECK_ABORTED' })
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      try {
        child = spawn(node, [probe, root], {
          cwd: scratch,
          env: selfcheckEnv(env, scratch),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        finish({ code: 'SELFCHECK_SPAWN', output: String(error?.code ?? error?.message ?? error) })
        return
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      child.on('error', error => finish({ code: 'SELFCHECK_SPAWN', output: tail(`${output}\n${error?.code ?? error?.message ?? error}`) }))
      child.on('close', (exitCode, signal) => {
        if (exitCode === 0 && !timedOut) finish({ ok: true, code: null, exitCode, signal: signal ?? null })
        else finish({ code: timedOut ? 'SELFCHECK_TIMEOUT' : 'SELFCHECK_FAILED', exitCode: exitCode ?? null, signal: signal ?? null })
      })
    })
  } finally {
    try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }) } catch { /* temp folder, the OS cleans it */ }
  }
}
