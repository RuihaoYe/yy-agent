import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CogneeClient } from "../ingest.ts";
import { queryKnowledge, searchKnowledge } from "../query.ts";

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

test("recall posts query and maps raw retrieval results", async () => {
	const server = await mockServer((request) => {
		assert.equal(request.url, "/api/v1/recall");
		return {
			body: [
				{
					kind: "chunk",
					search_type: "CHUNKS",
					text: "第三十一条 信息中心负责制定数据安全管理办法……",
					score: 0.91,
					dataset_name: "tzvtc-fw",
					metadata: { document_name: "台职院〔2026〕72号 通知_32", chunk_index: 31 },
					raw: { id: "abc" },
				},
			],
		};
	});
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl, apiToken: "token" });
		const items = await searchKnowledge(client, { query: "信息中心职责", datasets: ["tzvtc-fw"], searchType: "CHUNKS" });
		assert.equal(items.length, 1);
		assert.equal(items[0].score, 0.91);
		assert.equal(items[0].metadata?.document_name, "台职院〔2026〕72号 通知_32");
		const sent = JSON.parse(server.requests[0].body);
		assert.deepEqual(sent, { query: "信息中心职责", datasets: ["tzvtc-fw"], searchType: "CHUNKS" });
		assert.equal(server.requests[0].method, "POST");
	} finally {
		await server.close();
	}
});

test("recall omits optional fields and authorization header works", async () => {
	const server = await mockServer((request) => {
		assert.equal(request.url, "/api/v1/recall");
		return { body: [] };
	});
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl, apiToken: "secret" });
		const items = await searchKnowledge(client, { query: "测试" });
		assert.deepEqual(items, []);
		const sent = JSON.parse(server.requests[0].body);
		assert.deepEqual(sent, { query: "测试" });
	} finally {
		await server.close();
	}
});

test("search posts query and returns LLM-completed answers", async () => {
	const server = await mockServer((request) => {
		assert.equal(request.url, "/api/v1/search");
		return { body: ["信息中心负责统筹规划、制度建设和风险评估。"] };
	});
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl });
		const answers = await queryKnowledge(client, { query: "信息中心要做什么？", datasets: ["tzvtc-fw"] });
		assert.deepEqual(answers, ["信息中心负责统筹规划、制度建设和风险评估。"]);
		const sent = JSON.parse(server.requests[0].body);
		assert.deepEqual(sent, { query: "信息中心要做什么？", datasets: ["tzvtc-fw"] });
	} finally {
		await server.close();
	}
});

test("search propagates HTTP errors", async () => {
	const server = await mockServer(() => ({ status: 500, body: { detail: "boom" } }));
	try {
		const client = new CogneeClient({ baseUrl: server.baseUrl });
		await assert.rejects(queryKnowledge(client, { query: "x" }), /cognee HTTP 500/);
	} finally {
		await server.close();
	}
});
