/**
 * Privacy redaction and the one-click diagnostics report for the updater.
 * The report goes to customer support, so it carries versions, bookkeeping
 * and file names only: never book text, conversations or the account name.
 */
import os from 'node:os'

// Either slash style, any run of them: covers `C:\x`, `C:/x` and the
// JSON-escaped `C:\\x` that shows up when journal lines are pasted around.
const SEP = String.raw`[\\/]+`
// A home path only matches when the next character could not continue the
// last path segment, so `C:\Users\张三` never eats the start of `C:\Users\张三丰`.
const SEGMENT_END = String.raw`(?![^\\/\s"'<>|*?:,;)\]}])`
// Any other Windows profile (another account, an 8.3 short name of this one).
const OTHER_PROFILE = String.raw`\b[A-Za-z]:${SEP}(?:Users|Documents and Settings)${SEP}[^\\/\r\n\t"'<>|*?:]+`
const NAME_EDGE_BEFORE = '(?<![A-Za-z0-9_])'
const NAME_EDGE_AFTER = '(?![A-Za-z0-9_])'

const REPORT_LIMIT = 64 * 1024
const MISSING_LIMIT = 200
const OTHER_LIST_LIMIT = 50
const JOURNAL_LINE_LIMIT = 400
const PATH_LINE_LIMIT = 260

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Current profile directory and account name; empty strings when the OS will not say. */
export function defaultRedactIdentity() {
  let home = ''
  let user = ''
  try { home = os.homedir() } catch { /* keep empty: only the generic rules apply */ }
  try { user = os.userInfo().username } catch { /* same */ }
  return { home, user }
}

function homePattern(home) {
  const trimmed = typeof home === 'string' ? home.trim().replace(/[\\/]+$/, '') : ''
  // `/` or `C:` alone would redact everything; a profile always has a separator.
  if (trimmed.length < 3 || !/[\\/]/.test(trimmed)) return null
  const source = trimmed.split(/([\\/]+)/).map(part => /^[\\/]+$/.test(part) ? SEP : escapeRegExp(part)).join('')
  return new RegExp(source + SEGMENT_END, 'giu')
}

function lastSegment(home) {
  if (typeof home !== 'string') return ''
  const parts = home.split(/[\\/]+/).filter(Boolean)
  return parts.length > 1 ? parts[parts.length - 1] : ''
}

function namePattern(names) {
  const variants = new Map()
  for (const raw of names) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    // A one-letter ASCII account name would shred ordinary English words; it
    // is still removed inside paths by the profile rules above.
    if (!name || /^[A-Za-z0-9]$/.test(name)) continue
    for (const variant of [name, encodeURIComponent(name)]) variants.set(variant.toLowerCase(), variant)
  }
  if (!variants.size) return null
  // One alternation, longest first, so a replacement is never rescanned by a later name.
  const alternatives = [...variants.values()].sort((a, b) => b.length - a.length).map(escapeRegExp)
  return new RegExp(`${NAME_EDGE_BEFORE}(?:${alternatives.join('|')})${NAME_EDGE_AFTER}`, 'giu')
}

/**
 * Compile the redaction rules once (the journal calls this on every field).
 * @param {{ home?: string, user?: string }} identity
 * @returns {(text: string) => string}
 */
export function createRedactor({ home, user } = {}) {
  const homeRule = homePattern(home)
  const otherProfile = new RegExp(OTHER_PROFILE, 'giu')
  const nameRule = namePattern([user, lastSegment(home)])
  return text => {
    if (typeof text !== 'string' || text === '') return typeof text === 'string' ? text : ''
    let result = text
    if (homeRule) result = result.replace(homeRule, '%USERPROFILE%')
    result = result.replace(otherProfile, '%USERPROFILE%')
    if (nameRule) result = result.replace(nameRule, '<user>')
    return result
  }
}

/**
 * Replace the user profile path (either slash style, any case) with
 * `%USERPROFILE%` and the account name with `<user>`.
 * @param {string} text
 * @param {{ home?: string, user?: string }} identity
 * @returns {string}
 */
