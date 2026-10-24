# 文档入库工作流 v2 · agent 驱动形态

> 本文档是当前设计的唯一权威来源（single source of truth）。
> `00`–`06` 为 v1 历史文档，仅作沿革参考；与本文档冲突时以本文档为准。
> 本文档吸收了 `design-review-issues.md` 中可在设计层面解决的问题，处置对照见第 11 节。
>
> 状态：**待确认**。

---

## 0. 形态与角色分工

用户以自然语言告诉主 agent 一个文档名，主 agent 编排完整流水线。四方分工：

| 角色 | 职责 |
| --- | --- |
| **主 agent** | 流程编排；语义判断（标题提取/生成、文号采用、dataset 判定）；两个人工确认点的交互；状态推进 |
| **TS 扩展（pi extension）** | 一切确定性、可验证、可重放的操作：状态机、哈希、字节切片与校验、文件归档、multipart 上传、轮询。以**工具**形式暴露 |
| **subagent** | 两个 LLM 密集环节：分块边界判断、语境生成。主 agent 不读正文全文 |
| **用户** | 仅在歧义确认点（文号 / dataset）与异常处理时被询问 |

system prompt（扩展注入 + `AGENTS.md` 中的 dataset 描述）负责把第 4–6 节的流程规则教给主 agent。

原则不变：可验证的归代码，语义判断归模型，取舍与歧义归人工。模型输出一律经扩展工具校验后才落盘。

---

## 1. 入口与续跑（修订 v1 矛盾）

**入口**：用户在对话中给出文件名（或"处理 inbox 里最早的文件"）。主 agent 调 `ingest_discover`。

**续跑**：不依赖 inbox 中是否存在原件。主 agent 通过 `ingest_list` / `ingest_status` 按 `doc_id` 或规范名定位状态文件，从最后成功 stage 的下一步继续。

`ingest_discover` 发现同 `doc_id` 已存在状态文件时：

| 现有状态 | 行为 |
| --- | --- |
| `done` | 提示"已处理完成"，终止 |
| `failed` / `awaiting_user` / 进行中 | 视为续跑，返回当前 stage 与已有产物路径 |

由此 v1 的"去重即终止"与"失败即续跑"冲突消除：投放去重只对 `done` 生效。

**重做（回退）**：仍不实现自动回退。需重做时由用户人工删除状态文件、`kb/` 目录、cognee 数据后重新投放；409 冲突按失败处理。

---

## 2. 扩展工具清单（TS / pi extension）

工具命名与契约为设计层约定，pi 的具体注册方式留待实现。

| 工具 | 入参 | 返回 / 副作用 |
| --- | --- | --- |
| `ingest_discover` | `filename?` | 选文件（缺省取 mtime 最早）、sha256、doc_id、格式检查、去重检查；返回前 500 字符预览。格式不支持 → 报错（不给建议以外的动作），文件留 inbox |
| `ingest_convert` | `doc_id` | `.md`/`.txt` 复制为 `doc.md`；`.pdf` 由主 agent 先调现有 `mineru_extract` 扩展，本工具负责落盘与图片归置；记录质量指标 |
| `ingest_read_head` | `doc_id, chars` | 读 `doc.md` 头部/尾部节选（供判定与语境 prompt 构造） |
| `ingest_record` | `doc_id, fields` | 写状态文件；**校验 stage 只前进、已冻结字段不可变**，违规则拒绝 |
| `ingest_archive` | `doc_id, dataset, canonical_name` | 校验 dataset ∈ DATASETS、规范名 ≤240 字节、目标目录不冲突；建 `kb/<dataset>/<规范名>/`、移动 md/原件/图片、改写图片引用为 `_assets/` |
| `ingest_slice` | `doc_id, cursor, slice_size?` | 返回 slice 文本 + slice 内行数（UTF-8 字节累计、行边界截断） |
| `ingest_write_chunks` | `doc_id, ranges` | 校验（非空/整数/严格递增/不越界，绝对行号闭区间）→ 落盘 `_chunks/`；校验失败返回错误不推进 |
| `ingest_chunk_fallback` | `doc_id, cursor, slice_end` | 兜底：取 slice 内最后一个空行切一刀，前半落盘为一块，返回新 cursor；无空行则整 slice 为一块 |
| `ingest_write_context` | `doc_id, chunk_index, context` | 强制单行（取第一行）、>80 字符截断，就地改写 chunk 文件为 `语境 + 空行 + 正文`；记录进度 `context_next` |
| `ingest_add` | `doc_id` | 组装 multipart（labels / external_metadata / node_set）上传；轮询 `add_pipeline` 至完成；返回 chunk 名清单 |
| `ingest_cognify` | `doc_id` | 调 `cognify`（含 customPrompt 三级回退）→ 轮询 `cognify_pipeline` 至完成/超时 |
| `ingest_list` / `ingest_status` | `doc_id?` | 列出/读取状态文件，供续跑定位 |

