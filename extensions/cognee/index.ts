import { type AgentToolResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	addDocument,
	cognifyDocument,
	CogneeClient,
	loadProjectEnv,
	readIngestState,
	type IngestState,
	type OperationDetails,
} from "./ingest.ts";
import { searchKnowledge, queryKnowledge, type RecallItem, type RetrievalParams } from "./query.ts";
import { rememberQA, type RememberResult } from "./memory.ts";

const DocIdParams = Type.Object({
	doc_id: Type.String({
		pattern: "^[a-f0-9]{12}$",
		description: "文档 ID：源文件 sha256 的前 12 位小写十六进制字符",
	}),
});

const RetrievalParamsSchema = Type.Object({
	query: Type.String({ description: "检索或提问内容" }),
	datasets: Type.Optional(
		Type.Array(Type.Union([Type.Literal("my"), Type.Literal("tzvtc-fw"), Type.Literal("edu-digital"), Type.Literal("others")]), {
			description: "限定检索的数据集；省略时搜索所有可访问的数据集",
		}),
	),
	search_type: Type.Optional(
		Type.String({
			description:
				"检索策略，如 CHUNKS / SUMMARIES / GRAPH_COMPLETION / RAG_COMPLETION / HYBRID_COMPLETION；省略时 cognee 自动路由",
		}),
	),
});

const namespace = {
	name: "ingest",
	description: "Deterministic document ingestion workflow operations",
	instructions:
		"Run ingest_add only after contextualize(stage 6), then run ingest_cognify after add(stage 7). Use ingest_query view=operation for detailed pipeline results. On failure, retry only the failed stage; do not repeat a successful add.",
};

function operationResult(details: OperationDetails, state: IngestState): AgentToolResult<Record<string, unknown>> {
	const compact = {
		ok: true,
		doc_id: details.doc_id,
		dataset: details.dataset,
		stage: state.stage,
		status: state.status,
	};
	return { content: [{ type: "text", text: JSON.stringify(compact, null, 2) }], details: compact };
}

const cogneeNamespace = {
	name: "cognee",
	description: "Knowledge base retrieval against cognee",
	instructions:
		"cognee_search performs raw retrieval (chunks/entities with scores and sources, no LLM synthesis). cognee_query asks a natural-language question and returns an LLM-completed answer grounded in retrieved content. Prefer cognee_search when you need exact citations, cognee_query when you need a synthesized answer.",
};

function compactRecallItem(item: RecallItem) {
	return {
		kind: item.kind,
		score: item.score,
		dataset: item.dataset_name,
		document: item.metadata?.document_name,
		text: item.text,
	};
}

function toolResult(details: Record<string, unknown>): AgentToolResult<Record<string, unknown>> {
	return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
}

const DatasetSchema = Type.Union([Type.Literal("my"), Type.Literal("tzvtc-fw"), Type.Literal("edu-digital"), Type.Literal("others")]);

const RememberParamsSchema = Type.Object({
	question: Type.String({ description: "问题或主题，如‘信息中心2026年有哪些任务’" }),
	answer: Type.String({ description: "回答或要点内容；存纯笔记时可传空字符串" }),
	context: Type.Optional(Type.String({ description: "附加上下文，如来源、日期、相关文档，可省略" })),
	dataset: Type.Optional(DatasetSchema),
});

