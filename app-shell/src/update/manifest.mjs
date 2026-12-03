/**
 * Signed payload manifest (spec §4): one per build, at app\<build>\manifest.json.
 *
 * The signature covers raw bytes, so every manifest has exactly one byte form:
 * fixed key order, no whitespace, one trailing "\n". parseManifest re-serializes
 * and compares, which also rejects duplicate JSON keys and odd number spellings
 * that JSON.parse would otherwise quietly accept.
 *
 * Filesystem access always goes through the injected `fs`: inside Electron that
 * must be `original-fs`, because the patched fs treats app.asar as a directory.
 */
import crypto from 'node:crypto'
import nodeFs from 'node:fs'
import path from 'node:path'
import { verifyBytes } from './keys.mjs'

export const MANIFEST_SCHEMA = 1
export const MANIFEST_PRODUCT = 'hermes'
export const MANIFEST_FILE = 'manifest.json'
export const MANIFEST_SIG_FILE = 'manifest.sig'

const PLATFORMS = new Set(['win32', 'darwin', 'linux'])
const ARCHES = new Set(['x64', 'arm64', 'ia32'])
const TOP_KEYS = ['schema', 'product', 'platform', 'arch', 'version', 'build', 'runtime', 'createdAt', 'source', 'dataSchemas', 'rollbackBarrier', 'files', 'totals']
const SOURCE_KEYS = ['product', 'harness', 'harnessVersion', 'dirty']
const FILE_KEYS = ['p', 's', 'h']
const TOTAL_KEYS = ['files', 'bytes']
// Required today; further names may appear in later builds without a schema bump.
const REQUIRED_DATA_SCHEMAS = ['sessionFormat', 'storageSqlite']
const VERSION_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(-beta\.(0|[1-9]\d{0,8}))?$/
const RUNTIME_RE = /^[A-Za-z0-9._-]{1,64}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const HARNESS_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/
const DATA_SCHEMA_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024
const MAX_FILES = 1_000_000
const MAX_PATH = 1024
const MAX_SEGMENT = 255
const SIG_FILE_RE = /^[A-Za-z0-9+/]{86}==\n$/
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
// C0 and C1 controls; neither belongs in a shipped file name.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/
// Win32 refuses these in names, so a manifest listing them can never be laid out on disk.
const WINDOWS_INVALID_RE = /[<>"|?*]/
const RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
  ...Array.from({ length: 10 }, (_, i) => `COM${i}`),
  ...Array.from({ length: 10 }, (_, i) => `LPT${i}`),
  'COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³',
])

function invalid(reason) {
  return Object.assign(new Error(`Invalid manifest: ${reason}`), { code: 'UPDATE_MANIFEST_INVALID' })
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
}

function exactKeys(value, keys, where) {
  if (!isPlainObject(value)) throw invalid(`${where} must be an object`)
  const own = Object.keys(value)
  for (const key of own) if (!keys.includes(key)) throw invalid(`${where} has unknown key ${JSON.stringify(key)}`)
  for (const key of keys) if (!Object.prototype.hasOwnProperty.call(value, key)) throw invalid(`${where} is missing ${key}`)
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0
}

/**
 * NTFS compares names through a per-character upcase table. Mapping each code
 * point to its single-character upper case is the closest portable stand-in;
 * multi-character expansions (ß → SS) are left alone, as NTFS does.
 */
function foldCase(text) {
  // Unconditional upper-casing never shrinks a character, so an unchanged length
  // means nothing expanded and the whole-string result already is the per-character one.
  const whole = text.toUpperCase()
  if (whole.length === text.length) return whole
  let out = ''
  for (const ch of text) {
    const upper = ch.toUpperCase()
    out += upper.length === ch.length ? upper : ch
  }
  return out
}

const FOLDED_OWN_FILES = new Set([foldCase(MANIFEST_FILE), foldCase(MANIFEST_SIG_FILE)])

/** True for the manifest's own files at the payload root, as Windows would match them. */
export function isManifestOwnFile(name) {
  return typeof name === 'string' && FOLDED_OWN_FILES.has(foldCase(name))
}

