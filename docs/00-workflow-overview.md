# 文档入库工作流 · 总览

> 本文档是对 `01`–`06` 六轮设计文档的总结提炼，供快速了解全貌。各轮细节以对应文档为准。
> 各轮状态均为**已确认**。

---

## 1. 目标与定位

把投放到 `inbox/` 的文档，经过**转换 → 判定 → 归档 → 分块 → 语境增强 → 入库**的流水线，送入 cognee 知识库（dataset：`my` / `tzvtc-fw` / `edu-digital` / `others`），用于后续检索。

核心特征：

- **单文档粒度**：`/inbox-ingest [文件名]` 每次只处理一个文件；一个文件 = 一个文档，不拆分。
- **状态机驱动**：stage 只前进、不回退；失败可从断点续跑；人工决策写回状态文件后冻结。
- **重人工确认**：文号歧义、dataset 歧义、分块结果三处设置人工确认点。
- **明确的取舍清单**：每轮都列出"本轮明确不做"与"已知风险"，避免过度设计。

---

## 2. 状态机（第 1 轮）

状态文件：`.ingest/<doc_id>.json`；`doc_id` = 源文件 sha256 前 12 位。

| stage | 名称            | 关键产出                                           |
| ----- | --------------- | -------------------------------------------------- |
| 0     | `discover`      | 源文件路径、sha256、doc_id（同时做投放去重）       |
| 1     | `convert`       | `.ingest/work/<doc_id>/doc.md` + `images/`         |
| 2     | `analyze`       | 文号 / 标题 / is_official / dataset / 规范名       |
| 3     | `archive`       | `kb/<dataset>/<规范名>/`（含 `_raw/`、`_assets/`） |
| 4     | `chunk`         | `_chunks/<规范名>_1..N.md`（纯正文）               |
| 5     | `contextualize` | 每块就地改写为「语境 + 空行 + 正文」，逐块落盘     |
| 6     | `add`           | cognee `add` 完成                                  |
| 7     | `cognify`       | 建图轮询完成 = 流程终点 `done`                     |

非顺序态：`awaiting_user`（带 reason）、`failed`（记录 error_stage + error_message）。

关键语义：

- **只前进**：续跑从最后成功 stage 的下一步开始；`cognify` 后再次触发直接提示已完成。
- **归档分界**：stage ≤ 2 失败时原件仍在 `inbox/`；stage ≥ 3 失败时原件已在 `kb/…/_raw/`。
- **不回退**：重做 = 人工删除状态文件、`kb` 目录、cognee 数据后重新投放；409 冲突按失败处理。
- 原 stage 8 `verified`（烟测）已删除。

---

## 3. 各轮要点

### 第 2 轮：转换与归档

- **输入格式**：`.pdf` 走 `mineru_extract`（ocr=auto、formula/table=true、language=ch）；`.md`/`.txt` 原样复制；其他格式拒绝并给出手动转换建议。
- **质量只记录不暂停**：`mineru_truncated` / `md_chars` / `md_heading_count` / `mineru_pages` 写入状态文件。
- **kb 布局**：每文档一个自包含文件夹 `kb/<dataset>/<规范名>/`，含 `<规范名>.md`、`_raw/`、`_assets/`、`_chunks/`；无年份/部门中间层。
- **重命名**：正式发文 = `<文号> <标题>`（年份用全角六角括号 `〔2024〕`，文号与标题间恰好一个半角空格）；非发文用正文标题或 LLM 生成标题（生成后冻结）。清洗规则：去书名号、保留编号前缀、不截断（>240 字节转人工）、非法字符替换为 `_`、同名冲突报错不自动加后缀。
- **人工确认点 ①**：`doc_no_ambiguous` —— 命中 ≥2 个文号，或 0 文号但有 ≥2 个发文特征词时暂停，用户选/输文号或留空（留空 = 非发文）。

### 第 3 轮：dataset 判定

- **判定方式**：LLM 读取 `AGENTS.md` 中的数据集描述（自由文本，无程序化规则表），输入为文件名 + 前 500 字 + 第 2 轮结构化信号；结果写入状态文件后冻结。
- **dataset 清单硬编码**：扩展内常量 `DATASETS = ["my", "tzvtc-fw", "edu-digital", "others"]`，是唯一合法来源；不做运行时校验；清单外一律不发送给 cognee（规避 create-if-not-exists）。新增 dataset 需三步同步：cognee 建集 → 改常量重载扩展 → `AGENTS.md` 补描述。
- **人工确认点 ②**：`dataset_ambiguous` —— ≥2 候选且无法收敛时暂停，用户只能从现有清单中选一个；不提供"取消"选项（用中断命令代替）；判不出来落 `others` 不暂停。

### 第 4 轮：分块

