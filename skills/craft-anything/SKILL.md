---
name: craft-anything
description: >-
  软件逆向 / 反编译 / 软件改装 主力工具链（Craft Anything 0.5.0，纯 Rust 引擎，321 工具）。
  凡出现这些说法就加载本 skill，**不管主人懂不懂技术、有没有说"反编译"这个词**：
  「帮我看看这个软件」「这个软件是什么做的」「这个 exe 是干嘛的」「帮我改一下这个软件」
  「它的会员/授权/密码是怎么验的」「这个功能锁住了」「两个版本差什么」「这个安装包/APK 里有什么」
  「REA 不好用」「该用哪个反编译工具」「这东西能不能改」「能不能重打包」。
  一律先按本 skill 的 §1 判形态，**不要一上来 grep 字符串、手工猜结构或拼 objdump/strings**。
whenToUse: 目标是 PE/ELF/Mach-O 二进制、已安装的应用目录、.NET 程序集、JAR/class、APK、Flutter/Dart
  应用、Electron 或打包 JS、安装包/ASAR/ZIP/资源包、或任意"未知文件是什么"。不含：单文件源码级小改
  （read/grep/edit 就够）、纯架构讨论。
---

# Craft Anything · 逆向与软件改装

## 0. 两把刀，别混着用

| 层 | 用什么 | 体量 | 何时 |
|:--|:--|:--|:--|
| **MCP 常驻** | `mcp__craft__*`，默认 **38**（已按 `--deep` 启动） | 每轮开销小 | 入口、证据、报告、core 主路径 |
| **CLI 按需** | `J:\AI\craft-anything\craft-anything-cli.exe --deep <tool-id>` | **0 常驻 token** | 不在 MCP 里的那 280 多个 |
| **动态加组** | `mcp__craft__enable_toolset` | 加一组才涨 | 需 native 全套（+55）/ formats（+36） |

**红线：不把 `--all-tools`（321）接进常驻。** 321 份 schema 每轮都发，既烧钱又让模型选错工具。

---

## 1. ★ 第一步永远是「判形态」，不是「判文件」

**这是本 skill 最重要的一条 —— 起点选错，后面全是白工。**

| 主人给的是什么 | 第一条命令 | 拿到什么 |
|:--|:--|:--|
| **一个装好的应用 / 整个目录**（`C:\Program Files\X`、某软件根目录） | `app-folder-explain --path <目录>` | **技术栈判定**（Flutter / Electron / .NET / 原生 / Unity / Python…，带 `strength` 与 `next`） |
| 单个**文件**，不知道是什么 | `core-target-triage --path <文件>` | 格式 / 架构 / 依赖库 / 入口 / `next_steps` |
| 已知是原生 PE/ELF | `core-overview-show --path <文件>` | 段表、导入导出、函数数、加固 |
| 已知是 .NET | `managed-assembly-show --path <文件>` | 程序集结构 → 再 `managed-ilspy-decompile` |
| 已知是 APK/JAR/ZIP/安装包 | `core-archive-show --path <文件>` | 内容清单（sha256 / 大小 / role） |

**实测证据：** 对 `C:\Program Files\OpenWrite`，`app-folder-explain` 输出 `looks built on Flutter`、`score: 10`、`strength: strong`，markers 是 `flutter_windows.dll` + `data/flutter_assets` —— **准确**。而同一目标用 `core-target-triage` 只看 exe，只会告诉你"这是 PE"，**看不出它是不是 Flutter**。

**所以：「装好的软件」从目录进，别从 exe 进。**

---

## 2. ★ 主人一句话 → 走哪条路线（不懂技术也能自动路由）

主人不会说"我要脱壳"，他会说下面这些话。**照表走，不要自由发挥。**

