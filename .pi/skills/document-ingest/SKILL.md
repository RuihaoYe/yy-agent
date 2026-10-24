---
name: document-ingest
description: 将 inbox 中的 PDF、Markdown 或 TXT 文档经过转换、语义分析、归档、分块、语境增强和 cognee add/cognify 入库。用户要求“文档入库”“处理 inbox 文件”或按 doc_id 续跑失败文档时使用。
---

# 文档入库

主 Agent 负责流程编排、语义判断和用户确认；Python CLI 负责可验证的文件与状态操作；Subagent 负责分块边界和语境；Cognee Extension 只负责 stage 6–7。

一次只处理一个文档。不得并行 ingest 同一 dataset，不得绕过 CLI 直接编辑 `.ingest/*.json`，不得自动回退 stage 或删除旧数据。

## 工具与约定

在项目根目录执行命令。CLI 所有成功结果输出 JSON 到 stdout，失败输出 JSON 到 stderr；每次读取返回的 `state.stage`、`state.status`、`next_cursor` 和 `context_next`，不要凭记忆猜测进度。

```bash
python3 scripts/ingest.py --root . <command>
```

stage：`discover(0) → convert(1) → analyze(2) → archive(3) → chunk(4) → contextualize(5) → add(6) → cognify(7)`。`done` 是终态。

必需工具：

- PDF：现有 `mineru_extract`；
- 分块和语境：现有 `subagent`；
- 入库：现有 `ingest_add`、`ingest_cognify`；缺少时停止并提示加载 `extensions/cognee`，不要改用 `remember`，也不要手写一次性 HTTP 请求代替。

## 1. 发现或续跑

新文件：

```bash
python3 scripts/ingest.py --root . discover --filename '完整文件名'
# 用户要求最早文件时省略 --filename
```

续跑或按规范名定位：

```bash
python3 scripts/ingest.py --root . list
python3 scripts/ingest.py --root . status <doc_id>
```

`discover` 返回 `resume:true` 时，直接根据已有 state 续跑；`done` 则报告已完成并停止。格式不支持时按错误提示处理，不生成状态文件，告知用户将文件移出 inbox 或转换后再投放。

## 2. 转换（stage 1）

MD/TXT：

```bash
python3 scripts/ingest.py --root . convert <doc_id>
```

PDF：先调用 `mineru_extract`，省略 `ocr` 以使用默认 auto，显式传 `formula=true`、`table=true`、`language=ch`。再使用其返回的 `markdownFile` 和 `outputDir`：

```bash
python3 scripts/ingest.py --root . convert <doc_id> \
  --markdown '<markdownFile>' --images-dir '<outputDir>/images' \
  --truncated  # 仅 MinerU details.truncated=true 时添加
```

质量指标只记录，不暂停。若 MinerU 没有抽图且图片目录不存在，省略 `--images-dir`。

## 3. 语义分析（stage 2，主 Agent）

```bash
python3 scripts/ingest.py --root . analyze-input <doc_id>
```

输入含原文件名、头部 500 字、全文文号候选和发文特征。主 Agent 结合 `AGENTS.md` 的 dataset 描述判断：

- 文号：区分本文文号与引用文号；采用结果规范为全角六角括号。
- 标题：提取或生成；清洗时去 `《》`、合并空白，保留编号前缀。
- 正式发文规范名：`<文号> <标题>`；非发文使用标题。
- dataset 只能是 `my`、`tzvtc-fw`、`others`；无法判断时选 `others`，`dataset_source=fallback_others`。
- 疑似汇编只标 `contains_multiple_docs=true`，不拆分。

两个人工确认点按固定顺序处理：先文号，后 dataset。需要暂停时：

```bash
python3 scripts/ingest.py --root . pause <doc_id> --reason doc_no_ambiguous
# 或 --reason dataset_ambiguous
```

向用户展示候选和理由。文号可由用户选择、手输或留空；dataset 只能选合法清单。用户回答后直接通过下面的 `record-analysis` 写回并恢复，不要重复语义判断。

```bash
python3 scripts/ingest.py --root . record-analysis <doc_id> --fields - <<'JSON'
{
  "doc_no": "台职院〔2026〕1号",
  "is_official": true,
  "title": "关于印发某项办法的通知",
  "title_source": "extracted",
  "contains_multiple_docs": false,
  "dataset": "tzvtc-fw",
  "dataset_reason": "学校正式发文",
  "dataset_candidates": ["tzvtc-fw"],
  "dataset_source": "llm",
  "canonical_name": "台职院〔2026〕1号 关于印发某项办法的通知"
}
JSON
```

