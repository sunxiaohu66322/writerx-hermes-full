/**
 * Read-only ZIP reader for update packages (spec §5).
 *
 * Why a small reader of our own: the updater runs in Electron's main process
 * with `original-fs` injected, must read the 308 MB full ZIP (30k entries)
 * without loading it, and later reads the same ZIP through HTTP Range
 * requests for self-repair. Everything here sits on one primitive,
 * `readAt(offset, length)`, so a file descriptor and a Range client share the
 * same parser.
 *
 * Deliberately narrow: no ZIP64, no multi-disk, no encryption, only stored
 * (0) and deflate (8). Every package we read comes from our own writer or
 * from electron-builder, so anything else is rejected with a coded error
 * instead of being guessed at.
 *
 * This module must not import 'electron'.
 */
import nodeFs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { Readable, Transform, pipeline } from 'node:stream'

const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50
const ZIP64_LOCATOR_SIG = 0x07064b50
const EOCD_SIZE = 22
const CENTRAL_SIZE = 46
const LOCAL_SIZE = 30
const ZIP64_LOCATOR_SIZE = 20
const MAX_COMMENT = 0xffff
const ZIP64_EXTRA_ID = 0x0001
const FLAG_ENCRYPTED = 0x0001
const FLAG_STRONG_ENCRYPTION = 0x0040
const FLAG_UTF8 = 0x0800
const FLAG_MASKED_HEADERS = 0x2000
const ENCRYPTION_FLAGS = FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION | FLAG_MASKED_HEADERS
const METHOD_STORED = 0
const METHOD_DEFLATE = 8
const DEFAULT_CHUNK_SIZE = 1024 * 1024
const DEFAULT_READ_ENTRY_MAX = 64 * 1024 * 1024
// On Windows an on-access scanner or the indexer briefly holds a freshly
// closed file, so renaming the extracted temp file fails with EPERM, EACCES or
// EBUSY. One such lock among thousands of files must not abort the assembly
// (assemble.mjs treats any non-ZIP_* error as fatal); same backoff as there.
const RENAME_RETRY_MS = [50, 100, 200, 400, 800, 1600]
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

// CP437 code points for bytes 0x80–0xFF. Bytes below 0x80 are read as ASCII:
// CP437 draws glyphs for 0x01–0x1F, but those are control characters to every
// file system we write to, and the safe-name rule rejects them anyway.
// Ç ü é â ä à å ç ê ë è ï î ì Ä Å / É æ Æ ô ö ò û ù ÿ Ö Ü ¢ £ ¥ ₧ ƒ
// á í ó ú ñ Ñ ª º ¿ ⌐ ¬ ½ ¼ ¡ « » / ░ ▒ ▓ │ ┤ ╡ ╢ ╖ ╕ ╣ ║ ╗ ╝ ╜ ╛ ┐
// └ ┴ ┬ ├ ─ ┼ ╞ ╟ ╚ ╔ ╩ ╦ ╠ ═ ╬ ╧ / ╨ ╤ ╥ ╙ ╘ ╒ ╓ ╫ ╪ ┘ ┌ █ ▄ ▌ ▐ ▀
// α ß Γ π Σ σ µ τ Φ Θ Ω δ ∞ φ ε ∩ / ≡ ± ≥ ≤ ⌠ ⌡ ÷ ≈ ° ∙ · √ ⁿ ² ■ NBSP
const CP437_HIGH = String.fromCharCode(
  0x00c7, 0x00fc, 0x00e9, 0x00e2, 0x00e4, 0x00e0, 0x00e5, 0x00e7, 0x00ea, 0x00eb, 0x00e8, 0x00ef, 0x00ee, 0x00ec, 0x00c4, 0x00c5,
  0x00c9, 0x00e6, 0x00c6, 0x00f4, 0x00f6, 0x00f2, 0x00fb, 0x00f9, 0x00ff, 0x00d6, 0x00dc, 0x00a2, 0x00a3, 0x00a5, 0x20a7, 0x0192,
  0x00e1, 0x00ed, 0x00f3, 0x00fa, 0x00f1, 0x00d1, 0x00aa, 0x00ba, 0x00bf, 0x2310, 0x00ac, 0x00bd, 0x00bc, 0x00a1, 0x00ab, 0x00bb,
  0x2591, 0x2592, 0x2593, 0x2502, 0x2524, 0x2561, 0x2562, 0x2556, 0x2555, 0x2563, 0x2551, 0x2557, 0x255d, 0x255c, 0x255b, 0x2510,
  0x2514, 0x2534, 0x252c, 0x251c, 0x2500, 0x253c, 0x255e, 0x255f, 0x255a, 0x2554, 0x2569, 0x2566, 0x2560, 0x2550, 0x256c, 0x2567,
  0x2568, 0x2564, 0x2565, 0x2559, 0x2558, 0x2552, 0x2553, 0x256b, 0x256a, 0x2518, 0x250c, 0x2588, 0x2584, 0x258c, 0x2590, 0x2580,
  0x03b1, 0x00df, 0x0393, 0x03c0, 0x03a3, 0x03c3, 0x00b5, 0x03c4, 0x03a6, 0x0398, 0x03a9, 0x03b4, 0x221e, 0x03c6, 0x03b5, 0x2229,
  0x2261, 0x00b1, 0x2265, 0x2264, 0x2320, 0x2321, 0x00f7, 0x2248, 0x00b0, 0x2219, 0x00b7, 0x221a, 0x207f, 0x00b2, 0x25a0, 0x00a0,
)