| 主人这么说 | 真实意图 | 路线（按顺序） |
|:--|:--|:--|
| 「这是个什么软件 / 什么做的」 | 判技术栈 | `app-folder-explain` → `core-target-triage` → `core-overview-show` |
| 「这个功能锁住了 / 会员怎么验的」 | **找校验点** | `app-folder-explain` 定栈 → 按栈走 §5 对应行 → `native-strings-find` 搜提示文案 → `native-xrefs-list` 反查 → 伪 C 读判断逻辑 |
| 「密码忘了 / 授权失效了」 | 找校验分支 | 同上；额外 `managed-*`（.NET）或 `java-*`（Java）；**结论只给"它怎么判的"，patch 落地走 hex** |
| 「帮我改一下这个软件」 | 改装 | 先判栈 → 判「本地门禁 / 服务器下发 / 无本地逻辑」三分类 → **只有本地门禁型才谈改** |
| 「两个版本差什么」 | 版本比对 | `app-builds-line-up` → `app-function-versions-compare` → `app-changes-summarize`（**不要字符串 diff**） |
| 「这个安装包/APK 里有什么」 | 内容清单 | `core-archive-show` → `core-packed-files-list` → 需要就 `core-packed-files-unpack` |
| 「这段文字/报错是哪来的」 | 定位代码 | `native-strings-find --mode literal --pattern '<原文>'` → `native-xrefs-list` |
| 「谁调用它 / 影响面多大」 | 调用图 | `native-call-graph-show` / `native-call-path-find` |
| 「能不能重打包 / 能不能改那一个字节」 | 能力边界 | **直接答：不能。** 见 §6 第 1 条，改用 hex/LIEF/apktool 手工 |

**判栈后的分流（§1 得到 runtime 之后）：**

| `app-folder-explain` 说 | 接着用 |
|:--|:--|
| Flutter（Dart） | `android-flutter-identify` 认 AOT 快照 → `android-dart-snapshot-show`（**Windows 桌面版会 strip，见 §6 第 6 条**）→ 其余逻辑在插件 DLL / 外壳 PE 上走 native 路线 |
| Electron / JS bundle | `js-app-map` 先行 → 压缩了再 `js-sources-restore` → **不要直接 grep bundle** |
| .NET | `managed-assembly-show` → `managed-members-list` → `managed-ilspy-decompile` |
| 原生 / C++ | `native-functions-list` → 指名单函数 `native-function-pseudocode` |
| Unity（IL2CPP） | `game-unity-code-names-show`（读 IL2CPP 元数据）→ `game-unity-asset-export` |
| Python（PyInstaller） | `core-packed-files-list`（找内嵌 pyz）→ `formats-bytecode-show`（pyc） |
| Go | `native-go-binary-show`（Go 专用：pclntab 还原真函数名，**比逐个函数拆强得多**） |
| Rust | `native-rust-binary-show` |

---

## 3. ★ 调用规约（三个坑，不照这个必撞墙）

**坑一：CLI 必须带 `--deep`，否则深读工具全关。**
```powershell
& $ca core-target-triage --path X        # ❌ error: Clean room never reads inside
& $ca --deep core-target-triage --path X  # ✅
```
MCP 侧已按 `--deep` 启动，**只有 CLI 单跑要自己加**。

**坑二：`--format` 有两种含义，混用必报错。**
| 工具 | `--format` 的含义 | 取值 |
|:--|:--|:--|
| `core-target-open` | **目标格式覆盖** | `raw-binary` / `dos-com`（**不给就自动检测，别给**） |
| 其它全部工具 | **输出格式** | `json`(默认) / `md` / `text` / `jsonl` / `csv` / `tsv` |

实测：`core-target-open --path X --format text` → `unknown format text; use raw-binary or dos-com`。

**坑三：路径有三种传法，一个工具只用一种。**
| 形态 | 例子 |
|:--|:--|
| **位置参数** `<path>` | `native-functions-list '<path>' --limit 3` |
| **`--path`** | `core-target-triage --path '<path>'`、`app-folder-explain --path '<目录>'` |
| **`--document`** | 已经 open 过的目标，后续命令用 `--document <id>` |

报 `has no option --path` 或 `needs a target ... <path>` → **改用位置参数**，别加选项。
报错里通常自带正确写法，**先读报错，不要猜**。

**工具名两种形态**：CLI **kebab-case**（`core-target-triage`）｜MCP **snake_case**（`core_target_triage`）。

---

## 4. ★ 引擎强弱表（同一件事，谁是主力、谁是兜底、谁不能用）

