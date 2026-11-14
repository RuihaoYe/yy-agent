import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CogneeClient } from "../ingest.ts";
import { rememberQA } from "../memory.ts";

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

test("remember/entry posts a qa entry with session id", async () => {
	const server = await mockServer((request) => {
		assert.equal(request.url, "/api/v1/remember/entry");
		return { body: { entry_id: "c4d5e6f7-8a9b-4c0d-9e1f-2a3b4c5d6e7f" } };
	});
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl });
		const result = await rememberQA(client, {
			dataset: "my",
			sessionId: "pi-01a1da4a",
			question: "信息中心2026年有哪些任务？",
			answer: "校园全光网络改造、学生安全管理平台建设。",
			context: "2026-11-14 对话",
		});
		assert.equal(result.ok, true);
		assert.equal(result.dataset, "my");
		const sent = JSON.parse(server.requests[0].body);
		assert.deepEqual(sent, {
			dataset_name: "my",
			session_id: "pi-01a1da4a",
			entry: {
				type: "qa",
				question: "信息中心2026年有哪些任务？",
				answer: "校园全光网络改造、学生安全管理平台建设。",
				context: "2026-11-14 对话",
			},
		});
	} finally {
		await server.close();
	}
});

test("remember/entry omits context when not provided", async () => {
	const server = await mockServer((request) => {
		assert.equal(request.url, "/api/v1/remember/entry");
		return { body: { entry_id: "x" } };
	});
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl });
		await rememberQA(client, { dataset: "my", sessionId: "s1", question: "笔记", answer: "" });
		const sent = JSON.parse(server.requests[0].body);
		assert.deepEqual(sent, {
			dataset_name: "my",
			session_id: "s1",
			entry: { type: "qa", question: "笔记", answer: "" },
		});
	} finally {
		await server.close();
	}
});

test("remember propagates HTTP errors", async () => {
	const server = await mockServer(() => ({ status: 422, body: { detail: "invalid entry" } }));
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl });
		await assert.rejects(rememberQA(client, { dataset: "my", sessionId: "s1", question: "q", answer: "a" }), /cognee HTTP 422/);
	} finally {
		await server.close();
	}
});
