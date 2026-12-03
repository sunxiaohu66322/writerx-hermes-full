---
name: brain-bridge
description: WriterX 隔离版检索桥，只指 WriterX 自己的记忆根，不读 DSH 记忆。新对话查记忆优先用 wx-memory。
---

# brain-bridge（WriterX 独立 skills 副本 · 隔离版）

> 本份只服务 WhiteX。DSH 共享区那份 brain-bridge 保持原样、互不干扰。
> 完整的小号记忆检索请用 `wx-memory`。下面旧描述若提到 DSH 侧路径一律作废，以本目录 config.json 为准。

---
---
name: brain-bridge
description: 接入主机统一记忆库、Vicky Wiki 与 Obsidian 知识库的检索桥。需要回忆"以前做过什么/踩过什么坑/怎么解决的"、查找主人历史经验胶囊、Vicky 提炼好的知识词条、项目档案、技术笔记、每日复盘、网页剪藏，或按关键词在记忆库与知识库中取证时使用。Use when a task needs past experience, prior decisions, lessons learned, the user's own notes, Vicky Wiki entries, project archives, or any fact that lives in the host memory library (I:/.hermes/memories), the Vicky Wiki (00-Wiki), or the Obsidian vault rather than in the current repo.
---

# brain-bridge — 记忆库 / Vicky Wiki / 知识库接入桥

把主机上三处外部知识源变成可直接取证的检索目标：

| 数据源 | 位置 | 内容 |
| :-- | :-- | :-- |
| `memory` | `I:\.hermes\memories` | 统一记忆库：L1 经验胶囊 + 铁律（INDEX.md 索引、MEMORY.md 一级索引、daily 复盘） |
| `vicky` | `…\obsidian\10-AI互动库\00-Wiki` | **Vicky Wiki**：整理器持续提炼的知识词条（`vicky/concepts/` 765 篇 + `hermes-mirror/` 227 个）；`_index.md` 总目录、`_log.md` 运行日志 |
| `vault` | `G:\Users\Administrator\Documents\BaiduSyncdisk\obsidian` | Obsidian 主知识库：1900+ 个 md（00-09 编号区 + 10-AI互动库 + 项目档案/知识沉淀/每日摘录/网页剪藏） |
| `vaultAiHub` | 上面那棵树的 `10-AI互动库` 子树 | 只搜 AI 互动库时用 |

`vaultAiHub` 是 `vault` 的子目录，所以默认 `--source all` 只走 `memory + vault`，不会重复命中同一文件。

## ⚠️ 名词先对齐（2026-10-08 主人指令，踩过坑）

| 名词 | 是什么 | **不是什么** |
| :-- | :-- | :-- |
| **Wiki** | 一个**知识层**（`00-Wiki/`，Karpathy LLM Wiki 模式） | 不是软件、不是模型 |
| **Vicky** | 维护这个 Wiki 的**角色名**（薇琪，Wiki 谐音） | **不是向量模型**、不是智能体 |

**四条通道，一个目标 —— 全是渠道，不许混**：① 对话归档（`I:\.hermes\memories`）
② 抖音采集（`9100/douyin`）③ Obsidian 项目档案（经 9150 整理器提炼成词条）④ 101 记忆管家（`8791`）。
**它们都汇入「让 AI 更懂主人」这一个目标。** 详见记忆库 `wiki-vicky-知识库体系-通道说明.md`。

⚠️ **别再说「Vicky / Wiki 不存在」** —— 动手前先查，用 `brain.py search --source vicky` 或直接列目录。
**「我没搜到」≠「它不存在」**：用错工具（例如只匹配文件名的搜索去找一个文件夹）就会得出假结论。

## 何时用

- 任务开始前查历史：改配置、修 bug、部署服务、造轮子之前，先确认主人以前是否做过、是否踩过坑。
- 主人说"你记得吗 / 之前不是做过 / 去找一下我的笔记"。
- 需要引用主人自己的项目档案、技术笔记、每日复盘作为证据。
- 需要确认某条铁律或约定的原文（记忆库里的铁律文件是权威来源）。
- **需要某个主题的"提炼结论"而不是原文时 → 先查 `vicky`**（词条是压过的结论，一页顶十页原料）。

## 命令

脚本：`scripts/brain.py`（Python 3，纯标准库）。以下 `<skill>` 指本技能目录。

```powershell
# 数据源可用性 + 规模自检
python "<skill>\scripts\brain.py" status

# 跨库关键词检索（多词=全部命中；双引号内为整短语）
python "<skill>\scripts\brain.py" search 网银 输入框 --limit 8
python "<skill>\scripts\brain.py" search "登录铁律" --source memory
python "<skill>\scripts\brain.py" search 滑块 验证码 --source vaultAiHub --limit 10

# ★ Vicky Wiki 词条检索（知识层的提炼结论）
python "<skill>\scripts\brain.py" search 鲁班 --source vicky --limit 8
python "<skill>\scripts\brain.py" search 记忆管家 --source vicky --limit 8

# 按名读取（胶囊名可省略 .md；也可直接给绝对路径）
python "<skill>\scripts\brain.py" read cc-switch-control-mode-truth
python "<skill>\scripts\brain.py" read "I:\.hermes\memories\INDEX.md" --lines 80

# 记忆库最近改动的主题清单
python "<skill>\scripts\brain.py" topics --limit 30
```

输出里每条命中都带**绝对路径 + 行号 + 片段**，直接用 `read` 工具按行号下钻取原文。

## 检索纪律

