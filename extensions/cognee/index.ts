/**
 * Cognee ingestion extension (workflow stages 6–7).
 *
 * Uploads the current document's chunks with multipart /add, waits for
 * add_pipeline, then supports dataset-level /cognify and status polling.
 * Earlier workflow stages intentionally live outside this extension.
 */

import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	truncateHead,
	type AgentToolResult,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	addDocument,
	cognifyDocument,
	DATASETS,
	loadProjectEnv,
	type OperationDetails,
	readIngestState,
} from "./ingest.ts";

const DocIdParams = Type.Object({
	doc_id: Type.String({
		pattern: "^[a-f0-9]{12}$",
		description: "文档 ID：源文件 sha256 的前 12 位小写十六进制字符",
	}),
});

const namespace = {
	name: "ingest",
	description: "Deterministic document ingestion workflow operations",
	instructions:
		"Run ingest_add only after contextualize(stage 5), then run ingest_cognify after add(stage 6). On failure, retry only the failed stage; do not repeat a successful add.",
};

function operationResult(details: OperationDetails): AgentToolResult<OperationDetails> {
	const lines = [
		`${details.operation} ${details.already_completed ? "无需重复执行（已完成）" : "完成"}`,
		`doc_id: ${details.doc_id}`,
		`dataset: ${details.dataset}`,
		`status: ${details.status}`,
	];
	if (details.data_names) lines.push(`chunks: ${details.data_names.length}`, ...details.data_names.map((name) => `- ${name}`));
	if (details.labels_used) lines.push(`label: ${details.labels_used}`);
	if (details.node_set_used) lines.push(`node_set: ${JSON.stringify(details.node_set_used)}`);
	if (details.prompt_file) lines.push(`prompt_file: ${details.prompt_file}`);
	if (details.pipeline_run_id) lines.push(`pipeline_run_id: ${details.pipeline_run_id}`);
	return { content: [{ type: "text", text: lines.join("\n") }], details };
}

export default function cogneeExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ingest_add",
		label: "Cognee Add",
		description:
			"工作流 stage 6。读取 .ingest/<doc_id>.json，校验并上传 kb/<dataset>/<规范名>/_chunks/ 中全部 chunk；multipart 的 labels 与 external_metadata 逐文件对齐，设置文档级 node_set，等待 add_pipeline 完成后推进状态。不会调用 improve，也不会向 add 传 custom_prompt。",
		promptSnippet: "Upload contextualized chunks to cognee and wait for add_pipeline",
		promptGuidelines: [
			"仅在文档已经完成 contextualize(stage 5) 后调用 ingest_add。",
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
			return operationResult(details);
		},
	});

	pi.registerTool({
		name: "ingest_cognify",
		label: "Cognee Cognify",
		description:
			"工作流 stage 7。对状态文件中的 dataset 调用 cognee /cognify；customPrompt 按 prompts/<dataset>.txt → prompts/default.txt → 不传回退。轮询 cognify_pipeline 至完成或失败后写入状态。该操作是 dataset 级的，不能证明单个文档的建图效果。",
		promptSnippet: "Cognify the document dataset and wait for completion",
		promptGuidelines: [
			"仅在 ingest_add 已完成(stage 6) 后调用 ingest_cognify。",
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
			return operationResult(details);
		},
	});

	pi.registerTool({
		name: "ingest_status",
		label: "Ingest Status",
		description: `读取本地 .ingest/<doc_id>.json，供失败续跑定位；不访问 cognee。合法 dataset 清单：${DATASETS.join(", ")}。`,
		promptSnippet: "Read a document's local ingestion state",
		parameters: DocIdParams,
		namespace,
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = await readIngestState(ctx.cwd, params.doc_id);
			const text = truncateHead(JSON.stringify(state, null, 2), {
				maxLines: DEFAULT_MAX_LINES,
				maxBytes: DEFAULT_MAX_BYTES,
			});
			return {
				content: [{ type: "text", text: text.content }],
				details: { doc_id: params.doc_id, state, truncated: text.truncated },
			};
		},
	});
}