export function redactPaths(text, { home, user } = {}) {
  return createRedactor({ home, user })(text)
}

function oneLine(value, limit = 200) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text
}

function shown(value) {
  if (value === undefined || value === null || value === '') return '未知'
  return oneLine(value)
}

function yesNo(value) {
  if (value === true) return '是'
  if (value === false) return '否'
  return '未知'
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return '未知'
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`
  return `${Math.round(value / 1024)} KB`
}

const CHANNEL_NAMES = { stable: '正式版', beta: '测试版' }
const INSTALL_KINDS = { installer: '安装版', installed: '安装版', portable: '便携版', dev: '开发版', development: '开发版' }

function versionSection({ version, build, channel, runtime, installKind }) {
  return [
    '【版本】',
    `版本：${shown(version)}`,
    `构建号：${shown(build)}`,
    `渠道：${CHANNEL_NAMES[channel] ?? shown(channel)}`,
    `运行时：${shown(runtime)}`,
    `安装方式：${INSTALL_KINDS[installKind] ?? shown(installKind)}`,
  ]
}

function buildLabel(value) {
  return Number.isInteger(value) ? String(value) : '无'
}

function stateSection(state) {
  const lines = ['【版本记账】']
  if (!state || typeof state !== 'object') {
    lines.push('没有记账文件（开发版、全新安装，或文件丢失）')
    return lines
  }
  lines.push(`安装位置：${shown(state.installRoot)}`)
  lines.push(`当前：${buildLabel(state.active)}`)
  lines.push(`上一版：${buildLabel(state.previous)}`)
  const pending = state.pending
  lines.push(`待切换：${pending && Number.isInteger(pending.build) ? `${pending.build}（已试 ${Number(pending.tries) || 0} 次）` : '无'}`)
  const bad = Array.isArray(state.bad) ? state.bad.slice(-10) : []
  lines.push(`坏版本：${bad.length ? bad.map(item => `${buildLabel(item?.build)}（${oneLine(item?.reason ?? '', 40)}）`).join('、') : '无'}`)
  const rollback = state.rollback
  if (rollback && typeof rollback === 'object') {
    lines.push(`回滚：${buildLabel(rollback.from)} → ${buildLabel(rollback.to)}（${oneLine(rollback.reason ?? '', 40)}，${oneLine(rollback.at ?? '', 40)}）`)
  } else {
    lines.push('回滚：无')
  }
  lines.push(`导入失败：${Number(state.importFailures) || 0} 次`)
  return lines
}

function pathOf(item) {
  if (typeof item === 'string') return item
  if (item && typeof item === 'object') {
    const name = typeof item.p === 'string' ? item.p : typeof item.path === 'string' ? item.path : ''
    return item.reason ? `${name}（${oneLine(item.reason, 40)}）` : name
  }
  return ''
}

function listLines(title, items, limit) {
  if (!Array.isArray(items) || items.length === 0) return []
  const lines = [`${title}（共 ${items.length} 个）：`]
  for (const item of items.slice(0, limit)) lines.push(`  ${oneLine(pathOf(item), PATH_LINE_LIMIT)}`)
  if (items.length > limit) lines.push(`  ……另有 ${items.length - limit} 个未列出`)
  return lines
}

function checkSection(check) {
  const lines = ['【安装完整性】']
  if (!check || typeof check !== 'object') {
    lines.push('没有运行')
    return lines
  }
  lines.push(`结果：${check.ok === true ? '通过' : check.ok === false ? '有问题' : '未知'}`)
  const checked = check.checked ?? check.files
  if (Number.isFinite(checked)) lines.push(`核对文件：${checked} 个`)
  if (check.error) lines.push(`出错：${oneLine(check.error.code ?? check.error.message ?? check.error, 120)}`)
  lines.push(...listLines('缺失文件', check.missing, MISSING_LIMIT))
  lines.push(...listLines('大小或内容不符', check.mismatched, OTHER_LIST_LIMIT))
  lines.push(...listLines('多出的文件', check.extra, OTHER_LIST_LIMIT))
  return lines
}

function envSection(env) {
  const value = env && typeof env === 'object' ? env : {}
  return [
    '【环境】',
    `剩余空间：${formatBytes(value.freeBytes)}`,
    `载荷位置可写：${yesNo(value.writable)}`,
    `Hub 能连通：${yesNo(value.hubReachable)}`,
    `下载外链能连通：${yesNo(value.linkReachable)}`,
  ]
}

function journalLine(entry) {
  if (!entry || typeof entry !== 'object') return ''
  const { at, event, ...fields } = entry
  let detail = ''
  try { detail = Object.keys(fields).length ? JSON.stringify(fields) : '' } catch { detail = '' }
  return oneLine(`${at ?? ''} ${event ?? ''} ${detail}`, JOURNAL_LINE_LIMIT)
}

function journalSection(entries, omitted) {
  const lines = entries.map(journalLine).filter(Boolean)
  const title = omitted > 0 ? `【最近的更新日志】（${lines.length} 条，较早的 ${omitted} 条因篇幅省略）` : `【最近的更新日志】（${lines.length} 条）`
  return [title, ...(lines.length ? lines : ['（没有记录）'])]
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

function truncateBytes(text, limit) {
  const marker = '\n（报告过长，后面的内容已省略）\n'
  const budget = limit - byteLength(marker)
  // A cut through a multi-byte character decodes to U+FFFD; drop it so the
  // result never grows past the budget.
  const head = Buffer.from(text, 'utf8').subarray(0, budget).toString('utf8').replace(/\uFFFD+$/, '')
  return head + marker
}

/**
 * Plain-text report for support (copy or save). Headings are Chinese, the
 * whole text is path-redacted, and it never exceeds 64 KB of UTF-8.
 * @param {{
 *   version?: string, build?: number, channel?: string, runtime?: string, installKind?: string,
 *   state?: object|null, checkInstall?: { ok?: boolean, checked?: number, missing?: Array<string|{p:string}>, mismatched?: Array<string|{p:string}>, extra?: Array<string|{p:string}>, error?: any }|null,
 *   journalTail?: object[], env?: { freeBytes?: number, writable?: boolean, hubReachable?: boolean, linkReachable?: boolean },
 *   generatedAt?: Date|string|number, identity?: { home?: string, user?: string },
 * }} input
 * @returns {string}
 */
export function buildDiagnosticsReport({
  version, build, channel, runtime, installKind, state, checkInstall,
  journalTail = [], env = {}, generatedAt = new Date(), identity = defaultRedactIdentity(),
} = {}) {
  const redact = createRedactor(identity)
  let at
  try { at = new Date(generatedAt).toISOString() } catch { at = '未知' }
  const head = [
    'WriterX Hermes 诊断报告',
    `生成时间：${at}`,
    '说明：本报告不含书稿和对话内容，路径里的用户名已替换。',
    '',
    ...versionSection({ version, build, channel, runtime, installKind }),
    '',
    ...stateSection(state),
    '',
    ...checkSection(checkInstall),
    '',
    ...envSection(env),
    '',
  ].join('\n')
  const entries = Array.isArray(journalTail) ? journalTail.slice(-50) : []
  // The journal is the least important part: drop its oldest lines first so
  // the version, bookkeeping and missing-file list survive the size limit.
  let start = 0
  let report
  for (;;) {
    report = redact(head + journalSection(entries.slice(start), start).join('\n') + '\n')
    if (byteLength(report) <= REPORT_LIMIT || start >= entries.length) break
    start = Math.min(entries.length, start + Math.max(1, Math.ceil((entries.length - start) / 4)))
  }
  return byteLength(report) <= REPORT_LIMIT ? report : truncateBytes(report, REPORT_LIMIT)
}
