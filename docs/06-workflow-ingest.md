# 文档入库工作流 · 第 6 轮：入库

## 1. 调用链

```text
stage 6:  POST /api/v1/add        ← 一次请求提交本文档全部 chunk（multipart）
stage 7:  POST /api/v1/cognify    ← 一次请求对该 dataset 建图；后台执行 + 轮询
完成:     状态标记为 done（不设 stage 8）
```

- 分两步而非一次 `/remember`，是为了**重试粒度**：`cognify` 失败时只需重跑 `cognify`，不必重新上传数据。
- 不调用 `POST /api/v1/improve`；`add` 时显式传 `self_improvement=false`（其默认值为 `true`）。

---

## 2. 提交方式：multipart 文件上传

| 项       | 约定                                                                                          |
| -------- | --------------------------------------------------------------------------------------------- |
| 上传文件 | `kb/<dataset>/<规范名>/_chunks/` 下的全部文件，按块号顺序                                     |
| 文件名   | 保持 `<规范名>_N.md` 不变 → cognee 中的 data name 即为它，可读、可定位、可 `DELETE` / `PATCH` |
| dataset  | 用 **`datasetName`** 传名字，值必须来自第 3 轮的硬编码清单                                    |
| 上限     | 单文件 ≤ 10 MB（cognee 限制），超出报错                                                       |

---

## 3. `add` 请求参数

| 参数                | 值                                        |
| ------------------- | ----------------------------------------- |
| `data`              | 全部 chunk 文件（multipart）              |
| `datasetName`       | 第 3 轮判定的 dataset                     |
| `labels`            | JSON 数组，**逐文件位置对齐**，见第 4 节  |
| `external_metadata` | JSON 数组，**逐文件位置对齐**，见第 5 节  |
| `node_set`          | JSON 数组，**请求级**，见第 6 节          |
| `run_in_background` | `true`                                    |
| `self_improvement`  | **`false`**（显式传，否则默认跑 improve） |

> `chunk_size` 不传：cognee 侧已改为极大值，避免二次切分。

---

## 4. `labels`（逐文件）

- 格式：`<dataset>/<规范名>`，例如 `tzvtc-fw/台职院〔2024〕3号 关于印发…的通知`
- **同一文档的所有 chunk 用同一个 label**
- 作用域：仅存于 data record，**不参与检索过滤**；用途是后台浏览数据列表时按文档归类

---

## 5. `external_metadata`（逐文件）

```json
{
  "doc_id": "a1b2c3d4e5f6",
  "chunk_index": 3,
  "chunk_total": 12,
  "line_range": [241, 386],
  "context": "<从 chunk 文件首段解析出的语境说明>",
  "doc_no": "台职院发〔2024〕3号",
  "title": "关于印发…的通知",
  "is_official": true,
  "dataset": "tzvtc-fw",
  "original_filename": "原文件名.pdf",
  "sha256": "<源文件 sha256>"
}
```

- `context`：按第 5 轮第 7 节规则，取 `_chunks/*.md` **第一个空行之前**的内容；该块语境被跳过时省略此字段。
- 不放本地绝对路径（服务端无意义且会失效）。
- **`node_set` 是 cognee 保留键，禁止出现在此 JSON 中。**

---

## 6. `node_set`（请求级，文档级标签）

### 本轮最小实现

```text
["<dataset>", "doc:<doc_id>"]
```

- `<dataset>`：与第 3 轮清单对齐
- `doc:<doc_id>`：按文档检索的唯一途径，也是将来补标签时定位数据的基础

### 后续扩展：规则文件

- 位置：`config/node-sets.json`（独立于 `.env`，需迭代与 diff）
- 形态（示意，**本轮不实现**，规则由使用者后续编写）：

```json
{
  "dataset": {
    "tzvtc-fw": {
      "dimensions": ["year:{{doc_no_year}}", "dept:{{dept}}", "type:{{doc_type}}"]
    }
  }
}
```

- **扩展原则：只增不改**。新增维度后，早先入库的数据保持原标签，不影响使用。

### 已知限制

`node_set` 是请求级的 → **无法做 chunk 级标签**（如 `chunk:0007`）。若将来需要，只能"一 chunk 一次 `add`"。

---

## 7. `custom_prompt`（按 dataset 维护）

