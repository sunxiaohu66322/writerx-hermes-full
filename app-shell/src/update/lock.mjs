/**
 * update\update.lock: { pid, startedAt, launch } while an update run, a self-repair or a cleanup works in
 * update\ and app\. The app's single-instance lock is the main guard; this one covers two installs sharing
 * an updateHome and a relaunch racing the old process.
 *
 * Whether the holder is still at work is told by the file, not by its PID alone: Windows soon hands a dead
 * process's PID to another one, and any live process with that PID used to count as the holder for up to
 * 24 hours (另一个更新正在进行 on every try). The holder touches the file every LOCK_HEARTBEAT_MS while it
 * holds it; a lock nobody touched for LOCK_STALE_MS is taken over, and one whose PID is gone at once. A
 * process that exits lets go of what it holds on the way out; one that is killed leaves a lock that goes
 * stale within LOCK_STALE_MS.
 */
import { randomUUID } from 'node:crypto'
import nodeFs from 'node:fs'
import path from 'node:path'

// A lock we cannot parse may be mid-write by another process; give it a moment.
const UNREADABLE_GRACE_MS = 10_000
/** How often a held lock is touched. */
export const LOCK_HEARTBEAT_MS = 10_000
/**
 * A lock untouched this long has no holder any more. Well above the longest stretch the holder's event loop
 * stays busy (hard-linking a whole build takes a few seconds).
 */
export const LOCK_STALE_MS = 60_000
// This launch: a lock that carries it and is not in `held` is a leftover of this very process.
const LAUNCH = randomUUID()

/** Locks held by this process (key → handle), so a second acquire here is refused, not "taken over". */
const held = new Map()
let exitHooked = false

function lockKey(file) {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Let go of every lock this process holds, synchronously. Runs on 'exit'; Electron's app.exit() ends the
 * process without that event, so the shell calls this itself before it.
 */
export function releaseHeldLocks() {
  for (const handle of [...held.values()]) handle.release()
}

/**
 * Whether a process with this PID exists. EPERM means it exists but belongs
 * to someone else, which still counts as alive.
 * @param {number} pid
 * @returns {boolean}
 */
export function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function readLock(fs, file) {
  let text
  let mtimeMs = 0
  try {
    text = fs.readFileSync(file, 'utf8')
    mtimeMs = fs.statSync(file).mtimeMs
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  let owner = null
  try {
    const parsed = JSON.parse(text)
    if (Number.isInteger(parsed?.pid) && parsed.pid > 0) owner = { pid: parsed.pid, startedAt: parsed.startedAt, launch: parsed.launch }
  } catch { /* unreadable: judged by age below */ }
  return { text, owner, mtimeMs }
}

function createExclusive(fs, file, text) {
  const fd = fs.openSync(file, 'wx')
  try {
    fs.writeFileSync(fd, text, 'utf8')
    fs.closeSync(fd)
  } catch (error) {
    try { fs.closeSync(fd) } catch { /* already failing */ }
    try { fs.rmSync(file, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

/**
 * Take the update lock, or return null while another holder keeps it fresh.
 * Taken over: a lock left by this launch, by a dead PID, by this PID in an earlier process, one nobody
 * touched for `staleMs`, and an unreadable one older than 10 s.
 * Unexpected IO errors (read-only folder…) are thrown, so callers can tell them
 * apart from "another update is running".
 * @param {string} file  `<updateHome>\update\update.lock`
 * @param {{ fs?: typeof import('node:fs'), pid?: number, isAlive?: (pid: number) => boolean, now?: () => number,
 *   staleMs?: number, heartbeatMs?: number }} [options]
 * @returns {{ release(): void } | null}
 */
export function acquireUpdateLock(file, {
  fs = nodeFs, pid = process.pid, isAlive = processIsAlive, now = Date.now, staleMs = LOCK_STALE_MS, heartbeatMs = LOCK_HEARTBEAT_MS,
} = {}) {
  const key = lockKey(file)
  if (held.has(key)) return null
  fs.mkdirSync(path.dirname(file), { recursive: true })

  const isStale = existing => {
    const age = now() - existing.mtimeMs
    if (!existing.owner) return age > UNREADABLE_GRACE_MS
    if (existing.owner.launch === LAUNCH) return true
    // Same PID, another launch: the process that wrote it is gone (this one has its PID now).
    if (existing.owner.pid === pid) return true
    let alive = true
    try { alive = isAlive(existing.owner.pid) !== false } catch { alive = true }
    if (!alive) return true
    // A live PID may be someone else's by now: only a holder that keeps touching the file is still there.
    return age > staleMs
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const text = JSON.stringify({ pid, startedAt: new Date(now()).toISOString(), launch: LAUNCH }) + '\n'
    try {
      createExclusive(fs, file, text)
      const handle = makeHandle(fs, file, key, text, { now, heartbeatMs })
      held.set(key, handle)
      if (!exitHooked) {
        exitHooked = true
        // A run cut off by the exit never reaches its finally: the exit must not strand its lock.
        process.on('exit', releaseHeldLocks)
      }
      return handle
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    const existing = readLock(fs, file)
    if (existing === null) continue // released between our create and read
    if (!isStale(existing)) return null
    // Re-read right before removing so we do not delete a lock another
    // process has just put in place of the stale one.
    const again = readLock(fs, file)
    if (again !== null && (again.text !== existing.text || again.mtimeMs !== existing.mtimeMs)) return null
    try {
      fs.unlinkSync(file)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return null
}

function makeHandle(fs, file, key, text, { now, heartbeatMs }) {
  let released = false
  // Touch the file while it is ours; one somebody took over (after we could not touch it for a minute) is left alone.
  const beat = setInterval(() => {
    try {
      if (fs.readFileSync(file, 'utf8') !== text) {
        clearInterval(beat)
        return
      }
      const at = new Date(now())
      fs.utimesSync(file, at, at)
    } catch { /* the next beat tries again */ }
  }, heartbeatMs)
  beat.unref?.()
  return {
    /** Idempotent; only removes the file while it is still ours. Never throws. */
    release() {
      if (released) return
      released = true
      clearInterval(beat)
      held.delete(key)
      try {
        if (fs.readFileSync(file, 'utf8') === text) fs.unlinkSync(file)
      } catch { /* already gone or taken over */ }
    },
  }
}
