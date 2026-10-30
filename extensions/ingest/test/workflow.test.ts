import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	archiveDocument,
	chunkFallback,
	convertDocument,
	discoverDocument,
	getAnalysisInput,
	getContextInput,
	getStatus,
	pauseDocument,
	recordAnalysis,
	skipContext,
	sliceDocument,
	writeChunks,
	writeContext,
} from "../workflow.ts";

async function fixture() {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-ingest-test-"));
	await mkdir(path.join(root, "inbox"));
	return root;
}

async function discoverText(root: string, content = "# 示例\n\n正文") {
	await writeFile(path.join(root, "inbox", "示例.md"), content, "utf8");
	const result = await discoverDocument(root, "示例.md");
	return result.doc_id;
}

async function analyzeAndArchive(root: string, docId: string) {
	await recordAnalysis(root, docId, {
		doc_no: "",
		is_official: false,
		title: "示例文档",
		title_source: "extracted",
		contains_multiple_docs: false,
		dataset: "my",
		dataset_reason: "个人工作资料",
		dataset_candidates: ["my"],
		dataset_source: "llm",
		canonical_name: "示例文档",
	});
	return (await archiveDocument(root, docId)).state;
}

test("full text workflow and resume", async () => {
	const root = await fixture();
	try {
		const lines = Array.from({ length: 12 }, (_, index) => `第 ${index + 1} 行，包含一些中文内容。\n`);
		const original = `# 示例文档\n\n${lines.join("")}`;
		const docId = await discoverText(root, original);
		await convertDocument(root, docId);
		const analysis = await getAnalysisInput(root, docId);
		assert.equal(analysis.head.split(/\r?\n/)[0], "# 示例文档");
		const archived = await analyzeAndArchive(root, docId);
		assert.equal(archived.stage, 3);
		await assert.rejects(stat(path.join(root, "inbox", "示例.md")), { code: "ENOENT" });

		await writeFile(path.join(root, "inbox", "再次投放.md"), original, "utf8");
		const resumed = await discoverDocument(root, "再次投放.md");
		assert.equal(resumed.resume, true);
		assert.equal(resumed.state.stage, 3);

		let cursor = 1;
		for (;;) {
			const slice = await sliceDocument(root, docId, cursor, 64);
			if (slice.done) break;
			const boundaries = slice.slice_lines > 1 ? [1, slice.slice_lines] : [1];
			const written = await writeChunks(root, docId, cursor, boundaries, 64);
			cursor = written.next_cursor;
			if (written.chunk_complete) break;
		}
		const chunked = (await getStatus(root, docId)).state;
		assert.equal(chunked.stage, 4);
		assert.ok((chunked.chunk_count ?? 0) > 1);
		assert.equal(chunked.slice_size_used, 64);
		assert.equal(chunked.oversize_warn_chars, 5000);
		assert.equal(chunked.chunk_stats?.length, chunked.chunk_count);
		const archive = path.join(root, chunked.archive_dir!);
		const chunks = Array.from({ length: chunked.chunk_count! }, (_, index) =>
			path.join(archive, "_chunks", `示例文档_${index + 1}.md`),
		);
		assert.equal((await Promise.all(chunks.map((file) => readFile(file, "utf8")))).join(""), original);

		for (let index = 1; index <= chunked.chunk_count!; index += 1) {
			const context = await getContextInput(root, docId, index);
			assert.equal(context.chunk_index, index);
			if (index === 2) await skipContext(root, docId, index);
			else await writeContext(root, docId, index, `示例文档第 ${index} 块语境\n第二行会被忽略`);
		}
		const completed = (await getStatus(root, docId)).state;
		assert.equal(completed.stage, 5);
		assert.deepEqual(completed.context_skipped, [2]);
		assert.equal(completed.context_all_skipped, false);
		assert.ok((await readFile(chunks[0], "utf8")).startsWith("示例文档第 1 块语境\n\n# 示例文档"));
		assert.ok(!(await readFile(chunks[1], "utf8")).startsWith("示例文档第 2 块语境"));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("invalid boundaries do not write or advance", async () => {
	const root = await fixture();
	try {
		const docId = await discoverText(root, "第一行\n第二行\n第三行\n");
		await convertDocument(root, docId);
		const state = await analyzeAndArchive(root, docId);
		await assert.rejects(writeChunks(root, docId, 1, [], 1024), /非空/);
		const current = (await getStatus(root, docId)).state;
		assert.equal(current.chunk_next, 1);
		assert.deepEqual(current.chunk_ranges, []);
		assert.deepEqual(await readdir(path.join(root, state.archive_dir!, "_chunks")), []);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("fallback and context skip all", async () => {
	const root = await fixture();
	try {
		const docId = await discoverText(root, "第一段\n\n第二段\n第三段\n");
		await convertDocument(root, docId);
		await analyzeAndArchive(root, docId);
		const first = await chunkFallback(root, docId, 1, 4);
		assert.equal(first.next_cursor, 3);
		assert.equal(first.state.chunk_fallback, true);
		const second = await chunkFallback(root, docId, 3, 4);
		assert.equal(second.chunk_complete, true);
		await skipContext(root, docId, 1);
		const skipped = await skipContext(root, docId, 2);
		assert.equal(skipped.state.stage, 5);
		assert.equal(skipped.state.context_all_skipped, true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("user decision resumes paused analysis", async () => {
	const root = await fixture();
	try {
		const docId = await discoverText(root);
		await convertDocument(root, docId);
		await pauseDocument(root, docId, "dataset_ambiguous");
		const result = await recordAnalysis(root, docId, {
			doc_no: "",
			is_official: false,
			title: "示例",
			title_source: "extracted",
			dataset: "others",
			dataset_reason: "用户选择",
			dataset_candidates: ["my", "others"],
			dataset_source: "user",
			canonical_name: "示例",
		});
		assert.equal(result.state.stage, 2);
		assert.equal(result.state.status, "active");
		assert.equal("reason" in result.state, false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("archive conflict keeps original", async () => {
	const root = await fixture();
	try {
		const docId = await discoverText(root);
		await convertDocument(root, docId);
		await recordAnalysis(root, docId, {
			doc_no: "",
			is_official: false,
			title: "冲突",
			title_source: "extracted",
			dataset: "my",
			dataset_reason: "",
			dataset_candidates: [],
			dataset_source: "llm",
			canonical_name: "冲突",
		});
		await mkdir(path.join(root, "kb", "my", "冲突"), { recursive: true });
		await assert.rejects(archiveDocument(root, docId), /同名文档目录已存在/);
		assert.equal((await stat(path.join(root, "inbox", "示例.md"))).isFile(), true);
		assert.equal((await getStatus(root, docId)).state.stage, 2);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("PDF convert uses MinerU output", async () => {
	const root = await fixture();
	try {
		await writeFile(path.join(root, "inbox", "文件.pdf"), "%PDF-test");
		const discovered = await discoverDocument(root, "文件.pdf");
		const extracted = path.join(root, "extracted");
		await mkdir(path.join(extracted, "images"), { recursive: true });
		await writeFile(path.join(extracted, "文件.md"), "# PDF 标题\n\n![图](images/p1.jpg)\n", "utf8");
		await writeFile(path.join(extracted, "images", "p1.jpg"), "image");
		const result = await convertDocument(root, discovered.doc_id, {
			markdown: path.join(extracted, "文件.md"),
			imagesDir: path.join(extracted, "images"),
			truncated: true,
			pages: 3,
		});
		assert.equal(result.state.mineru_truncated, true);
		assert.equal(result.state.mineru_pages, 3);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
