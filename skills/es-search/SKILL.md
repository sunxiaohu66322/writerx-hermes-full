---
name: ES Search
description: 默认文件搜索技能 - 使用 Everything CLI es.exe 进行超快速文件搜索

when: file-search|search-files|find-file|search-file|寻找文件|查找文件|找文件

---
# ES (Everything Search) Skill - 默认文件搜索技能

本技能是 DSH 系统的**默认文件搜索实现**。当系统需要查找文件时，优先使用 `es` 命令（Everything CLI），而不是 bash 的 `find` 或 `glob`。

## 为什么使用 ES？

- **速度超快**：ES 查询 Everything 数据库，索引已预先构建
- **实时索引**：Everything 实时监控文件系统变化
- **支持复杂搜索**：正则、路径、扩展名、属性等

## 默认触发条件

以下场景会自动调用本技能（无需用户明确提及）：

- DSH 系统内部需要查找文件
- 模型需要搜索项目中的代码/配置/资源文件
- 用户提到"查找文件"、"寻找文件"、"找文件"等关键词

## 常用命令

### 基础搜索
```bash
es <关键字>          # 搜索包含关键字的文件/目录
es -name <模式>      # 按文件名搜索
es -path <路径>      # 在指定路径下搜索
es -extension .ext   # 按扩展名过滤
```

### 输出格式
```bash
es -list             # 每行一个结果（适合程序处理）
es -path             # 只显示完整路径
es -name             # 只显示文件名
es -csv              # CSV 格式输出
```

### 高级搜索
```bash
es -regex <模式>     # 使用正则表达式
es -and <关键词>     # 匹配所有关键词
es -or <关键词>      # 匹配任意关键词
es -sort <字段>      # 排序（name, size, date）
```

## 使用示例

| 需求 | ES 命令 |
|------|---------|
| 查找所有 TypeScript 文件 | `es -extension .ts -list` |
| 查找配置文件 | `es -name config*` |
| 查找最近修改的日志 | `es -extension .log -sort date` |
| 在特定目录搜索 | `es -path "C:\project" -name *.json` |

## 注意事项

1. **默认技能**：DSH 查找文件时自动调用此技能，无需用户触发
2. **索引范围**：只搜索 Everything 已索引的文件
3. **服务状态**：如果 Everything 服务未运行，先启动：`E:\Program Files\Everything\Everything.exe -quiet`

## 性能对比

- `find /path -name "*.ts"`：数秒到数十秒（取决于文件数量）
- `es -extension .ts`：毫秒级响应（数据库查询）
- `glob`：通常较慢（JavaScript 遍历）

**结论：文件搜索，请认准 `es` 命令！**
