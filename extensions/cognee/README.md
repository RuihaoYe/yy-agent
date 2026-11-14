# Cognee ingestion extension

实现文档入库工作流的 **stage 6–7**。stage 0–5 和状态查询由 `extensions/ingest` 提供；`.pi/skills/document-ingest/SKILL.md` 负责编排 Ingest、MinerU 和 Subagent。完整部署见 `docs/11-implementation.md`。

## 工具

- `ingest_add({ doc_id })`：上传当前文档的全部 chunk，并等待 `add_pipeline` 完成；成功后推进到 `add(6)`。
- `ingest_cognify({ doc_id })`：调用 dataset 级 `cognify` 并等待完成；成功后推进到 `cognify(7)`，状态为 `done`。

两个工具只返回 `{ok, doc_id, dataset, stage, status}`。完整执行结果分别保存在状态文件的 `add_result`、`cognify_result`，通过 `ingest_query({doc_id, view:"operation", operation:"add"})` 或 `operation:"cognify"` 查询。

典型顺序：

```text
contextualize(5) → ingest_add → add(6) → ingest_cognify → cognify(7) / done
```

`add` 失败只重试 `ingest_add`；`cognify` 失败或超时只重试 `ingest_cognify`。409 不会自动删除或覆盖旧数据。

## 检索工具

- `cognee_search({ query, datasets?, search_type? })`：原始检索，返回相关 chunk/实体及其相关性评分与出处（文档名、数据集），不做 LLM 综合。对应 `POST /api/v1/recall`；`search_type` 省略时 cognee 按规则自动路由。
- `cognee_query({ query, datasets?, search_type? })`：自然语言问答，基于检索内容返回 LLM 综合回答。对应 `POST /api/v1/search`，默认 `HYBRID_COMPLETION`。

`datasets` 省略时搜索所有可访问的数据集；合法值为 `my`、`tzvtc-fw`、`edu-digital`、`others`。需要精确引用原文时用 `cognee_search`，需要综合回答时用 `cognee_query`。

## 记忆工具

- `cognee_remember({ question, answer, context?, dataset? })`：将对话中的关键问答或笔记写入 cognee 记忆，对应 `POST /api/v1/remember/entry`（`qa` 类型条目）。自动携带当前 pi 会话 ID，默认写入 `my` dataset，后续可用 `cognee_query` / `cognee_search` recall 检索。仅记录有长期价值的内容（结论、决定、待办、偏好）；文档类内容仍走 inbox 入库流程。

注意：typed session entries 默认不自动建图（不跑 improve），如需图谱级检索需另行调用 `/api/v1/improve` 或 `/api/v1/memify`。

## 配置

环境变量（运行时环境或项目 `.env`，已存在的进程环境变量优先）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `COGNEE_API_URL` | `http://192.168.2.30:8000` | cognee 服务根地址，不包含 `/api/v1` |
| `COGNEE_API_TOKEN` | 不设置 | 可选 Bearer token |
| `INGEST_COGNIFY_TIMEOUT_MIN` | `30` | 后台 pipeline 轮询超时（分钟）；也作为 add 等待的安全上限 |

扩展初始化不访问网络。dataset 合法值硬编码为 `my`、`tzvtc-fw`、`edu-digital`、`others`；调用前会通过 `GET /api/v1/datasets` 确认目标存在并解析 UUID，避免服务端静默建集。

自定义抽取 prompt 按以下顺序选择：

1. `prompts/<dataset>.txt`
2. `prompts/default.txt`
3. 不发送 `customPrompt`，使用 cognee 默认值（状态中的 `prompt_file` 为 `default`）

## 与旧版第 6 轮文档的差异

依据在线 OpenAPI 和 `docs/10-workflow-v2-agent-driven.md`：

- 不向 `add` 发送 `self_improvement`（该字段不属于 add）；两步流程本身也不会调用 improve。
- 不向 `add` 发送 `custom_prompt`；仅使用 `cognify.customPrompt`。
- 后台 add 返回后先轮询 `add_pipeline`，完成才允许 cognify。
- 状态查询使用 dataset UUID，并显式传 `pipeline=add_pipeline` 或 `cognify_pipeline`。
- `node_set` 作为重复 multipart 字段发送，这是 FastAPI 列表字段的编码方式；`labels` 和 `external_metadata` 使用 JSON 字符串。

## 输入约定

状态文件至少应包含：`doc_id`、`sha256`、`original_filename`、`dataset`、`canonical_name`、`archive_dir`、`stage`、`status`、`title`、`is_official`、`chunk_count`、`chunk_ranges`。

`archive_dir` 必须准确指向项目内 `kb/<dataset>/<canonical_name>/`。chunk 文件名必须为 `<canonical_name>_1.md` 到 `<canonical_name>_N.md`，编号连续；每个文件不得超过 10 MB。

语境从 chunk 第一个空行之前提取；`context_skipped` 中的块不会把正文首段误记为语境。不会把本地路径写入 `external_metadata`。

## 加载与验证

开发时直接加载：

```bash
pi --extension ./extensions/cognee/index.ts
```

也可将 `extensions/cognee` 作为本地 pi package 安装。目录方式加载时，`index.ts` 是入口。

```bash
cd extensions/cognee
npm install
npm run typecheck
npm test
```

注意：`datasets/status` 和 `cognify` 都是 dataset 级机制，本扩展不做单文档烟测；同一文档的并发操作会被拒绝，跨多个 pi 进程的并发 ingest 不受支持。
