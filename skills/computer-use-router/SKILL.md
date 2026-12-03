---
name: computer-use-router
description: 电脑控制统一入口与路由判据。要"控制电脑 / 操作桌面软件 / 点按钮 / 填表 / 自动上货 / Computer Use / 无障碍树 / 截图识别 / 自绘界面过不去的坎 / agent-desktop 怎么用 / ego lite 与桌面工具怎么分工"时用。把网页、桌面软件、自绘界面三条链路统一成一张判据表，含上货台实测配方与视觉兜底流程。Use when an agent must drive a local desktop app, choose between accessibility-tree control, browser automation, and screenshot-vision fallback, or operate 上货台.
---

# computer-use-router — 电脑控制统一入口

**一句话：网页走 ego lite，桌面软件走 agent-desktop 无障碍树，读不到控件的自绘界面才走截图 + 视觉识别坐标点。**
三条链路不互相替代，按目标类型选一条，别拿错工具硬试。

## 1. 三层判据（开工先对表，别猜）

| 目标 | 首选 | 入口 | 判据 / 证据 |
|:--|:--|:--|:--|
| **网页 / 网站 / 浏览器里的表单** | **ego lite** | `ego-browser`（skill `ego-browser`） | AGENTS.md ★「浏览器统一入口」硬规矩：不许另起 Chrome/Edge/Playwright。人工登录的政府页走 CDP 接管已登录窗口 |
| **桌面软件（Qt / Win32 / .NET / Electron 带 UIA）** | **agent-desktop** | MCP `mcp__agent-desktop__desktop_*`（67 工具）或 CLI `agent-desktop` | 读得到控件树 → 按名字/ref 点，**不猜像素** |
| **自绘界面（无 UIA 树）/ 上一步过不去的坎** | **截图 + 视觉识别 + 坐标点** | `desktop_screenshot` → 视觉服务 8899 / `modlens` → `mouse-click --headed --xy X,Y` | 树里只剩标题栏 = 该降级了 |

**降级不是失败**：agent-desktop 对自绘界面只能读到窗口标题栏（实测 Everything 只 1 个控件），这是 Windows UIA 的边界，换视觉链路是正解，不是工具坏了。

## 2. 已装好的东西（2026-11-13 实测）

```
npm i -g agent-desktop            → 1.2.0 / CLI 协议 2.6
全局：E:\NodePackages\agent-desktop.cmd
原生：E:\NodePackages\node_modules\agent-desktop\bin\agent-desktop-win32-x64.exe
状态：accessibility=granted, automation=not_required（Windows 无权限弹窗）
MCP：I:\DSHHome\cordis.patch.yml 的 mcp-agent-desktop（serverName=agent-desktop, stdio, 原生 exe mcp）
     实测 INIT_OK / 2024-11-05 / 67 工具
备份：I:\DSHHome\cordis.patch.yml.bak-agent-desktop-20261113-0145
```

**工具前缀不打架**：新服务是 `mcp__agent-desktop__desktop_*`；旧 `@local/dsh-desktop` 插件是裸 `desktop_*` 六件套。**旧插件保留**（它带危险按钮与提权窗口拒绝），但能力弱：无截图、Python UIA、自绘界面同样读不到。**新活一律用新服务。**

## 3. 能力实测（决定"要不要用它"的三组证据）

| 目标 | 读到的控件 | 结论 |
|:--|:--|:--|
| 记事本（Win32 标准控件） | 6 个，含文本编辑器/滚动条/按钮，带 automation_id | ✅ 完整可读可写 |
| **上货台 v0.5.3（Qt / PyInstaller）** | **103 个**，`ref_count:103`，含关键词输入框（值「户外棋牌」）、滚动/页数/间隔 spinbox、AI 复核复选框、⚙ 设置、开始采集按钮，控件自带 `QApplication...CollectTab...` 稳定 ID | ✅ **自动上货可全语义驱动，不用截图猜坐标** |
| Everything（自绘） | 1 个，只有 TitleBar | ❌ 走视觉兜底 |

**为什么上货台能读**：Qt 控件暴露 UIA，且程序给每个控件设了 `setObjectName`（`QApplication.MainWindow...`），比坐标稳定得多——窗口挪位置、分辨率变化、软件改皮肤都不受影响。

## 4. observe → act → verify 闭环（Windows 必守）

```
① desktop_status                         权限 / 平台 / 当前 snapshot
② desktop_list_windows                   拿 window_id（同名多窗口必须指定，否则 AMBIGUOUS_TARGET）
③ desktop_snapshot --window-id <id> -i --compact   拿 @sXXXX:eN ref
   大窗口先 --skeleton --compact 再 --root <ref> 钻，省 token
④ desktop_find / desktop_get             按 role/name/text 精确定位，读值确认
⑤ desktop_click / desktop_set_value     动作（默认 headless，不抢焦点、不挪鼠标）
⑥ desktop_snapshot 重读同区             验证结果，不许"点了就算成功"
⑦ desktop_wait --text / --event         异步步骤等真实状态，禁止 sleep 硬等
```