---

## 3. 状态机

stage 定义与 v1 相同：`discover(0) → convert(1) → analyze(2) → archive(3) → chunk(4) → contextualize(5) → add(6) → cognify(7) → done`。非顺序态 `awaiting_user(reason)` / `failed(error_stage, error_message)`。

- 只前进、逐产物落盘、结果冻结——由 `ingest_record` 在代码侧强制，不再只靠 agent 自觉。
- 归档分界不变：stage ≤ 2 失败原件在 `inbox/`；stage ≥ 3 失败原件在 `kb/…/_raw/`。

---

## 4. 流水线各 stage

### stage 0–1：发现与转换【扩展 + 主 agent】

- 格式分流、MinerU 参数（ocr=auto、formula/table=true、language=ch）、质量指标记录，同 v1。
- 被拒格式的文件由主 agent 在汇报中明确提示用户移出 inbox（缓解"v1 问题 20：堵队首"），不自动跳过逻辑之外的文件。

### stage 2：分析【主 agent 语义判断 + 扩展校验】

主 agent 输入：原文件名 + `doc.md` 前 500 字符 + 扩展提供的文号命中列表。

- **文号抽取【扩展/正则】**：参考模式 `[\u4e00-\u9fa5]{1,12}[〔【\[\(（]\d{4}[〕】\]\)）]\s*\d+\s*号`，年份括号在清洗时归一为全角六角括号 `〔〕`。正则只负责"命中计数与候选列表"，采用哪个由主 agent 判断（吸收 v1 问题 17）。
- **标题**：正文有标题由主 agent 提取；无标题由主 agent 生成短标题，写入状态文件冻结。
- **dataset 判定**：主 agent 读取 `AGENTS.md` 中的 dataset 描述自行判断；结果必须 ∈ `DATASETS = ["my","tzvtc-fw","others"]`，清单外落 `others`。`AGENTS.md` 必须同步补齐三个 dataset 的描述（部署前置，见第 10 节）。
- **规范名**：正式发文 `<文号> <标题>`（恰好一个半角空格，年份全角六角括号）；标题清洗去书名号、合并空白；**示例以 `台职院〔2024〕3号 关于印发台州职业技术学院教学事故认定办法的通知` 为准**（修正 v1 问题 7）。
- 超长（>240 字节）转人工：主 agent 在对话中直接请用户给一个新名字（对话即注入口，吸收 v1 问题 18），再调 `ingest_archive`。
- 同名冲突报错，不自动加后缀。

### stage 3：归档【扩展】

`kb/<dataset>/<规范名>/` 自包含目录，同 v1。`ingest_archive` 一次性完成全部校验与移动，冲突则整体不动。

### stage 4：分块【扩展切片 + subagent 判边界 + 扩展校验落盘】

**不再有逐文档人工确认**（用户决策：分块结果由 agent 自检后直接入库）。

```text
cursor = 1
while cursor <= 总行数:
    (slice_text, slice_lines, slice_end) = ingest_slice(doc_id, cursor)
    boundaries = subagent(slice_text)        # JSON 数组：slice 内相对行号，闭区间末行
    ranges = 校验并换算为绝对行号              # b_prev 初始为 0（修正 v1 问题 11）
    校验: 非空数组 ∧ 全整数 ∧ 严格递增 ∧ 1 ≤ b_i ≤ slice_lines
    失败 → 重试一次；再失败 → ingest_chunk_fallback（最后空行切一刀）
    ingest_write_chunks(doc_id, ranges)
    cursor = 最末块末行 + 1
```

