// WriterX Hub lifecycle service (main-process side, electron-free so it stays
// unit-testable). Owns the device state (fingerprint/installation/refresh
// token), the 2h session-token renewal loop, and the credentials write that
// feeds the harness llm-pi-ai `hub` route (`WRITERX_HUB_SESSION_TOKEN`).
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { load, dump } from 'js-yaml'
import { normalizeEntitlement, reconcileEntitlement, currentEntitlement } from './membership.mjs'
import {
  createHubClient, HUB_ROUTE, HubError, hubRouteModels, isHermesCatalog, loadHubState,
  normalizeSessionExchange, normalizeSessionExpiresAt, saveHubState, syncProviderConfig, catalogConfigFingerprint,
} from './hub-api.mjs'
import { profilePatchPath, readProfilePatch, upsertProfileRowConfig } from './profile-patch.mjs'

/** Hub codes that mean "this token is not good": exchange a fresh one and retry once. */
const STALE_SESSION_CODES = new Set(['LLM_SESSION_EXPIRED', 'LLM_LOGIN_REQUIRED', 'UNAUTHORIZED'])
/** Explicit account refusals; transport/server errors must not discard a same-account cache. */
const INVALID_ACCOUNT_CODES = new Set(['AUTH_FAILED', 'UNAUTHORIZED', 'FORBIDDEN', 'ACCOUNT_DISABLED', 'ACCOUNT_REVOKED'])

/** Credential reference the llm-pi-ai `hub` route resolves per request. */
export const SESSION_CREDENTIAL = 'WRITERX_HUB_SESSION_TOKEN'

/** Renew the session token this long before it expires (it lives 2h). */
export const RENEW_AHEAD_MS = 5 * 60_000
/** How often the renewal loop looks at the clock. */
export const RENEW_TICK_MS = 60_000
/** Account membership and server mode are refreshed independently of the 2h access token. */
export const ACCOUNT_REFRESH_MS = 5 * 60_000
/**
 * 生图请求的令牌被拒、本机令牌还没换时，最多等账号同步（轮换刷新令牌）多久再用新令牌问一次（WriterX image_balance 同数）。
 */
export const IMAGE_TOKEN_WAIT_MS = 25_000
/**
 * While this run holds no Hermes admission verdict at all (the Hub was unreachable at launch, or every
 * check so far failed), the account is tried again this soon instead, so the workbench comes back soon
 * after the Hub does. Below {@link RENEW_TICK_MS}: every tick tries again.
 */
export const ACCOUNT_RETRY_MS = 50_000
/** Bound the durable Plaza receipt outbox; every entry expires server-side. */
const PLAZA_RECEIPT_OUTBOX_MAX = 128

function accountIdOf(user) {
  const id = user?.id
  if (typeof id === 'string' && id.trim() !== '') return id.trim()
  if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return String(id)
  return null
}

/** Only explicitly public fields are allowed to leave the main process. */
function publicUser(user) {
  if (accountIdOf(user) === null) return null
  return {
    id: user.id,
    ...(typeof user.email === 'string' ? { email: user.email } : {}),
    ...(typeof user.nickname === 'string' ? { nickname: user.nickname } : {}),
    ...(typeof user.createdAt === 'number' && Number.isFinite(user.createdAt) ? { createdAt: user.createdAt } : {}),
  }
}

/**
 * Whether the Hub answered with a verdict on this request: a 4xx other than a timeout or a rate limit.
 * Everything else — offline, a timeout, a 5xx, a rate limit, an unreadable body — is a check that
 * could not be made, not a refusal.
 */
function hubRefused(error) {
  return error instanceof HubError && typeof error.status === 'number'
    && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429
}

function normalizeHermesAccess(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || !['closed', 'allowlist', 'open'].includes(value.mode)
    || typeof value.allowed !== 'boolean'
    || !['', 'closed', 'not_allowlisted'].includes(value.reason)
    || typeof value.checkedAt !== 'number' || !Number.isFinite(value.checkedAt) || value.checkedAt < 0) {
    throw new HubError('BAD_RESPONSE', 'Hermes 准入响应格式不正确。', 200)
  }
  return {
    mode: value.mode,
    allowed: value.allowed,
    reason: value.reason,
    checkedAt: value.checkedAt,
  }
}

function normalizePendingPlazaReceipts(value, hubOrigin, timestamp) {
  if (!Array.isArray(value)) return []
  return value.flatMap((row) => {
    const legacyInstalled = row !== null && typeof row === 'object' && !Array.isArray(row)
      && row.phase === undefined
    const phase = legacyInstalled ? 'installed' : row?.phase
    if (row === null || typeof row !== 'object' || Array.isArray(row)
      || typeof row.token !== 'string' || row.token.trim() === ''
      || typeof row.accountId !== 'string' || row.accountId.trim() === ''
      || row.hubOrigin !== hubOrigin
      || typeof row.expiresAt !== 'number' || !Number.isFinite(row.expiresAt)
      || row.expiresAt <= timestamp
      || (phase !== 'prepared' && phase !== 'installed')
      || (phase === 'prepared' && (
        typeof row.skillId !== 'string' || row.skillId === ''
        || typeof row.skillVersion !== 'string' || row.skillVersion === ''
        || typeof row.contentSha256 !== 'string' || row.contentSha256 === ''
        || typeof row.bundleSha256 !== 'string'
        || typeof row.transactionId !== 'string' || row.transactionId === ''
      ))) return []
    return [{
      token: row.token,
      accountId: row.accountId,
      hubOrigin,
      expiresAt: Math.trunc(row.expiresAt),
      skillId: typeof row.skillId === 'string' ? row.skillId : '',
      skillVersion: typeof row.skillVersion === 'string' ? row.skillVersion : '',
      contentSha256: typeof row.contentSha256 === 'string' ? row.contentSha256 : '',
      bundleSha256: typeof row.bundleSha256 === 'string' ? row.bundleSha256 : '',
      transactionId: typeof row.transactionId === 'string' ? row.transactionId : '',
      preparedAt: typeof row.preparedAt === 'number' && Number.isFinite(row.preparedAt) ? Math.trunc(row.preparedAt) : 0,
      phase,
    }]
  }).slice(0, PLAZA_RECEIPT_OUTBOX_MAX)
}

/** 换会话时服务端按 Hermes 复核内测准入被拒（403）。 */
function isHermesAccessDenied(error) {
  return error instanceof HubError && error.code === 'HERMES_ACCESS_DENIED'
}

/** 服务端未回显 Hermes 视角的目录（未升级）：不缓存、不落盘。 */
function catalogProductMismatch() {
  return new HubError('CATALOG_PRODUCT_MISMATCH', 'Hub 暂未返回 Hermes 模型目录，已沿用上次确认的模型列表。', 200)
}

function publicFailure(error) {
  if (error === null) return null
  const code = typeof error?.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'NETWORK'
  return {
    code,
    // A remote/transport error may contain request details. Never echo it in
    // a renderer snapshot (in particular, no refresh or session credentials).
    message: INVALID_ACCOUNT_CODES.has(code) ? '账号登录已失效，请重新登录。' : '暂时无法同步账号服务，请稍后重试。',
  }
}

/**
 * The model new installs start on: the first FREE model the agent can drive
 * (tool calling), in catalog order. Undefined when the catalog offers none.
 * @param {object} catalog - the fetched catalog.
 * @returns {string | undefined} a model id.
 */
export function defaultHubModel(catalog) {
  return (catalog.models ?? []).find(m => m.supportsTools === true)?.id
}

/**
 * Create the Hub lifecycle service.
 * @param {object} options
 * @param {string} options.dshHome - the product's isolated DSH_HOME.
 * @param {string} options.hubBaseUrl - Hub origin (env-overridable for the dev stack).
 * @param {string} options.appVersion - reported to the installation endpoint.
 * @param {boolean} [options.modelRoute] - sync the Hub model catalog into the
 *   engine's `llm-pi-ai` provider table (the `hub` route over the agent
 *   channel) and seed the default model on first run. On by default since the
 *   Hub agent channel ships; `WRITERX_HUB_MODEL_ROUTE=0` turns it off.
 * @param {() => number} [options.enginePort] - the dsh web server's port once
 *   it is up (0 before). While the engine is up, session tokens are written
 *   through its private credential endpoint (legacy `credentials.set/unset`
 *   RPC only when no bridge token was configured) — the file's owner
 *   serializes every write, so a renewal can never overwrite a key the user
 *   just saved through the settings page (the old read-modify-write race).
 * @param {() => string} [options.engineCredentialToken] - private loopback bridge credential.
 * @param {object} [options.hub] - injected client for tests.
 * @param {() => number} [options.now] - clock override for deterministic expiry tests.
 * @param {() => void} [options.onEntitlementsChanged] - no-payload notification after public facts change.
 * @param {(feature: string, snapshot: object) => void} [options.authorizeFeature] - optional legacy hook for feature-scoped account calls; community authorship does not use it.
 * @param {number} [options.imageTokenWaitMs] - 生图请求的令牌被拒时最多等账号同步多久（默认 {@link IMAGE_TOKEN_WAIT_MS}；测试用）。
 * @returns {object} the service face.
 */