// fatal: a name flagged UTF-8 that is not valid UTF-8 is rejected rather than
// silently turned into U+FFFD (two bad names could then collide).
// ignoreBOM: keep a leading U+FEFF so the decoded name is exactly the bytes.
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function zipError(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra)
}

async function renameWithRetry(fs, from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to)
      return
    } catch (error) {
      if (!TRANSIENT_RENAME_CODES.has(error?.code) || attempt >= RENAME_RETRY_MS.length) throw error
      await new Promise(resolve => setTimeout(resolve, RENAME_RETRY_MS[attempt]))
    }
  }
}

function printable(name) {
  return JSON.stringify(name)
}

/**
 * Safe-path rule shared by this reader and `scripts/zip-write.mjs`.
 *
 * A name is a '/'-separated relative path; a directory entry may end with a
 * single '/'. Rejected: empty names, absolute paths, drive letters and any
 * ':' (also NTFS alternate data streams), backslashes, control characters
 * (NUL included), empty segments, '.' and '..' segments, and any segment
 * ending in '.' or ' ' — Windows trims those, so "a." would land on "a" and
 * ".. " on "..". A name that passes can never address anything outside the
 * directory it is extracted into.
 *
 * @param {unknown} name
 * @returns {boolean}
 */
export function isSafeZipName(name) {
  if (typeof name !== 'string' || name === '') return false
  const body = name.endsWith('/') ? name.slice(0, -1) : name
  if (body === '' || body.startsWith('/')) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\\:]/.test(body)) return false
  // endsWith('.') also covers the '.' and '..' segments.
  return body.split('/').every(segment => segment !== '' && !segment.endsWith('.') && !segment.endsWith(' '))
}

/**
 * Decode bytes as IBM code page 437 (the ZIP default when the UTF-8 flag is
 * not set). Bytes below 0x80 are taken as ASCII.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function decodeCp437(bytes) {
  let out = ''
  for (const byte of bytes) out += byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH[byte - 0x80]
  return out
}

function decodeName(bytes, utf8) {
  if (utf8) return utf8Decoder.decode(bytes)
  // ASCII is the common case (electron-builder only flags non-ASCII names).
  for (const byte of bytes) if (byte >= 0x80) return decodeCp437(bytes)
  return bytes.toString('latin1')
}

function hasExtraField(extra, id) {
  let at = 0
  while (at + 4 <= extra.length) {
    const fieldId = extra.readUInt16LE(at)
    const length = extra.readUInt16LE(at + 2)
    if (fieldId === id) return true
    at += 4 + length
  }
  return false
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  return null
}

/**
 * @typedef {object} ZipEntry
 * @property {string} name              decoded name ('/'-separated, passed isSafeZipName)
 * @property {0 | 8} method             0 stored, 8 deflate
 * @property {number} compressedSize
 * @property {number} size              uncompressed size from the central directory
 * @property {number} crc32             unsigned CRC-32 from the central directory
 * @property {number} localHeaderOffset
 * @property {boolean} utf8             the name carried the UTF-8 flag (0x0800)
 */