/**
 * Why a manifest path is unusable on Windows, or null when it is fine.
 * Paths are `/`-separated and relative to app\<build>\.
 * @param {unknown} p
 * @returns {string | null}
 */
export function validateRelPath(p) {
  if (typeof p !== 'string') return 'not a string'
  if (p.length === 0) return 'empty path'
  if (p.length > MAX_PATH) return 'path too long'
  if (LONE_SURROGATE_RE.test(p)) return 'unpaired surrogate'
  if (CONTROL_RE.test(p)) return 'control character'
  if (p.includes('\\')) return 'backslash'
  if (p.includes(':')) return 'colon'
  if (WINDOWS_INVALID_RE.test(p)) return 'character not allowed on Windows'
  if (p.startsWith('/')) return 'absolute path'
  for (const segment of p.split('/')) {
    if (segment === '') return 'empty segment'
    if (segment === '.' || segment === '..') return 'dot segment'
    if (segment.endsWith('.') || segment.endsWith(' ')) return 'segment ends with dot or space'
    if (segment.length > MAX_SEGMENT) return 'segment too long'
    // Windows maps "con.txt" and "nul .tar.gz" to the device as well: test the stem.
    const stem = segment.split('.')[0].replace(/ +$/, '')
    if (RESERVED_NAMES.has(foldCase(stem))) return 'reserved device name'
  }
  return null
}

/**
 * Manifest ordering: plain UTF-16 code unit comparison, never localeCompare,
 * so the release machine and every client agree byte for byte.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareManifestPaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function validateFiles(files) {
  if (!Array.isArray(files)) throw invalid('files must be an array')
  if (files.length > MAX_FILES) throw invalid('too many files')
  const foldedFiles = new Set()
  const dirs = new Map()
  let previous = null
  let bytes = 0
  for (let i = 0; i < files.length; i++) {
    const entry = files[i]
    exactKeys(entry, FILE_KEYS, `files[${i}]`)
    const { p, s, h } = entry
    const reason = validateRelPath(p)
    if (reason) throw invalid(`files[${i}].p ${JSON.stringify(p)}: ${reason}`)
    if (!isCount(s)) throw invalid(`files[${i}].s must be a non-negative safe integer`)
    if (typeof h !== 'string' || !SHA256_RE.test(h)) throw invalid(`files[${i}].h must be 64 lowercase hex characters`)
    if (previous !== null && !(previous < p)) throw invalid(`files are not strictly sorted at ${JSON.stringify(p)}`)
    previous = p
    // foldCase keeps the length of every code point, so separators line up in both spellings.
    const folded = foldCase(p)
    if (!p.includes('/') && FOLDED_OWN_FILES.has(folded)) throw invalid(`files lists the manifest's own file ${JSON.stringify(p)}`)
    if (foldedFiles.has(folded)) throw invalid(`case-insensitive duplicate ${JSON.stringify(p)}`)
    foldedFiles.add(folded)
    for (let cut = p.indexOf('/'); cut !== -1; cut = p.indexOf('/', cut + 1)) {
      const key = folded.slice(0, cut)
      const spelling = p.slice(0, cut)
      const known = dirs.get(key)
      if (known === undefined) dirs.set(key, spelling)
      else if (known !== spelling) throw invalid(`directory ${JSON.stringify(spelling)} differs only in case from ${JSON.stringify(known)}`)
    }
    bytes += s
    if (!Number.isSafeInteger(bytes)) throw invalid('total size overflows')
  }
  for (const key of foldedFiles) if (dirs.has(key)) throw invalid(`${JSON.stringify(dirs.get(key))} is both a file and a directory`)
  return bytes
}

/**
 * Full structural check shared by serialize and parse. Throws an Error with
 * code UPDATE_MANIFEST_INVALID; returns the same object when it is valid.
 * @param {object} manifest
 * @returns {object}
 */
