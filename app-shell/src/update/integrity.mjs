/**
 * Install integrity E and self-repair (design §6.1 E, §6.2).
 *
 * - quick: every file of the running build's signed manifest exists with the
 *   listed size (≈27k stats, run after the window shows);
 * - full: every file is also hashed (on demand from 自检, and weekly);
 * - repair: missing or wrong files are fetched again, in this order:
 *   1. the running build's own delta package (a few MB), when it carries them;
 *   2. the running build's full ZIP through HTTP Range requests, reading only
 *      the ZIP directory and the damaged entries;
 *   3. the whole full ZIP, when the link host ignores Range; it is deleted
 *      afterwards.
 *   Each file is written to a temporary sibling and renamed over the damaged
 *   one (zip-read's extractEntry, which retries antivirus locks) only after
 *   its size and sha256 match the signed manifest. Hard-linked twins in other
 *   build folders are never written through. app.asar is never touched while
 *   the app runs: when it is the damaged file the result asks for a reinstall.
 *
 * fs and fetch are injected (original-fs and createRequestFetch(net.request)
 * inside Electron). This module does not import electron.
 */
import nodeFs from 'node:fs'
import path from 'node:path'
import { MANIFEST_FILE, MANIFEST_SIG_FILE, checkInstall, parseManifest, verifyManifestSignature } from './manifest.mjs'
import { openZip, openZipFile } from './zip-read.mjs'
import { downloadVerified, isAllowedDownloadUrl } from './download.mjs'
import { PACKAGE_FILES_PREFIX, fullZipPrefix } from './assemble.mjs'

/** The running build's main archive: replaced only by an installer or a new build. */
export const PROTECTED_FILE = 'app.asar'
/** A delta larger than this is not worth fetching just to repair a few files. */
export const REPAIR_DELTA_MAX_BYTES = 64 * 1024 * 1024
const REMOTE_CHUNK = 1024 * 1024

// node:fs is only a safe default outside Electron; there, the patched fs would treat app.asar as a folder.
function resolveFs(fs) {
  if (fs) return fs
  if (process.versions.electron) throw new TypeError('Inject original-fs as `fs` when running inside Electron')
  return nodeFs
}

function remoteError(code, message, extra) {
  return Object.assign(new Error(message), { code, remote: true }, extra)
}

function cancelBody(response) {
  try { response?.body?.cancel?.().catch(() => {}) } catch { /* already closed */ }
}

/**
 * Read and verify the running build's manifest. Never throws.
 * @param {{ root: string, publicKeys: string[], fs?: typeof import('node:fs') }} input
 * @returns {{ ok: true, manifest: object, bytes: Buffer } | { ok: false, code: string }}
 */
export function readRunningManifest({ root, publicKeys, fs: injected }) {
  const fs = resolveFs(injected)
  let bytes
  let sig
  try {
    bytes = fs.readFileSync(path.join(root, MANIFEST_FILE))
    sig = fs.readFileSync(path.join(root, MANIFEST_SIG_FILE), 'latin1')
  } catch {
    return { ok: false, code: 'MANIFEST_MISSING' }
  }
  if (!verifyManifestSignature(bytes, sig, publicKeys)) return { ok: false, code: 'MANIFEST_SIGNATURE' }
  try {
    return { ok: true, manifest: parseManifest(bytes), bytes }
  } catch {
    return { ok: false, code: 'MANIFEST_INVALID' }
  }
}

/**
 * @typedef {{ ok: boolean, mode: 'quick' | 'full', checked: number, missing: string[], wrong: string[], extra: string[],
 *   asarBad: boolean, code?: string }} IntegrityResult
 *   ok: nothing missing or wrong (extra files are reported, not counted: Python and antivirus leave some)
 */

/**
 * Compare the running build with its manifest. Never throws.
 * @param {{ root: string, manifest: object, mode?: 'quick' | 'full', fs?: typeof import('node:fs'), onProgress?: Function }} input
 * @returns {Promise<IntegrityResult>}
 */
