import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addDocument, CogneeClient, cognifyDocument, type IngestState } from "../ingest.ts";

const DOC_ID = "a1b2c3d4e5f6";
const DATASET_ID = "ba846a5e-f609-55bf-8d23-7cb48a2f377e";
const CANONICAL = "台职院〔2026〕1号 测试,通知";

async function fixture(stage: IngestState["stage"] = 5) {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-cognee-test-"));
	const archive = path.join(root, "kb", "tzvtc-fw", CANONICAL);
	await mkdir(path.join(archive, "_chunks"), { recursive: true });
	await writeFile(path.join(archive, "_chunks", `${CANONICAL}_1.md`), "第一块语境\n\n第一块正文", "utf8");
	await writeFile(path.join(archive, "_chunks", `${CANONICAL}_2.md`), "第二块正文\n\n仍有正文", "utf8");
	const state: IngestState = {
		doc_id: DOC_ID,
		sha256: "a1b2c3d4e5f6ffff",
		original_filename: "原文件.pdf",
		dataset: "tzvtc-fw",
		canonical_name: CANONICAL,
		archive_dir: path.join("kb", "tzvtc-fw", CANONICAL),
		stage,
		status: "active",
		doc_no: "台职院〔2026〕1号",
		title: "测试通知",
		is_official: true,
		chunk_count: 2,
		chunk_ranges: [
			[1, 10],
			[11, 20],
		],
		context_skipped: [2],
	};
	await mkdir(path.join(root, ".ingest"), { recursive: true });
	await writeFile(path.join(root, ".ingest", `${DOC_ID}.json`), JSON.stringify(state), "utf8");
	return { root, statePath: path.join(root, ".ingest", `${DOC_ID}.json`) };
}

interface RecordedRequest {
	method: string;
	url: string;
	body: string;
}

async function mockServer(handler: (request: RecordedRequest) => { status?: number; body: unknown }) {
	const requests: RecordedRequest[] = [];
	const server = http.createServer((req, res) => {
		const buffers: Buffer[] = [];
		req.on("data", (chunk) => buffers.push(Buffer.from(chunk)));
		req.on("end", () => {
			const request = { method: req.method ?? "", url: req.url ?? "", body: Buffer.concat(buffers).toString("utf8") };
			requests.push(request);
			const result = handler(request);
			res.writeHead(result.status ?? 200, { "content-type": "application/json" });
			res.end(JSON.stringify(result.body));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert(address && typeof address === "object");
	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		requests,
		close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	};
}

function completedPipeline(request: RecordedRequest) {
	return {
		body: request.url?.includes("add_pipeline")
			? { [DATASET_ID]: "DATASET_PROCESSING_COMPLETED" }
			: { [DATASET_ID]: { cognify_pipeline: "DATASET_PROCESSING_COMPLETED" } },
	};
}

function multipartField(body: string, name: string): string {
	const match = new RegExp(`name="${name}"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--`).exec(body);
	assert(match, `missing multipart field ${name}`);
	return match[1];
}

test("add uploads aligned metadata, waits, and advances only stage 6", async () => {
	const { root, statePath } = await fixture();
	const server = await mockServer((request) => {
		if (request.url === "/api/v1/datasets") return { body: [{ id: DATASET_ID, name: "tzvtc-fw" }] };
		if (request.url === "/api/v1/add") {
			return {
				body: {
					status: "DATASET_PROCESSING_INITIATED",
					pipeline_run_id: "11111111-1111-4111-8111-111111111111",
					dataset_id: DATASET_ID,
					dataset_name: "tzvtc-fw",
				},
			};
		}
		return completedPipeline(request);
	});
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl, pollIntervalMs: 1 });
		const result = await addDocument(root, DOC_ID, client);
		assert.equal(result.data_names?.length, 2);
		const add = server.requests.find((request) => request.url === "/api/v1/add");
		assert(add);
		assert(!add.body.includes("self_improvement"));
		assert(!add.body.includes("custom_prompt"));
		const labels = JSON.parse(multipartField(add.body, "labels"));
		assert.deepEqual(labels, ["tzvtc-fw/台职院〔2026〕1号 测试，通知", "tzvtc-fw/台职院〔2026〕1号 测试，通知"]);
		const metadata = JSON.parse(multipartField(add.body, "external_metadata"));
		assert.equal(metadata.length, 2);
		assert.equal(metadata[0].context, "第一块语境");
		assert.equal(metadata[1].context, undefined);
		assert.deepEqual(metadata[1].line_range, [11, 20]);
		assert(!("node_set" in metadata[0]));
		assert(!JSON.stringify(metadata).includes(root));
		assert.match(add.body, /name="node_set"\r\n\r\ntzvtc-fw\r\n/);
		assert.match(add.body, /name="node_set"\r\n\r\ndoc:a1b2c3d4e5f6\r\n/);
		assert(server.requests.some((request) => request.url?.includes("pipeline=add_pipeline")));
		const state = JSON.parse(await readFile(statePath, "utf8"));
		assert.equal(state.stage, 6);
		assert.equal(state.status, "active");
		assert.equal(state.ingest_method, "multipart");
		assert.equal(state.chunk_count, 2);
		assert(state.add_started_at && state.add_finished_at);
		assert.deepEqual(state.add_result, result);
		const repeated = await addDocument(root, DOC_ID, client);
		assert.equal(repeated.already_completed, true);
		assert.equal(server.requests.filter((request) => request.url === "/api/v1/add").length, 1);
	} finally {
		await server.close();
	}
});

