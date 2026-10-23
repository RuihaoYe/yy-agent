# 文档入库工作流 · 第 1 轮：入口、单文档边界与状态机

> 状态：**已确认**
> 本轮范围：触发方式、文档边界、stage 定义、产物落盘位置、失败与续跑语义。
> 转换 / 归档 / 判定 / 分块 / 语境 / 入库参数 → 留待后续轮次，本轮不做决定。

---

## 1. 触发方式

命令：`/inbox-ingest [文件名]`

| 形式 | 行为 |
|---|---|
| `/inbox-ingest` | 处理 `inbox/` 中**修改时间最早**的一个文件（mtime 升序；mtime 相同按文件名字典序） |
| `/inbox-ingest <文件名>` | 处理指定文件。先按完整文件名精确匹配；无命中则按**唯一前缀**匹配；仍无命中或命中多个 → 报错并列出 `inbox/` 现有候选 |

- **每次命令只处理一个文档**，不批量串行。
- 处理结束后，若 `inbox/` 仍有文件，提示"还有 N 个待处理"。
- 不处理 `inbox/` 下的子目录与隐藏文件。

---

## 2. 单文档边界

- **一个文件 = 一个文档**。
- **不实现文档拆分**：一个 PDF 即使包含附件、成套表格或汇编多份发文，也整体作为一个文档入库，不产生多个 `doc_id`。
- 判定阶段允许 LLM 标注 `contains_multiple_docs: true`（连同判断理由）写入 `external_metadata` 备查，但**不暂停、不拆分、不阻断流程**。

### doc_id 与规范名

| 名称 | 取值 | 用途 |
|---|---|---|
| `doc_id` | 源文件 `sha256` 前 12 位（小写十六进制） | 状态文件名、`node_set` 的 `doc:` 值；不随重命名变化 |
| 规范名 | 按重命名规则得到的文档名（不含扩展名） | `kb/` 下的 md / chunk / assets 文件名 |

---

## 3. Stage 定义

状态文件：`.ingest/<doc_id>.json`

| # | stage | 产出物（必须落盘后才前进） | 失败时原件位置 |
|---|---|---|---|
| 0 | `discovered` | 源文件路径 + `sha256` + `doc_id` | `inbox/` |
| 1 | `converted` | `.ingest/work/<doc_id>/doc.md` + `images/` | `inbox/` |
| 2 | `analyzed` | 文号 / 标题 / `isOfficial` / `dataset` / 规范化名 → 写入状态文件 | `inbox/` |
| 3 | `archived` | `kb/<dataset>/<规范名>/` 下的 `<规范名>.md`、`_raw/`、`_assets/` | **已离开 `inbox/`** |
| 4 | `chunked` | `kb/<dataset>/…/_chunks/<规范名>_1.md … _N.md`（纯正文） | `kb/` |
| 5 | `contextualized` | 每个 chunk **就地改写**为 `context + "\n\n" + 正文`（此版即入库文本） | `kb/` |
| 6 | `added` | cognee 返回的 data 记录（chunk 名 → `data_id` 映射） | `kb/` |
| 7 | `cognified` | 建图完成（`GET /api/v1/datasets/status` 轮询到完成）→ **流程终点 `done`** | `kb/` |

> **第 6 轮修订**：原 stage 8 `verified`（烟测）**已删除**，`cognified` 即流程终点。原因：烟测功能暂不实现。

### 非顺序态（同样写入状态文件，不占 stage 序号）

| 状态 | 触发 | 恢复条件 |
|---|---|---|
| `awaiting_user`（带 `reason` 字段） | 流程需要人工决策，`reason` 区分具体原因 | 用户决策写回状态文件后冻结，继续推进 |
| `failed` | 任一步异常 | 记录 `error_stage` + `error_message`，stage **不前进** |

> - 本轮取消 `awaiting_split`（不实现拆分）。
> - **第 2 轮修订**：`awaiting_quality` 取消（转换质量不暂停，仅记录指标）；新增 `reason: "doc_no_ambiguous"`（文号歧义时人工确认）。见 `02-workflow-convert-and-archive.md`。

---

## 4. 产物布局

```
inbox/<原名>                                   # 投放区（未归档前原文件在此）
.ingest/<doc_id>.json                          # 状态文件
.ingest/work/<doc_id>/doc.md                   # 转换暂存（归档后 md 移入 kb）
.ingest/work/<doc_id>/images/                  # MinerU 抽出的图片暂存
```

> `kb/` 侧布局已由第 2 轮改为「每文档一个文件夹」，见 `02-workflow-convert-and-archive.md`：
> `kb/<dataset>/<规范名>/` 下含 `<规范名>.md`、`_raw/`、`_assets/`、`_chunks/`。

- `.ingest/work/<doc_id>/` 在 `cognified` 之后**保留**（供审计与问题定位），由用户手动清理。

---

## 5. 失败、续跑与幂等

### 续跑规则

- stage **只前进**。重跑 `/inbox-ingest` 时从状态文件中最后成功的 stage 的**下一步**开始。
- 已处于 `cognified`（流程终点）的 `doc_id` 再次触发 → 直接提示"已处理完成"，不重复入库。
- 原文件已归档（stage ≥ `archived`）时，从状态文件读取 `kb` 路径继续，**不再依赖 `inbox/` 中是否存在该文件**。

### 失败处理

- 归档前失败（stage ≤ `analyzed`）：原件**保留在 `inbox/`**，状态写 `failed`，`inbox/` 内不产生任何旁路日志文件。
- 归档后失败（stage ≥ `archived`）：原件**已在 `kb/…/_raw/`**，状态写 `failed`。
- 错误信息写入状态文件并在 UI 通知；同一 `doc_id` 再次触发即视为续跑。

### 幂等来源

1. **投放去重**：`discovered` 阶段计算 `sha256`，若 `.ingest/` 中已存在同 `doc_id` 且 stage ≥ `archived`，提示重复投放并终止。
2. **逐块落盘**：`contextualized` 必须**生成一块写一块**，不得全部生成完再统一写，避免中途失败导致重跑时前缀块语境漂移。
3. **cognee 侧**：`add` 以 multipart 文件上传，同名同内容 = no-op，同名不同内容 = 409。

### 回退（本轮明确不做）

- **不实现"回退到更早 stage 重做"**。stage 永不回退。
- 需要重做某文档时，由用户手动删除 `.ingest/<doc_id>.json`、`kb/…/_chunks/` 及 cognee 中对应数据后重新投放。
- 因此 409 冲突**不作为常规路径处理**：一旦出现，按失败处理并提示用户手动清理。

---

## 6. 待定的下游问题

各轮结论已分流到对应文档，本轮无待定项：

- 转换与归档 → `02-workflow-convert-and-archive.md`
- dataset 判定 → `03-workflow-dataset-routing.md`
- 分块 → `04-workflow-chunking.md`
- 语境生成 → `05-workflow-context.md`
- 入库 → `06-workflow-ingest.md`
