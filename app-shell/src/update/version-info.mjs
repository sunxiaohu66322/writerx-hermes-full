// 版本信息与选路（实施规格 §7）：读 Hub `GET /api/v1/client/updates` 的回执，决定这次怎么更新。
// 纯函数，不碰网络和磁盘；下载、组装在别的模块。Hub 不解析也不校验它转存的那条信息
// （服务端需求 §5.2），所以服务端保存时的规则这里再做一遍：后台填错、外链被改成怪地址，
// 都在下载之前拦下。包本身的真假靠清单验签，不靠这里。
import { createHash } from 'node:crypto'

/** 与服务端保存时的上限一致（服务端需求 §5.1、§5.4）。 */
export const UPDATE_INFO_LIMITS = Object.freeze({ url: 2048, notes: 4000, minimumMessage: 500 })

// 只认这两种写法：正式版 x.y.z，测试版 x.y.z-beta.N。按 SemVer，数字不带前导零。
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/u
const SHA256_RE = /^[0-9a-f]{64}$/u
// Ed25519 签名 64 字节，标准 base64 恰好 86 个字符加 `==`，共 88 个字符。
const SIG_RE = /^[A-Za-z0-9+/]{86}==$/u
// new URL 会悄悄去掉首尾空白、制表和换行，还把 `\` 当成 `/`：按原文先拦，免得校验的和真正请求的不是同一个地址。
// `?` 和 `#` 也拦：COS 的临时签名链接会过期，带查询串的外链不收（服务端需求 §5.4）。
const URL_FORBIDDEN_RE = /[\u0000- \u007f\\?#]/u
const URL_HEAD_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)/u
const LOOPBACK_AUTHORITY_RE = /^127\.0\.0\.1(?::\d{1,5})?$/u

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isPositiveInt = value => Number.isSafeInteger(value) && value > 0
const codePoints = text => [...text].length
const count = value => (Number.isFinite(value) ? value : 0)

function bad(field) {
  const error = new Error('更新信息格式不对')
  error.code = 'BAD_UPDATE_INFO'
  // 哪一项不对，只给诊断和日志看；界面只显示上面那句。
  error.field = field
  return error
}

function parseVersion(text) {
  const match = typeof text === 'string' ? VERSION_RE.exec(text) : null
  if (match === null) return null
  return { core: [match[1], match[2], match[3]], beta: match[4] ?? null }
}

// 数字段按字符串比：正则已排除前导零，先比长度再逐位比，不怕超出安全整数。
function compareDigits(a, b) {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1
  return a === b ? 0 : (a < b ? -1 : 1)
}

function compareParsed(a, b) {
  for (let i = 0; i < 3; i += 1) {
    const order = compareDigits(a.core[i], b.core[i])
    if (order !== 0) return order
  }
  if (a.beta === b.beta) return 0
  // 同一个 x.y.z：测试版排在正式版前面。
  if (a.beta === null) return 1
  if (b.beta === null) return -1
  return compareDigits(a.beta, b.beta)
}

/**
 * Order two product versions written as `x.y.z` or `x.y.z-beta.N` (a pre-release sorts before its
 * release). Only these two shapes exist in Hermes; anything else is a caller bug.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 * @throws {Error} code `BAD_VERSION` when either side is not one of the two shapes.
 */
export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (left === null || right === null) {
    const error = new Error(`not a Hermes version: ${left === null ? a : b}`)
    error.code = 'BAD_VERSION'
    throw error
  }
  return compareParsed(left, right)
}

/**
 * Whether a package link may be downloaded: https only, at most 2048 characters, no userinfo,
 * query string, fragment, whitespace or backslash. `allowLoopbackHttp` (tests set it from
 * `WRITERX_UPDATE_ALLOW_LOOPBACK_HTTP=1`) additionally lets through plain `http://127.0.0.1[:port]`
 * written exactly that way — not `localhost`, not `127.1`.
 * @param {unknown} url
 * @param {{ allowLoopbackHttp?: boolean }} [options]
 * @returns {boolean}
 */