export function validateManifest(manifest) {
  exactKeys(manifest, TOP_KEYS, 'manifest')
  const m = manifest
  if (m.schema !== MANIFEST_SCHEMA) throw invalid(`unsupported schema ${JSON.stringify(m.schema)}`)
  if (m.product !== MANIFEST_PRODUCT) throw invalid(`product must be ${MANIFEST_PRODUCT}`)
  if (!PLATFORMS.has(m.platform)) throw invalid('unknown platform')
  if (!ARCHES.has(m.arch)) throw invalid('unknown arch')
  if (typeof m.version !== 'string' || !VERSION_RE.test(m.version)) throw invalid('version must be x.y.z or x.y.z-beta.N')
  if (!Number.isSafeInteger(m.build) || m.build <= 0) throw invalid('build must be a positive integer')
  if (typeof m.runtime !== 'string' || !RUNTIME_RE.test(m.runtime)) throw invalid('bad runtime id')
  if (typeof m.createdAt !== 'string' || !ISO_RE.test(m.createdAt) || Number.isNaN(Date.parse(m.createdAt)) || new Date(m.createdAt).toISOString() !== m.createdAt) throw invalid('createdAt must be an ISO UTC timestamp with milliseconds')
  exactKeys(m.source, SOURCE_KEYS, 'source')
  if (typeof m.source.product !== 'string' || !COMMIT_RE.test(m.source.product)) throw invalid('source.product must be a 40-character commit')
  if (typeof m.source.harness !== 'string' || !COMMIT_RE.test(m.source.harness)) throw invalid('source.harness must be a 40-character commit')
  if (typeof m.source.harnessVersion !== 'string' || !HARNESS_VERSION_RE.test(m.source.harnessVersion)) throw invalid('bad source.harnessVersion')
  if (typeof m.source.dirty !== 'boolean') throw invalid('source.dirty must be boolean')
  if (!isPlainObject(m.dataSchemas)) throw invalid('dataSchemas must be an object')
  const schemaNames = Object.keys(m.dataSchemas)
  if (schemaNames.length > 64) throw invalid('too many dataSchemas')
  for (const name of schemaNames) {
    if (!DATA_SCHEMA_NAME_RE.test(name)) throw invalid(`bad dataSchemas name ${JSON.stringify(name)}`)
    if (!isCount(m.dataSchemas[name])) throw invalid(`dataSchemas.${name} must be a non-negative integer`)
  }
  for (const name of REQUIRED_DATA_SCHEMAS) if (!schemaNames.includes(name)) throw invalid(`dataSchemas is missing ${name}`)
  if (typeof m.rollbackBarrier !== 'boolean') throw invalid('rollbackBarrier must be boolean')
  const bytes = validateFiles(m.files)
  exactKeys(m.totals, TOTAL_KEYS, 'totals')
  if (m.totals.files !== m.files.length) throw invalid('totals.files does not match files')
  if (m.totals.bytes !== bytes) throw invalid('totals.bytes does not match files')
  return manifest
}

// Rebuild with the fixed key order; dataSchemas names are sorted so new names need no client change.
function canonical(m) {
  const dataSchemas = {}
  for (const name of Object.keys(m.dataSchemas).sort(compareManifestPaths)) dataSchemas[name] = m.dataSchemas[name]
  return {
    schema: m.schema,
    product: m.product,
    platform: m.platform,
    arch: m.arch,
    version: m.version,
    build: m.build,
    runtime: m.runtime,
    createdAt: m.createdAt,
    source: { product: m.source.product, harness: m.source.harness, harnessVersion: m.source.harnessVersion, dirty: m.source.dirty },
    dataSchemas,
    rollbackBarrier: m.rollbackBarrier,
    files: m.files.map(({ p, s, h }) => ({ p, s, h })),
    totals: { files: m.totals.files, bytes: m.totals.bytes },
  }
}

/**
 * The one byte form that gets signed: UTF-8, no BOM, no indentation, fixed key
 * order, one trailing "\n". Unknown or missing keys are rejected.
 * @param {object} manifest
 * @returns {Buffer}
 */
export function serializeManifest(manifest) {
  validateManifest(manifest)
  return encode(manifest)
}

function encode(manifest) {
  return Buffer.from(`${JSON.stringify(canonical(manifest))}\n`, 'utf8')
}

function asBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes
  if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  throw invalid('expected bytes')
}

/**
 * Strictly parse manifest.json bytes. Anything but the canonical form throws
 * (code UPDATE_MANIFEST_INVALID). Verify the signature over the same bytes.
 * @param {Buffer | Uint8Array} bytes
 * @returns {object}
 */
export function parseManifest(bytes) {
  const buf = asBuffer(bytes)
  if (buf.length > MAX_MANIFEST_BYTES) throw invalid('too large')
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) throw invalid('byte order mark')
  let text
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf) } catch { throw invalid('not UTF-8') }
  if (!text.endsWith('}\n')) throw invalid('must end with a single newline')
  let value
  try { value = JSON.parse(text) } catch { throw invalid('not JSON') }
  validateManifest(value)
  if (!encode(value).equals(buf)) throw invalid('not in canonical form')
  return value
}

/**
 * Check manifest.sig (88 base64 characters plus "\n") over the raw manifest
 * bytes with every built-in key. Malformed input is simply false.
 * @param {Buffer | Uint8Array} bytes raw manifest.json
 * @param {string | Buffer | Uint8Array} sigFileText contents of manifest.sig
 * @param {string[]} rawKeys base64 raw Ed25519 public keys
 * @returns {boolean}
 */
export function verifyManifestSignature(bytes, sigFileText, rawKeys) {
  try {
    const text = typeof sigFileText === 'string' ? sigFileText : asBuffer(sigFileText).toString('latin1')
    if (!SIG_FILE_RE.test(text)) return false
    return verifyBytes(asBuffer(bytes), text.slice(0, 88), rawKeys)
  } catch {
    return false
  }
}

// node:fs is only a safe default outside Electron; there, a forgotten injection would read app.asar as a folder.
function resolveFs(fs) {
  if (fs) return fs
  if (process.versions.electron) throw new TypeError('Inject original-fs as `fs` when running inside Electron')
  return nodeFs
}

function linkedEntry(rel) {
  return Object.assign(new Error(`Linked entry in payload: ${rel || '.'}`), { code: 'UPDATE_LINKED_ENTRY', path: rel })
}

/**
 * Walk a payload directory for physical files. Symlinks and junctions throw
 * (code UPDATE_LINKED_ENTRY) instead of being followed. The manifest's own two
 * files at the root are left out and reported in `skipped`.
 * @param {string} dir
 * @param {{ fs?: typeof import('node:fs') }} [options]
 * @returns {{ files: string[], emptyDirs: string[], skipped: string[] }}
 */
export function listPayloadFiles(dir, { fs } = {}) {
  const io = resolveFs(fs)
  const root = path.resolve(dir)
  const rootStat = io.lstatSync(root)
  if (rootStat.isSymbolicLink()) throw linkedEntry('')
  if (!rootStat.isDirectory()) throw Object.assign(new Error(`Payload is not a directory: ${root}`), { code: 'ENOTDIR' })
  const files = []
  const emptyDirs = []
  const skipped = []
  const stack = ['']
  while (stack.length > 0) {
    const rel = stack.pop()
    const full = rel ? path.join(root, ...rel.split('/')) : root
    const entries = io.readdirSync(full, { withFileTypes: true })
    if (entries.length === 0 && rel) emptyDirs.push(rel)
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      let isDir = entry.isDirectory()
      let isFile = entry.isFile()
      if (entry.isSymbolicLink()) {
        // libuv labels every Windows reparse point a link in directory listings,
        // OneDrive placeholders included; lstat only calls real symlinks and junctions links.
        const stat = io.lstatSync(path.join(full, entry.name))
        if (stat.isSymbolicLink()) throw linkedEntry(childRel)
        isDir = stat.isDirectory()
        isFile = stat.isFile()
      }
      if (isDir) stack.push(childRel)
      else if (isFile) {
        if (!rel && isManifestOwnFile(entry.name)) skipped.push(entry.name)
        else files.push(childRel)
      } else {
        throw Object.assign(new Error(`Unsupported entry in payload: ${childRel}`), { code: 'UPDATE_UNSUPPORTED_ENTRY', path: childRel })
      }
    }
  }
  files.sort(compareManifestPaths)
  emptyDirs.sort(compareManifestPaths)
  return { files, emptyDirs, skipped }
}