- 空数组属于**校验失败**（吸收 v1 问题 12），走重试/兜底，不会死循环。
- 兜底语义（补全 v1 问题 13）：取 slice 内最后一个空行 `k`，块 = `[cursor, k]`，新 `cursor = k + 1`；slice 内无空行则整 slice 为一块，`cursor = slice_end + 1`。
- 自检简报：主 agent 向用户一行汇报块数与最大块字数；单块 >5000 汉字时提示但**不暂停**。

### stage 5：语境生成【subagent 逐块 + 扩展清洗落盘】

- 主 agent 不读 chunk 全文：对每个块派 subagent，prompt 结构同 v1（固定前缀：标题 + 头部 5000 **字符** + 尾部 1000 **字符**节选，`<chunk>` 置最后）。单位统一为**字符**（修正 v1 问题 8）。
- subagent 输出：一句语境说明。`ingest_write_context` 落盘前强制单行 + ≤80 字符截断（吸收 v1 问题 19）。
- 逐块落盘，状态文件记 `context_next`（续跑从该块继续，吸收 v1 问题 16）；失败重试一次，再失败记 `context_skipped`，流程不中止。
- 并发派块是后续优化项，v2 仍按块号 1→N 串行。

### stage 6–7：入库【扩展，零 LLM】

已按 cognee 实际 API schema 修正（吸收 v1 问题 1–5）：

- **`add`**：multipart 字段 `data / datasetName / labels / external_metadata / node_set / run_in_background=true`。**不再传 `self_improvement`**（该参数只存在于 `remember`）。
- **等 add 完成再 cognify**：`add` 响应为 `PipelineRunInfo`，须轮询 `GET /api/v1/datasets/status?dataset=<uuid>&pipeline=add_pipeline` 至完成（吸收 v1 问题 3）。
- **name→UUID 解析**：允许调 `GET /api/v1/datasets`（仅此用途，结果可缓存；这是对 v1 第 3 轮"禁调"规约的定向破除，吸收 v1 问题 5）。
- **`cognify`**：`datasets=[<名字>]`、`runInBackground=true`、`customPrompt` 按 `prompts/<dataset>.txt → prompts/default.txt → 不传` 三级回退。`custom_prompt` 只走 cognify，add 侧无此参数（吸收 v1 问题 2）。
- `chunkSize` 不传的前提是**服务端默认已改大**，属于部署前置条件（第 10 节），不再视为已成立（吸收 v1 问题 4）。
- `labels` = `<dataset>/<规范名>`（规范名中半角逗号转全角，并入正式规约，吸收 v1 问题 22）；`external_metadata` 逐文件对齐、禁含 `node_set` 键、不含本地路径；`node_set = ["<dataset>", "doc:<doc_id>"]`（请求级）。
- 幂等与失败路径同 v1：同名同内容 no-op，409 按失败提示人工清理；`cognify` 失败只重跑 cognify。
- 轮询间隔 5 秒，超时 `INGEST_COGNIFY_TIMEOUT_MIN`（默认 30 分钟）。

---

## 5. 人工确认点（两个）

| 确认点 | 触发 | 交互 |
| --- | --- | --- |
| `doc_no_ambiguous` | ≥2 个不同文号，或 0 文号但 ≥2 个发文特征词 | 主 agent 展示候选文号列表，用户**选一个、手输一个、或留空**（留空 = 非发文）（统一 v1 问题 10） |
| `dataset_ambiguous` | ≥2 候选且主 agent 无法收敛 | 展示候选及理由，用户只能从 `DATASETS` 中选一个；不应入库则由用户中断对话 |

两个确认点同处 stage 2，顺序固定：**先文号、后 dataset**（文号决定规范名，规范名影响归档）（补全 v1 问题 14）。

---

## 6. subagent 契约

### 分块 subagent

