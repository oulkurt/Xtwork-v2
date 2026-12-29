---
name: session-cleaner
description: 把会话记录或 JSONL 聊天日志清洗、检索并整理为干净可读的 Markdown 对话，并支持对超长会话的渐进式读取（概览 / 大纲 / 搜索 / 按区间提取），避免一次性全量读撑爆上下文。当用户提到“清洗会话”“解析对话文件”“提取对话上下文”“过滤流式冗余”“导出会话 Markdown”“看某个会话讲了什么”时使用此技能。
group: xiaotong
version: "2.1.1"
---

# Session Cleaner

用于从小瞳 Work 对话记录或大型 JSONL 会话日志中按需检索、清洗并导出干净可读的 Markdown 对话。

## 优先使用内置会话检索工具

按下列名称查找内置工具，调用时使用当前会话声明的完整名称。

- `thread_list` 列出会话标题、时间与所属项目。
- `thread_search` 按关键词定位相关会话与消息，搜索会跳过子智能体会话。
- `thread_read` 按 `threadId` 分页读取会话。回看委派任务时，直接把 `childThreadId` 作为 `threadId` 传入。远程任务使用 `remoteChild` 中的 `environmentId` 和 `threadId`。

默认先读最新消息。需要更早的记录时，把返回的 `earlierPosition` 作为下一页的 `beforePosition`，直到它为 `null`。主会话读到自己委派的子任务最终结果时，系统会将结果标记为已送达。

## 处理本地 JSONL 日志的渐进式读取流程

当用户提供了一个具体 `.jsonl` 文件路径并要求清洗、去重或转成 Markdown 时，遵循**先看体量、再建索引、只取片段**的原则（单个原始日志可能达到数十 MB）：

1. **查看体量**：先用 `wc -l <file>` 和 `ls -lh <file>` 判断行数和体积。
2. **定位片段**：用 `rg -n "<关键词>" <file>` 或简短的 `jq` / Python 单行脚本统计角色与消息摘要、定位目标行号或时间段。
3. **增量提取与快照去重**：对包含同一 `message.id` 流式增量快照的 JSONL，在写入清洗结果时按同一消息 ID 只保留内容最完整的一条，并过滤无意义的流式碎片，仅保留角色（`## 用户` / `## 助手`）、正文与简洁工具调用摘要。
4. **控制输出体积**：仅输出用户要求区间或关键邻域的 Markdown；若完整清洗结果较大，直接落盘为 `<name>.clean.md` 并向用户报告路径与摘要，而不是全量打印到对话中。

详细格式与去重说明可按需查看 `references/cli-usage.md`。
