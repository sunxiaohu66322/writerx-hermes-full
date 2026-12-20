---
name: system-debug
description: 系统调试模式。主人说「系统调试 / 别写小说 / 调试这个软件 / 改整体体系 / 排查这个程序 / 修一下它 / 看看它怎么了」时加载：给出排查流程、常用路径、备份与验证规矩。
---

# system-debug（WriterX Hermes 系统调试）

## 何时用

主人说这些（任一句）就用本技能，**不等他再重复一遍**：「系统调试」「先别写小说」「调试这个软件」
「改整体体系」「排查这个程序」「修一下它」「看看它怎么了」「查一下日志 / 配置」。

## 流程（四步，不跳步）

1. **查证据** —— 先看现在事实：版本 / 进程 / 日志 / 配置文件 / 文件时间戳。没看到的别猜。
2. **备份** —— 要改的每个文件先拷一份 `*.bak-<用途>-<时间戳>`（例：`cordis.patch.yml.bak-debug-20261219-2140`）。
3. **改** —— 只改主人点到的那件事；改完 `node --check` / `py_compile` / YAML 解析过一遍。
4. **验** —— 真跑一次看结果；跑不了的写「未验证」，不许写「通过」。

## 常用命令（pwsh）

````powershell
# 看软件版本 / 运行时版本
(Get-Item 'H:\WriterXHermes\WriterX Hermes.exe').VersionInfo | Format-List FileVersion,ProductVersion
Get-Content 'H:\WriterXHermes\app\1007\dsh\node_modules\@deepseek-ai\dsh\package.json' -Raw | ConvertFrom-Json | Select-Object version

# 看服务日志 / 更新日志
Get-Content 'F:\Users\Administrator\AppData\Roaming\WriterX Hermes\server.log' -Tail 30
Get-Content 'F:\Users\Administrator\AppData\Roaming\WriterX Hermes\update\journal.jsonl' -Tail 10

# 看进程（本软件）
Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like 'H:\WriterXHermes*' } | Select-Object ProcessId,Name,CommandLine

# 看配置
Get-Content 'F:\Users\Administrator\AppData\Roaming\WriterX Hermes\dsh-home\profiles\hermes\cordis.patch.yml' -TotalCount 40

# 探服务
try { (Invoke-WebRequest 'http://127.0.0.1:3876/' -UseBasicParsing -TimeoutSec 5).StatusCode } catch { $_.Exception.Message }
```

## 关键路径

| 是什么 | 在哪 |
|:--|:--|
| 软件安装 | `H:\WriterXHermes`（`app\1007\`、`update\`） |
| 内置 DSH 0.2.0-rc.2 | `H:\WriterXHermes\app\1007\dsh\node_modules` |
| Node v22.23.2 | `H:\WriterXHermes\app\1007\node\node.exe` |
| DSH_HOME | `F:\Users\Administrator\AppData\Roaming\WriterX Hermes\dsh-home` |
| 用户级指令（本文件同目录） | `<dsh-home>\AGENTS.md` |
| profile 配置 | `<dsh-home>\profiles\hermes\cordis.patch.yml` |
| 技能 | `<dsh-home>\skills` |
| 应用数据 / 日志 | `F:\Users\Administrator\AppData\Roaming\WriterX Hermes\` |

## 限制（别把「没有」说成「坏了」）

- 本软件 0.2 运行时**没有** MCP、browser-use、computer-use、Agent Team、schedule、lsp、present、
  session-search、worktree；`workflow` / `ralph` / `fork` 被写作预设禁用；子代理只读；web 无 fetch。
- 要读写的文件在书目录之外 → 让主人把权限切到「完全放开」；被拦就说「权限没到」。
- 不碰 `I:\DSHHome-rc3\`（另一个 DSH 主会话的生产配置）、`app\1007\dsh` 运行时、小说正文与设定。

## 自检脚本（2026-12-20 加）

本技能目录下 `syscheck.mjs` 是一次性合并检查（只读 + 写本地报告）：

```powershell
& 'H:\WriterXHermes\app\1007\node\node.exe' "<dsh-home>\skills\system-debug\syscheck.mjs"
```

它跑 16 项（路径、sampler.json、cordis.patch.yml 里的 mcp-codegraph、sampler.log 最近记录、server.log boot 与 CodeGraph MCP 行、3876 端口），结果写 <dsh-home>\profiles\hermes\.hermes\system-debug\last-check.json。以后「系统调试一下」直接先跑它。

**MCP 验证命令**：不用装额外依赖，server.log 里 [CodeGraph MCP] 那几行是提示（没有默认 .codegraph 项目），不是报错。真实调用用 mcp__codegraph__codegraph_explore 传 projectPath 指向有 .codegraph/ 的目录。
