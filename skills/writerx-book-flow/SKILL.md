# 章节流程（WriterX 内化版）

把 Link OS 作者自写的几个补丁脚本搬进 WriterX，补 InkOS 原生缺失的能力。
**不带它的控制台界面，不带 qingmo-4 那本书的任何设定。**

## 解决的问题

InkOS 的 `story/brief.md` / `story/current_focus.md` 是**全书单例**。写第 N 章时若仍是
第 N-1 章的内容，新章会照着旧章写（原作者实测：第 2 章重复第 1 章、第 3 章用上旧规划）。
所以每一章必须有自己那份 brief 与 focus，开写前切过去。

## 为什么不能照搬原脚本

`_章焦点生成.py` 里约 80% 的文案是 **qingmo-4 专属规则**：

| 原脚本写死的 | 别的书 | 照搬的后果 |
|---|---|---|
| 目标 11800 字、硬区间 10000–13500 | 3000 字 | 篇幅直接错 4 倍 |
| 第一人称限知 | 第三人称限知 | 视角写反 |
| 情色配额 25–35%、每章 2–3 场 | 60–70% 篇幅 | 主菜写没了 |
| 「大伟确认真相」 | 无此人 | 凭空多个人物设定 |
| 「玄关换鞋／凉掉的面」等废稿禁令 | 无关 | 无意义约束 |
| 段落 110–135 段、均长 65–85 | 段落约字数÷50 | 排版规则冲突 |

**本版只搬机制，规则全部从书里读，脚本不持有任何一本书的设定。**

## 命令

```powershell
$py = 'C:\Python313\python.exe'   # WriterX 本机可用 Python；旧写的 F:\Users\...\AppData\Local\Programs\Python\Python313 在本机不存在
$f  = 'F:\Users\Administrator\AppData\Roaming\WriterX Hermes\dsh-home\skills\writerx-book-flow\flow.py'

& $py $f show  --book <书目录> --ch 2          # 看本章解析出什么（不写文件）
& $py $f build --book <书目录> --ch 2          # 生成本章三件套
& $py $f build --book <书目录> --ch 2 --force  # 覆盖已存在
& $py $f build --book <书目录> --ch 2 --dry-run
& $py $f check --book <书目录> --ch 2          # 体检已生成的焦点
```

`--book` 接受书目录本身或它的 `story/` 子目录，不写死任何书。

## 每章三件套（独立落盘，不靠单例）

```
story/focus/chNN.brief.md     本章创作 brief（唯一权威）
story/focus/chNN.focus.md     本章焦点（验收清单）
story/focus/chNN.state.json   来源、字数、规则路径、内容指纹
```

`state.json` 里的 `fingerprint` 是本章卡片内容的 SHA1，用来判断「卡改了没、焦点要不要重生成」。

## 本章内容从哪来（按优先级）

1. `story/focus/chNN.card.md` —— 本章事件链卡（推荐）
2. `story/current_focus.md` —— 若卡上的章号与目标章一致
3. `story/outline/story_frame.md` —— `### 第 N 章` 分章结构（Link OS 原格式）

**三者都没有就明确报错退出，绝不静默套默认值**（任务书硬要求）。

卡片节名允许带括号说明与后缀（「副事件（必须与主事件有利益交叉）」「事件链八步」都能认），
因为卡片是作者手写的，精确匹配会静默丢掉整节内容。

## 规则从哪来（引用真源，不复述）

| 项 | 来源 |
|---|---|
| 每章字数 | `book.yml` 的 `chapter_words`，回落 `book.json` |
| 硬规则 | `story/book_rules.md`（brief 里列章节名，要求开写前整篇过一遍） |
| 文风 | `设定/文风.md`（回落 `story/style_guide.md`） |
| 本章专属约束 | 卡片里的「硬约束」节 |

脚本不复述、不概括任何一条规则——概括规则是走样的第一步。

## 已核实的环境事实

- `books/zhutian-v10` 是 **Junction**，指向作品目录；`fsutil hardlink list` 对作品目录
  与书库入口返回**同一条物理路径**。
- 因此 InkOS 引擎（读 J 盘入口）与 WriterX（写 G 盘入口）**共用同一份 story 数据**，
  天然同步，不存在两份副本分叉的问题。
- 本次实测书目：`诸天1.0`，3000 字/章，第 1 章事件链卡 8 条情节，解析两处入口结果一致。

## 验收记录

| 测试 | 结果 |
|---|---|
| 第 1 章事件链卡解析 | ✓ 8 条情节、一句话、钩子、硬约束全部读出；两处入口结果一致 |
| 第 1 章渲染（dry-run） | ✓ brief 2271 字 / focus 2087 字 / state.json；正确读到 3000 字目标与两处规则真源 |
| 第 2 章缺内容来源 | ✓ `show` 与 `build` 均报错退出 1，列出三种补齐位置，未套任何默认值 |

## 阶段二：切章器 + 场景连接器（已完成）

### `switch.py` 切章器

把某章独立三件套**投影**到 InkOS 引擎实际读取的 `story/current_focus.md` 与 `story/brief.md`。

```powershell
& $py $s switch  --book <副本目录> --ch 2 [--dry-run]
& $py $s status  --book <副本目录> --ch 2
& $py $s restore --book <副本目录>
```

安全设计：副本根目录必须存在 `.writerx-test-copy` 标记，否则**拒绝写引擎读取位**
（正式书库没有该标记，天然防误操作）。每次投影前整份备份到
`story/focus/backup/<时间戳>/`，`restore` 从最近备份恢复。绝不动正文。

