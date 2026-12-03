# 场景推演引擎（WriterX 内化版）

把原 `9136 场景推理器` 的推演算法与规则库整包搬进 WriterX，**不依赖任何端口服务、不需要启动任何快捷方式**。
输出与原服务逐字一致（已对拍验证）。

## 什么时候用

- 要写荤场 / 情色场景，需要先出一张「施工图」（骨架 + 节拍 + 变形 + 红线 + 篇幅）
- 要判断某段正文有没有踩九条红线
- 要给加料器（FleshOut）或正文引擎提供结构骨架

## 命令

```powershell
$py = 'F:\Users\Administrator\AppData\Local\Programs\Python\Python313\python.exe'
$cli = 'I:\DSHHome\skills\writerx-scene-engine\cli.py'

& $py $cli state                      # 引擎自检：版本、规则库计数
& $py $cli skills                     # 骨架库清单（25 副）
& $py $cli derive payload.json        # 出结构化施工图（JSON，含节拍与指纹）
& $py $cli text   payload.json        # 只出施工图纯文本（给模型当提示词）
& $py $cli inject type=full rel=couple stage=已确立 where=私密 temp=2 goal=给满足 level=2
& $py $cli check  正文.md              # 九条红线体检
& $py $cli verify --times 14           # 与 9136 对拍（服务在时才有效）
```

## 16 项条件字段（键名必须精确，写错会被静默丢弃）

| 键 | 含义 | 默认 | 可选值 |
|---|---|---|---|
| `type` | 场景类型 | full | kiss / touch / embrace / bath / dress / massage / tipsy / bed_share / peek / public_secret / tension / private_contact / roleplay / feeding / share_warmth / after_wash / full / command / status_display |
| `rel` | 关系 | couple | couple / lover / boss / colleague / teacher / mother_son / mother_daughter / father_daughter / sisters / stranger / master_servant / mother_in_law / father_in_law / sister_in_law / sibling / step_father_daughter / step_mother_son / father_in_law_son / brother_in_law / uncle_niece / landlord_tenant / creditor_debtor / doctor_patient / coach_student |
| `stage` | 关系阶段 | 已确立 | 陌生 / 熟人 / 暧昧 / 已确立 / 质变后 |
| `where` | 场所 | 私密 | 浴室 / 办公室 / 床上 / 车内 / 半公开 / 公开 / 私密 |
| `temp` | 情绪温度 | 2 | 0–4 |
| `goal` | 本场目的 | 给满足 | 给满足 / 留悬念 / 推进关系 / 埋伏笔 |
| `level` | 强度档 | 2 | 0–4（0 暗示 / 1 边缘 / 2 完整 / 3 加重） |
| `baseline` | 世界基线 | W1 | W0 / W1 / W2 / W3 |
| `witness` | 旁观结构 | none | — |
| `time` | 时间压力 | normal | — |
| `crowd` | 人数结构 | solo | solo / one_many 等 |
| **`exp`** | **公开程度** | closed | closed / half / seen |
| `dark` | 暗度 | normal | — |
| `pain` | 痛感 | none | — |
| **`partner`** | **伴侣立场** | none | none / unaware / suspicious 等 |
| `era` | 年代 | modern | modern 等 |

⚠️ **两个易错键**：是 `exp` 不是 `exposure`，是 `partner` 不是 `partner_stance`。
原加料器的桥 `sched.py` 就写错了这两个，导致这两根轴一直是死的（已实测确认）。

## 怎么喂

`derive` 吃一个 JSON：

```json
{
  "book": "诸天1.0",
  "chapter": 2,
  "scene": 1,
  "facts": { "type": "full", "rel": "mother_in_law", "level": 3, "exp": "closed" },
  "locked": ["rel"],
  "unknown": ["witness", "dark"],
  "events": "preview"
}
```

规矩（引擎强制）：
- `facts` 里没给的键**必须**列进 `unknown`，否则会被记一条 warning
- `locked` 里的字段不许为空，空了直接报错
- `forbidden` 里的字段不许给值
- `events` 只接受 `preview` / `commit`；`commit` 才写去重历史，预演一律 `preview`

## 结构

```
服务/服务.py       ← 原样搬运（提供 _derive / _select / build_inject / check_text）
调度器/            ← 选场 / 注入 / 自检 / 氛围镜 / 调制 / 推演
数据/*.json        ← 规则库（骨架 25 / 场景类型 19 / 关系 24 / 强度档 4 / 红线 9 / 因素 16 轴）
cli.py             ← 入口
verify.py          ← 对拍器
```

## 随机性说明（对拍时必须考虑）

- 选场在多副骨架并列时 `random.choice` 抽一张 → 两次调用骨架不同属正常
- 参考素材用 `ORDER BY RANDOM() LIMIT n` → 素材条目每次不同属正常
- 除这两处外，**规则渲染部分逐字确定**，对拍时摘掉素材段再比

## 素材库

素材来自拆书产出的 SQLite，路径由环境变量 `SUCAI_ROOT` 指定；没有素材库时素材段为空，不影响骨架与红线。

## 与原服务的关系

算法、规则库、渲染全部同源。本技能存在后，**不需要再启动 9136**。
原服务保留不动，仅用于对拍回归（改规则库后跑一次 `verify.py` 确认没走样）。
