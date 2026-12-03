// WriterX Hub client: auth, installation, session, and catalog per the
// verified contract (unified envelope, error-code table, three-step LLM flow).
// All calls are Node-side; the renderer never talks to Hub directly.
// Secrets (refreshToken, session token) never enter logs.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { load, dump } from 'js-yaml'
import { profilePatchPath, readProfilePatch, upsertProfileRowConfig } from './profile-patch.mjs'
import { hubModelReasoning } from './model-reasoning.mjs'

/**
 * Hub error codes from the contract, mapped to their HTTP status for callers.
 * (`QUOTA_EXHAUSTED` is 403 on the WriterX chat channel and 402 on the agent
 * channel — Hermes branches on the code, never on the status.)
 */
export const HUB_ERRORS = {
  LLM_LOGIN_REQUIRED: 401,
  LLM_SESSION_EXPIRED: 401,
  LLM_MODEL_PREMIUM: 403,
  QUOTA_EXHAUSTED: 402,
  LLM_QUOTA_PENDING: 429,
  LLM_QUOTA_EXCEEDED: 429,
  LLM_CONTEXT_TOO_LARGE: 413,
  LLM_UPSTREAM_RATE_LIMITED: 429,
  // 下架与「不对本产品开放」同码；后者带 details.reason = product_scope。
  LLM_MODEL_UNAVAILABLE: 404,
  LLM_DISABLED: 503,
  LLM_QUEUE_BUSY: 503,
  // 换会话时复核 Hermes 内测准入：details.reason = closed | not_allowlisted。
  HERMES_ACCESS_DENIED: 403,
  NOT_FOUND: 404,
  RATE_LIMITED: 429,
  // 生图（/api/v1/image/*）。生图接口的登录失效是 UNAUTHORIZED（刷新令牌只读校验）。
  IMAGE_DISABLED: 503,
  IMAGE_MODEL_UNAVAILABLE: 404,
  IMAGE_QUOTA_EXHAUSTED: 403,
  IMAGE_QUOTA_PENDING: 429,
  IMAGE_CONCURRENCY_LIMIT: 429,
  IMAGE_IDEMPOTENCY_CONFLICT: 409,
  IMAGE_JOB_NOT_FOUND: 404,
  IMAGE_NOT_READY: 409,
  IMAGE_FILE_EXPIRED: 410,
}

/** 生图任务号：Hub 用 16 字节随机数的十六进制。 */
export const IMAGE_JOB_ID = /^[a-f0-9]{32}$/
/** 生图幂等键（Hub `imageRules.ts` 同一条规则）。 */
export const IMAGE_REQUEST_KEY = /^[A-Za-z0-9_.:-]{8,128}$/
/** 一张成图最多收这么大；超过的不写盘。 */
export const IMAGE_FILE_MAX_BYTES = 30 * 1024 * 1024
const IMAGE_STATUSES = new Set(['queued', 'running', 'succeeded', 'failed', 'cancelled'])
const IMAGE_CHARGES = new Set(['held', 'charged', 'released'])
const IMAGE_SIZE_VALUES = new Set(['1K', '2K', '4K'])
const IMAGE_ASPECT_VALUES = new Set(['1:1', '3:4', '4:3', '2:3', '3:2', '4:5', '5:4', '9:16', '16:9', '21:9'])
/** 建任务（参考图最多 2 张、请求体可到 20MB）。 */
const IMAGE_CREATE_TIMEOUT_MS = 60_000
/** 下载一张成图。 */
const IMAGE_FILE_TIMEOUT_MS = 180_000
/** 书名核对：Hub 给识图模型 45 秒。 */
const IMAGE_CHECK_TIMEOUT_MS = 60_000
/** 查任务时 Hub 最多挂着等这么久（秒）；请求超时比它多 15 秒（WriterX 用 40 秒）。 */
const IMAGE_JOB_WAIT_MAX_S = 25
const IMAGE_JOB_WAIT_SLACK_MS = 15_000

/** 服务没开或旧 Hub：入口显示「即将上线」。 */
export const DISABLED_IMAGE_CATALOG = Object.freeze({ enabled: false, models: Object.freeze([]), textCheck: false })

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonNegative = value => Number.isSafeInteger(value) && value >= 0
const shortText = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''

/**
 * 生图目录（GET /api/v1/image/catalog）只留页面用得上、形状对的：字体（「我来排字」）一期不用。
 * 形状不对的模型整条丢掉，而不是让页面拿着半个模型去建任务。
 * @param {unknown} value
 * @returns {{ enabled: boolean, models: object[], textCheck: boolean }}
 */
export function normalizeImageCatalog(value) {
  if (!isRecord(value) || typeof value.enabled !== 'boolean') throw new HubError('BAD_RESPONSE', '生图目录响应格式不正确。', 200)
  if (value.enabled !== true) return { ...DISABLED_IMAGE_CATALOG, models: [] }
  const models = (Array.isArray(value.models) ? value.models : []).flatMap(model => {
    if (!isRecord(model) || typeof model.id !== 'string' || model.id.trim() === '' || model.id.length > 64) return []
    const sizes = (Array.isArray(model.sizes) ? model.sizes : [])
      .filter(item => isRecord(item) && IMAGE_SIZE_VALUES.has(item.size) && Number.isSafeInteger(item.credits) && item.credits > 0)
      .map(item => ({ size: item.size, credits: item.credits }))
    const aspects = (Array.isArray(model.aspects) ? model.aspects : []).filter(item => IMAGE_ASPECT_VALUES.has(item))
    if (sizes.length === 0 || aspects.length === 0) return []
    return [{
      id: model.id,
      name: shortText(model.name, 60) || model.id,
      description: shortText(model.description, 200),
      sizes,
      aspects,
      supportsReference: model.supportsReference === true,
    }]
  })
  return { enabled: true, models, textCheck: value.textCheck === true }
}

/**
 * 生图余额（POST /api/v1/image/balance）。读不全就是读不到：未知余额不是零。
 * @param {unknown} value
 */
