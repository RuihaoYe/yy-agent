---
name: document-ingest
description: 将 inbox 中的 PDF、Markdown 或 TXT 文档经过转换、语义分析、归档、分块、语境增强和 cognee add/cognify 入库。用户要求“文档入库”“处理 inbox 文件”或按 doc_id 续跑失败文档时使用。
---

# 文档入库

主 Agent 负责流程编排、语义判断和用户确认；Ingest Extension 负责文档获取、调用Subagent 进行分块和语境增强；Cognee Extension 只负责对cognee服务进行add、cognify。

通常情况下一次只处理一个文档，不得绕过工具直接编辑 `.ingest/*.json`，不得自动回退 stage 或删除旧数据。

stage：`discover(1) → convert(2) → analyze(3) → archive(4) → chunk(5) → contextualize(6) → add(7) → cognify(8)`。

## Content Acquisition

There are two ways to acquire content: from `inbox` and from the conversation.

### From `inbox`

When the user asks to "ingest documents", "process inbox files", or resume an interrupted ingestion task, you must read and follow `.pi/skills/document-ingest/SKILL.md`:

1. Process only one file at a time. Use the `ingest_*` tools provided by `extensions/ingest` for state, conversion and writing to disk, archiving, chunking, and disk writes. Do not edit the state JSON directly.
2. The main agent is responsible for semantic judgments — document number, title, whether it is an official issued document, dataset, and canonical name — as well as any user confirmation these require.
3. For PDFs use the existing `mineru_extract`; use subagents for chunk boundaries and context generation. The main agent must not read the full text.
4. Finally, you must use `ingest_add` and `ingest_cognify` in that order. Do not substitute the `remember tool` for the document ingestion flow, and do not call improve.
5. After a failure, first use `ingest_query({doc_id, view:"state"})` to read `.ingest/<doc_id>.json` and resume. Stages only move forward; do not automatically redo work or clean up cognee data.

### From the conversation

During a conversation, if the user asks you to store session content (Q&A conclusions, notes, decisions, etc.) in the knowledge base:

1. First organize the content into a Markdown file and write it to `inbox/` (the file name should summarize the topic; the body should contain background, conclusions, and key facts; the dataset depends on the content — personal work and learning content goes to `my`).
2. Then strictly follow the `document-ingest` flow described above in "From `inbox`" to complete the full chain: conversion, archiving, chunking, context enhancement, `ingest_add`, and `ingest_cognify`, so that it can be retrieved by `cognee_query` / `cognee_search` just like any document.
3. Do not use session-level memory writes (the `cognee_remember` tool has been removed); `remember/entry` only stores a session cache, does not enter the graph index, and is not retrievable by default.

## 工具与约定

以下为必需工具：

- 文档处理：`extensions/ingest` 提供的 `ingest_*` tool；缺少时停止并提示加载，不要直接编辑状态或用 shell 代替。
- PDF：使用 `mineru_extract` tool。
- 分块和语境：由 Ingest Extension 内部使用 `subagent` tool，主 Agent 不直接调用。
- 入库：使用 `ingest_add`、`ingest_cognify` tool；缺少时停止并提示加载 `extensions/cognee`，不要改用 `remember`，也不要手写一次性 HTTP 请求代替。

### `ingest_*` tool 返回格式

返回结果为`{ details: {...}, content: {...} }`结构。

 `details`字段为执行状态：

```text
{
  ok: true,
  doc_id: "...",
  stage: 3,
  status: "active",
  output_truncated: false,
  next_cursor: 25    // 仅分块写入工具返回
}
```

`content[0].text` 是对应的 JSON 字符串，但不包含 `output_truncated`。`ingest_add/cognify` 的 `details` 固定为 `{ok, doc_id, dataset, stage, status}`。`status` 始终是本地文档状态，不是远端 pipeline 状态。

### 执行过程详细结果查询

所有复杂输入、状态和操作详情统一通过 `ingest_query` 查询：

```text
ingest_query({doc_id, view: "state"})
ingest_query({view: "documents"})
ingest_query({doc_id, view: "analysis_input"})
ingest_query({doc_id, view: "slice", cursor: 1})
ingest_query({doc_id, view: "operation", operation: "add"})
```

