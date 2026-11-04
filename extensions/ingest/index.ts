import path from "node:path";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type AgentToolResult,
	type ExtensionAPI,
	type ExtensionToolContext,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	archiveDocument,
	chunkDocument,
	compactResult,
	contextualizeDocument,
	convertDocument,
	DATASETS,
	discoverDocument,
	failDocument,
	loadIngestEnv,
	pauseDocument,
	queryDocuments,
	QUERY_VIEWS,
	recordAnalysis,
	STAGES,
	type SubagentRunner,
} from "./workflow.ts";

const DocId = Type.String({
	pattern: "^[a-f0-9]{12}$",
	description: "文档 ID：源文件 sha256 的前 12 位小写十六进制字符",
});

const namespace = {
	name: "ingest",
	description: "Deterministic document ingestion workflow operations",
	instructions:
		"Run stages in order and use compact status results. Use ingest_query for state and detailed execution data. Run ingest_chunk and ingest_contextualize to complete those stages inside the extension. Run ingest_add only after contextualize(stage 5), then ingest_cognify after add(stage 6).",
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
		text += "\n\n[工具输出已截断。完整数据仍保存在项目文档和状态文件中。]";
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

/** 基于扩展 ctx 构造通用 subagent 执行器；具体 agent 与错误包装由工作流实现负责。 */
function subagentRunner(ctx: Pick<ExtensionToolContext, "cwd" | "tools" | "executeTool">, signal?: AbortSignal): SubagentRunner {
	if (!ctx.tools.some((tool) => tool.name === "subagent")) throw new Error("缺少 subagent tool，无法执行 subagent 任务");
	return async (agent, task) => {
		const outcome = await ctx.executeTool("subagent", { agent, task, cwd: ctx.cwd }, { signal });
		const text = outcome.result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		if (outcome.isError) throw new Error(text || "未知错误");
		return text;
	};
}

export default function ingestExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ingest_query",
		label: "Ingest Query",
		description: "统一详细查询。view=state/documents/analysis_input/operation。",
		promptSnippet: "Query detailed ingestion state and execution data",
		parameters: Type.Object({
			doc_id: Type.Optional(DocId),
			view: StringEnum(QUERY_VIEWS),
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
					operation: params.operation,
				}),
			);
		},
	});

	pi.registerTool({
		name: "ingest_discover",
		label: "Ingest Discover",
		description: "工作流 stage 1。选择 inbox 文件（缺省取 mtime 最早）,支持 pdf/md/txt。",
		promptSnippet: "选择 inbox 文件",
		parameters: Type.Object({ filename: Type.Optional(Type.String({ description: "完整文件名" })) }),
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
		description: "工作流 stage 2。MD/TXT 直接转换为 work/doc.md；PDF 自动调用 mineru_extract 并落盘 Markdown 和图片。返回精简状态。",
		promptSnippet: "Convert documents and run MinerU for PDFs",
		parameters: Type.Object({ doc_id: DocId }),
		namespace,
		annotations: { ...mutatingAnnotations, openWorldHint: true },
		executionMode: "sequential",
		async execute(_id, params, signal, _onUpdate, ctx) {
			return run(ctx.cwd, () =>
				convertDocument(ctx.cwd, params.doc_id, {}, async (source) => {
					if (!ctx.tools.some((tool) => tool.name === "mineru_extract")) {
						throw new Error("缺少 mineru_extract tool，无法转换 PDF");
					}
					const outcome = await ctx.executeTool(
						"mineru_extract",
						{ source, formula: true, table: true, language: "ch" },
						{ signal },
					);
					const text = outcome.result.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n");
					if (outcome.isError) throw new Error(`mineru_extract 调用失败：${text || "未知错误"}`);
					const details = outcome.result.details as
						| { markdownFile?: unknown; outputDir?: unknown; truncated?: unknown }
						| undefined;
					if (typeof details?.markdownFile !== "string" || typeof details.outputDir !== "string") {
						throw new Error("mineru_extract 返回结果缺少 markdownFile 或 outputDir");
					}
					return {
						markdown: details.markdownFile,
						imagesDir: path.join(details.outputDir, "images"),
						truncated: details.truncated === true,
					};
				}),
			);
		},
	});

	pi.registerTool({
		name: "ingest_record_analysis",
		label: "Ingest Record Analysis",
		description: "工作流 stage 3。校验并冻结主 Agent 的标题、文号、正式发文属性、dataset、规范名和分块基本方针；也可在用户确认后恢复暂停。",
		promptSnippet: "Validate and freeze document semantic analysis",
		parameters: Type.Object({
			doc_id: DocId,
			fields: Type.Object({
				doc_no: Type.Optional(Type.String()),
				is_official: Type.Boolean(),
				title: Type.String(),
				dataset: StringEnum(DATASETS),
				canonical_name: Type.String({ description: "不超过 240 UTF-8 bytes 的规范名" }),
				chunking_guideline: Type.String({ description: "本文档的分块基本方针，如按章节、小节或段落分块" }),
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
		description: "工作流 stage 4。原子组装 kb/<dataset>/<规范名>/，归档原件、Markdown 和图片并初始化分块状态。",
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
		name: "ingest_chunk",
		label: "Ingest Chunk",
		description: "工作流 stage 5。完成文档分块，内部按 INGEST_SLICE_SIZE_KB 切片，调用 yy-chunker subagent 并注入 chunking_guideline。",
		promptSnippet: "Complete document chunking inside the extension",
		parameters: Type.Object({ doc_id: DocId }),
		namespace,
		annotations: { ...mutatingAnnotations, openWorldHint: true },
		executionMode: "sequential",
		async execute(_id, params, signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => chunkDocument(ctx.cwd, params.doc_id, subagentRunner(ctx, signal), signal));
		},
	});

	pi.registerTool({
		name: "ingest_contextualize",
		label: "Ingest Contextualize",
		description: "工作流 stage 6。一次性完成全部剩余语境增强：内部按 context_next 逐块构造输入、调用 yy-contextualizer、重试一次、失败跳过并逐块落盘。",
		promptSnippet: "Complete contextual retrieval inside the extension",
		parameters: Type.Object({ doc_id: DocId }),
		namespace,
		annotations: { ...mutatingAnnotations, openWorldHint: true },
		executionMode: "sequential",
		async execute(_id, params, signal, _onUpdate, ctx) {
			return run(ctx.cwd, () => contextualizeDocument(ctx.cwd, params.doc_id, subagentRunner(ctx, signal), signal));
		},
	});

	pi.registerTool({
		name: "ingest_pause",
		label: "Ingest Pause",
		description: "文号或 dataset 需要人工确认时，将文档置为 awaiting_user；用户回答后用 ingest_record_analysis 恢复。",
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
		description: "记录未处理异常、实际失败操作和错误摘要；stage 不前进。",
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
