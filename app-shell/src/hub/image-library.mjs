// 生图图库与后台取图器（主进程；不依赖 electron，缩图由调用方注入，便于单测）。
//
// 画好的每一张：下载 → 核对 sha256 与文件头 → 写进「图库\<书>\」→ 做预览与缩略图 → 告诉 Hub 收到了
// （云端立刻删掉）。说明文件一张一个（图库\.hermes\records\<任务号>.json），没有总索引：坏一个只丢这一张。
// 写盘一律临时文件 + rename。关窗口、重启都接着取。只处理现在登录的账号在同一个 Hub 上建的任务，
// 别的账号的等它登录回来。主进程只写图库，从不写书目录（放进书里的那一份走 Host 书架路由）。
// 契约见 packages/shared/image-gen/README.md「桌面壳的桥」与 docs/hermes-image-generation-plan.md §3–§4。
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { HubError, IMAGE_JOB_ID, IMAGE_REQUEST_KEY } from './hub-api.mjs'

const RECORD_VERSION = 1
const PURPOSES = new Set(['cover', 'cover-retitle', 'portrait', 'illustration'])
const SIZES = new Set(['1K', '2K', '4K'])
const ASPECTS = new Set(['1:1', '3:4', '4:3', '2:3', '3:2', '4:5', '5:4', '9:16', '16:9', '21:9'])
const STATUSES = new Set(['submitting', 'queued', 'running', 'downloading', 'done', 'failed', 'cancelled', 'expired'])
/** 状态只进不退：数大的不会被数小的盖掉。 */
const STATUS_ORDER = { submitting: 0, queued: 1, running: 2, downloading: 3, done: 4, failed: 4, cancelled: 4, expired: 4 }
const TERMINAL = new Set(['done', 'failed', 'cancelled', 'expired'])
const ACTIVE = new Set(['queued', 'running'])
const PLACEMENT_STATES = new Set(['pending', 'done', 'offered', 'skipped'])
/** 立绘的构图：特写、半身、全身（放进书里时按它取头像，@writerx/image-gen 的 AVATAR_FRAMING）。 */
const FRAMINGS = new Set(['close', 'half', 'full'])
const SET_PLACEMENT_STATES = new Set(['done', 'offered', 'skipped'])
const DEFAULT_LABELS = { cover: '封面', 'cover-retitle': '封面', portrait: '立绘', illustration: '插图' }
const PROMPT_MAX = 4000
/** 参考图：WriterX 客户端统一缩到长边 1536 的 JPEG；Hub 单张上限 6MB。 */
const REFERENCE_EDGE = 1536
const REFERENCE_MAX_BYTES = 6 * 1024 * 1024
export const PREVIEW_EDGE = 768
export const THUMB_EDGE = 320
/** 书名核对附的小图：长边 1024，Hub 上限 3MB。 */
const CHECK_EDGE = 1024
const CHECK_MAX_BYTES = 3 * 1024 * 1024
/** 有图在画时每 2 秒查一次（和 WriterX 一样）。 */
export const IMAGE_POLL_MS = 2000
/** 下载失败的退避：5 秒起翻倍，最长 5 分钟一次（云端对没送达的保留 24 小时，过期才记丢了）。 */
const RETRY_FIRST_MS = 5000
const RETRY_MAX_MS = 5 * 60_000
const POLL_RETRY_MAX_MS = 60_000
/** 「已收到」没告诉成、书名核对暂时连不上：30 秒后再试（和 WriterX 一样）。 */
const RETRY_LATER_MS = 30_000
/**
 * 真丢了的说法，和 WriterX 一字不差（packages/shared/image-gen/progress.mjs 的 IMAGE_LOST_TEXT 是同一份）：
 * 画好过、扣过张数，但云端已经没有这份了，再下载也取不回，要图只能再画一次（会再扣）。没送达的不退（服务端需求 S6 不做）。
 */
export const EXPIRED_TEXT = '云端已过保留期，这张没能送到本机'
export const GONE_TEXT = '云端找不到这个任务了，这张没能送到本机'
/**
 * 建任务没等到准话（超时、回复断了、Hub 自己出错）：Hub 可能已经受理、占了张数，之后会扣。「提交中」留着，
 * 后台用同一个幂等键接着问（受理过就拿回那一张，没受理就这时交上去），不会重复扣；作者点「重试」也是这一张。
 */
export const SUBMIT_UNSURE_TEXT = '没等到 WriterX 服务回应。这张会在后台接着提交，点「重试」也还是这一张，不会重复扣张数。'
/** 提交到一半换了账号（Hub 可能已经受理）：原来那个账号的「提交中」留着，换回去接着提交。 */
export const SUBMIT_SWITCHED_TEXT = '提交到一半换了账号。换回原来的账号会接着提交这一张，不会重复扣张数。'
/** 参考图的类型（续交时原样再发的那一份）。 */
const REFERENCE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp'])
/** 启动时清掉没人认领、放了这么久的临时文件与预览。 */
const RESIDUE_MS = 10 * 60_000
/**
 * 提交到一半退出的：一小时之内重启接着提交（同一个幂等键，Hub 受理过就拿回同一张），过了就不提了。
 * 和 Hub 对没送达成图的默认保留时长（1 小时）一致：再晚 Hub 那份已经删了；当时没受理的，也不该隔太久再替作者交上去。
 */
const SUBMIT_TTL_MS = 3600_000
/** Hub：同一个幂等键之前交过别的内容。说明那一次已经受理、占了张数，不是拒收。 */
const IDEMPOTENCY_CONFLICT = 'IMAGE_IDEMPOTENCY_CONFLICT'
/** 查任务时让 Hub 挂着等（秒，Hub 最多 25）：状态一变（尤其画好）立刻回，图在 Hub 内存里只待几秒，请求也少得多。 */
export const IMAGE_JOB_WAIT_S = 25
/** 同时在跑的步骤（挂着等的查询也算一个）：别把 Hub 的限速打满。 */
const MAX_STEPS = 4
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** 图库自己的错误（码给页面分支用，说法给作者看）。 */
export class ImageLibraryError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const invalid = message => new ImageLibraryError('INVALID_ARGS', message)
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const hasControl = text => /[\u0000-\u001f\u007f]/.test(text)
/** 图库里的一段名字（书的文件夹、图的文件名）：不带斜杠和冒号、不是 . 或 ..，说明文件被改坏时不会指到图库外面。 */
const plainSegment = value => typeof value === 'string' && value.trim() !== '' && value.length <= 255
  && !/[\\/:\u0000-\u001f\u007f]/.test(value) && value !== '.' && value !== '..'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
/** 缩图工具给回来的字节（同步的 nativeImage 给 Buffer，注入的异步解码可能给 Uint8Array）；空的、不是字节的当没有。 */
const bytesOf = value => value instanceof Uint8Array && value.length > 0
  ? Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  : null

/**
 * Hub 回了明确的拒绝（4xx）：请求到了 Hub、Hub 没收。本机自己判出来的「换号了」不算——它可能是受理之后才发现的；
 * 请求根本没发出去的（unsent）也不算 Hub 的答复。「同一个幂等键换了内容」（409）也不算：它说明这个键之前那一次
 * 已经受理、占了张数，得按幂等键查回那一张（lookupConflicted），不能撤。
 */
const hubRefused = error => error instanceof HubError && error.unsent !== true && error.code !== 'ACCOUNT_CHANGED'
  && error.code !== IDEMPOTENCY_CONFLICT && Number.isInteger(error.status) && error.status >= 400 && error.status < 500

const isConflict = error => error instanceof HubError && error.code === IDEMPOTENCY_CONFLICT

/**
 * 建任务没成时，Hub 一定没受理吗？只有两种情况能肯定：请求根本没发出去（error.unsent：没登录、换了号、
 * 连接都没建起来），或者 Hub 明确回了拒绝（4xx）。超时、回复体断了、Hub 自己出错（5xx）、回复看不懂、
 * 受理之后才发现换了号都说不准：Hub 可能已经受理、占了张数，之后会扣。Hub 说这个键之前交过别的内容（409），
 * 更是受理过的。
 * @param {unknown} error
 */
export function surelyNotAccepted(error) {
  return error?.unsent === true || hubRefused(error)
}

/**
 * 按文件头认图片类型（Hub 给的 content-type 不作数）。
 * @param {Uint8Array} bytes
 * @returns {{ mime: string, ext: string } | null}
 */
export function sniffImage(bytes) {
  if (!(bytes instanceof Uint8Array)) return null
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { mime: 'image/png', ext: 'png' }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' }
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString('latin1') === 'RIFF'
    && Buffer.from(bytes.subarray(8, 12)).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' }
  return null
}

/**
 * 能当文件名的一段字：去掉 Windows 不许的字符与首尾的点和空白，按字数截断，避开保留名。
 * @param {unknown} text
 * @param {number} max - 最多几个字
 * @returns {string}
 */
export function safeName(text, max) {
  const cleaned = String(text ?? '').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  const cut = [...cleaned].slice(0, max).join('').replace(/^[.\s]+|[.\s]+$/g, '')
  return WINDOWS_RESERVED.test(cut) ? `_${cut}` : cut
}

/**
 * 图库里这本书的文件夹名：书目录的文件夹名，取不到用书名。
 * @param {string} bookDir
 * @param {string} [bookTitle]
 */
