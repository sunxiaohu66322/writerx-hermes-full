/**
 * Assemble a new payload build next to the running one (spec §7「组装」).
 *
 * The new build is laid out in <appDir>\<build>.staging\ from the signed target
 * manifest. Every file is taken from the first source whose bytes hash to the
 * manifest's `h`, in this order:
 *   1. the delta package's files/<p>
 *   2. the bridge package's files/<p>
 *   3. the full ZIP's app/<build>/<p>
 *   4. the running build's directory (hard link, copy when linking is impossible)
 * A source that fails verification for one file is skipped for that file and
 * the next one is tried. Only after a full re-hash of the staging tree against
 * the manifest is it renamed to <appDir>\<build>\.
 *
 * The running install is never written to: zip entries are extracted to fresh
 * names and local files are only read, then linked or copied into staging.
 * Any failure removes the staging tree and leaves the current build as it was.
 *
 * All file operations go through the injected `fs`. Inside Electron that must
 * be `original-fs`: the patched fs treats every *.asar as a directory, so
 * hashing, linking or renaming app.asar would silently go wrong.
 *
 * This module must not import 'electron'.
 */
import nodeFs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { isSafeZipName } from './zip-read.mjs'
import {
  MANIFEST_FILE, MANIFEST_SIG_FILE,
  checkInstall, parseManifest, serializeManifest, sha256File, validateManifest, verifyManifestSignature,
} from './manifest.mjs'

/** Package kinds a zip source can be, in default priority order. */
export const SOURCE_KINDS = Object.freeze(['delta', 'bridge', 'full'])
/** Where delta and bridge packages keep payload files (spec §5). */
export const PACKAGE_FILES_PREFIX = 'files/'
export const STAGING_SUFFIX = '.staging'
export const TRASH_DIR = '.trash'

// Link errors that mean "this volume cannot hard-link at all": switch every
// later file to copying. libuv maps FAT/exFAT's ERROR_INVALID_FUNCTION to EISDIR.
const VOLUME_LINK_CODES = new Set(['EXDEV', 'ENOTSUP', 'EINVAL', 'EISDIR', 'ENOSYS'])
// Permission errors can also be one locked file; copy that file and only give
// up on linking after a few of them.
const PERMISSION_LINK_CODES = new Set(['EPERM', 'EACCES'])
const PERMISSION_LINK_LIMIT = 4
// Antivirus and indexers hold freshly written files open for a moment, which
// makes the directory rename fail with EPERM/EACCES/EBUSY on Windows.
const RENAME_RETRY_MS = [50, 100, 200, 400, 800, 1600]
const SIG_FILE_RE = /^[A-Za-z0-9+/]{86}==\n$/
// Hard links and stats are synchronous; yield regularly so Electron's main
// loop keeps painting during ~27k of them.
const YIELD_EVERY = 64

const yieldToLoop = () => new Promise(resolve => setImmediate(resolve))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const isPositiveInt = value => Number.isSafeInteger(value) && value > 0

// node:fs is only a safe default outside Electron; there, a forgotten injection would read app.asar as a folder.
function resolveFs(fs) {
  if (fs) return fs
  if (process.versions.electron) throw new TypeError('Inject original-fs as `fs` when running inside Electron')
  return nodeFs
}

function assembleError(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra)
}

function abortError() {
  return assembleError('ABORTED', '组装已取消')
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError()
}