export function isSafeDownloadUrl(url, { allowLoopbackHttp = false } = {}) {
  if (typeof url !== 'string' || url === '' || url.length > UPDATE_INFO_LIMITS.url) return false
  if (URL_FORBIDDEN_RE.test(url)) return false
  const head = URL_HEAD_RE.exec(url)
  // 主机段不能空（`https:///x` 会被 URL 解析成 https://x/），也不能带 `@`（哪怕是空账号）。
  if (head === null || head[2] === '' || head[2].includes('@')) return false
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hostname === '') return false
  const scheme = head[1].toLowerCase()
  if (scheme === 'https') return parsed.protocol === 'https:'
  return allowLoopbackHttp === true && scheme === 'http' && parsed.protocol === 'http:'
    && LOOPBACK_AUTHORITY_RE.test(head[2]) && parsed.hostname === '127.0.0.1'
}

function parsePackage(value, field, options) {
  if (!isObject(value)) throw bad(field)
  if (!isSafeDownloadUrl(value.url, options)) throw bad(`${field}.url`)
  if (!isPositiveInt(value.size)) throw bad(`${field}.size`)
  if (typeof value.sha256 !== 'string' || !SHA256_RE.test(value.sha256)) throw bad(`${field}.sha256`)
  return { url: value.url, size: value.size, sha256: value.sha256 }
}

function parseRelease(value, slot, options) {
  // 不带 channel=beta 时服务端只回正式栏，测试栏可能是 null，也可能干脆不给。
  if (value === null || value === undefined) return null
  if (!isObject(value)) throw bad(slot)
  const version = parseVersion(value.version)
  // 正式栏只收 x.y.z；测试栏两种都收（服务端需求 §5.4）。
  if (version === null || (slot === 'stable' && version.beta !== null)) throw bad(`${slot}.version`)
  const build = value.build
  if (!isPositiveInt(build)) throw bad(`${slot}.build`)
  if (typeof value.runtime !== 'string' || value.runtime === '') throw bad(`${slot}.runtime`)
  const notes = value.notes ?? ''
  if (typeof notes !== 'string' || codePoints(notes) > UPDATE_INFO_LIMITS.notes) throw bad(`${slot}.notes`)
  const rolloutPercent = value.rolloutPercent
  // 放量是暂停推送的唯一开关：缺了不按 100 算，整条不收。
  if (typeof rolloutPercent !== 'number' || !Number.isFinite(rolloutPercent) || rolloutPercent < 0 || rolloutPercent > 100) {
    throw bad(`${slot}.rolloutPercent`)
  }
  const publishedAt = Number.isFinite(value.publishedAt) ? value.publishedAt : null

  let delta = null
  if (value.delta !== null && value.delta !== undefined) {
    delta = parsePackage(value.delta, `${slot}.delta`, options)
    const baseBuild = value.delta.baseBuild
    if (!isPositiveInt(baseBuild) || baseBuild >= build) throw bad(`${slot}.delta.baseBuild`)
    delta.baseBuild = baseBuild
  }

  let bridge = null
  if (value.bridge !== null && value.bridge !== undefined) {
    // 过桥包只把旧基线上的人送到新基线，后半程还得靠增量包，所以没有增量包的过桥包没有意义。
    if (delta === null) throw bad(`${slot}.bridge`)
    bridge = parsePackage(value.bridge, `${slot}.bridge`, options)
    const { fromBuild, toBuild } = value.bridge
    if (!isPositiveInt(fromBuild) || !isPositiveInt(toBuild) || fromBuild >= toBuild) throw bad(`${slot}.bridge.fromBuild`)
    if (toBuild !== delta.baseBuild) throw bad(`${slot}.bridge.toBuild`)
    bridge.fromBuild = fromBuild
    bridge.toBuild = toBuild
  }

  const full = parsePackage(value.full, `${slot}.full`, options)
  const installer = parsePackage(value.installer, `${slot}.installer`, options)
  // 安装器运行前看不到里面的清单，只能靠这份签名把关（设计稿 §5.4）；Hub 不验，这里至少要求形状对。
  if (typeof value.installer.sig !== 'string' || !SIG_RE.test(value.installer.sig)) throw bad(`${slot}.installer.sig`)
  installer.sig = value.installer.sig

  return { version: value.version, build, runtime: value.runtime, notes, publishedAt, rolloutPercent, delta, bridge, full, installer }
}

