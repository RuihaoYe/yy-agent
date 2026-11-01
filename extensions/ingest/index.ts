import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type AgentToolResult,
	type ExtensionAPI,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	archiveDocument,
	chunkFallback,
	compactResult,
	convertDocument,
	DATASETS,
	discoverDocument,
	failDocument,
	loadIngestEnv,
	pauseDocument,
	queryDocuments,
	QUERY_VIEWS,
	recordAnalysis,
	skipContext,
	STAGES,
	writeChunks,
	writeContext,
} from "./workflow.ts";

const DocId = Type.String({
	pattern: "^[a-f0-9]{12}$",
	description: "文档 ID：源文件 sha256 的前 12 位小写十六进制字符",
});

const namespace = {
	name: "ingest",
	description: "Deterministic document ingestion workflow operations",
	instructions:
		"Run stages in order and use compact status results. Use ingest_query for state, cursors, detailed inputs, slices, and operation results. Run ingest_add only after contextualize(stage 5), then ingest_cognify after add(stage 6).",
};

const mutatingAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

type Details = Record<string, unknown>;

function toolResult(details: Details): AgentToolResult<Details> {
	const truncation = truncateHead(JSON.stringify(details, null, 2), {
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: DEFAULT_MAX_BYTES,
	});
	let text = truncation.content;
	if (truncation.truncated) {
		text += "\n\n[工具输出已截断。slice 查询请减小 slice_size；context_input 查询请按流程跳过该块。完整数据仍保存在项目文档和状态文件中。]";
	}
	return {
		content: [{ type: "text", text }],
		details: { ...details, output_truncated: truncation.truncated },
	};
}

async function run(root: string, operation: () => Promise<Record<string, unknown>>): Promise<AgentToolResult<Details>> {
	await loadIngestEnv(root);
	return toolResult({ ok: true, ...compactResult(await operation()) });
}

async function runQuery(root: string, operation: () => Promise<object>): Promise<AgentToolResult<Details>> {
	await loadIngestEnv(root);
	return toolResult({ ok: true, ...(await operation()) });
}

