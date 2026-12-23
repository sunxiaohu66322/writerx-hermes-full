/**
 * `@local/dsh-ctxmode-writer` — WriterX Hermes 专用的 context-mode 桥。
 *
 * 写小说和写代码不一样：正文 read 的结果要原样给模型，不能被换成指针。
 * 所以本插件：
 *   - 不拦 read（不设 tools/pre-execute 的大文件拒绝，也不替换 read 结果）；
 *   - 只把“非 read”工具输出里超过 16 KiB 的部分交给 context-mode 的
 *     hook.mjs（PostToolUse）入 SQLite FTS5，换成短指针；
 *   - 任何失败都原样退回下游决定，绝不影响工具调用。
 *
 * 配套的 ctx_execute / ctx_search / ctx_index 由 profile 里同一批
 * `@deepseek-ai/dsh-mcp-client` 行提供（serverName = context-mode）。
 */

import { spawn } from 'node:child_process'

/** Cordis plugin name. */
export const name = 'ctxmode-writer'

/** Only the tool hooks; no workingDirectory service needed. */
export const inject = []

/** DSH tool names → Claude Code names context-mode's hook understands. */
export const TOOL_NAMES = Object.freeze({
  pwsh: 'Bash',
  bash: 'Bash',
  grep: 'Grep',
  glob: 'Glob',
  web_fetch: 'WebFetch',
  write: 'Write',
  edit: 'Edit',
})

/** MCP tool-name prefixes that context-mode's messages may emit. */
const POINTER_PREFIXES = [
  /mcp__plugin_context-mode_context-mode__/g,
  /mcp__context_mode__/g,
  /mcp__context-mode__/g,
]

/** Defaults; every field is overridable in the profile patch. */
export const DEFAULTS = Object.freeze({
  enabled: true,
  node: 'C:\\Program Files\\nodejs\\node.exe',
  hook: 'E:\\NodePackages\\node_modules\\context-mode\\hook.mjs',
  dataDir: 'D:\\DSH_Cache\\context-mode-writer',
  gitBashBin: 'D:\\Tools\\git-mini\\usr\\bin',
  projectDir: 'G:\\Users\\Administrator\\Documents\\WriterX',
  replaceTriggerBytes: 16384,
  timeoutMs: 5000,
})

