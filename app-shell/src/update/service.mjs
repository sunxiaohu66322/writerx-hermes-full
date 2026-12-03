/**
 * The shell's update service (implementation spec §7, design §5.3 / §6).
 *
 * One object owns the whole flow and the one state shape the UI sees:
 *   check (Hub) → preflight A → route → download → verify signatures →
 *   assemble B → self-check C → __hermesBoot.stage() → release.json → 'ready'
 * plus restart, cleanup of old builds and the trash, install integrity and
 * self-repair, the 自检 report and the uninstall entry.
 *
 * Electron-free: everything that touches Electron or the outside world is
 * injected (main.js passes original-fs, createRequestFetch(net.request), the
 * Hub client, child_process.spawn, app.relaunch/app.quit, …), so the whole
 * service runs under plain node in tests.
 *
 * Calm UI rules (memory: 界面别不停跳字):
 * - a check never blanks what is shown: while it runs the old fields stay,
 *   and only a manual check (or one from 'idle') shows 'checking' at all;
 * - an automatic check that fails says nothing (journal only);
 * - progress is pushed at most twice a second and only moves forward within
 *   a phase; phase changes are pushed at once.
 *
 * Installer route, how the installer runs after the app exits: see installer.mjs.
 */
import nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chooseRoute, minimumState, parseUpdatesReply } from './version-info.mjs'
import { readSettings, updateSettings, writeJsonAtomic } from './settings.mjs'
import { acquireUpdateLock } from './lock.mjs'
import { downloadVerified, isAllowedDownloadUrl } from './download.mjs'
import { openZipFile } from './zip-read.mjs'
import { MANIFEST_FILE, MANIFEST_SIG_FILE, checkInstall, parseManifest, verifyManifestSignature } from './manifest.mjs'
import { assembleBuild, fullZipPrefix, planAssembly, summarizePlan } from './assemble.mjs'
import { createJournal } from './journal.mjs'
import { buildDiagnosticsReport } from './diagnostics.mjs'
import { runSelfCheck, selfcheckVerdict, SELFCHECK_TIMEOUT_MS } from './selfcheck.mjs'
import { copyInstallerForRun, installerPath, prepareInstaller, scheduleInstallerAfterExit, verifyInstallerFile } from './installer.mjs'
import { updateUninstallEntry } from './registry.mjs'
import { cleanDownloads, deleteTrash, moveOldBuilds, moveToTrash } from './cleanup.mjs'
import { checkRunning, probeRange, readRunningManifest, repairRunning } from './integrity.mjs'
import { taskCount } from './engine-tasks.mjs'

/** First check after start (spec §7 检查时机); `WRITERX_UPDATE_CHECK_DELAY_MS` overrides it. */
export const FIRST_CHECK_DELAY_MS = 2 * 60_000
/** Then every 6 h, ±20 %. */
export const CHECK_INTERVAL_MS = 6 * 60 * 60_000
export const CHECK_JITTER = 0.2
/** Progress pushes are at least this far apart (≤ 2 per second). */
export const PROGRESS_INTERVAL_MS = 500
/** Preflight A: free space ≥ package + expected writes × 2 + this (design §6.1). */
export const SPACE_MARGIN_BYTES = 500 * 1024 * 1024
/** Full integrity check at most this often unless asked for. */
export const FULL_CHECK_INTERVAL_MS = 7 * 24 * 60 * 60_000
/** The quick integrity check waits this long after start, so it never competes with the first window. */
export const QUICK_CHECK_DELAY_MS = 20_000
const RETRY_DELAYS_MS = [15, 30, 60, 120, 240].map(minutes => minutes * 60_000)
const HISTORY_LIMIT = 20
const MAX_ROUTE_ATTEMPTS = 4
const RELEASE_RECORDS = 4
const LOW_SPACE_BYTES = 1024 * 1024 * 1024
const DOWNLOAD_KINDS = new Set(['delta', 'bridge', 'full', 'installer'])

const UNSUPPORTED_TEXT = {
  dev: '开发版不检查更新',
  platform: '这个系统暂不支持自动更新',
  'no-boot': '这个版本不支持自动更新',
  disabled: '自动更新已关闭',
}

const STAGE_TEXT = {
  'state-unreadable': '版本记账文件暂时读不了，这次启动没法更新。请重新打开 WriterX Hermes 再试；一直这样的话，看看杀毒软件是不是拦着安装目录里的 update 文件夹',
  'state-write-failed': '版本记账文件写不进去，稍后再试',
  'trial-running': '正在试用的新版本还没确认，确认后再更新',
  'not-newer': '新版本不比当前版本新',
}

// A self-check that could not finish says nothing about the build: tried again later, never skipped.
const SELFCHECK_UNFINISHED_TEXT = {
  SELFCHECK_TIMEOUT: '新版本的启动检查超时了（电脑忙，或杀毒软件正在检查新文件），稍后会自动重试',
  SELFCHECK_SPAWN: '新版本的启动检查没能运行（临时文件夹写不进去，或程序被拦下了），稍后会自动重试',
  SELFCHECK_MISSING: '新版本的程序文件不全（可能被杀毒软件拦下了），稍后会自动重试',
}

// Lines the boot writes into the same journal that the history shows (the boot has no `text` field).
// Worded like the notice (design §6.1 D, ui-brand UpdateNotices): 新版本启动失败，已回到 ….
const BOOT_HISTORY = {
  rollback: () => '新版本启动失败，已回到上一版',
  'pending-invalid': () => '待切换的新版本文件不完整，已跳过',
  // A trial build whose main.js failed to load goes straight back to the active one.
  'import-failed': entry => (entry.trial === true ? '新版本启动失败，已回到上一版' : null),
}

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const isFullRole = role => role === 'full' || role === 'installer'
const sum = list => list.reduce((total, item) => total + (Number.isFinite(item?.size) ? item.size : 0), 0)