function exists(io, file) {
  try {
    io.lstatSync(file)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

/**
 * The zip prefix of a payload inside electron-builder's full ZIP.
 * @param {number} build
 * @returns {string} e.g. 'app/1046/'
 */
export function fullZipPrefix(build) {
  if (!isPositiveInt(build)) throw new TypeError('fullZipPrefix: build must be a positive integer')
  return `app/${build}/`
}

function sourcePrefix(source) {
  const prefix = source.prefix ?? (source.kind === 'full' ? undefined : PACKAGE_FILES_PREFIX)
  // The full ZIP may hold any build's payload; guessing the folder could pair
  // the wrong manifest with the wrong files, so the caller must say which.
  if (prefix === undefined) throw new TypeError('planAssembly: a full source needs `prefix`, e.g. fullZipPrefix(build)')
  if (typeof prefix !== 'string' || (prefix !== '' && (!prefix.endsWith('/') || !isSafeZipName(prefix)))) {
    throw new TypeError(`planAssembly: bad prefix ${JSON.stringify(prefix)}`)
  }
  return prefix
}

function indexFiles(manifest) {
  const map = new Map()
  for (const { p, s, h } of manifest.files) map.set(p, { s, h })
  return map
}

/**
 * What the source's own manifest says about its files.
 * - Map: only files listed there with the target's size and hash may come from it.
 * - null: no filter (a full ZIP without a manifest at the prefix; entries are still hash-checked on extract).
 * Delta and bridge packages without a readable manifest contribute nothing.
 */
async function sourceManifest(source, prefix) {
  if (source.manifest !== undefined) return indexFiles(validateManifest(source.manifest))
  const name = source.kind === 'full' ? `${prefix}${MANIFEST_FILE}` : MANIFEST_FILE
  const entry = source.zip.entries.get(name)
  if (!entry) return source.kind === 'full' ? null : new Map()
  try {
    return indexFiles(parseManifest(await source.zip.readEntry(entry)))
  } catch {
    // A damaged manifest makes the whole package suspect: use none of it.
    return new Map()
  }
}

/**
 * @typedef {{ from: 'delta' | 'bridge' | 'full' | 'local', source: number | null, entry: string | null }} PlanCandidate
 * @typedef {{ p: string, s: number, h: string, from: 'delta' | 'bridge' | 'full' | 'local' | 'missing', candidates: PlanCandidate[] }} PlanEntry
 */

/**
 * Decide where each file of the target manifest comes from.
 *
 * A zip source is a candidate for `p` when the entry `<prefix><p>` exists with
 * size `s` AND the package's own manifest lists `p` with the target's `s`/`h`
 * (delta and bridge must carry a manifest; a full ZIP is filtered by its
 * manifest when it has one at `<prefix>manifest.json`). Bridge files are thus
 * trusted only by hash equality with the target. `local` requires the current
 * build's manifest to list `p` with the same size and hash; the bytes on disk
 * are re-hashed by assembleBuild before they are linked.
 *
 * Priority: delta > bridge > full > local (sources of one kind keep their
 * order). `preferLocal: true` moves local ahead of full, so a full-ZIP update
 * hard-links unchanged files instead of extracting all of them (design §5.3);
 * a local file that turns out damaged still falls through to the full ZIP.
 *
 * @param {object} input
 * @param {object} input.target  parsed, signature-checked target manifest
 * @param {{ kind: 'delta' | 'bridge' | 'full', zip: import('./zip-read.mjs').Zip, prefix?: string, manifest?: object }[]} [input.sources]
 *   prefix defaults to 'files/' for delta/bridge and is required for full;
 *   `manifest` skips reading the package's manifest.json when already parsed
 * @param {{ dir: string, manifest: object } | null} [input.current]  the running build
 * @param {boolean} [input.preferLocal]
 * @returns {Promise<PlanEntry[]>} one entry per target file, in manifest order;
 *   `from` is the first candidate, or 'missing' when there is none
 */
export async function planAssembly({ target, sources = [], current = null, preferLocal = false } = {}) {
  validateManifest(target)
  if (!Array.isArray(sources)) throw new TypeError('planAssembly: sources must be an array')
  const lookups = []
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]
    if (!source || !SOURCE_KINDS.includes(source.kind)) throw new TypeError(`planAssembly: sources[${index}].kind must be delta, bridge or full`)
    if (!source.zip || !(source.zip.entries instanceof Map)) throw new TypeError(`planAssembly: sources[${index}].zip must be an open zip`)
    const prefix = sourcePrefix(source)
    lookups.push({ kind: source.kind, index, zip: source.zip, prefix, known: await sourceManifest(source, prefix) })
  }
  let local = null
  if (current) {
    if (typeof current.dir !== 'string' || current.dir === '') throw new TypeError('planAssembly: current.dir is required')
    local = { kind: 'local', known: indexFiles(validateManifest(current.manifest)) }
  }
  const rank = kind => {
    if (kind === 'local') return preferLocal ? 2.5 : 4
    return SOURCE_KINDS.indexOf(kind) + 1
  }
  // Array.prototype.sort is stable, so sources of one kind keep the caller's order.
  const ordered = [...lookups, ...(local ? [local] : [])].sort((a, b) => rank(a.kind) - rank(b.kind))

  return target.files.map(({ p, s, h }) => {
    const candidates = []
    for (const lookup of ordered) {
      if (lookup.known !== null) {
        const listed = lookup.known.get(p)
        if (!listed || listed.s !== s || listed.h !== h) continue
      }
      if (lookup.kind === 'local') {
        candidates.push({ from: 'local', source: null, entry: null })
        continue
      }
      const name = `${lookup.prefix}${p}`
      const entry = lookup.zip.entries.get(name)
      if (!entry || entry.size !== s) continue
      candidates.push({ from: lookup.kind, source: lookup.index, entry: name })
    }
    return { p, s, h, from: candidates.length > 0 ? candidates[0].from : 'missing', candidates }
  })
}

