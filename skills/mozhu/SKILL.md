---
name: mozhu
description: 墨枢（PlotPilot 本地小说引擎）全流程操作技能 —— 建书、灌设定、写文风样本、按配方直写章节骨架、开推演、验状态。当主人说「用墨枢写一本 / 让它推演 / 这本大纲不对 / 拿这篇范文仿写 / 墨枢又不动了」时使用。Use when driving the local PlotPilot novel engine through its HTTP API instead of its GUI: creating a book, loading bible data, injecting style samples, forcing a hand-authored chapter skeleton, running macro planning, or diagnosing why generation stalls.
---

# 墨枢（PlotPilot）操作技能

**一句话：不要打开界面点鼠标，全部走 `http://127.0.0.1:8005/api/v1`。**

## 铁则（先读这五条）

1. **界面不该用来干活。** 338 条接口全在 `/openapi.json`，前端壳还停在 6-10 打包版，很多新功能界面上根本没有。**先查接口，再考虑界面。**
2. **必须用桌面壳 `plotpilot.exe` 启动。** 用 `tools\start_backend.bat` 会落到死库 `D:\SimonApp\novel_projects\PlotPilot\data\plotpilot.db`，表现为「数据全丢了」——其实只是看错库。活库在 `F:\Users\Administrator\AppData\Roaming\com.plotpilot.desktop\data\plotpilot.db`。
3. **推演只出结构，不出正文。** 别指望宏观推演给你成稿。要正文另走 `generate-chapter-stream`（已知会崩，见 §6）。
4. **想让章节结构像某篇范文，绝不能用 macro/generate。** 规划器只会按时序线性铺，它想不出「第一章就开场在高潮、往事靠插叙」。**必须用手写骨架（§4）。**
5. **改任何东西前先 `--dry` 干跑，改完回读校验。** 判据是「读取侧有数据」，不是「接口返 200」。

## 1. 体检现状

```powershell
python 墨枢填录.py --audit <novel_id>          # 缺什么一目了然
python _墨枢骨架.py --novel <novel_id> --show  # 打印结构树
```

## 2. 建书 + 灌满设定（一条命令）

```powershell
python 墨枢填录.py --fill fills\xxx.json          # 建书+写bible+灌文风样本+体检
python 墨枢填录.py --fill xxx.json --dry          # 只校验配方
python 墨枢填录.py --copy-bible 源ID --to 目标ID   # 同宇宙续作，设定一键搬
```

**配方 `fills\*.json` 的六字段就是界面上的「市场分区 + 四项写作原则」：**

| 字段 | 界面上的位置 |
|:--|:--|
| `genre` | 类型（大类/细分主题） |
| `world_preset` | 世界观基调 |
| `story_structure` | 01 剧情结构 |
| `pacing_control` | 02 节奏把控 |
| `writing_style` | 03 写作风格 |
| `special_requirements` | 04 特殊要求 |

**这六个字段可以直接填任意文案，不依赖分类表里有没有某个子项。** 分类下拉里看不到「成人」也不影响——那只是前端壳旧了。

## 3. 三种结构化内容的写法

### 3.1 设定集（bible）

```powershell
python _墨枢填设定.py <novel_id> <bible.json>
```

**必守三条：**
- **PUT 前必须先 GET 一次**（GET 是 `get_or_create`，不先 GET 会 404）
- 条目 **id 不能沿用源书**（UNIQUE 冲突 500），但**也不能删**（pydantic 422 必填）
- 正解：把 id 里的源前缀换成目标 book 的前缀

**PUT 是清空重建，不是合并。** 五类（world/characters/locations/timeline/style）必须一次传全。

### 3.2 文风样本（仿写的命门）

```powershell
python _范文采样.py <范文.txt> --n 3     # 自动挑有对话+动作+感官词+长度的段
```

再 `POST /novels/{id}/voice/samples`，body 四个字段：`ai_original` / `author_refined` / `chapter_number` / `scene_type`。

**⚠️ 已知缺口**：样本进了 `voice_vault`，但 `voice_fingerprint` 表可能仍为 0 行（指纹未计算）。**灌完必须去指纹表核实，不能只看样本数。**

### 3.3 章节骨架（本技能的核心）

```powershell
python _墨枢骨架.py --novel <id> --spec 骨架.json --dry   # 干跑校验
python _墨枢骨架.py --novel <id> --spec 骨架.json         # 清空重建
python _墨枢骨架.py --novel <id> --show                   # 回读
```

**配方格式（缩进即 part→volume→act）：**