function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return '未知'
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`
  return `${Math.max(1, Math.round(value / 1024))} KB`
}

function freshFailures(build = null) {
  return { build, delta: 0, full: 0, deltaDownload: 0, fullDownload: 0 }
}

/**
 * @typedef {object} UpdateSnapshot  the one shape pushed to the UI (spec §7)
 * @property {boolean} supported
 * @property {string} [reason]                 why not supported, in Chinese
 * @property {string} version
 * @property {number | null} build
 * @property {'stable' | 'beta'} channel
 * @property {'idle' | 'checking' | 'latest' | 'downloading' | 'verifying' | 'assembling' | 'selfcheck' | 'ready' | 'manual' | 'error'} phase
 * @property {{ received: number, total: number }} [progress]
 * @property {{ version: string, build: number, notes: string, route: 'delta' | 'bridge' | 'full' | 'installer', bytes: number }} [available]
 * @property {string} [releaseNotes]           what this version changed (Hub text for this build when known, else packaged)
 * @property {{ version: string, build: number, kind: 'stage' | 'installer' }} [ready]   kind: next start switches / restart runs the installer
 * @property {{ version: string, url: string }} [manual]
 * @property {{ code: string, message: string }} [error]
 * @property {number} [lastCheckedAt]          epoch ms
 * @property {boolean} trial
 * @property {{ from: number | null, to: number | null, reason: string, at: string | null }} [rollback]  this session's unseen rollback
 * @property {{ version: string, message: string }} [minimum]
 * @property {{ at: string, text: string }[]} history  newest last, at most 20
 * @property {number} [notices]                how many notices wait for takeNotices() (absent: none)
 */

/**
 * Create the update service.
 * @param {object} deps
 * @param {object | null} deps.boot          globalThis.__hermesBoot (null when started without the boot loader)
 * @param {typeof import('node:fs')} [deps.fs]  original-fs inside Electron
 * @param {Function} deps.fetchImpl          createRequestFetch(net.request) inside Electron
 * @param {(channel: 'stable' | 'beta') => Promise<unknown>} deps.hubUpdates  the Hub reply's `data`
 * @param {typeof import('node:child_process').spawn} deps.spawn
 * @param {() => number} [deps.now]
 * @param {{ setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }} [deps.timers]
 * @param {() => number} [deps.random]       [0, 1), for the check jitter
 * @param {string} [deps.platform]
 * @param {boolean} [deps.portable]          a portable copy (runtime changes become manual)
 * @param {boolean} [deps.dev]               running unpackaged: unsupported
 * @param {(line: string) => void} [deps.log]
 * @param {ReturnType<typeof createJournal> | null} [deps.journal]  default <updateHome>\update\journal.jsonl
 * @param {(action: 'inspect' | 'lock' | 'unlock') => Promise<{ active: boolean, tasks: object[] }>} [deps.engineTasks]
 * @param {() => void} [deps.relaunch]       app.relaunch
 * @param {() => void} [deps.quit]           app.quit (the normal cleanup path)
 * @param {Record<string, string | undefined>} [deps.env]
 * @param {{ updateHome?: string, tempDir?: string }} [deps.paths]
 * @param {string} [deps.version]            shown when unsupported (no boot)
 * @param {number} [deps.pid]                this process (the installer waits for it)
 * @param {(args: string[]) => Promise<{ code: number }>} [deps.regRun]  reg.exe runner (tests)
 * @param {number} [deps.selfcheckTimeoutMs]
 * @param {number | null} [deps.quickCheckDelayMs]  null: no timer; the caller runs {@link quickCheck} (main does, once the first surface shows)
 * @param {string} [deps.releaseNotes]       this build's notes as packaged (build-info.json releaseNotes); 关于 shows
 *   them until a Hub reply or the staging record has the published text for this build
 * @param {boolean} [deps.existingProfile]   the user's profile was there before this launch: a first updater run
 *   on it is an upgrade from a version without the updater (1.0.x), which also gets 已更新到 x
 */
export function createUpdateService({
  boot = null, fs: injectedFs, fetchImpl, hubUpdates, spawn, now = Date.now, timers = { setTimeout, clearTimeout },
  random = Math.random, platform = process.platform, portable = false, dev = false, log = () => {}, journal = null,
  engineTasks = async () => ({ active: false, tasks: [] }), relaunch = () => {}, quit = () => {}, env = process.env,
  paths = {}, version: fallbackVersion = '', pid = process.pid, regRun, selfcheckTimeoutMs = SELFCHECK_TIMEOUT_MS,
  quickCheckDelayMs = QUICK_CHECK_DELAY_MS, releaseNotes: packagedNotes = '', existingProfile = false,
} = {}) {
  // Only a development run says 开发版: a packaged macOS build (no boot there) is not one.
  let reasonCode = null
  if (dev === true) reasonCode = 'dev'
  else if (platform !== 'win32') reasonCode = 'platform'
  else if (!boot || typeof boot !== 'object') reasonCode = 'no-boot'
  else if (env?.WRITERX_UPDATE_DISABLED === '1') reasonCode = 'disabled'
  const supported = reasonCode === null
  // Inside Electron the caller must pass original-fs: the patched fs reads every app.asar as a folder.
  if (supported && !injectedFs && process.versions.electron) throw new TypeError('createUpdateService: inject original-fs as `fs` inside Electron')
  const fs = injectedFs ?? nodeFs

  const version = supported ? String(boot.version ?? '') : String(boot?.version ?? fallbackVersion ?? '')
  const build = Number.isSafeInteger(boot?.build) ? boot.build : null
  const allowLoopbackHttp = env?.WRITERX_UPDATE_ALLOW_LOOPBACK_HTTP === '1'

  const updateHome = paths.updateHome ?? boot?.updateHome ?? null
  const updateDir = updateHome ? path.join(updateHome, 'update') : null
  const appDir = updateHome ? path.join(updateHome, 'app') : null
  const tempDir = paths.tempDir ?? os.tmpdir()
  const files = updateDir ? {
    settings: path.join(updateDir, 'settings.json'),
    release: path.join(updateDir, 'release.json'),
    lock: path.join(updateDir, 'update.lock'),
    state: path.join(updateDir, 'state.json'),
    service: path.join(updateDir, 'service.json'),
    journal: path.join(updateDir, 'journal.jsonl'),
    downloads: path.join(updateDir, 'downloads'),
  } : null
  const log_ = line => { try { log(line) } catch { /* logging never breaks updating */ } }
  const theJournal = supported ? (journal ?? createJournal(files.journal, { fs, now })) : journal

  let disposed = false
  let started = false
  let channel = 'stable'
  let settings = null
  let view = { phase: 'idle', progress: null, available: null, ready: null, manual: null, error: null, lastCheckedAt: null, minimum: null }
  let history = []
  let sessionRollback = null
  const notices = []
  const listeners = new Set()
  let lastEmitAt = -Infinity
  let emitTimer = null
  let checkTimer = null
  let quickTimer = null
  let checkFlight = null
  let checkFlightManual = false
  // A run that had to wait (for this process's own repair or cleanup, or for the trial to be confirmed).
  let deferredRun = null
  let deferredFlight = null
  let readonlyNoted = false
  let running = null
  let repairing = null
  let sweeping = null
  let housekeepingFlight = null
  let integrityFlight = null
  let currentAbort = null
  // Aborted by dispose(): self-repair and the 自检 link probe stop with the app (a run has its own, currentAbort).
  const lifetime = new AbortController()
  let quickChecked = false
  let failures = freshFailures()
  let retryIndex = 0
  let retryArmed = false
  let lastReply = null
  // This build's notes from the release record kept when it was staged (read once, see runningNotes).
  let stagedNotes
  let installerReady = null
  let housekept = false
  // The last trash pass asked for (cleanupTrash): the next one waits for it. trashPending: passes not finished yet.
  let trashPasses = Promise.resolve()
  let trashPending = 0
  let restarting = false
  let lastIntegrity = null
  let lastEnv = {}

  // ── state shape and pushes ────────────────────────────────────────────────

  function snapshot() {
    const out = {
      supported,
      ...(supported ? {} : { reason: UNSUPPORTED_TEXT[reasonCode] }),
      version,
      build,
      channel,
      phase: supported ? view.phase : 'idle',
      trial: boot?.trial === true,
      history: history.map(item => ({ ...item })),
    }
    if (!supported) return out
    if (view.progress) out.progress = { ...view.progress }
    if (view.available) out.available = { ...view.available }
    const notes = runningNotes()
    if (notes !== '') out.releaseNotes = notes
    if (view.ready) out.ready = { ...view.ready }
    if (view.manual) out.manual = { ...view.manual }
    if (view.error) out.error = { ...view.error }
    if (view.lastCheckedAt !== null) out.lastCheckedAt = view.lastCheckedAt
    if (sessionRollback) out.rollback = { ...sessionRollback }
    if (view.minimum) out.minimum = { ...view.minimum }
    // How many notices wait for takeNotices(): a page that already took its share asks again when this grows.
    if (notices.length > 0) out.notices = notices.length
    return out
  }

  function flush() {
    if (emitTimer !== null) {
      timers.clearTimeout(emitTimer)
      emitTimer = null
    }
    if (disposed) return
    lastEmitAt = now()
    const value = snapshot()
    for (const listener of [...listeners]) {
      try { listener(value) } catch { /* a broken listener must not stop the others */ }
    }
  }

  function publish(urgent) {
    if (disposed) return
    if (urgent) return flush()
    if (emitTimer !== null) return
    const wait = PROGRESS_INTERVAL_MS - (now() - lastEmitAt)
    if (wait <= 0) return flush()
    emitTimer = timers.setTimeout(flush, wait)
  }

  function setPhase(phase, patch = {}) {
    view = { ...view, ...patch, phase, progress: null }
    publish(true)
  }

  // Within one phase the numbers only move forward (a restarted download does not jump back).
  function setProgress(received, total) {
    if (!['downloading', 'assembling'].includes(view.phase)) return
    const safeTotal = Math.max(0, Number(total) || 0)
    const value = Math.min(Math.max(0, Number(received) || 0), safeTotal)
    const before = view.progress
    if (before && before.total === safeTotal && value <= before.received) return
    view = { ...view, progress: { received: before && before.total === safeTotal ? Math.max(before.received, value) : value, total: safeTotal } }
    publish(false)
  }

  function record(event, fields = {}, text = null) {
    const entry = theJournal?.append?.(event, text ? { ...fields, text } : fields) ?? null
    if (text) {
      history = [...history, { at: entry?.at ?? new Date(now()).toISOString(), text }].slice(-HISTORY_LIMIT)
    }
    log_(`[update] ${event}${text ? ` ${text}` : ''}`)
  }

  // The page learns from the pushed count (snapshot.notices) that there is something to take.
  function queueNotice(kind, text) {
    if (notices.some(item => item.kind === kind && item.text === text)) return
    notices.push({ kind, text })
    publish(true)
  }

  function seedHistory() {
    let entries = []
    try { entries = theJournal?.tail?.(400) ?? [] } catch { entries = [] }
    const items = []
    for (const entry of entries) {
      if (typeof entry?.at !== 'string') continue
      if (typeof entry.text === 'string' && entry.text !== '') {
        items.push({ at: entry.at, text: entry.text })
      } else if (entry.source === 'boot' && Object.hasOwn(BOOT_HISTORY, entry.event)) {
        const text = BOOT_HISTORY[entry.event](entry)
        if (text) items.push({ at: entry.at, text })
      }
    }
    history = items.slice(-HISTORY_LIMIT)
  }

  // ── small files ──────────────────────────────────────────────────────────

  function readJson(file) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/u, ''))
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
    } catch {
      return null
    }
  }

  function writeJson(file, value) {
    try {
      writeJsonAtomic(file, value, fs)
      return true
    } catch (error) {
      record('write-failed', { file: path.basename(file), code: error?.code })
      return false
    }
  }

  function serviceState() {
    return readJson(files.service) ?? { schema: 1 }
  }

  function saveServiceState(patch) {
    writeJson(files.service, { ...serviceState(), schema: 1, ...patch })
  }

  /** The version-info entry recorded for `target`, re-validated; null when unknown. */
  // This build's notes: the Hub's text for it (this session's reply, or the one kept when it was staged)
  // follows edits made in the Hub after publishing; the packaged copy covers the time before any check.
  function runningNotes() {
    const fromHub = lastReply && [lastReply.stable, lastReply.beta].find(release => release?.build === build)
    if (typeof fromHub?.notes === 'string' && fromHub.notes.trim() !== '') return fromHub.notes
    if (stagedNotes === undefined) stagedNotes = build === null ? '' : String(releaseRecord(build)?.release?.notes ?? '')
    if (stagedNotes.trim() !== '') return stagedNotes
    return typeof packagedNotes === 'string' ? packagedNotes.trim() : ''
  }

  function releaseRecord(target) {
    const entry = readJson(files.release)?.builds?.[String(target)]
    if (!entry || typeof entry !== 'object') return null
    try {
      const release = parseUpdatesReply({ configured: true, stable: null, beta: entry.release }, { allowLoopbackHttp }).beta
      if (!release || release.build !== target) return null
      return { ...entry, release }
    } catch {
      return null
    }
  }

  function rememberRelease(release, extra = {}) {
    const data = readJson(files.release) ?? {}
    const builds = data.builds && typeof data.builds === 'object' && !Array.isArray(data.builds) ? { ...data.builds } : {}
    const before = builds[String(release.build)]
    // What was recorded with the build itself (fallbackToCopy) stays when the Hub's entry is refreshed without it.
    const kept = {}
    if (before && typeof before === 'object' && !Array.isArray(before)) {
      for (const [field, value] of Object.entries(before)) {
        if (!['version', 'build', 'release', 'savedAt'].includes(field)) kept[field] = value
      }
    }
    const entry = { version: release.version, build: release.build, release: clone(release), ...kept, ...extra }
    if (before && JSON.stringify({ ...before, savedAt: undefined }) === JSON.stringify({ ...entry, savedAt: undefined })) return
    builds[String(release.build)] = { ...entry, savedAt: new Date(now()).toISOString() }
    const keep = Object.keys(builds).map(Number).filter(Number.isSafeInteger).sort((a, b) => b - a).slice(0, RELEASE_RECORDS)
    const trimmed = {}
    for (const key of keep) trimmed[String(key)] = builds[String(key)]
    writeJson(files.release, { schema: 1, builds: trimmed })
  }

  function readSettingsSafe() {
    try {
      settings = readSettings(files.settings, fs)
    } catch {
      settings = settings ?? { schema: 1, installId: '', channel: 'stable', autoDownload: true }
    }
    return settings
  }

  function bootState() {
    try {
      return boot.readState?.() ?? null
    } catch {
      return null
    }
  }

  function freeBytes(dir) {
    try {
      const stat = (fs.statfsSync ?? nodeFs.statfsSync)(dir)
      return Number(stat.bavail) * Number(stat.bsize)
    } catch {
      return null
    }
  }

  function canWrite(dir) {
    const probe = path.join(dir, `.write-test-${pid}-${Math.floor(random() * 1e9)}`)
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(probe, '', { flag: 'wx' })
      fs.rmSync(probe, { force: true })
      return true
    } catch {
      try { fs.rmSync(probe, { force: true }) } catch { /* nothing written */ }
      return false
    }
  }

  // null when another run holds update.lock or it cannot be created; `lockProblem` says which.
  let lockProblem = null
  function takeLock() {
    try {
      const lock = acquireUpdateLock(files.lock, { fs, now, pid })
      lockProblem = lock === null ? 'busy' : null
      return lock
    } catch {
      lockProblem = 'io'
      return null
    }
  }

  // ── checking ─────────────────────────────────────────────────────────────

  function scheduleCheck(delay) {
    if (disposed) return
    if (checkTimer !== null) timers.clearTimeout(checkTimer)
    checkTimer = timers.setTimeout(() => {
      checkTimer = null
      void tick()
    }, Math.max(0, delay))
  }

  function nextInterval() {
    const spread = 1 - CHECK_JITTER + 2 * CHECK_JITTER * Math.min(Math.max(Number(random()) || 0, 0), 1)
    return Math.round(CHECK_INTERVAL_MS * spread)
  }

  function scheduleRetry() {
    const delay = RETRY_DELAYS_MS[Math.min(retryIndex, RETRY_DELAYS_MS.length - 1)]
    retryIndex += 1
    retryArmed = true
    scheduleCheck(Math.min(delay, nextInterval()))
  }

  async function tick() {
    if (disposed) return
    await check({ manual: false })
    // check() returns at once while a run is in flight; the clock must keep ticking anyway.
    ensureScheduled()
    void housekeeping()
    void maybeWeeklyFullCheck()
  }

  /**
   * Ask the Hub now. Resolves with the snapshot once the answer is in and any
   * download has started (the download itself runs on in the background).
   * @param {{ manual?: boolean }} [options]
   * @returns {Promise<UpdateSnapshot>}
   */
  function check({ manual = false } = {}) {
    if (!supported || disposed || !started) return Promise.resolve(snapshot())
    if (running) return Promise.resolve(snapshot())
    if (checkFlight) {
      // An automatic check is already waiting on the Hub: a manual one asks again once it is back, so a
      // failure is said out loud (not answered with the old 'latest') and autoDownload off still downloads.
      if (manual === true && !checkFlightManual) return checkFlight.then(() => check({ manual: true }))
      return checkFlight
    }
    retryArmed = false
    checkFlightManual = manual === true
    checkFlight = (async () => {
      try {
        return await runCheck(manual === true)
      } finally {
        checkFlight = null
        checkFlightManual = false
        // A finished check pushes the next one 6 h out, unless the run it started already asked for a
        // sooner retry (a preflight failure does so before this point is reached).
        if (!disposed && !retryArmed) scheduleCheck(nextInterval())
      }
    })()
    return checkFlight
  }

  function ensureScheduled() {
    if (!disposed && checkTimer === null) scheduleCheck(nextInterval())
  }

  // A failed run keeps a staged build on screen: restarting into it is still possible.
  function failPhase(error, patch = {}) {
    setPhase(view.ready ? 'ready' : 'error', { ...patch, error })
  }

  async function runCheck(manual) {
    const before = view.phase
    const asked = channel
    // A shown result stays on screen; only a manual check, or one from nothing, says 'checking'.
    if (manual || before === 'idle') setPhase('checking')
    let reply
    try {
      reply = parseUpdatesReply(await hubUpdates(asked), { allowLoopbackHttp })
    } catch (error) {
      const code = error?.code === 'BAD_UPDATE_INFO' ? 'BAD_UPDATE_INFO' : 'CHECK_FAILED'
      record('check-failed', { code: error?.code ?? null, field: error?.field ?? null, manual })
      if (disposed) return snapshot()
      if (manual && !view.ready) {
        setPhase('error', { error: { code, message: code === 'BAD_UPDATE_INFO' ? '更新信息格式不对，这次先不更新' : '检查更新失败：连不上更新服务器' } })
      } else if (view.phase === 'checking') {
        setPhase(view.ready ? 'ready' : before === 'checking' ? 'idle' : before)
      }
      return snapshot()
    }
    if (disposed) return snapshot()
    // 参与测试版 was switched while the Hub answered for the old channel: setChannel asks again right after.
    if (asked !== channel) return snapshot()
    lastReply = reply
    const minimum = minimumState(reply, version)
    const minimumView = minimum.below ? { version: minimum.version, message: minimum.message } : null
    view = { ...view, lastCheckedAt: now(), minimum: minimumView }
    rememberMinimum(minimumView)
    await decide(reply, manual, asked)
    return snapshot()
  }

  // 必须更新 shows at launch (design §8), before the first check: the last answer is kept in service.json.
  function rememberMinimum(minimum) {
    const before = serviceState().minimum ?? null
    if (JSON.stringify(before) === JSON.stringify(minimum)) return
    saveServiceState({ minimum })
  }

  function knownMinimum() {
    const saved = serviceState().minimum
    if (!saved || typeof saved !== 'object' || typeof saved.version !== 'string') return null
    const message = typeof saved.message === 'string' ? saved.message : ''
    // Updated past it since: forget it (minimumState reads the same two fields as the Hub's reply).
    return minimumState({ minimumVersion: saved.version, minimumMessage: message }, version).below ? { version: saved.version, message } : null
  }

  function routeFor(reply) {
    const current = { build, version, runtime: boot.runtime, portable: portable === true }
    // Below the Hub's minimum the update is required: the rollout bucket (a paused 0 % included) does not hold it back.
    const ignoreRollout = minimumState(reply, version).below
    let route = chooseRoute({ reply, channel, current, installId: readSettingsSafe().installId, failures, ignoreRollout })
    if (route.release && failures.build !== route.release.build) {
      // A different build on offer: earlier failures and the retry backoff no longer apply.
      failures = freshFailures(route.release.build)
      retryIndex = 0
      route = chooseRoute({ reply, channel, current, installId: settings.installId, failures, ignoreRollout })
    }
    return route
  }

  function availableOf(route) {
    const release = route.release
    return {
      version: release.version,
      build: release.build,
      notes: release.notes,
      route: route.kind,
      bytes: sum(route.downloads),
    }
  }

  function manualUrl(release) {
    return portable ? release.full.url : release.installer.url
  }

  function stagedPending() {
    const pending = bootState()?.pending
    return pending && Number.isSafeInteger(pending.build) && pending.build !== build ? pending.build : null
  }

  async function decide(reply, manual, asked) {
    const route = routeFor(reply)
    const release = route.release
    // Self-repair needs the full ZIP of the build that is running: keep its entry when the Hub still lists it.
    if (release && release.build === build) rememberRelease(release)

    if (route.kind === 'latest' || route.kind === 'rollout-wait') {
      if (view.ready) setPhase('ready', { error: null })
      else setPhase('latest', { available: null, error: null, manual: null })
      // Nothing left to resume, unless a run or a self-repair is still writing into downloads\ right now.
      if (!running && !repairing) cleanDownloads({ dir: files.downloads, fs, now, all: true, keep: installerReady ? [path.basename(installerReady.path)] : [] })
      return
    }
    if (route.kind === 'manual') {
      if (view.manual?.version !== release.version) record('manual', { build: release.build, reason: route.reason }, `新版本 ${release.version} 需要手动下载安装`)
      setPhase('manual', { manual: { version: release.version, url: manualUrl(release) }, available: availableOf(route), error: null })
      return
    }
    if (!DOWNLOAD_KINDS.has(route.kind)) return

    const state = bootState()
    if (Array.isArray(state?.bad) && state.bad.some(item => item?.build === release.build)) {
      skipBadBuild(route)
      return
    }
    const pending = stagedPending()
    if (view.ready && view.ready.build >= release.build) {
      setPhase('ready', { error: null })
      return
    }
    if (pending !== null && pending >= release.build) {
      const pendingVersion = pending === release.build ? release.version : (releaseRecord(pending)?.version ?? release.version)
      setPhase('ready', { ready: { version: pendingVersion, build: pending, kind: 'stage' }, available: availableOf(route), error: null })
      return
    }
    const available = availableOf(route)
    if (view.available?.build !== release.build) record('available', { build: release.build, route: route.kind, bytes: available.bytes }, `发现新版本 ${release.version}`)
    if (!manual && readSettingsSafe().autoDownload === false) {
      setPhase(view.ready ? 'ready' : 'idle', { available })
      return
    }
    // Times when a run would only end in a refusal: wait quietly, the new version stays on offer, no error.
    const waiting = runBlocker()
    if (waiting !== null) {
      deferRun(waiting, manual)
      if (waiting.kind === 'readonly') {
        // Nothing helps within this launch, so say so and what to do (a quiet offer made 立即更新 do nothing).
        failPhase({ code: 'STATE_UNREADABLE', message: STAGE_TEXT['state-unreadable'] }, { available })
        return
      }
      setPhase(view.ready ? 'ready' : 'idle', { available, error: null })
      return
    }
    deferredRun = null
    startRun(reply, asked ?? channel)
  }

  /**
   * The offered build did not pass its checks on this computer (state.json `bad`, which never expires). Usually
   * it waits for the next version; below the Hub's minimum nothing else can come, so the author gets the full
   * package to install by hand instead of a 立即更新 that can never succeed.
   */
  function skipBadBuild(route) {
    const release = route.release
    if (!view.minimum) {
      failPhase({ code: 'BUILD_SKIPPED', message: `新版本 ${release.version} 在这台电脑上没通过检查，已跳过，等下一个版本` }, { available: null })
      return
    }
    if (view.manual?.version !== release.version) record('manual', { build: release.build, reason: 'bad-required' }, `新版本 ${release.version} 需要手动下载安装`)
    setPhase('manual', {
      manual: { version: release.version, url: manualUrl(release) },
      available: availableOf(route),
      error: { code: 'BUILD_SKIPPED', message: `新版本 ${release.version} 在这台电脑上没能自动装好，请下载完整的安装包手动安装` },
    })
  }

  /**
   * Why a run cannot start right now, or null. This process's own self-repair or cleanup holds
   * update.lock (a run would fail with 另一个更新正在进行); a trial launch not yet confirmed and a
   * read-only session (state.json unreadable) would have boot.stage() refuse after the whole download,
   * assembly and self-check.
   * @returns {{ kind: 'busy', until: Promise<unknown> } | { kind: 'trial' } | { kind: 'readonly' } | null}
   */
  function runBlocker() {
    const busy = repairing ?? sweeping ?? housekeepingFlight
    if (busy) return { kind: 'busy', until: busy }
    if (boot.writable === false) return { kind: 'readonly' }
    if (boot.trial === true && !isHealthy()) return { kind: 'trial' }
    return null
  }

  function deferRun(blocker, manual) {
    if (blocker.kind === 'readonly') {
      // The next launch can read state.json again; nothing to wait for in this one.
      if (!readonlyNoted) record('run-deferred', { reason: 'readonly' })
      readonlyNoted = true
      return
    }
    if (deferredRun !== null && deferredRun.kind === blocker.kind && (blocker.kind !== 'busy' || deferredFlight !== null)) {
      deferredRun.manual ||= manual === true
      return
    }
    deferredRun = { kind: blocker.kind, manual: manual === true || deferredRun?.manual === true }
    record('run-deferred', { reason: blocker.kind })
    // A trial waits for launchHealthy() (or the next scheduled check); own work is simply waited for.
    if (blocker.kind === 'busy') {
      const flight = Promise.resolve(blocker.until).catch(() => {}).then(() => resumeDeferred())
        .catch(error => record('run-deferred-failed', { message: error?.message ?? String(error) }))
        .finally(() => { if (deferredFlight === flight) deferredFlight = null })
      deferredFlight = flight
    }
  }

  function resumeDeferred() {
    const waited = deferredRun
    deferredRun = null
    if (waited === null || disposed) return Promise.resolve(snapshot())
    return check({ manual: waited.manual })
  }

  // ── the update run ───────────────────────────────────────────────────────

  // runUpdate runs synchronously up to its first download, so the phase is already
  // 'downloading' (or an error) when this returns: check() hands back that snapshot.
  function startRun(reply, asked) {
    const controller = new AbortController()
    currentAbort = controller
    running = runUpdate(reply, controller.signal)
      .catch(error => {
        record('run-crashed', { message: error?.message ?? String(error) })
        if (!disposed) failPhase({ code: 'UPDATE_FAILED', message: '更新没能完成，稍后会再试' })
        scheduleRetry()
      })
      .finally(() => {
        running = null
        if (currentAbort === controller) currentAbort = null
        ensureScheduled()
        // 参与测试版 was switched during the run (its own check was turned away): ask with the new channel now.
        if (!disposed && channel !== asked) void check({ manual: false })
      })
  }

  async function runUpdate(reply, signal) {
    const lock = takeLock()
    if (lock === null) {
      record('lock-unavailable', { problem: lockProblem })
      failPhase(lockProblem === 'io'
        ? { code: 'NOT_WRITABLE', message: '更新目录不能写入，建议把 WriterX Hermes 装到用户目录下' }
        : { code: 'UPDATE_RUNNING', message: '另一个更新正在进行，稍后再试' })
      scheduleRetry()
      return
    }
    try {
      for (let attempt = 0; attempt < MAX_ROUTE_ATTEMPTS; attempt++) {
        if (disposed || signal.aborted) return
        const route = routeFor(reply)
        if (route.kind === 'manual') {
          record('manual', { build: route.release?.build, reason: route.reason }, `新版本 ${route.release.version} 需要手动下载安装`)
          setPhase('manual', { manual: { version: route.release.version, url: manualUrl(route.release) }, available: availableOf(route), error: null })
          return
        }
        if (!DOWNLOAD_KINDS.has(route.kind)) {
          setPhase(view.ready ? 'ready' : 'latest', { available: null })
          return
        }
        if (attempt > 0) setPhase('checking')
        const outcome = await attemptRoute(route, signal)
        if (disposed || outcome.aborted) return
        if (outcome.done) {
          retryIndex = 0
          return
        }
        if (outcome.retryLater) {
          record('run-paused', { code: outcome.error.code }, `更新暂停：${outcome.error.message}`)
          failPhase(outcome.error)
          scheduleRetry()
          return
        }
        // outcome.next: the failure counts changed, choose the route again
      }
      failPhase({ code: 'UPDATE_FAILED', message: '更新没能完成，稍后会再试' })
      scheduleRetry()
    } finally {
      lock.release()
    }
  }

  function preflight(route) {
    if (!canWrite(files.downloads)) {
      return { code: 'NOT_WRITABLE', message: '更新目录不能写入，建议把 WriterX Hermes 装到用户目录下' }
    }
    for (const item of route.downloads) {
      if (!isAllowedDownloadUrl(item.url, { allowLoopbackHttp })) return { code: 'INSECURE_URL', message: '更新包的下载地址不安全，只接受 https' }
    }
    const packages = sum(route.downloads)
    const writes = route.kind === 'full' ? route.release.full.size : packages
    const need = packages + writes * 2 + SPACE_MARGIN_BYTES
    const free = freeBytes(updateHome)
    if (free !== null && free < need) {
      return { code: 'NO_SPACE', message: `磁盘剩余空间不够：需要约 ${formatBytes(need)}，现在只有 ${formatBytes(free)}` }
    }
    return null
  }

  function removeFiles(list) {
    for (const file of list) {
      if (!file) continue
      try { fs.rmSync(file, { force: true }) } catch { /* swept with the downloads later */ }
    }
  }

  async function attemptRoute(route, signal) {
    const release = route.release
    const total = sum(route.downloads)
    setPhase('downloading', { available: availableOf(route), error: null, manual: null })
    setProgress(0, total)
    const problem = preflight(route)
    if (problem) return { retryLater: true, error: problem }

    if (route.kind === 'installer') {
      const existing = installerPath(files.downloads, release.build)
      const item = route.downloads[0]
      const reuse = await verifyInstallerFile({ file: existing, size: item.size, sha256: item.sha256, build: release.build, sig: item.sig, publicKeys: boot.publicKeys, fs })
      if (reuse.ok) return installerDone(route, existing)
    }

    const downloaded = {}
    let done = 0
    for (const item of route.downloads) {
      try {
        const result = await downloadVerified({
          url: item.url, size: item.size, sha256: item.sha256, dir: files.downloads, fetch: fetchImpl, fs, signal,
          allowLoopbackHttp, now, onProgress: progress => setProgress(done + progress.received, total),
        })
        downloaded[item.role] = result.path
        done += item.size
        setProgress(done, total)
        record('downloaded', { role: item.role, build: release.build, reused: result.reused, resumedFrom: result.resumedFrom, bytes: result.downloaded })
      } catch (error) {
        return downloadFailure(item, error)
      }
    }

    if (route.kind === 'installer') return finishInstaller(route, downloaded.installer)

    setPhase('verifying')
    const zips = []
    try {
      const prepared = await openPackages(route, downloaded, zips)
      if (!prepared.ok) {
        await closeAll(zips)
        removeFiles(Object.values(downloaded))
        failures[route.kind === 'full' ? 'full' : 'delta'] += 1
        record('verify-failed', { build: release.build, route: route.kind, code: prepared.code }, '更新包校验不通过，已删掉重下')
        return { next: true }
      }
      return await assembleAndStage(route, prepared, downloaded, signal, () => closeAll(zips))
    } finally {
      await closeAll(zips)
    }
  }

  async function closeAll(zips) {
    for (const zip of zips.splice(0)) await zip.close().catch(() => {})
  }

  function downloadFailure(item, error) {
    const code = error?.code ?? 'NETWORK'
    record('download-failed', { role: item.role, code, status: error?.status ?? null, retryable: error?.retryable === true })
    if (code === 'ABORTED') return { aborted: true }
    if (code === 'SIZE_MISMATCH' || code === 'HASH_MISMATCH') {
      failures[isFullRole(item.role) ? 'full' : 'delta'] += 1
      return { next: true }
    }
    if (error?.retryable === true || code === 'IO') {
      return { retryLater: true, error: { code, message: `${error?.message ?? '下载中断'}，稍后会自动重试` } }
    }
    // The link itself is unusable (dead, refused, not https): go another way.
    failures[isFullRole(item.role) ? 'fullDownload' : 'deltaDownload'] += 1
    return { next: true }
  }

  async function readSigned(zip, prefix) {
    const bytes = await zip.readEntry(`${prefix}${MANIFEST_FILE}`)
    const sig = (await zip.readEntry(`${prefix}${MANIFEST_SIG_FILE}`, { maxSize: 4096 })).toString('latin1')
    // Nothing in the package is trusted before its manifest verifies against the boot's built-in keys.
    if (!verifyManifestSignature(bytes, sig, boot.publicKeys)) return { ok: false, code: 'SIGNATURE' }
    return { ok: true, bytes, sig, manifest: parseManifest(bytes) }
  }

  function targetProblem(target, release) {
    if (target.build !== release.build) return 'BUILD'
    if (target.version !== release.version) return 'VERSION'
    if (target.runtime !== boot.runtime) return 'RUNTIME'
    if (target.platform !== 'win32') return 'PLATFORM'
    return null
  }

  async function openPackages(route, downloaded, zips) {
    const release = route.release
    try {
      const open = async file => {
        const zip = await openZipFile(file, { fs })
        zips.push(zip)
        return zip
      }
      if (route.kind === 'full') {
        const zip = await open(downloaded.full)
        const prefix = fullZipPrefix(release.build)
        const signed = await readSigned(zip, prefix)
        if (!signed.ok) return signed
        const problem = targetProblem(signed.manifest, release)
        if (problem) return { ok: false, code: problem }
        return { ok: true, target: signed.manifest, bytes: signed.bytes, sig: signed.sig, sources: [{ kind: 'full', zip, prefix, manifest: signed.manifest }] }
      }
      const deltaZip = await open(downloaded.delta)
      const signed = await readSigned(deltaZip, '')
      if (!signed.ok) return signed
      const problem = targetProblem(signed.manifest, release)
      if (problem) return { ok: false, code: problem }
      const info = JSON.parse((await deltaZip.readEntry('delta.json', { maxSize: 1024 * 1024 })).toString('utf8'))
      if (info?.product !== 'hermes' || info.build !== release.build || info.baseBuild !== release.delta.baseBuild) return { ok: false, code: 'DELTA_JSON' }
      const sources = [{ kind: 'delta', zip: deltaZip, manifest: signed.manifest }]
      if (route.kind === 'bridge') {
        const bridgeZip = await open(downloaded.bridge)
        const bridge = await readSigned(bridgeZip, '')
        if (!bridge.ok) return bridge
        if (bridge.manifest.build !== release.bridge.toBuild || bridge.manifest.runtime !== boot.runtime) return { ok: false, code: 'BRIDGE' }
        sources.push({ kind: 'bridge', zip: bridgeZip, manifest: bridge.manifest })
      }
      return { ok: true, target: signed.manifest, bytes: signed.bytes, sig: signed.sig, sources }
    } catch (error) {
      return { ok: false, code: error?.code ?? 'PACKAGE_INVALID' }
    }
  }

  async function existingBuildOk(dir, target, bytes) {
    try {
      if (!fs.readFileSync(path.join(dir, MANIFEST_FILE)).equals(bytes)) return false
      const result = await checkInstall(dir, target, { mode: 'full', fs })
      return result.ok
    } catch {
      return false
    }
  }

  async function assembleAndStage(route, prepared, downloaded, signal, closeZips) {
    const release = route.release
    const target = prepared.target
    const finalDir = path.join(appDir, String(release.build))
    setPhase('assembling')
    let fallbackToCopy = false
    let reused = false
    if (fs.existsSync(finalDir)) {
      // Left by an earlier run that stopped after assembling: keep it only if it is exactly the target.
      if (await existingBuildOk(finalDir, target, prepared.bytes)) {
        reused = true
        fallbackToCopy = releaseRecord(release.build)?.fallbackToCopy === true
      } else {
        const moved = await moveToTrash({ appDir, name: String(release.build), fs, now })
        if (!moved.ok) return { retryLater: true, error: { code: 'ASSEMBLE_FAILED', message: '旧的新版本目录清不掉，稍后再试' } }
      }
    }
    if (!reused) {
      const runningManifest = readRunningManifest({ root: boot.root, publicKeys: boot.publicKeys, fs })
      const current = runningManifest.ok ? { dir: boot.root, manifest: runningManifest.manifest } : null
      const plan = await planAssembly({ target, sources: prepared.sources, current, preferLocal: route.kind === 'full' })
      const summary = summarizePlan(plan)
      const writes = summary.bytes.delta + summary.bytes.bridge + summary.bytes.full
      const free = freeBytes(updateHome)
      if (free !== null && free < writes * 2 + SPACE_MARGIN_BYTES) {
        return { retryLater: true, error: { code: 'NO_SPACE', message: `磁盘剩余空间不够：需要约 ${formatBytes(writes * 2 + SPACE_MARGIN_BYTES)}，现在只有 ${formatBytes(free)}` } }
      }
      const totalBytes = target.totals.bytes
      const result = await assembleBuild({
        appDir, build: release.build, target, targetBytes: prepared.bytes, targetSig: prepared.sig, plan,
        sources: prepared.sources, current, fs, signal, keys: boot.publicKeys,
        onProgress: progress => setProgress(progress.phase === 'assemble' ? progress.bytes : totalBytes + progress.bytes, totalBytes * 2),
      })
      if (!result.ok) {
        const code = result.error?.code ?? 'UPDATE_ASSEMBLE_FAILED'
        record('assemble-failed', {
          build: release.build, route: route.kind, code, missing: result.missing.length, mismatched: result.mismatched.length, extra: result.extra.length,
        })
        if (code === 'ABORTED') return { aborted: true }
        if (['UPDATE_ASSEMBLE_MISSING', 'UPDATE_ASSEMBLE_MISMATCH', 'UPDATE_ASSEMBLE_VERIFY', 'UPDATE_SIGNATURE'].includes(code)) {
          // The packages cannot make this build here: a delta/bridge falls back to the full ZIP at once.
          if (route.kind === 'full') failures.full += 1
          else failures.delta = Math.max(failures.delta + 1, 2)
          return { next: true }
        }
        return { retryLater: true, error: { code: 'ASSEMBLE_FAILED', message: '新版本没能拼装完成，稍后再试' } }
      }
      fallbackToCopy = result.fallbackToCopy === true
      record('assembled', { build: release.build, route: route.kind, linked: result.linked, copied: result.copied, extracted: result.extracted, fallbackToCopy })
    }
    // The packages are not needed past this point; close them before they are deleted.
    await closeZips?.()

    setPhase('selfcheck')
    const check = await runSelfCheck({ root: finalDir, spawn, env, tempDir, fs, timers, platform, now, timeoutMs: selfcheckTimeoutMs, signal })
    const verdict = selfcheckVerdict(check)
    record('selfcheck', { build: release.build, ok: check.ok, code: check.code, verdict, exitCode: check.exitCode, durationMs: check.durationMs, output: check.output.slice(-1000) })
    if (disposed || signal.aborted) return { aborted: true }
    if (verdict === 'unfinished') {
      // Nothing known about the build: it is not skipped. The assembled folder and the packages stay, so the
      // next try (the usual backoff) only checks them again.
      const code = check.code === 'SELFCHECK_FAILED' ? 'SELFCHECK_TIMEOUT' : check.code
      return { retryLater: true, error: { code, message: SELFCHECK_UNFINISHED_TEXT[code] ?? SELFCHECK_UNFINISHED_TEXT.SELFCHECK_SPAWN } }
    }
    if (!check.ok) {
      try { boot.markBad(release.build, 'selfcheck') } catch { /* the boot logs its own failures */ }
      await moveToTrash({ appDir, name: String(release.build), fs, now })
      void cleanupTrash()
      removeFiles(Object.values(downloaded))
      record('selfcheck-failed', { build: release.build }, `新版本 ${release.version} 没通过自检，已跳过这个版本`)
      failPhase({ code: 'SELFCHECK_FAILED', message: `新版本 ${release.version} 没通过自检，已跳过这个版本` }, { available: null })
      return { done: true }
    }

    let staged
    try {
      staged = boot.stage(release.build)
    } catch {
      staged = { ok: false, reason: 'error' }
    }
    if (!staged?.ok) {
      const reason = staged?.reason ?? 'error'
      record('stage-refused', { build: release.build, reason })
      if (reason === 'bad') {
        skipBadBuild(route)
        return { done: true }
      }
      return { retryLater: true, error: { code: 'STAGE_FAILED', message: STAGE_TEXT[reason] ?? '新版本没能登记，下次检查时再试' } }
    }
    rememberRelease(release, { fallbackToCopy })
    removeFiles(Object.values(downloaded))
    const text = `新版本 ${release.version} 已准备好，下次启动生效`
    record('ready', { build: release.build, route: route.kind }, text)
    setPhase('ready', { ready: { version: release.version, build: release.build, kind: 'stage' }, available: availableOf(route), error: null })
    queueNotice('ready', text)
    return { done: true }
  }

  async function finishInstaller(route, downloaded) {
    const release = route.release
    const item = route.downloads[0]
    setPhase('verifying')
    const prepared = await prepareInstaller({
      downloaded, downloadsDir: files.downloads, size: item.size, sha256: item.sha256, build: release.build, sig: item.sig, publicKeys: boot.publicKeys, fs,
    })
    if (!prepared.ok) {
      record('installer-rejected', { build: release.build, code: prepared.code })
      if (prepared.code === 'INSTALLER_SIG') {
        // 验不过就不运行，只请作者手动下载（设计稿 §5.4）。
        record('manual', { build: release.build, reason: 'installer-signature' }, `安装器的签名验不过，没有运行。请手动下载安装 ${release.version}`)
        setPhase('manual', {
          manual: { version: release.version, url: release.installer.url },
          available: availableOf(route),
          error: { code: 'INSTALLER_SIG', message: '安装器的签名验不过，没有运行，请手动下载安装' },
        })
        return { done: true }
      }
      failures.full += 1
      return { next: true }
    }
    return installerDone(route, prepared.path)
  }

  function installerDone(route, file) {
    const release = route.release
    const item = route.downloads[0]
    installerReady = { path: file, build: release.build, version: release.version, size: item.size, sha256: item.sha256, sig: item.sig }
    // Only 立即重启 runs the installer (quitting does not): say so, and only once per build — a later
    // launch finds the verified installer again and just shows it on 关于.
    const text = `新版本 ${release.version} 已下载好，点「立即重启」安装`
    const first = serviceState().installerNoticed !== release.build
    record('ready', { build: release.build, route: 'installer', first }, first ? text : null)
    setPhase('ready', { ready: { version: release.version, build: release.build, kind: 'installer' }, available: availableOf(route), error: null })
    if (first) {
      saveServiceState({ installerNoticed: release.build })
      queueNotice('ready', text)
    }
    return { done: true }
  }

  // ── restart ──────────────────────────────────────────────────────────────

  async function tasks(action) {
    try {
      const answer = await engineTasks(action)
      return {
        active: answer?.active !== false,
        tasks: Array.isArray(answer?.tasks) ? answer.tasks.map(task => ({ kind: String(task?.kind ?? ''), count: Number(task?.count) || 0 })) : [],
      }
    } catch {
      // Could not tell: ask the author rather than cut off a running chapter.
      return { active: true, tasks: [] }
    }
  }

  /**
   * What a restart would interrupt right now.
   * @returns {Promise<{ active: boolean, tasks: { kind: string, count: number }[] }>}
   */
  async function inspectRestart() {
    if (!supported) return { active: false, tasks: [] }
    return tasks('inspect')
  }

  /**
   * Restart into the staged build, or quit and run the installer.
   * @param {{ confirmed?: boolean }} [options]  confirmed: the author agreed to interrupt running tasks
   * @returns {Promise<{ ok: boolean, code?: string, tasks?: object[] }>}
   */
  async function restart({ confirmed = false } = {}) {
    if (!supported || disposed) return { ok: false, code: 'UNSUPPORTED' }
    // What is ready decides, not the phase: a re-check ('checking') or a newer download keeps the
    // staged build (or the verified installer) ready, and 关于 keeps offering 立即重启 meanwhile.
    if (!view.ready) return { ok: false, code: 'NOT_READY' }
    if (restarting) return { ok: false, code: 'RESTARTING' }
    // Taken before the first await: a second call while this one waits on the engine is turned away
    // (two app.relaunch() calls would start two instances; two waiters, two installers).
    restarting = true
    let outcome
    try {
      outcome = await restartOnce(confirmed === true)
    } catch (error) {
      record('restart-failed', { message: error?.message ?? String(error) })
      outcome = { ok: false, code: 'RESTART_FAILED' }
    }
    // An accepted restart keeps the flag: the app is going down.
    if (!outcome.ok) restarting = false
    return outcome
  }

  async function restartOnce(confirmed) {
    const first = await tasks('inspect')
    if (first.active && confirmed !== true) return { ok: false, code: 'TASKS_ACTIVE', tasks: first.tasks }
    let unlocked = false
    const unlock = async () => {
      if (unlocked) return
      unlocked = true
      await tasks('unlock')
    }
    try {
      if (!view.ready) return { ok: false, code: 'NOT_READY' }
      await tasks('lock')
      const again = await tasks('inspect')
      // New work started between the question and the lock: ask again.
      if (again.active && (!first.active || taskCount(again.tasks) > taskCount(first.tasks))) {
        await unlock()
        return { ok: false, code: 'TASKS_CHANGED', tasks: again.tasks }
      }
      if (view.ready.kind === 'installer') {
        const ready = installerReady
        // The copy that runs lives outside the install folder and is checked again (installer.mjs).
        const copied = ready
          ? await copyInstallerForRun({
            file: ready.path, tempDir, build: ready.build, version: ready.version, size: ready.size, sha256: ready.sha256, sig: ready.sig, publicKeys: boot.publicKeys, fs,
          })
          : { ok: false, code: 'INSTALLER_MISSING' }
        if (!copied.ok) {
          await unlock()
          installerReady = null
          record('installer-rejected', { build: view.ready.build, code: copied.code }, '安装器文件有变动，没有运行，稍后重新下载')
          setPhase('error', { ready: null, error: { code: copied.code, message: '安装器文件有变动，没有运行，稍后重新下载' } })
          return { ok: false, code: copied.code }
        }
        const scheduled = await scheduleInstallerAfterExit({ installer: copied.path, pid, spawn, env, platform })
        if (!scheduled.ok) {
          await unlock()
          return { ok: false, code: 'RESTART_FAILED' }
        }
        record('restart', { kind: 'installer', build: ready.build }, `正在安装 ${ready.version}`)
        quit()
        return { ok: true }
      }
      if (bootState()?.pending?.build !== view.ready.build) {
        await unlock()
        setPhase('error', { ready: null, error: { code: 'NOT_READY', message: '待切换的新版本不见了，稍后重新检查' } })
        return { ok: false, code: 'NOT_READY' }
      }
      record('restart', { kind: 'stage', build: view.ready.build }, `重启以切换到 ${view.ready.version}`)
      relaunch()
      quit()
      return { ok: true }
    } catch (error) {
      record('restart-failed', { message: error?.message ?? String(error) })
      await unlock()
      return { ok: false, code: 'RESTART_FAILED' }
    }
  }

  // ── cleanup ──────────────────────────────────────────────────────────────

  function isHealthy() {
    if (boot.trial !== true) return true
    const state = bootState()
    return state?.active === build && state?.pending?.build !== build
  }

  // The state file the boot will read next start; unreadable means: do not move anything.
  function diskState() {
    try {
      return { ok: true, state: JSON.parse(fs.readFileSync(files.state, 'utf8')) }
    } catch (error) {
      return { ok: error?.code === 'ENOENT', state: null }
    }
  }

  // Once per process, as soon as the running build is confirmed healthy.
  function housekeeping() {
    if (!supported || disposed || housekept || running || repairing || !isHealthy()) return Promise.resolve()
    housekept = true
    housekeepingFlight = runHousekeeping()
      .catch(error => record('cleanup-failed', { message: error?.message ?? String(error) }))
      .finally(() => { housekeepingFlight = null })
    return housekeepingFlight
  }

  async function runHousekeeping() {
    const lock = takeLock()
    if (lock !== null) {
      try {
        const memory = bootState() ?? {}
        const disk = diskState()
        if (disk.ok) {
          const copyFallback = releaseRecord(build)?.fallbackToCopy === true
          const keep = new Set([build])
          for (const state of [memory, disk.state ?? {}]) {
            for (const value of [state.active, state.pending?.build, copyFallback ? null : state.previous]) {
              if (Number.isSafeInteger(value)) keep.add(value)
            }
          }
          const result = await moveOldBuilds({ appDirs: boot.appDirs ?? [appDir], keep, fs, now })
          if (result.moved.length > 0 || result.failed.length > 0) {
            record('cleanup', { moved: result.moved.map(item => item.name), failed: result.failed })
          }
        }
      } finally {
        lock.release()
      }
    }
    await cleanupTrash()
    await syncUninstallEntry()
  }

  async function syncUninstallEntry() {
    if (portable) return
    const remembered = serviceState()
    if (remembered.registryVersion === version) return
    const result = await updateUninstallEntry({ version, installRoot: boot.installRoot, portable, platform, fs, tempDir, ...(regRun ? { run: regRun } : {}) })
    record('uninstall-entry', { changed: result.changed, reason: result.reason ?? null, ok: result.ok })
    if (result.ok && result.reason !== 'no-key' && result.reason !== 'other-install') saveServiceState({ registryVersion: version })
  }

  /**
   * Empty the .trash folders file by file (locked files wait for the next start). Passes run one after another:
   * housekeeping can start (first check, launchHealthy) while the start-up sweep is still deleting, and two passes
   * over the same tree race each other's rmdir. A pass asked for during another one runs after it and picks up
   * whatever was moved into the trash meanwhile.
   * @returns {Promise<{ removed: number, skipped: number }>}
   */
  function cleanupTrash() {
    if (!supported) return Promise.resolve({ removed: 0, skipped: 0 })
    trashPending += 1
    const pass = trashPasses.then(async () => {
      const result = await deleteTrash({ appDirs: boot.appDirs ?? [appDir], fs })
      if (result.removed > 0 || result.skipped > 0) record('trash', result)
      return result
    }).finally(() => { trashPending -= 1 })
    trashPasses = pass.catch(() => {})
    return pass
  }

  async function startupSweep() {
    // Leftovers of a run killed half way: staging folders (only while no other run holds the lock) and stale downloads.
    const lock = takeLock()
    if (lock !== null) {
      try {
        await moveOldBuilds({ appDirs: [appDir], fs, now, builds: false })
        cleanDownloads({ dir: files.downloads, fs, now })
        for (const name of (() => { try { return fs.readdirSync(files.downloads) } catch { return [] } })()) {
          const match = /^installer-(\d+)\.exe$/u.exec(name)
          if (match && Number(match[1]) <= build) removeFiles([path.join(files.downloads, name)])
        }
      } finally {
        lock.release()
      }
    }
    await cleanupTrash()
    await housekeeping()
  }

  // ── integrity and self-repair ────────────────────────────────────────────

  /**
   * Check the running build against its signed manifest.
   * @param {{ mode?: 'quick' | 'full' }} [options]
   * @returns {Promise<{ ok: boolean, mode: string, checked: number, missing: string[], wrong: string[], extra: string[], asarBad: boolean, code?: string, at: number }>}
   */
  async function integrity({ mode = 'quick' } = {}) {
    const kind = mode === 'full' ? 'full' : 'quick'
    if (!supported) return { ok: true, mode: kind, checked: 0, missing: [], wrong: [], extra: [], asarBad: false, at: now() }
    const manifest = readRunningManifest({ root: boot.root, publicKeys: boot.publicKeys, fs })
    let result
    if (!manifest.ok) result = { ok: false, mode: kind, checked: 0, missing: [], wrong: [], extra: [], asarBad: false, code: manifest.code }
    else result = await checkRunning({ root: boot.root, manifest: manifest.manifest, mode: kind, fs })
    lastIntegrity = { ...result, at: now() }
    const broken = result.missing.length + result.wrong.length
    saveServiceState(kind === 'full' ? { lastFullCheckAt: now() } : { lastQuickCheckAt: now() })
    record('integrity', { mode: kind, ok: result.ok, missing: result.missing.length, wrong: result.wrong.length, extra: result.extra.length, code: result.code ?? null },
      result.ok ? null : result.code ? '程序清单读不了，完整性检查没做成' : `完整性检查发现 ${broken} 个程序文件有问题`)
    return clone(lastIntegrity)
  }

  /**
   * Fetch missing or damaged files of the running build again (design §6.2).
   * @param {{ notify?: boolean }} [options]  notify: leave a 'repaired' notice for the top banner (default
   *   true; 自检 reports the result itself). Joining a repair already running keeps that one's setting.
   * @returns {Promise<{ ok: boolean, repaired: string[], failed: { p: string, code: string }[], reinstall: boolean, code?: string, message: string }>}
   */
  function repair({ notify = true } = {}) {
    if (!supported) return Promise.resolve({ ok: false, repaired: [], failed: [], reinstall: false, code: 'UNSUPPORTED', message: UNSUPPORTED_TEXT[reasonCode] })
    if (repairing) return repairing
    if (running) return Promise.resolve({ ok: false, repaired: [], failed: [], reinstall: false, code: 'BUSY', message: '正在更新，更新完再修复' })
    repairing = (async () => {
      try {
        return await runRepair(notify !== false)
      } finally {
        repairing = null
      }
    })()
    return repairing
  }

  async function runRepair(notify) {
    const manifest = readRunningManifest({ root: boot.root, publicKeys: boot.publicKeys, fs })
    if (!manifest.ok) {
      return { ok: false, repaired: [], failed: [], reinstall: true, code: manifest.code, message: '程序清单读不了，请重新安装 WriterX Hermes' }
    }
    const check = lastIntegrity && lastIntegrity.ok === false && !lastIntegrity.code
      ? lastIntegrity
      : await checkRunning({ root: boot.root, manifest: manifest.manifest, mode: 'full', fs })
    const broken = [...check.missing, ...check.wrong]
    if (broken.length === 0) {
      lastIntegrity = { ...check, at: now() }
      return { ok: true, repaired: [], failed: [], reinstall: false, message: '没有需要修复的文件' }
    }
    const recordEntry = releaseRecord(build)
    const fromHub = lastReply && [lastReply.stable, lastReply.beta].find(release => release?.build === build)
    const release = recordEntry?.release ?? fromHub ?? null
    const lock = takeLock()
    if (lock === null) return { ok: false, repaired: [], failed: [], reinstall: false, code: 'UPDATE_RUNNING', message: '另一个更新正在进行，稍后再试' }
    let result
    try {
      result = await repairRunning({
        root: boot.root, build, manifest: manifest.manifest, manifestBytes: manifest.bytes, files: broken, release,
        fetchImpl, downloadsDir: files.downloads, fs, allowLoopbackHttp, signal: lifetime.signal,
      })
    } finally {
      lock.release()
    }
    if (lifetime.signal.aborted) {
      // The app is going down: the next start checks again (no history line about a repair that was cut off).
      record('repair-cancelled', { repaired: result.repaired.length })
      return { ok: false, repaired: result.repaired, failed: result.failed, reinstall: false, code: 'ABORTED', message: '已取消' }
    }
    const failedSet = new Set(result.failed.map(item => item.p))
    lastIntegrity = {
      ...check,
      ok: result.failed.length === 0,
      missing: check.missing.filter(p => failedSet.has(p)),
      wrong: check.wrong.filter(p => failedSet.has(p)),
      at: now(),
    }
    let message
    if (result.ok) message = `已修复 ${result.repaired.length} 个程序文件`
    else if (result.failed.some(item => item.p === 'app.asar')) message = '主程序文件损坏，请重新安装 WriterX Hermes'
    else if (result.code === 'NO_RELEASE') message = '找不到这个版本的安装包信息，连上网后再试，或重新安装 WriterX Hermes'
    else if (result.reinstall) message = '修复用的安装包已失效，请重新安装 WriterX Hermes'
    else message = `有 ${result.failed.length} 个程序文件没能修复${result.repaired.length ? `（已修复 ${result.repaired.length} 个）` : ''}，重启后再试`
    record('repair', { ok: result.ok, repaired: result.repaired.length, failed: result.failed.slice(0, 20), sources: result.sources, code: result.code ?? null }, message)
    if (notify && result.ok && result.repaired.length > 0) queueNotice('repaired', message)
    // The history on 关于 shows the line now, not with the next push.
    else publish(false)
    return { ok: result.ok, repaired: result.repaired, failed: result.failed, reinstall: result.reinstall, ...(result.code ? { code: result.code } : {}), message }
  }

  function backgroundIntegrity(mode) {
    if (!supported || disposed) return Promise.resolve()
    if (running || repairing || integrityFlight) {
      // Never compete with an update run; look again a little later.
      quickTimer = timers.setTimeout(() => { quickTimer = null; void backgroundIntegrity(mode) }, 10 * 60_000)
      return Promise.resolve()
    }
    integrityFlight = (async () => {
      const result = await integrity({ mode })
      // Missing or damaged files (not app.asar, not an unreadable manifest): fetch them again (design §6.1 E).
      if (!disposed && !result.ok && !result.code && (result.missing.length + result.wrong.length) < 0 && !result.asarBad) await repair()
    })()
      .catch(error => record('integrity-failed', { message: error?.message ?? String(error) }))
      .finally(() => { integrityFlight = null })
    return integrityFlight
  }

  async function maybeWeeklyFullCheck() {
    if (!supported || disposed || running || repairing) return
    const last = Number(serviceState().lastFullCheckAt) || 0
    if (now() - last < FULL_CHECK_INTERVAL_MS) return
    await backgroundIntegrity('full')
  }

  /**
   * The background quick integrity check of this start (damaged files are fetched again), then the
   * weekly full one when due. Once per process: the start-up timer or the caller, whichever comes first.
   * @returns {Promise<void>}
   */
  function quickCheck() {
    if (!supported || disposed || !started || quickChecked) return Promise.resolve()
    quickChecked = true
    if (quickTimer !== null) {
      timers.clearTimeout(quickTimer)
      quickTimer = null
    }
    return backgroundIntegrity('quick').then(() => maybeWeeklyFullCheck())
  }

  // ── 自检 and diagnostics ─────────────────────────────────────────────────

  /**
   * The one-click self-check: full integrity (missing or damaged files are fetched again right away,
   * design §6.1 E), the update folder, disk space, the Hub and the download link.
   * @returns {Promise<{ ok: boolean, summary: string, problems: { code: string, text: string }[], repairable: boolean, repaired: number }>}
   */
  async function selfCheck() {
    if (!supported) return { ok: true, summary: UNSUPPORTED_TEXT[reasonCode], problems: [], repairable: false, repaired: 0 }
    const problems = []
    const check = await integrity({ mode: 'full' })
    if (check.code) problems.push({ code: check.code, text: '程序清单读不了或签名验不过，请重新安装 WriterX Hermes' })
    if (check.asarBad) problems.push({ code: 'ASAR_BAD', text: '主程序文件损坏，请重新安装 WriterX Hermes' })
    let repaired = 0
    let stillBroken = { missing: check.missing.length, wrong: check.wrong.length }
    if ((check.missing.length + check.wrong.length) > 0 && !check.asarBad && !check.code) {
      // The same repair as after the background quick check; this page reports it, so no banner as well.
      const fixed = await repair({ notify: false })
      repaired = fixed.repaired?.length ?? 0
      const left = new Set((fixed.failed ?? []).map(item => item.p))
      if (fixed.code === 'BUSY' || fixed.code === 'UPDATE_RUNNING') {
        // An update holds the folder right now: the files stay listed below and can be repaired after it.
        problems.push({ code: 'REPAIR_LATER', text: '正在更新，缺的或坏的程序文件等更新完再修复' })
      } else {
        stillBroken = { missing: check.missing.filter(p => left.has(p)).length, wrong: check.wrong.filter(p => left.has(p)).length }
        if (!fixed.ok && stillBroken.missing + stillBroken.wrong > 0) problems.push({ code: 'REPAIR_FAILED', text: fixed.message })
      }
    }
    if (stillBroken.missing > 0) problems.push({ code: 'FILES_MISSING', text: `有 ${stillBroken.missing} 个程序文件缺失，常见原因是被杀毒软件隔离` })
    if (stillBroken.wrong > 0) problems.push({ code: 'FILES_WRONG', text: `有 ${stillBroken.wrong} 个程序文件内容不对` })
    const writable = canWrite(updateDir)
    if (!writable) problems.push({ code: 'NOT_WRITABLE', text: '更新目录不能写入，自动更新用不了。建议把 WriterX Hermes 装到用户目录下' })
    const free = freeBytes(updateHome)
    if (free !== null && free < LOW_SPACE_BYTES) problems.push({ code: 'LOW_SPACE', text: `磁盘剩余空间只有 ${formatBytes(free)}，新版本可能装不下` })
    let hubReachable = false
    try {
      lastReply = parseUpdatesReply(await hubUpdates(channel), { allowLoopbackHttp })
      hubReachable = true
    } catch {
      problems.push({ code: 'HUB_UNREACHABLE', text: '连不上更新服务器' })
    }
    let linkReachable = null
    const release = releaseRecord(build)?.release ?? [lastReply?.stable, lastReply?.beta].find(item => item?.build === build) ?? null
    if (release) {
      const probe = await probeRange({ url: release.full.url, size: release.full.size, fetchImpl, allowLoopbackHttp, signal: lifetime.signal })
      linkReachable = probe.ok
      if (!probe.ok) problems.push({ code: 'LINK_UNREACHABLE', text: probe.code === 'LINK_DEAD' ? '修复用的安装包外链已失效' : '连不上安装包外链' })
    }
    lastEnv = { freeBytes: free ?? undefined, writable, hubReachable, linkReachable: linkReachable ?? undefined }
    const ok = problems.length === 0
    // Still worth a repair later: files left broken that a repair could fetch (not app.asar, not the manifest).
    const repairable = (stillBroken.missing + stillBroken.wrong) > 0 && !check.asarBad && !check.code
    const fixedText = repaired > 0 ? `已修复 ${repaired} 个程序文件` : ''
    const summary = ok
      ? (fixedText === '' ? '一切正常' : `${fixedText}，其余一切正常`)
      : `发现 ${problems.length} 个问题${fixedText === '' ? '' : `（${fixedText}）`}`
    record('self-check', { ok, repaired, problems: problems.map(item => item.code) }, ok ? (fixedText === '' ? '自检通过' : `自检通过，${fixedText}`) : `自检发现 ${problems.length} 个问题`)
    publish(false)
    return clone({ ok, summary, problems, repairable, repaired })
  }

  /**
   * The plain-text report for support (no book text, no user name).
   * @returns {string}
   */
  function diagnostics() {
    const integrityView = lastIntegrity ? {
      ok: lastIntegrity.ok, checked: lastIntegrity.checked, missing: lastIntegrity.missing, mismatched: lastIntegrity.wrong,
      extra: lastIntegrity.extra, ...(lastIntegrity.code ? { error: { code: lastIntegrity.code } } : {}),
    } : null
    return buildDiagnosticsReport({
      version,
      build: build ?? undefined,
      channel,
      runtime: boot?.runtime,
      installKind: reasonCode === 'dev' ? 'dev' : portable ? 'portable' : 'installer',
      state: supported ? bootState() : null,
      checkInstall: integrityView,
      journalTail: (() => { try { return theJournal?.tail?.(50) ?? [] } catch { return [] } })(),
      env: lastEnv,
    })
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /** Start timers and background work. Safe to call once; later calls do nothing. */
  function start() {
    if (!supported || started || disposed) return
    started = true
    channel = readSettingsSafe().channel
    seedHistory()

    let rollback = null
    try { rollback = boot.rollback ?? null } catch { rollback = null }
    if (rollback && rollback.seen !== true) {
      sessionRollback = { from: rollback.from ?? null, to: rollback.to ?? null, reason: String(rollback.reason ?? ''), at: rollback.at ?? null }
      queueNotice('rolled-back', `新版本启动失败，已回到 ${version}`)
      // The boot's own journal line already puts this in the history; this one is for support only.
      record('rolled-back', { from: sessionRollback.from, to: sessionRollback.to, reason: sessionRollback.reason })
    }

    const remembered = serviceState()
    if (remembered.lastRunningBuild !== build) {
      const known = Number.isSafeInteger(remembered.lastRunningBuild)
      if (known && remembered.lastRunningBuild < build) {
        record('switched', { from: remembered.lastRunningBuild, to: build }, `已更新到 ${version}`)
      }
      // The top banner says so once, with 去看看 to 关于 and its notes: after an update, and on the first
      // run over a profile from a version without the updater (1.0.x, installed over). A fresh install
      // and a rollback (an older build) say nothing here.
      if (known ? remembered.lastRunningBuild < build : existingProfile) queueNotice('updated', `已更新到 ${version}`)
      saveServiceState({ lastRunningBuild: build })
    }
    // Below the minimum the last check reported: 关于 and the 必须更新 dialog say it from the start.
    const minimum = knownMinimum()
    if (minimum !== null) view = { ...view, minimum }
    else if (remembered.minimum) saveServiceState({ minimum: null })

    // Staged in an earlier session and not launched yet: still ready for the next start.
    const pending = stagedPending()
    if (pending !== null) {
      let pendingVersion = releaseRecord(pending)?.version
      if (!pendingVersion) {
        const head = readRunningManifest({ root: path.join(appDir, String(pending)), publicKeys: boot.publicKeys, fs })
        pendingVersion = head.ok ? head.manifest.version : ''
      }
      view = { ...view, phase: 'ready', ready: { version: pendingVersion, build: pending, kind: 'stage' } }
    }

    const override = Number.parseInt(String(env?.WRITERX_UPDATE_CHECK_DELAY_MS ?? ''), 10)
    scheduleCheck(Number.isSafeInteger(override) && override >= 0 ? override : FIRST_CHECK_DELAY_MS)
    if (quickCheckDelayMs !== null) {
      quickTimer = timers.setTimeout(() => {
        quickTimer = null
        void quickCheck()
      }, quickCheckDelayMs)
    }
    sweeping = startupSweep()
      .catch(error => record('sweep-failed', { message: error?.message ?? String(error) }))
      .finally(() => { sweeping = null })
    publish(true)
  }

  /**
   * Stop timers, cancel a running download, assembly or self-check and a self-repair, drop listeners. What
   * they hold (update.lock) is let go as they stop, and at process exit at the latest (lock.mjs).
   */
  function dispose() {
    if (disposed) return
    disposed = true
    for (const timer of [checkTimer, quickTimer, emitTimer]) if (timer !== null) timers.clearTimeout(timer)
    checkTimer = quickTimer = emitTimer = null
    currentAbort?.abort()
    lifetime.abort()
    listeners.clear()
  }

  return {
    start,
    dispose,
    /** @returns {UpdateSnapshot} */
    snapshot,
    /**
     * @param {(snapshot: UpdateSnapshot) => void} callback
     * @returns {() => void} unsubscribe
     */
    onChange(callback) {
      if (typeof callback !== 'function' || disposed) return () => {}
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
    check,
    /**
     * Switch between stable and beta (「参与测试版」) and check again.
     * @param {'stable' | 'beta'} next
     * @returns {UpdateSnapshot}
     */
    setChannel(next) {
      if (!supported || disposed || (next !== 'stable' && next !== 'beta') || next === channel) return snapshot()
      try {
        settings = updateSettings(files.settings, { channel: next }, fs)
      } catch (error) {
        record('settings-failed', { code: error?.code ?? null })
        return snapshot()
      }
      channel = settings.channel
      failures = freshFailures()
      record('channel', { channel }, channel === 'beta' ? '已参与测试版' : '已退出测试版')
      publish(true)
      // A check already on the wire asked with the old channel: ask again once it is back.
      if (checkFlight) void checkFlight.then(() => check({ manual: true }))
      else void check({ manual: true })
      return snapshot()
    },
    inspectRestart,
    restart,
    selfCheck,
    diagnostics,
    /**
     * Notices for the top Toast, each handed out once ('updated' | 'ready' | 'rolled-back' | 'repaired').
     * main.js calls this only after the opening animation is gone.
     * @returns {{ kind: 'updated' | 'ready' | 'rolled-back' | 'repaired', text: string }[]}
     */
    takeNotices() {
      if (!supported) return []
      const out = notices.splice(0)
      if (out.some(item => item.kind === 'rolled-back')) {
        try { boot.rollbackSeen() } catch { /* shown anyway; the boot logs its own failures */ }
      }
      // The count in the snapshot goes back to none.
      if (out.length > 0) publish(true)
      return out
    },
    /**
     * main.js told the boot this launch is healthy (the workbench painted). A trial launch that kept a
     * new version waiting may update now, and the builds it replaced can be cleaned up.
     * @returns {Promise<void>}
     */
    async launchHealthy() {
      if (!supported || disposed || !started || !isHealthy()) return
      if (deferredRun?.kind === 'trial') await resumeDeferred()
      void housekeeping()
    },
    cleanupTrash,
    integrity,
    quickCheck,
    repair,
    /**
     * Resolves once nothing runs in the background (check, download/assembly, repair, start-up sweep, trash passes).
     * For tests and for an orderly shutdown; it does not start anything.
     * @returns {Promise<void>}
     */
    async whenIdle() {
      for (let round = 0; round < 50; round++) {
        const busy = [checkFlight, running, repairing, sweeping, housekeepingFlight, integrityFlight, deferredFlight, trashPending > 0 ? trashPasses : null].filter(Boolean)
        if (busy.length === 0) return
        await Promise.allSettled(busy)
      }
    },
  }
}
