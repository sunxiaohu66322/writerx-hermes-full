/**
 * Old builds, leftovers and the trash (implementation spec §7「清理」).
 *
 * Why rename first and delete later (measured on Electron 33's Node 20.18.3):
 * while the new build's node.exe runs, the old directory's hard-linked twin
 * of that same file cannot be deleted (EPERM), but the old directory CAN be
 * renamed, and everything deletes cleanly once the program has exited. So:
 * - once the running build is healthy, every build directory other than the
 *   running / active / previous / pending ones is renamed into
 *   <appDir>\.trash\<build>-<timestamp> (previous too on volumes where
 *   hard-linking fell back to copying, so only one full copy is kept);
 * - the trash is emptied file by file in the background at every start,
 *   skipping whatever is still locked; the next start tries again.
 *
 * Nothing here follows a link: a symlink or junction is removed as a link.
 * All file operations use the injected fs (original-fs inside Electron, where
 * the patched fs would treat every app.asar as a folder). Nothing throws.
 */
import nodeFs from 'node:fs'
import path from 'node:path'
import { STAGING_SUFFIX, TRASH_DIR } from './assemble.mjs'

const BUILD_DIR_RE = /^[1-9]\d{0,9}$/u
const STAGING_RE = /^[1-9]\d{0,9}\.staging$/u
const RENAME_RETRY_MS = [50, 100, 200, 400]
const DOWNLOAD_RE = /^(?:[0-9a-f]{64}\.(?:part|zip)|installer-[1-9]\d{0,9}\.exe)$/u
/** Downloads older than this are not worth resuming. */
export const DOWNLOAD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// node:fs is only a safe default outside Electron; there, the patched fs would treat app.asar as a folder.
function resolveFs(fs) {
  if (fs) return fs
  if (process.versions.electron) throw new TypeError('Inject original-fs as `fs` when running inside Electron')
  return nodeFs
}
const yieldToLoop = () => new Promise(resolve => setImmediate(resolve))

function lstat(fs, file) {
  try {
    return fs.lstatSync(file)
  } catch {
    return null
  }
}

function readDir(fs, dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

async function renameWithRetry(fs, from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to)
      return null
    } catch (error) {
      const transient = error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY'
      if (!transient || attempt >= RENAME_RETRY_MS.length) return error?.code ?? 'EIO'
      await sleep(RENAME_RETRY_MS[attempt])
    }
  }
}

/**
 * Rename one directory into <appDir>\.trash\<name>-<timestamp>. Never throws.
 * @param {{ appDir: string, name: string, fs?: typeof import('node:fs'), now?: () => number }} input
 * @returns {Promise<{ ok: boolean, to?: string, code?: string }>}
 */
export async function moveToTrash({ appDir, name, fs: injected, now = Date.now }) {
  const fs = resolveFs(injected)
  const from = path.join(appDir, name)
  const trash = path.join(appDir, TRASH_DIR)
  const trashStat = lstat(fs, trash)
  // A link in place of .trash would send the old build somewhere else entirely.
  if (trashStat && (trashStat.isSymbolicLink() || !trashStat.isDirectory())) return { ok: false, code: 'TRASH_NOT_DIR' }
  try {
    fs.mkdirSync(trash, { recursive: true })
  } catch (error) {
    return { ok: false, code: error?.code ?? 'EIO' }
  }
  let to = path.join(trash, `${name}-${now()}`)
  for (let n = 1; lstat(fs, to) !== null; n++) to = path.join(trash, `${name}-${now()}-${n}`)
  const code = await renameWithRetry(fs, from, to)
  return code === null ? { ok: true, to } : { ok: false, code }
}

/**
 * Rename every build directory not in `keep` (and every stale `<n>.staging`)
 * into the trash, in each of `appDirs`. A folder that cannot be renamed (in
 * use, a read-only Program Files install) is skipped and reported.
 * Only call this while no update run can be assembling into these folders.
 * @param {{ appDirs: string[], keep?: Iterable<number>, fs?: typeof import('node:fs'), now?: () => number, staging?: boolean, builds?: boolean }} input
 *   staging: also move `<n>.staging` folders (default true); builds: move build folders (default true;
 *   false only sweeps staging leftovers)
 * @returns {Promise<{ moved: { name: string, to: string }[], failed: { name: string, code: string }[] }>}
 */