/**
 * @typedef {{ url: string, size: number, sha256: string }} UpdatePackage
 * @typedef {{
 *   version: string, build: number, runtime: string, notes: string, publishedAt: number | null,
 *   rolloutPercent: number,
 *   delta: (UpdatePackage & { baseBuild: number }) | null,
 *   bridge: (UpdatePackage & { fromBuild: number, toBuild: number }) | null,
 *   full: UpdatePackage,
 *   installer: UpdatePackage & { sig: string },
 * }} UpdateRelease
 * @typedef {{ configured: boolean, minimumVersion: string, minimumMessage: string, stable: UpdateRelease | null, beta: UpdateRelease | null }} UpdatesReply
 */

/**
 * Re-validate the `data` of a Hub `/api/v1/client/updates` answer with the same rules the Hub
 * applies when the release is saved, and return a copy that holds only the known fields (unknown
 * fields are dropped). Absent `beta`/`stable` read as null, absent minimum fields as ''.
 * @param {unknown} data - the answer's `data` (not the `{ ok, data }` envelope).
 * @param {{ allowLoopbackHttp?: boolean }} [options] - see {@link isSafeDownloadUrl}.
 * @returns {UpdatesReply}
 * @throws {Error} code `BAD_UPDATE_INFO` (with `field` naming the first offending item) when malformed.
 */
export function parseUpdatesReply(data, { allowLoopbackHttp = false } = {}) {
  if (!isObject(data) || typeof data.configured !== 'boolean') throw bad('configured')
  const minimumVersion = data.minimumVersion ?? ''
  // 最低版本只收 x.y.z 或空。
  if (typeof minimumVersion !== 'string' || (minimumVersion !== '' && parseVersion(minimumVersion)?.beta !== null)) {
    throw bad('minimumVersion')
  }
  const minimumMessage = data.minimumMessage ?? ''
  if (typeof minimumMessage !== 'string' || codePoints(minimumMessage) > UPDATE_INFO_LIMITS.minimumMessage) {
    throw bad('minimumMessage')
  }
  const options = { allowLoopbackHttp: allowLoopbackHttp === true }
  const stable = parseRelease(data.stable, 'stable', options)
  const beta = parseRelease(data.beta, 'beta', options)
  // 没配置时两栏都应是 null；配置说没有却给了版本，是一份坏回执，不是可以装的东西。
  if (!data.configured && (stable !== null || beta !== null)) throw bad('configured')
  // 正式栏有值时，最低版本不能比它还高，否则作者被要求更新却没有能更新到的版本。
  if (stable !== null && minimumVersion !== '' && compareVersions(minimumVersion, stable.version) > 0) {
    throw bad('minimumVersion')
  }
  return { configured: data.configured, minimumVersion, minimumMessage, stable, beta }
}

/**
 * The release this install follows: `stable` reads the stable column; `beta` takes whichever of
 * stable and beta has the larger build (stable on a tie — one build has one version). Any other
 * channel value is treated as `stable`.
 *
 * With `currentVersion`, a column whose version sorts below it is skipped before picking. Build
 * numbers come from one ledger in packaging order, so a stable hotfix (1.1.2, build 1012) packaged
 * after a beta (1.2.0-beta.1, build 1011) has the larger build; without this a beta tester would be
 * moved back to the 1.1 line — a forward update by build that downgrades the data formats, which
 * neither `rollbackBarrier` nor `dataSchemas` guard. An unreadable `currentVersion` skips nothing.
 * @param {UpdatesReply | null | undefined} reply
 * @param {'stable' | 'beta'} channel
 * @param {string} [currentVersion] the running product version
 * @returns {UpdateRelease | null}
 */
export function pickRelease(reply, channel, currentVersion) {
  if (!isObject(reply)) return null
  const running = parseVersion(currentVersion)
  // 版本号比正在跑的低的那一栏不算：版本线只往前走（build 只是打包顺序）。
  const usable = release => {
    if (release === null || running === null) return release
    const version = parseVersion(release.version)
    return version !== null && compareParsed(version, running) < 0 ? null : release
  }
  const stable = usable(reply.stable ?? null)
  if (channel !== 'beta') return stable
  const beta = usable(reply.beta ?? null)
  if (beta === null) return stable
  if (stable === null) return beta
  return beta.build > stable.build ? beta : stable
}

