/**
 * Keep the per-user uninstall entry in step with the running version
 * (design §5.3 step 10): after a healthy switch, Settings → Apps should say
 * 1.1.2, not the version the installer once wrote.
 *
 * Only electron-builder's per-user entry is touched:
 *   HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\5c411f5e-78e0-5715-82ee-b4457a5973d0
 * (the GUID is UUID v5 of appId cn.writerx.hermes). It is updated only when
 * HKCU\Software\<GUID>\InstallLocation is this very install root, so a second
 * copy (portable, or one unpacked elsewhere) never rewrites the entry of the
 * installed one. Per-machine (HKLM) installs and portable copies are skipped.
 *
 * Values are read with `reg export`, which writes UTF-16 (non-ASCII install
 * paths survive, unlike `reg query` output in the console code page), and
 * written with `reg add`. The runner is injectable; nothing here throws.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const APP_GUID = '5c411f5e-78e0-5715-82ee-b4457a5973d0'
export const UNINSTALL_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_GUID}`
export const INSTALL_KEY = `HKCU\\Software\\${APP_GUID}`
export const PRODUCT_NAME = 'WriterX Hermes'
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/u
// electron-builder's default DisplayName: "${productName} ${version}". A customised name is left alone.
const DEFAULT_NAME_RE = /^WriterX Hermes (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/u

/**
 * The REG_SZ values of a `reg export` file (UTF-16 text). Other value types are skipped.
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseRegExport(text) {
  const values = new Map()
  for (const line of String(text ?? '').replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const match = /^"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"\s*$/u.exec(line)
    if (!match) continue
    const unescape = value => value.replace(/\\(.)/gu, '$1')
    values.set(unescape(match[1]), unescape(match[2]))
  }
  return values
}

/**
 * Runs `reg.exe` with the given arguments; resolves with the exit code.
 * @param {string[]} args
 * @returns {Promise<{ code: number }>}
 */
export function defaultRegRunner(args) {
  const regExe = path.join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'reg.exe')
  return new Promise(resolve => {
    execFile(regExe, args, { windowsHide: true, encoding: 'buffer', timeout: 15_000 }, error => {
      if (!error) resolve({ code: 0 })
      else resolve({ code: Number.isInteger(error.code) ? error.code : 1 })
    })
  })
}

async function exportKey({ key, run, fs, tempDir }) {
  const file = path.join(tempDir, `writerx-reg-${process.pid}-${randomBytes(4).toString('hex')}.reg`)
  try {
    const { code } = await run(['export', key, file, '/y'])
    if (code !== 0) return null
    return parseRegExport(fs.readFileSync(file).toString('utf16le'))
  } catch {
    return null
  } finally {
    try { fs.rmSync(file, { force: true }) } catch { /* temp file */ }
  }
}

function samePath(a, b, realpath) {
  const norm = value => {
    let resolved = path.resolve(value)
    try { resolved = realpath(resolved) } catch { /* compare as written */ }
    return resolved.replace(/[\\/]+$/u, '').toLowerCase()
  }
  return norm(a) === norm(b)
}

/**
 * Point the per-user uninstall entry at `version`. Never throws.
 * @param {object} input
 * @param {string} input.version          the product version now running (healthy)
 * @param {string} input.installRoot      __hermesBoot.installRoot
 * @param {boolean} [input.portable]
 * @param {string} [input.platform]
 * @param {(args: string[]) => Promise<{ code: number }>} [input.run]  reg.exe runner
 * @param {typeof import('node:fs')} [input.fs]
 * @param {string} [input.tempDir]
 * @param {(p: string) => string} [input.realpath]
 * @returns {Promise<{ ok: boolean, changed: boolean, reason?: string }>}
 *   reason: platform | portable | bad-version | no-key | other-install | unchanged | write-failed
 */
export async function updateUninstallEntry({
  version, installRoot, portable = false, platform = process.platform, run = defaultRegRunner,
  fs = nodeFs, tempDir = os.tmpdir(), realpath,
} = {}) {
  const skip = reason => ({ ok: true, changed: false, reason })
  if (platform !== 'win32') return skip('platform')
  if (portable) return skip('portable')
  if (typeof version !== 'string' || !VERSION_RE.test(version)) return skip('bad-version')
  if (typeof installRoot !== 'string' || installRoot === '') return skip('other-install')
  const resolveReal = realpath ?? (p => (fs.realpathSync.native ?? fs.realpathSync)(p))

  const install = await exportKey({ key: INSTALL_KEY, run, fs, tempDir })
  if (install === null) return skip('no-key')
  const location = install.get('InstallLocation')
  if (typeof location !== 'string' || location === '' || !samePath(location, installRoot, resolveReal)) return skip('other-install')

  const entry = await exportKey({ key: UNINSTALL_KEY, run, fs, tempDir })
  if (entry === null) return skip('no-key')
  const name = entry.get('DisplayName')
  const wantName = typeof name === 'string' && DEFAULT_NAME_RE.test(name) ? `${PRODUCT_NAME} ${version}` : name
  const writes = []
  if (entry.get('DisplayVersion') !== version) writes.push(['DisplayVersion', version])
  if (typeof wantName === 'string' && wantName !== name) writes.push(['DisplayName', wantName])
  if (writes.length === 0) return skip('unchanged')
  for (const [valueName, value] of writes) {
    let code = 1
    try {
      ({ code } = await run(['add', UNINSTALL_KEY, '/v', valueName, '/t', 'REG_SZ', '/d', value, '/f']))
    } catch {
      code = 1
    }
    if (code !== 0) return { ok: false, changed: false, reason: 'write-failed' }
  }
  return { ok: true, changed: true }
}