Prompt 文本按 dataset 分别维护：

| 优先级 | 路径                                                            |
| ------ | --------------------------------------------------------------- |
| 1      | `prompts/<dataset>.txt`                                         |
| 2      | `prompts/default.txt`                                           |
| 3      | 都不存在 → **不传 `custom_prompt`**，回退到 cognee 默认抽取提示 |

- 传参位置：`add` 的 `custom_prompt`（或 `cognify` 的 `customPrompt`，二者同义）。
- 不使用 `ontology_key`（cognee 当前无 ontology，本轮不考虑）。

---

## 8. `cognify` 请求参数

| 参数              | 值                      |
| ----------------- | ----------------------- |
| `datasets`        | `[<dataset>]`（名字）   |
| `customPrompt`    | 第 7 节的取值           |
| `runInBackground` | `true`                  |
| `chunkSize`       | 不传（cognee 侧已改大） |
| `ontologyKey`     | 不传                    |

- **注意**：`cognify` 是 **dataset 级**的，会对该 dataset 下所有未建图/需重建的数据生效，而非仅本文档。cognee 内部有 chunk 复用机制，重复调用不会把整个数据集重新抽取一遍。

---

## 9. 后台执行与轮询

| 项       | 约定                                                         |
| -------- | ------------------------------------------------------------ |
| 轮询接口 | `GET /api/v1/datasets/status`                                |
| 完成判据 | 该 dataset 的状态为 `DATASET_PROCESSING_COMPLETED`           |
| 失败判据 | 出现 `*_FAILED` 类状态 → 状态写 `failed`                     |
| 轮询间隔 | 5 秒（固定）                                                 |
| 超时     | `INGEST_COGNIFY_TIMEOUT_MIN`，默认 `30` 分钟；超时按失败处理 |

> **注意**：该状态是**数据集级**的，无法区分"本文档是否建图成功"。本轮不做烟测，因此无法在入库后确认本文档的实际效果（见第 12 节风险）。

---

## 10. 幂等与失败处理

### 幂等

| 情形                | cognee 行为         |
| ------------------- | ------------------- |
| 同名 + 内容完全相同 | **no-op**（不报错） |
| 同名 + 内容不同     | **409 Conflict**    |

- 正常续跑（stage 只前进）不会重复 `add`；stage 机保证不会无脑重跑。
- 若出现 409（意味着同名 chunk 内容变了，通常源于人工回退重做）：**按失败处理**，提示「删除该文档在 cognee 中的旧数据或人工确认后重试」——与第 1 轮"不实现回退"一致。

### 失败

| 失败点                | 处理                                                 |
| --------------------- | ---------------------------------------------------- |
| `add` 失败            | stage 停在 6，重跑即重新上传（同内容为 no-op，安全） |
| `cognify` 失败 / 超时 | stage 停在 7，**只重跑 `cognify`**，不重新上传       |
| 409                   | 见上，按失败处理并提示人工清理                       |
| 单文件 > 10 MB        | `add` 前校验，报错                                   |

---

## 11. 状态文件字段（本轮新增）

```text
ingest_method          "multipart"
data_names             ["<规范名>_1.md", …]       # 上传文件名清单
node_set_used          ["tzvtc-fw", "doc:…"]
labels_used            "<dataset>/<规范名>"
prompt_file            实际使用的 prompt 路径（或 "default"）
add_started_at / add_finished_at
cognify_started_at / cognify_finished_at
cognify_timeout        本次超时分钟数
```

---

## 12. 已知风险（本轮明确接受）

| 风险                         | 后果                                                                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **不做烟测**                 | 无法发现"cognee `chunk_size` 未改大导致二次切分"，也无法确认 `node_set` / `labels` 是否真正生效；入库后如检索异常，需人工排查 |
| `datasets/status` 是数据集级 | 无法确认"本文档"是否建图成功                                                                                                  |
| `node_set` 请求级            | 无 chunk 级过滤能力                                                                                                           |
| 不做 improve                 | 图谱缺少改进环节（实体消歧、摘要节点等），检索召回可能弱于完整流程                                                            |
| `cognify` 是数据集级         | 大 dataset 下每次 `cognify` 都可能触发对其他文档的处理（有 chunk 复用，但仍有开销）                                           |