用户明确选择 dataset 时 `dataset_source=user`。CLI 校验并冻结结果。规范名超过 240 bytes 时向用户请求较短名称，再用新 `canonical_name` 重试；不要截断或自动加后缀。

## 4. 归档（stage 3）

```bash
python3 scripts/ingest.py --root . archive <doc_id>
```

冲突或校验失败时不手工移动部分文件；先解决错误再重试。归档后原件离开 inbox，续跑只依赖状态和 kb 路径。

## 5. 分块（stage 4，CLI + Subagent）

从 `cursor=1` 开始，直到返回 `chunk_complete:true`：

```bash
python3 scripts/ingest.py --root . slice <doc_id> <cursor>
```

将返回的 `slice_text` **原样**发给 Subagent。若使用了 `--slice-size`，后续 `write-chunks` 必须传相同值。若工具输出被截断，不得把残缺文本交给 Subagent；用更小且不小于 1 KB 的 `--slice-size <bytes>` 重新切片。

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

```bash
# 正常写入；boundaries 是 Subagent 返回的原始数组
python3 scripts/ingest.py --root . write-chunks <doc_id> <cursor> --boundaries '[5,24,30]'

# 第二次失败才使用；slice_end 来自本次 slice
python3 scripts/ingest.py --root . chunk-fallback <doc_id> <cursor> <slice_end>
```

成功后使用返回的 `next_cursor` 继续，不手工加一。完成后读取 `state.chunk_stats`，一行汇报块数与最大块汉字数；单块超过 `state.oversize_warn_chars` 只提示，不暂停。

## 6. 语境增强（stage 5，Subagent 逐块串行）

当 stage=4 时，从 `state.context_next` 开始逐块执行：

```bash
python3 scripts/ingest.py --root . context-input <doc_id> <chunk_index>
```

将返回字段组成以下 prompt，保持 `<document>` 在前、`<chunk>` 在最后：

```text
<document>
标题：{title}
文号：{doc_no}
{若 is_excerpt=true：以下仅为文档的头部与尾部节选，非全文}
{head}
{若 is_excerpt=true：……（中间内容省略）……}
{tail}
</document>

<chunk>
{chunk}
</chunk>

请写出一句简短的中文语境说明，把该片段放回整篇文档的语境中，用于提升检索召回。
要求：不超过80个汉字；包含文档标题、片段位置、具体主题；只输出单行语境，不要前缀、引号或解释。
```

主 Agent 不阅读全文、不改写 chunk。若 `context-input` 的工具输出被截断，不得把残缺 chunk 交给 Subagent；该块直接按语境跳过处理并向用户说明。Subagent 调用失败、超时或输出为空时重试一次；仍失败则跳过该块：

```bash
python3 scripts/ingest.py --root . write-context <doc_id> <chunk_index> --context - <<'EOF'
{Subagent 的单行语境}
EOF

python3 scripts/ingest.py --root . skip-context <doc_id> <chunk_index>
```

CLI 强制单行、按配置截断并逐块落盘。不得对同一索引进项重复写语境。全部完成后 stage=5；若 `context_all_skipped=true`，明确告知用户。

## 7. Cognee 入库（stage 6–7，Extension）

严格按顺序调用：

1. `ingest_add({doc_id})`：上传全部 chunk，并等待 `add_pipeline`。
2. `ingest_cognify({doc_id})`：仅在上一步成功后调用，等待 `cognify_pipeline`。

不要向 add 传 `self_improvement`、`custom_prompt` 或 `chunkSize`，不要调用 improve。失败后：

- add 失败：stage 保持 5，只重试 `ingest_add`；409 提示人工删除旧数据或确认后重试。
- cognify 失败/超时：stage 保持 6，只重试 `ingest_cognify`，不得重新 add。
- 取消或超时后先读取状态，避免盲目重复操作。

完成后报告 doc_id、dataset、规范名和状态。明确说明：cognify/status 是 dataset 级，本流程不做单文档烟测，不能据此保证本文档检索效果。

## 8. 异常与状态纪律

- 未处理异常需要记录时：`python3 scripts/ingest.py --root . fail <doc_id> --stage <实际操作名> --message '<错误摘要>'`。
- 失败续跑从当前成功 stage 的下一步开始；先 `status`，不要从头重跑。
- 状态只前进，语义结果冻结；不重命名、不自动清理、不实现回退。
- `.ingest/work/` 在归档后无需保留；`.ingest/<doc_id>.json` 和 kb 文档目录保留用于审计。