export function normalizeImageBalance(value) {
  if (!isRecord(value) || !nonNegative(value.totalRemaining) || !nonNegative(value.held) || !nonNegative(value.available)
    || !Array.isArray(value.packs)) {
    throw new HubError('BAD_RESPONSE', '生图余额回执无效，请重试；未知余额不是零。', 200)
  }
  return {
    totalRemaining: value.totalRemaining,
    held: value.held,
    available: value.available,
    packs: value.packs.filter(isRecord).map(pack => ({
      id: Number.isSafeInteger(pack.id) ? pack.id : 0,
      label: shortText(pack.label, 60),
      total: nonNegative(pack.total) ? pack.total : 0,
      remaining: nonNegative(pack.remaining) ? pack.remaining : 0,
      expiresAt: nonNegative(pack.expiresAt) ? pack.expiresAt : 0,
      source: shortText(pack.source, 24),
    })),
  }
}

/**
 * 一个生图任务视图（建任务、轮询、取消、确认收到都回它）。
 * @param {unknown} value
 * @returns {{ id: string, model: string, purpose: string, aspectRatio: string, size: string, status: string, credits: number,
 *   chargeStatus: string, error: { code: string, message: string } | null,
 *   file: { mime: string, bytes: number, width: number, height: number, sha256: string, expiresAt: number } | null,
 *   queueAhead: number, createdAt: number, startedAt: number, finishedAt: number }}
 */
export function normalizeImageJob(value) {
  if (!isRecord(value) || typeof value.id !== 'string' || !IMAGE_JOB_ID.test(value.id) || !IMAGE_STATUSES.has(value.status)) {
    throw new HubError('BAD_RESPONSE', '生图任务响应格式不正确。', 200)
  }
  const error = isRecord(value.error) && typeof value.error.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value.error.code)
    ? { code: value.error.code, message: shortText(value.error.message, 300) }
    : null
  const file = isRecord(value.file) && typeof value.file.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(value.file.sha256)
    ? {
        mime: shortText(value.file.mime, 40).toLowerCase(),
        bytes: nonNegative(value.file.bytes) ? value.file.bytes : 0,
        width: nonNegative(value.file.width) ? value.file.width : 0,
        height: nonNegative(value.file.height) ? value.file.height : 0,
        sha256: value.file.sha256.toLowerCase(),
        expiresAt: nonNegative(value.file.expiresAt) ? value.file.expiresAt : 0,
      }
    : null
  return {
    id: value.id,
    model: shortText(value.model, 64),
    purpose: shortText(value.purpose, 24),
    aspectRatio: shortText(value.aspectRatio, 8),
    size: shortText(value.size, 4),
    status: value.status,
    credits: nonNegative(value.credits) ? value.credits : 0,
    chargeStatus: IMAGE_CHARGES.has(value.chargeStatus) ? value.chargeStatus : 'held',
    error,
    file,
    queueAhead: nonNegative(value.queueAhead) ? value.queueAhead : 0,
    createdAt: nonNegative(value.createdAt) ? value.createdAt : 0,
    startedAt: nonNegative(value.startedAt) ? value.startedAt : 0,
    finishedAt: nonNegative(value.finishedAt) ? value.finishedAt : 0,
  }
}

/**
 * 封面书名核对（POST /api/v1/image/jobs/:id/check-text）。
 * @param {unknown} value
 * @returns {{ available: boolean, reason: string, title: string, author: string, titleMatch: boolean, authorMatch: boolean | null }}
 */
export function normalizeImageTextCheck(value) {
  if (!isRecord(value) || typeof value.available !== 'boolean') throw new HubError('BAD_RESPONSE', '书名核对响应格式不正确。', 200)
  return {
    available: value.available,
    reason: shortText(value.reason, 40),
    title: shortText(value.title, 60),
    author: shortText(value.author, 40),
    titleMatch: value.titleMatch === true,
    authorMatch: typeof value.authorMatch === 'boolean' ? value.authorMatch : null,
  }
}

/**
 * 本客户端的产品标识。Hub 以它区分功能会员、云模型适用范围与每日免费井；
 * 不带即按 WriterX 处理，所以 Hermes 的每个相关请求都必须显式携带。
 */
export const HERMES_PRODUCT = 'hermes'

/** 服务端 `error.details.reason` 中客户端需要分支的取值（其余一律丢弃，不进日志与界面）。 */
const KNOWN_ERROR_REASONS = new Set(['installation_invalid', 'closed', 'not_allowlisted', 'product_scope'])

/**
 * 目录是否确为 Hermes 视角：服务端升级后 `?product=hermes` 的响应会回显
 * `product: "hermes"`；缺失说明服务端未升级（返回的是 WriterX 视角目录）。
 * @param {unknown} catalog - GET /llm/catalog 的 data。
 * @returns {boolean} 可以作为 Hermes 目录缓存与落盘。
 */
export function isHermesCatalog(catalog) {
  return catalog !== null && typeof catalog === 'object' && !Array.isArray(catalog)
    && catalog.product === HERMES_PRODUCT
}

/** The agent-channel namespace under the Hub origin (Hermes' `baseURL` prefix). */
export const AGENT_NAMESPACE = '/api/v1/agent/v1'

/** The pi-ai route id the Hub models are served under. */
export const HUB_ROUTE = 'hub'

/**
 * Model-selector sections carried through the generic model catalog. The free
 * one reads 免费模型, as on the Settings models page (and in WriterX's menu).
 */
export const HUB_MODEL_SECTIONS = Object.freeze({
  free: Object.freeze({ sectionId: 'writerx-free', sectionName: '免费模型', sectionOrder: 0 }),
  premium: Object.freeze({ sectionId: 'writerx-premium', sectionName: '专供模型', sectionOrder: 1 }),
})

/** Preserve the Hub's display name verbatim, just like WriterX; tier is separate metadata. */
export function hubModelDisplayName(model) {
  return model?.name
}

/** A Hub request failure with the contract's error code. */
export class HubError extends Error {
  /**
   * @param {string} code - the contract error code (e.g. `LLM_SESSION_EXPIRED`).
   * @param {string} message - the server-provided message.
   * @param {number | undefined} status - HTTP status when the transport reached the server.
   * @param {string} [reason] - `error.details.reason`；只保留客户端认识的取值。
   */
  constructor(code, message, status, reason) {
    super(`${code}: ${message}`)
    this.code = code
    this.status = status
    if (KNOWN_ERROR_REASONS.has(reason)) this.reason = reason
  }
}

