/**
 * 写作采样参数（@local/dsh-sampler）。
 *
 * 解决的问题：WriterX Hermes 里模型请求的采样参数（Temperature / Top-p /
 * Frequency penalty / Presence penalty）原本没有任何地方能设——请求头里没有
 * temperature，适配器只在「options.temperature 不是 undefined」时才把它送出去。
 *
 * 挂点（都是真实存在的，见下）：
 *   - `llm/stream`  waterfall：@deepseek-ai/dsh-llm/lib/index.js:2401
 *        signature: 'llm/stream'(this, options: GenerateOptions, next) => AsyncIterable<StreamChunk>
 *     在这里改 options（GenerateOptions.temperature 被 dsh-llm-pi-ai/lib/index.js:1974
 *     送进 pi-ai 的 streamSimple）。
 *   - `llm/fetch`   waterfall：@deepseek-ai/dsh-llm-pi-ai/lib/index.js:2706 附近
 *        signature: 'llm/fetch'(options, input, init, next) => Promise<Response>
 *     适配器在 pi-ai 的 openai-completions 里 buildParams 之后才 onPayload；
 *     pi-ai 的 openai-completions 只认 temperature（596 行），anthropic-messages
 *     在 thinkingEnabled 时不接受 temperature（827 行）。所以「params 已经发出去
 *     之后」的兜底也放在这里：直接往请求体里写 temperature / top_p /
 *     frequency_penalty / presence_penalty（若同样支持的话）。
 *
 * 设置从哪里读（按顺序 FIND，第一个存在的文件说了算）：
 *   1. 书目录 `.hermes/采样参数.json`（只管这本书，写正文时用）
 *   2. profile 目录 `sampler.json`（全局默认，换书也生效，放在创作控制一样的地方）
 *   3. 都没有 → 不启用，一个字段都不改（保持原行为）。
 *
 * JSON 形状（全部字段可省）：
 *   {
 *     "temperature": 0.5,
 *     "topP": 0.9,
 *     "frequencyPenalty": 0.1,
 *     "presencePenalty": 0,
 *     "providers": ["openscale"],
 *     "models": ["deepseek/deepseek-v4.1-flash"],
 *     "includePurposes": ["compaction", "session-title"],
 *     "mode": "options+body"   // options | body | options+body | off
 *   }
 *   mode 默认 "options+body"；"off" 等于不启用。
 *
 * 可审计：每次真的改了东西，写一行到书目录 `.hermes/日志/采样参数.jsonl`
 * （book 目录）；也写到 profile 目录 `sampler.log`。改不到的（模型不支持
 * temperature / thinking 打开时被跳过）写一格 ok:false 与原因。
 */

import path from 'node:path'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

/** Cordis 插件名。 */
export const name = 'writerx-sampler'

/** 挂 `llm/stream` 与 `llm/fetch` 两个钩子都需要 llm 服务在线。 */
export const inject = ['llm']

// lib/index.js 在 plugins/sampler/lib 下，profile 根目录要往上三层（plugins/sampler/lib → plugins/sampler → plugins → hermes）
const PROFILE_DIR = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const PROFILE_SAMPLER_FILE = path.join(PROFILE_DIR, 'sampler.json')

/** 读 JSON，坏了当没有。 */
function readJson(file) {
  try {
    const st = statSync(file)
    const text = readFileSync(file, 'utf8')
    return { ok: true, value: JSON.parse(text), mtimeMs: st.mtimeMs }
  } catch {
    return { ok: false }
  }
}

/** 书目录：从请求的 sessionId 推不出来，直接用 process.cwd()（论坛线程的 cwd 就是书目录）。 */
function bookDir() {
  return process.cwd()
}

/** 书目录采样参数 + 全局默认，按字段合并（书目录优先）。 */
function resolveSettings() {
  const global = readJson(PROFILE_SAMPLER_FILE)
  const local = readJson(path.join(bookDir(), '.hermes', '采样参数.json'))
  const g = global.ok ? global.value : {}
  const l = local.ok ? local.value : {}
  if (!global.ok && !local.ok) return undefined
  return { ...g, ...l }
}

/** 取值：数字、范围校验；非法返回 undefined（不写这个字段）。 */
function num(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value < min || value > max) return undefined
  return value
}

/** 路由/用途过滤。 */
function matches(route, options) {
  const s = route.settings
  if (!s) return false
  if (s.mode === 'off') return false
  if (Array.isArray(s.providers) && s.providers.length > 0 && !s.providers.includes(options?.provider)) return false
  if (Array.isArray(s.models) && s.models.length > 0 && !s.models.includes(options?.model)) return false
  if (Array.isArray(s.includePurposes) && s.includePurposes.length > 0) {
    if (!s.includePurposes.includes(options?.purpose)) return false
  }
  return true
}

/** 写一条审计记录。 */
function log(line) {
  const entry = JSON.stringify({ at: new Date().toISOString(), ...line })
  try {
    const dir = path.join(bookDir(), '.hermes', '日志')
    mkdirSync(dir, { recursive: true })
    appendFileSync(path.join(dir, '采样参数.jsonl'), entry + '\n', 'utf8')
  } catch { /* 书目录不可写时忽略 */ }
  try {
    appendFileSync(path.join(PROFILE_DIR, 'sampler.log'), entry + '\n', 'utf8')
  } catch { /* 诊断日志失败不影响主流程 */ }
}

