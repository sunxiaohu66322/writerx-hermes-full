# 系统调试摘要（20261220-151014）

## 一、Codegraph MCP 验证（真实调用，已通过）
- 配置位置: profiles/hermes/cordis.patch.yml L2000-2016 (insert → mcp-codegraph, name @deepseek-ai/dsh-mcp-client)
- 本会话工具清单里出现 mcp__codegraph__codegraph_explore，说明 dsh-mcp-client 已经把工具注册到 ctx.tools。
- stdio 直连实测（同一 node + npm-shim 参数）:
  - tools/list 返回 ["codegraph_explore"]，required 参数 ["query","projectPath"]
  - tools/call 成功返回文本（对已索引项目 H:\Stable-Archive\hermes-agents-panel 返回了 Vue 源码）
- server.log 里的 [CodeGraph MCP] ... 是“没有默认 .codegraph 项目”的提示，不是报错；指定 projectPath 就能正常查。
- 结论: mcp-codegraph 已真正接入并可用。source 块为空只是因为 projectPath 当时指向了一个没索引的目录。

## 二、上下文长度核实（已通过 OpenScale API 查询）
- 模型 id: deepseek/deepseek-v4.1-flash（显示名 DeepSeek V4.1 Flash 1214）
- max_context_length: 1,048,568 tokens（≈1M）
- max_tokens: 384,000 tokens
- 支持 reasoning_effort: none/low/high/max
- 结论: 不要在 cordis.patch.yml 里盲目设 1,000,000 contextWindow（实际是 1,048,568）；maxTokens 也不要超过 384,000。

## 三、采样参数实际生效状态
- 路由: agent-default-model → provider openscale / model deepseek/deepseek-v4.1-flash
- 该 provider api = anthropic-messages（cordis.patch.yml L1481）
- 已验证（之前）: anthropic-messages 请求体只用 temperature（top_p / frequency_penalty / presence_penalty 不写进请求体）
- 当前 sampler.json 全局默认: temperature 0.6; topP 0.92; frequencyPenalty 0.1; presencePenalty 0
- 实际生效: 只有 temperature 0.6 会送到 API；topP/frequencyPenalty/presencePenalty 对本次路由不生效。
- sampler.log 最近持续记录 llm/stream 审计行（temperature 0.6, ok true），说明插件在工作。
- 提示（未改任何参数）: 要 top_p 等生效，需把 openscale api 改成 openai-completions（涉及路由改动，需作者同意）。

## 四、执行效率
- 合并读取/搜索为一次脚本：本轮几十次 pwsh 合并后逐步减少。
- 调试档案: 本文件。