/**
 * Normalize the Hub session expiry contract to epoch milliseconds. The new
 * access-session endpoint returns a number, while older deployments returned
 * an ISO string; numeric strings also occur after JSON/config round-trips.
 * Reject everything else so a malformed successful envelope never creates a
 * credential that the renewal loop cannot reason about.
 * @param {unknown} value - Hub `expiresAt` value.
 * @returns {number} epoch milliseconds.
 */
export function normalizeSessionExpiresAt(value) {
  let expiresAt
  if (typeof value === 'number') {
    expiresAt = value
  } else if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') throw new HubError('BAD_RESPONSE', 'session expiresAt is empty', 200)
    expiresAt = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : Date.parse(text)
  } else {
    throw new HubError('BAD_RESPONSE', 'session expiresAt must be epoch milliseconds or an ISO date', 200)
  }
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
    throw new HubError('BAD_RESPONSE', 'session expiresAt is invalid', 200)
  }
  return Math.trunc(expiresAt)
}

/**
 * Validate and normalize one successful session exchange response.
 * @param {unknown} value - Hub session payload.
 * @returns {object} the payload with `expiresAt` normalized to epoch ms.
 */
export function normalizeSessionExchange(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HubError('BAD_RESPONSE', 'session response must be an object', 200)
  }
  if (typeof value.token !== 'string' || value.token.trim() === '') {
    throw new HubError('BAD_RESPONSE', 'session token is missing', 200)
  }
  if (typeof value.tier !== 'string' || value.tier.trim() === '') {
    throw new HubError('BAD_RESPONSE', 'session tier is missing', 200)
  }
  return { ...value, expiresAt: normalizeSessionExpiresAt(value.expiresAt) }
}

/**
 * How long one Hub call may take, answer body included, before it counts as no answer (NETWORK, like
 * being offline). A Hub that takes the connection and then stalls must not hold a call — or the launch,
 * the renewal loop, the account queue behind it — for minutes.
 */
export const HUB_TIMEOUT_MS = 15_000
/** Payment calls wait on the payment provider (the Hub gives it 10–12 s). */
const PAYMENT_TIMEOUT_MS = 30_000
/** An email code waits on the mail service (the Hub gives it 10 s). */
const MAIL_TIMEOUT_MS = 20_000
/** A skill bundle upload (a few MB). */
const UPLOAD_TIMEOUT_MS = 60_000
/** A feedback ticket: up to three 10 MB pictures plus the diagnostics zip (WriterX feedback.rs gives it 120 s). */
const FEEDBACK_UPLOAD_TIMEOUT_MS = 120_000
/** One picture of the author's own ticket. */
const FEEDBACK_FILE_TIMEOUT_MS = 30_000
const FEEDBACK_FILE_MAX_BYTES = 10 * 1024 * 1024

/**
 * The connection itself never came up (no such host, refused, network unreachable, connect timeout, a
 * certificate the TLS handshake rejected): the request cannot have reached the Hub.
 */
const UNSENT_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN',
  'EADDRNOTAVAIL', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
])

/** fetch wraps the socket error (`TypeError: fetch failed` → cause, or an AggregateError of every address tried). */
function neverSent(error, depth = 0) {
  if (error === null || typeof error !== 'object' || depth > 4) return false
  if (typeof error.code === 'string' && UNSENT_CODES.has(error.code)) return true
  if (Array.isArray(error.errors) && error.errors.length > 0 && error.errors.every(item => neverSent(item, depth + 1))) return true
  return neverSent(error.cause, depth + 1)
}

/**
 * No answer (offline, DNS, refused, TLS, a timeout, a body cut off): one code the UI turns into "check your
 * network". `timedOut`: the request may still have reached the Hub. `unsent`: it certainly did not — only
 * said of a fetch that failed while connecting (`connecting`), never of a body cut off after the headers.
 */
function networkError(error, timeoutMs, { connecting = false } = {}) {
  const timedOut = error?.name === 'TimeoutError'
  const failure = new HubError('NETWORK', timedOut ? `no answer within ${timeoutMs} ms` : error instanceof Error ? error.message : String(error), undefined)
  if (timedOut) failure.timedOut = true
  else if (connecting && neverSent(error)) failure.unsent = true
  return failure
}

/**
 * Read a response body, refusing more than `limit` bytes (a body without a stream is read whole and then checked).
 * @param {Response} res
 * @param {number} limit
 * @returns {Promise<Buffer>}
 */
async function readCapped(res, limit) {
  if (res.body === null || typeof res.body?.getReader !== 'function') {
    const whole = Buffer.from(await res.arrayBuffer())
    if (whole.length > limit) throw new HubError('IMAGE_TOO_LARGE', '这张图太大了，没有存。', res.status)
    return whole
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      try { await reader.cancel() } catch { /* already closed */ }
      throw new HubError('IMAGE_TOO_LARGE', '这张图太大了，没有存。', res.status)
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
  }
  return Buffer.concat(chunks, total)
}

/**
 * Create the Hub API client.
 * @param {string} baseUrl - Hub origin, e.g. `https://hub.writerx.top` or `http://127.0.0.1:8787`.
 * @param {(input: string, init?: object) => Promise<Response>} fetchImpl - fetch override for tests.
 * @param {{ timeoutMs?: number }} [options] - timeoutMs: the default per-call limit ({@link HUB_TIMEOUT_MS}); tests shorten it.
 * @returns {object} the typed client methods.
 */
