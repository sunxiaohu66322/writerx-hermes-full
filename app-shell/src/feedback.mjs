/**
 * 反馈工单（设置 →「反馈与支持」）在主进程这边的活：核对界面交来的内容、拼客户端环境、现打诊断包。
 * 请求本身在 hub-service 里用访问会话令牌发（Hub `/api/v1/feedback*`，WriterX、Hermes、Dramas 共用，产品按令牌认）。
 * 数字与 Hub 的 feedbackRules.ts、WriterX 的 feedbackModel.ts 一致。
 *
 * 诊断包：环境信息（「关于 → 复制诊断信息」同一份），加最近 3 天的 server.log。用户目录、账户名、令牌和密钥打码；
 * 连着一大段中文的行整行不带，那可能是书里的话。在内存里打成 zip，不落盘。
 */
import { open } from 'node:fs/promises'
import os from 'node:os'
import { deflateRawSync } from 'node:zlib'
import { HubError } from './hub/hub-api.mjs'

export const FEEDBACK_TEXT_MAX = 2000
export const FEEDBACK_IMAGE_MAX = 3
export const FEEDBACK_IMAGE_BYTES = 10 * 1024 * 1024
export const FEEDBACK_DIAG_BYTES = 2 * 1024 * 1024
export const FEEDBACK_DIAG_DAYS = 3
/** 诊断包里日志的原始字节（留最近的）；压缩后远小于 Hub 的 2MB 上限。 */
export const FEEDBACK_DIAG_LOG_BUDGET = 1_500_000
/** server.log 一直追加：只读末尾这么多，不整份读进内存。 */
const LOG_READ_BYTES = 8 * 1024 * 1024
const DAY_MS = 86_400_000
/** 一行里连着这么多个中文字或中文标点，按书里的话处理，整行不带。 */
const PROSE_RUN = /[　-〿一-鿿＀-￯“”‘’…—]{40,}/u

/** 去掉控制符（留换行和制表）、统一换行、去首尾空白，和 Hub 的 cleanText 一样。 */
function cleanText(raw) {
  return raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()
}

function clip(value, max) {
  return typeof value === 'string' ? cleanText(value).replace(/\s+/g, ' ').slice(0, max) : ''
}

function badRequest(message) {
  return new HubError('BAD_REQUEST', message, 400)
}

/**
 * 按文件头认图片，不信界面给的类型：PNG / JPEG / WebP。
 * @param {Buffer} bytes
 * @returns {'image/png' | 'image/jpeg' | 'image/webp' | null}
 */