查询结果的 `details` 为 `{ok, view, result, output_truncated}`，业务数据都在 `result` 中：

| `view` | 必需参数 | `result` 主要内容 |
| --- | --- | --- |
| `state` | `doc_id` | 完整状态快照；续跑时读取 `stage/status`，分块读取 `chunk_next/chunk_count/chunk_stats`，语境读取 `context_next/context_skipped/context_all_skipped`。 |
| `documents` | 无 | 文档摘要数组，每项含 `doc_id/original_filename/canonical_name/stage/status`，以及可选 `reason/error_stage`。 |
| `analysis_input` | `doc_id` | `original_filename/head/doc_no_candidates/official_feature_hits/doc_no_ambiguous`。 |
| `slice` | `doc_id/cursor` | `slice_text/slice_lines/slice_end/slice_size/done/total_lines`；`slice_size` 是环境变量换算后的实际字节数，`done=true` 仅表示 EOF。 |
| `operation` | `doc_id/operation` | 成功的 add 或 cognify 完整结果，包括远端 `status/pipeline_run_id` 等；尚未成功执行时为 `null`。 |

`output_truncated=true` 只表示工具展示输出被截断，不表示源文档或落盘数据被截断。slice 查询出现该标志时提示用户调小 `INGEST_SLICE_SIZE_KB`（最小 1 KB）后重查，不要自动修改环境变量。

## 1. 发现或续跑(discover)

新文件：

```text
ingest_discover({filename: "完整文件名"})
# 省略 filename 参数时自动选取最早文件
```

续跑或按规范名定位：

```text
ingest_query({view: "documents"})
ingest_query({doc_id, view: "state"})
```

格式不支持时按错误提示处理，不生成状态文件，告知用户将文件移出 inbox 或转换后再投放。

## 2. 转换（convert）

MD/TXT 和 PDF 统一调用：

```text
ingest_convert({doc_id})
```

PDF 由 `ingest_convert` 自动调用 `mineru_extract`，省略 `ocr` 以使用默认 auto，显式传 `formula=true`、`table=true`、`language=ch`，并自动落盘 Markdown 和图片；主 Agent 不再单独调用 MinerU 或传递其产物路径。

## 3. 语义分析（analyze）

```text
ingest_query({doc_id, view: "analysis_input"})
```

`result` 含原文件名、头部 500 字、全文文号候选和发文特征。主 Agent 结合 `AGENTS.md` 的 dataset 描述判断：

- 文号：区分本文文号与引用文号；采用结果规范为全角六角括号。
- 标题：提取或生成；清洗时去 `《》`、合并空白，保留编号前缀。
- 正式发文规范名：`<文号> <标题>`；非发文使用标题。
- dataset 只能是 `my`、`tzvtc-fw`、`edu-digital`、`others`；无法判断时选 `others`。

状态文件只记录最终选定的语义结果；候选、理由、来源等过程信息仅用于当次判断和对话，不写入状态文件。

两个人工确认点按固定顺序处理：先文号，后 dataset。需要暂停时：

```text
ingest_pause({doc_id, reason: "doc_no_ambiguous"})
# 或 reason: "dataset_ambiguous"
```

向用户展示候选和理由。文号可由用户选择、手输或留空；dataset 只能选合法清单。用户回答后直接通过下面的 `ingest_record_analysis` 写回并恢复，不要重复语义判断。

```text
ingest_record_analysis({
  doc_id,
  fields: {
    doc_no: "台职院〔2026〕1号",
    is_official: true,
    title: "关于印发某项办法的通知",
    dataset: "tzvtc-fw",
    canonical_name: "台职院〔2026〕1号 关于印发某项办法的通知",
    chunking_guideline: "按章节、小节分块；无小节时按段落分块"
  }
})
```

工具校验并冻结最终结果。规范名超过 240 bytes 时向用户请求较短名称，再用新 `canonical_name` 重试；不要截断或自动加后缀。

## 4. 归档（archive）

```text
ingest_archive({doc_id})
```

冲突或校验失败时不手工移动部分文件；先解决错误再重试。归档后原件离开 inbox，续跑只依赖状态和 kb 路径。

