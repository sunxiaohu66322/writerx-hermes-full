/**
 * update\settings.json: { schema:1, installId, channel, autoDownload }.
 * installId is a random number that only feeds the client-side rollout
 * bucket; it is never tied to the account.
 */
import nodeFs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'

const CHANNELS = new Set(['stable', 'beta'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KNOWN = ['schema', 'installId', 'channel', 'autoDownload']
// Antivirus and indexers briefly hold freshly written files open on Windows.
const RENAME_RETRY_MS = [10, 25, 50, 100]

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function renameWithRetry(fs, from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to)
      return
    } catch (error) {
      const transient = error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY'
      if (!transient || attempt >= RENAME_RETRY_MS.length) throw error
      sleepSync(RENAME_RETRY_MS[attempt])
    }
  }
}

/**
 * Write JSON so a crash leaves either the old or the new file, never half of
 * one: temp file in the same directory, fsync, then rename over the target.
 * @param {string} file
 * @param {unknown} value
 * @param {typeof import('node:fs')} [fs]
 */
export function writeJsonAtomic(file, value, fs = nodeFs) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  let fd
  try {
    fd = fs.openSync(temp, 'w')
    fs.writeFileSync(fd, JSON.stringify(value) + '\n', 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    renameWithRetry(fs, temp, file)
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd) } catch { /* already failing */ }
    try { fs.rmSync(temp, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

function load(file, fs) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '')
    try {
      const raw = JSON.parse(text)
      return { raw: raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null, writable: true }
    } catch {
      return { raw: null, writable: true } // corrupt: rewrite with defaults
    }
  } catch (error) {
    // Missing is the first run. Anything else (locked, no permission) must not
    // be overwritten blindly, or a passing lock would reset installId.
    return { raw: null, writable: error?.code === 'ENOENT', error }
  }
}

function normalize(raw) {
  const source = raw ?? {}
  return {
    schema: 1,
    installId: typeof source.installId === 'string' && UUID.test(source.installId) ? source.installId.toLowerCase() : randomUUID(),
    channel: CHANNELS.has(source.channel) ? source.channel : 'stable',
    autoDownload: typeof source.autoDownload === 'boolean' ? source.autoDownload : true,
  }
}

function newerSchema(raw) {
  return Number.isInteger(raw?.schema) && raw.schema > 1
}

// Keys this build does not know (written by a newer build before a rollback)
// and a newer schema number are carried over untouched.
function onDisk(settings, raw) {
  const out = { ...settings }
  if (newerSchema(raw)) out.schema = raw.schema
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (!KNOWN.includes(key)) out[key] = value
  }
  return out
}

function changed(raw, settings) {
  if (!raw) return true
  return raw.schema !== 1 || raw.installId !== settings.installId
    || raw.channel !== settings.channel || raw.autoDownload !== settings.autoDownload
}

/**
 * Read the updater settings, creating installId on first use and persisting it.
 * Never throws: when the file cannot be written the values are still returned.
 * @param {string} file  `<updateHome>\update\settings.json`
 * @param {typeof import('node:fs')} [fs]
 * @returns {{ schema: 1, installId: string, channel: 'stable'|'beta', autoDownload: boolean }}
 */
export function readSettings(file, fs = nodeFs) {
  const { raw, writable } = load(file, fs)
  const settings = normalize(raw)
  if (writable && !newerSchema(raw) && changed(raw, settings)) {
    try { writeJsonAtomic(file, onDisk(settings, raw), fs) } catch { /* read-only location: keep in memory */ }
  }
  return settings
}

function invalid(key) {
  return Object.assign(new TypeError(`更新设置「${key}」的值不正确`), { code: 'INVALID_SETTING' })
}

/**
 * Change `channel` and/or `autoDownload` and write the file atomically.
 * Throws INVALID_SETTING for unknown keys or bad values (installId and schema
 * are not writable), and passes through write errors.
 * @param {string} file
 * @param {{ channel?: 'stable'|'beta', autoDownload?: boolean }} patch
 * @param {typeof import('node:fs')} [fs]
 * @returns {{ schema: 1, installId: string, channel: 'stable'|'beta', autoDownload: boolean }}
 */
export function updateSettings(file, patch, fs = nodeFs) {
  const entries = Object.entries(patch ?? {})
  for (const [key, value] of entries) {
    if (key === 'channel' ? !CHANNELS.has(value) : key === 'autoDownload' ? typeof value !== 'boolean' : true) throw invalid(key)
  }
  const { raw, writable, error } = load(file, fs)
  // An existing file we cannot read would lose its installId if we wrote now.
  if (!writable) throw error
  const next = normalize(raw)
  for (const [key, value] of entries) next[key] = value
  writeJsonAtomic(file, onDisk(next, raw), fs)
  return next
}
