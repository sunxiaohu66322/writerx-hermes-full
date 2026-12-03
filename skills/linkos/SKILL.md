---
name: linkos
description: LinkOS 长篇小说工作流总入口。要开新书、写下一章、排细纲、卷末总结、查账本、场景施工图、或想找「LinkOS / Link OS / 写作车间」时用这个。内部按需要转调 novel-studio / linkos-novel / inkos-novel-system，不另建第二套正史。
---

# LinkOS（总入口）

你搜「LinkOS」能找到这一条。真正干活的是下面三个已经装好的技能，按你要做的事选一个：

| 你要做什么 | 用哪个技能 | 说明 |
|:--|:--|:--|
| 从零开书、按工作流一章章写到完本（纯文件档案，最稳） | `/novel-studio` | 不依赖任何常驻服务或数据库 |
| LinkOS 账本系工作流、查「我的账本对不上」 | `/linkos-novel` | 文首有「账本层实测不可用」警告，稳定写正文请用 novel-studio |
| 直接对接 InkOS 引擎命令（inkos_* 工具） | `/inkos-novel-system` | 配合 `inkos_status` / `inkos_outline` / `inkos_run` 等工具 |

## 场景推演（9136 / 9137）

对话里说「给第 N 章排场景」，模型会调 `scene9136_plan`。注意两点：

1. 服务当前在隔离端口 9137，默认没常驻；用之前要先把隔离副本起起来，否则返回 `E_SERVICE_DOWN`。
2. 该插件 `inkosRoot` 目前指向隔离测试书，算出来的施工图不是正式作品的；`libraryRoot` 指向正式书库，采用候选前必须作者确认。

## 界面入口

技能补全的触发符是 `/`（不是 `@`）。`@` 是文件/上下文引用。插件管理工具本身在模型侧，直接说「看一下 InkOS 书库状态」即可，不需要点按钮。

本技能是索引，不复制上面三个技能的正文。