export async function checkRunning({ root, manifest, mode = 'quick', fs: injected, onProgress }) {
  const fs = resolveFs(injected)
  try {
    const result = await checkInstall(root, manifest, { mode, fs, onProgress })
    const wrong = [...result.wrongSize, ...result.wrongHash]
    return {
      ok: result.missing.length === 0 && wrong.length === 0,
      mode,
      checked: manifest.files.length,
      missing: result.missing,
      wrong,
      extra: result.extra,
      asarBad: result.missing.includes(PROTECTED_FILE) || wrong.includes(PROTECTED_FILE),
    }
  } catch (error) {
    // A link inside the payload: repairing through it could write outside, so report and stop.
    return { ok: false, mode, checked: 0, missing: [], wrong: [], extra: [], asarBad: false, code: error?.code ?? 'CHECK_FAILED' }
  }
}

/**
 * Whether the link host answers Range requests for this file. Never throws.
 * @param {{ url: string, size: number, fetchImpl: Function, allowLoopbackHttp?: boolean, signal?: AbortSignal }} input
 * @returns {Promise<{ ok: boolean, range: boolean, code?: string }>}
 */
export async function probeRange({ url, size, fetchImpl, allowLoopbackHttp = false, signal }) {
  if (!isAllowedDownloadUrl(url, { allowLoopbackHttp })) return { ok: false, range: false, code: 'INSECURE_URL' }
  let response
  try {
    response = await fetchImpl(url, { method: 'GET', headers: { range: 'bytes=0-0' }, redirect: 'follow', cache: 'no-store', signal })
  } catch {
    return { ok: false, range: false, code: signal?.aborted ? 'ABORTED' : 'NETWORK' }
  }
  cancelBody(response)
  if (typeof response?.url !== 'string' || !isAllowedDownloadUrl(response.url, { allowLoopbackHttp })) return { ok: false, range: false, code: 'INSECURE_URL' }
  if ([403, 404, 410].includes(response.status)) return { ok: false, range: false, code: 'LINK_DEAD' }
  if (response.status === 200) return { ok: true, range: false }
  if (response.status !== 206) return { ok: false, range: false, code: 'HTTP_ERROR' }
  const match = /^\s*bytes\s+0-0\/(\d+)\s*$/iu.exec(response.headers.get('content-range') ?? '')
  if (!match || Number(match[1]) !== size) return { ok: false, range: false, code: 'SIZE_MISMATCH' }
  return { ok: true, range: true }
}

async function readBody(response, length) {
  const chunks = []
  let total = 0
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > length) {
      reader.cancel().catch(() => {})
      throw remoteError('RANGE_MISMATCH', '外链返回的字节数不对')
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
  }
  return Buffer.concat(chunks, total)
}

/**
 * Open a remote ZIP through Range requests: only the directory and the
 * entries actually read are transferred. Transport problems surface as
 * errors with `remote: true`.
 * @param {{ url: string, size: number, fetchImpl: Function, allowLoopbackHttp?: boolean, signal?: AbortSignal, chunkSize?: number }} input
 * @returns {Promise<import('./zip-read.mjs').Zip>}
 */