/**
 * This install's rollout bucket for one build: the first 4 bytes of
 * `sha256(installId + ':' + build)` as a big-endian unsigned integer, modulo 100. Same machine and
 * same build always land in the same bucket; a new build reshuffles.
 * @param {string} installId
 * @param {number} build
 * @returns {number} 0..99
 */
export function rolloutBucket(installId, build) {
  const digest = createHash('sha256').update(`${installId}:${build}`, 'utf8').digest()
  return digest.readUInt32BE(0) % 100
}

/**
 * Whether this install is inside the release's rollout (`bucket < rolloutPercent`). 0 never hits,
 * 100 always does; without an installId only a full rollout reaches the machine.
 * @param {string} installId
 * @param {UpdateRelease} release
 * @returns {boolean}
 */
export function rolloutHit(installId, release) {
  const percent = release?.rolloutPercent
  if (typeof percent !== 'number' || !(percent > 0)) return false
  if (percent >= 100) return true
  if (typeof installId !== 'string' || installId === '') return false
  return rolloutBucket(installId, release.build) < percent
}

function download(role, pkg) {
  const item = { role, url: pkg.url, size: pkg.size, sha256: pkg.sha256 }
  if (role === 'installer') item.sig = pkg.sig
  return item
}

/**
 * @typedef {{ role: 'delta' | 'bridge' | 'full' | 'installer', url: string, size: number, sha256: string, sig?: string }} RouteDownload
 * @typedef {{
 *   kind: 'latest' | 'rollout-wait' | 'delta' | 'bridge' | 'full' | 'installer' | 'manual',
 *   release: UpdateRelease | null,
 *   downloads: RouteDownload[],
 *   reason: string,
 * }} UpdateRoute
 */

/**
 * Decide how to reach the newest release (implementation spec §7, steps 1–7):
 * 1. pick the channel's release, skipping columns whose version sorts below `current.version`
 *    (see {@link pickRelease}); none, or build not above the current one → `latest`;
 * 2. outside the rollout → `rollout-wait` (skipped with `ignoreRollout`);
 * 3. different runtime → installed: `installer` (with its `sig`), portable: `manual`;
 * 4. delta and current build ≥ delta.baseBuild → `delta`;
 * 5. else bridge and bridge.fromBuild ≤ current build < bridge.toBuild → `bridge` (downloads delta, then bridge);
 * 6. else `full`;
 * 7. a delta/bridge download that failed once (`failures.deltaDownload ≥ 1`) or two verification
 *    failures in a row (`failures.delta ≥ 2`) turn 4/5 into `full`; likewise `failures.fullDownload ≥ 1`
 *    or `failures.full ≥ 2` turn `full` (and `installer`) into `manual`.
 *
 * How the caller fills `failures` from {@link import('./download.mjs').downloadVerified}'s errors:
 * - `deltaDownload` / `fullDownload`: the link is unusable — an error with `retryable: false` other
 *   than SIZE_MISMATCH / HASH_MISMATCH (LINK_DEAD, HTTP_ERROR 4xx, INSECURE_URL). Retryable errors
 *   (NETWORK, HTTP 5xx/408/429) are retried later and not counted: a dropped connection is no reason
 *   to fetch 300 MB instead of 5 MB.
 * - `delta` / `full`: consecutive verification failures — SIZE_MISMATCH, HASH_MISMATCH, a package whose
 *   manifest signature or contents do not check out, or an assembly that cannot place its files.
 * Reset the counts when a new build is offered.
 *
 * `release` is the picked channel release whatever the kind (null when the reply has none, or only
 * versions older than the running one: reason `older-version`); `downloads` is empty for `latest`,
 * `rollout-wait` and `manual`. For `manual` the caller links `release.full.url` (portable ZIP) or
 * `release.installer.url`. `reason` is a short English code for logs: no-release, older-version,
 * not-newer, rollout, runtime-changed, full-failed, base-reached, bridge-range, no-delta, too-old,
 * delta-failed. Skipping builds recorded as bad is the caller's job.
 * @param {object} input
 * @param {UpdatesReply | null} input.reply - from {@link parseUpdatesReply}.
 * @param {'stable' | 'beta'} input.channel
 * @param {{ build: number, version?: string, runtime: string, portable?: boolean }} input.current
 * @param {string} input.installId
 * @param {{ delta?: number, full?: number, deltaDownload?: number, fullDownload?: number }} [input.failures]
 *   `delta` / `full`: consecutive verification failures; `deltaDownload` / `fullDownload`: failed downloads.
 * @param {boolean} [input.ignoreRollout]
 * @returns {UpdateRoute}
 * @throws {TypeError} when `current.build` or `current.runtime` is missing (a caller bug).
 */