/**
 * Counts and bytes per source, plus the files nothing can provide.
 * @param {PlanEntry[]} plan
 * @returns {{ total: number, totalBytes: number, counts: Record<string, number>, bytes: Record<string, number>, missing: string[] }}
 */
export function summarizePlan(plan) {
  const counts = { delta: 0, bridge: 0, full: 0, local: 0, missing: 0 }
  const bytes = { delta: 0, bridge: 0, full: 0, local: 0, missing: 0 }
  const missing = []
  let totalBytes = 0
  for (const item of plan) {
    counts[item.from]++
    bytes[item.from] += item.s
    totalBytes += item.s
    if (item.from === 'missing') missing.push(item.p)
  }
  return { total: plan.length, totalBytes, counts, bytes, missing }
}

function sigText(targetSig) {
  if (typeof targetSig === 'string') return targetSig
  if (targetSig instanceof Uint8Array) return Buffer.from(targetSig.buffer, targetSig.byteOffset, targetSig.byteLength).toString('latin1')
  return null
}

function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes
  if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return null
}

function checkPlan(plan, target, sources) {
  if (!Array.isArray(plan) || plan.length !== target.files.length) throw new TypeError('assembleBuild: plan does not match the target manifest')
  for (let i = 0; i < plan.length; i++) {
    const item = plan[i]
    const file = target.files[i]
    if (!item || item.p !== file.p || item.s !== file.s || item.h !== file.h || !Array.isArray(item.candidates)) {
      throw new TypeError(`assembleBuild: plan entry ${i} does not match the target manifest`)
    }
    for (const candidate of item.candidates) {
      if (candidate.from === 'local') continue
      const source = sources[candidate.source]
      if (!source || source.kind !== candidate.from || !source.zip?.entries?.has(candidate.entry)) {
        throw new TypeError(`assembleBuild: plan entry ${i} names a source that was not passed in`)
      }
    }
  }
}

/**
 * Remove a directory tree; when that fails (a hard-linked twin is held open
 * by the running engine, spec §7), park it under <appDir>\.trash\ instead,
 * where the next start's sweep deletes it.
 */
function discardDir(io, dir, appRoot) {
  let stat
  try {
    stat = io.lstatSync(dir)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  // A link in place of the staging folder is removed as a link, never followed.
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    io.unlinkSync(dir)
    return
  }
  try {
    io.rmSync(dir, { recursive: true, force: true })
    return
  } catch {
    // Fall through: renaming still works while a twin of some file is in use.
  }
  const trash = path.join(appRoot, TRASH_DIR)
  io.mkdirSync(trash, { recursive: true })
  const parked = path.join(trash, `${path.basename(dir)}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`)
  io.renameSync(dir, parked)
  try { io.rmSync(parked, { recursive: true, force: true }) } catch { /* left for the start-up trash sweep */ }
}

