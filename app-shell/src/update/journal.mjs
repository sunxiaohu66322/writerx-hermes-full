/**
 * update\journal.jsonl: one line per updater step, kept across reinstalls and
 * version switches. Logging must never be the reason an update fails, so
 * nothing here throws.
 */
import nodeFs from 'node:fs'
import path from 'node:path'
import { createRedactor, defaultRedactIdentity } from './diagnostics.mjs'

const MAX_STRING = 2000
const MAX_LINE_BYTES = 16 * 1024
const MAX_DEPTH = 5
const MAX_KEYS = 64
const MAX_ITEMS = 50

/** `journal.jsonl` → `journal.1.jsonl`. */
export function rotatedJournalPath(file) {
  const ext = path.extname(file)
  return ext ? `${file.slice(0, -ext.length)}.1${ext}` : `${file}.1`
}

function timestamp(now) {
  try {
    const value = now()
    const date = value instanceof Date ? value : new Date(value)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  } catch { /* fall through to the wall clock */ }
  return new Date().toISOString()
}

function makeSanitizer(redact) {
  const text = value => redact(value.length > MAX_STRING ? value.slice(0, MAX_STRING) + '…' : value)
  const walk = (value, depth, seen) => {
    if (typeof value === 'string') return text(value)
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
    if (typeof value === 'boolean' || value === null) return value
    if (typeof value === 'bigint') return String(value)
    if (typeof value !== 'object') return undefined // functions, symbols, undefined
    if (seen.has(value)) return '[circular]'
    if (depth >= MAX_DEPTH) return '[…]'
    seen.add(value)
    try {
      if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
      // Stacks are long and full of install paths; code + message is what support needs.
      if (value instanceof Error) {
        const out = { message: text(String(value.message ?? '')) }
        if (value.code !== undefined) out.code = walk(value.code, depth + 1, seen)
        return out
      }
      if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map(item => walk(item, depth + 1, seen) ?? null)
      const out = {}
      for (const key of Object.keys(value).slice(0, MAX_KEYS)) {
        const item = walk(value[key], depth + 1, seen)
        if (item !== undefined) out[key] = item
      }
      return out
    } finally {
      seen.delete(value)
    }
  }
  return walk
}

function readEntries(fs, file) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch { return [] }
  const entries = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    // A crash mid-append leaves half a line; skip it instead of losing the file.
    try {
      const entry = JSON.parse(line)
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) entries.push(entry)
    } catch { /* skip */ }
  }
  return entries
}

/**
 * Open (lazily) an append-only JSONL journal with one rotation generation.
 * @param {string} file  usually `<updateHome>\update\journal.jsonl`
 * @param {{ fs?: typeof import('node:fs'), now?: () => number|Date, maxBytes?: number, home?: string, user?: string }} [options]
 * @returns {{ file: string, append(event: string, fields?: object): object|null, tail(n?: number): object[] }}
 */
export function createJournal(file, { fs = nodeFs, now = Date.now, maxBytes = 1_048_576, home, user } = {}) {
  const identity = home === undefined && user === undefined ? defaultRedactIdentity() : { home, user }
  const redact = createRedactor(identity)
  const sanitize = makeSanitizer(redact)
  const rotated = rotatedJournalPath(file)
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 1_048_576

  function rotate(size) {
    try {
      fs.renameSync(file, rotated)
      return
    } catch { /* the old generation may be locked; try once more without it */ }
    try {
      fs.rmSync(rotated, { force: true })
      fs.renameSync(file, rotated)
      return
    } catch { /* still stuck */ }
    // Never let the journal grow without bound because rotation keeps failing.
    if (size > limit * 2) {
      try { fs.writeFileSync(file, '') } catch { /* give up quietly */ }
    }
  }

  /**
   * Append one event. Fields are deep-copied, size-capped and path-redacted.
   * @returns {object|null} the entry as written, or null when it could not be written
   */
  function append(event, fields = {}) {
    try {
      const entry = { at: timestamp(now), event: redact(String(event ?? '')).slice(0, 120) }
      const clean = fields && typeof fields === 'object' ? sanitize(fields, 0, new WeakSet()) : {}
      for (const [key, value] of Object.entries(clean ?? {})) {
        if (key !== 'at' && key !== 'event') entry[key] = value
      }
      let line = JSON.stringify(entry) + '\n'
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
        line = JSON.stringify({ at: entry.at, event: entry.event, truncated: true }) + '\n'
      }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      let size = 0
      try { size = fs.statSync(file).size } catch { /* first line */ }
      if (size > 0 && size + Buffer.byteLength(line, 'utf8') > limit) rotate(size)
      fs.appendFileSync(file, line, 'utf8')
      return JSON.parse(line)
    } catch {
      return null
    }
  }

  /**
   * The newest `n` entries, oldest first, reading into the rotated file when needed.
   * @param {number} [n]
   * @returns {object[]}
   */
  function tail(n = 50) {
    try {
      const count = Math.floor(Number(n))
      if (!(count > 0)) return []
      let entries = readEntries(fs, file)
      if (entries.length < count) entries = readEntries(fs, rotated).concat(entries)
      return entries.slice(-count)
    } catch {
      return []
    }
  }

  return { file, append, tail }
}
