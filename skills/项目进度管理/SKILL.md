---
name: 项目进度管理
description: 统一任务管理中心的项目层操作入口。新建项目（模式A）或结算已有项目进度（模式B）。当主人要"建项目 / 新任务规划 / 更新项目进度 / 结算进度 / 推进阶段 / 记录阶段完成"时使用。
---

# 项目进度管理

统一任务管理中心（9134 图服务 + graph.db）的项目层 Skill。
任务与项目状态的**唯一权威**是 `graph.db`；本 Skill 只做两件事：**理解主人的话 → 结构化 → 调 API 落库**。
绝不直接写库、绝不绕过 API、绝不代主人确认高风险变更（铁律 15）。

## 唯一入口

```powershell
# 全部读写经 9134 HTTP（先探活）：
Invoke-RestMethod http://127.0.0.1:9134/api/health
# 元数据（阶段名 / 证据等级）：
Invoke-RestMethod http://127.0.0.1:9134/api/project-meta
```

服务不通：`schtasks /Run /TN "Task Graph 服务 (9134)"`，等 5 秒再探。还不通就停下报告，不许绕过服务直写 graph.db。

## 判断走哪个模式

主人这段对话在**启动一个新事项** → 模式 A。
主人这段对话在**继续已有项目** → 模式 B。
**分不清 → 先查后建**（模式 A 第 2 步），查到相关的就关联，绝不重复建。

## 模式 A：新建项目

1. **提取**：项目目标（goal）、预期成果、约束、必要的初始任务（只建必要的，任务书：不要一次性规划大量缺乏依据的未来任务）。
2. **查重**：`GET /api/projects`。存在相同或高度相关项目（同名或 goal 明显重叠）→ **不建**，把主人这个新需求作为证据走模式 B 关联旧项目。拿不准就列出候选问主人。
3. **建项目**：`POST /api/projects`，body `{"name","goal","stages"?,` `"conds"?,` `"session_id"?}`。
   - 七个阶段名默认不传（服务端默认：基础准备/核心功能建立/核心功能完善/系统整合/测试与优化/完整产品化/最终验收与长期运行）；项目类型特殊才改名，**推进逻辑不变**。
   - `conds[i]` = 每阶段的完成条件，主人说过就填，没说过留空（不许编）。
4. **建任务**：每个任务 `python 报.py "标题" --status ACTIVE --note "..." --area <领域>`（一律 pending=1，等主人画布点接受）。
5. **挂接**：`POST /api/projects/<pid>/attach` body `{"node_id","stage_no","task_type"}`。
   - task_type：`main`（主线）/ `sub`（子任务）/ `sideline`（支线，不计入主线完成度）/ `indep`（独立项目）。
6. **XMind**：`python 导出xmind.py`（同步规则见该文件头部；主人手写无图标条目永不被覆盖）。
7. **回报**：项目 ID、阶段框架、初始任务清单、XMind 路径。

## 模式 B：更新项目进度（结算）

1. **识别项目**：主人没点名项目 → 按 `GET /api/projects` 列表对照本对话内容匹配；匹配不上 → **问主人，不许猜**。
2. **读旧态**：`GET /api/projects/<pid>`（任务清单、历史 changesets、阶段百分比）。
3. **提取本对话新证据**：完成了什么（有验证输出吗）、失败了什么（原文）、主人的实际反馈、新支线。
   - **去重**：旧 changesets 里已记过的证据不再报。
   - 证据等级判断：有命令输出/文件存在/主人亲口确认 = `verified`；只有你说做好了 = `agent`；只写了代码 = `implemented`；只是计划 = `planned`。**拿不到的按低算，不许为了好看拔高**。
4. **结算**：`POST /api/projects/<pid>/settle`，body `{"evidences":[{node_id, done, progress, note, evidence_level, blocked, reason}]}`。
   - 没有有效新证据 → **不调结算**，回报"本轮无有效新进度，未动百分比"（任务书：不得随意改原有百分比）。
5. **回报变更预览**：changed / skipped / 新 stage_pcts / overall / needs_confirm。`needs_confirm` 里的阶段推进 → 请主人拍板。
6. **主人拍板后**：`POST /api/projects/<pid>/confirm` body `{"changeset","accept","reason"}`（accept=false 也要给 reason）。
7. **XMind**：结算应用后 `python 导出xmind.py`。

## 阶段回退（只在主人明说时）

`POST /api/projects/<pid>/rollback-stage` body `{"to_stage","reason"}` —— **reason 必填**（服务端会拒绝空原因）。

## 边界与禁止

- **不许**绕过 API 直写 graph.db；**不许**替主人点 confirm（needs_confirm 只能人拍板）。
- **不许**把支线工作量算进主线（task_type=sideline 的任务在阶段重算中被排除——挂接时想清楚）。
- **不许**在结算里顺手改任务标题/结构 —— 那是模式 A 的活，或让主人画布上改。
- 观察者/报.py/领域分类的既有规则全部照旧，本 Skill 不碰它们。
- DSH 拿不到完整历史消息时：只用当前上下文里可见的证据，并在回报里写明"仅基于本轮可见内容"；**不许假装读过拿不到的消息**。

## 常见判据

| 问题 | 判据 |
|:--|:--|
| 算不算新支线 | 不直接服务核心目标、不是当前主线的必要依赖、产生独立交付物 → sideline；拿不准问主人 |
| 阶段能不能算完成 | 该阶段全部任务 DONE 且证据 verified，且满足 conds（若写过）→ 服务端会给 stage_complete 提示，仍需主人确认 |
| 进度要不要回退 | 主人明说或出现返工证据；必须带 reason 落库 |
| 同一任务报两次 | 服务端按（进度相同+证据等级相同+非 done）跳过，不会重复算 |