```json
{
  "novel_id": "novel-xxx",
  "clear": true,
  "tree": [
    {"type":"part","number":1,"title":"那杯酒","desc":"第一部说明",
     "children":[
       {"type":"volume","number":1,"title":"休息室","children":[
         {"type":"act","number":1,"title":"走廊里的电话","desc":"幕说明"}
       ]}
     ]}
  ]
}
```

**接口真实形状（写脚本时照这个解析，别猜）：**

```
GET  /novels/{id}/structure          → {"novel_id":..,"tree":{"nodes":[嵌套 children]}}
POST /novels/{id}/structure/nodes    → {"success":true,"node":{"id":"node-xxxx"}}
DELETE /novels/{id}/structure/nodes/{node_id}   → 先删子后删父
```

## 4. 让结构「像某篇范文」的正确做法

**错误做法**：写梗概 → `macro/generate` → 得到线性铺的 27 幕（婚礼排到第 7 卷）。

**正确做法**：**先读范文的真实叙事顺序，再手写骨架，让它只填细节。**

```
① 读范文第一章，量出它「第一屏发生什么」
   └ 例：《青魔冷枪》第一章 = 婚礼当天休息室，创业史全靠插叙
② 把范文的时间线拆成「现在线」和「回忆线」
③ 骨架里把「现在线」放在第 1 部第 1 卷，回忆线压成第 2 部
④ 写完 --dry 校验，再重建
⑤ 之后的「幕→章」只填细节，不改结构
```

**判据：第 1 卷第 1 幕的标题，应该等于范文第一屏的场景名。** 如果不等于，说明结构又在拖拉。

## 5. 推演与幕→章

```powershell
python 墨枢填录.py --run-macro <novel_id>      # 开推演并轮询
```

```
POST /planning/novels/{id}/macro/generate      → 3部9卷27幕，约 167 秒
POST /planning/novels/{id}/macro/confirm       → 确认（会覆盖手写骨架，慎用）
POST /planning/acts/{act_id}/chapters/generate → 幕→章
```

**⚠️ `macro/confirm` 会把你手写的骨架覆盖掉。** 想保骨架就别 confirm；要正规的章节列表就走 `acts/{id}/chapters/generate`。

## 6. 正文生成（已知会崩，操作前先知道）

```
POST /novels/{id}/generate-chapter-stream
  必填：chapter_number(int>0) + outline(str)   ← 少 outline 直接 422
  实测：流式事件 planning → context → script，约 24.6 秒连接重置，
        随后后端进程消失（无 Traceback，日志时间戳早于崩溃）
```

**进程消失 ≠ 异常退出。** 有 Traceback 才是抛异常；无 Traceback + 进程不存在 + 端口无监听 = 被硬杀。

**已知历史上成功过一次**（`novel-1792944884270` ch=1，118.93s 跑完章后全流程）。遇到崩溃优先用**对照法**：拿这本成功书做基准，逐项排除变量，别盲目重试。

**替代路径**：`hosted-write-stream`（先出章纲再出正文，绕开 script 阶段）、`autopilot/start`（走 StoryPipelineRunner）。

## 7. 排障速查

| 症状 | 先查什么 |
|:--|:--|
| 改了提示词没反应 | 广场写操作不清 `PromptRegistry` 缓存（TTL 300s）；等 5 分钟或直接改库 |
| 分类下拉里看不到新项 | 前端 bundle 旧（6-10 打包），需 `tauri build`；不影响接口 |
| 数据全空 | 启动方式错了，落到死库；改用 `plotpilot.exe` |
| 推演结果被模型改结局 | 模型取向问题，重推无用；改用手写骨架 + 只让它填细节 |
| `conflict_density=0.0` | 对「无外部反派」的作品是**期望值**，不是缺陷 |
| 接口返 200 但没生效 | 去下游表/读取接口核实，别信写入返回值 |

## 8. 常用只读检查

```powershell
# 所有能写数据的接口（14 处，已普查）
Invoke-RestMethod "http://127.0.0.1:8005/openapi.json" | % {$_.paths.PSObject.Properties.Name} | ? {$_ -match 'novels|bible|structure|planning'}

# 活库直查（只读，后端在跑时用 mode=ro 避免锁）
python -c "import sqlite3;c=sqlite3.connect(r'file:F:\Users\Administrator\AppData\Roaming\com.plotpilot.desktop\data\plotpilot.db?mode=ro',uri=True);print(c.execute('select count(*) from story_nodes where novel_id=?',('NOVEL_ID',)).fetchone())"
```