export function createHubClient(baseUrl, fetchImpl = fetch, { timeoutMs: defaultTimeoutMs = HUB_TIMEOUT_MS } = {}) {
  /** @template T */
  const call = async (method, path, body, token, timeoutMs = defaultTimeoutMs, extraHeaders) => {
    let res
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...token === undefined ? {} : { authorization: `Bearer ${token}` },
          ...extraHeaders,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // Covers the body too: the read below is aborted with it.
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw networkError(error, timeoutMs, { connecting: true })
    }
    let text
    try {
      text = await res.text()
    } catch (error) {
      throw networkError(error, timeoutMs)
    }
    let parsed
    try {
      parsed = text === '' ? {} : JSON.parse(text)
    } catch {
      throw new HubError('BAD_RESPONSE', `non-JSON response (HTTP ${res.status})`, res.status)
    }
    const envelope = parsed
    if (envelope.ok !== true) {
      throw new HubError(envelope.error?.code ?? 'UNKNOWN', envelope.error?.message ?? 'unexpected envelope', res.status, envelope.error?.details?.reason)
    }
    return envelope.data
  }
  return {
    /** POST /api/v1/auth/send-code */
    sendCode: (email, purpose) => call('POST', '/api/v1/auth/send-code', { email, purpose }, undefined, MAIL_TIMEOUT_MS),
    // 登录/注册/刷新都带 product：返回的 entitlement 旧三字段与 membership.member
    // 只代表 Hermes 功能会员，并回显 product 供 membership.mjs 失败关闭校验。
    /** POST /api/v1/auth/login */
    login: (email, password, installationId = '') => call('POST', '/api/v1/auth/login', {
      email, password, platform: 'desktop', installationId, product: HERMES_PRODUCT,
    }),
    /** POST /api/v1/auth/register */
    register: ({ email, code, password, nickname, installationId = '' }) =>
      call('POST', '/api/v1/auth/register', {
        email, code, password, nickname, platform: 'desktop', installationId, product: HERMES_PRODUCT,
      }),
    /** POST /api/v1/auth/password/reset (email code flow; the WriterX desktop uses the same route) */
    resetPassword: ({ email, code, newPassword }) =>
      call('POST', '/api/v1/auth/password/reset', { email, code, newPassword }),
    /** POST /api/v1/auth/refresh (rotates the refreshToken; caller stores the new one) */
    refresh: (refreshToken) => call('POST', '/api/v1/auth/refresh', { refreshToken, product: HERMES_PRODUCT }),
    /**
     * POST /api/v1/hermes/access — the one-time product admission check used
     * after an interactive login and when a stored WriterX login is restored
     * at application startup. It is intentionally not part of every Agent
     * request: the beta list controls entry to the official Hermes client,
     * while model/member/quota policy keeps its existing independent gates.
     */
    hermesAccess: (refreshToken) => call('POST', '/api/v1/hermes/access', { refreshToken }),
    /** GET /api/v1/config (public) — server-owned gatingMode, never inferred from a session tier. */
    config: () => call('GET', '/api/v1/config'),
    /**
     * GET /api/v1/startup-notice (public) — the launch announcement WriterX shows:
     * { configured, announcement: { title, content } | null }. `product=hermes` lets the
     * server answer a Hermes-only one once it tells products apart; until then it is the
     * WriterX one. Short timeout: it is extra information and never holds up the launch.
     */
    startupNotice: () => call('GET', `/api/v1/startup-notice?product=${HERMES_PRODUCT}`, undefined, undefined, 3500),
    /**
     * GET /api/v1/client/updates?product=hermes&channel=stable|beta (public, no-store) — the
     * Hermes version info the updater reads (hub requirements §5.2): { configured, minimumVersion,
     * minimumMessage, stable, beta }. Raw `data`; src/update/version-info.mjs checks it.
     * `X-WriterX-Client: hermes/<version>` feeds the Hub's per-version read count (P2) and is only
     * sent for a well-formed version. Short timeout: a background check never waits long.
     * @param {'stable' | 'beta'} channel - anything else asks for stable.
     * @param {string} [appVersion]
     */
    clientUpdates: (channel, appVersion) => call(
      'GET',
      `/api/v1/client/updates?product=${HERMES_PRODUCT}&channel=${channel === 'beta' ? 'beta' : 'stable'}`,
      undefined,
      undefined,
      8000,
      typeof appVersion === 'string' && /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-beta\.\d{1,9})?$/.test(appVersion)
        ? { 'x-writerx-client': `hermes/${appVersion}` }
        : undefined,
    ),
    /** POST /api/v1/llm/installations (one per device; 5/day/fingerprint) */
    registerInstallation: (fingerprint, appVersion) =>
      call('POST', '/api/v1/llm/installations', { fingerprint, appVersion }),
    /**
     * POST /api/v1/access/session (2h shared-capability token). During the
     * deployment transition only an HTTP 404 means the Hub is old enough to
     * require `/api/v1/llm/session`; auth, rollout, transport, and malformed
     * responses must surface instead of silently changing endpoint semantics.
     * 两条路径都带 product：服务端把产品签进令牌，并按 Hermes 复核内测准入
     * （不通过 → 403 HERMES_ACCESS_DENIED，reason = closed | not_allowlisted）。
     */
    async exchangeSession(installation, fingerprint, refreshToken) {
      const body = {
        installationId: installation.installationId,
        installationSecret: installation.installationSecret,
        fingerprint,
        product: HERMES_PRODUCT,
        ...refreshToken === undefined ? {} : { refreshToken },
      }
      let result
      try {
        result = await call('POST', '/api/v1/access/session', body)
      } catch (error) {
        if (!(error instanceof HubError) || error.status !== 404) throw error
        result = await call('POST', '/api/v1/llm/session', body)
      }
      return normalizeSessionExchange(result)
    },
    /**
     * GET /api/v1/llm/catalog?product=hermes (public) — 只含对 Hermes 开放的模型，
     * 响应回显 product；调用方用 {@link isHermesCatalog} 判断服务端是否已升级。
     */
    catalog: () => call('GET', `/api/v1/llm/catalog?product=${HERMES_PRODUCT}`),
    /**
     * GET /api/v1/llm/quota/balance — credits, agent daily-free left (null for
     * paid tiers), whether premium is usable, tier, and the premium cost table.
     */
    quotaBalance: (token) => call('GET', '/api/v1/llm/quota/balance', undefined, token),
    /** Account assets do not depend on model installation or a model session. */
    accountQuotaBalance: refreshToken => call('POST', '/api/v1/auth/quota/balance', { refreshToken }, undefined, 25_000),
    /** POST /api/v1/llm/quota/preflight — read-only estimate for N calls on one model. */
    quotaPreflight: (token, model, estimatedCalls, estimates = {}) =>
      call('POST', '/api/v1/llm/quota/preflight', { model, estimatedCalls,
        ...(Number.isSafeInteger(estimates?.estimatedInputChars) && estimates.estimatedInputChars >= 0
          ? { estimatedInputChars: estimates.estimatedInputChars } : {}),
        ...(Number.isSafeInteger(estimates?.estimatedOutputTokens) && estimates.estimatedOutputTokens >= 0
          ? { estimatedOutputTokens: estimates.estimatedOutputTokens } : {}),
      }, token),
    /**
     * GET /api/v1/llm/balance — pack-level balance (积分包明细: totalRemaining
     * + per-pack label/remaining/expiresAt), the WriterX account page's source.
     */
    packBalance: (token) => call('GET', '/api/v1/llm/balance', undefined, token),
    /** GET /api/v1/llm/orders — the account's recent orders (read-only ledger). */
    myOrders: (token) => call('GET', '/api/v1/llm/orders', undefined, token),
    /** GET /api/v1/llm/usage — the account's recent gateway calls (7-day metadata). */
    myUsage: (token) => call('GET', '/api/v1/llm/usage', undefined, token),
    /**
     * GET /api/v1/payments/plans (public) — { salesEnabled, channels, items, message }。
     * Hermes 视角：积分包（product=both）+ Hermes 功能会员（product=hermes）+ 生图包（track=image，
     * 只列给声明了 imagePacks=1 的客户端；收银台按 track 分页签）。
     */
    paymentsPlans: () => call('GET', `/api/v1/payments/plans?membershipVersion=2&product=${HERMES_PRODUCT}&imagePacks=1`),
    /**
     * POST /api/v1/payments/orders — create (or idempotently resume) a WeChat order.
     * product 由这里统一钉死：不适用于 Hermes 的套餐服务端回 409 PAYMENT_PLAN_UNAVAILABLE。
     */
    paymentsCreateOrder: (body) => call('POST', '/api/v1/payments/orders', { ...body, product: HERMES_PRODUCT }, undefined, PAYMENT_TIMEOUT_MS),
    /** POST /api/v1/payments/orders/status — poll one order by orderNo + pollToken. */
    paymentsOrderStatus: (orderNo, pollToken) =>
      call('POST', '/api/v1/payments/orders/status', { orderNo, pollToken }, undefined, PAYMENT_TIMEOUT_MS),
    /** POST /api/v1/payments/orders/cancel */
    paymentsOrderCancel: (orderNo, pollToken) =>
      call('POST', '/api/v1/payments/orders/cancel', { orderNo, pollToken }, undefined, PAYMENT_TIMEOUT_MS),
    /**
     * 生图（AI 配图）。除目录外都用账号刷新令牌（请求体 refreshToken，Hub 只读校验、不轮换）；
     * 每个回答都过一遍 normalize*，形状不对按 BAD_RESPONSE 报。
     * GET /api/v1/image/catalog?product=hermes（公开）：只列对 Hermes 开放的生图模型。
     */
    imageCatalog: async () => normalizeImageCatalog(await call('GET', `/api/v1/image/catalog?product=${HERMES_PRODUCT}`, undefined, undefined, 8000)),
    /** POST /api/v1/image/balance — 生图余额与每一包。 */
    imageBalance: async refreshToken => normalizeImageBalance(await call('POST', '/api/v1/image/balance', { refreshToken })),
    /**
     * POST /api/v1/image/jobs — 建任务（受理即占用张数）。product 在这里统一钉死；同一个 requestKey
     * 同样的内容回同一个任务。
     * @param {string} refreshToken
     * @param {{ requestKey: string, model: string, prompt: string, aspectRatio: string, size: string, purpose: string,
     *   references?: Array<{ mime: string, data: string }> }} input
     */
    imageCreateJob: async (refreshToken, input) => normalizeImageJob(await call('POST', '/api/v1/image/jobs', {
      requestKey: input.requestKey,
      model: input.model,
      prompt: input.prompt,
      aspectRatio: input.aspectRatio,
      size: input.size,
      purpose: input.purpose,
      references: Array.isArray(input.references) ? input.references : [],
      refreshToken,
      product: HERMES_PRODUCT,
    }, undefined, IMAGE_CREATE_TIMEOUT_MS)),
    /**
     * POST /api/v1/image/jobs/:id — 查一个任务。wait（秒，最多 25）：还在排队或生成中就让 Hub 挂着等，状态一变（尤其画好）
     * 立刻回；请求超时比它多 15 秒。不带 wait（或旧 Hub 不认）马上回。
     * @param {string} refreshToken
     * @param {string} id
     * @param {{ wait?: number }} [options]
     */
    imageJob: async (refreshToken, id, { wait = 0 } = {}) => {
      const seconds = Number.isSafeInteger(wait) && wait > 0 ? Math.min(wait, IMAGE_JOB_WAIT_MAX_S) : 0
      return normalizeImageJob(await call('POST', `/api/v1/image/jobs/${encodeURIComponent(id)}`,
        seconds > 0 ? { refreshToken, wait: seconds } : { refreshToken },
        undefined, seconds > 0 ? seconds * 1000 + IMAGE_JOB_WAIT_SLACK_MS : defaultTimeoutMs))
    },
    /**
     * POST /api/v1/image/jobs/lookup — 按请求标识查回这个账号用它受理过的任务（只读：不扣张数、不看生图开关）。
     * 没受理过回 IMAGE_REQUEST_UNKNOWN（404）；旧 Hub 没有这个接口，会落到「查一个任务」回 IMAGE_JOB_NOT_FOUND。
     * @param {string} refreshToken
     * @param {string} requestKey
     */
    imageLookup: async (refreshToken, requestKey) => normalizeImageJob(await call('POST', '/api/v1/image/jobs/lookup', { refreshToken, requestKey })),
    /** POST /api/v1/image/jobs/:id/cancel — 只有排队中的能取消，取消即返还；已开始的原样回任务视图。 */
    imageCancel: async (refreshToken, id) => normalizeImageJob(await call('POST', `/api/v1/image/jobs/${encodeURIComponent(id)}/cancel`, { refreshToken })),
    /** POST /api/v1/image/jobs/:id/received — 已存进本机，云端立刻删掉；重复确认幂等。 */
    imageReceived: async (refreshToken, id) => normalizeImageJob(await call('POST', `/api/v1/image/jobs/${encodeURIComponent(id)}/received`, { refreshToken })),
    /**
     * POST /api/v1/image/jobs/:id/check-text — 封面书名核对（不扣张数）。云端送达即删，所以一律附本机缩好的小图。
     * @param {string} refreshToken
     * @param {string} id
     * @param {{ title: string, author?: string }} expected
     * @param {{ mime: string, data: string }} image - base64，≤3MB
     */
    imageCheckText: async (refreshToken, id, expected, image) => normalizeImageTextCheck(await call('POST', `/api/v1/image/jobs/${encodeURIComponent(id)}/check-text`, {
      refreshToken,
      expected: { title: expected.title, author: expected.author ?? '' },
      image,
    }, undefined, IMAGE_CHECK_TIMEOUT_MS)),
    /**
     * POST /api/v1/image/jobs/:id/file — 成图原样的字节。成功是图片二进制（content-type 与 x-writerx-sha256），
     * 失败照常是 JSON 信封（例如 IMAGE_FILE_EXPIRED：过了保留期，或已经送达过）。超过
     * {@link IMAGE_FILE_MAX_BYTES} 的不收。校验 sha256 与文件头是调用方（图库）的事。
     * @returns {Promise<{ bytes: Buffer, mime: string, sha256: string }>}
     */
    async imageFile(refreshToken, id) {
      let res
      try {
        res = await fetchImpl(`${baseUrl}/api/v1/image/jobs/${encodeURIComponent(id)}/file`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ refreshToken }),
          signal: AbortSignal.timeout(IMAGE_FILE_TIMEOUT_MS),
        })
      } catch (error) {
        throw networkError(error, IMAGE_FILE_TIMEOUT_MS, { connecting: true })
      }
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (!res.ok || !type.startsWith('image/')) {
        let text
        try {
          text = await res.text()
        } catch (error) {
          throw networkError(error, IMAGE_FILE_TIMEOUT_MS)
        }
        let parsed
        try {
          parsed = text === '' ? {} : JSON.parse(text)
        } catch {
          throw new HubError('BAD_RESPONSE', `non-image response (HTTP ${res.status})`, res.status)
        }
        throw new HubError(parsed.error?.code ?? 'UNKNOWN', parsed.error?.message ?? 'unexpected envelope', res.status, parsed.error?.details?.reason)
      }
      const declared = Number(res.headers.get('content-length'))
      if (Number.isFinite(declared) && declared > IMAGE_FILE_MAX_BYTES) {
        try { await res.body?.cancel() } catch { /* already closed */ }
        throw new HubError('IMAGE_TOO_LARGE', '这张图太大了，没有存。', res.status)
      }
      let bytes
      try {
        bytes = await readCapped(res, IMAGE_FILE_MAX_BYTES)
      } catch (error) {
        if (error instanceof HubError) throw error
        throw networkError(error, IMAGE_FILE_TIMEOUT_MS)
      }
      return { bytes, mime: type, sha256: (res.headers.get('x-writerx-sha256') ?? '').trim().toLowerCase() }
    },
    /**
     * 广场社区身份与互动（refreshToken 主路径；legacy code 恒为 null）。
     * Shapes per the WriterX client (mzai online_skills.rs).
     * 需要会员判定的互动（评论/有用/回复/举报/安装意向）带 product：无会话令牌时
     * 服务端按请求体产品判会员，Hermes 只认 Hermes 功能会员或双端通用的积分包会员。
     */
    /** POST /plaza/me → { nickname, banned, banReason } (401-class = 无身份). */
    plazaMe: (refreshToken) => call('POST', '/api/v1/plaza/me', { code: null, refreshToken }),
    /** POST /plaza/nickname → { nickname }. */
    plazaSetNickname: (refreshToken, nickname) =>
      call('POST', '/api/v1/plaza/nickname', { code: null, refreshToken, nickname }),
    /** POST /plaza/skills/:id/comments → { ratingAvg, ratingCount } (一码一评，重发即改). */
    plazaCommentPost: (refreshToken, id, content, rating) =>
      call('POST', `/api/v1/plaza/skills/${encodeURIComponent(id)}/comments`, {
        code: null, refreshToken, content, rating, product: HERMES_PRODUCT,
      }),
    /** POST /plaza/comments/:id/helpful → { voted, helpfulCount } (toggle). */
    plazaCommentHelpful: (refreshToken, commentId) =>
      call('POST', `/api/v1/plaza/comments/${commentId}/helpful`, { code: null, refreshToken, product: HERMES_PRODUCT }),
    /** POST /plaza/comments/:id/reply → the reply row. */
    plazaCommentReply: (refreshToken, commentId, content) =>
      call('POST', `/api/v1/plaza/comments/${commentId}/reply`, { code: null, refreshToken, content, product: HERMES_PRODUCT }),
    /** POST /plaza/comments/:id/report → { reported }. */
    plazaCommentReport: (refreshToken, commentId, reason) =>
      call('POST', `/api/v1/plaza/comments/${commentId}/report`, { code: null, refreshToken, reason, product: HERMES_PRODUCT }),
    /** POST /plaza/mine → { items } (我的投稿). */
    plazaMine: (refreshToken) => call('POST', '/api/v1/plaza/mine', { code: null, refreshToken }),
    plazaInstallIntent: (refreshToken, id) =>
      call('POST', `/api/v1/plaza/skills/${encodeURIComponent(id)}/install-intent`, { refreshToken, product: HERMES_PRODUCT }),
    plazaInstallComplete: (refreshToken, token) =>
      call('POST', '/api/v1/plaza/install-complete', { refreshToken, token }),
    /**
     * POST /plaza/submit-bundle (multipart: code / refreshToken / meta=JSON / bundle=zip)
     * → { id, status }. hermes 型必须走这条——纯 JSON submit 服务端直拒。
     * @param {string} refreshToken - the account's refresh token.
     * @param {object} meta - name / description / version / platform / targets? / id?.
     * @param {Buffer|Uint8Array} zip - the packed skill bundle.
     * @returns {Promise<object>} the submission ack.
     */
    plazaSubmitBundle: async (refreshToken, meta, zip) => {
      const form = new FormData()
      form.set('code', '')
      form.set('refreshToken', refreshToken ?? '')
      form.set('meta', JSON.stringify(meta))
      form.set('bundle', new Blob([zip], { type: 'application/zip' }), 'bundle.zip')
      let res
      try {
        res = await fetchImpl(`${baseUrl}/api/v1/plaza/submit-bundle`, { method: 'POST', body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) })
      } catch (error) {
        throw networkError(error, UPLOAD_TIMEOUT_MS)
      }
      let text
      try {
        text = await res.text()
      } catch (error) {
        throw networkError(error, UPLOAD_TIMEOUT_MS)
      }
      let parsed
      try {
        parsed = text === '' ? {} : JSON.parse(text)
      } catch {
        throw new HubError('BAD_RESPONSE', `non-JSON response (HTTP ${res.status})`, res.status)
      }
      if (parsed.ok !== true) {
        throw new HubError(parsed.error?.code ?? 'UNKNOWN', parsed.error?.message ?? 'unexpected envelope', res.status)
      }
      return parsed.data
    },
    /**
     * 反馈工单（WriterX、Hermes、Dramas 共用，产品按访问会话令牌认）。POST /api/v1/feedback，multipart：
     * kind / text / client（JSON）/ image × 0–3 / diag（zip，可选）→ { id, createdAt }。Hub 先收完请求体再验令牌，
     * 令牌过期时干净地回 LLM_SESSION_EXPIRED，换一张整份重发即可。
     * @param {string} token - access session token.
     * @param {{ kind: string, text: string, client: string, images: { bytes: Buffer, mime: string }[], diag: Buffer | null }} ticket
     * @returns {Promise<{ id: number, createdAt: number }>}
     */
    feedbackSubmit: async (token, { kind, text, client, images, diag }) => {
      const form = new FormData()
      form.set('kind', kind)
      form.set('text', text)
      form.set('client', client)
      images.forEach((image, index) => {
        const ext = image.mime === 'image/png' ? 'png' : image.mime === 'image/jpeg' ? 'jpg' : 'webp'
        form.append('image', new Blob([image.bytes], { type: image.mime }), `image-${index + 1}.${ext}`)
      })
      if (diag !== null) form.set('diag', new Blob([diag], { type: 'application/zip' }), 'diag.zip')
      let res
      try {
        res = await fetchImpl(`${baseUrl}/api/v1/feedback`, {
          method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(FEEDBACK_UPLOAD_TIMEOUT_MS),
        })
      } catch (error) {
        throw networkError(error, FEEDBACK_UPLOAD_TIMEOUT_MS, { connecting: true })
      }
      return readEnvelope(res, FEEDBACK_UPLOAD_TIMEOUT_MS)
    },
    /** POST /api/v1/feedback/mine { cursor? } → { items, next }：本产品里这个账号的工单，新的在前，每页 20 条。 */
    feedbackMine: (token, cursor) => call('POST', '/api/v1/feedback/mine', cursor === null ? {} : { cursor }, token),
    /**
     * GET /api/v1/feedback/files/:id — 自己提交的一张图（原图）。不是自己的回 NOT_FOUND，处理后已删回 GONE。
     * @returns {Promise<{ bytes: Buffer, mime: string }>}
     */
    async feedbackFile(token, id) {
      let res
      try {
        res = await fetchImpl(`${baseUrl}/api/v1/feedback/files/${encodeURIComponent(String(id))}`, {
          method: 'GET', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(FEEDBACK_FILE_TIMEOUT_MS),
        })
      } catch (error) {
        throw networkError(error, FEEDBACK_FILE_TIMEOUT_MS, { connecting: true })
      }
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (!res.ok || !type.startsWith('image/')) return readEnvelope(res, FEEDBACK_FILE_TIMEOUT_MS)
      try {
        return { bytes: await readCapped(res, FEEDBACK_FILE_MAX_BYTES), mime: type }
      } catch (error) {
        if (error instanceof HubError) throw error
        throw networkError(error, FEEDBACK_FILE_TIMEOUT_MS)
      }
    },
  }
}