/**
 * @typedef {object} Zip
 * @property {number} size                   archive size in bytes
 * @property {number} entryCount             central directory records, directories included
 * @property {number} directoryCount         records whose name ends with '/'
 * @property {Map<string, ZipEntry>} entries file entries only, in central-directory order
 * @property {(entry: ZipEntry | string) => import('node:stream').Readable} openEntryStream
 * @property {(entry: ZipEntry | string, options?: { maxSize?: number }) => Promise<Buffer>} readEntry
 * @property {(entry: ZipEntry | string, destPath: string, options?: ExtractOptions) => Promise<{ size: number, sha256: string | null }>} extractEntry
 * @property {() => Promise<void>} close
 */

/**
 * @typedef {object} ExtractOptions
 * @property {typeof import('node:fs')} [fs]  file system to write with; Electron callers pass original-fs
 * @property {'sha256' | null} [hash]         digest to compute while writing (default 'sha256')
 * @property {number} [expectedSize]          refuse before writing when entry.size differs (e.g. signed manifest `s`)
 * @property {string} [expectedSha256]        refuse to rename into place when the digest differs (manifest `h`)
 * @property {boolean} [fsync]                fsync the file before renaming (default false)
 */

/**
 * Parse a ZIP archive through a random-access reader. Only the tail (EOCD
 * search window) and the central directory are read here; entry data is read
 * lazily by the returned object.
 *
 * Fails with a coded error (`err.code`): ZIP_NO_EOCD, ZIP_ZIP64,
 * ZIP_MULTI_DISK, ZIP_BAD_CENTRAL, ZIP_ENCRYPTED, ZIP_UNSUPPORTED_METHOD,
 * ZIP_UNSAFE_NAME, ZIP_DUPLICATE_NAME, ZIP_TRUNCATED, ZIP_READ.
 *
 * @param {object} source
 * @param {number} source.size  total archive size in bytes
 * @param {(offset: number, length: number) => Promise<Uint8Array>} source.readAt
 *   must resolve with exactly `length` bytes starting at `offset`
 * @param {() => (void | Promise<void>)} [source.close]  called once by zip.close()
 * @param {number} [source.chunkSize]  bytes per readAt while streaming entry data (default 1 MiB)
 * @returns {Promise<Zip>}
 */