async function renameWithRetry(io, from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      io.renameSync(from, to)
      return
    } catch (error) {
      const transient = error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY'
      if (!transient || attempt >= RENAME_RETRY_MS.length) throw error
      await sleep(RENAME_RETRY_MS[attempt])
    }
  }
}

function copyFile(io, from, to) {
  const excl = io.constants?.COPYFILE_EXCL ?? 1
  // The async copy keeps the main loop free while node.exe (83 MB) is copied.
  if (typeof io.copyFile !== 'function') {
    io.copyFileSync(from, to, excl)
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => io.copyFile(from, to, excl, error => (error ? reject(error) : resolve())))
}

const isSourceError = error => typeof error?.code === 'string' && error.code.startsWith('ZIP_')

/**
 * @typedef {object} AssembleResult
 * @property {boolean} ok
 * @property {string | null} dir         the finished <appDir>\<build>\ when ok
 * @property {number} linked             files hard-linked from the running build
 * @property {number} copied             files copied from the running build
 * @property {number} extracted          files extracted from packages
 * @property {string[]} missing          files no source can provide (plan), or missing in the final check
 * @property {string[]} mismatched       files every candidate failed to verify, or wrong in the final check
 * @property {string[]} extra            unexpected files found by the final check
 * @property {{ p: string, from: string, code: string }[]} failures  every candidate that was tried and rejected
 * @property {boolean} fallbackToCopy    this volume could not hard-link, so local files were copied (FAT/exFAT, other volume)
 * @property {{ code: string, message: string } | null} error
 */

/**
 * Lay out `build` in <appDir>\<build>.staging\ following `plan`, verify it in
 * full against the target manifest, then rename it to <appDir>\<build>\.
 *
 * - A stale staging folder from an interrupted run is removed first.
 * - Local files are re-hashed (full sha256) before they are linked; linking
 *   falls back to copying, for the rest of the run once the volume refuses links.
 * - Zip entries are extracted with the manifest's size and hash enforced.
 * - manifest.json and manifest.sig are written byte for byte.
 * - checkInstall(full) must report nothing missing, wrong or extra.
 * - The destination must not exist; it is never replaced.
 *
 * Expected failures are returned with `ok: false` and an `error.code`:
 * UPDATE_ASSEMBLE_MISSING (plan has gaps; nothing was written),
 * UPDATE_ASSEMBLE_MISMATCH (no candidate verified for some files),
 * UPDATE_ASSEMBLE_VERIFY (the final check failed), UPDATE_TARGET_EXISTS,
 * UPDATE_SIGNATURE (when `keys` is given and does not verify), ABORTED, or the
 * underlying I/O code. The staging tree is removed on every failure. Bad
 * arguments throw a TypeError.
 *
 * @param {object} input
 * @param {string} input.appDir         <updateHome>\app
 * @param {number} input.build          must equal target.build
 * @param {object} input.target         parsed target manifest
 * @param {Buffer | Uint8Array} input.targetBytes  its exact signed bytes
 * @param {string | Buffer} input.targetSig        manifest.sig content (88 base64 characters + "\n")
 * @param {PlanEntry[]} input.plan      from planAssembly with the same target and sources
 * @param {object[]} [input.sources]    the same array given to planAssembly
 * @param {{ dir: string, manifest: object } | null} [input.current]
 * @param {typeof import('node:fs')} [input.fs]    original-fs inside Electron
 * @param {(progress: { phase: 'assemble' | 'verify', done: number, total: number, bytes: number, totalBytes: number }) => void} [input.onProgress]
 * @param {AbortSignal} [input.signal]
 * @param {'auto' | 'copy'} [input.linkMode]       'copy' never hard-links
 * @param {string[]} [input.keys]       raw public keys; when given the signature is checked first
 * @returns {Promise<AssembleResult>}
 */
