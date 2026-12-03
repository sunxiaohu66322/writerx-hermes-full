/**
 * The shell's half of the engine's 「任务检查」 endpoint (implementation spec §8):
 * POST http://127.0.0.1:<port>/writerx-entitlements/internal/update-tasks with
 * the launch-only bridge token as a Bearer credential and { action }.
 *
 * Callers never get an exception from here, only an answer:
 * - engine not running (port ≤ 0, signed out) → no tasks;
 * - any transport or protocol failure → `active: true` with an `error` code,
 *   because "we could not tell" must lead to asking the author, never to
 *   silently killing a running chapter.
 *
 * Shaped after plaza-install.mjs: short timeout, redirect:'error', no Origin
 * header (the engine's privateRequest refuses one).
 */

export const UPDATE_TASKS_PATH = '/writerx-entitlements/internal/update-tasks'
export const UPDATE_TASK_ACTIONS = Object.freeze(['inspect', 'lock', 'unlock'])
const DEFAULT_TIMEOUT_MS = 5000
// The engine accepts any kind a plugin reports (agent, job, request, decompose, style-distill, …);
// keep anything that reads as a short identifier, drop what could not be shown as one.
const KIND_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/u
const MAX_TASK_KINDS = 20

/**
 * @typedef {{ kind: string, count: number }} EngineTask
 * @typedef {{ active: boolean, tasks: EngineTask[], running: boolean, error?: string }} EngineTasksResult
 *   running: whether an engine answered (false when it is not up at all)
 */

function normalizeTasks(value) {
  if (!Array.isArray(value)) return []
  const tasks = []
  for (const item of value.slice(0, MAX_TASK_KINDS)) {
    if (item === null || typeof item !== 'object') continue
    const kind = typeof item.kind === 'string' && KIND_RE.test(item.kind) ? item.kind : null
    const count = Number.isSafeInteger(item.count) && item.count > 0 ? item.count : null
    if (kind !== null && count !== null) tasks.push({ kind, count })
  }
  return tasks
}

const unknown = error => ({ active: true, tasks: [], running: true, error })

/**
 * Ask the engine about (or lock / unlock) work that a restart would cut off.
 * @param {{ port: number, token: string, action: 'inspect' | 'lock' | 'unlock', fetchImpl?: typeof fetch, timeoutMs?: number }} options
 * @returns {Promise<EngineTasksResult>}
 */
export async function engineUpdateTasks({ port, token, action, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!UPDATE_TASK_ACTIONS.includes(action)) throw new TypeError(`engineUpdateTasks: unknown action ${String(action)}`)
  // Signed out or not started yet: there is no engine, so nothing to interrupt.
  if (!Number.isInteger(port) || port <= 0) return { active: false, tasks: [], running: false }
  if (typeof token !== 'string' || token === '') return unknown('NO_TOKEN')
  let response
  try {
    response = await fetchImpl(`http://127.0.0.1:${port}${UPDATE_TASKS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ action }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    })
  } catch {
    return unknown('UNREACHABLE')
  }
  let body = null
  try { body = await response.json() } catch { body = null }
  if (!response.ok) return unknown(`HTTP_${response.status}`)
  if (body === null || typeof body !== 'object' || typeof body.active !== 'boolean') return unknown('BAD_RESPONSE')
  const tasks = normalizeTasks(body.tasks)
  return { active: body.active, tasks, running: true }
}

/**
 * Bind the endpoint to the running shell: `port()` is main.js's serverPort
 * (0 while signed out), `token()` the entitlement bridge token.
 * @param {{ port: () => number, token: () => string, fetchImpl?: typeof fetch, timeoutMs?: number }} options
 * @returns {(action: 'inspect' | 'lock' | 'unlock') => Promise<EngineTasksResult>}
 */
export function createEngineTasks({ port, token, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return async action => {
    let currentPort = 0
    let currentToken = ''
    try {
      currentPort = typeof port === 'function' ? port() : 0
      currentToken = typeof token === 'function' ? token() : ''
    } catch {
      return unknown('UNREACHABLE')
    }
    return engineUpdateTasks({ port: currentPort, token: currentToken, action, fetchImpl, timeoutMs })
  }
}

/**
 * Total in-flight items, for comparing two inspections.
 * @param {EngineTask[]} tasks
 * @returns {number}
 */
export function taskCount(tasks) {
  return (Array.isArray(tasks) ? tasks : []).reduce((sum, task) => sum + (Number.isSafeInteger(task?.count) ? task.count : 0), 0)
}