/**
 * Read a JSON envelope answer: `data` when `ok`, the envelope's error as a HubError otherwise
 * (a success that is not an envelope is BAD_RESPONSE).
 * @param {Response} res
 * @param {number} timeoutMs - the call's limit, for the network error of a body cut off.
 * @returns {Promise<any>}
 */
async function readEnvelope(res, timeoutMs) {
  let text
  try {
    text = await res.text()
  } catch (error) {
    throw networkError(error, timeoutMs)
  }
  let parsed
  try {
    parsed = text === '' ? {} : JSON.parse(text)
  } catch {
    throw new HubError('BAD_RESPONSE', `non-JSON response (HTTP ${res.status})`, res.status)
  }
  if (parsed.ok !== true) {
    throw new HubError(parsed.error?.code ?? 'UNKNOWN', parsed.error?.message ?? 'unexpected envelope', res.status, parsed.error?.details?.reason)
  }
  return parsed.data
}

/**
 * Load the Hub device state from `<dshHome>/.hub/state.json`.
 * @param {string} dshHome - the product's DSH_HOME (isolated).
 * @returns {Promise<object>} the state, or a fresh fingerprint when absent.
 */
export async function loadHubState(dshHome) {
  try {
    const raw = await readFile(join(dshHome, '.hub', 'state.json'), 'utf8')
    return JSON.parse(raw)
  } catch {
    return { fingerprint: crypto.randomUUID() }
  }
}