## 5. 分块（chunk）

从 `cursor=1` 开始，直到写入工具返回 `stage:5`：

```text
ingest_query({doc_id, view: "slice", cursor})
```

将 `result.slice_text` **原样**发给 Subagent。后续 `ingest_write_chunks` 只传 `doc_id/cursor/boundaries`，并使用同一 `INGEST_SLICE_SIZE_KB` 配置重新计算 slice。若工具输出含 `output_truncated:true` 或截断提示，不得把残缺文本交给 Subagent；暂停并提示用户调小环境变量后重新查询。

分块 Subagent prompt：

```text
你是文档逻辑分块器。根据语义完整性划分下面的文本，返回每个 chunk 最后一行的相对行号。
只输出 JSON 数组，例如 [5,24,30]；数组至少一项，严格递增，1-based，闭区间。
不要输出解释，不要改写文本。若已标明 EOF，最后一个边界必须是 slice 末行。

<SLICE>
{slice_text}
</SLICE>
```

不要把行号、路径或状态交给 Subagent。模型调用失败或边界校验失败时重试一次；仍失败则兜底：

```text
# 正常写入；boundaries 是 Subagent 返回的原始数组
ingest_write_chunks({doc_id, cursor, boundaries: [5,24,30]})

# 第二次失败才使用；slice_end 来自本次 slice 查询的 result
ingest_chunk_fallback({doc_id, cursor, slice_end})
```

成功后使用返回的 `next_cursor` 继续，不手工加一。完成后用 `ingest_query({doc_id,view:"state"})` 读取 `result.chunk_stats`，一行汇报块数与最大块汉字数；单块超过 `result.oversize_warn_chars` 只提示，不暂停。

## 6. 语境增强

分块完成后只调用一次：

```text
ingest_contextualize({doc_id})
```

Extension 从状态中的 `context_next` 自动续跑，逐块读取文档头尾节选和 chunk、构造固定 prompt 并调用 `yy-contextualizer` Subagent；主 Agent 不查询语境输入、不阅读全文、不直接调用 Subagent，也不管理逐块进度。

每块由 Extension 强制单行、按 `INGEST_CONTEXT_MAX_CHARS` 截断并立即落盘。Subagent 调用失败、超时或首行为空时自动重试一次；仍失败则记录 `context_skipped` 并保留原文。全部完成后返回精简状态。随后查询 state，若 `context_all_skipped=true`，明确告知用户；存在部分跳过时也可按 `context_skipped` 简要说明。

## 7. Cognee 入库（stage 7-8）

严格按顺序调用：

1. `ingest_add({doc_id})`：上传全部 chunk，并等待 `add_pipeline`。
2. `ingest_cognify({doc_id})`：仅在上一步成功后调用，等待 `cognify_pipeline`。

需要 chunk 名清单、node set、label、prompt 文件、远端 pipeline 状态或运行 ID 时：

```text
ingest_query({doc_id, view: "operation", operation: "add"})
ingest_query({doc_id, view: "operation", operation: "cognify"})
```

不要向 add 传 `self_improvement`、`custom_prompt` 或 `chunkSize`，不要调用 improve。失败后：

- add 失败：stage 保持 6，只重试 `ingest_add`；409 提示人工删除旧数据或确认后重试。
- cognify 失败/超时：stage 保持 7，只重试 `ingest_cognify`，不得重新 add。
- 取消或超时后先查询 state，避免盲目重复操作。

完成后报告 doc_id、dataset、规范名和状态。明确说明：cognify/status 是 dataset 级，本流程不做单文档烟测，不能据此保证本文档检索效果。

## 8. 异常与状态纪律

- 未处理异常需要记录时：`ingest_fail({doc_id, stage: "实际操作名", message: "错误摘要"})`。
- 失败续跑从当前成功 stage 的下一步开始；先查询 state，不要从头重跑。
- 状态只前进，语义结果冻结；不重命名、不自动清理、不实现回退。
- `.ingest/work/` 在归档后无需保留；`.ingest/<doc_id>.json` 和 kb 文档目录保留用于审计。