export async function openZip({ size, readAt, close, chunkSize = DEFAULT_CHUNK_SIZE } = {}) {
  if (!Number.isSafeInteger(size) || size < 0) throw new TypeError('openZip: size must be a non-negative integer')
  if (typeof readAt !== 'function') throw new TypeError('openZip: readAt must be a function')
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new TypeError('openZip: chunkSize must be a positive integer')
  let closed = false

  async function read(offset, length) {
    if (closed) throw zipError('ZIP_CLOSED', '压缩包已经关闭')
    if (length === 0) return Buffer.alloc(0)
    if (offset < 0 || offset + length > size) {
      throw zipError('ZIP_TRUNCATED', `压缩包不完整：要读 ${offset}+${length}，文件只有 ${size} 字节`)
    }
    const buf = toBuffer(await readAt(offset, length))
    if (!buf) throw new TypeError('openZip: readAt must resolve with a Buffer or Uint8Array')
    if (buf.length < length) {
      throw zipError('ZIP_TRUNCATED', `压缩包不完整：在偏移 ${offset} 处要 ${length} 字节，只读到 ${buf.length}`)
    }
    // A Range client that ignored the range (HTTP 200 with the whole body)
    // would hand back too much; slicing it would silently read wrong bytes.
    if (buf.length > length) throw zipError('ZIP_READ', `读压缩包时字节数不对：要 ${length}，拿到 ${buf.length}`)
    return buf
  }

  // --- End of central directory -------------------------------------------
  if (size < EOCD_SIZE) throw zipError('ZIP_NO_EOCD', '不是 ZIP 文件，或者文件不完整')
  const tailLength = Math.min(size, EOCD_SIZE + MAX_COMMENT)
  const tailStart = size - tailLength
  const tail = await read(tailStart, tailLength)
  let at = -1
  // Scan backwards; the record must end exactly at EOF together with its
  // comment, which rules out stray signatures inside entry data.
  for (let i = tailLength - EOCD_SIZE; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG && i + EOCD_SIZE + tail.readUInt16LE(i + 20) === tailLength) {
      at = i
      break
    }
  }
  if (at < 0) throw zipError('ZIP_NO_EOCD', '找不到 ZIP 目录结尾：不是 ZIP 文件，或者文件不完整')
  const eocdOffset = tailStart + at
  const diskNumber = tail.readUInt16LE(at + 4)
  const centralDisk = tail.readUInt16LE(at + 6)
  const diskEntries = tail.readUInt16LE(at + 8)
  const totalEntries = tail.readUInt16LE(at + 10)
  const centralSize = tail.readUInt32LE(at + 12)
  const centralOffset = tail.readUInt32LE(at + 16)

  // Any saturated field means "the real value is in the ZIP64 record".
  if ([diskNumber, centralDisk, diskEntries, totalEntries].includes(0xffff)
    || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw zipError('ZIP_ZIP64', '不支持 ZIP64 格式的压缩包')
  }
  if (eocdOffset >= ZIP64_LOCATOR_SIZE) {
    const locatorAt = eocdOffset - ZIP64_LOCATOR_SIZE
    const signature = locatorAt >= tailStart
      ? tail.readUInt32LE(locatorAt - tailStart)
      : (await read(locatorAt, 4)).readUInt32LE(0)
    if (signature === ZIP64_LOCATOR_SIG) throw zipError('ZIP_ZIP64', '不支持 ZIP64 格式的压缩包')
  }
  if (diskNumber !== 0 || centralDisk !== 0 || diskEntries !== totalEntries) {
    throw zipError('ZIP_MULTI_DISK', '不支持分卷压缩包')
  }
  // The directory must sit directly before the EOCD: no prepended stub (SFX)
  // and no unexplained gap that a second parser might read differently.
  if (centralOffset + centralSize !== eocdOffset || totalEntries * CENTRAL_SIZE > centralSize) {
    throw zipError('ZIP_BAD_CENTRAL', 'ZIP 目录位置或大小不对')
  }

  // --- Central directory ----------------------------------------------------
  const central = await read(centralOffset, centralSize)
  /** @type {Map<string, ZipEntry>} */
  const entries = new Map()
  const rawNames = new WeakMap()
  const spans = []
  let directoryCount = 0
  let p = 0
  for (let i = 0; i < totalEntries; i++) {
    if (p + CENTRAL_SIZE > central.length || central.readUInt32LE(p) !== CENTRAL_SIG) {
      throw zipError('ZIP_BAD_CENTRAL', `ZIP 目录第 ${i + 1} 条已损坏`)
    }
    const flags = central.readUInt16LE(p + 8)
    const method = central.readUInt16LE(p + 10)
    const crc32 = central.readUInt32LE(p + 16)
    const compressedSize = central.readUInt32LE(p + 20)
    const entrySize = central.readUInt32LE(p + 24)
    const nameLength = central.readUInt16LE(p + 28)
    const extraLength = central.readUInt16LE(p + 30)
    const commentLength = central.readUInt16LE(p + 32)
    const diskStart = central.readUInt16LE(p + 34)
    const localHeaderOffset = central.readUInt32LE(p + 42)
    const nameStart = p + CENTRAL_SIZE
    const next = nameStart + nameLength + extraLength + commentLength
    if (next > central.length) throw zipError('ZIP_BAD_CENTRAL', `ZIP 目录第 ${i + 1} 条超出了目录范围`)
    const nameBytes = central.subarray(nameStart, nameStart + nameLength)
    const extra = central.subarray(nameStart + nameLength, nameStart + nameLength + extraLength)
    const utf8 = (flags & FLAG_UTF8) !== 0
    let name
    try {
      name = decodeName(nameBytes, utf8)
    } catch {
      throw zipError('ZIP_UNSAFE_NAME', `压缩包里有无法识别的文件名（第 ${i + 1} 条不是有效的 UTF-8）`)
    }
    const detail = { entry: name }
    // A ZIP64 extra field is rejected even when the 32-bit fields look sane:
    // other readers would honour it and could see different sizes than we do.
    if (compressedSize === 0xffffffff || entrySize === 0xffffffff || localHeaderOffset === 0xffffffff
      || diskStart === 0xffff || hasExtraField(extra, ZIP64_EXTRA_ID)) {
      throw zipError('ZIP_ZIP64', `不支持 ZIP64 格式的条目：${printable(name)}`, detail)
    }
    if (diskStart !== 0) throw zipError('ZIP_MULTI_DISK', '不支持分卷压缩包', detail)
    if (flags & ENCRYPTION_FLAGS) throw zipError('ZIP_ENCRYPTED', `压缩包里有加密条目：${printable(name)}`, detail)
    if (method !== METHOD_STORED && method !== METHOD_DEFLATE) {
      throw zipError('ZIP_UNSUPPORTED_METHOD', `压缩包里有不支持的压缩方式 ${method}：${printable(name)}`, detail)
    }
    if (!isSafeZipName(name)) throw zipError('ZIP_UNSAFE_NAME', `压缩包里有不安全的文件名：${printable(name)}`, detail)
    if (method === METHOD_STORED && compressedSize !== entrySize) {
      throw zipError('ZIP_BAD_CENTRAL', `未压缩条目的两个大小不一致：${printable(name)}`, detail)
    }
    // Lower bound of what this entry occupies before the directory; the local
    // extra field is only known once the local header is read.
    const spanEnd = localHeaderOffset + LOCAL_SIZE + nameLength + compressedSize
    if (spanEnd > centralOffset) throw zipError('ZIP_BAD_CENTRAL', `条目超出了数据区：${printable(name)}`, detail)
    spans.push({ start: localHeaderOffset, end: spanEnd, name })
    p = next
    if (name.endsWith('/')) {
      directoryCount++
      continue
    }
    if (entries.has(name)) throw zipError('ZIP_DUPLICATE_NAME', `压缩包里有重名条目：${printable(name)}`, detail)
    const entry = Object.freeze({ name, method, compressedSize, size: entrySize, crc32, localHeaderOffset, utf8 })
    entries.set(name, entry)
    rawNames.set(entry, nameBytes)
  }
  if (p !== central.length) throw zipError('ZIP_BAD_CENTRAL', 'ZIP 目录的条目数和目录大小对不上')
  // Overlapping entries are how "quoted overlap" zip bombs multiply output;
  // honest writers lay entries out one after another.
  spans.sort((a, b) => a.start - b.start)
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) {
      throw zipError('ZIP_BAD_CENTRAL', `压缩包里的条目互相重叠：${printable(spans[i].name)}`, { entry: spans[i].name })
    }
  }

  // --- Entry access -----------------------------------------------------------
  function resolveEntry(entryOrName) {
    const name = typeof entryOrName === 'string' ? entryOrName : entryOrName?.name
    const entry = entries.get(name)
    // Only entries parsed from this archive are accepted, so offsets and
    // sizes can never come from a caller-built object.
    if (!entry || (typeof entryOrName !== 'string' && entry !== entryOrName)) {
      throw zipError('ZIP_NO_ENTRY', `压缩包里没有这个文件：${printable(name)}`, { entry: name })
    }
    return entry
  }

  async function dataOffset(entry) {
    const nameBytes = rawNames.get(entry)
    const head = await read(entry.localHeaderOffset, LOCAL_SIZE + nameBytes.length)
    const bad = reason => zipError('ZIP_BAD_LOCAL', `条目头损坏（${reason}）：${printable(entry.name)}`, { entry: entry.name })
    if (head.readUInt32LE(0) !== LOCAL_SIG) throw bad('签名不对')
    if (head.readUInt16LE(6) & ENCRYPTION_FLAGS) throw bad('加密')
    if (head.readUInt16LE(8) !== entry.method) throw bad('压缩方式和目录不一致')
    const nameLength = head.readUInt16LE(26)
    const extraLength = head.readUInt16LE(28)
    if (nameLength !== nameBytes.length || !head.subarray(LOCAL_SIZE).equals(nameBytes)) throw bad('文件名和目录不一致')
    // The local extra field may legitimately differ from the central one, so
    // the data offset is only known from the local header.
    const start = entry.localHeaderOffset + LOCAL_SIZE + nameLength + extraLength
    if (start + entry.compressedSize > centralOffset) throw bad('数据超出了数据区')
    return start
  }

  async function* compressedChunks(entry) {
    const start = await dataOffset(entry)
    const end = start + entry.compressedSize
    for (let at = start; at < end;) {
      const length = Math.min(chunkSize, end - at)
      yield await read(at, length)
      at += length
    }
  }

  function createVerifier(entry) {
    let crc = 0
    let produced = 0
    return new Transform({
      transform(chunk, _encoding, callback) {
        produced += chunk.length
        // Hard cap: stop the moment output passes the declared size, so a
        // crafted entry cannot inflate far beyond what the caller budgeted.
        if (produced > entry.size) {
          callback(zipError('ZIP_SIZE', `解出的文件比声明的大：${printable(entry.name)}`, { entry: entry.name }))
          return
        }
        crc = zlib.crc32(chunk, crc)
        callback(null, chunk)
      },
      flush(callback) {
        if (produced !== entry.size) {
          callback(zipError('ZIP_SIZE', `解出的文件大小不对（${produced}/${entry.size}）：${printable(entry.name)}`, { entry: entry.name }))
        } else if (crc !== entry.crc32) {
          callback(zipError('ZIP_CRC', `解出的文件校验不对：${printable(entry.name)}`, { entry: entry.name }))
        } else {
          callback()
        }
      },
    })
  }

  /**
   * Stream one entry's uncompressed bytes. The stream errors with ZIP_SIZE
   * as soon as output exceeds `entry.size`, and at the end with ZIP_SIZE or
   * ZIP_CRC when the result does not match the central directory. Corrupt
   * deflate data errors with ZIP_INFLATE; a bad local header with
   * ZIP_BAD_LOCAL.
   */
  function openEntryStream(entryOrName) {
    const entry = resolveEntry(entryOrName)
    const source = Readable.from(compressedChunks(entry), { objectMode: false })
    const verifier = createVerifier(entry)
    // Errors reach the consumer through `verifier`; pipeline also tears the
    // upstream down when the consumer stops early, so the callback has nothing
    // left to do.
    const ignore = () => {}
    if (entry.method === METHOD_STORED) {
      pipeline(source, verifier, ignore)
    } else {
      const inflater = zlib.createInflateRaw()
      // Registered before pipeline() so the code is rewritten before the
      // same error object is used to destroy `verifier`. Only zlib's own
      // errors (Z_DATA_ERROR, Z_BUF_ERROR, …) are relabelled; read errors and
      // our ZIP_* errors also pass through here when pipeline tears down, and
      // must keep their codes.
      inflater.on('error', err => {
        if (typeof err?.code !== 'string' || !err.code.startsWith('Z_')) return
        err.zlibCode = err.code
        err.code = 'ZIP_INFLATE'
        err.entry = entry.name
      })
      pipeline(source, inflater, verifier, ignore)
    }
    return verifier
  }

  /** Read a whole (small) entry into memory, e.g. manifest.json or delta.json. */
  async function readEntry(entryOrName, { maxSize = DEFAULT_READ_ENTRY_MAX } = {}) {
    const entry = resolveEntry(entryOrName)
    if (entry.size > maxSize) {
      throw zipError('ZIP_TOO_LARGE', `文件太大，不能整个读进内存：${printable(entry.name)}`, { entry: entry.name })
    }
    const chunks = []
    for await (const chunk of openEntryStream(entry)) chunks.push(chunk)
    return Buffer.concat(chunks, entry.size)
  }

  /**
   * Extract one entry to `destPath` through a temporary sibling, renamed into
   * place only after size, CRC and (optionally) the expected digest check out.
   * The parent directory is created when missing. The final rename retries a
   * transient EPERM / EACCES / EBUSY with a short backoff (about 3 s in all).
   * Any failure removes the temporary file and leaves `destPath` untouched.
   */
  async function extractEntry(entryOrName, destPath, {
    fs = nodeFs,
    hash = 'sha256',
    expectedSize,
    expectedSha256,
    fsync = false,
  } = {}) {
    const entry = resolveEntry(entryOrName)
    if (hash !== 'sha256' && hash !== null) throw new TypeError('extractEntry: hash must be "sha256" or null')
    if (expectedSha256 != null && hash !== 'sha256') throw new TypeError('extractEntry: expectedSha256 needs hash "sha256"')
    if (expectedSize != null && entry.size !== expectedSize) {
      throw zipError('ZIP_EXPECTED_MISMATCH', `压缩包里的文件大小和清单不一致：${printable(entry.name)}`, { entry: entry.name })
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true })
    // Random suffix: two entries such as "a" and "a.tmp" extracted into the
    // same directory must never share a temporary name.
    const tempPath = `${destPath}.~${crypto.randomBytes(4).toString('hex')}`
    const hasher = hash ? crypto.createHash('sha256') : null
    let fd = fs.openSync(tempPath, 'w')
    let renamed = false
    try {
      let written = 0
      for await (const chunk of openEntryStream(entry)) {
        for (let offset = 0; offset < chunk.length;) offset += fs.writeSync(fd, chunk, offset, chunk.length - offset)
        hasher?.update(chunk)
        written += chunk.length
      }
      if (fsync) fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = null
      const sha256 = hasher ? hasher.digest('hex') : null
      if (expectedSha256 != null && sha256 !== String(expectedSha256).toLowerCase()) {
        throw zipError('ZIP_EXPECTED_MISMATCH', `压缩包里的文件和清单的哈希不一致：${printable(entry.name)}`, { entry: entry.name })
      }
      await renameWithRetry(fs, tempPath, destPath)
      renamed = true
      return { size: written, sha256 }
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd) } catch {}
      }
      if (!renamed) {
        try { fs.unlinkSync(tempPath) } catch {}
      }
    }
  }

  async function closeZip() {
    if (closed) return
    closed = true
    if (typeof close === 'function') await close()
  }

  return {
    size,
    entryCount: totalEntries,
    directoryCount,
    entries,
    openEntryStream,
    readEntry,
    extractEntry,
    close: closeZip,
  }
}