/**
 * Persist the Hub device state. The file is product-local and mode-restricted;
 * it holds the refreshToken and the current session token, so it is treated
 * like the credentials document.
 * @param {string} dshHome - the product's DSH_HOME.
 * @param {object} state - the full state to write.
 */
export async function saveHubState(dshHome, state) {
  await mkdir(join(dshHome, '.hub'), { recursive: true })
  await writeFile(join(dshHome, '.hub', 'state.json'), JSON.stringify(state, null, 2), { mode: 0o600 })
}

/**
 * The pi-ai model rows for one catalog: only models the agent can actually
 * drive (`supportsTools`) go on the route — a model without tool calling
 * fails every agent turn with a 400, so it must not be selectable as the
 * session model. Ordering: free first (catalog order), then premium.
 * @param {object} catalog - the fetched catalog ({models, premium}).
 * @returns {object[]} pi-ai `models` entries.
 */
export function hubRouteModels(catalog) {
  const sections = [
    { models: catalog.models ?? [], presentation: HUB_MODEL_SECTIONS.free },
    { models: catalog.premium ?? [], presentation: { ...HUB_MODEL_SECTIONS.premium,
      sectionName: catalog.billing?.mode === 'usage' ? '专供模型（按用量）'
        : catalog.billing?.mode === 'fixed' ? '专供模型（按次）' : HUB_MODEL_SECTIONS.premium.sectionName } },
  ]
  return sections.flatMap(({ models, presentation }) => models.filter(m => m.supportsTools === true).map((m) => ({
    id: m.id,
    name: hubModelDisplayName(m),
    // Pure selector metadata. Both sections remain on the one real `hub`
    // route; this value never enters the provider/model request identity.
    presentation,
    // Only a declared token window belongs on the adapter. Character caps live
    // in writerx-hub-limits; an adapter fallback is not a Hub capacity claim.
    ...(isCapacity(m.contextWindow) ? { contextWindow: m.contextWindow } : {}),
    maxTokens: m.maxOutputTokens,
    // Profile semantics, labels and dispatch are one projection. Stable ids
    // preserve old sessions while DS/GLM use the existing literal preference API.
    ...hubModelReasoning(m),
    // Modalities pass through verbatim: the catalog's `input` declares what the
    // endpoint accepts (a vision model arrives as ["text","image"], which the
    // harness's image gate reads); absent stays absent, pi-ai's default applies.
    ...(Array.isArray(m.input) && m.input.length > 0
      ? { input: m.input.filter(v => typeof v === 'string' && v !== '') }
      : {}),
  })))
}