/**
 * Stream a file through SHA-256 without holding it in memory.
 * @param {string} file
 * @param {{ fs?: typeof import('node:fs') }} [options]
 * @returns {Promise<{ hash: string, size: number }>}
 */
export function sha256File(file, { fs } = {}) {
  const io = resolveFs(fs)
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    let size = 0
    const stream = io.createReadStream(file, { highWaterMark: 1024 * 1024 })
    stream.on('data', chunk => { hash.update(chunk); size += chunk.length })
    stream.on('error', reject)
    stream.on('end', () => resolve({ hash: hash.digest('hex'), size }))
  })
}

function payloadPath(dir, p) {
  return path.join(dir, ...p.split('/'))
}

const yieldToLoop = () => new Promise(resolve => setImmediate(resolve))

/**
 * Compare a payload directory with its manifest.
 * - quick: every listed file exists as a physical file with the listed size (fs.statSync);
 * - full: additionally streams each file through SHA-256.
 * `extra` lists files on disk that the manifest does not (its own manifest.json/.sig
 * excepted); empty directories are ignored. A symlink or junction anywhere in the
 * tree throws (code UPDATE_LINKED_ENTRY): repairing through a link could write
 * outside the payload, so the caller must treat the whole directory as broken.
 * @param {string} dir
 * @param {object} manifest a parsed manifest
 * @param {{ mode?: 'quick' | 'full', fs?: typeof import('node:fs'), onProgress?: (progress: { mode: string, checked: number, total: number, bytes: number, totalBytes: number }) => void }} [options]
 * @returns {Promise<{ ok: boolean, missing: string[], wrongSize: string[], wrongHash: string[], extra: string[] }>}
 */
export async function checkInstall(dir, manifest, { mode = 'quick', fs, onProgress } = {}) {
  if (mode !== 'quick' && mode !== 'full') throw new TypeError(`Unknown check mode: ${mode}`)
  const io = resolveFs(fs)
  validateManifest(manifest)
  const root = path.resolve(dir)
  let onDisk = new Set()
  let rootExists = true
  try {
    io.lstatSync(root)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    rootExists = false
  }
  if (rootExists) onDisk = new Set(listPayloadFiles(root, { fs: io }).files)

  const missing = []
  const wrongSize = []
  const wrongHash = []
  const total = manifest.files.length
  const totalBytes = manifest.totals.bytes
  let bytes = 0
  const report = checked => {
    if (!onProgress) return
    try { onProgress({ mode, checked, total, bytes, totalBytes }) } catch { /* progress display must not break the check */ }
  }
  for (let i = 0; i < total; i++) {
    const { p, s, h } = manifest.files[i]
    if (!onDisk.has(p)) {
      missing.push(p)
    } else {
      const file = payloadPath(root, p)
      try {
        const stat = io.statSync(file)
        if (stat.size !== s) wrongSize.push(p)
        else if (mode === 'full') {
          const digest = await sha256File(file, { fs: io })
          if (digest.size !== s) wrongSize.push(p)
          else if (digest.hash !== h) wrongHash.push(p)
        }
      } catch (error) {
        // Raced with deletion (e.g. antivirus quarantine): the file is simply gone.
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
        missing.push(p)
      }
    }
    bytes += s
    report(i + 1)
    // Keep Electron's main loop responsive during ~27k synchronous stats.
    if (mode === 'quick' && (i + 1) % 256 === 0) await yieldToLoop()
  }
  const expected = new Set(manifest.files.map(entry => entry.p))
  const extra = [...onDisk].filter(p => !expected.has(p)).sort(compareManifestPaths)
  return {
    ok: missing.length === 0 && wrongSize.length === 0 && wrongHash.length === 0 && extra.length === 0,
    missing,
    wrongSize,
    wrongHash,
    extra,
  }
}