export function openRemoteZip({ url, size, fetchImpl, allowLoopbackHttp = false, signal, chunkSize = REMOTE_CHUNK }) {
  const readAt = async (offset, length) => {
    const end = offset + length - 1
    let response
    try {
      response = await fetchImpl(url, { method: 'GET', headers: { range: `bytes=${offset}-${end}` }, redirect: 'follow', cache: 'no-store', signal })
    } catch (error) {
      throw remoteError(signal?.aborted ? 'ABORTED' : 'NETWORK', '读取外链时网络中断', { cause: error })
    }
    if (typeof response?.url !== 'string' || !isAllowedDownloadUrl(response.url, { allowLoopbackHttp })) {
      cancelBody(response)
      throw remoteError('INSECURE_URL', '外链地址不安全')
    }
    if ([403, 404, 410].includes(response.status)) {
      cancelBody(response)
      throw remoteError('LINK_DEAD', '外链已失效')
    }
    const range = /^\s*bytes\s+(\d+)-(\d+)\/(\d+)\s*$/iu.exec(response.headers.get('content-range') ?? '')
    if (response.status !== 206 || !range || Number(range[1]) !== offset || Number(range[2]) !== end || Number(range[3]) !== size) {
      cancelBody(response)
      throw remoteError('RANGE_MISMATCH', '外链不按要求分段返回')
    }
    try {
      return await readBody(response, length)
    } catch (error) {
      if (error?.remote) throw error
      throw remoteError(signal?.aborted ? 'ABORTED' : 'NETWORK', '读取外链时网络中断', { cause: error })
    }
  }
  return openZip({ size, readAt, chunkSize })
}

// Every folder between the build root and the file must be a real folder: never write through a junction.
function linkedParent(fs, root, p) {
  const parts = p.split('/')
  let dir = root
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part)
    let stat
    try {
      stat = fs.lstatSync(dir)
    } catch {
      return false // missing folders are created fresh by the extraction
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return true
  }
  return false
}

/**
 * @typedef {{ ok: boolean, repaired: string[], failed: { p: string, code: string }[], reinstall: boolean,
 *   sources: string[], code?: string }} RepairResult
 *   sources: which of delta / range / full were used; reinstall: app.asar is damaged or no source is left
 */

/**
 * Fetch the given files of the running build again (see the module comment). Never throws.
 * @param {object} input
 * @param {string} input.root              the running build folder
 * @param {number} input.build
 * @param {object} input.manifest          its verified manifest
 * @param {Buffer} input.manifestBytes     its exact bytes (to recognise packages of the same build)
 * @param {string[]} input.files           paths to repair (missing + wrong)
 * @param {{ delta?: { url: string, size: number, sha256: string } | null, full: { url: string, size: number, sha256: string } } | null} input.release
 *   the version-info entry of THIS build (release.json), or null when unknown
 * @param {Function} input.fetchImpl
 * @param {string} input.downloadsDir
 * @param {typeof import('node:fs')} [input.fs]
 * @param {boolean} [input.allowLoopbackHttp]
 * @param {AbortSignal} [input.signal]
 * @returns {Promise<RepairResult>}
 */