/**
 * Open a ZIP file on disk through one file descriptor. Only the EOCD window
 * and the central directory are read up front (about 3.7 MB for the 308 MB
 * full package); entry data is read on demand with positional reads.
 *
 * @param {string} filePath
 * @param {object} [options]
 * @param {typeof import('node:fs')} [options.fs]  Electron callers pass original-fs; defaults to node:fs
 * @param {number} [options.chunkSize]             bytes per read while streaming entries (default 1 MiB)
 * @returns {Promise<Zip>}  call `zip.close()` to release the descriptor
 */
export async function openZipFile(filePath, { fs = nodeFs, chunkSize } = {}) {
  const fd = fs.openSync(filePath, 'r')
  let closed = false
  const closeFd = () => {
    if (closed) return
    closed = true
    fs.closeSync(fd)
  }
  try {
    const { size } = fs.fstatSync(fd)
    const readAt = async (offset, length) => {
      const buf = Buffer.allocUnsafe(length)
      let done = 0
      while (done < length) {
        const n = fs.readSync(fd, buf, done, length - done, offset + done)
        if (n === 0) break
        done += n
      }
      return done === length ? buf : buf.subarray(0, done)
    }
    return await openZip({ size, readAt, close: closeFd, chunkSize })
  } catch (err) {
    try { closeFd() } catch {}
    throw err
  }
}