export function bookFolderName(bookDir, bookTitle = '') {
  const base = String(bookDir ?? '').split(/[\\/]+/).filter(Boolean).pop() ?? ''
  return safeName(base, 60) || safeName(bookTitle, 60) || '未命名'
}

/**
 * 原图的文件名：「2026-10-24 15.30 封面.png」「2026-10-24 15.45 立绘 陆川.png」（本机时间，生成那一刻）。
 * @param {{ createdAt: number, label: string, subject?: string, ext: string }} input
 */
export function imageFileName({ createdAt, label, subject = '', ext }) {
  const at = new Date(createdAt)
  const pad = value => String(value).padStart(2, '0')
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}.${pad(at.getMinutes())}`
  return `${[stamp, safeName(label, 8) || '图', safeName(subject, 24)].filter(Boolean).join(' ')}.${ext}`
}

/** 书目录比较用的样子（Windows 不分大小写、两种斜杠一样）。 */
export function bookDirKey(dir) {
  return String(dir ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

function text(raw, field, max, { required = false, fallback = '' } = {}) {
  if (raw === undefined || raw === null) {
    if (required) throw invalid(`缺少 ${field}`)
    return fallback
  }
  if (typeof raw !== 'string' || hasControl(raw.replace(/[\n\r\t]/g, ' '))) throw invalid(`${field} 不对`)
  const value = raw.trim()
  if (required && value === '') throw invalid(`缺少 ${field}`)
  if ([...value].length > max) throw invalid(`${field} 太长了`)
  return value
}

/**
 * 「画好放进哪」的白名单。
 * @param {unknown} raw
 * @returns {object | null}
 */
export function validatePlacement(raw) {
  if (raw === undefined || raw === null) return null
  if (!isRecord(raw) || typeof raw.auto !== 'boolean') throw invalid('placement 不对')
  if (raw.kind === 'illustration') {
    const file = text(raw.file, 'placement.file', 512, { required: true })
    if (file.split(/[\\/]+/).some(part => part === '..')) throw invalid('placement.file 不对')
    return {
      kind: 'illustration',
      file,
      // 没有锚点就不知道放哪一段（书架也不收）：画出来放不进去，不让它扣张数。
      anchor: text(raw.anchor, 'placement.anchor', 80, { required: true }),
      auto: raw.auto,
      caption: text(raw.caption, 'placement.caption', 120),
      state: 'pending',
    }
  }
  if (raw.kind === 'portrait') {
    if (!FRAMINGS.has(raw.framing)) throw invalid('placement.framing 不对')
    return { kind: 'portrait', name: text(raw.name, 'placement.name', 40, { required: true }), framing: raw.framing, auto: raw.auto, state: 'pending' }
  }
  throw invalid('placement 不对')
}

/**
 * 页面递来的建任务参数（IPC 白名单）。主进程不往 bookDir 里写，它只是标签和图库里的文件夹名。
 * @param {unknown} raw
 */
export function validateCreateInput(raw) {
  if (!isRecord(raw)) throw invalid('生图参数不对')
  const requestKey = typeof raw.requestKey === 'string' ? raw.requestKey.trim() : ''
  if (!IMAGE_REQUEST_KEY.test(requestKey)) throw invalid('requestKey 不对')
  const bookDir = text(raw.bookDir, 'bookDir', 1024, { required: true })
  if (!path.win32.isAbsolute(bookDir) && !path.posix.isAbsolute(bookDir)) throw invalid('bookDir 不对')
  if (!PURPOSES.has(raw.purpose)) throw invalid('purpose 不对')
  const model = text(raw.model, 'model', 64, { required: true })
  if (typeof raw.prompt !== 'string' || raw.prompt.trim() === '') throw invalid('缺少画面描述')
  const prompt = raw.prompt.trim()
  if ([...prompt].length > PROMPT_MAX) throw invalid(`画面描述最多 ${PROMPT_MAX} 字`)
  if (!ASPECTS.has(raw.aspectRatio)) throw invalid('aspectRatio 不对')
  if (!SIZES.has(raw.size)) throw invalid('size 不对')
  const references = raw.references === undefined || raw.references === null ? [] : raw.references
  if (!Array.isArray(references) || references.length > 2
    || references.some(id => typeof id !== 'string' || !IMAGE_JOB_ID.test(id))) throw invalid('references 不对')
  let textCheck = null
  if (raw.textCheck !== undefined && raw.textCheck !== null) {
    if (!isRecord(raw.textCheck) || (raw.purpose !== 'cover' && raw.purpose !== 'cover-retitle')) throw invalid('textCheck 不对')
    textCheck = { title: text(raw.textCheck.title, 'textCheck.title', 60, { required: true }), author: text(raw.textCheck.author, 'textCheck.author', 40) }
  }
  return {
    requestKey,
    bookDir,
    bookTitle: text(raw.bookTitle, 'bookTitle', 120),
    purpose: raw.purpose,
    model,
    prompt,
    aspectRatio: raw.aspectRatio,
    size: raw.size,
    style: text(raw.style, 'style', 60),
    label: text(raw.label, 'label', 8) || DEFAULT_LABELS[raw.purpose],
    subject: text(raw.subject, 'subject', 40),
    references: [...new Set(references)],
    placement: validatePlacement(raw.placement),
    textCheck,
  }
}

/**
 * 「提交中」说明文件里第一次发出去的参考图（续交时原样再发，Hub 按参考图字节认「同一份内容」）。
 * 形状不对、张数和参考图对不上：当没有（续交时退回去重新缩）。
 */
function storedPayloads(raw, count) {
  if (!Array.isArray(raw) || raw.length !== count || raw.length > 2) return null
  const limit = Math.ceil(REFERENCE_MAX_BYTES / 3) * 4
  for (const item of raw) {
    if (!isRecord(item) || !REFERENCE_MIMES.has(item.mime) || typeof item.data !== 'string' || item.data === ''
      || item.data.length > limit || !/^[A-Za-z0-9+/]+={0,2}$/.test(item.data)) return null
  }
  return raw.map(item => ({ mime: item.mime, data: item.data }))
}

/** 读进来的说明文件：缺字段补默认，形状不对的整条不要（坏一个只丢这一张）。 */
function storedRecord(raw) {
  if (!isRecord(raw) || raw.v !== RECORD_VERSION || typeof raw.requestKey !== 'string' || !IMAGE_REQUEST_KEY.test(raw.requestKey)
    || !STATUSES.has(raw.status) || typeof raw.accountId !== 'string' || typeof raw.hubOrigin !== 'string'
    || typeof raw.bookDir !== 'string' || !PURPOSES.has(raw.purpose)) return null
  const jobId = typeof raw.jobId === 'string' ? raw.jobId : ''
  if (raw.status === 'submitting' ? jobId !== '' : !IMAGE_JOB_ID.test(jobId)) return null
  const number = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
  const string = (value, max) => typeof value === 'string' ? value.slice(0, max) : ''
  let placement = null
  if (isRecord(raw.placement)) {
    try {
      placement = { ...validatePlacement(raw.placement), state: PLACEMENT_STATES.has(raw.placement.state) ? raw.placement.state : 'pending' }
    } catch {
      placement = null
    }
  }
  // 原图的位置拿来读、拿来删：指到图库外面的整条不要。
  if (isRecord(raw.file) && !(plainSegment(raw.file.folder) && plainSegment(raw.file.name))) return null
  const references = Array.isArray(raw.references) ? raw.references.filter(id => typeof id === 'string' && IMAGE_JOB_ID.test(id)).slice(0, 2) : []
  const file = isRecord(raw.file) && typeof raw.file.sha256 === 'string'
    ? {
        folder: raw.file.folder,
        name: raw.file.name,
        mime: string(raw.file.mime, 40),
        bytes: number(raw.file.bytes),
        width: number(raw.file.width),
        height: number(raw.file.height),
        sha256: raw.file.sha256,
      }
    : null
  return {
    v: RECORD_VERSION,
    jobId,
    requestKey: raw.requestKey,
    accountId: raw.accountId,
    hubOrigin: raw.hubOrigin,
    bookDir: raw.bookDir,
    bookTitle: string(raw.bookTitle, 120),
    purpose: raw.purpose,
    label: string(raw.label, 16) || DEFAULT_LABELS[raw.purpose],
    subject: string(raw.subject, 40),
    prompt: string(raw.prompt, PROMPT_MAX * 2),
    style: string(raw.style, 60),
    model: string(raw.model, 64),
    aspectRatio: string(raw.aspectRatio, 8),
    size: string(raw.size, 4),
    credits: number(raw.credits),
    references,
    // 只有「提交中」带第一次发出去的参考图字节（受理之后的记录不留这一份）。
    ...raw.status === 'submitting' ? { referencePayloads: storedPayloads(raw.referencePayloads, references.length) } : {},
    placement,
    textCheckFor: isRecord(raw.textCheckFor) && typeof raw.textCheckFor.title === 'string'
      ? { title: raw.textCheckFor.title.slice(0, 60), author: string(raw.textCheckFor.author, 40) } : null,
    textCheck: isRecord(raw.textCheck) && ['checking', 'match', 'mismatch', 'unknown'].includes(raw.textCheck.state) ? { ...raw.textCheck } : null,
    status: raw.status,
    chargeStatus: string(raw.chargeStatus, 16) || 'held',
    queueAhead: number(raw.queueAhead),
    createdAt: number(raw.createdAt),
    startedAt: number(raw.startedAt),
    finishedAt: number(raw.finishedAt),
    updatedAt: number(raw.updatedAt),
    error: isRecord(raw.error) && typeof raw.error.code === 'string' ? { code: raw.error.code, message: string(raw.error.message, 300) } : null,
    hubFile: isRecord(raw.hubFile) ? { ...raw.hubFile } : null,
    file,
    saved: raw.saved === true && file !== null,
    delivered: raw.delivered === true,
    retry: isRecord(raw.retry) ? { attempt: number(raw.retry.attempt), nextAt: number(raw.retry.nextAt) } : null,
  }
}

/**
 * @typedef {object} ImageTools - 缩图工具：桌面壳用 Electron nativeImage（同步），手机注入系统解码（异步，回 Promise）；
 *   两种图库都 await。解 PNG / JPEG / WebP。
 * @property {(bytes: Buffer) => ({ width: number, height: number } | null | Promise<{ width: number, height: number } | null>)} size - 解不开回 null
 * @property {(bytes: Buffer, edge: number, quality: number) => (Uint8Array | null | Promise<Uint8Array | null>)} jpeg
 *   - 长边不超过 edge（不放大）的 JPEG；解不开回 null
 */

/**
 * @typedef {object} ImageHub - hub-service 的 image 面（令牌在那边）。
 * @property {() => ({ accountId: string, hubOrigin: string } | null)} account
 * @property {(options?: { force?: boolean }) => Promise<{ enabled: boolean, textCheck: boolean }>} catalog
 * @property {(input: object, accountId: string) => Promise<object>} createJob
 * @property {(id: string, accountId: string, options?: { wait?: number }) => Promise<object>} job - wait：让 Hub 挂着等几秒
 * @property {(id: string, accountId: string) => Promise<object>} cancel
 * @property {(id: string, accountId: string) => Promise<{ bytes: Buffer, mime: string, sha256: string }>} file
 * @property {(id: string, accountId: string) => Promise<object>} received
 * @property {(id: string, expected: object, image: object, accountId: string) => Promise<object>} checkText
 */

/**
 * 建图库。
 * @param {object} options
 * @param {string} options.root - 图库文件夹（按 defaultImageLibraryLocation 算好）
 * @param {ImageHub} options.hub
 * @param {ImageTools} options.tools
 * @param {(record: object) => void} [options.emit] - 每次记录变化发给页面（ImageRecord，删除时 removed: true）
 * @param {(line: string) => void} [options.log] - 只记码，不记提示词、不记令牌
 * @param {() => number} [options.now]
 * @param {number} [options.pollMs] - 两次查任务之间至少隔多久（挂着等回来的不用再等）
 * @param {number} [options.pollWait] - 查任务时让 Hub 挂着等几秒（0 = 不等）
 * @param {boolean} [options.manual] - 测试用：不自己排定时器，只在调 tick() 时走一轮（并等这一轮的步骤做完）
 */
export function createImageLibrary({ root, hub, tools, emit = () => {}, log = () => {}, now = () => Date.now(), pollMs = IMAGE_POLL_MS, pollWait = IMAGE_JOB_WAIT_S, manual = false }) {
  const hidden = path.join(root, '.hermes')
  const dirs = { records: path.join(hidden, 'records'), previews: path.join(hidden, 'previews'), tmp: path.join(hidden, 'tmp') }
  /** @type {Map<string, any>} 任务号 → 说明 */
  const records = new Map()
  /** @type {Map<string, any>} 幂等键 → 还在提交的说明 */
  const submitting = new Map()
  /** @type {Map<string, Promise<unknown>>} 正在提交的幂等键 → 那一次提交（页面这次 create 的，或后台接着提交的）。 */
  const submitFlights = new Map()
  /**
   * 受理没受理说不准的「提交中」（没等到准话的、提交到一半退出的）：这几张在「本书的图」里显示成卡片，
   * 作者能看到后台在接着交、能「现在再试」或撤回。页面刚点、还在第一次提交路上的不算。
   */
  const unsure = new Set()
  /** 后台正在接着问的那几张（幂等键）：卡片上说「正在问」。 */
  const asking = new Set()
  /** 正在存的原图占着的名字（图库文件夹 + 文件名，不分大小写）：同时存的几张不会挑到同一个名字。 */
  const claimedNames = new Set()
  /** 每一张一把锁：同一张同一时间只有一个步骤在跑。 */
  const locks = new Map()
  /** 查任务、确认收到的下一次时间（只在内存：重启后马上再来一次）。 */
  const pollAt = new Map()
  const pollFailures = new Map()
  /**
   * 本机记着的状态就是 Hub 刚回的（可以让 Hub 挂着等了）。Hub 挂着等的是「离开它收到查询那一刻的状态」，
   * 本机落后了它就会挂满 25 秒：受理后 Hub 马上开画，这边还显示「排队中、还能取消」。没对齐的先不挂着问一次。
   */
  const synced = new Set()
  const ackRetry = new Map()
  const checkRetry = new Map()
  const submitRetry = new Map()
  /**
   * 不要了的「提交中」（Hub 明确拒收、过了续交时限），可说明文件还没删掉、也没记下记号的：这次运行里不再交，
   * 后台过一会儿再删（删掉之前说明文件还在，重启后会被当成没交完的再交一次）。
   */
  const dropping = new Set()
  const writeChains = new Map()
  let account = null
  let timer = null
  let ticking = false
  let again = false
  let started = false
  /** 正在启动的那一次（建目录、读说明文件）：没成功就清掉，下一次 start() 重来。 */
  let starting = null
  let disposed = false

  const recordPath = jobId => path.join(dirs.records, `${jobId}.json`)
  const submitPath = requestKey => path.join(dirs.records, `submit-${sha256(requestKey).slice(0, 32)}.json`)
  /** 不要了、当时没删掉的「提交中」说明文件旁边的记号：有它，重启后不再交（说明文件删掉之后才删它）。 */
  const DROPPED = '.dropped'
  const previewPath = (jobId, kind) => path.join(dirs.previews, `${jobId}.${kind}.jpg`)
  const originalOf = record => record.file === null ? null : path.join(root, record.file.folder, record.file.name)
  const mine = record => account !== null && record.accountId === account.accountId && record.hubOrigin === account.hubOrigin

  function refreshAccount() {
    const next = hub.account()
    account = next === null ? null : { accountId: next.accountId, hubOrigin: next.hubOrigin }
    return account
  }

  function publicRecord(record) {
    return {
      jobId: record.jobId,
      requestKey: record.requestKey,
      bookDir: record.bookDir,
      bookTitle: record.bookTitle,
      purpose: record.purpose,
      label: record.label,
      subject: record.subject,
      prompt: record.prompt,
      style: record.style,
      model: record.model,
      aspectRatio: record.aspectRatio,
      size: record.size,
      credits: record.credits,
      // 「再画一次」照这一张重画：参考图（图库里的任务号）和书名核对要对的字也得带上。
      references: [...record.references],
      textCheckFor: record.textCheckFor === null ? null : { ...record.textCheckFor },
      status: record.status,
      chargeStatus: record.chargeStatus,
      queueAhead: record.queueAhead,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      updatedAt: record.updatedAt,
      error: record.error === null ? null : { ...record.error },
      file: record.saved && record.file !== null
        ? { name: record.file.name, mime: record.file.mime, bytes: record.file.bytes, width: record.file.width, height: record.file.height }
        : null,
      // 下载失败的：第几次、下一次什么时候。说不准受理没有的「提交中」：问过几次、下一次什么时候问（0 = 正在问）。
      retry: record.status === 'downloading' && record.retry !== null ? { ...record.retry }
        : record.status === 'submitting' && unsure.has(record.requestKey)
          ? { attempt: submitRetry.get(record.requestKey)?.attempt ?? 0, nextAt: asking.has(record.requestKey) ? 0 : submitRetry.get(record.requestKey)?.nextAt ?? 0 }
          : null,
      textCheck: record.textCheck === null ? null : { ...record.textCheck },
      placement: record.placement === null ? null : { ...record.placement },
      mine: mine(record),
    }
  }

  function announce(record, extra) {
    try {
      emit(extra === undefined ? publicRecord(record) : { ...publicRecord(record), ...extra })
    } catch {
      // 页面可能正在关。
    }
  }

  /** 把写好的临时文件换到位（目标在就换掉）。杀毒软件、资源管理器预览偶尔占着文件：等一下再来。 */
  async function moveInto(temp, file) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, file)
        return
      } catch (error) {
        if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error
        await delay(60 * (attempt + 1))
      }
    }
  }

  async function writeAtomic(file, data) {
    const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(temp, data)
    try {
      await moveInto(temp, file)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }

  /** 同一个说明文件的写按先后排队。 */
  function persist(record) {
    const file = record.jobId === '' ? submitPath(record.requestKey) : recordPath(record.jobId)
    const snapshot = JSON.stringify(record, null, 2)
    const previous = writeChains.get(file) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(() => writeAtomic(file, snapshot))
    const tail = task.catch(() => {})
    writeChains.set(file, tail)
    void tail.then(() => { if (writeChains.get(file) === tail) writeChains.delete(file) })
    return task
  }

  function withLock(jobId, work) {
    const previous = locks.get(jobId) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(work)
    const tail = run.catch(() => {})
    locks.set(jobId, tail)
    void tail.then(() => { if (locks.get(jobId) === tail) locks.delete(jobId) })
    return run
  }

  function recordOf(jobId) {
    if (typeof jobId !== 'string' || !IMAGE_JOB_ID.test(jobId)) throw invalid('jobId 不对')
    const record = records.get(jobId)
    if (record === undefined) throw new ImageLibraryError('IMAGE_NOT_FOUND', '图库里没有这张图')
    return record
  }

  async function exists(file) {
    try {
      await stat(file)
      return true
    } catch {
      return false
    }
  }

  async function cleanResidue() {
    const stale = async (dir, keep) => {
      let names = []
      try { names = await readdir(dir) } catch { return }
      for (const name of names) {
        if (keep(name)) continue
        const file = path.join(dir, name)
        try {
          const info = await stat(file)
          if (info.isFile() && now() - info.mtimeMs > RESIDUE_MS) await rm(file, { force: true })
        } catch {
          // 别的进程正拿着：下次启动再清。
        }
      }
    }
    await stale(dirs.tmp, () => false)
    await stale(dirs.records, name => name.endsWith('.json') || name.endsWith(`.json${DROPPED}`))
    await stale(dirs.previews, name => name.endsWith('.jpg') && records.has(name.split('.')[0]))
  }

  const backoff = attempt => Math.min(RETRY_FIRST_MS * 2 ** (attempt - 1), RETRY_MAX_MS)
  function later(map, jobId) {
    const attempt = (map.get(jobId)?.attempt ?? 0) + 1
    map.set(jobId, { attempt, nextAt: now() + backoff(attempt) })
  }
  /** 「已收到」、书名核对：过 30 秒再试，不翻倍。 */
  function retryLater(map, jobId) {
    map.set(jobId, { attempt: (map.get(jobId)?.attempt ?? 0) + 1, nextAt: now() + RETRY_LATER_MS })
  }

  /**
   * 启动：建目录、读说明文件、清残留、开始续取（等账号确认后才真正去 Hub）。
   * 建目录、读目录失败（磁盘满了、没有权限、所在的盘没接上）就照实抛出，不算启动过：处理好之后再 start() 一次就行。
   */
  function start() {
    if (started) return Promise.resolve()
    starting ??= load().finally(() => { starting = null })
    return starting
  }

  async function load() {
    await mkdir(dirs.records, { recursive: true })
    await mkdir(dirs.previews, { recursive: true })
    await mkdir(dirs.tmp, { recursive: true })
    const names = await readdir(dirs.records)
    const dropped = new Set(names.filter(name => name.endsWith(`.json${DROPPED}`)).map(name => name.slice(0, -DROPPED.length)))
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      if (dropped.has(name)) {
        // 撤回过、Hub 拒收过的「提交中」，当时说明文件没删掉：不再交，这时再删一次（删掉了才删记号）。
        await rm(path.join(dirs.records, name), { force: true })
          .then(() => rm(path.join(dirs.records, `${name}${DROPPED}`), { force: true }))
          .catch(() => {})
        continue
      }
      try {
        const record = storedRecord(JSON.parse(await readFile(path.join(dirs.records, name), 'utf8')))
        if (record === null) {
          log(`image library: skipped an unreadable record (${name})`)
          continue
        }
        if (record.status === 'submitting') {
          // 提交到一半退出的：受理没受理说不准，在「本书的图」里显示，后台接着交。
          submitting.set(record.requestKey, record)
          unsure.add(record.requestKey)
        } else {
          records.set(record.jobId, record)
        }
      } catch {
        log(`image library: skipped an unreadable record (${name})`)
      }
    }
    // 已经记成图的那一次留下的「提交中」（受理那一刻说明文件没删掉，或删之前程序退出了）：不再交（再交只会拿回同一张），
    // 也不显示成「提交中」，后台到点删掉（tick 里的 dropping）。
    const adopted = new Set([...records.values()].map(record => `${record.accountId}\n${record.hubOrigin}\n${record.requestKey}`))
    for (const pending of submitting.values()) {
      if (!adopted.has(`${pending.accountId}\n${pending.hubOrigin}\n${pending.requestKey}`)) continue
      unsure.delete(pending.requestKey)
      dropping.add(pending.requestKey)
    }
    started = true
    await cleanResidue()
    refreshAccount()
    kick()
  }

  // ── 后台取图 ──────────────────────────────────────────────────────────

  function due(record, at) {
    if (!mine(record)) return null
    if (ACTIVE.has(record.status)) return pollAt.get(record.jobId) ?? at
    if (record.status === 'downloading') return record.retry?.nextAt ?? at
    if (record.status === 'done') {
      if (!record.delivered) return ackRetry.get(record.jobId)?.nextAt ?? at
      if (textCheckPending(record)) return checkRetry.get(record.jobId)?.nextAt ?? at
    }
    return null
  }

  const textCheckPending = record => record.status === 'done' && record.saved && record.textCheckFor !== null
    && (record.textCheck === null || record.textCheck.state === 'checking')

  /** 下一次该做事的时间；没事可做为 null（不空转）。正在跑的那几张不算：它们做完会自己叫醒取图器。 */
  function nextDue(at) {
    let next = Infinity
    for (const record of records.values()) if (!locks.has(record.jobId)) next = Math.min(next, due(record, at) ?? Infinity)
    for (const pending of submitting.values()) {
      if (dropping.has(pending.requestKey) || (mine(pending) && !submitFlights.has(pending.requestKey))) next = Math.min(next, submitRetry.get(pending.requestKey)?.nextAt ?? at)
    }
    return next
  }

  function kick() {
    if (disposed || !started) return
    if (ticking) {
      again = true
      return
    }
    schedule(0)
  }

  function schedule(ms) {
    if (manual) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; void tick() }, ms)
    timer.unref?.()
  }

  async function tick() {
    if (disposed || ticking) return
    ticking = true
    again = false
    /**
     * 这一轮开起来的步骤（续交「提交中」的也算一个）：不在这里等它们（查任务可能挂着等 25 秒、建任务最长 60 秒，
     * 不能挡住别的图），做完各自叫醒取图器。
     */
    const launched = []
    const busy = () => locks.size + submitFlights.size
    try {
      refreshAccount()
      // 不要了、说明文件当时没删掉的「提交中」：到点再删一次（不用等账号，也不再交）。
      for (const key of [...dropping]) {
        const pending = submitting.get(key)
        if (pending === undefined) dropping.delete(key)
        else if ((submitRetry.get(key)?.nextAt ?? 0) <= now()) await dropSubmission(pending)
      }
      if (account !== null) {
        const at = now()
        for (const pending of [...submitting.values()]) {
          if (!mine(pending) || submitFlights.has(pending.requestKey) || dropping.has(pending.requestKey) || (submitRetry.get(pending.requestKey)?.nextAt ?? 0) > at) continue
          if (at - pending.createdAt > SUBMIT_TTL_MS) {
            await dropSubmission(pending)
            continue
          }
          if (busy() >= MAX_STEPS) break
          launched.push(resubmit(pending).finally(() => { kick() }))
        }
        const work = [...records.values()].filter(record => !locks.has(record.jobId) && (due(record, at) ?? Infinity) <= at)
        for (const record of work) {
          if (busy() >= MAX_STEPS) break
          launched.push(withLock(record.jobId, () => step(record)).catch(error => {
            log(`image library: step failed (${error?.code ?? 'ERROR'})`)
          }).finally(() => { kick() }))
        }
      }
    } finally {
      ticking = false
      if (!disposed) {
        if (again) {
          schedule(0)
        } else {
          const at = now()
          const next = nextDue(at)
          if (Number.isFinite(next)) schedule(Math.min(Math.max(next - at, 250), RETRY_MAX_MS))
        }
      }
    }
    // 测试：这一轮的步骤做完再回（真机不等，取图器靠定时器和 kick 往下走）。
    if (manual) await Promise.all(launched)
  }

  async function step(record) {
    if (!records.has(record.jobId) || !mine(record)) return
    if (ACTIVE.has(record.status)) await poll(record)
    if (record.status === 'downloading' && (record.retry === null || record.retry.nextAt <= now())) await download(record)
    if (record.status === 'done' && !record.delivered && (ackRetry.get(record.jobId)?.nextAt ?? 0) <= now()) await acknowledge(record)
    if (textCheckPending(record) && (checkRetry.get(record.jobId)?.nextAt ?? 0) <= now()) await runTextCheck(record)
  }

  const waiting = error => error instanceof HubError && ['ACCOUNT_CHANGED', 'LLM_LOGIN_REQUIRED'].includes(error.code)

  /**
   * 判丢之前再认一次账号：Hub 对别的账号的任务一律回「不存在」，步骤跑到一半换了号，回来的「不存在 / 已过期」
   * 不能记成丢了（hub-service 已经把途中换号改成 ACCOUNT_CHANGED，这里再保一道）。
   */
  function stillMine(record) {
    refreshAccount()
    return mine(record)
  }

  async function poll(record) {
    const startedAt = now()
    const held = synced.has(record.jobId)
    let view
    try {
      view = await hub.job(record.jobId, record.accountId, held ? { wait: pollWait } : {})
    } catch (error) {
      synced.delete(record.jobId)
      if (waiting(error) || !stillMine(record)) {
        pollAt.set(record.jobId, now() + pollMs)
        return
      }
      if (error instanceof HubError && error.code === 'IMAGE_JOB_NOT_FOUND') {
        await finish(record, 'expired', { code: 'IMAGE_JOB_NOT_FOUND', message: GONE_TEXT })
        return
      }
      const attempt = (pollFailures.get(record.jobId) ?? 0) + 1
      pollFailures.set(record.jobId, attempt)
      pollAt.set(record.jobId, now() + Math.min(RETRY_FIRST_MS * 2 ** (attempt - 1), POLL_RETRY_MAX_MS))
      log(`image library: poll failed (${error?.code ?? 'ERROR'})`)
      return
    }
    pollFailures.delete(record.jobId)
    // 挂着等到点回来的马上再挂；马上就回、状态也没变的（旧 Hub 不认 wait）离上一次至少隔 pollMs 再查。
    pollAt.set(record.jobId, Math.max(startedAt + pollMs, now()))
    const was = record.status
    await applyView(record, view)
    synced.add(record.jobId)
    // 刚对齐（不挂着问的那一次）或状态刚变：本机和 Hub 一致了，马上挂着等下一次变化。
    if (!held || record.status !== was) pollAt.set(record.jobId, now())
  }

  async function finish(record, status, error) {
    record.status = status
    record.error = error
    record.retry = null
    record.finishedAt = record.finishedAt || now()
    record.updatedAt = now()
    await persist(record)
    announce(record)
  }

  /** 把 Hub 的任务视图记下来（只进不退）。 */
  async function applyView(record, view) {
    const status = view.status === 'succeeded' ? 'downloading' : view.status
    if (TERMINAL.has(record.status) || STATUS_ORDER[status] < STATUS_ORDER[record.status]) return false
    const before = JSON.stringify(record)
    record.status = status
    record.chargeStatus = view.chargeStatus
    record.queueAhead = view.queueAhead
    if (view.credits > 0) record.credits = view.credits
    if (view.startedAt > 0) record.startedAt = view.startedAt
    if (view.finishedAt > 0) record.finishedAt = view.finishedAt
    if (view.file !== null) record.hubFile = view.file
    record.error = status === 'failed' || status === 'cancelled'
      ? view.error ?? { code: 'IMAGE_UPSTREAM_ERROR', message: '这张没画成；本次没有扣张数' }
      : null
    if (JSON.stringify(record) === before) return false
    record.updatedAt = now()
    await persist(record)
    announce(record)
    return true
  }

  /** 上次已经存好（存完还没来得及记下就退出了）：认这份。 */
  async function adoptSaved(record) {
    const file = originalOf(record)
    if (file === null || record.file.sha256 === '') return false
    try {
      if (sha256(await readFile(file)) !== record.file.sha256) return false
    } catch {
      return false
    }
    await completeSave(record)
    return true
  }

  async function completeSave(record) {
    record.saved = true
    record.status = 'done'
    record.chargeStatus = 'charged'
    record.retry = null
    record.error = null
    record.finishedAt = record.finishedAt || now()
    if (record.placement !== null && record.placement.state === 'pending') record.placement.state = record.placement.auto ? 'pending' : 'offered'
    record.updatedAt = now()
    await persist(record)
    announce(record)
  }

  async function makePreviews(jobId, bytes) {
    for (const [kind, edge, quality] of [['preview', PREVIEW_EDGE, 82], ['thumb', THUMB_EDGE, 80]]) {
      try {
        const small = bytesOf(await tools.jpeg(bytes, edge, quality))
        if (small !== null) await writeAtomic(previewPath(jobId, kind), small)
      } catch {
        // WebP 等解不开的：读预览时直接给原图。
      }
    }
  }

  const nameKey = (folder, name) => `${folder}/${name}`.toLowerCase()

  /** 这个名字有人用了吗：别的说明文件记着（存好的、定了名还没存完的），或者正有一张在存。 */
  function nameTaken(record, folder, name) {
    const key = nameKey(folder, name)
    if (claimedNames.has(key)) return true
    for (const other of records.values()) {
      if (other !== record && other.file !== null && nameKey(other.file.folder, other.file.name) === key) return true
    }
    return false
  }

  /**
   * 给这张挑一个没人用的文件名并占住：先在内存里占（同步，两张同时挑也挑不到一起），再看盘上有没有。
   * 同书、同用途、同一分钟画好的两张：一张叫「…封面.jpg」，另一张叫「…封面（2）.jpg」。用完从 claimedNames 里放掉。
   * @param {Set<string>} skip - 这一次已经试过、盘上被别人占了的
   */
  async function claimName(record, folder, name, skip) {
    const ext = path.extname(name)
    const stem = name.slice(0, name.length - ext.length)
    for (let index = 1; index < 1000; index += 1) {
      const candidate = index === 1 ? name : `${stem}（${index}）${ext}`
      const key = nameKey(folder, candidate)
      if (skip.has(key) || nameTaken(record, folder, candidate)) continue
      claimedNames.add(key)
      if (!await exists(path.join(root, folder, candidate))) return candidate
      claimedNames.delete(key)
    }
    const fallback = `${stem} ${randomBytes(3).toString('hex')}${ext}`
    claimedNames.add(nameKey(folder, fallback))
    return fallback
  }

  async function download(record) {
    if (await adoptSaved(record)) return
    let file
    try {
      file = await hub.file(record.jobId, record.accountId)
    } catch (error) {
      return downloadFailed(record, error)
    }
    const kind = sniffImage(file.bytes)
    const digest = sha256(file.bytes)
    const expected = file.sha256 || record.hubFile?.sha256 || ''
    if (kind === null || (expected !== '' && digest !== expected)) {
      return downloadFailed(record, new ImageLibraryError('IMAGE_FILE_CORRUPT', '下载的图片不完整，稍后自动重试'))
    }
    /** 这一次在内存里占着的名字：存完（名字记进说明文件、这张自己占着了）或没存成都放掉。 */
    const claimed = []
    try {
      const folder = bookFolderName(record.bookDir, record.bookTitle)
      const folderPath = path.join(root, folder)
      await mkdir(folderPath, { recursive: true })
      // 上次已经定好、记进说明文件的名字（存到一半退出的）接着用：那个文件是这张自己的，换掉也不丢别人的图。
      const planned = record.file !== null && record.file.sha256 === digest && record.file.folder === folder
        && !nameTaken(record, folder, record.file.name) ? record.file.name : null
      const wanted = imageFileName({ createdAt: record.createdAt, label: record.label, subject: record.subject, ext: kind.ext })
      const tried = new Set()
      let name = planned
      if (name === null) {
        name = await claimName(record, folder, wanted, tried)
        claimed.push(nameKey(folder, name))
      }
      let size = null
      try { size = await tools.size(file.bytes) } catch { size = null }
      record.file = {
        folder,
        name,
        mime: kind.mime,
        bytes: file.bytes.length,
        width: size?.width ?? record.hubFile?.width ?? 0,
        height: size?.height ?? record.hubFile?.height ?? 0,
        sha256: digest,
      }
      record.saved = false
      // 先记下要存成哪个文件，再写图：中途退出时下次认得这份，不会多出一个「（2）」。
      await persist(record)
      const temp = path.join(dirs.tmp, `${record.jobId}.part`)
      await writeFile(temp, file.bytes)
      for (;;) {
        const target = path.join(folderPath, name)
        if (name !== planned) {
          // 新挑的名字先在盘上独占一个空文件（wx：有了就失败），再把下好的图换上去：
          // 挑完名字之后盘上才冒出来的同名文件（作者自己放进来的）也不会被盖掉，换下一个名字。
          try {
            await writeFile(target, '', { flag: 'wx' })
          } catch (error) {
            if (error?.code !== 'EEXIST') throw error
            tried.add(nameKey(folder, name))
            name = await claimName(record, folder, wanted, tried)
            claimed.push(nameKey(folder, name))
            record.file = { ...record.file, name }
            await persist(record)
            continue
          }
          try {
            await moveInto(temp, target)
          } catch (error) {
            // 占位的空文件不留在作者的文件夹里；名字还记在这张的说明文件里，下次接着用。
            await rm(target, { force: true }).catch(() => {})
            throw error
          }
        } else {
          await moveInto(temp, target)
        }
        break
      }
    } catch (error) {
      log(`image library: save failed (${error?.code ?? 'ERROR'})`)
      return downloadFailed(record, new ImageLibraryError('IMAGE_SAVE_FAILED', '存不进图库文件夹（磁盘满了或没有权限），稍后自动重试'))
    } finally {
      for (const key of claimed) claimedNames.delete(key)
    }
    await makePreviews(record.jobId, file.bytes)
    await completeSave(record)
    ackRetry.delete(record.jobId)
    await acknowledge(record)
  }

  async function downloadFailed(record, error) {
    if (waiting(error) || !stillMine(record)) return
    const code = error instanceof HubError ? error.code : ''
    // 只有 Hub 说云端已经没有这份了才算丢了（和 WriterX 一样）；别的失败都按退避自动再下，直到云端过期。
    if (code === 'IMAGE_FILE_EXPIRED' || code === 'IMAGE_JOB_NOT_FOUND') {
      await finish(record, 'expired', { code, message: code === 'IMAGE_FILE_EXPIRED' ? EXPIRED_TEXT : GONE_TEXT })
      return
    }
    if (code === 'IMAGE_NOT_READY') {
      // Hub 说其实还没画好：回到「正在画」，按平常的节奏再查，不算下载失败。
      record.status = 'running'
      record.retry = null
      record.error = null
      record.updatedAt = now()
      synced.delete(record.jobId)
      pollAt.set(record.jobId, now() + pollMs)
      await persist(record)
      announce(record)
      return
    }
    const attempt = (record.retry?.attempt ?? 0) + 1
    record.retry = { attempt, nextAt: now() + backoff(attempt) }
    record.error = { code: typeof error?.code === 'string' ? error.code : 'NETWORK', message: '还没存到本机，会自动重试' }
    record.updatedAt = now()
    log(`image library: download failed (${record.error.code}), retry ${attempt}`)
    await persist(record)
    announce(record)
  }

  async function acknowledge(record) {
    try {
      await hub.received(record.jobId, record.accountId)
    } catch (error) {
      if (waiting(error)) return
      // 云端已经没有这份、任务行已清理，或旧版 Hub 没有这个接口（它按保留期自己删）：都不用再告诉。
      if (!(error instanceof HubError && ['IMAGE_FILE_EXPIRED', 'IMAGE_JOB_NOT_FOUND', 'NOT_FOUND'].includes(error.code))) {
        retryLater(ackRetry, record.jobId)
        return
      }
    }
    ackRetry.delete(record.jobId)
    record.delivered = true
    await persist(record)
  }

  /** @param {object} record @param {{ manual?: boolean }} [options] - manual：作者点的「重新核对」，连不上就当场说，不在后台再试 */
  async function runTextCheck(record, { manual = false } = {}) {
    const expected = record.textCheckFor
    let catalog = null
    try { catalog = await hub.catalog() } catch { catalog = null }
    if (catalog === null) {
      retryLater(checkRetry, record.jobId)
      return
    }
    checkRetry.delete(record.jobId)
    if (catalog.textCheck !== true) {
      // 管理端没配识图模型：不核对，也不再试。
      record.textCheckFor = null
      record.textCheck = null
      await persist(record)
      announce(record)
      return
    }
    record.textCheck = { state: 'checking' }
    await persist(record)
    announce(record)
    let result
    try {
      const original = await readFile(originalOf(record))
      let small = null
      try { small = bytesOf(await tools.jpeg(original, CHECK_EDGE, 85)) } catch { small = null }
      const image = small !== null && small.length <= CHECK_MAX_BYTES
        ? { mime: 'image/jpeg', data: small.toString('base64') }
        : original.length <= CHECK_MAX_BYTES ? { mime: record.file.mime, data: original.toString('base64') } : null
      result = image === null
        ? { available: false, reason: 'too_large' }
        : await hub.checkText(record.jobId, expected, image, record.accountId)
    } catch (error) {
      if (waiting(error) || (error?.code === 'NETWORK' && !manual)) {
        // 后台核对暂时连不上：过 30 秒再核对，不算核对失败（和 WriterX 一样）。
        record.textCheck = null
        if (!waiting(error)) retryLater(checkRetry, record.jobId)
        await persist(record)
        announce(record)
        return
      }
      result = { available: false, reason: error?.code === 'NETWORK' ? 'network' : error?.code === 'RATE_LIMITED' ? 'rate_limited' : 'error' }
    }
    record.textCheck = result.available
      ? { state: result.titleMatch ? 'match' : 'mismatch', read: result.title, author: result.author, authorMatch: result.authorMatch }
      : { state: 'unknown', reason: result.reason || 'unavailable' }
    record.updatedAt = now()
    await persist(record)
    announce(record)
  }

  // ── 提交 ──────────────────────────────────────────────────────────────

  async function referencePayloads(ids) {
    const payloads = []
    for (const id of ids) {
      const source = records.get(id)
      if (source === undefined || !source.saved) throw invalid('参考图要用图库里已经画好的图')
      let bytes
      try {
        bytes = await readFile(originalOf(source))
      } catch {
        throw new ImageLibraryError('IMAGE_NOT_FOUND', '参考图在图库里找不到了')
      }
      let small = null
      try { small = bytesOf(await tools.jpeg(bytes, REFERENCE_EDGE, 88)) } catch { small = null }
      if (small !== null && small.length <= REFERENCE_MAX_BYTES) {
        payloads.push({ mime: 'image/jpeg', data: small.toString('base64') })
      } else {
        const kind = sniffImage(bytes)
        if (kind === null || bytes.length > REFERENCE_MAX_BYTES) throw new ImageLibraryError('INVALID_ARGS', '参考图太大了')
        payloads.push({ mime: kind.mime, data: bytes.toString('base64') })
      }
    }
    return payloads
  }

  function hubInput(record, references) {
    return {
      requestKey: record.requestKey,
      model: record.model,
      prompt: record.prompt,
      aspectRatio: record.aspectRatio,
      size: record.size,
      purpose: record.purpose,
      references,
    }
  }

  /** Hub 受理了：说明文件从「提交中」换成任务号那一份。 */
  async function adoptView(pending, view) {
    submitting.delete(pending.requestKey)
    dropping.delete(pending.requestKey)
    // 页面上那张「提交中」的卡（说不准的才有）：换成这张任务
    const shown = unsure.delete(pending.requestKey)
    const existing = records.get(view.id)
    if (existing !== undefined) {
      if (shown) announce(existing)
      await retireSubmission(pending)
      return existing
    }
    // 第一次发出去的参考图字节只给续交用：受理了，正式记录里不留这一份。
    const { referencePayloads: _payloads, ...fields } = pending
    const record = { ...fields, jobId: view.id, status: 'queued', updatedAt: now() }
    records.set(record.jobId, record)
    // applyView 只在有变化时写；受理这一刻一定要落一份。
    if (!await applyView(record, view)) {
      await persist(record)
      announce(record)
    }
    await retireSubmission(pending)
    // 受理时回的状态转眼就旧（Hub 受理后马上开画）：马上不挂着问一次，对齐了再挂着等。
    pollAt.set(record.jobId, now())
    kick()
    return record
  }

  /**
   * 受理了，「提交中」的说明文件不要了。删不掉、旁边的记号也写不进去（被占着、没有权限、磁盘满）：当成一张不要了的
   * 「提交中」留在内存里，后台到点再删（tick 里的 dropping），不再交——不然它留到重启被再交一次，Hub 回的还是这一张，
   * 作者已经移出的图会被建回来。移出这张图时也会先清它（clearLeftover）。
   */
  async function retireSubmission(pending) {
    const key = pending.requestKey
    if (await forgetSubmission(key)) {
      submitRetry.delete(key)
      return
    }
    submitting.set(key, pending)
    dropping.add(key)
    retryLater(submitRetry, key)
    log('image library: an accepted submission note could not be removed yet; trying again later')
  }

  /**
   * Hub 说这个幂等键之前交过别的内容（多半是旧版本没存参考图字节的「提交中」，重新缩出来的图和当初不一样）：那一次
   * 已经受理、占了张数。按幂等键查回那一张（只读，不扣张数）。查不到（对不上）、查不了（连不上、旧 Hub 没有查回接口）
   * 就把原来的冲突错误抛回去：调用方按「说不准」留着，过一会儿再问，绝不撤。
   */
  async function lookupConflicted(pending, conflict) {
    if (typeof hub.lookup !== 'function') throw conflict
    try {
      return await hub.lookup(pending.requestKey, pending.accountId)
    } catch (error) {
      log(`image library: a key the Hub had taken with other content could not be looked up (${error?.code ?? 'ERROR'})`)
      throw conflict
    }
  }

  /**
   * 「提交中」的说明文件不要了：删掉；删不掉（Windows 上常是杀毒、索引正拿着它）就在旁边放一个记号，重启后不再交。
   * 两样都做不到才回 false——这时说明文件还在，重启后会被当成没交完的。
   */
  async function forgetSubmission(requestKey) {
    const file = submitPath(requestKey)
    // 排在它前面的写先落完，免得删掉以后又被写回来。
    await writeChains.get(file)?.catch(() => {})
    try {
      await rm(file, { force: true, maxRetries: 3, retryDelay: 60 })
      await rm(`${file}${DROPPED}`, { force: true }).catch(() => {})
      return true
    } catch {
      try {
        await writeFile(`${file}${DROPPED}`, String(now()))
        return true
      } catch {
        return false
      }
    }
  }

  /**
   * 「提交中」不要了：先把「不再交」落到磁盘（forgetSubmission），落下了才从内存拿掉、收起页面上那张卡（说不准的才有）。
   * 落不下时：strict（作者点的撤回）原样留着，回 false 让作者知道没撤成；其余（Hub 明确拒收、过了续交时限）这次运行里
   * 不再交、卡片收起，后台过一会儿再删。
   * @returns {Promise<boolean>} 落到磁盘了没有
   */
  async function dropSubmission(pending, { strict = false } = {}) {
    const key = pending.requestKey
    if (submitting.get(key) !== pending) return true
    dropping.add(key)
    const forgotten = await forgetSubmission(key)
    const current = submitting.get(key)
    if (current !== pending) {
      // 删的时候作者用同一个幂等键又交了一次（新的一张接替了它）：新那一张的说明文件写回去、记号去掉。
      if (current !== undefined) {
        await rm(`${submitPath(key)}${DROPPED}`, { force: true }).catch(() => {})
        await persist(current).catch(() => {})
      }
      return true
    }
    if (!forgotten) {
      if (strict) {
        dropping.delete(key)
        return false
      }
      retryLater(submitRetry, key)
      if (unsure.delete(key)) announce(pending, { removed: true })
      log('image library: a dropped submission could not be removed yet; trying again later')
      return false
    }
    submitting.delete(key)
    dropping.delete(key)
    submitRetry.delete(key)
    if (unsure.delete(key)) announce(pending, { removed: true })
    return true
  }

  /** 记下这一次提交在路上：同一个幂等键的 create 等它问完，后台不再另开一次。 */
  function inFlight(requestKey, flight) {
    submitFlights.set(requestKey, flight)
    void flight.catch(() => {}).finally(() => { if (submitFlights.get(requestKey) === flight) submitFlights.delete(requestKey) })
    return flight
  }

  /**
   * 建任务：先记一条「提交中」（重启后接着提交），Hub 受理后换成任务视图。
   * - Hub 一定没受理（请求没发出去、Hub 明确拒绝）：照常抛错、不留记录（页面用同一个幂等键重试）。
   * - 受理没受理说不准（超时、回复断了、Hub 出错、半路换号）：「提交中」留着，后台用同一个幂等键接着问——
   *   受理过就拿回那一张，没受理就这时交上去；抛给页面的话说清会接着交、不会重复扣。不留的话，Hub 那边占着、
   *   之后扣了的那张本机没有记录，永远没人去取。
   * - 同一个幂等键正在提交（后台正接着问，或页面连点了两下）：等它问完，受理了就回那一张。
   */
  async function create(raw) {
    const input = validateCreateInput(raw)
    const key = input.requestKey
    let current
    for (;;) {
      current = refreshAccount()
      if (current === null) throw new HubError('LLM_LOGIN_REQUIRED', '请先登录账号。', 401)
      for (const record of records.values()) {
        if (record.requestKey === key && record.accountId === current.accountId && record.hubOrigin === current.hubOrigin) return publicRecord(record)
      }
      const flight = submitFlights.get(key)
      if (flight === undefined) break
      await flight.catch(() => {})
    }
    const kept = submitting.get(key)
    if (kept !== undefined && (kept.accountId !== current.accountId || kept.hubOrigin !== current.hubOrigin)) {
      // 别的账号提交到一半的那一张还留着（换回去会接着交）：不拿现在的账号盖掉它。
      throw new ImageLibraryError('IMAGE_NOT_MINE', '这张是用另一个账号提交的，换回那个账号会接着提交。要用现在的账号画，请再点一次生成。')
    }
    return inFlight(key, submitNew(input, current, kept))
  }

  /**
   * @param {object} input - validateCreateInput 的结果
   * @param {{ accountId: string, hubOrigin: string }} current
   * @param {object | undefined} kept - 同一个幂等键还留着的「提交中」（作者点了「重试」）：参考图沿用它第一次发出去的字节
   */
  async function submitNew(input, current, kept) {
    // Hub 按参考图字节认「同一份内容」：同一个幂等键再交一次，必须是第一次那几张字节，不然 Hub 回内容冲突。
    const reuse = kept !== undefined && Array.isArray(kept.referencePayloads)
      && kept.references.length === input.references.length && kept.references.every((id, index) => id === input.references[index])
    const references = reuse ? kept.referencePayloads : await referencePayloads(input.references)
    const at = now()
    const pending = {
      v: RECORD_VERSION,
      jobId: '',
      requestKey: input.requestKey,
      accountId: current.accountId,
      hubOrigin: current.hubOrigin,
      bookDir: input.bookDir,
      bookTitle: input.bookTitle,
      purpose: input.purpose,
      label: input.label,
      subject: input.subject,
      prompt: input.prompt,
      style: input.style,
      model: input.model,
      aspectRatio: input.aspectRatio,
      size: input.size,
      credits: 0,
      references: input.references,
      // 第一次发出去的参考图（续交、重启后接着交都原样再发）；受理之后不留。
      referencePayloads: references,
      placement: input.placement,
      textCheckFor: input.textCheck,
      textCheck: null,
      status: 'submitting',
      chargeStatus: 'held',
      queueAhead: 0,
      createdAt: at,
      startedAt: 0,
      finishedAt: 0,
      updatedAt: at,
      error: null,
      hubFile: null,
      file: null,
      saved: false,
      delivered: false,
      retry: null,
    }
    // 同一个幂等键之前不要了（Hub 拒收过、当时说明文件没删掉）：作者又点了，它就不再是「不要了的」——
    // 后台别再删它，旁边的记号也得先去掉，不然重启后这一张会被跳过。
    dropping.delete(pending.requestKey)
    submitting.set(pending.requestKey, pending)
    submitRetry.delete(pending.requestKey)
    try {
      await rm(`${submitPath(pending.requestKey)}${DROPPED}`, { force: true })
      await persist(pending)
    } catch {
      submitting.delete(pending.requestKey)
      throw new ImageLibraryError('IMAGE_LIBRARY_UNAVAILABLE', '图库文件夹写不进去，这次没有提交')
    }
    let view
    try {
      view = await hub.createJob(hubInput(pending, references), current.accountId)
    } catch (error) {
      // 这个键之前交过别的内容：那一次受理了，查回来就是它；查不到、查不了按说不准往下走（留着，后台过一会儿再问）
      const taken = isConflict(error) ? await lookupConflicted(pending, error).catch(() => undefined) : undefined
      if (taken !== undefined) return publicRecord(await adoptView(pending, taken))
      if (surelyNotAccepted(error)) {
        await dropSubmission(pending)
        throw error
      }
      // 受理没受理说不准：「提交中」留着，过一会儿后台用同一个幂等键接着问（换了号的等那个账号回来）；
      // 「本书的图」里出一张卡，作者看得到、能撤回。
      later(submitRetry, pending.requestKey)
      if (submitting.get(pending.requestKey) === pending) {
        unsure.add(pending.requestKey)
        announce(pending)
      }
      kick()
      log(`image library: a submission got no clear answer (${error?.code ?? 'ERROR'}), asking again later`)
      if (error?.code === 'ACCOUNT_CHANGED') throw new HubError('ACCOUNT_CHANGED', SUBMIT_SWITCHED_TEXT, 409)
      throw Object.assign(new HubError('NETWORK', SUBMIT_UNSURE_TEXT, undefined), error?.timedOut === true ? { timedOut: true } : {})
    }
    return publicRecord(await adoptView(pending, view))
  }

  /**
   * 后台接着交「提交中」的那一张（重启后、受理没受理说不准的）：同一个幂等键，受理过的拿回同一张。
   * Hub 明确不收（余额、内容……）才不留；连不上、限流、Hub 出错、换了号、登录失效都过一会儿再问。
   */
  function resubmit(pending) {
    asking.add(pending.requestKey)
    const flight = inFlight(pending.requestKey, (async () => {
      try {
        // 第一次发出去的那几张参考图原样再发（旧的说明文件没存字节的，才重新缩）。
        const references = pending.referencePayloads ?? await referencePayloads(pending.references)
        // 这个键之前交过别的内容：那一次受理了，查回来记下；查不到、查不了就抛回冲突，下面按「过一会儿再问」处理
        const view = await hub.createJob(hubInput(pending, references), pending.accountId)
          .catch(error => isConflict(error) ? lookupConflicted(pending, error) : Promise.reject(error))
        await adoptView(pending, view)
      } catch (error) {
        if (submitting.get(pending.requestKey) !== pending) return
        if (hubRefused(error) && error.status !== 429 && !waiting(error) && error.code !== 'UNAUTHORIZED') {
          await dropSubmission(pending)
          log(`image library: an interrupted submission was dropped (${error?.code ?? 'ERROR'})`)
        } else {
          later(submitRetry, pending.requestKey)
          asking.delete(pending.requestKey)
          if (unsure.has(pending.requestKey)) announce(pending)
        }
      } finally {
        asking.delete(pending.requestKey)
      }
    })())
    // 卡片上说「正在问」。
    if (unsure.has(pending.requestKey)) announce(pending)
    return flight
  }

  /**
   * 作者不要「提交中」的那一张了（说不准受理没有的、提交到一半退出的）：不再接着交，说明文件删掉。
   * 代价（页面确认时说，@writerx/image-gen 的 IMAGE_WITHDRAW_TEXT）：Hub 当时要是已经收下了，照样会画完、扣张数，只是不会存到这台电脑——
   * 撤回不去问 Hub、也不替作者取消（Hub 能按幂等键查回任务，只在它说「这个键交过别的内容」时用）。
   * 正在问 WriterX 服务的那几秒不撤：答复可能刚好是受理了，等它问完。
   * @param {unknown} requestKey
   */
  async function withdraw(requestKey) {
    if (typeof requestKey !== 'string' || !IMAGE_REQUEST_KEY.test(requestKey)) throw invalid('requestKey 不对')
    const pending = submitting.get(requestKey)
    if (pending === undefined) throw new ImageLibraryError('IMAGE_NOT_FOUND', '这张已经不在「提交中」了')
    if (submitFlights.has(requestKey)) throw new ImageLibraryError('IMAGE_BUSY', '正在问 WriterX 服务，稍等一下再撤回')
    // 「不再交」先落到磁盘才算撤回：落不下（说明文件被占着、没有权限）就照实说没撤成，免得重启后又交上去。
    if (!await dropSubmission(pending, { strict: true })) {
      throw new ImageLibraryError('IMAGE_WITHDRAW_FAILED', '没撤回成功：图库里这一张的记录删不掉，也记不下撤回（文件被占用或没有权限），它还会在后台接着提交。过一会儿再撤回一次。')
    }
    log('image library: a submission was withdrawn')
    return { withdrawn: true }
  }

  // ── 页面能做的 ────────────────────────────────────────────────────────

  async function list(query) {
    if (!isRecord(query) || typeof query.bookDir !== 'string' || query.bookDir.trim() === '' || query.bookDir.length > 1024) throw invalid('bookDir 不对')
    const wanted = bookDirKey(query.bookDir)
    const title = typeof query.bookTitle === 'string' ? query.bookTitle.trim() : ''
    const found = []
    const gone = new Map()
    for (const record of records.values()) {
      if (bookDirKey(record.bookDir) === wanted) {
        found.push(record)
        continue
      }
      // 书目录改过名：旧图还记着原来的目录，按书名认回来（原来的目录已经不在了才认）。
      if (title !== '' && record.bookTitle === title) {
        const key = bookDirKey(record.bookDir)
        if (!gone.has(key)) gone.set(key, !await exists(record.bookDir))
        if (gone.get(key)) found.push(record)
      }
    }
    // 说不准受理没有的「提交中」也列出来（任务号是空的，页面按幂等键认）：作者看得到后台在接着交、能撤回。
    for (const pending of submitting.values()) {
      if (unsure.has(pending.requestKey) && bookDirKey(pending.bookDir) === wanted) found.push(pending)
    }
    return found.sort((a, b) => b.createdAt - a.createdAt).map(publicRecord)
  }

  async function read(jobId, kind = 'preview') {
    const record = recordOf(jobId)
    if (!['thumb', 'preview', 'original'].includes(kind)) throw invalid('kind 不对')
    if (!record.saved) throw new ImageLibraryError('IMAGE_NOT_READY', '这张图还没存到这台电脑')
    if (kind !== 'original') {
      try {
        return { mime: 'image/jpeg', data: await readFile(previewPath(jobId, kind)) }
      } catch {
        // 没有预览（WebP、或被清掉了）：试着补一份，补不出来给原图。
      }
    }
    let bytes
    try {
      bytes = await readFile(originalOf(record))
    } catch {
      throw new ImageLibraryError('IMAGE_NOT_FOUND', '图库里的这张图找不到了（可能被移走或删除了）')
    }
    if (kind !== 'original') {
      await makePreviews(jobId, bytes)
      try {
        return { mime: 'image/jpeg', data: await readFile(previewPath(jobId, kind)) }
      } catch {
        // 解不开的格式：原图给页面，Chromium 自己会画。
      }
    }
    return { mime: record.file.mime, data: bytes }
  }

  async function cancel(jobId) {
    const record = recordOf(jobId)
    if (record.status !== 'queued') return publicRecord(record)
    if (!stillMine(record)) throw new ImageLibraryError('IMAGE_NOT_MINE', '这张是另一个账号画的，换回那个账号才能取消')
    // 不等这张的锁：后台可能正挂着等它的状态（最长 25 秒），取消一到，那次查询也会马上带着「已取消」回来。
    const view = await hub.cancel(jobId, record.accountId)
    return withLock(jobId, async () => {
      await applyView(record, view)
      return publicRecord(record)
    })
  }

  /**
   * 「重新下载」（任务号）；「提交中」那张卡上的「现在再试」（幂等键）：马上用同一个幂等键再问一次，不会重复扣。
   * @param {unknown} jobId - 任务号，或说不准受理没有的那一张的幂等键
   */
  async function retry(jobId) {
    const pending = typeof jobId === 'string' && !IMAGE_JOB_ID.test(jobId) ? submitting.get(jobId) : undefined
    if (pending !== undefined && unsure.has(pending.requestKey)) {
      if (!submitFlights.has(pending.requestKey)) submitRetry.set(pending.requestKey, { attempt: submitRetry.get(pending.requestKey)?.attempt ?? 0, nextAt: now() })
      kick()
      return publicRecord(pending)
    }
    const record = recordOf(jobId)
    return withLock(jobId, async () => {
      if (record.status === 'downloading') {
        record.retry = record.retry === null ? null : { attempt: record.retry.attempt, nextAt: now() }
        if (mine(record)) await download(record)
      } else if (record.status === 'done' && !record.delivered) {
        ackRetry.delete(jobId)
      }
      kick()
      return publicRecord(record)
    })
  }

  /**
   * 移出一张图之前：同一次提交留下的「提交中」（受理那一刻说明文件没删掉，或删之前程序退出了）先撤掉——不然重启后它被
   * 再交一次，Hub 回的还是这一张，移出的图会被建回来。只认同一个账号、同一个 Hub 的：别的账号用同一个幂等键交的那一张
   * 不是这张图留下的，不动它（说明文件按幂等键存，它占着那个名字，这张图也就没有留下的可清）。正在问 Hub 的那几秒不移出
   * （答复可能正要把它记下）；说明文件删不掉、记号也写不进去就不移出，照实说。
   */
  async function clearLeftover(record) {
    const requestKey = record.requestKey
    const pending = submitting.get(requestKey)
    if (pending !== undefined && (pending.accountId !== record.accountId || pending.hubOrigin !== record.hubOrigin)) return
    if (submitFlights.has(requestKey)) throw new ImageLibraryError('IMAGE_BUSY', '正在问 WriterX 服务，稍等一下再移出')
    if (!await forgetSubmission(requestKey)) {
      throw new ImageLibraryError('IMAGE_REMOVE_FAILED', '没移出：这张图的提交记录删不掉，也记不下（文件被占用或没有权限），现在移出的话重启后它会再冒出来。过一会儿再移出一次。')
    }
    if (pending === undefined) return
    submitting.delete(requestKey)
    dropping.delete(requestKey)
    submitRetry.delete(requestKey)
    if (unsure.delete(requestKey)) announce(pending, { removed: true })
  }

  async function remove(jobId) {
    const record = recordOf(jobId)
    return withLock(jobId, async () => {
      if (!TERMINAL.has(record.status)) throw new ImageLibraryError('IMAGE_BUSY', '这张还在画，画完才能删')
      await clearLeftover(record)
      if (record.status === 'done' && !record.delivered && mine(record)) {
        try { await hub.received(jobId, record.accountId) } catch { /* 云端到期自己会删 */ }
      }
      // 别的说明文件也指着这个文件（修好文件名撞车之前存下的）：文件留给它，只删这一条。
      const shared = record.file !== null && nameTaken(record, record.file.folder, record.file.name)
      const original = record.saved && !shared ? originalOf(record) : null
      if (original !== null) {
        const relative = path.relative(root, original)
        if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) await rm(original, { force: true })
      }
      await rm(previewPath(jobId, 'preview'), { force: true }).catch(() => {})
      await rm(previewPath(jobId, 'thumb'), { force: true }).catch(() => {})
      await rm(recordPath(jobId), { force: true })
      records.delete(jobId)
      pollAt.delete(jobId)
      synced.delete(jobId)
      ackRetry.delete(jobId)
      announce(record, { removed: true })
      return { removed: true }
    })
  }

  async function setPlacement(jobId, state) {
    const record = recordOf(jobId)
    if (!SET_PLACEMENT_STATES.has(state)) throw invalid('state 不对')
    return withLock(jobId, async () => {
      if (record.placement === null) throw invalid('这张图没有要放进书里的位置')
      if (record.placement.state !== state) {
        record.placement.state = state
        record.updatedAt = now()
        await persist(record)
        announce(record)
      }
      return publicRecord(record)
    })
  }

  async function checkText(jobId, expected) {
    const record = recordOf(jobId)
    if (record.purpose !== 'cover' && record.purpose !== 'cover-retitle') throw invalid('只有封面能核对书名')
    if (!isRecord(expected)) throw invalid('expected 不对')
    const wanted = { title: text(expected.title, 'title', 60, { required: true }), author: text(expected.author, 'author', 40) }
    return withLock(jobId, async () => {
      if (!record.saved) throw new ImageLibraryError('IMAGE_NOT_READY', '这张图还没存到这台电脑')
      if (!mine(record)) throw new ImageLibraryError('IMAGE_NOT_MINE', '这张是另一个账号画的，换回那个账号才能核对')
      record.textCheckFor = wanted
      record.textCheck = null
      checkRetry.delete(jobId)
      await runTextCheck(record, { manual: true })
      return publicRecord(record)
    })
  }

  return {
    root,
    start,
    /** 登录、退出、换号之后：重新认账号，接着取（别的账号的等它回来）。 */
    accountChanged() {
      refreshAccount()
      // 别的账号那段时间没查过：回来先不挂着问一次。
      synced.clear()
      kick()
    },
    create,
    list,
    read,
    cancel,
    retry,
    withdraw,
    remove,
    setPlacement,
    checkText,
    /** 一张图的说明（页面那一份）；没有为 null。 */
    get(jobId) {
      const record = typeof jobId === 'string' ? records.get(jobId) : undefined
      return record === undefined ? null : publicRecord(record)
    },
    /** 原图在哪（另存为、在资源管理器里显示、复制用）；还没存好抛错。 */
    originalPath(jobId) {
      const record = recordOf(jobId)
      if (!record.saved) throw new ImageLibraryError('IMAGE_NOT_READY', '这张图还没存到这台电脑')
      return originalOf(record)
    },
    /** 测试用：马上走一轮。 */
    tick: () => tick(),
    dispose() {
      disposed = true
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
  }
}