export async function repairRunning({
  root, build, manifest, manifestBytes, files, release, fetchImpl, downloadsDir, fs: injected, allowLoopbackHttp = false, signal,
}) {
  const fs = resolveFs(injected)
  const result = { ok: false, repaired: [], failed: [], reinstall: false, sources: [] }
  const listed = new Map(manifest.files.map(entry => [entry.p, entry]))
  const remaining = new Set()
  for (const p of new Set(files ?? [])) {
    if (p === PROTECTED_FILE) {
      result.reinstall = true
      result.failed.push({ p, code: 'ASAR_IN_USE' })
    } else if (!listed.has(p)) {
      result.failed.push({ p, code: 'NOT_LISTED' })
    } else if (linkedParent(fs, root, p)) {
      result.failed.push({ p, code: 'LINKED' })
    } else {
      remaining.add(p)
    }
  }
  const finish = code => {
    for (const p of remaining) result.failed.push({ p, code: code ?? 'NO_SOURCE' })
    remaining.clear()
    if (code) result.code = code
    result.ok = result.failed.length === 0
    return result
  }
  if (remaining.size === 0) return finish(null)
  if (!release?.full) {
    result.reinstall = true
    return finish('NO_RELEASE')
  }

  // Extract what this zip has; a bad entry leaves the file for the next source, a
  // write that cannot land (file in use, disk full) fails the file for good.
  // The package must carry THIS build: its manifest.json (at `manifestName`) equal to ours byte for byte.
  const place = async (zip, prefix, label, manifestName) => {
    const manifestEntry = zip.entries.get(manifestName)
    if (!manifestEntry || !(await zip.readEntry(manifestEntry)).equals(manifestBytes)) return false
    let used = false
    for (const p of [...remaining]) {
      if (signal?.aborted) throw remoteError('ABORTED', '已取消')
      const { s, h } = listed.get(p)
      const entry = zip.entries.get(`${prefix}${p}`)
      if (!entry || entry.size !== s) continue
      try {
        await zip.extractEntry(entry, path.join(root, ...p.split('/')), { fs, expectedSize: s, expectedSha256: h })
        remaining.delete(p)
        result.repaired.push(p)
        used = true
      } catch (error) {
        if (error?.remote) throw error
        if (typeof error?.code === 'string' && error.code.startsWith('ZIP_')) continue
        remaining.delete(p)
        result.failed.push({ p, code: error?.code ?? 'EIO' })
      }
    }
    if (used) result.sources.push(label)
    return used
  }
  let lastCode = null

  // 1. The delta of this very build: its manifest.json must be ours byte for byte.
  const delta = release.delta
  if (delta && delta.size <= REPAIR_DELTA_MAX_BYTES) {
    let zip = null
    let file = null
    try {
      ;({ path: file } = await downloadVerified({ ...delta, dir: downloadsDir, fetch: fetchImpl, fs, signal, allowLoopbackHttp }))
      zip = await openZipFile(file, { fs })
      // In a delta the payload sits under files/, its manifest at the top.
      await place(zip, PACKAGE_FILES_PREFIX, 'delta', MANIFEST_FILE)
    } catch (error) {
      lastCode = error?.code ?? 'EIO'
    } finally {
      await zip?.close().catch(() => {})
      if (file) try { fs.rmSync(file, { force: true }) } catch { /* cleaned with downloads */ }
    }
    if (remaining.size === 0) return finish(null)
  }

  const full = release.full
  const prefix = fullZipPrefix(build)
  // 2. Range: only the directory and the damaged entries cross the network.
  const probe = await probeRange({ url: full.url, size: full.size, fetchImpl, allowLoopbackHttp, signal })
  if (!probe.ok) {
    lastCode = probe.code
    if (probe.code === 'LINK_DEAD') result.reinstall = true
    return finish(probe.code)
  }
  if (probe.range) {
    let zip = null
    try {
      zip = await openRemoteZip({ url: full.url, size: full.size, fetchImpl, allowLoopbackHttp, signal })
      await place(zip, prefix, 'range', `${prefix}${MANIFEST_FILE}`)
    } catch (error) {
      lastCode = error?.code ?? 'NETWORK'
      if (lastCode === 'LINK_DEAD') {
        result.reinstall = true
        return finish('LINK_DEAD')
      }
    } finally {
      await zip?.close().catch(() => {})
    }
    if (remaining.size === 0) return finish(null)
  }

  // 3. No Range (or Range broke off): the whole ZIP, then delete it.
  let file = null
  let zip = null
  try {
    ;({ path: file } = await downloadVerified({ ...full, dir: downloadsDir, fetch: fetchImpl, fs, signal, allowLoopbackHttp }))
    zip = await openZipFile(file, { fs })
    await place(zip, prefix, 'full', `${prefix}${MANIFEST_FILE}`)
  } catch (error) {
    lastCode = error?.code ?? 'EIO'
    if (lastCode === 'LINK_DEAD') result.reinstall = true
  } finally {
    await zip?.close().catch(() => {})
    if (file) try { fs.rmSync(file, { force: true }) } catch { /* cleaned with downloads */ }
  }
  return finish(remaining.size === 0 ? null : lastCode ?? 'NO_SOURCE')
}
