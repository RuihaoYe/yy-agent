import { type AgentToolResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	addDocument,
	cognifyDocument,
	loadProjectEnv,
	readIngestState,
	type IngestState,
	type OperationDetails,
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
		"Run ingest_add only after contextualize(stage 5), then run ingest_cognify after add(stage 6). Use ingest_query view=operation for detailed pipeline results. On failure, retry only the failed stage; do not repeat a successful add.",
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

export default function cogneeExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ingest_add",
		label: "Cognee Add",
		description:
			"工作流 stage 6。读取 .ingest/<doc_id>.json，校验并上传 kb/<dataset>/<规范名>/_chunks/ 中全部 chunk；等待 add_pipeline 完成后推进状态。仅返回 ok/doc_id/dataset/stage/status，完整执行结果用 ingest_query(view=operation, operation=add) 查询。",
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
			return operationResult(details, await readIngestState(ctx.cwd, params.doc_id));
		},
	});

	pi.registerTool({
		name: "ingest_cognify",
		label: "Cognee Cognify",
		description:
			"工作流 stage 7。对状态文件中的 dataset 调用 cognee /cognify；轮询 cognify_pipeline 至完成或失败后写入状态。仅返回 ok/doc_id/dataset/stage/status，完整执行结果用 ingest_query(view=operation, operation=cognify) 查询。该操作是 dataset 级的。",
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
			return operationResult(details, await readIngestState(ctx.cwd, params.doc_id));
		},
	});
}