1. **先查再动手**：记忆库铁律要求任何 AI 开始任务前先扫索引（`read INDEX.md`）或跑一次 `search`，避免重复踩已记录的坑。
2. **两个词全命中才算命中**：命中率低时减词，不要一次堆四五个词。查不到先换更短的词。
3. **只引用读过的原文**：命中列表只是线索，结论必须来自 `read` 到的内容，并标注来源文件路径。
4. **记忆库优先于知识库**：胶囊是精炼过的结论（含"避坑"区），Obsidian 是详情与展示层。结论与详情冲突时以胶囊为准，并在汇报里说明冲突。
5. **Vicky 词条要看 `updated` 分新旧**：词条 frontmatter 带 `created` / `updated` / `batch`。
   **两篇词条讲同一件事时，以 `updated` 晚的那篇为准** —— 不要拿旧结论当真。
6. **口吻**：主人是中文使用者，汇报用中文，路径用反引号。

## 写入（可选，需谨慎）

默认只读。需要把本次经验落成胶囊时：

```powershell
python "<skill>\scripts\brain.py" write --name dsh-xxxx.md --content "## [关键词] 场景
- 触发: ...
- 判断: ...
- 行动: ...
- 避坑: ...
- 详情->: 相对memories/的路径"
```

约束（记忆库铁律，脚本会拦）：

- 必须含 `触发:` 与 `行动:` 字段，否则拒绝写入。
- 写入前自动过 `I:\.hermes\scripts\memory\validate_capsule.py` 闸门，单条胶囊体 ≤ 800 字节。
- 详情指针禁用绝对路径，用 `memos:tr_<id>` 或相对 `memories/` 的路径。
- 写入登记追加到 `I:\.hermes\memories\L1-bridge-index.md`；**`INDEX.md` / `MEMORY.md` 由主人维护，任何 AI 都不要手改**（AGENTS.md 第四部分）。
- 与主人现有胶囊重复的场景不要新建文件，改更新现有胶囊的"避坑"区。

## Obsidian 项目档案辅助（`archive_helper.py`）

**归档分两处写：记忆库走上面的 `brain.py write`（有闸门）；Obsidian 项目档案
（`10-AI互动库\02-项目档案\` 下的 `A0xxx-*.md`）此前全靠手拼 —— 这个脚本补的就是这一半。**

它**只算编号、只出骨架**，不总结聊天、不判断价值、不调 memhub、不碰规则文件。

```powershell
# 看下一个编号（顺带报出历史撞号）
python "<skill>\scripts\archive_helper.py" next
python "<skill>\scripts\archive_helper.py" next --json      # 机读

# 生成骨架（--dry-run 先看，不落盘）
python "<skill>\scripts\archive_helper.py" new --slug kb-router --title "知识路由" `
  --type 应用项目 --tags "归档,路由" --path "I:/DSHHome/skills/brain-bridge" --dry-run
```

**四条纪律（都由脚本强制）**：

- **编号全局扫描**：`自建资产/归档存档/依附配置/外部引入` 四个子目录一起扫。
  只看一个目录会撞号 —— **这是本工具存在的理由**。
- **独占创建**：文件已存在直接报错退出（码 2），**绝不覆盖**。
- **slug 受限**：只允许小写字母/数字/`._-`（可前导下划线），不含空格与路径分隔符。
- **type 受控**：已知词表见脚本 `KNOWN_TYPES`；填了词表外的值**只提示不阻断**（允许新类型，但要看得见）。

**模板形状**取自库里实际在用的主流写法（302 个档案中 294–301 个都是这个形状）：

```
id / status / type / tags / related / host / port / path
```

⚠️ **不要用 `archive-experience` 那个 skill** —— 它只有 `SKILL.md`、引用的 `archive.sh` 不存在，
是从外部抄来从未落地的空壳。

## 收藏视频检索（`video_search.py`）

**`brain.py` 只扫 md 文件**，所以抖音那批「只有标题、还没转写」的收藏它一条都搜不到。
这个脚本补的就是那一层 —— **只读 `knowledge_pipeline.db` 的 `videos` 表，不建索引、不改 state、不动采集流程**。

```powershell
python "<skill>\scripts\video_search.py" "商品图 白底图 换背景"
python "<skill>\scripts\video_search.py" "换角度 白底图" --limit 5
python "<skill>\scripts\video_search.py" "商品图 换背景" --json   # 机读
python "<skill>\scripts\video_search.py" x --coverage             # 只打四层覆盖率
```

**四条纪律**：

- **只读打开**：`mode=ro`，绝不更新任何 `*_status` 字段。
- **链接是构造的**：`videos` 表**没有 url 字段**，输出里的
  `https://www.douyin.com/video/{aweme_id}` 由 id 拼出，每条都标 `url_note`。**不得当成库中真值引用。**
- **区分「没搜到」与「这层没有」**：某个词在该层 `df=0` 时，脚本会打印
  「标题层零命中词」—— 它意味着内容只在字幕/正文里，**必须换 9123 的 `/api/douyin/kb/search`**，
  而不是继续换关键词。这两件事混淆会得出"视频不存在"的错误结论。
- **IDF 排序**：「商品图」几百条都有，「换角度」可能一条都没有 —— 后者才是线索。

**分层职责（不要混）**：

| 层 | 用什么搜 | 覆盖 |
|:--|:--|:--|
| 标题 / 作者 / 收藏夹 | 本脚本 | 5277 / 5377 |
| 字幕 / 正文 / 知识卡 | 9123 `kb/search`（融合检索） | 513 进向量索引 |

## 维护

数据源路径全部集中在 `config.json`。数据搬迁（例如记忆库换盘）时只改这份配置的 `path` 字段，脚本与本文档不必改。`status` 是搬迁后的验收命令。