| 活 | 主力 | 兜底 | 本机实测结论 |
|:--|:--|:--|:--|
| **判技术栈** | `app-folder-explain` | `core-target-triage` 看依赖库名 | **准**（Flutter 判对，score 10 strong） |
| **函数全景** | `native-functions-list` | `native-objdump-run` | **可用**（OpenWrite.exe 出 326 函数 / 30 blocks / 167 instr 级数据） |
| **伪 C** | `native-function-pseudocode` | `native-functions-decompile` 批量；`native-rizin-command-run` | **能出但粗**：实测 161 行、`engine: clean-room lifter`、`partly unstructured`、变量是寄存器名。**比 Ghidra 粗，比 objdump 强。** Ghidra 需 Java，本机没有 |
| **找字符串** | `native-strings-find` | `native-strings-browse` | 用 `find`（带 `--mode literal`），`browse` 只列不搜 |
| **.NET** | `managed-ilspy-decompile` | `managed-assembly-show`（只要结构时） | `ilspycmd` 本机 ok，**这是本机最强的一路** |
| **Java** | `java-vineflower-decompile` | `java-class-show` / `java-method-show` | **Windows 未验证**，先单个小 JAR 试 |
| **APK** | `android-package-show` | `android-method-show` | 能读能看，**不承诺重打包** |
| **Flutter/Dart** | `android-flutter-identify` | `android-dart-snapshot-show` | 识别**准**（拿到 `snapshot_hash` + build_id）；**正文读不动**（Windows 桌面 strip，见 §6-6） |
| **Go** | `native-go-binary-show` | 普通 native 路线 | 有 Go 专用分析，**先用它**，别一上来拆汇编 |
| **Rust** | `native-rust-binary-show` | 普通 native 路线 | 同上 |
| **打包/安装包** | `core-archive-show` → `core-packed-files-unpack` | `core-archive-extract` | 通用解包 |
| **改字节 / 重打包** | ❌ **都没有** | hex 编辑器 / LIEF / apktool / radare2 | 见 §6-1 |

**选工具的口径（这就是"最强"的判据）：**
1. **有专用分析器就用专用的**（Go / Rust / Flutter / Unity / .NET / Python 都有专用入口）—— 专用器还原的语义远多于通用反汇编。
2. **专用器没有，才走通用 native**（functions-list → pseudocode）。
3. **通用 native 给不出结论，再走兜底**（rizin / objdump / Cutter）。
4. **兜底也不行，如实写 unknown**，不要编。

---

## 5. 技术层路由（§2 判完栈之后落这里）

| # | 情况 | 先做 | 再做 |
|:--|:--|:--|:--|
| 1 | 原生 PE/ELF/Mach-O | `native-functions-list` 建全景 | 单函数 `native-function-pseudocode`；≥3 个 `native-functions-decompile` |
| 2 | 有提示语/错误文案/URL/键名 | `native-strings-find`（不是 browse） | `native-xrefs-list` 反查谁引用它 |
| 3 | 已知特征字节 | `native-bytes-find` | patch 前后都用 `native-bytes-show` 核对 |
| 4 | **准备手工 patch** | `native-address-offset-show` 地址→文件偏移 | **不做这步不许给 patch 方案（必错位）** |
| 5 | 问"谁调用/影响面" | `native-call-graph-show` | "怎么走到这的" → `native-call-path-find` |
| 6 | 两个版本差什么 | `app-builds-line-up` / `app-graphs-compare` | `app-function-versions-compare` → `app-changes-summarize` |
| 7 | .NET（PE + CLI 头） | `managed-ilspy-decompile` 要 C# | 只要结构/IL → `managed-assembly-show` |
| 8 | .jar / .class | `java-vineflower-decompile` | 未验证，先小样本 |
| 9 | .apk | `android-package-show` | `android-method-show` |
| 10 | Electron / 打包 JS | `js-app-map` 先行 | 压缩了再 `js-sources-restore` |
| 11 | 要下结论 | `core-finding-record`（**必须挂 evidence id**） | 收尾 `core-unknowns-show`，没查清写 unknown |

**大结果分页**：`core-evidence-browse`（`--list` / `--offset` / `--limit`），或先 `core-overview-show` 拿 summary。

