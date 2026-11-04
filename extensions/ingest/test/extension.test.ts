import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import ingestExtension from "../index.ts";
import {
	SUBAGENT_DELEGATION_REQUEST_EVENT,
	SUBAGENT_DELEGATION_RESPONSE_EVENT,
	type SubagentDelegationRequest,
} from "../delegation.ts";

interface ToolResult {
	content: { type: string; text: string }[];
	details?: Record<string, unknown>;
}

interface ToolContext {
	cwd: string;
	tools: { name: string }[];
	executeTool: (
		name: string,
		params: Record<string, unknown>,
	) => Promise<{ isError?: boolean; result: { content: { type: string; text: string }[] } }>;
}

type Execute = (
	id: string,
	params: Record<string, unknown>,
	signal: AbortSignal,
	onUpdate: undefined,
	ctx: ToolContext,
) => Promise<ToolResult>;

function registeredTools() {
	const tools = new Map<string, Execute>();
	const listeners = new Map<string, Array<(data: unknown) => void>>();
	const pi = {
		registerTool(definition: { name: string; execute: Execute }) {
			tools.set(definition.name, definition.execute);
		},
		getAllTools: () => [{ name: "subagent" }],
		events: {
			on(channel: string, handler: (data: unknown) => void) {
				const handlers = listeners.get(channel) ?? [];
				handlers.push(handler);
				listeners.set(channel, handlers);
				return () => {
					const current = listeners.get(channel) ?? [];
					listeners.set(channel, current.filter((entry) => entry !== handler));
				};
			},
			emit(channel: string, data: unknown) {
				if (channel !== SUBAGENT_DELEGATION_REQUEST_EVENT) return;
				const request = data as SubagentDelegationRequest;
				const response = {
					requestId: request.requestId,
					ownerRunId: request.ownerRunId,
					nodeId: request.nodeId,
					status: "completed",
					result: { kind: "text", text: request.agent === "yy-chunker" ? "[3]" : "示例文档正文语境" },
				};
				for (const handler of listeners.get(SUBAGENT_DELEGATION_RESPONSE_EVENT) ?? []) handler(response);
			},
		},
	} as unknown as ExtensionAPI;
	ingestExtension(pi);
	return tools;
}

async function call(tools: Map<string, Execute>, root: string, name: string, params: Record<string, unknown>) {
	const execute = tools.get(name);
	assert(execute, `missing tool ${name}`);
	const result = await execute("test", params, new AbortController().signal, undefined, {
		cwd: root,
		tools: [{ name: "subagent" }],
		async executeTool() {
			throw new Error("ingest 扩展不应再通过 ctx.executeTool 调用 subagent");
		},
	});
	assert(result.details);
	return result as ToolResult & { details: Record<string, unknown> };
}

test("tools return compact status and ingest_query returns detailed data", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-ingest-extension-test-"));
	try {
		await mkdir(path.join(root, "inbox"));
		await writeFile(path.join(root, "inbox", "示例.md"), "# 示例\n\n正文\n", "utf8");
		const tools = registeredTools();
		for (const removed of [
			"ingest_status",
			"ingest_list",
			"ingest_analyze_input",
			"ingest_slice",
			"ingest_context_input",
			"ingest_write_chunks",
			"ingest_chunk_fallback",
			"ingest_write_context",
			"ingest_skip_context",
		]) {
			assert.equal(tools.has(removed), false);
		}

		const discovered = await call(tools, root, "ingest_discover", { filename: "示例.md" });
		assert.deepEqual(Object.keys(discovered.details).sort(), ["doc_id", "ok", "output_truncated", "stage", "status"]);
		assert.deepEqual(discovered.details, {
			ok: true,
			doc_id: discovered.details.doc_id,
			stage: 1,
			status: "active",
			output_truncated: false,
		});
		assert.equal("output_truncated" in JSON.parse(discovered.content[0]!.text), false);
		const docId = discovered.details.doc_id as string;

		const documents = await call(tools, root, "ingest_query", { view: "documents" });
		assert.equal(documents.details.view, "documents");
		assert.equal((documents.details.result as unknown[]).length, 1);
		const initial = await call(tools, root, "ingest_query", { doc_id: docId, view: "state" });
		assert.equal((initial.details.result as Record<string, unknown>).stage, 1);

		const converted = await call(tools, root, "ingest_convert", { doc_id: docId });
		assert.deepEqual(Object.keys(converted.details).sort(), ["doc_id", "ok", "output_truncated", "stage", "status"]);
		assert.equal(converted.details.stage, 2);
		const analysis = await call(tools, root, "ingest_query", { doc_id: docId, view: "analysis_input" });
		assert.match((analysis.details.result as Record<string, unknown>).head as string, /^# 示例/);

		const recorded = await call(tools, root, "ingest_record_analysis", {
			doc_id: docId,
			fields: {
				doc_no: "",
				is_official: false,
				title: "示例",
				dataset: "my",
				canonical_name: "示例",
				chunking_guideline: "按段落分块",
			},
		});
		assert.equal(recorded.details.stage, 3);
		const archived = await call(tools, root, "ingest_archive", { doc_id: docId });
		assert.equal(archived.details.stage, 4);

		const chunked = await call(tools, root, "ingest_chunk", { doc_id: docId });
		assert.deepEqual(Object.keys(chunked.details).sort(), ["doc_id", "ok", "output_truncated", "stage", "status"]);
		assert.equal(chunked.details.stage, 5);

		const contextualized = await call(tools, root, "ingest_contextualize", { doc_id: docId });
		assert.deepEqual(Object.keys(contextualized.details).sort(), ["doc_id", "ok", "output_truncated", "stage", "status"]);
		assert.equal(contextualized.details.stage, 6);

		const operation = await call(tools, root, "ingest_query", { doc_id: docId, view: "operation", operation: "add" });
		assert.equal(operation.details.result, null);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