export async function moveOldBuilds({ appDirs, keep = [], fs: injected, now = Date.now, staging = true, builds = true }) {
  const fs = resolveFs(injected)
  const keepSet = new Set([...keep].filter(Number.isSafeInteger))
  const moved = []
  const failed = []
  for (const appDir of new Set(appDirs ?? [])) {
    for (const entry of readDir(fs, appDir)) {
      const name = entry.name
      const isBuild = builds && BUILD_DIR_RE.test(name)
      const isStaging = staging && STAGING_RE.test(name)
      if (!isBuild && !isStaging) continue
      if (isBuild && keepSet.has(Number(name))) continue
      const result = await moveToTrash({ appDir, name, fs, now })
      if (result.ok) moved.push({ name, to: result.to })
      else failed.push({ name, code: result.code })
    }
  }
  return { moved, failed }
}

/**
 * Delete everything under <appDir>\.trash, file by file, depth first, in
 * small batches. Locked files (EPERM/EBUSY/EACCES) are skipped and left for
 * the next start; links are removed as links. Never throws.
 * @param {{ appDirs: string[], fs?: typeof import('node:fs'), batch?: number, signal?: AbortSignal, pause?: () => Promise<void> }} input
 * @returns {Promise<{ removed: number, skipped: number }>}
 */
export async function deleteTrash({ appDirs, fs: injected, batch = 32, signal, pause = yieldToLoop }) {
  const fs = resolveFs(injected)
  let removed = 0
  let skipped = 0
  let ops = 0
  const tick = async () => {
    if (++ops % batch === 0) await pause()
  }
  const removeLink = file => {
    try {
      fs.unlinkSync(file)
    } catch {
      // A directory junction may need rmdir instead; it still only removes the link.
      fs.rmdirSync(file)
    }
  }
  const visit = async dir => {
    for (const entry of readDir(fs, dir)) {
      if (signal?.aborted) return
      const file = path.join(dir, entry.name)
      const stat = lstat(fs, file)
      if (stat === null) continue
      try {
        if (stat.isSymbolicLink()) removeLink(file)
        else if (stat.isDirectory()) {
          await visit(file)
          fs.rmdirSync(file)
        } else fs.unlinkSync(file)
        removed++
      } catch (error) {
        // EPERM / EBUSY / EACCES (in use), ENOTEMPTY (a locked child was kept), or anything else: best effort.
        if (error?.code !== 'ENOENT') skipped++
      }
      await tick()
    }
  }
  for (const appDir of new Set(appDirs ?? [])) {
    const trash = path.join(appDir, TRASH_DIR)
    const stat = lstat(fs, trash)
    if (stat === null) continue
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      // Never descend through a link: remove the link itself.
      try {
        if (stat.isSymbolicLink()) removeLink(trash)
        removed++
      } catch {
        skipped++
      }
      continue
    }
    await visit(trash)
  }
  return { removed, skipped }
}

/**
 * Tidy update\downloads: drop names this updater never writes and packages
 * older than `maxAgeMs`; with `all`, drop every package (nothing to resume
 * toward, e.g. the check said "latest"). `keep` names are never removed.
 * @param {{ dir: string, fs?: typeof import('node:fs'), now?: () => number, maxAgeMs?: number, all?: boolean, keep?: Iterable<string> }} input
 * @returns {{ removed: string[] }}
 */
export function cleanDownloads({ dir, fs: injected, now = Date.now, maxAgeMs = DOWNLOAD_MAX_AGE_MS, all = false, keep = [] }) {
  const fs = resolveFs(injected)
  const keepSet = new Set(keep)
  const removed = []
  for (const entry of readDir(fs, dir)) {
    const name = entry.name
    if (keepSet.has(name)) continue
    const file = path.join(dir, name)
    const stat = lstat(fs, file)
    if (stat === null) continue
    const known = DOWNLOAD_RE.test(name) && stat.isFile()
    const old = now() - stat.mtimeMs > maxAgeMs
    if (known && !all && !old) continue
    try {
      if (stat.isSymbolicLink() || !stat.isDirectory()) fs.rmSync(file, { force: true })
      else fs.rmSync(file, { recursive: true, force: true })
      removed.push(name)
    } catch { /* locked: next time */ }
  }
  return { removed }
}

/** Exposed for the service: is this a build directory name? */
export function isBuildDirName(name) {
  return BUILD_DIR_RE.test(name)
}

export { STAGING_SUFFIX, TRASH_DIR }