/** Hub owns wire values; Harness uses off for the public none spelling. Unknown levels stay unavailable. */
export function hubReasoningEfforts(levels) {
  return hubModelReasoning({ reasoningEfforts: levels }).reasoningEfforts
}

/** A disclosed capacity must be a positive safe integer in its own unit. */
function isCapacity(value) {
  return Number.isSafeInteger(value) && value > 0
}

/**
 * Preserve Hub character/token capacities separately, with catalog provenance.
 * Missing values remain absent and must not enable automatic task admission.
 * @param {object} catalog - the fetched catalog.
 * @param {string} hubOrigin - the configured Hub origin.
 * @param {string} [updatedAt] - observation time, injectable for deterministic checks.
 * @returns {object} writerx-hub-limits settings section.
 */
export function hubLimitsSnapshot(catalog, hubOrigin, updatedAt = new Date().toISOString()) {
  return {
    hubOrigin,
    updatedAt,
    models: [...catalog.models ?? [], ...catalog.premium ?? []]
      .filter(model => model.supportsTools === true)
      .map(model => ({
        modelId: model.id,
        ...(isCapacity(model.maxInputChars) ? { hubMaxInputChars: model.maxInputChars } : {}),
        ...(isCapacity(model.contextWindow) ? { modelContextTokens: model.contextWindow } : {}),
        ...(isCapacity(model.maxOutputTokens) ? { modelMaxOutputTokens: model.maxOutputTokens } : {}),
      })),
  }
}