---

## 6. 诚实边界（写结论前逐条对照）

1. **不能写字节、不能重打包。** 只有 `native-bytes-show` / `native-bytes-find`（读）和 `build-file-*`（写新建项目文件）。"改原程序那一个字节" → hex / radare2 / LIEF / apktool。
2. **Clean room 是默认，Deep 才读内部。** MCP 已 `--deep`；CLI 单跑必须自己加，否则 `available:false`（实测：clean-room 下 `enable_toolset{native}` 开了也一个不出现）。
3. **triage 的"加壳/框架"提示是弱信号。** `strength: weak` 的那些（UPX/PyInstaller/Electron/Delphi/Unity/AutoIt）会误报，`limitations` 自己写着 "markers can be faked"。**别把包壳猜测当结论**，要 `core-overview-show` / `native-functions-list` 复核。
4. **early alpha，按族信**：`docs/tool-status.md` 里"零验证"的族（frida / adb / apple / runtime 部分）不当可靠工具。
5. **Ghidra 不生效**：`install_dir` 已登记 `J:/ghidra_12.1.4_PUBLIC`，**本机没有 Java**，Ghidra/JADX/Apktool/Vineflower 全起不来。伪 C 走内置 lifter。
6. **Windows 桌面 Flutter 的 Dart 正文读不动**（实测）：`android-dart-snapshot-show` 对 `data\app.so` 出 `0/4 Dart snapshot symbols`、`snapshot_hash: null`、`0 package/dart URIs` —— 因为 Windows 版会 strip 掉 `_kDartVmSnapshotData` 等 4 个符号。**能认出来是 Flutter、能拿到 build_id，但读不到 Dart 类与函数**。要往下走得回 blutter（heuristics）或从插件 DLL + 外壳 PE 侧绕。
7. **伪 C 质量口径**：能定位"这个函数在干什么"，**不适合声称"完整还原了这个函数"**。变量是寄存器名、`partly unstructured`。
8. **`--inbox` 未接**：`core_person_ask` / `core_action_approve` 会等桌面应用，无人值守时别调。

---

## 7. 排障

```powershell
& $ca doctor          # healthy + 引擎/agent 注册（改完必看）
& $ca capabilities    # 每个工具的 available / analysis_mode / engines 实况
& $ca settings-show   # deep_mode / engines.ghidra.install_dir / projects_dir
& $ca commands | ConvertFrom-Json | Where-Object toolset -eq 'native' | Format-Table command,title
```

- **MCP 工具没出现**：DSH 需重启才加载新 MCP 条目；`enable_toolset` 的新增组在 DSH 侧是否热刷新**未验证**，不出现就重连。
- **超时**：MCP 侧已设 `toolCallTimeoutMs: 180000`；超大目标（几十万函数）用 CLI 分函数跑。
- **大目录慢**：先 `app-folder-explain` / `core-target-triage` 判类型，别对着几万文件的目录直接抽函数。

---

## 8. 本机实况（2026-11-09 实测，别当永久事实）

```
安装  J:\AI\craft-anything   CLI 0.5.0   doctor healthy=true
配置  J:\AI\craft-anything\CraftAnythingData\config.toml（便携，不写 %APPDATA%）
工具  321（native 55 / formats 36 / core 36 / projects 28 / adb 24 / browser 22 /
           setup 20 / application 17 / runtime 14 / apple 14 / android 14 /
           javascript 11 / frida 9 / managed 8 / build 6 / java 6 / database 1）
MCP   默认 30；--deep 38；--deep --all-tools 321；无按名过滤，只有 toolset 粒度
传输  只有 stdio
引擎  Chromium(ok) / ilspycmd(ok) / Ghidra(已登记缺 Java) / 其余 optional 全缺
```

**与 REA 的分工（本机实测，别再猜）**：REA 4.0.1 在 Windows 上原生分析通道整条关死（Ghidra provider `unsupported_host`、Hopper `not supported on win32.`，116 个 MCP 工具里 Windows 可跑的原生分析 ≈ 0），且 6 个客户端 registration 全 missing（**根本没接线**）。Windows 上拆原生二进制一律用 Craft。