**Windows 六条坑**（`desktop_skills_get name=platform` 有全文）：
1. PowerShell 里每个 ref **必须加引号** `'@s8f3k2p9:e1'`——裸 `@` 是 splatting 运算符会被吃掉；MCP 工具传字符串不受影响。
2. **最小化窗口读不到**（全 offscreen），先 `desktop_restore`，别动不动 `focus_window` 抢前台。
3. **提权窗口（标题带"管理员:"）跨 UIPI 读不到/点不动**；Session 0、锁屏、安全桌面全不支持。
4. **双胞胎按钮**：同名同角色的多个按钮 → `AMBIGUOUS_TARGET identity_not_unique`，只能用 `--headed mouse-click --xy` 选，或改点唯一控件。
5. `type`/`right-click`/`double-click`/`focus` 需 `--headed`；填值优先 `desktop_set_value`（语义、headless）。
6. **只在 `disposition.retry == safe`（`not_delivered`）时重试**；`delivered_unverified` 也可能已经点上了，重复点会触发两次采集/两次提交——先重读状态再决定。

**每次 UI 变化后 ref 全部作废**（`STALE_REF`），重新 snapshot 拿新 ref，不许复用旧编号。

## 5. 上货台自动化配方（已实测）

```
窗口标题：上货台 v0.5.3        pid 随启动变，用 desktop_list_windows 按 title 找
主流程页签（截图 + 树已对齐）：
  1 采集初筛 → 2 商品卡导入 → 2.5 商品库 → 3 商品精筛 → 4 检测打码
  → 4.1 主图人工审核 → 4.9 主图 AI 重做 → 5 出表
采集初筛关键控件（CollectTab.*，全部带 ID）：
  QLineEdit   关键词       当前值「户外棋牌」
  QSpinBox    滚动=6 / 页数=1
  QDoubleSpinBox 翻页间隔=2.0 秒
  QCheckBox   旗舰店名自动收品牌(checked) / AI 复核(unchecked)
  QPushButton 开始采集(Primary) / 停止 / 导出当前页签 / 入 URL 包初筛
  ⚙ 设置     Header.QToolButton
启动：<dist>\上货台\上货台.exe（PyInstaller，要脱离输出管道启动，否则父进程挂住）
```

**闭环示例**（把关键词改掉再跑，全程语义）：
1. `list-windows` → `window_id`
2. `snapshot -i --compact` → 找 `CollectTab.QLineEdit` 的 ref
3. `set_value <ref> "新词"` → `get` 读回确认
4. `find name="开始采集"` → `click` → **`wait --text` 等运行日志出现新行**（别 sleep）
5. `snapshot` 读统计卡片（采集卡片 / 保留·可上货 / 剔除·不要 / 耗时）核结果

⚠️ 「开始采集」是**真实业务动作**（会开本地链路、翻淘宝页）。演练时先确认 9109 服务状态与关键词，别把它当测试按钮乱点。

## 6. 视觉兜底（主人说的「过不去的坎用图像识别」）

本机没有名为 Computex 的组件（全盘无匹配）；这一档实际由现成能力承担，**不用另装**：

```
① desktop_screenshot --window-id <id> <保存路径>    实测出图 1182×852 PNG
② 视觉识别：http://127.0.0.1:8899/  Vision API（实测 HTTP 200）
            或 skill `modlens`（图片内容给我看）/ RapidOCR（本地 CPU ~0.5s/图）
③ 拿到按钮中心坐标 → mouse-click --headed --xy X,Y（坐标点击必须 headed）
④ 再 desktop_screenshot / snapshot 验证结果
```

历史资产（别重复造）：`vision-mcp`（103:8899，Florence / OCR）、`qwen3-vl:8b`（Ollama，冷启动分钟级，不适合日常）、记忆胶囊 `cc-vision-mcp-six-agents-setup.md`。
**Electron/CEF 软件优先 CDP**（`--remote-debugging-port` 读 DOM），比截图更稳——但网页自动化仍归 ego lite。

## 7. 边界与规矩

- **网页永远走 ego lite**，agent-desktop 的 `launch` 不许拿来起浏览器跑网页自动化（AGENTS.md ★）。
- **不碰凭据**：政府/电商站点一律人工登录，工具只接管已登录窗口（历史决策，方案 A）。
- **危险按钮**：删除 / 卸载 / 格式化 / 重置 / 关机 / 重启 / 注销 / 清空 —— 旧插件有硬拒绝，新服务没有这层，**由执行者自己守住**，不可逆动作先留痕。
- **截图/剪贴板/命令输出可能含私密内容**，别写进公开日志或上传到公网（报告站规则除外）。
- 截图、临时产物只落 `D:\DSH_Cache\cache\tmp`（路径纪律），不写 C 盘。
- 交互会话必需：计划任务 / 服务 / 锁屏状态下这套工具全部失效，别拿它做无人值守断言。

## 8. 装完怎么验（复跑清单）

```powershell
agent-desktop version                 # 1.2.0
agent-desktop status                  # accessibility=granted
agent-desktop permissions
python -c "import yaml; d=yaml.safe_load(open(r'I:\DSHHome\cordis.patch.yml',encoding='utf-8')); print([x['insert'][0]['config']['serverName'] for x in d])"
# → ['codegraph','craft','agent-desktop']
```

MCP stdio 探活脚本：`D:\DSH_Cache\cache\tmp\ad_mcp_probe.py`（initialize + tools/list，实测 67 工具）。
**cordis.patch.yml 写入后 Host 会热挂载**（实测：配置 01:49:06 写入 → MCP 进程 01:49:09 启动，全机仅一处 serverName、仅一个进程）；当前会话即可用 `mcp__agent-desktop__desktop_*`。重启 DSH 后按配置常驻。