export function chooseRoute({ reply, channel, current, installId, failures = {}, ignoreRollout = false }) {
  if (!isObject(current) || !isPositiveInt(current.build)) throw new TypeError('chooseRoute: current.build must be a positive integer')
  if (typeof current.runtime !== 'string' || current.runtime === '') throw new TypeError('chooseRoute: current.runtime is required')
  const release = pickRelease(reply, channel, current.version)
  const route = (kind, reason, downloads = []) => ({ kind, release, downloads, reason })

  if (release === null) return route('latest', pickRelease(reply, channel) === null ? 'no-release' : 'older-version')
  // 永不降级：build 一样或更小都算已是最新。
  if (release.build <= current.build) return route('latest', 'not-newer')
  if (ignoreRollout !== true && !rolloutHit(installId, release)) return route('rollout-wait', 'rollout')

  const fullFailed = count(failures?.full) >= 2 || count(failures?.fullDownload) >= 1
  if (release.runtime !== current.runtime) {
    // 便携版的根 exe 正在运行，自己换不掉，安装器又会另装一份：只能请作者手动换（设计稿 §5.4）。
    if (current.portable === true) return route('manual', 'runtime-changed')
    // 换运行时时安装器就是「整包」，它也连着失败就同样交给作者手动。
    if (fullFailed) return route('manual', 'full-failed')
    return route('installer', 'runtime-changed', [download('installer', release.installer)])
  }

  const deltaFailed = count(failures?.delta) >= 2 || count(failures?.deltaDownload) >= 1
  const { delta, bridge } = release
  let reason = 'no-delta'
  if (delta !== null) {
    if (current.build >= delta.baseBuild) {
      if (!deltaFailed) return route('delta', 'base-reached', [download('delta', delta)])
      reason = 'delta-failed'
    } else if (bridge !== null && bridge.fromBuild <= current.build && current.build < bridge.toBuild) {
      // 增量包排前面：组装时也是先找增量包、再找过桥包（实施规格 §7「组装」）。
      if (!deltaFailed) return route('bridge', 'bridge-range', [download('delta', delta), download('bridge', bridge)])
      reason = 'delta-failed'
    } else {
      reason = 'too-old'
    }
  }
  if (fullFailed) return route('manual', 'full-failed')
  return route('full', reason, [download('full', release.full)])
}

/**
 * Whether the running version is below the Hub's minimum. Only a prompt — nothing is blocked.
 * An empty minimum, a missing reply or an unreadable current version all mean "not below".
 * @param {UpdatesReply | null | undefined} reply
 * @param {string} currentVersion
 * @returns {{ below: boolean, version: string, message: string }}
 */
export function minimumState(reply, currentVersion) {
  const version = isObject(reply) && typeof reply.minimumVersion === 'string' ? reply.minimumVersion : ''
  const minimum = version === '' ? null : parseVersion(version)
  if (minimum === null) return { below: false, version: '', message: '' }
  const message = typeof reply.minimumMessage === 'string' ? reply.minimumMessage : ''
  const running = parseVersion(currentVersion)
  // 自己的版本号读不出来是我们的毛病，不拿它去催作者更新。
  if (running === null) return { below: false, version, message }
  return { below: compareParsed(running, minimum) < 0, version, message }
}
