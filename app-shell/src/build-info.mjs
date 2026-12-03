import { readFileSync } from 'node:fs'

function safeString(value, fallback = 'unknown') {
  if (typeof value !== 'string' || value === '') return fallback
  return value.replace(/[\r\n\t]/gu, ' ').slice(0, 128)
}

function shortCommit(value) {
  const commit = safeString(value)
  return /^[0-9a-f]{7,64}$/iu.test(commit) ? commit.slice(0, 12) : 'unknown'
}

/** Read only the generated schema. A missing/tampered file cannot stop startup. */
export function readBuildInfo(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw?.schemaVersion !== 1 || raw.product === null || typeof raw.product !== 'object') return null
    return raw
  } catch {
    return null
  }
}

function token(value) {
  return typeof value === 'string' && /^[0-9A-Za-z.+-]{1,64}$/u.test(value) ? value : 'unknown'
}

function buildNumber(value) {
  return Number.isSafeInteger(value) && value > 0 ? String(value) : null
}

function formatRollback(rollback) {
  if (rollback === null || typeof rollback !== 'object') return 'none'
  const from = buildNumber(rollback.from) ?? 'unknown'
  const to = buildNumber(rollback.to) ?? 'unknown'
  const reason = typeof rollback.reason === 'string' && /^[a-z-]{1,32}$/u.test(rollback.reason) ? rollback.reason : 'unknown'
  return `${from}->${to}(${reason}${rollback.seen === true ? ',seen' : ''})`
}

/**
 * One server.log line about the boot's choice for this launch. Only build
 * numbers and short tokens: no paths, which would carry the user's name.
 * @param {object} boot - globalThis.__hermesBoot (apps/desktop/boot/main.mjs).
 * @returns {string}
 */
export function formatBootInfo(boot) {
  try {
    return [
      `boot build=${buildNumber(boot?.build) ?? 'unknown'}`,
      `version=${token(boot?.version)}`,
      `runtime=${token(boot?.runtime)}`,
      `trial=${boot?.trial === true}`,
      `previous=${buildNumber(boot?.previous) ?? 'none'}`,
      `rollback=${formatRollback(boot?.rollback)}`,
    ].join(' ')
  } catch {
    // A getter on a broken boot object must not stop startup.
    return 'boot metadata unavailable'
  }
}

/** One compact, newline-safe diagnostic line for server.log. */
export function formatBuildInfo(info) {
  if (info === null) return 'package build metadata unavailable'
  const sourceState = info.source?.state === 'dirty' ? '+dirty' : ''
  const harnessState = info.harness?.state === 'dirty' ? '+dirty' : ''
  return [
    `package ${safeString(info.product?.version)}`,
    `source=${shortCommit(info.source?.commit)}${sourceState}`,
    `harness=${shortCommit(info.harness?.commit)}${harnessState}`,
    `target=${safeString(info.build?.platform)}-${safeString(info.build?.arch)}`,
    `runtime=${safeString(info.payload?.nodeVersion)}`,
    `fingerprint=${safeString(info.fingerprint).slice(0, 12)}`,
  ].join(' ')
}