export async function assembleBuild({
  appDir, build, target, targetBytes, targetSig, plan, sources = [], current = null,
  fs, onProgress, signal, linkMode = 'auto', keys,
} = {}) {
  const io = resolveFs(fs)
  if (typeof appDir !== 'string' || appDir === '') throw new TypeError('assembleBuild: appDir is required')
  if (!isPositiveInt(build)) throw new TypeError('assembleBuild: build must be a positive integer')
  if (linkMode !== 'auto' && linkMode !== 'copy') throw new TypeError("assembleBuild: linkMode must be 'auto' or 'copy'")
  validateManifest(target)
  if (target.build !== build) throw new TypeError(`assembleBuild: target manifest is build ${target.build}, not ${build}`)
  const bytes = toBuffer(targetBytes)
  // The manifest written into the build must be the one everything was checked against.
  if (!bytes || !serializeManifest(target).equals(bytes)) throw new TypeError('assembleBuild: targetBytes are not the bytes of target')
  const sig = sigText(targetSig)
  if (sig === null || !SIG_FILE_RE.test(sig)) throw new TypeError('assembleBuild: targetSig must be manifest.sig content')
  if (!Array.isArray(sources)) throw new TypeError('assembleBuild: sources must be an array')
  checkPlan(plan, target, sources)
  if (plan.some(item => item.candidates.some(c => c.from === 'local')) && (!current || typeof current.dir !== 'string')) {
    throw new TypeError('assembleBuild: plan uses local files but current.dir is missing')
  }

  const result = {
    ok: false, dir: null, linked: 0, copied: 0, extracted: 0,
    missing: [], mismatched: [], extra: [], failures: [], fallbackToCopy: false, error: null,
  }
  const fail = (code, message) => {
    result.error = { code, message }
    return result
  }
  const report = (phase, done, bytesDone) => {
    if (!onProgress) return
    try {
      const pending = onProgress({ phase, done, total: plan.length, bytes: bytesDone, totalBytes: target.totals.bytes })
      if (pending && typeof pending.catch === 'function') pending.catch(() => {})
    } catch { /* progress display must not break assembly */ }
  }

  if (Array.isArray(keys) && !verifyManifestSignature(bytes, sig, keys)) {
    return fail('UPDATE_SIGNATURE', '新版本清单的签名验不过')
  }
  result.missing = plan.filter(item => item.candidates.length === 0).map(item => item.p)
  // Nothing can fill these; the caller fetches the full ZIP and plans again.
  if (result.missing.length > 0) return fail('UPDATE_ASSEMBLE_MISSING', `有 ${result.missing.length} 个文件找不到来源`)

  const root = path.resolve(appDir)
  const finalDir = path.join(root, String(build))
  const staging = `${finalDir}${STAGING_SUFFIX}`
  const currentDir = current ? path.resolve(current.dir) : null
  let stagingMade = false
  try {
    throwIfAborted(signal)
    if (exists(io, finalDir)) return fail('UPDATE_TARGET_EXISTS', `版本目录 ${build} 已经存在`)
    io.mkdirSync(root, { recursive: true })
    // Left over from a crash or a kill mid-assembly: start again from nothing.
    discardDir(io, staging, root)
    io.mkdirSync(staging)
    stagingMade = true

    const made = new Set([staging])
    const ensureParent = file => {
      const dir = path.dirname(file)
      if (made.has(dir)) return
      io.mkdirSync(dir, { recursive: true })
      made.add(dir)
    }
    let useCopy = linkMode === 'copy'
    let permissionFailures = 0

    const placeLocal = async (item, dest) => {
      const src = path.join(currentDir, ...item.p.split('/'))
      let stat
      try {
        stat = io.lstatSync(src)
      } catch (error) {
        return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'LOCAL_MISSING' : (error.code ?? 'LOCAL_UNREADABLE')
      }
      // A link or folder where the manifest expects a file is never followed.
      if (!stat.isFile()) return 'LOCAL_NOT_FILE'
      if (stat.size !== item.s) return 'LOCAL_SIZE'
      let digest
      try {
        digest = await sha256File(src, { fs: io })
      } catch (error) {
        // Locked or quarantined mid-read: unusable as a source, try the next one.
        return error.code ?? 'LOCAL_UNREADABLE'
      }
      if (digest.size !== item.s || digest.hash !== item.h) return 'LOCAL_HASH'
      if (!useCopy) {
        try {
          io.linkSync(src, dest)
          result.linked++
          return null
        } catch (error) {
          if (VOLUME_LINK_CODES.has(error.code)) {
            useCopy = true
          } else if (PERMISSION_LINK_CODES.has(error.code)) {
            if (++permissionFailures >= PERMISSION_LINK_LIMIT) useCopy = true
          } else if (error.code !== 'EMLINK') {
            // EMLINK: this one file has too many names; copy just it.
            throw error
          }
          // Only a volume-wide refusal counts: the service then keeps a single build on this disk.
          if (useCopy) result.fallbackToCopy = true
        }
      }
      try {
        await copyFile(io, src, dest)
      } catch (error) {
        if (error.code === 'ENOENT') return 'LOCAL_MISSING'
        throw error
      }
      result.copied++
      return null
    }

    let bytesDone = 0
    for (let i = 0; i < plan.length; i++) {
      throwIfAborted(signal)
      const item = plan[i]
      const dest = path.join(staging, ...item.p.split('/'))
      ensureParent(dest)
      let placed = false
      for (const candidate of item.candidates) {
        if (candidate.from === 'local') {
          const problem = await placeLocal(item, dest)
          if (problem === null) {
            placed = true
            break
          }
          result.failures.push({ p: item.p, from: 'local', code: problem })
          continue
        }
        try {
          await sources[candidate.source].zip.extractEntry(candidate.entry, dest, {
            fs: io, expectedSize: item.s, expectedSha256: item.h,
          })
          result.extracted++
          placed = true
          break
        } catch (error) {
          // Disk full or a broken staging folder is fatal; a bad package entry only rules out that source.
          if (!isSourceError(error)) throw error
          result.failures.push({ p: item.p, from: candidate.from, code: error.code })
        }
      }
      if (!placed) result.mismatched.push(item.p)
      bytesDone += item.s
      report('assemble', i + 1, bytesDone)
      if ((i + 1) % YIELD_EVERY === 0) await yieldToLoop()
    }
    if (result.mismatched.length > 0) {
      return fail('UPDATE_ASSEMBLE_MISMATCH', `有 ${result.mismatched.length} 个文件哪里都对不上哈希`)
    }

    io.writeFileSync(path.join(staging, MANIFEST_FILE), bytes, { flag: 'wx' })
    io.writeFileSync(path.join(staging, MANIFEST_SIG_FILE), Buffer.from(sig, 'latin1'), { flag: 'wx' })

    throwIfAborted(signal)
    const check = await checkInstall(staging, target, {
      mode: 'full',
      fs: io,
      onProgress: progress => report('verify', progress.checked, progress.bytes),
    })
    const writtenOk = io.readFileSync(path.join(staging, MANIFEST_FILE)).equals(bytes)
      && io.readFileSync(path.join(staging, MANIFEST_SIG_FILE), 'latin1') === sig
    if (!check.ok || !writtenOk) {
      result.missing = check.missing
      result.mismatched = [...check.wrongSize, ...check.wrongHash]
      result.extra = check.extra
      return fail('UPDATE_ASSEMBLE_VERIFY', '拼好的新版本没通过全量核对')
    }

    throwIfAborted(signal)
    // Checked again right before the rename: never replace a build directory.
    if (exists(io, finalDir)) return fail('UPDATE_TARGET_EXISTS', `版本目录 ${build} 已经存在`)
    await renameWithRetry(io, staging, finalDir)
    stagingMade = false
    result.ok = true
    result.dir = finalDir
    return result
  } catch (error) {
    return fail(error?.code ?? 'UPDATE_ASSEMBLE_FAILED', error?.message ?? String(error))
  } finally {
    if (stagingMade) {
      try { discardDir(io, staging, root) } catch { /* the next run removes it before starting */ }
    }
  }
}
