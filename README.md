# WriterX Hermes（YTX）· 全量源码

这是 WriterX Hermes 的**完整源码树**，由 `ghpush-watch` 每次变更自动同步。
不是架构快照 —— 除依赖 / 缓存 / 密钥 / 大二进制外，全部在。

## 目录

```
app-shell/          Electron 应用壳（app.asar 解包所得：main / preload / renderer / 资源）
profile-hermes/     DSH 的 hermes profile：cordis.patch.yml、package.json、plugins/（自研插件）
   plugins/         armor-llm（破甲层）· scene-gate（场景闸门）
   node_modules/@local/  inkos-panel · local-web · ncse · session-shift（自研 DSH 插件）
skills/             28 个技能（SKILL.md + 脚本 + 资源）
decompose/          拆解器（writerx-decompose）
```

## 技术栈

- Electron 壳 + DeepSeek Harness（DSH）内核
- 插件是 Cordis patch 形式（`cordis.patch.yml` 里 `insert` 行）
- 技能为 markdown 驱动的 agent skill

## 读法建议（给外部 AI）

1. 先读 `profile-hermes/cordis.patch.yml` —— 它是整套能力的总装配图
2. 再看 `profile-hermes/plugins/*/lib/index.js` —— 每个自研插件的实现
3. `skills/*/SKILL.md` 是被 agent 调用的流程说明书
4. `app-shell/` 是壳层，改它要重打包

## 更新方式

由计划任务「GitHub自动同步(ghpush-watch)」每 15 分钟检测一次；
有变化就自动 commit + tag `vN` + push。无需人工操作。
