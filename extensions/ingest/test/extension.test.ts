import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import ingestExtension from "../index.ts";

interface ToolResult {
	content: { type: string; text: string }[];
	details?: Record<string, unknown>;
}

type Execute = (
	id: string,
	params: Record<string, unknown>,
	signal: AbortSignal,
	onUpdate: undefined,
	ctx: { cwd: string },
) => Promise<ToolResult>;

function registeredTools() {
	const tools = new Map<string, Execute>();
	const pi = {
		registerTool(definition: { name: string; execute: Execute }) {
			tools.set(definition.name, definition.execute);
		},
	} as unknown as ExtensionAPI;
	ingestExtension(pi);
	return tools;
}

async function call(tools: Map<string, Execute>, root: string, name: string, params: Record<string, unknown>) {
	const execute = tools.get(name);
	assert(execute, `missing tool ${name}`);
	const result = await execute("test", params, new AbortController().signal, undefined, { cwd: root });
	assert(result.details);
	return result as ToolResult & { details: Record<string, unknown> };
}

test("tools return compact status and ingest_query returns detailed data", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-ingest-extension-test-"));
	try {
		await mkdir(path.join(root, "inbox"));
		await writeFile(path.join(root, "inbox", "示例.md"), "# 示例\n\n正文\n", "utf8");
		const tools = registeredTools();
		for (const removed of ["ingest_status", "ingest_list", "ingest_analyze_input", "ingest_slice", "ingest_context_input"]) {
			assert.equal(tools.has(removed), false);
		}

		const discovered = await call(tools, root, "ingest_discover", { filename: "示例.md" });
		assert.deepEqual(Object.keys(discovered.details).sort(), ["doc_id", "ok", "output_truncated", "stage", "status"]);
		assert.deepEqual(discovered.details, {
			ok: true,
			doc_id: discovered.details.doc_id,
			stage: 0,
			status: "active",
			output_truncated: false,
		});
		assert.equal("output_truncated" in JSON.parse(discovered.content[0]!.text), false);
		const docId = discovered.details.doc_id as string;

		const documents = await call(tools, root, "ingest_query", { view: "documents" });
		assert.equal(documents.details.view, "documents");
		assert.equal((documents.details.result as unknown[]).length, 1);
		const initial = await call(tools, root, "ingest_query", { doc_id: docId, view: "state" });
		assert.equal((initial.details.result as Record<string, unknown>).stage, 0);

		const converted = await call(tools, root, "ingest_convert", { doc_id: docId });
		assert.deepEqual(Object.keys(converted.details).sort(), ["doc_id", "ok", "output_truncated", "stage", "status"]);
		assert.equal(converted.details.stage, 1);
		const analysis = await call(tools, root, "ingest_query", { doc_id: docId, view: "analysis_input" });
		assert.match((analysis.details.result as Record<string, unknown>).head as string, /^# 示例/);

		const recorded = await call(tools, root, "ingest_record_analysis", {
			doc_id: docId,
			fields: {
				doc_no: "",
				is_official: false,
				title: "示例",
				title_source: "extracted",
				dataset: "my",
				dataset_source: "llm",
				canonical_name: "示例",
			},
		});
		assert.equal(recorded.details.stage, 2);
		const archived = await call(tools, root, "ingest_archive", { doc_id: docId });
		assert.equal(archived.details.stage, 3);

		const sliced = await call(tools, root, "ingest_query", { doc_id: docId, view: "slice", cursor: 1 });
		const slice = sliced.details.result as Record<string, unknown>;
		assert.match(slice.slice_text as string, /正文/);
		const chunked = await call(tools, root, "ingest_write_chunks", {
			doc_id: docId,
			cursor: 1,
			boundaries: [slice.slice_lines],
		});
		assert.deepEqual(Object.keys(chunked.details).sort(), ["doc_id", "next_cursor", "ok", "output_truncated", "stage", "status"]);
		assert.equal(chunked.details.stage, 4);
		assert.equal(chunked.details.next_cursor, 4);

		const contextInput = await call(tools, root, "ingest_query", { doc_id: docId, view: "context_input", chunk_index: 1 });
		assert.match((contextInput.details.result as Record<string, unknown>).chunk as string, /正文/);
		const contextualized = await call(tools, root, "ingest_write_context", {
			doc_id: docId,
			chunk_index: 1,
			context: "示例文档正文语境",
		});
		assert.deepEqual(Object.keys(contextualized.details).sort(), ["context_next", "doc_id", "ok", "output_truncated", "stage", "status"]);
		assert.equal(contextualized.details.stage, 5);
		assert.equal(contextualized.details.context_next, 2);

		const operation = await call(tools, root, "ingest_query", { doc_id: docId, view: "operation", operation: "add" });
		assert.equal(operation.details.result, null);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