export default function ingestExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ingest_query",
		label: "Ingest Query",
		description: `统一详细查询。view=state/documents/analysis_input/slice/context_input/operation；slice 输出最多 ${DEFAULT_MAX_LINES} 行/${DEFAULT_MAX_BYTES} bytes，截断时减小 slice_size；context_input 截断时跳过该块。`,
		promptSnippet: "Query detailed ingestion state and execution data",
		parameters: Type.Object({
			doc_id: Type.Optional(DocId),
			view: StringEnum(QUERY_VIEWS),
			cursor: Type.Optional(Type.Integer({ minimum: 1 })),
			slice_size: Type.Optional(Type.Integer({ minimum: 1, description: "slice 查询的 UTF-8 字节数" })),
			chunk_index: Type.Optional(Type.Integer({ minimum: 1 })),
			operation: Type.Optional(StringEnum(["add", "cognify"] as const)),
		}),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return runQuery(ctx.cwd, () =>
				queryDocuments(ctx.cwd, {
					docId: params.doc_id,
					view: params.view,
					cursor: params.cursor,
					sliceSize: params.slice_size,
					chunkIndex: params.chunk_index,
					operation: params.operation,
				}),
			);
		},
	});

	pi.registerTool({
		name: "ingest_discover",
		label: "Ingest Discover",
		description: "工作流 stage 0。选择 inbox 文件（缺省取 mtime 最早），计算 sha256，创建或定位状态文件；支持 pdf/md/txt。返回精简状态。",
		promptSnippet: "Discover or resume an inbox document",
		parameters: Type.Object({ filename: Type.Optional(Type.String({ description: "inbox 中的完整文件名" })) }),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => discoverDocument(ctx.cwd, params.filename));
		},
	});

	pi.registerTool({
		name: "ingest_convert",
		label: "Ingest Convert",
		description: "工作流 stage 1。MD/TXT 直接转换为 work/doc.md；PDF 接收 mineru_extract 生成的 Markdown 和可选图片目录并落盘。返回精简状态。",
		promptSnippet: "Convert document text or MinerU output to Markdown",
		parameters: Type.Object({
			doc_id: DocId,
			markdown: Type.Optional(Type.String({ description: "PDF 的 MinerU Markdown 文件路径" })),
			images_dir: Type.Optional(Type.String({ description: "PDF 的 MinerU 图片目录" })),
			truncated: Type.Optional(Type.Boolean({ description: "MinerU details.truncated 的值" })),
			pages: Type.Optional(Type.Integer({ minimum: 1 })),
		}),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return run(ctx.cwd, () =>
				convertDocument(ctx.cwd, params.doc_id, {
					markdown: params.markdown,
					imagesDir: params.images_dir,
					truncated: params.truncated,
					pages: params.pages,
				}),
			);
		},
	});

	pi.registerTool({
		name: "ingest_record_analysis",
		label: "Ingest Record Analysis",
		description: "工作流 stage 2。校验并冻结主 Agent 的标题、文号、正式发文属性、dataset 和规范名；也可在用户确认后恢复暂停。返回精简状态。",
		promptSnippet: "Validate and freeze document semantic analysis",
		parameters: Type.Object({
			doc_id: DocId,
			fields: Type.Object({
				doc_no: Type.Optional(Type.String()),
				is_official: Type.Boolean(),
				title: Type.String(),
				title_source: StringEnum(["extracted", "llm_generated"] as const),
				contains_multiple_docs: Type.Optional(Type.Boolean()),
				dataset: StringEnum(DATASETS),
				dataset_reason: Type.Optional(Type.String()),
				dataset_candidates: Type.Optional(Type.Array(Type.String())),
				dataset_source: StringEnum(["llm", "user", "fallback_others"] as const),
				canonical_name: Type.String({ description: "不超过 240 UTF-8 bytes 的规范名" }),
			}),
		}),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => recordAnalysis(ctx.cwd, params.doc_id, params.fields));
		},
	});

	pi.registerTool({
		name: "ingest_archive",
		label: "Ingest Archive",
		description: "工作流 stage 3。原子组装 kb/<dataset>/<规范名>/，归档原件、Markdown 和图片并初始化分块状态。返回精简状态。",
		promptSnippet: "Archive the analyzed document",
		parameters: Type.Object({ doc_id: DocId }),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => archiveDocument(ctx.cwd, params.doc_id));
		},
	});

	pi.registerTool({
		name: "ingest_write_chunks",
		label: "Ingest Write Chunks",
		description: "校验 Subagent 返回的 slice 内相对末行边界，转换为绝对行区间并追加 chunk；返回精简状态和 next_cursor。",
		promptSnippet: "Validate semantic boundaries and write chunks",
		parameters: Type.Object({
			doc_id: DocId,
			cursor: Type.Integer({ minimum: 1 }),
			boundaries: Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1 }),
			slice_size: Type.Optional(Type.Integer({ minimum: 1 })),
		}),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => writeChunks(ctx.cwd, params.doc_id, params.cursor, params.boundaries, params.slice_size));
		},
	});

	pi.registerTool({
		name: "ingest_chunk_fallback",
		label: "Ingest Chunk Fallback",
		description: "第二次分块失败后的兜底：取 slice 内最后一个空行切一刀；无空行则整个 slice 为一块。返回精简状态和 next_cursor。",
		promptSnippet: "Write a deterministic fallback chunk",
		parameters: Type.Object({
			doc_id: DocId,
			cursor: Type.Integer({ minimum: 1 }),
			slice_end: Type.Integer({ minimum: 1 }),
		}),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => chunkFallback(ctx.cwd, params.doc_id, params.cursor, params.slice_end));
		},
	});

	pi.registerTool({
		name: "ingest_write_context",
		label: "Ingest Write Context",
		description: "将单行语境写入当前 chunk 开头并推进 context_next；强制取第一行并按 INGEST_CONTEXT_MAX_CHARS 截断。返回精简状态和 context_next。",
		promptSnippet: "Write one generated chunk context",
		parameters: Type.Object({ doc_id: DocId, chunk_index: Type.Integer({ minimum: 1 }), context: Type.String() }),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => writeContext(ctx.cwd, params.doc_id, params.chunk_index, params.context));
		},
	});

	pi.registerTool({
		name: "ingest_skip_context",
		label: "Ingest Skip Context",
		description: "语境生成重试仍失败或输入截断时跳过当前块，保留原文并推进 context_next。返回精简状态和 context_next。",
		promptSnippet: "Skip context generation for one chunk",
		parameters: Type.Object({ doc_id: DocId, chunk_index: Type.Integer({ minimum: 1 }) }),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => skipContext(ctx.cwd, params.doc_id, params.chunk_index));
		},
	});

	pi.registerTool({
		name: "ingest_pause",
		label: "Ingest Pause",
		description: "文号或 dataset 需要人工确认时，将文档置为 awaiting_user；用户回答后用 ingest_record_analysis 恢复。返回精简状态。",
		promptSnippet: "Pause ingestion for a required user decision",
		parameters: Type.Object({
			doc_id: DocId,
			reason: StringEnum(["doc_no_ambiguous", "dataset_ambiguous"] as const),
		}),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => pauseDocument(ctx.cwd, params.doc_id, params.reason));
		},
	});

	pi.registerTool({
		name: "ingest_fail",
		label: "Ingest Fail",
		description: "记录未处理异常、实际失败操作和错误摘要；stage 不前进。返回精简状态。",
		promptSnippet: "Record an ingestion failure",
		parameters: Type.Object({
			doc_id: DocId,
			message: Type.String(),
			stage: Type.Optional(StringEnum(STAGES)),
		}),
		namespace,
		annotations: mutatingAnnotations,
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => failDocument(ctx.cwd, params.doc_id, params.message, params.stage));
		},
	});
}