export function sniffImage(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

function bytesOf(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  return null
}

/**
 * 界面交来的一条工单（IPC 边界）：问题还是建议、描述 1–2000 字、0–3 张图（按文件头认，单张 ≤ 10MB）、
 * 要不要附诊断包（只有问题才附），以及只有界面拿得到的屏幕和当前模型。
 * @param {unknown} input
 * @returns {{ kind: 'bug' | 'idea', text: string, images: { bytes: Buffer, mime: string }[], attachDiag: boolean, screen: string, model: string }}
 * @throws {HubError} BAD_REQUEST，message 是给作者看的那句话。
 */
export function normalizeFeedbackInput(input) {
  const value = input !== null && typeof input === 'object' ? input : {}
  const kind = value.kind === 'bug' || value.kind === 'idea' ? value.kind : null
  if (kind === null) throw badRequest('请选择问题还是建议')
  const text = cleanText(typeof value.text === 'string' ? value.text : '')
  if (text === '') throw badRequest('请写一下遇到的问题或建议')
  if (text.length > FEEDBACK_TEXT_MAX) throw badRequest(`描述最多 ${FEEDBACK_TEXT_MAX} 字`)
  const list = Array.isArray(value.images) ? value.images : []
  if (list.length > FEEDBACK_IMAGE_MAX) throw badRequest(`最多 ${FEEDBACK_IMAGE_MAX} 张图片`)
  const images = list.map((item) => {
    const bytes = bytesOf(item?.bytes)
    if (bytes === null || bytes.length === 0) throw badRequest('图片是空的')
    if (bytes.length > FEEDBACK_IMAGE_BYTES) throw badRequest('单张图片最多 10MB')
    const mime = sniffImage(bytes)
    if (mime === null) throw badRequest('图片只支持 PNG、JPG、WebP')
    return { bytes, mime }
  })
  return { kind, text, images, attachDiag: kind === 'bug' && value.attachDiag === true, screen: clip(value.screen, 48), model: clip(value.model, 80) }
}

/**
 * Hub 的平台写法：windows / macos / linux，别的写 desktop。
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function platformName(platform = process.platform) {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'macos'
  if (platform === 'linux') return 'linux'
  return 'desktop'
}

/**
 * 系统版本，给开发者看。Windows 的内部版本号 22000 起是 Windows 11。
 * @param {NodeJS.Platform} [platform]
 * @param {string} [release] - `os.release()`
 * @returns {string}
 */
export function osName(platform = process.platform, release = os.release()) {
  if (platform === 'win32') {
    const build = Number(/^\d+\.\d+\.(\d+)/.exec(release)?.[1])
    return `${Number.isFinite(build) && build >= 22000 ? 'Windows 11' : 'Windows 10'}（${release}）`
  }
  if (platform === 'darwin') return `macOS（Darwin ${release}）`
  if (platform === 'linux') return `Linux ${release}`
  return `${platform} ${release}`
}

/**
 * 交给 Hub 的客户端环境（Hub 再按同样的键归一一遍）。当前模型只写名字，不带地址和密钥。
 * @param {{ version: string, channel: string, os: string, platform: string, screen: string, model: string }} fields
 * @returns {string} JSON
 */
export function feedbackClientJson({ version, channel, os: system, platform, screen, model }) {
  return JSON.stringify({
    version: clip(version, 32), channel: clip(channel, 32), os: clip(system, 80), device: '', screen: clip(screen, 48), model: clip(model, 80), platform,
  })
}

/** 令牌、密钥的几种常见写法，换成 [redacted]；server.log 里的启动地址本来就打过码。 */
function scrubSecrets(line) {
  return line
    .replace(/((?:api[_-]?key|password|secret|authorization)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic)\s+)?)[^\s"',;}]+/giu, '$1[redacted]')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/giu, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/gu, 'sk-[redacted]')
    .replace(/(token=)(?!\[redacted\])[^\s&"']+/giu, '$1[redacted]')
}

/**
 * server.log 里最近几天的行。行首带 `[ISO 时间]` 的按时间算，接着的续行跟着上一行走。打码后再算预算，留最近的。
 * @param {string} text - server.log 的内容（可以只是末尾一段）
 * @param {{ now: number, days?: number, budget?: number, redact?: (line: string) => string }} options
 * @returns {string} 留下的行，没有就是空串
 */
export function recentLog(text, { now, days = FEEDBACK_DIAG_DAYS, budget = FEEDBACK_DIAG_LOG_BUDGET, redact = line => line }) {
  const since = now - days * DAY_MS
  const kept = []
  let inWindow = false
  for (const line of text.split('\n')) {
    const stamp = /^\[(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)\]/.exec(line)
    if (stamp !== null) {
      const at = Date.parse(stamp[1])
      inWindow = Number.isFinite(at) && at >= since
    }
    const trimmed = line.replace(/\r$/, '')
    if (!inWindow || trimmed === '' || PROSE_RUN.test(trimmed)) continue
    kept.push(scrubSecrets(redact(trimmed)))
  }
  let size = 0
  let start = kept.length
  while (start > 0) {
    const next = Buffer.byteLength(kept[start - 1], 'utf8') + 1
    if (size + next > budget) break
    size += next
    start -= 1
  }
  return kept.slice(start).join('\n')
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let c = 0xffffffff
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** zip 记的是本地时间（DOS 格式，2 秒一格）。 */
function dosStamp(date) {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    day: ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

/**
 * 把几个文件打成一个 zip（deflate 压缩，文件名按 UTF-8 记）。只给诊断包用：文件少、都在内存里。
 * @param {{ name: string, data: string | Buffer }[]} entries
 * @param {Date} [date] - 记进 zip 的修改时间
 * @returns {Buffer}
 */
export function zipFiles(entries, date = new Date()) {
  const { time, day } = dosStamp(date)
  const parts = []
  const directory = []
  let offset = 0
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8')
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
    const packed = deflateRawSync(raw)
    const crc = crc32(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(day, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(day, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(packed.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    parts.push(local, nameBytes, packed)
    directory.push(central, nameBytes)
    offset += local.length + nameBytes.length + packed.length
  }
  const directorySize = directory.reduce((total, part) => total + part.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directorySize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, ...directory, end])
}

/** 读文件末尾最多 max 字节；从中间截开的那一行不要。 */
async function readTail(file, max) {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, max)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, size - length)
    const text = buffer.toString('utf8')
    if (length === size) return text
    const firstBreak = text.indexOf('\n')
    return firstBreak === -1 ? '' : text.slice(firstBreak + 1)
  } finally {
    await handle.close()
  }
}

/**
 * 现打诊断包：`环境信息.txt` 加 `logs/server.log`（最近 3 天）。日志读不到就只带环境信息；
 * 打出来超过 Hub 的 2MB 上限时也只带环境信息。
 * @param {{ environment: string, logPath: string, now?: number, redact?: (text: string) => string }} options
 * @returns {Promise<Buffer>}
 */
export async function buildFeedbackDiag({ environment, logPath, now = Date.now(), redact = text => text }) {
  let log = ''
  try {
    log = await readTail(logPath, LOG_READ_BYTES)
  } catch {
    // 没有日志文件（刚装好、被删了）：只带环境信息。
  }
  const date = new Date(now)
  const info = { name: '环境信息.txt', data: scrubSecrets(redact(environment)) }
  const recent = recentLog(log, { now, redact })
  const zip = zipFiles(recent === '' ? [info] : [info, { name: 'logs/server.log', data: `${recent}\n` }], date)
  return zip.length > FEEDBACK_DIAG_BYTES ? zipFiles([info], date) : zip
}