/**
 * Stable fingerprint of everything a catalog sync would write to the profile
 * patch: the route's model list, the limits snapshot (timestamp excluded),
 * the Hub origin behind both rows, and the app version stamped on the client
 * header. Compared against the last synced value, so a relaunch with an
 * unchanged catalog never rewrites a hand-edited `cordis.patch.yml`.
 * 指纹含目录的产品视角：升级前按 WriterX 视角写下的路由在首次拿到 Hermes 目录时必然重写。
 * @param {object} catalog - the fetched catalog.
 * @param {string} hubBaseUrl - the configured Hub origin.
 * @param {string} appVersion - version stamped on `X-WriterX-Client`.
 * @returns {string} sha256 hex of the written content.
 */
export function catalogConfigFingerprint(catalog, hubBaseUrl, appVersion) {
  return createHash('sha256').update(JSON.stringify({
    product: typeof catalog?.product === 'string' ? catalog.product : '',
    models: hubRouteModels(catalog),
    limits: hubLimitsSnapshot(catalog, hubBaseUrl, ''),
    appVersion,
  })).digest('hex')
}

/**
 * Update the `hub` route of the product's model adapter in the profile patch
 * with the current catalog. The route is hand-declared (`openai-completions`
 * + the agent namespace as baseURL prefix), so the pi-ai adapter serves it
 * without any adapter code changes; the session token arrives through the
 * `WRITERX_HUB_SESSION_TOKEN` credential reference. The agent channel takes
 * OpenAI shapes as-is (`tools`, `stream_options`, `reasoning_effort`); the one
 * compat switch names the output cap `max_tokens` (the field every vendor
 * behind the Hub takes).
 * @param {string} dshHome - the product's DSH_HOME.
 * @param {string} hubBaseUrl - the Hub origin (settings need the real endpoint).
 * @param {object} catalog - the fetched catalog ({models, premium}).
 * @param {string} [appVersion] - stamped on `X-WriterX-Client: hermes/<version>` (stats only on the Hub).
 * @returns {Promise<{ modelIds: string[] }>} the ids now on the route.
 */
export async function syncProviderConfig(dshHome, hubBaseUrl, catalog, appVersion = '0.0.0') {
  const patchPath = profilePatchPath(dshHome)
  // Only the `hub` key of the volatile providers map is machine-owned; BYOK
  // providers written by the owner stay untouched beside it.
  const rows = await readProfilePatch(patchPath)
  const row = rows.find(entry => entry && typeof entry === 'object' && !Array.isArray(entry) && entry.id === 'writerx-model-adapters')
  const existing = row?.config?.providers
  const preserved = existing !== null && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}
  const models = hubRouteModels(catalog)
  await upsertProfileRowConfig(patchPath, 'writerx-model-adapters', {
    providers: {
      ...preserved,
      [HUB_ROUTE]: {
        displayName: 'WriterX 云',
        apiKeyEnv: 'WRITERX_HUB_SESSION_TOKEN',
        api: 'openai-completions',
        // pi-ai passes baseURL to the openai SDK as a prefix and appends
        // `/chat/completions`, so the route ends at the agent namespace.
        baseURL: `${hubBaseUrl}${AGENT_NAMESPACE}`,
        headers: { 'X-WriterX-Client': `hermes/${appVersion}` },
        // pi-ai guesses OpenAI-native behaviour for a URL it does not recognize:
        // `max_completion_tokens` for the output cap, a `store: false` field, and
        // the system prompt of a reasoning model on the `developer` role. The
        // vendors behind the Hub take `max_tokens`, reject unknown fields, and
        // only know `system` (400 → the Hub's LLM_UPSTREAM_BAD_REQUEST); the Hub
        // whitelists top-level fields as well, this keeps all three off the wire
        // at the source.
        compat: { maxTokensField: 'max_tokens', supportsStore: false, supportsDeveloperRole: false },
        models,
      },
    },
  })
  await upsertProfileRowConfig(patchPath, 'writerx-hub-limits', hubLimitsSnapshot(catalog, hubBaseUrl))
  return { modelIds: models.map(m => m.id) }
}