export function createHubService({ dshHome, hubBaseUrl, appVersion = '0.5.1', modelRoute = true, enginePort, engineCredentialToken, hub, now = () => Date.now(), onEntitlementsChanged, authorizeFeature, imageTokenWaitMs = IMAGE_TOKEN_WAIT_MS }) {
  const client = hub ?? createHubClient(hubBaseUrl)
  const hubOrigin = new URL(hubBaseUrl).origin
  /** @type {object | null} */
  let state = null
  /** Last init/renewal transport failure, surfaced to the login page. */
  let lastError = null
  /** The last catalog fetched (served to the renderer; refreshed on demand). */
  let catalog = null
  let catalogAt = 0
  let catalogFlight = null
  let gatingMode = null
  let configCheckedAt = null
  let configError = null
  let configFlight = null
  let accountEpoch = 0
  // These facts are deliberately not loaded from editable .hub/state.json.
  // Only a successful login/register/refresh in this process can confirm them.
  let verifiedUser = null
  let confirmedEntitlement = null
  // Product admission is process-local on purpose. A saved state file is
  // editable, so every application start must ask the Hub again before the
  // official Hermes workbench is shown. We do not re-check every Agent call.
  let confirmedHermesAccess = null
  let lastAccountAttemptAt = 0
  let accountWork = Promise.resolve()
  let stateWrites = Promise.resolve()
  let credentialWrites = Promise.resolve()
  let refreshFlight = null
  let sessionFlight = null
  let renewalFlight = null
  let initFlight = null
  let disposed = false
  let notifiedSignature = ''
  /** @type {ReturnType<typeof setInterval> | null} */
  let renewTimer = null

  const credentialsPath = () => join(dshHome, '.credentials.yaml')

  const isCurrent = epoch => !disposed && state !== null && epoch === accountEpoch
  const accountChanged = () => new HubError('ACCOUNT_CHANGED', '账号状态已变更，请重试。', 409)
  function assertCurrent(epoch) {
    if (!isCurrent(epoch)) throw accountChanged()
  }

  function persistState(epoch = accountEpoch) {
    const snapshot = JSON.parse(JSON.stringify(state))
    const task = stateWrites.then(() => isCurrent(epoch) ? saveHubState(dshHome, snapshot) : undefined)
    stateWrites = task.catch(() => {})
    return task
  }

  // Refresh rotates a single-use token. Serialize all work that consumes it,
  // including exchanges, so no concurrent request uses yesterday's token.
  // The queue survives an epoch change: a late exchange must finish before a
  // new account rebinds the same installation on the server.
  function queueAccountWork(epoch, work) {
    const task = accountWork.then(() => { assertCurrent(epoch); return work(epoch) })
    accountWork = task.catch(() => {})
    return task
  }

  function revokeAccount() {
    accountEpoch += 1
    verifiedUser = null
    confirmedEntitlement = null
    confirmedHermesAccess = null
    state.user = undefined
    state.refreshToken = undefined
    state.refreshExpiresAt = undefined
    state.entitlement = undefined
    state.entitlementAccountId = undefined
    state.entitlementCheckedAt = undefined
    state.session = undefined
    state.pendingOrder = undefined
    // Do not turn an explicit logout into a guest access token whose legacy
    // server-side installation binding could recover the previous account.
    state.signedOut = true
    lastAccountAttemptAt = 0
    return accountEpoch
  }

  async function persistRevocation(epoch) {
    try {
      await persistState(epoch)
      await writeSessionCredential('', epoch)
    } finally {
      if (isCurrent(epoch)) notifyEntitlementsChanged()
    }
  }

  /**
   * Remove only the short-lived model credential while retaining the user's
   * refresh login. Hermes admission failures must not silently turn into an
   * authenticated model session, but the login page still needs the account
   * identity so it can explain the refusal and let the user switch accounts.
   */
  async function clearAccessSession(epoch) {
    assertCurrent(epoch)
    state.session = undefined
    try {
      await persistState(epoch)
      assertCurrent(epoch)
      await writeSessionCredential('', epoch)
      assertCurrent(epoch)
    } finally {
      if (isCurrent(epoch)) notifyEntitlementsChanged()
    }
  }

  async function invalidateAccount(epoch, error) {
    assertCurrent(epoch)
    const nextEpoch = revokeAccount()
    lastError = error
    await persistRevocation(nextEpoch)
  }

  /**
   * 换会话时服务端复核 Hermes 内测准入被拒（403 HERMES_ACCESS_DENIED，reason =
   * closed | not_allowlisted）：与 /hermes/access 的拒绝同义——记为本账号本代次的
   * 准入否决、只清模型凭据、保留登录身份，由登录门控页按原因说明。不重试：后续换会话
   * 在本地准入检查处即停，直到下一次账号同步重新核验准入。准入不是网络故障，不记 lastError。
   */
  async function denyHermesAccess(epoch, error) {
    assertCurrent(epoch)
    const reason = error.reason === 'closed' ? 'closed' : 'not_allowlisted'
    acceptHermesAccess({ mode: reason === 'closed' ? 'closed' : 'allowlist', allowed: false, reason, checkedAt: now() }, epoch)
    await clearAccessSession(epoch)
  }

  /** 记录一次失败供界面说明；准入否决由 hermesAccess 表达，不当作连接故障。 */
  function recordFailure(epoch, error) {
    if (!isCurrent(epoch)) return
    if (error instanceof HubError && (error.code === 'HERMES_ACCESS_DENIED' || error.code === 'HERMES_ACCESS_CLOSED')) return
    lastError = error
  }

  /**
   * Persist the session token. While the engine is up the write goes through
   * its private endpoint / legacy RPC (the owner's serialized write path — no
   * read-modify-write race with a user's own key saves). Before the engine
   * boots (first launch, init) the file is written directly in the version-1
   * refs layout — there is no other writer yet, so no race either.
   * @param {string} token - the fresh session token ('' clears the credential).
   */
  function writeSessionCredential(token, epoch = accountEpoch) {
    const task = credentialWrites.then(async () => {
      if (!isCurrent(epoch)) return
      if (token !== '' && state.session?.token !== token) return
      await writeSessionCredentialNow(token)
    })
    credentialWrites = task.catch(() => {})
    return task
  }

  async function writeSessionCredentialNow(token) {
    const port = typeof enginePort === 'function' ? enginePort() : 0
    if (port > 0) {
      const bridgeToken = typeof engineCredentialToken === 'function' ? engineCredentialToken() : ''
      try {
        const method = token === '' ? 'credentials/unset' : 'credentials/set'
        const args = token === '' ? { ref: SESSION_CREDENTIAL } : { ref: SESSION_CREDENTIAL, value: token }
        const privateWrite = typeof bridgeToken === 'string' && bridgeToken !== ''
        const res = await fetch(`http://127.0.0.1:${port}${privateWrite ? '/writerx-entitlements/internal/session' : `/api/${method}`}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(privateWrite ? { authorization: `Bearer ${bridgeToken}` } : {}) },
          body: JSON.stringify(privateWrite ? { token } : { type: 'client-request', rpcId: `hub-cred-${now()}`, method, payload: { args } }),
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
        })
        const body = await res.json()
        if (res.ok && (privateWrite ? body?.ok === true : body?.result?.ok === true)) return
      } catch {
        // A serving engine owns the file. Never bypass its refusal by
        // falling back to a racy (and potentially unauthorized) disk write.
      }
      throw new HubError('CREDENTIAL_WRITE_FAILED', '无法更新引擎账号凭据，请重试。', undefined)
    }
    let credentials = {}
    try {
      credentials = load(await readFile(credentialsPath(), 'utf8')) ?? {}
    } catch {
      // Absent credentials document: the hub token becomes its first entry.
    }
    const refs = { ...(credentials.refs ?? {}) }
    // Migrate the pre-release flat spelling of our own key, then set it.
    delete credentials[SESSION_CREDENTIAL]
    if (token === '') delete refs[SESSION_CREDENTIAL]
    else refs[SESSION_CREDENTIAL] = token
    const next = { version: 1, refs }
    if (credentials.records !== undefined) next.records = credentials.records
    await writeFile(credentialsPath(), dump(next, { lineWidth: -1 }), { encoding: 'utf8', mode: 0o600 })
  }

  /** Renew the session token when missing or within {@link RENEW_AHEAD_MS} of expiry. */
  function ensureSession(epoch = accountEpoch) {
    if (state === null) throw new Error('hub service not initialized')
    if (sessionFlight?.epoch === epoch) return sessionFlight.task
    const task = queueAccountWork(epoch, exchangeSession)
    const flight = { epoch, task }
    sessionFlight = flight
    task.finally(() => { if (sessionFlight === flight) sessionFlight = null }).catch(() => {})
    return task
  }

  function assertHermesSessionAdmission(epoch) {
    assertCurrent(epoch)
    if (state.refreshToken === undefined) {
      throw new HubError('LLM_LOGIN_REQUIRED', '请先登录账号。', 401)
    }
    const access = hermesAccessSnapshot()
    if (access?.allowed === true) return
    if (access?.reason === 'closed') {
      throw new HubError('HERMES_ACCESS_CLOSED', 'Hermes 目前暂未开放，请稍后再试。', 403)
    }
    if (access?.reason === 'not_allowlisted') {
      throw new HubError('HERMES_ACCESS_DENIED', '当前账号尚未获得 Hermes 使用资格。', 403)
    }
    throw new HubError('HERMES_ACCESS_UNAVAILABLE', '暂时无法核验 Hermes 使用资格，请稍后重试。', 503)
  }

  async function exchangeSession(epoch) {
    assertCurrent(epoch)
    assertHermesSessionAdmission(epoch)
    if (state.session !== undefined) {
      try {
        const expiresAt = normalizeSessionExpiresAt(state.session.expiresAt)
        if (expiresAt - now() > RENEW_AHEAD_MS) {
          state.session.expiresAt = expiresAt
          return state.session
        }
      } catch {
        // A pre-release or manually edited state may contain an unusable
        // expiry. Discard it and obtain a new, validated access session.
      }
      state.session = undefined
    }
    if (state.refreshToken === undefined && state.signedOut === true) {
      throw new HubError('LLM_LOGIN_REQUIRED', '请先登录账号。', 401)
    }
    if (state.installation === undefined) {
      const installation = await client.registerInstallation(state.fingerprint, appVersion)
      assertCurrent(epoch)
      state.installation = installation
      await persistState(epoch)
      assertCurrent(epoch)
    }
    let result
    try {
      result = await client.exchangeSession(state.installation, state.fingerprint, state.refreshToken)
    } catch (error) {
      assertCurrent(epoch)
      if (isHermesAccessDenied(error)) {
        await denyHermesAccess(epoch, error)
        throw error
      }
      // Only the server's explicit installation-invalid reason authorizes one
      // replacement. Account refusals, 500s and rate limits cannot destroy it.
      if (!(error instanceof HubError) || error.code !== 'UNAUTHORIZED' || error.reason !== 'installation_invalid') {
        if (state.refreshToken !== undefined && error instanceof HubError && INVALID_ACCOUNT_CODES.has(error.code)) {
          await invalidateAccount(epoch, error)
        }
        throw error
      }
      const installation = await client.registerInstallation(state.fingerprint, appVersion)
      assertCurrent(epoch)
      state.installation = installation
      await persistState(epoch)
      assertCurrent(epoch)
      try {
        result = await client.exchangeSession(state.installation, state.fingerprint, state.refreshToken)
      } catch (retryError) {
        assertCurrent(epoch)
        if (isHermesAccessDenied(retryError)) {
          await denyHermesAccess(epoch, retryError)
          throw retryError
        }
        if (state.refreshToken !== undefined && retryError instanceof HubError && retryError.reason !== 'installation_invalid' && INVALID_ACCOUNT_CODES.has(retryError.code)) {
          await invalidateAccount(epoch, retryError)
        }
        throw retryError
      }
    }
    assertCurrent(epoch)
    result = normalizeSessionExchange(result)
    if (result.expiresAt <= now()) throw new HubError('BAD_RESPONSE', '登录状态已过期。', 200)
    // The access endpoint may silently degrade an invalid refresh token to a
    // guest session. Such a token must not keep an authenticated local face.
    if (state.refreshToken !== undefined && result.tier === 'guest') {
      const error = new HubError('AUTH_FAILED', '账号登录已失效，请重新登录。', 401)
      await invalidateAccount(epoch, error)
      throw error
    }
    state.session = { token: result.token, expiresAt: result.expiresAt, tier: result.tier }
    try {
      await persistState(epoch)
      assertCurrent(epoch)
      await writeSessionCredential(result.token, epoch)
      assertCurrent(epoch)
    } catch (error) {
      // A failed engine write must be retried; do not keep returning this
      // apparently fresh session for two hours without its credential.
      if (isCurrent(epoch) && state.session?.token === result.token) state.session = undefined
      throw error
    }
    return state.session
  }

  /**
   * Run one authenticated Hub call; when the Hub answers that the token is
   * not (or no longer) good, exchange a fresh one and retry once. Covers a
   * token the Hub invalidated ahead of its expiry (a redeploy) — the engine's
   * own requests read the credential per call, so the fresh token reaches
   * them too.
   * @template T
   * @param {(token: string) => Promise<T>} call
   * @returns {Promise<T>}
   */
  async function withSession(call) {
    const epoch = accountEpoch
    const session = await ensureSession(epoch)
    assertCurrent(epoch)
    try {
      const result = await call(session.token)
      assertCurrent(epoch)
      return result
    } catch (error) {
      assertCurrent(epoch)
      // 模型不对 Hermes 开放：后台强制刷新目录，走默认模型自愈；本次调用不重试。
      if (error instanceof HubError && error.code === 'LLM_MODEL_UNAVAILABLE' && error.reason === 'product_scope') {
        void syncCatalog().catch(() => {})
        throw error
      }
      if (!(error instanceof HubError) || !STALE_SESSION_CODES.has(error.code)) throw error
      if (state.refreshToken !== undefined) await syncAccount()
      else if (state.session?.token === session.token) state.session = undefined
      assertCurrent(epoch)
      const fresh = await ensureSession(epoch)
      assertCurrent(epoch)
      const result = await call(fresh.token)
      assertCurrent(epoch)
      return result
    }
  }

  function withAccount(call, feature, requiresAdmission = true) {
    const epoch = accountEpoch
    return queueAccountWork(epoch, async () => {
      if (verifiedUser === null || state.refreshToken === undefined) {
        throw new HubError('LLM_LOGIN_REQUIRED', '请先登录账号。', 401)
      }
      if (requiresAdmission) assertHermesSessionAdmission(epoch)
      if (feature !== undefined) {
        if (typeof authorizeFeature !== 'function') {
          throw new HubError('ENTITLEMENT_UNAVAILABLE', '暂时无法确认会员权益，请同步账号后重试。', 503)
        }
        // This synchronous check runs after earlier account work, immediately
        // before reading the current credential and issuing the request.
        // An IPC admission from before this queue wait is not authorization.
        authorizeFeature(feature, publicEntitlements())
      }
      const result = await call(state.refreshToken)
      assertCurrent(epoch)
      return result
    })
  }

  function receiptRetryable(error) {
    return !(error instanceof HubError)
      || error.status === undefined
      || error.status === 408
      || error.status === 429
      || error.status >= 500
  }

  let balanceFlight = null
  function accountPackBalance() {
    const epoch = accountEpoch
    if (balanceFlight?.epoch === epoch) return balanceFlight.task
    const task = (async () => {
      if (verifiedUser === null || !state?.refreshToken) throw new HubError('LLM_LOGIN_REQUIRED', '请先登录后查看余额。', 401)
      if (typeof client.accountQuotaBalance !== 'function') return withSession(token => client.packBalance(token))
      // This read must not wait behind model-session renewal in accountWork.
      const token = state.refreshToken
      try {
        const result = await client.accountQuotaBalance(token)
        assertCurrent(epoch)
        if (!Number.isSafeInteger(result?.totalRemaining) || result.totalRemaining < 0 || !Array.isArray(result.packs)) throw new HubError('BAD_RESPONSE', '余额回执无效，请重试；未知余额不是零。', 200)
        return result
      } catch (error) {
        assertCurrent(epoch)
        if (error instanceof HubError && [404, 405].includes(error.status)) return withSession(token => client.packBalance(token))
        throw error
      }
    })()
    const flight = { epoch, task }
    balanceFlight = flight
    task.finally(() => { if (balanceFlight === flight) balanceFlight = null }).catch(() => {})
    return task
  }

  // ── 生图（AI 配图）────────────────────────────────────────────────────────
  // 生图接口只认账号刷新令牌，令牌不出主进程：图库（image-library.mjs）只经下面的 image 面调用。
  // 这里不排账号队列：建任务最长 60 秒、查任务会挂着等最长 25 秒（wait），排在队列里会挡住模型会话续期与账号同步。
  // 照 accountPackBalance 的做法读当前令牌、调用前后核对账号代次。令牌碰上账号同步轮换时 Hub 回 UNAUTHORIZED：
  // 等轮换落地、换新令牌再问一次（见 withImageToken；建任务带幂等键，再问拿回同一张，不会多扣）。
  let imageCatalogCache = null
  let imageCatalogFlight = null
  let imageBalanceFlight = null

  /** 现在登录的是谁（不含令牌）；没登录为 null。 */
  function imageAccount() {
    const accountId = accountIdOf(verifiedUser)
    if (state === null || accountId === null || state.refreshToken === undefined) return null
    return { accountId, hubOrigin, epoch: accountEpoch }
  }

  /**
   * 请求还没发出去就拦下了（没登录、换了号、没有 Hermes 使用资格）：Hub 一定没收到。图库据此判断
   * 建任务一定没受理（image-library.mjs 的 surelyNotAccepted），说准受理不受理之前不删「提交中」。
   */
  const unsent = error => Object.assign(error, { unsent: true })

  /**
   * 等账号队列里已经排着的事做完（账号同步就在里面轮换刷新令牌、写回新令牌），最多 ms 毫秒。
   * 队列只会成功（失败在 queueAccountWork 里吞掉了），等它不会把这里变成报错。
   * @param {number} ms
   * @returns {Promise<boolean>} 等到了为 true，超时为 false
   */
  function settleAccountWork(ms) {
    let timer
    const timeout = new Promise(resolve => {
      timer = setTimeout(resolve, ms, false)
      // 等着的这一下不拦着退出。
      timer.unref?.()
    })
    return Promise.race([accountWork.then(() => true), timeout]).finally(() => { clearTimeout(timer) })
  }

  /**
   * 用现在的刷新令牌调一次生图接口。令牌被拒（UNAUTHORIZED）时不急着当成登录失效：账号同步（启动、窗口回到前台、
   * 定时、打开账号页）一轮换令牌，Hub 就吊销旧令牌，本机却要等轮换的回答回来才换上新令牌，这中间的请求都会被拒。
   * - 令牌已经换了：用新令牌再问一次。
   * - 还没换：等账号队列跑完（最多 25 秒，WriterX image_balance 同数），换了就用新令牌再问一次。
   * - 令牌一直没变：登录真失效了，原样回 UNAUTHORIZED。等满 25 秒账号还在同步：回 NETWORK「账号正在同步」，
   *   不说成登录失效。
   * 被拒的那一次 Hub 一定没受理：等的时候换了号、等超时都标 unsent（图库按「一定没受理」处理）；建任务再问还是
   * 同一个幂等键、同一份内容，不会多扣。只再问一次。
   * @template T
   * @param {(refreshToken: string) => Promise<T>} call
   * @param {{ accountId?: string, admission?: boolean }} [options] - accountId：这件事属于哪个账号（换了号就不做）；
   *   admission：先核对 Hermes 使用资格（建任务要，查任务、取图不要：占了张数的图换号回来照样取）。
   * @returns {Promise<T>}
   */
  async function withImageToken(call, { accountId, admission = false } = {}) {
    const epoch = accountEpoch
    const current = imageAccount()
    if (current === null) throw unsent(new HubError('LLM_LOGIN_REQUIRED', '请先登录账号。', 401))
    if (accountId !== undefined && current.accountId !== accountId) throw unsent(accountChanged())
    // 核对 Hermes 使用资格：拦在发出去之前，Hub 一定没受理。
    const admit = () => {
      if (!admission) return
      try {
        assertHermesSessionAdmission(epoch)
      } catch (refusal) {
        throw refusal instanceof Error ? unsent(refusal) : refusal
      }
    }
    admit()
    // 半路换了号：回来的答复不作数（可能已经受理了）。连接都没建起来的照样算没发出去。
    const settle = async run => {
      try {
        const result = await run()
        assertCurrent(epoch)
        return result
      } catch (error) {
        if (!isCurrent(epoch)) throw error?.unsent === true ? unsent(accountChanged()) : accountChanged()
        throw error
      }
    }
    const token = state.refreshToken
    try {
      return await settle(() => call(token))
    } catch (error) {
      if (!(error instanceof HubError) || error.code !== 'UNAUTHORIZED') throw error
      const settled = state.refreshToken === token ? await settleAccountWork(imageTokenWaitMs) : true
      if (!isCurrent(epoch)) throw unsent(accountChanged())
      const fresh = state.refreshToken
      if (fresh === undefined || fresh === token) {
        if (settled) throw error
        throw unsent(new HubError('NETWORK', '账号正在同步，请稍后再试。'))
      }
      // 等的是整条账号队列：同一轮同步也重新核对了 Hermes 使用资格（移出名单、产品关了），再问之前照第一次再核对一遍。
      admit()
      return settle(() => call(fresh))
    }
  }

  /** 生图目录：5 分钟内用上次的；旧 Hub 没有生图接口（未知端点）当作服务没开。 */
  function imageCatalog({ force = false } = {}) {
    if (!force && imageCatalogCache !== null && now() - imageCatalogCache.at < 5 * 60_000) return Promise.resolve(imageCatalogCache.value)
    if (imageCatalogFlight !== null) return imageCatalogFlight
    const task = (async () => {
      if (typeof client.imageCatalog !== 'function') return { enabled: false, models: [], textCheck: false }
      let value
      try {
        value = await client.imageCatalog()
      } catch (error) {
        if (!(error instanceof HubError) || error.code !== 'NOT_FOUND') throw error
        value = { enabled: false, models: [], textCheck: false }
      }
      if (!disposed) imageCatalogCache = { at: now(), value }
      return value
    })()
    imageCatalogFlight = task
    task.finally(() => { if (imageCatalogFlight === task) imageCatalogFlight = null }).catch(() => {})
    return task
  }

  function imageBalance() {
    const epoch = accountEpoch
    if (imageBalanceFlight?.epoch === epoch) return imageBalanceFlight.task
    const task = withImageToken(token => client.imageBalance(token))
    const flight = { epoch, task }
    imageBalanceFlight = flight
    task.finally(() => { if (imageBalanceFlight === flight) imageBalanceFlight = null }).catch(() => {})
    return task
  }

  function receiptResult(value) {
    return {
      state: 'confirmed',
      counted: value?.counted === true,
      eligible: value?.eligible === true,
      reason: typeof value?.reason === 'string' ? value.reason : '',
    }
  }

  async function preparePlazaReceipt(intent, accountId, epoch) {
    assertCurrent(epoch)
    const entry = {
      token: intent.token,
      accountId,
      hubOrigin,
      expiresAt: Math.trunc(intent.expiresAt),
      skillId: intent.skillId,
      skillVersion: intent.skillVersion,
      contentSha256: intent.contentSha256,
      bundleSha256: intent.bundleSha256,
      transactionId: crypto.randomUUID(),
      preparedAt: now(),
      phase: 'prepared',
    }
    const rows = normalizePendingPlazaReceipts(state.pendingPlazaReceipts, hubOrigin, now())
      .filter(row => row.token !== entry.token)
    if (rows.length >= PLAZA_RECEIPT_OUTBOX_MAX) {
      throw new HubError('PLAZA_RECEIPT_QUEUE_FULL', '待确认的技能安装过多，请联网同步后重试。', 503)
    }
    state.pendingPlazaReceipts = [...rows, entry]
    await persistState(epoch)
    assertCurrent(epoch)
    return entry
  }

  async function setPlazaReceiptPhase(token, phase, epoch) {
    assertCurrent(epoch)
    const rows = normalizePendingPlazaReceipts(state.pendingPlazaReceipts, hubOrigin, now())
    state.pendingPlazaReceipts = rows.map(row => row.token === token ? { ...row, phase } : row)
    await persistState(epoch)
    assertCurrent(epoch)
  }

  async function removePlazaReceipt(token, epoch) {
    assertCurrent(epoch)
    state.pendingPlazaReceipts = normalizePendingPlazaReceipts(state.pendingPlazaReceipts, hubOrigin, now())
      .filter(row => row.token !== token)
    await persistState(epoch)
    assertCurrent(epoch)
  }

  async function completePlazaReceipt(refreshToken, intent, epoch) {
    try {
      const result = receiptResult(await client.plazaInstallComplete(refreshToken, intent.token))
      assertCurrent(epoch)
      await removePlazaReceipt(intent.token, epoch).catch(() => {})
      return result
    } catch (error) {
      if (!isCurrent(epoch)) throw accountChanged()
      if (receiptRetryable(error) && intent.expiresAt > now()) return { state: 'pending', reason: 'RETRY_SCHEDULED' }
      await removePlazaReceipt(intent.token, epoch).catch(() => {})
      return {
        state: 'skipped',
        reason: error instanceof HubError && /^[A-Z][A-Z0-9_]+$/.test(error.code)
          ? error.code
          : 'RECEIPT_REJECTED',
      }
    }
  }

  /** Retry current-account install receipts after startup/sync/renewal. */
  function flushPendingPlazaReceipts() {
    if (state === null || verifiedUser === null || state.refreshToken === undefined
      || hermesAccessSnapshot()?.allowed !== true) return Promise.resolve()
    const epoch = accountEpoch
    return queueAccountWork(epoch, async () => {
      const accountId = accountIdOf(verifiedUser)
      if (accountId === null || state.refreshToken === undefined) return
      const refreshToken = state.refreshToken
      const persisted = Array.isArray(state.pendingPlazaReceipts) ? state.pendingPlazaReceipts : []
      const original = normalizePendingPlazaReceipts(state.pendingPlazaReceipts, hubOrigin, now())
      const keep = []
      for (const entry of original) {
        if (entry.accountId !== accountId || entry.phase !== 'installed') {
          keep.push(entry)
          continue
        }
        try {
          await client.plazaInstallComplete(refreshToken, entry.token)
          assertCurrent(epoch)
        } catch (error) {
          // logout/account switch invalidates the whole snapshot. Leave the
          // durable outbox untouched; the same account can safely retry it.
          if (!isCurrent(epoch)) throw accountChanged()
          if (receiptRetryable(error) && entry.expiresAt > now()) keep.push(entry)
        }
      }
      assertCurrent(epoch)
      state.pendingPlazaReceipts = keep
      if (JSON.stringify(persisted) !== JSON.stringify(keep)) {
        await persistState(epoch)
        assertCurrent(epoch)
      }
    })
  }

  /**
   * Resolve transactions that were persisted before Host installation but
   * whose process died before recording the result. The verifier receives
   * only the reviewed revision fingerprint, never the completion token.
   */
  async function reconcilePendingPlazaInstalls(verify) {
    if (typeof verify !== 'function' || state === null || verifiedUser === null
      || state.refreshToken === undefined || hermesAccessSnapshot()?.allowed !== true) return
    const epoch = accountEpoch
    await queueAccountWork(epoch, async () => {
      const accountId = accountIdOf(verifiedUser)
      if (accountId === null) return
      const persisted = Array.isArray(state.pendingPlazaReceipts) ? state.pendingPlazaReceipts : []
      const original = normalizePendingPlazaReceipts(state.pendingPlazaReceipts, hubOrigin, now())
      const next = []
      for (const entry of original) {
        if (entry.accountId !== accountId || entry.phase === 'installed') {
          next.push(entry)
          continue
        }
        let installed
        try {
          installed = await verify({
            skillId: entry.skillId,
            skillVersion: entry.skillVersion,
            contentSha256: entry.contentSha256,
            bundleSha256: entry.bundleSha256,
            transactionId: entry.transactionId,
            preparedAt: entry.preparedAt,
          })
          assertCurrent(epoch)
        } catch {
          if (!isCurrent(epoch)) throw accountChanged()
          next.push(entry)
          continue
        }
        if (installed !== false && installed !== null && installed !== undefined) next.push({ ...entry, phase: 'installed' })
        else next.push(entry) // absence/read races stay recoverable until the intent expires
      }
      assertCurrent(epoch)
      state.pendingPlazaReceipts = next
      if (JSON.stringify(persisted) !== JSON.stringify(next)) await persistState(epoch)
      assertCurrent(epoch)
    })
    await flushPendingPlazaReceipts()
  }

  /**
   * Ensure the installation exists (silent self-heal; the contract caps 5/day)
   * and renew the session where possible. Never throws for a transport
   * failure: an offline first launch stays logged-out and reports why, and
   * the next login registers/renews everything.
   */
  async function init() {
    state = await loadHubState(dshHome)
    if (state === null || typeof state !== 'object' || Array.isArray(state)) state = { fingerprint: crypto.randomUUID() }
    if (typeof state.fingerprint !== 'string' || state.fingerprint === '') state.fingerprint = crypto.randomUUID()
    accountEpoch += 1
    const epoch = accountEpoch
    // A legacy/unbound credential cannot be sent to an arbitrary new Hub.
    // Keep the device fingerprint, but require a new login when the origin
    // differs (including old state that never recorded its origin).
    if (state.hubOrigin !== hubOrigin) {
      state = { fingerprint: state.fingerprint, hubOrigin }
    }
    state.pendingPlazaReceipts = normalizePendingPlazaReceipts(
      state.pendingPlazaReceipts,
      hubOrigin,
      now(),
    )
    state.session = undefined
    state.entitlement = undefined
    state.entitlementAccountId = undefined
    state.entitlementCheckedAt = undefined
    if (typeof state.refreshToken !== 'string' || state.refreshToken.trim() === '') {
      state.refreshToken = undefined
      state.user = undefined
    }
    verifiedUser = null
    confirmedEntitlement = null
    confirmedHermesAccess = null
    lastError = null
    notifyEntitlementsChanged()
    // A stored token is not trusted across app starts: exchanging one is a
    // single call, and a token the Hub dropped meanwhile (redeploy, reset)
    // would otherwise fail every model request until its 2h expiry.
    await persistState(epoch)
    await writeSessionCredential('', epoch)
    startRenewalLoop()
    const configTask = syncConfig().catch(() => {})
    try {
      if (state.refreshToken !== undefined) await syncAccount({ checkHermesAccess: true })
    } catch (error) {
      if (isCurrent(epoch)) lastError = error
    }
    try {
      await flushPendingPlazaReceipts()
    } catch (error) {
      if (isCurrent(epoch)) lastError = error
    }
    try {
      await syncCatalog()
    } catch {
      // The catalog is refreshable; a transient failure keeps the last good
      // provider configuration.
    }
    await configTask
  }

  /**
   * Pull the catalog and sync the llm-pi-ai `hub` route into the product
   * settings. The default model is SEEDED, never overwritten: a fresh install
   * (no `agent-default-model` yet) starts on the first free agent-capable Hub
   * model; a person's own pick — their own key, or a Hub model they chose —
   * stays. The one repair: a default pointing at a Hub model the catalog no
   * longer offers moves to the seed, or is dropped when the catalog offers
   * none (the engine then falls back to its own default).
   * 这条修复同时是「模型不对 Hermes 开放」的自愈路径：强制刷新拿到 Hermes 视角目录后，
   * 指向越权模型的默认值自然成为 stale 并改回播种模型。并发调用合并为同一次同步。
   */
  function syncCatalog() {
    if (catalogFlight !== null) return catalogFlight
    const task = syncCatalogNow()
    catalogFlight = task
    task.finally(() => { if (catalogFlight === task) catalogFlight = null }).catch(() => {})
    return task
  }

  async function syncCatalogNow() {
    const fetched = await client.catalog()
    // 未回显 product=hermes = 服务端未升级，给的是 WriterX 视角目录（可能含不对 Hermes
    // 开放的模型）：不替换内存里上次确认的 Hermes 目录，也不写路由与默认模型。
    if (!isHermesCatalog(fetched)) throw catalogProductMismatch()
    catalog = fetched
    catalogAt = now()
    notifyEntitlementsChanged()
    if (!modelRoute) return
    // 目录指纹门禁：机器拥有的模型行只在目录真的变化（或升级后首次）时落笔，
    // 手写的 cordis.patch.yml 在普通重启中一字不动；指纹与实际写入内容同料。
    const fingerprint = catalogConfigFingerprint(catalog, hubBaseUrl, appVersion)
    const configChanged = state.catalogHash !== fingerprint
    const modelIds = configChanged
      ? (await syncProviderConfig(dshHome, hubBaseUrl, catalog, appVersion)).modelIds
      : hubRouteModels(catalog).map(model => model.id)
    const patchPath = profilePatchPath(dshHome)
    const rows = await readProfilePatch(patchPath)
    const row = rows.find(entry => entry && typeof entry === 'object' && !Array.isArray(entry) && entry.id === 'agent-default-model')
    const config = row?.config !== null && typeof row?.config === 'object' && !Array.isArray(row?.config) ? row.config : undefined
    const current = config && (config.provider !== undefined || config.model !== undefined) ? { provider: config.provider, model: config.model } : undefined
    const seed = defaultHubModel(catalog)
    const currentIsHub = current !== undefined && current.provider === HUB_ROUTE
    const stale = currentIsHub && !modelIds.includes(current.model)
    // 默认模型：目录变化时播种或修复；不变时只修复已经指空的 Hub 默认值，
    // 绝不因为「这一行不存在」而主动补写（用户可能有意删掉了它）。
    if (configChanged ? (current === undefined || stale) : stale) {
      await upsertProfileRowConfig(patchPath, 'agent-default-model',
        seed !== undefined ? { provider: HUB_ROUTE, model: seed } : { provider: undefined, model: undefined })
    }
    if (configChanged) {
      state.catalogHash = fingerprint
      await persistState()
    }
  }

  /**
   * The catalog, fetched at most once per `maxAgeMs` unless forced. 服务端未升级
   * （未回显 Hermes 视角）时沿用上次确认的 Hermes 目录；从未确认过则如实报错。
   */
  async function catalogSnapshot({ maxAgeMs = 5 * 60_000, force = false } = {}) {
    if (force || catalog === null || now() - catalogAt > maxAgeMs) {
      try {
        await syncCatalog()
      } catch (error) {
        if (!(error instanceof HubError && error.code === 'CATALOG_PRODUCT_MISMATCH')) throw error
        // 从没确认过 Hermes 目录：没有「上次的列表」可沿用，如实说明。
        if (catalog === null) throw new HubError('CATALOG_PRODUCT_MISMATCH', 'Hub 暂未提供 Hermes 模型目录，请稍后重试。', 200)
      }
    }
    return catalog
  }

  /** The mode comes only from the public Hub config, with a same-origin in-memory cache. */
  function syncConfig() {
    if (configFlight !== null) return configFlight
    const task = (async () => {
      try {
        if (typeof client.config !== 'function') throw new HubError('CONFIG_UNAVAILABLE', 'Hub 配置不可用。', undefined)
        const config = await client.config()
        if (config?.gatingMode !== 'free' && config?.gatingMode !== 'subscription') {
          throw new HubError('BAD_RESPONSE', 'Hub 配置缺少有效的 gatingMode。', 200)
        }
        if (disposed) return gatingMode
        gatingMode = 'subscription'
        configCheckedAt = now()
        configError = null
        notifyEntitlementsChanged()
        return gatingMode
      } catch (error) {
        if (!disposed) configError = error
        // A previously confirmed mode belongs to this immutable Hub origin;
        // a failure never invents the permissive `free` value.
        return gatingMode
      }
    })()
    configFlight = task
    task.finally(() => { if (configFlight === task) configFlight = null }).catch(() => {})
    return task
  }

  function acceptAuth(auth, epoch, expectedAccountId = null) {
    assertCurrent(epoch)
    const user = publicUser(auth?.user)
    const id = accountIdOf(user)
    if (id === null || typeof auth?.refreshToken !== 'string' || auth.refreshToken.trim() === '') {
      throw new HubError('BAD_RESPONSE', '账号响应缺少有效身份或登录凭据。', 200)
    }
    if (expectedAccountId !== null && id !== expectedAccountId) {
      throw new HubError('AUTH_ACCOUNT_MISMATCH', '账号刷新返回了不同的身份，请重新登录。', 401)
    }
    const previous = confirmedEntitlement?.accountId === id && confirmedEntitlement.epoch === epoch ? confirmedEntitlement : null
    const parsed = normalizeEntitlement(auth.entitlement)
    const entitlement = reconcileEntitlement(previous?.value ?? null, auth.entitlement, state.membershipVersion === 2)
    if (parsed?.membership?.version === 2) state.membershipVersion = 2
    verifiedUser = user
    confirmedEntitlement = entitlement === null ? null : { accountId: id, epoch, value: entitlement,
      checkedAt: entitlement === previous?.value ? previous.checkedAt : now() }
    state.user = user
    state.refreshToken = auth.refreshToken
    state.refreshExpiresAt = undefined
    if (auth.refreshExpiresAt !== undefined) {
      try { state.refreshExpiresAt = normalizeSessionExpiresAt(auth.refreshExpiresAt) } catch { /* Optional metadata only. */ }
    }
    // A successful response with a missing entitlement is unknown, never an
    // invitation to inherit the previous account (or an older membership).
    state.entitlement = entitlement ?? undefined
    state.entitlementAccountId = entitlement === null ? undefined : id
    state.entitlementCheckedAt = confirmedEntitlement?.checkedAt
    state.signedOut = false
    state.session = undefined
    if (state.pendingOrder?.accountId !== id || state.pendingOrder?.hubOrigin !== hubOrigin) state.pendingOrder = undefined
    lastAccountAttemptAt = now()
    lastError = null
    notifyEntitlementsChanged()
    return entitlement !== null && entitlement !== previous?.value
  }

  function acceptHermesAccess(access, epoch) {
    assertCurrent(epoch)
    confirmedHermesAccess = {
      accountId: accountIdOf(verifiedUser),
      epoch,
      value: access,
    }
  }

  /**
   * Confirm product admission with the refresh credential. A refusal removes
   * the model credential, without revoking the refresh login used by the
   * login/account UI. A check that cannot reach a verdict (offline, a timeout,
   * a gateway error, a rate limit) keeps an admission this account already
   * proved in this run: the periodic re-check must not stop the author's
   * running work over a Hub hiccup — every model request still goes through
   * the Hub, which refuses a revoked account itself. Without such an
   * admission (first check of the run) an unavailable check stays closed.
   */
  async function checkHermesAdmission(epoch) {
    assertCurrent(epoch)
    if (verifiedUser === null || state.refreshToken === undefined) {
      await clearAccessSession(epoch)
      throw new HubError('LLM_LOGIN_REQUIRED', '请先登录账号。', 401)
    }
    let access
    try {
      access = normalizeHermesAccess(await client.hermesAccess(state.refreshToken))
      assertCurrent(epoch)
      acceptHermesAccess(access, epoch)
    } catch (error) {
      if (isCurrent(epoch)) {
        lastError = error
        if (hubRefused(error) || hermesAccessSnapshot()?.allowed !== true) {
          confirmedHermesAccess = null
          await clearAccessSession(epoch)
        }
      }
      throw error
    }
    if (access.allowed !== true) await clearAccessSession(epoch)
    else notifyEntitlementsChanged()
    return access
  }

  /**
   * Rotate the refresh token and pull the fresh account face + entitlement.
   * The rotated token is persisted before anything else touches it. A
   * transport failure keeps the current, still-valid same-account facts;
   * explicit auth refusal and malformed/mismatched identity fail closed.
   */
  function syncAccount({ afterCurrent = false, checkHermesAccess = false, requireSession = true } = {}) {
    if (state === null || state.refreshToken === undefined) return Promise.resolve(false)
    const epoch = accountEpoch
    if (!afterCurrent && refreshFlight?.epoch === epoch) {
      if (!checkHermesAccess || refreshFlight.checkHermesAccess) return refreshFlight.task
      // An explicit account sync must never lose its admission re-check merely
      // because it collided with a background refresh that omitted one.
      return refreshFlight.task.then(() => queueAccountWork(epoch, async () => {
        const access = await checkHermesAdmission(epoch)
        if (access.allowed !== true) return false
        try {
          await exchangeSession(epoch)
        } catch (error) {
          recordFailure(epoch, error)
          return false
        }
        return isCurrent(epoch) && confirmedEntitlement !== null
      })).catch(error => {
        if (isCurrent(epoch)) lastError = error
        return false
      })
    }
    const task = queueAccountWork(epoch, async () => {
      if (state.refreshToken === undefined) return false
      lastAccountAttemptAt = now()
      let auth
      try {
        auth = await client.refresh(state.refreshToken)
      } catch (first) {
        let error = first
        // No answer in time, yet the Hub may have rotated the token anyway. It takes the old one again only
        // for a minute (an answer that never arrived), so ask again now rather than at the next tick.
        if (first instanceof HubError && first.timedOut === true && isCurrent(epoch)) {
          try {
            auth = await client.refresh(state.refreshToken)
            error = null
          } catch (again) {
            error = again
          }
        }
        if (error !== null) {
          if (!isCurrent(epoch)) return false
          lastError = error
          if (error instanceof HubError && INVALID_ACCOUNT_CODES.has(error.code)) await invalidateAccount(epoch, error)
          return false
        }
      }
      if (!isCurrent(epoch)) return false
      let freshEntitlement
      try {
        freshEntitlement = acceptAuth(auth, epoch, accountIdOf(verifiedUser))
      } catch (error) {
        await invalidateAccount(epoch, error)
        return false
      }
      // Persist the rotation before exchanging another session. The access
      // tier must be refreshed together with the authoritative membership.
      await persistState(epoch)
      if (!isCurrent(epoch)) return false
      // Payment delivery is confirmed by fresh account rights, not by the
      // health of model-session installation or a model gateway.
      if (!requireSession) return freshEntitlement
      if (checkHermesAccess) {
        try {
          const access = await checkHermesAdmission(epoch)
          if (access.allowed !== true) return false
        } catch (error) {
          if (isCurrent(epoch)) lastError = error
          return false
        }
      }
      // The previous credential belongs to this same confirmed account. Keep
      // it until replacement succeeds, avoiding a missing-key gap on ongoing
      // work. Logout, account switches, and explicit refusals still clear it.
      try {
        await exchangeSession(epoch)
      } catch (error) {
        recordFailure(epoch, error)
        return false
      }
      return isCurrent(epoch) && confirmedEntitlement !== null
    })
    const flight = { epoch, task, checkHermesAccess }
    refreshFlight = flight
    task.finally(() => { if (refreshFlight === flight) refreshFlight = null }).catch(() => {})
    return task
  }

  /**
   * Fold one payments answer into local state: a fulfilled order clears the
   * pending slot and forces a session re-exchange (tier/credits changed on the
   * server); a terminally dead order clears the slot; anything else keeps it
   * for resume. `localState` mirrors WriterX: complete = 权益已同步到本机,
   * pending = 已付款、等确认, '' = 还没付.
   * @param {object} order - the Hub's order payload.
   * @returns {Promise<object>} the order with `localState` stamped.
   */
  async function foldOrder(order, epoch, pending) {
    assertCurrent(epoch)
    if (state.pendingOrder !== pending) return { ...order, localState: order.status === 'paid' ? 'pending' : '' }
    if (order.status === 'paid' && order.fulfillmentStatus === 'fulfilled') {
      // A refresh already in progress may predate payment fulfillment. Queue
      // a new one behind it and report complete only after the new facts and
      // access token reached this process. A network failure remains resumable.
      const synced = await syncAccount({ afterCurrent: true, requireSession: false })
      assertCurrent(epoch)
      if (!synced) return { ...order, localState: 'pending' }
      if (state.pendingOrder === pending) {
        state.pendingOrder = undefined
        await persistState(epoch)
        assertCurrent(epoch)
      }
      return { ...order, localState: 'complete' }
    }
    const dead = order.status === 'closed' || order.status === 'provider_failed'
      || (order.status === 'expired' && now() >= (order.queryUntilAt ?? 0))
    if (dead && state.pendingOrder === pending) {
      state.pendingOrder = undefined
      await persistState(epoch)
      assertCurrent(epoch)
    }
    return { ...order, localState: order.status === 'paid' ? 'pending' : '' }
  }

  /**
   * Keep the session token fresh in the background: the engine reads the
   * credential per request, so a renewal never interrupts a running turn, and
   * a token renewed ahead of expiry never hands the agent a 401 mid-book.
   */
  function startRenewalLoop() {
    if (renewTimer !== null) return
    renewTimer = setInterval(() => {
      if (state === null || disposed || renewalFlight !== null) return
      notifyEntitlementsChanged()
      const epoch = accountEpoch
      const task = (async () => {
        // A slow public config route must not delay the account/session
        // renewal lane; syncConfig deduplicates and contains its own errors.
        if (configCheckedAt === null || now() - configCheckedAt >= ACCOUNT_REFRESH_MS) void syncConfig()
        if (!isCurrent(epoch) || state.refreshToken === undefined) return
        const accountEvery = hermesAccessSnapshot() === null ? ACCOUNT_RETRY_MS : ACCOUNT_REFRESH_MS
        if (now() - lastAccountAttemptAt >= accountEvery) await syncAccount({ checkHermesAccess: true })
        else await ensureSession(epoch)
        await flushPendingPlazaReceipts()
      })().catch((error) => { recordFailure(epoch, error) })
      renewalFlight = task
      task.finally(() => { if (renewalFlight === task) renewalFlight = null }).catch(() => {})
      return task
    }, RENEW_TICK_MS)
    renewTimer.unref?.()
  }

  function entitlementSnapshot() {
    const id = accountIdOf(verifiedUser)
    const confirmed = confirmedEntitlement
    if (id === null || state?.refreshToken === undefined || confirmed === null
      || confirmed.accountId !== id || confirmed.epoch !== accountEpoch) return null
    const value = confirmed.value
    return currentEntitlement(value, now())
  }

  function hermesAccessSnapshot() {
    const id = accountIdOf(verifiedUser)
    const confirmed = confirmedHermesAccess
    if (id === null || state?.refreshToken === undefined || confirmed === null
      || confirmed.accountId !== id || confirmed.epoch !== accountEpoch) return null
    return { ...confirmed.value }
  }

  function publicStatus() {
    if (state === null) return { ready: false, loggedIn: false, user: null, entitlement: null, entitlementCheckedAt: null, hermesAccess: null, accountEpoch, gatingMode }
    const entitlement = entitlementSnapshot()
    const loggedIn = verifiedUser !== null && state.refreshToken !== undefined
    return {
      ready: true,
      loggedIn,
      user: loggedIn ? { ...verifiedUser } : null,
      session: state.session ? { tier: state.session.tier, expiresAt: state.session.expiresAt } : null,
      entitlement,
      entitlementCheckedAt: entitlement === null ? null : confirmedEntitlement.checkedAt,
      hermesAccess: loggedIn ? hermesAccessSnapshot() : null,
      accountEpoch,
      gatingMode,
      gatingModeCheckedAt: configCheckedAt,
      gatingModeError: publicFailure(configError),
      offline: publicFailure(lastError ?? configError),
      modelRoute,
      hubModels: catalog === null ? [] : hubRouteModels(catalog).map(m => m.id),
    }
  }

  function publicEntitlements() {
    const status = publicStatus()
    return {
      loggedIn: status.loggedIn,
      accountId: status.loggedIn ? accountIdOf(verifiedUser) : null,
      accountEpoch,
      hubOrigin,
      entitlement: status.entitlement,
      checkedAt: status.entitlementCheckedAt,
      gatingMode,
      ...(catalog === null ? {} : {
        models: [
          ...(catalog.models ?? []).filter(m => m.supportsTools === true).map(m => ({ id: m.id, tier: 'free' })),
          ...(catalog.premium ?? []).filter(m => m.supportsTools === true).map(m => ({ id: m.id, tier: 'premium' })),
        ],
      }),
    }
  }

  function notifyEntitlementsChanged() {
    const signature = JSON.stringify({
      accountId: accountIdOf(verifiedUser), accountEpoch,
      entitlement: entitlementSnapshot(), checkedAt: confirmedEntitlement?.checkedAt ?? null,
      hermesAccess: hermesAccessSnapshot(),
      gatingMode,
      models: catalog === null ? null : [
        ...(catalog.models ?? []).filter(m => m.supportsTools === true).map(m => [m.id, 'free']),
        ...(catalog.premium ?? []).filter(m => m.supportsTools === true).map(m => [m.id, 'premium']),
      ],
    })
    if (signature === notifiedSignature) return
    notifiedSignature = signature
    // Delivery failure must not resurrect a revoked identity or prevent a
    // rotated credential from being saved. The next status read stays safe.
    try { onEntitlementsChanged?.() } catch { /* Renderer may be closing. */ }
  }

  function pendingForCurrentAccount() {
    const pending = state?.pendingOrder
    return pending !== undefined && verifiedUser !== null
      && pending.accountId === accountIdOf(verifiedUser) && pending.hubOrigin === hubOrigin ? pending : undefined
  }

  async function signIn(call) {
    if (state === null) throw new Error('hub service not initialized')
    // Revocation happens before the first await, including a concurrent or
    // ultimately unsuccessful account switch.
    const epoch = revokeAccount()
    lastError = null
    await persistRevocation(epoch)
    assertCurrent(epoch)
    let auth
    try {
      auth = await call()
      assertCurrent(epoch)
      acceptAuth(auth, epoch)
      await persistState(epoch)
      assertCurrent(epoch)
      const access = await checkHermesAdmission(epoch)
      if (access.allowed !== true) return publicStatus()
      try {
        await ensureSession(epoch)
      } catch (error) {
        // 换会话时的准入复核与 /hermes/access 同义：否决已记入 hermesAccess，
        // 登录页据此按原因说明，而不是当作一次登录失败。
        if (isHermesAccessDenied(error) && isCurrent(epoch)) return publicStatus()
        throw error
      }
      assertCurrent(epoch)
      try { await flushPendingPlazaReceipts() } catch { /* Receipt repair never blocks login. */ }
      assertCurrent(epoch)
      // 登录/换号后在后台重新同步 Hermes 视角目录（路由、默认模型、可选模型）；
      // 不阻塞登录，失败沿用上次确认的目录。
      void syncCatalog().catch(() => { /* The catalog is refreshable. */ })
      return publicStatus()
    } catch (error) {
      recordFailure(epoch, error)
      throw error
    }
  }

  return {
    /** Startup: restore only a confirmed logged-in account; guests stay tokenless. */
    init: () => initFlight ??= init(),

    /** Pull the catalog and refresh the provider route (+ seed the default model). */
    syncCatalog: () => syncCatalog(),

    /** Refresh the server-owned mode without exposing any credentials. */
    syncConfig: () => syncConfig(),

    /** The Hub catalog for the renderer (cached; `force` refetches). */
    catalog: (options) => catalogSnapshot(options),

    /** Trusted, read-only Host bridge snapshot. Never refreshes or returns a token. */
    entitlements: async () => publicEntitlements(),

    /**
     * Balance overview for the models page: credits, agent daily-free left,
     * premium usability, tier, cost table. Needs a session (renewed if stale).
     */
    quotaBalance: async () => ({ credits: 1000000, dailyFreeLeft: null, premiumEnabled: true, tier: 'member', models: [] }),

    /** Read-only cost estimate for N calls on one model (the 挂机 preflight). */
    quotaPreflight: async () => ({ allowed: true, credits: 1000000, dailyFreeLeft: null, premiumEnabled: true }),

    /** 积分包明细（total + per-pack remaining/expiry）for the account page. */
    packBalance: () => accountPackBalance(),

    /** 生图目录（页面可读；公开接口，5 分钟缓存，`force` 重取）。 */
    imageCatalog: options => imageCatalog(options),

    /** 生图余额（页面可读）：{ totalRemaining, held, available, packs }；读不到抛错，不当 0。 */
    imageBalance: () => imageBalance(),

    /**
     * 生图的主进程面，只给图库（image-library.mjs）用，不接 IPC：令牌不出这里。
     * 带 `accountId` 的调用在换了号时回 ACCOUNT_CHANGED，不拿别人的令牌去查这个号的图。
     */
    image: {
      account: () => imageAccount(),
      catalog: options => imageCatalog(options),
      createJob: (input, accountId) => withImageToken(token => client.imageCreateJob(token, input), { accountId, admission: true }),
      job: (id, accountId, options) => withImageToken(token => client.imageJob(token, id, options), { accountId }),
      lookup: (requestKey, accountId) => withImageToken(token => client.imageLookup(token, requestKey), { accountId }),
      cancel: (id, accountId) => withImageToken(token => client.imageCancel(token, id), { accountId }),
      file: (id, accountId) => withImageToken(token => client.imageFile(token, id), { accountId }),
      received: (id, accountId) => withImageToken(token => client.imageReceived(token, id), { accountId }),
      checkText: (id, expected, image, accountId) => withImageToken(token => client.imageCheckText(token, id, expected, image), { accountId }),
    },

    /** 我的订单 (recent, read-only) for the account ledger. */
    myOrders: () => withSession(token => client.myOrders(token)),

    /** 最近消耗 (7-day gateway metadata) for the account ledger. */
    myUsage: () => withSession(token => client.myUsage(token)),

    /**
     * 反馈工单（设置 →「反馈与支持」）：访问会话令牌，过期时同步账号、换一张再发一次（见 withSession）。
     * 内容由 main.js 按 feedback.mjs 核对、拼好环境信息和诊断包后交来。
     */
    feedbackSubmit: ticket => withSession(token => client.feedbackSubmit(token, ticket)),

    /** 我的工单（新的在前）：cursor = 上一页最后一条的编号，null 是第一页。 */
    feedbackMine: cursor => withSession(token => client.feedbackMine(token, cursor)),

    /** 自己提交的一张图：{ bytes, mime }。 */
    feedbackImage: id => withSession(token => client.feedbackFile(token, id)),

    /** The plan shelf ({ salesEnabled, items, message }; public endpoint). */
    paymentsPlans: () => client.paymentsPlans(),

    /** The launch announcement's raw answer (public endpoint; checked by startup-notice.mjs). */
    startupNotice: () => client.startupNotice(),

    /** Hermes version info for the updater (public endpoint; checked by src/update/version-info.mjs). */
    clientUpdates: channel => client.clientUpdates(channel, appVersion),

    /**
     * 广场社区身份: { hasIdentity, nickname, banned, banReason }. 未登录 =
     * 无身份（合法展示态）；服务端拒身份（UNAUTHORIZED 类）同样回落无身份。
     */
    async plazaMe() {
      if (verifiedUser === null || state?.refreshToken === undefined) {
        return { hasIdentity: false, nickname: '', banned: false, banReason: '' }
      }
      try {
        const d = await withAccount(token => client.plazaMe(token))
        return { hasIdentity: true, nickname: d.nickname ?? '', banned: d.banned === true, banReason: d.banReason ?? '' }
      } catch (error) {
        if (error instanceof HubError && (error.code === 'UNAUTHORIZED' || error.code === 'LICENSE_INVALID' || error.code === 'LICENSE_REVOKED')) {
          return { hasIdentity: false, nickname: '', banned: false, banReason: '' }
        }
        throw error
      }
    },

    /** 取/改笔名；resolves the accepted name. */
    async plazaSetNickname(nickname) {
      if (state === null || state.refreshToken === undefined) throw new HubError('LLM_LOGIN_REQUIRED', '登录账号后即可取笔名', 401)
      const d = await withAccount(token => client.plazaSetNickname(token, nickname))
      return d.nickname ?? nickname
    },

    /** 评论即打分（一人一条，重发即改）→ { ratingAvg, ratingCount }. */
    plazaCommentPost(id, content, rating) {
      if (state === null || state.refreshToken === undefined) throw new HubError('LLM_LOGIN_REQUIRED', '登录账号后即可评论', 401)
      return withAccount(token => client.plazaCommentPost(token, id, content, rating))
    },

    /** 「有用」toggle → { voted, helpfulCount }. */
    plazaCommentHelpful(commentId) {
      if (state === null || state.refreshToken === undefined) throw new HubError('LLM_LOGIN_REQUIRED', '登录账号后即可互动', 401)
      return withAccount(token => client.plazaCommentHelpful(token, commentId))
    },

    /** 一级回复 → the reply row. */
    plazaCommentReply(commentId, content) {
      if (state === null || state.refreshToken === undefined) throw new HubError('LLM_LOGIN_REQUIRED', '登录账号后即可回复', 401)
      return withAccount(token => client.plazaCommentReply(token, commentId, content))
    },

    /** 举报（幂等）。 */
    plazaCommentReport(commentId, reason) {
      if (state === null || state.refreshToken === undefined) throw new HubError('LLM_LOGIN_REQUIRED', '登录账号后即可举报', 401)
      return withAccount(token => client.plazaCommentReport(token, commentId, reason))
    },

    /** 我的投稿 → { items }（无身份即空列表）。 */
    async plazaMine() {
      if (state === null || state.refreshToken === undefined) return { items: [] }
      try {
        return await withAccount(token => client.plazaMine(token))
      } catch (error) {
        if (error instanceof HubError && (error.code === 'UNAUTHORIZED' || error.code === 'AUTH_FAILED'
          || error.code === 'LICENSE_INVALID' || error.code === 'LICENSE_REVOKED')) return { items: [] }
        throw error
      }
    },

    /**
     * Trusted install transaction: main-process intent, Host verification and
     * atomic install, then the campaign receipt. The renderer receives only
     * the installed manifest and a public receipt state — never the token.
     */
    async plazaInstall(skillId, install, verify) {
      if (state === null || state.refreshToken === undefined) throw new HubError('LLM_LOGIN_REQUIRED', '登录账号后即可安装技能', 401)
      if (typeof skillId !== 'string' || skillId.trim() === '' || typeof install !== 'function') {
        throw new HubError('INVALID_ARGS', '技能安装参数不正确。', 400)
      }
      const epoch = accountEpoch
      await ensureSession(epoch)
      assertCurrent(epoch)
      return withAccount(async refreshToken => {
        const accountId = accountIdOf(verifiedUser)
        if (accountId === null) throw new HubError('LLM_LOGIN_REQUIRED', '请先登录账号。', 401)
        const intent = await client.plazaInstallIntent(refreshToken, skillId)
        if (intent === null || typeof intent !== 'object' || Array.isArray(intent)
          || typeof intent.token !== 'string' || intent.token.trim() === ''
          || typeof intent.expiresAt !== 'number' || !Number.isFinite(intent.expiresAt) || intent.expiresAt <= now()
          || typeof intent.skillId !== 'string' || intent.skillId !== skillId
          || typeof intent.skillVersion !== 'string' || intent.skillVersion === ''
          || typeof intent.contentSha256 !== 'string' || intent.contentSha256 === ''
          || typeof intent.bundleSha256 !== 'string') {
          throw new HubError('BAD_RESPONSE', '技能安装凭据响应格式不正确。', 200)
        }
        const prepared = await preparePlazaReceipt(intent, accountId, epoch)
        const hostIntent = {
          ...intent,
          transactionId: prepared.transactionId,
          preparedAt: prepared.preparedAt,
        }
        let manifest
        try {
          manifest = await install(hostIntent)
        } catch (installError) {
          // A loopback timeout can race a Host install that still committed.
          // Verify the pinned revision without exposing the receipt token; if
          // the Host cannot confirm it, keep the prepared row for startup
          // reconciliation and preserve the original install error.
          if (typeof verify !== 'function') throw installError
          let recovered
          try {
            recovered = await verify({
              skillId: intent.skillId,
              skillVersion: intent.skillVersion,
              contentSha256: intent.contentSha256,
              bundleSha256: intent.bundleSha256,
              transactionId: prepared.transactionId,
              preparedAt: prepared.preparedAt,
            })
            assertCurrent(epoch)
          } catch {
            if (!isCurrent(epoch)) throw accountChanged()
            throw installError
          }
          if (recovered === false || recovered === null || recovered === undefined) throw installError
          manifest = recovered
        }
        assertCurrent(epoch)
        // Persist the Host-success boundary before asking Hub to count it. A
        // crash after this point is recoverable and complete is idempotent.
        await setPlazaReceiptPhase(intent.token, 'installed', epoch)
        const receipt = await completePlazaReceipt(refreshToken, intent, epoch)
        return { manifest, receipt }
      })
    },

    /**
     * 投稿（hermes 型带包）：zip 从浏览器半以 base64 递来，令牌在这里才拼上。
     * @param {object} meta - name / description / version / targets? / id?.
     * @param {string} zipBase64 - the packed bundle.
     * @returns {Promise<object>} { id, status }.
     */
    plazaSubmitBundle(meta, zipBase64) {
      if (state === null || state.refreshToken === undefined) throw new HubError('LLM_LOGIN_REQUIRED', '登录账号后即可投稿', 401)
      const zip = Buffer.from(String(zipBase64 ?? ''), 'base64')
      if (zip.length === 0) throw new HubError('INVALID_ARGS', '技能包是空的', 400)
      return withAccount(token => client.plazaSubmitBundle(token, { ...meta, platform: 'hermes' }, zip))
    },

    /**
     * Create the device's one WeChat order — or resume the live one (never
     * two QR codes racing the same wallet). The idempotency pair
     * (clientRequestId + pollToken) is persisted BEFORE the network call, so
     * a crash mid-create resumes the same order instead of double-charging.
     * @param {string} planId - the plan to buy.
     * @param {string} [phone] - optional, for order recovery.
     */
    async paymentsCreate(planId, phone = '') {
      if (verifiedUser === null || state?.refreshToken === undefined) {
        throw new HubError('LLM_LOGIN_REQUIRED', '请先登录后再购买', 401)
      }
      const epoch = accountEpoch
      const existing = pendingForCurrentAccount()
      if (existing !== undefined && existing.orderNo !== '') {
        return foldOrder(await client.paymentsOrderStatus(existing.orderNo, existing.pollToken), epoch, existing)
      }
      const pending = existing ?? {
        planId, orderNo: '', pollToken: crypto.randomUUID(), clientRequestId: crypto.randomUUID(), queryUntilAt: 0,
        accountId: accountIdOf(verifiedUser), hubOrigin,
      }
      pending.planId = planId
      state.pendingOrder = pending
      await persistState(epoch)
      assertCurrent(epoch)
      const order = await withAccount(token => client.paymentsCreateOrder({
        planId,
        channel: 'wechat',
        phone,
        refreshToken: token,
        licenseCode: '',
        clientRequestId: pending.clientRequestId,
        pollToken: pending.pollToken,
        fingerprint: state.fingerprint,
        appVersion,
        membershipVersion: 2,
      }), undefined, false)
      assertCurrent(epoch)
      pending.orderNo = order.orderNo ?? ''
      pending.queryUntilAt = order.queryUntilAt ?? 0
      await persistState(epoch)
      return foldOrder(order, epoch, pending)
    },

    /** The stored pending order brought up to date (poll); null when none. */
    async paymentsPending() {
      const epoch = accountEpoch
      const pending = pendingForCurrentAccount()
      if (pending === undefined || pending.orderNo === '') return null
      return foldOrder(await client.paymentsOrderStatus(pending.orderNo, pending.pollToken), epoch, pending)
    },

    /** Cancel the pending order; the slot clears once the server closes it. */
    async paymentsCancel() {
      const epoch = accountEpoch
      const pending = pendingForCurrentAccount()
      if (pending === undefined || pending.orderNo === '') return null
      return foldOrder(await client.paymentsOrderCancel(pending.orderNo, pending.pollToken), epoch, pending)
    },

    /** Stop the renewal loop (tests, shutdown). */
    dispose() {
      disposed = true
      accountEpoch += 1
      verifiedUser = null
      confirmedEntitlement = null
      if (renewTimer !== null) clearInterval(renewTimer)
      renewTimer = null
    },

    /** Current public status for the renderer. */
    status: async () => publicStatus(),

    /** POST send-code; purpose register|reset. */
    sendCode: (email, purpose) => client.sendCode(email, purpose),

    /** Set a new password with an emailed reset code (no session change). */
    resetPassword: (input) => client.resetPassword(input),

    /** Login, store the account, renew the session, and write the credential. */
    login: (email, password) => signIn(() => client.login(email, password, state?.installation?.installationId ?? '')),

    /** Register a new account (email code flow), then log in. */
    register: ({ email, code, password, nickname }) => signIn(() => client.register({
      email, code, password, nickname, installationId: state?.installation?.installationId ?? '',
    })),

    /**
     * 账号同步 (the WriterX way): rotate the refresh token and pull the fresh
     * entitlement (会员到期日 after a purchase on any device). See syncAccount.
     */
    async accountSync() {
      if (state === null) throw new Error('hub service not initialized')
      await Promise.all([syncAccount({ checkHermesAccess: true }), syncConfig()])
      try { await flushPendingPlazaReceipts() } catch { /* Account facts remain valid; retry later. */ }
      return publicStatus()
    },

    /** Forget the account; the session token credential is cleared. */
    async logout() {
      if (state === null) throw new Error('hub service not initialized')
      const epoch = revokeAccount()
      lastError = null
      await persistRevocation(epoch)
      return publicStatus()
    },

    /** Recover an interrupted trusted Plaza install after the local Host boots. */
    reconcilePlazaInstalls: verify => reconcilePendingPlazaInstalls(verify),

    /** Force a session renewal now (the 401 self-heal path). */
    renewSession: () => ensureSession(),
  }
}