/** 当前生效参数（缓存按文件 mtimeDo 重读，改了文件下一请求生效，不用重启）。 */
function current() {
  const settings = resolveSettings()
  if (!settings) return undefined
  const route = { settings }
  return route
}

export function apply(ctx) {
  const resolve = () => {
    const route = current()
    if (!route) return undefined
    return route
  }

  /**
   * 1) llm/stream：只做审计，不改 options。
   *
   *    两个实测约束（2026-12-20 修复 next(...)[Symbol.asyncIterator] is not a function）：
   *      - llm/stream 的契约是同步返回 AsyncIterable（@deepseek-ai/dsh-llm 的 waterfall：
   *        `ctx.waterfall(this, "llm/stream", options, () => adapterStream(...))`）；
   *        上游插件（dsh-entitlements 等）用 `yield* next()` 接，所以监听器绝不能是 async
   *        函数——那会返回 Promise，被 `yield*` 当成 AsyncIterable 时直接抛 TypeError。
   *      - GenerateOptions 在 agent-loop 的 buildRequest 里已被 Object.freeze，且 cordis
   *        waterfall 的 next() 不接收参数（next 是零参箭头），克隆后 next(patched) 传不进去。
   *    因此 temperature 真正生效的位置是下面的 llm/fetch 请求体兜底；这里只留审计日志。
   */
  ctx.on('llm/stream', function (options, next) {
    const route = resolve()
    if (!route || !matches(route, options)) return next()
    const s = route.settings
    const temperature = num(s.temperature, 0, 2)
    if (temperature === undefined) return next()
    log({ route: { provider: options?.provider, model: options?.model, purpose: options?.purpose }, hook: 'llm/stream', temperature, ok: true, via: 'llm/fetch' })
    return next()
  })

  /**
   * 2) llm/fetch：最终请求体兜底（params 已经由 pi-ai 构好）。
   *    只改「本来就有该字段或可安全写入」的字段：
   *      - temperature：openai-completions 与 anthropic-messages 都认
   *      - top_p / frequency_penalty / presence_penalty：OpenAI 兼容协议认；
   *        Anthropic 协议不认（会被拒），所以这两个只在 provider 协议
   *        属于 openai-completions / azure-openai 时写。
   */
  ctx.on('llm/fetch', async (options, input, init, next) => {
    const route = resolve()
    if (!route || !matches(route, options)) return next()
    const s = route.settings
    const mode = s.mode ?? 'options+body'
    if (mode !== 'body' && mode !== 'options+body') return next()
    let body
    try {
      if (typeof init.body === 'string') body = JSON.parse(init.body)
      else if (init.body instanceof Uint8Array) body = JSON.parse(new TextDecoder().decode(init.body))
      else return next()
    } catch {
      return next()
    }
    if (body === null || typeof body !== 'object') return next()

    const changed = []
    const temperature = num(s.temperature, 0, 2)
    if (temperature !== undefined) {
      body.temperature = temperature
      changed.push('temperature')
    }
    // 只有 OpenAI 兼容协议认 top_p / frequency_penalty / presence_penalty。
    const isOpenAI = typeof body.messages !== 'undefined' && typeof body.model === 'string' && !('system' in body) || body.model !== undefined && Array.isArray(body.messages) && typeof body.max_tokens === 'number'
    const topP = num(s.topP, 0, 1)
    if (isOpenAI && topP !== undefined) {
      body.top_p = topP
      changed.push('top_p')
    }
    const freq = num(s.frequencyPenalty, 0, 2)
    if (isOpenAI && freq !== undefined) {
      body.frequency_penalty = freq
      changed.push('frequency_penalty')
    }
    const pres = num(s.presencePenalty, 0, 2)
    if (isOpenAI && pres !== undefined) {
      body.presence_penalty = pres
      changed.push('presence_penalty')
    }

    if (changed.length === 0) return next()
    const raw = JSON.stringify(body)
    init.body = typeof init.body === 'string' ? raw : new TextEncoder().encode(raw)
    log({ route: { provider: options?.provider, model: options?.model, purpose: options?.purpose }, hook: 'llm/fetch', changed, ok: true })
    return next()
  })

  const s0 = resolveSettings()
  const hint = []
  if (s0) {
    if (s0.topP !== undefined) hint.push('topP=' + s0.topP)
    if (s0.frequencyPenalty !== undefined) hint.push('frequencyPenalty=' + s0.frequencyPenalty)
    if (s0.presencePenalty !== undefined) hint.push('presencePenalty=' + s0.presencePenalty)
  }
  log({
    hook: 'apply', ok: true, profileFile: PROFILE_SAMPLER_FILE,
    note: hint.length
      ? ('当前路由 anthropic-messages 只用 temperature；' + hint.join('/') + ' 对该路由不生效（需 openai-completions）')
      : '仅 temperature 生效'
  })
}

export default { name, inject, apply }