test("cognify uses dataset prompt and advances to done", async () => {
	const { root, statePath } = await fixture(6);
	await mkdir(path.join(root, "prompts"), { recursive: true });
	await writeFile(path.join(root, "prompts", "tzvtc-fw.txt"), "抽取发文单位、文号和制度关系", "utf8");
	const server = await mockServer((request) => {
		if (request.url === "/api/v1/datasets") return { body: [{ id: DATASET_ID, name: "tzvtc-fw" }] };
		if (request.url === "/api/v1/cognify") {
			return {
				body: {
					[DATASET_ID]: {
						status: "DATASET_PROCESSING_INITIATED",
						pipeline_run_id: "22222222-2222-4222-8222-222222222222",
						dataset_id: DATASET_ID,
						dataset_name: "tzvtc-fw",
					},
				},
			};
		}
		return completedPipeline(request);
	});
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl, pollIntervalMs: 1 });
		const result = await cognifyDocument(root, DOC_ID, client);
		assert.equal(result.prompt_file, "prompts/tzvtc-fw.txt");
		const cognify = server.requests.find((request) => request.url === "/api/v1/cognify");
		assert(cognify);
		assert.deepEqual(JSON.parse(cognify.body), {
			datasets: ["tzvtc-fw"],
			runInBackground: true,
			customPrompt: "抽取发文单位、文号和制度关系",
		});
		assert(server.requests.some((request) => request.url?.includes("pipeline=cognify_pipeline")));
		const state = JSON.parse(await readFile(statePath, "utf8"));
		assert.equal(state.stage, 7);
		assert.equal(state.status, "done");
		assert.equal(state.prompt_file, "prompts/tzvtc-fw.txt");
		assert.equal(state.cognify_timeout, 30);
		assert(state.cognify_started_at && state.cognify_finished_at);
		assert.deepEqual(state.cognify_result, result);
	} finally {
		await server.close();
	}
});

test("add 409 keeps stage 5 and marks a resumable failure", async () => {
	const { root, statePath } = await fixture();
	const server = await mockServer((request) => {
		if (request.url === "/api/v1/datasets") return { body: [{ id: DATASET_ID, name: "tzvtc-fw" }] };
		return { status: 409, body: { detail: "same name, different content" } };
	});
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl, pollIntervalMs: 1 });
		await assert.rejects(addDocument(root, DOC_ID, client), /409[\s\S]*删除该文档/);
		const state = JSON.parse(await readFile(statePath, "utf8"));
		assert.equal(state.stage, 5);
		assert.equal(state.status, "failed");
		assert.equal(state.error_stage, "add");
		assert(!server.requests.some((request) => request.url === "/api/v1/cognify"));
	} finally {
		await server.close();
	}
});

test("cognify failure keeps stage 6", async () => {
	const { root, statePath } = await fixture("add");
	const server = await mockServer((request) => {
		if (request.url === "/api/v1/datasets") return { body: [{ id: DATASET_ID, name: "tzvtc-fw" }] };
		if (request.url === "/api/v1/cognify") {
			return {
				body: {
					[DATASET_ID]: {
						status: "DATASET_PROCESSING_STARTED",
						pipeline_run_id: "33333333-3333-4333-8333-333333333333",
						dataset_id: DATASET_ID,
						dataset_name: "tzvtc-fw",
					},
				},
			};
		}
		return { body: { [DATASET_ID]: "DATASET_PROCESSING_ERRORED" } };
	});
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl, pollIntervalMs: 1 });
		await assert.rejects(cognifyDocument(root, DOC_ID, client), /cognify_pipeline 失败/);
		const state = JSON.parse(await readFile(statePath, "utf8"));
		assert.equal(state.stage, "add");
		assert.equal(state.status, "failed");
		assert.equal(state.error_stage, "cognify");
	} finally {
		await server.close();
	}
});

test("pipeline polling times out without advancing stage", async () => {
	const { root, statePath } = await fixture("add");
	const server = await mockServer((request) => {
		if (request.url === "/api/v1/datasets") return { body: [{ id: DATASET_ID, name: "tzvtc-fw" }] };
		if (request.url === "/api/v1/cognify") {
			return {
				body: {
					[DATASET_ID]: {
						status: "DATASET_PROCESSING_STARTED",
						pipeline_run_id: "44444444-4444-4444-8444-444444444444",
						dataset_id: DATASET_ID,
						dataset_name: "tzvtc-fw",
					},
				},
			};
		}
		return { body: { [DATASET_ID]: "DATASET_PROCESSING_STARTED" } };
	});
	let now = 0;
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl, pollIntervalMs: 1, now: () => (now += 1_000) });
		process.env.INGEST_COGNIFY_TIMEOUT_MIN = "0.0001";
		await assert.rejects(cognifyDocument(root, DOC_ID, client), /轮询超时/);
		const state = JSON.parse(await readFile(statePath, "utf8"));
		assert.equal(state.stage, "add");
		assert.equal(state.status, "failed");
	} finally {
		delete process.env.INGEST_COGNIFY_TIMEOUT_MIN;
		await server.close();
	}
});