/** Text of a DSH ToolExecutionResult's content blocks. */
export function textOf(result) {
  if (!result || !Array.isArray(result.content)) return ''
  return result.content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/** True when a result carries non-text blocks we must not replace. */
export function hasNonText(result) {
  if (!result || !Array.isArray(result.content)) return false
  return result.content.some(block => block?.type !== 'text')
}

/** Extract the replacement text from a context-mode hook reply. */
export function replacementText(hookOut) {
  if (!hookOut || typeof hookOut !== 'object') return undefined
  const updated = hookOut?.hookSpecificOutput?.updatedToolOutput ?? hookOut?.updatedToolOutput
  if (typeof updated === 'string') return updated
  if (updated && typeof updated === 'object') {
    if (updated.file && typeof updated.file.content === 'string') return updated.file.content
    if (typeof updated.stdout === 'string') {
      return updated.stdout + (typeof updated.stderr === 'string' && updated.stderr.length > 0 ? `\n${updated.stderr}` : '')
    }
    if (typeof updated.content === 'string') return updated.content
    if (typeof updated.result === 'string') return updated.result
    if (Array.isArray(updated.content)) {
      return updated.content.map(block => typeof block?.text === 'string' ? block.text : '').join('')
    }
  }
  return undefined
}

/** Point every emitted MCP tool name at DSH's actual prefix. */
export function rewritePointers(text) {
  let out = String(text ?? '')
  for (const pattern of POINTER_PREFIXES) out = out.replace(pattern, 'mcp__context-mode__')
  return out
}

/** Map a DSH tool name to the Claude Code tool name context-mode knows. */
export function mapToolName(dshName) {
  return TOOL_NAMES[dshName]
}

/** Build the Claude Code PostToolUse payload for a DSH tool result. */
export function buildPostPayload(exec, text, cwd) {
  const toolName = mapToolName(exec?.name)
  if (toolName === undefined) return undefined
  const input = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
  const sessionId = String(exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id ?? 'dsh-session')
  const payload = {
    hook_event_name: 'PostToolUse',
    session_id: sessionId,
    cwd,
    tool_name: toolName,
    tool_input: input,
    tool_response: text,
  }
  if (exec?.callId !== undefined && exec.callId !== null) payload.tool_use_id = String(exec.callId)
  return payload
}

/** Spawn context-mode's hook once, feed it JSON on stdin, parse its last JSON line. */
export function runHook(options, point, payload, cwd) {
  return new Promise((resolvePromise) => {
    let child
    let settled = false
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => finish(undefined), options.timeoutMs)
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child?.kill() } catch { /* already gone */ }
      resolvePromise(value)
    }
    try {
      const env = { ...process.env, CONTEXT_MODE_DATA_DIR: options.dataDir, CLAUDE_PROJECT_DIR: cwd }
      if (options.gitBashBin) {
        const key = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'Path'
        const current = env[key] ?? ''
        env[key] = `${options.gitBashBin};${current}`
      }
      child = spawn(options.node, [options.hook, '--agent', 'claude-code'], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch {
      resolvePromise(undefined)
      return
    }
    child.on('error', () => finish(undefined))
    child.stdout?.on('data', (chunk) => { if (stdout.length < 262144) stdout += chunk.toString() })
    child.stderr?.on('data', (chunk) => { if (stderr.length < 16384) stderr += chunk.toString() })
    child.on('close', (code) => {
      if (settled) return
      if (code !== 0) { finish(undefined); return }
      const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i])
          if (parsed && typeof parsed === 'object' && (parsed.hookSpecificOutput !== undefined || parsed.decision !== undefined)) {
            finish(parsed)
            return
          }
        } catch { /* keep looking */ }
      }
      finish(undefined)
    })
    try {
      child.stdin?.end(`${JSON.stringify(payload)}\n`)
    } catch {
      finish(undefined)
    }
  })
}

/**
 * Mount the writer bridge.
 * @param ctx - DSH Cordis context.
 * @param config - partial {@link DEFAULTS}.
 */
export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  if (!cfg.enabled) {
    ctx.logger?.info?.('[ctxmode-writer] disabled')
    return
  }

  // 写小说：read 永远不动。不用 tools/pre-execute 拒绝任何 read。
  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      if (exec?.name === 'read') return next()
      if (exec?.name?.startsWith?.('mcp__context-mode__')) return next()
      if (result?.isError) return next()
      if (hasNonText(result)) return next()
      const text = textOf(result)
      if (text.length === 0) return next()
      if (Buffer.byteLength(text, 'utf8') <= cfg.replaceTriggerBytes) return next()

      const cwd = cfg.projectDir
      const payload = buildPostPayload(exec, text, cwd)
      if (payload === undefined) return next()

      const downstreamPromise = next()
      const hookOut = await runHook(cfg, 'PostToolUse', payload, cwd)
      const downstream = await downstreamPromise
      const replacement = replacementText(hookOut)
      if (replacement === undefined || replacement.length === 0) return downstream
      if (downstream?.kind !== 'accept') return downstream
      if (Object.hasOwn(downstream, 'value')) return downstream
      return {
        kind: 'accept',
        content: [{ type: 'text', text: rewritePointers(replacement) }],
      }
    } catch (error) {
      ctx.logger?.warn?.(`[ctxmode-writer] post-execute skipped: ${error?.message ?? error}`)
      return next()
    }
  }, { prepend: true })

  ctx.logger?.info?.(
    `[ctxmode-writer] mounted: read untouched, non-read replace >${cfg.replaceTriggerBytes} B, `
      + `project=${cfg.projectDir}, data=${cfg.dataDir}`,
  )
}