- 输入：slice 纯文本（不附行号）；prompt 要求至少返回 1 个边界、EOF 时末块结束行为 slice 末行。
- 输出：纯 JSON 数组（slice 内相对行号，1-based，闭区间末行）；夹带文字时提取第一个 JSON 数组。
- 不持有任何文件路径与状态，只返回数组。

### 语境 subagent

- 输入：固定前缀（标题 + 节选）+ `<chunk>` 全文。
- 输出：**单行**语境说明，≤80 汉字，含标题/位置/主题三要素，无任何前缀与解释。

---

## 7. 状态文件 schema（汇总，吸收 v1 问题 25）

`.ingest/<doc_id>.json`：

```text
# 标识
doc_id, sha256, original_filename, extension
# 状态机
stage, status(active|awaiting_user|failed|done), reason?, error_stage?, error_message?
# stage 2 产出（冻结）
doc_no, is_official, title, title_source, contains_multiple_docs,
dataset, dataset_reason, dataset_candidates, dataset_source, canonical_name, archive_dir
# stage 1 质量
mineru_truncated, md_chars, md_heading_count, mineru_pages
# stage 4
slice_size_used, chunk_count, chunk_ranges, chunk_fallback
# stage 5
context_next, context_skipped, context_all_skipped
# stage 6–7
data_names, node_set_used, labels_used, prompt_file,
add_started_at, add_finished_at, cognify_started_at, cognify_finished_at, cognify_timeout
```

---

## 8. 参数（`.env`）

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `INGEST_SLICE_SIZE_KB` | 64 | slice 目标大小（UTF-8 字节，行边界截断） |
| `INGEST_OVERSIZE_WARN_CHARS` | 5000 | 单块汉字数提示阈值 |
| `INGEST_CONTEXT_HEAD_CHARS` | 5000 | 语境 prompt 头部字符数 |
| `INGEST_CONTEXT_TAIL_CHARS` | 1000 | 语境 prompt 尾部字符数 |
| `INGEST_CONTEXT_MAX_CHARS` | 80 | 语境字符上限 |
| `INGEST_COGNIFY_TIMEOUT_MIN` | 30 | 建图轮询超时 |

---

## 9. 并发约定

对话入口天然串行：**同一时刻只处理一个文档**。不支持两个终端并行 ingest 同一 dataset（数据集级轮询会互相干扰，v1 问题 21 在 v2 形态下以"不承诺"方式规避）。

---

## 10. 部署前置条件（动工 checklist）

1. cognee 服务端确认默认 `chunkSize` 已调大（否则"不传 = 自动定长"会二次切分）。
2. `AGENTS.md` 更新：补 `others` dataset 描述；入库方式从 "remember tool" 改为本流程（add + cognify）。
3. `.gitignore` 增加 `.ingest/`、`kb/`、`.env`（v1 问题 23、24）。
4. cognee 中已存在 `my`、`tzvtc-fw`、`others` 三个 dataset（与扩展常量一致）。

---

## 11. 对 v1 评审问题的处置对照

| 处置 | 问题编号 |
| --- | --- |
| **本文档已修正** | 1, 2, 3, 5, 6, 7, 8, 10, 11, 12, 13, 14, 16, 17, 18, 19, 20, 22, 25 |
| **转为部署前置条件（第 10 节）** | 4, 23, 24 |
| **以形态约定规避（第 9 节）** | 21 |
| **残留** | 9（`05` 中烟测引用，v1 文档不再维护，无需改）；15（分块确认点已取消，问题随之消失） |

---

## 12. 已知风险（v2 接受）

1. 分块边界漂移（模型计数定位）——校验只保形式正确，不保语义最优。
2. 语境质量受限于头尾节选；80 字截断可能产生半句。
3. cognify 数据集级开销；轮询无法确认单文档建图结果；不做烟测。
4. 流程规则靠 system prompt 约束主 agent 执行——`ingest_record` 的代码侧强制是第一道防线，但"按顺序走完每个 stage"仍依赖 agent 守规矩，需在 prompt 中给出明确的 stage 检查清单。
5. 不做 improve，图谱质量弱于完整流程。