export default function cogneeExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ingest_add",
		label: "Cognee Add",
		description:
			"Ingest 工作流 stage 7。读取 .ingest/<doc_id>.json，校验并上传 kb/<dataset>/<规范名>/_chunks/ 中全部 chunk；等待 add_pipeline 完成后推进状态。仅返回 ok/doc_id/dataset/stage/status，完整执行结果用 ingest_query(view=operation, operation=add) 查询。",
		promptSnippet: "Upload contextualized chunks to cognee and wait for add_pipeline",
		promptGuidelines: [
			"仅在文档已经完成 contextualize(stage 6) 后调用 ingest_add。",
			"ingest_add 成功后必须再调用 ingest_cognify；add 失败时只重试 add，409 需提示人工清理旧数据。",
		],
		parameters: DocIdParams,
		namespace,
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			await loadProjectEnv(ctx.cwd);
			const details = await addDocument(ctx.cwd, params.doc_id, undefined, signal, (partial) => {
				onUpdate?.({ content: [{ type: "text", text: `cognee add: ${partial.status}` }], details: partial });
			});
			return operationResult(details, await readIngestState(ctx.cwd, params.doc_id));
		},
	});

	pi.registerTool({
		name: "ingest_cognify",
		label: "Cognee Cognify",
		description:
			"Ingest 工作流 stage 8。对状态文件中的 dataset 调用 cognee /cognify；轮询 cognify_pipeline 至完成或失败后写入状态。仅返回 ok/doc_id/dataset/stage/status，完整执行结果用 ingest_query(view=operation, operation=cognify) 查询。该操作是 dataset 级的。",
		promptSnippet: "Cognify the document dataset and wait for completion",
		promptGuidelines: [
			"仅在 ingest_add 已完成(stage 7) 后调用 ingest_cognify。",
			"cognify 失败或超时只重试 ingest_cognify，不要重新上传 chunk。",
		],
		parameters: DocIdParams,
		namespace,
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			await loadProjectEnv(ctx.cwd);
			const details = await cognifyDocument(ctx.cwd, params.doc_id, undefined, signal, (partial) => {
				onUpdate?.({ content: [{ type: "text", text: `cognee cognify: ${partial.status}` }], details: partial });
			});
			return operationResult(details, await readIngestState(ctx.cwd, params.doc_id));
		},
	});

	pi.registerTool({
		name: "cognee_search",
		label: "Cognee Search",
		description:
			"在 cognee 知识库中做原始检索：按相关性返回原始 chunk/实体及其评分与出处，不做 LLM 综合。对应 cognee POST /api/v1/recall；search_type 省略时 cognee 按规则自动路由。需要精确引用原文时使用本工具。",
		promptSnippet: "Raw retrieval of relevant chunks/entities with scores and sources",
		parameters: RetrievalParamsSchema,
		namespace: cogneeNamespace,
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			await loadProjectEnv(ctx.cwd);
			const retrieval: RetrievalParams = { query: params.query, datasets: params.datasets, searchType: params.search_type };
			const items = await searchKnowledge(new CogneeClient(), retrieval, signal);
			const results = items.map(compactRecallItem);
			return toolResult({
				ok: true,
				query: params.query,
				datasets: params.datasets ?? null,
				search_type: params.search_type ?? null,
				count: results.length,
				results,
			});
		},
	});

	pi.registerTool({
		name: "cognee_query",
		label: "Cognee Query",
		description:
			"对 cognee 知识库做自然语言问答：基于检索到的内容返回 LLM 综合回答。对应 cognee POST /api/v1/search，默认 HYBRID_COMPLETION（passages + 实体 + 回答）。需要逐条出处时使用 cognee_search。",
		promptSnippet: "Natural-language question answering over the knowledge base",
		parameters: RetrievalParamsSchema,
		namespace: cogneeNamespace,
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			await loadProjectEnv(ctx.cwd);
			const retrieval: RetrievalParams = { query: params.query, datasets: params.datasets, searchType: params.search_type };
			const answers = await queryKnowledge(new CogneeClient(), retrieval, signal);
			return toolResult({
				ok: true,
				query: params.query,
				datasets: params.datasets ?? null,
				search_type: params.search_type ?? "HYBRID_COMPLETION",
				answers,
			});
		},
	});

	pi.registerTool({
		name: "cognee_remember",
		label: "Cognee Remember",
		description:
			"将对话中的关键问答或笔记写入 cognee 记忆（POST /api/v1/remember/entry，qa 类型），自动携带当前会话 ID，默认写入 my dataset，供后续 cognee_query / cognee_search recall 检索。",
		promptSnippet: "Store a key QA pair or note into cognee memory for later recall",
		promptGuidelines: [
			"仅记录有长期价值的内容（结论、决定、待办、偏好），不要把闲聊或临时中间结果入库。",
			"文档类内容仍走 inbox 入库流程，不用本工具替代。",
		],
		parameters: RememberParamsSchema,
		namespace: cogneeNamespace,
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			await loadProjectEnv(ctx.cwd);
			const dataset = params.dataset ?? "my";
			const sessionId = ctx.sessionManager.getSessionId();
			const result: RememberResult = await rememberQA(
				new CogneeClient(),
				{ dataset, sessionId, question: params.question, answer: params.answer, context: params.context },
				signal,
			);
			return toolResult({ ...result });
		},
	});
}