配套修正：`flow.py build` 会把来自单例 `current_focus.md` 的内容**固化成
`chNN.card.md`**。否则切章后单例变成焦点文本，下一轮 build/show 就解析不到本章——
这正是「单例不能当唯一状态来源」的实际危害。每章因此是四件套：
`card.md` / `brief.md` / `focus.md` / `state.json`。

### `scene_link.py` 场景连接器

从书里读条件 → 调**本地**推演引擎（不打 HTTP）→ 施工图按 `scene_id` 关联 `slot_id`。

```powershell
& $py $l probe  --book <书目录> --ch 2                 # 只报告探测到什么
& $py $l link   --book <书目录> --ch 2 --dry-run
& $py $l link   --book <书目录> --ch 2                 # 真写施工图
& $py $l link   --book <书目录> --ch 2 --debug-values  # 打印各轴真实允许值
```

输入：`story/focus/chNN.scenes.json`，每场含 `scene_id` / `tag` / `facts` /
`note` / `slot_id` / `target_chars`。输出：
`chNN.scene_table.md`（受管区块，splice 只替换区块、区块外一个字不动）
与 `chNN.scenes.result.json`（机器可读契约）。

**四条硬保证**

1. **三态严格分开**：配置明确写 → `locked`；从书里读出 → `given`（不锁定）；
   其余 16 轴全部 → `unknown`，绝不猜。原版教训：全文搜关键词会把「未来妹夫」
   误判成科幻时代，一旦进 locked 就是拿假事实喂模型。
2. **真实字段名 + 真实值表**：`allowed_values()` 直接从引擎规则库读
   （`场景类型.json["类别"]` / `关系.json["关系"]` / `因素.json["轴"]`），
   不另编白名单。实测 19 个 type、24 个 rel、7 根调制轴取值全部读到。
   引擎 `FIELDS` 里 **16 轴只有 baseline 自带枚举**，其余 15 轴不做值校验，
   所以这一层必须自己补，否则非法值会被静默收下。
   注意规则库内部轴 id 是 `exposure` / `partner_stance`，API 键名是
   `exp` / `partner` —— 发内部名会被拒（原版桥一直栽在这里）。
3. **施工图可复现**：选场会 `random.choice` 抽签，同一 `scene_id` 两次可能出不同
   骨架。按「书｜章｜scene_id｜条件」固定随机种子，指纹稳定，契约才成其为契约。
4. **年代只认明确来源**：优先「时代：」这类声明式写法；读不到再认
   「2006 年的上海」这类明确年份叙述，且只标 given。相对词（未来、后来）一律不认。

### 阶段二验收记录

| 测试 | 结果 |
|---|---|
| 副本上 build → switch → status | ✓ 卡片固化、投影、状态四项全 ✓ |
| restore 从备份恢复单例 | ✓ |
| 同一 scene_id 连跑两次 | ✓ 骨架与 fingerprint 完全一致 |
| 非法值 `rel=查无此亲` | ✓ 报错退出 1，列出 24 个合法值 |
| 内部字段名 `exposure` | ✓ 报错退出 1，要求用真实键名 |
| 年代自动探测 | ✓ brief 里「2006 年的上海」→ `modern`，given 不锁定 |
| 多项目隔离 | ✓ B 本改书卡（5000 字）与人物库后，两本各自读各自资料、各自出图，A 本契约未被改动 |
| 正式书库未改动 | ✓ current_focus / brief 哈希仍为 `8DE255D8B644` / `DA9EB9D400B6` |
| 受管区块幂等 | ✓ 第二次 link 为「替换受管区块」而非重复追加 |

### 已知限制（不是 bug，是书的资料缺口）

- `stage / where / temp / goal / level / witness` 六轴规则库里**没有值表**，属自由文本，
  连接器不做枚举校验；`where=客厅` 这类值引擎会照收。
- 书里**没有 W0–W3 世界基线声明**，也没有「时代：」声明式写法，
  `baseline` 因此进 unknown。要让它自动给值，需要作者在 `book_rules.md` 补一行声明。
- 以上阶段**未调用云端模型、未做真实改写与合并**，按作者选择留到下一阶段。

## 阶段三待办（需作者确认后动）

- **连写驱动 + 验收**：逐章切焦点 → 写 → 检查 → 不过关就停（含重叠检测与失败回滚）。
- **FleshOut 真实闭环**：云端 API 真调 → 识别落点 → 定点改写 → checker → 合并 → 回写。
- **年龄锚定器审计与接入**（任务书列为专业场景处理前的硬校验）。
- **统一 Story Contract**：内部已有等效结构（见下），不另起炉灶。

## 关于统一 Story Contract

任务书要求「先检查内部是否已有等效结构」。检查结果：**已有**。
内化的场景推演引擎返回的施工图自带：

`shot_id`（book::ch::scene）· `fingerprint` · `skeleton.id/name/beats/negative/fit_when/avoid_when`
· `axes_used`（16 轴实际取值）· `shape`（强度档、篇幅系数、禁止项）
· `inputs.values/origin/locked/preferences/unknown/forbidden` · `render.text`
· `rule_version` / `service_version` / `conflicts` / `warnings`

`beats` 即节拍、`axes_used` 即轴、`shot_id` 即定位、`fingerprint` 即版本。
缺的只是 `entry_contract` / `exit_contract` / `target_chars` / `slot_id` 四个装配字段——
**应当给施工图加一层薄封装，不要新建第二套互不相通的场景状态。**

---

## 一键本地回归 `verify_all.py`

```powershell
& <python> verify_all.py
```

串起三个技能的本地自检：推演引擎 14 次对拍、加料引擎自检、
年龄闸正反例、本章硬约束闸正反例。**不调模型、不产生费用、不写正式书库**，
输出 `verify_all.last.json`。反例项按「预期拦截」判定，缺测试副本产物时自动跳过。

实测 6/6 通过，约 1.8 秒。