- **前提**：cognee 侧 `chunk_size` 已调为极大值，本流程不设块长上下限；目标是**保持内容逻辑关系**而非控制长度。
- **算法**：滑动 slice（默认 64 KB，按 UTF-8 字节、行边界截断）+ subagent 返回块末行号 JSON 数组（slice 内相对行号、闭区间）；块间不重叠、无空洞。
- **校验**：仅查整数/严格递增/不越界，不做边界纠偏；失败重试一次，再失败按最近空行兜底并记 `chunk_fallback: true`。
- **人工确认点 ③**：分块结果先写状态文件，展示行区间/字数/首行预览（单块 >5000 汉字标红提示），确认后才写盘；可调整 `INGEST_SLICE_SIZE_KB` 环境变量重跑或中止。
- **已知风险**：模型数错行导致边界漂移、空数组可能死循环、表格/条文可能被切断 —— 均明确留待后续优化。

### 第 5 轮：语境生成（Contextual Retrieval）

- 每个 chunk 就地改写为「语境说明 + 一个空行 + 原文」，语境不另存（解析规则：第一个空行之前为语境）。
- **模型永远看不到全文**：只喂标题 + 文号 + 头部 5000 字 + 尾部 1000 字节选；prompt 固定前缀顺序以利缓存，`<chunk>` 置最后。
- 语境要求 ≤80 汉字、含标题/文号 + 位置 + 主题三要素（仅 prompt 约束，不做程序校验）；超限直接截断。
- 失败重试一次，再失败该块只用原文并记 `context_skipped`；全失败记 `context_all_skipped: true`，流程不中止。

### 第 6 轮：入库

- **两步调用**：`POST /api/v1/add`（multipart 上传全部 chunk，`run_in_background=true`，**显式传 `self_improvement=false`**）→ `POST /api/v1/cognify`（dataset 级建图）。分两步是为了 cognify 失败可单独重跑。
- **元数据**：`labels` = `<dataset>/<规范名>`（逐文件相同，半角逗号转全角）；`external_metadata` 逐文件对齐（doc_id、chunk_index、line_range、context、doc_no、title 等，**禁止出现 `node_set` 键**，不放本地路径）；`node_set` 请求级最小实现 `["<dataset>", "doc:<doc_id>"]`。
- **custom_prompt**：按 `prompts/<dataset>.txt` → `prompts/default.txt` → 不传 三级回退。
- **轮询**：`GET /api/v1/datasets/status`，5 秒间隔，超时默认 30 分钟（`INGEST_COGNIFY_TIMEOUT_MIN`）；注意状态是**数据集级**，无法确认单文档建图结果。
- **幂等**：同名同内容 no-op，同名不同内容 409 按失败处理。

---

## 4. 跨轮共同原则

| 原则          | 体现                                                                                                             |
| ------------- | ---------------------------------------------------------------------------------------------------------------- |
| 结果冻结      | 文号、标题、dataset、分块结果一经确认写入状态文件，续跑不重算                                                    |
| 逐块/逐步落盘 | 语境生成一块写一块；每个 stage 产物落盘后才前进                                                                  |
| 人工优于自动  | 三处确认点；歧义一律暂停而非自动消歧；冲突一律报错而非自动改名/加后缀                                            |
| 参数外置      | `INGEST_SLICE_SIZE_KB`、`INGEST_OVERSIZE_WARN_CHARS`、`INGEST_CONTEXT_*`、`INGEST_COGNIFY_TIMEOUT_MIN` 走 `.env` |
| 明确取舍      | 每轮列"明确不做"清单；已知风险记录在案、留待迭代                                                                 |

---

## 5. 全局已知风险（各轮汇总）

1. **不做烟测**：无法确认 cognee 侧 `chunk_size` 是否真正改大、`node_set`/`labels` 是否生效、本文档是否建图成功（stage 8 已删）。
2. **分块边界漂移**：模型纯靠计数定位行号，可能切断句子/表格。
3. **语境质量**：模型只见头尾节选，长文档中段语境信息不足；80 字硬截断可能产生半句。
4. **cognify 是数据集级**：大 dataset 下有额外开销；状态轮询无法区分单文档成败。
5. **不做 improve**：图谱缺实体消歧等环节，检索召回可能弱于完整流程。

---

## 6. 文档索引

| 文档                                 | 内容                                   | 对应 stage |
| ------------------------------------ | -------------------------------------- | ---------- |
| `01-workflow-inbox-and-state.md`     | 触发方式、文档边界、状态机、失败与续跑 | 全局       |
| `02-workflow-convert-and-archive.md` | 格式转换、kb 布局、重命名、文号确认    | 1–3        |
| `03-workflow-dataset-routing.md`     | dataset 判定与清单规约                 | 2          |
| `04-workflow-chunking.md`            | 滑动 slice 分块、确认交互              | 4          |
| `05-workflow-context.md`             | 语境生成（Contextual Retrieval）       | 5          |
| `06-workflow-ingest.md`              | cognee add / cognify、元数据、轮询     | 6–7        |
