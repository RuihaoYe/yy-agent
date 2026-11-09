import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	archiveDocument,
	chunkDocument,
	chunkFallback,
	contextualizeDocument,
	convertDocument,
	discoverDocument,
	getAnalysisInput,
	getStatus,
	pauseDocument,
	recordAnalysis,
	writeChunks,
} from "../workflow.ts";

async function exists(file: string) {
	try {
		await access(file);
		return true;
	} catch {
		return false;
	}
}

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
		dataset: "my",
		chunking_guideline: "按小节分块；无小节时按段落分块",
		canonical_name: "示例文档",
	});
	return (await archiveDocument(root, docId)).state;
}

test("analysis stores only final semantic results", async () => {
	const root = await fixture();
	try {
		const docId = await discoverText(root);
		await convertDocument(root, docId);
		const result = await recordAnalysis(root, docId, {
			doc_no: "",
			is_official: false,
			title: "示例文档",
			dataset: "my",
			canonical_name: "示例文档",
			chunking_guideline: "按段落分块",
		});
		assert.equal(result.state.title, "示例文档");
		assert.equal(result.state.dataset, "my");
		for (const field of ["title_source", "contains_multiple_docs", "dataset_reason", "dataset_candidates", "dataset_source"]) {
			assert.equal(field in result.state, false);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("full text workflow and resume", async () => {
	const root = await fixture();
	const previousSliceSize = process.env.INGEST_SLICE_SIZE_KB;
	process.env.INGEST_SLICE_SIZE_KB = "1";
	try {
		const lines = Array.from({ length: 12 }, (_, index) => `第 ${index + 1} 行，${"包含一些中文内容。".repeat(12)}\n`);
		const original = `# 示例文档\n\n${lines.join("")}`;
		const docId = await discoverText(root, original);
		await convertDocument(root, docId);
		const analysis = await getAnalysisInput(root, docId);
		assert.equal(analysis.head.split(/\r?\n/)[0], "# 示例文档");
		const archived = await analyzeAndArchive(root, docId);
		assert.equal(archived.stage, 4);
		for (const field of ["title_source", "contains_multiple_docs", "dataset_reason", "dataset_candidates", "dataset_source"]) {
			assert.equal(field in archived, false);
		}
		await assert.rejects(stat(path.join(root, "inbox", "示例.md")), { code: "ENOENT" });

		await writeFile(path.join(root, "inbox", "再次投放.md"), original, "utf8");
		const resumed = await discoverDocument(root, "再次投放.md");
		assert.equal(resumed.resume, true);
		assert.equal(resumed.state.stage, 4);

		const prompts: string[] = [];
		const chunkAgents: string[] = [];
		await chunkDocument(root, docId, async (agent, prompt) => {
			chunkAgents.push(agent);
			prompts.push(prompt);
			return prompts.length === 1 ? "invalid" : "[1]";
		});
		assert.ok(chunkAgents.length > 0);
		assert.ok(chunkAgents.every((agent) => agent === "yy-chunker"));
		assert.ok(prompts.length > 1);
		assert.ok(prompts.every((prompt) => prompt.includes("按小节分块；无小节时按段落分块")));
		const chunked = (await getStatus(root, docId)).state;
		assert.equal(chunked.stage, 5);
		assert.ok((chunked.chunk_count ?? 0) > 1);
		assert.equal(chunked.slice_size_used, 1024);
		assert.equal(chunked.oversize_warn_chars, 5000);
		assert.equal(chunked.chunk_stats?.length, chunked.chunk_count);
		const archive = path.join(root, chunked.archive_dir!);
		const chunks = Array.from({ length: chunked.chunk_count! }, (_, index) =>
			path.join(archive, "_chunks", `示例文档_${index + 1}.md`),
		);
		assert.equal((await Promise.all(chunks.map((file) => readFile(file, "utf8")))).join(""), original);

		const contextPrompts: string[] = [];
		const contextAgents: string[] = [];
		let generated = 0;
		await contextualizeDocument(root, docId, async (agent, prompt) => {
			contextAgents.push(agent);
			contextPrompts.push(prompt);
			if (contextPrompts.length === 2 || contextPrompts.length === 3) throw new Error("mock context failure");
			generated += 1;
			return `示例文档第 ${generated} 块语境\n第二行会被忽略`;
		});
		assert.ok(contextAgents.length > 0);
		assert.ok(contextAgents.every((agent) => agent === "yy-contextualizer"));
		assert.equal(contextPrompts.length, chunked.chunk_count! + 1);
		assert.ok(contextPrompts.every((prompt) => prompt.includes("标题：示例文档")));
		assert.ok(contextPrompts.every((prompt) => prompt.indexOf("<document>") < prompt.indexOf("<chunk>")));
		const completed = (await getStatus(root, docId)).state;
		assert.equal(completed.stage, 6);
		assert.deepEqual(completed.context_skipped, [2]);
		assert.equal(completed.context_all_skipped, false);
		assert.ok((await readFile(chunks[0], "utf8")).startsWith("示例文档第 1 块语境\n\n# 示例文档"));
		assert.ok(!(await readFile(chunks[1], "utf8")).startsWith("示例文档第 2 块语境"));
		const resumedContext = await contextualizeDocument(root, docId, async () => {
			throw new Error("completed document must not call the model");
		});
		assert.equal(resumedContext.already_completed, true);
	} finally {
		if (previousSliceSize === undefined) delete process.env.INGEST_SLICE_SIZE_KB;
		else process.env.INGEST_SLICE_SIZE_KB = previousSliceSize;
		await rm(root, { recursive: true, force: true });
	}
});

test("invalid boundaries do not write or advance", async () => {
	const root = await fixture();
	try {
		const docId = await discoverText(root, "第一行\n第二行\n第三行\n");
		await convertDocument(root, docId);
		const state = await analyzeAndArchive(root, docId);
		await assert.rejects(writeChunks(root, docId, 1, []), /非空/);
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
		let attempts = 0;
		const skipped = await contextualizeDocument(root, docId, async () => {
			attempts += 1;
			return "";
		});
		assert.equal(attempts, 4);
		assert.equal(skipped.state.stage, 6);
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
			dataset: "others",
			canonical_name: "示例",
			chunking_guideline: "按段落分块",
		});
		assert.equal(result.state.stage, 3);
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
			dataset: "my",
			canonical_name: "冲突",
			chunking_guideline: "按段落分块",
		});
		await mkdir(path.join(root, "kb", "my", "冲突"), { recursive: true });
		await assert.rejects(archiveDocument(root, docId), /同名文档目录已存在/);
		assert.equal((await stat(path.join(root, "inbox", "示例.md"))).isFile(), true);
		assert.equal((await getStatus(root, docId)).state.stage, 3);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("PDF convert invokes MinerU automatically", async () => {
	const root = await fixture();
	try {
		await writeFile(path.join(root, "inbox", "文件.pdf"), "%PDF-test");
		const discovered = await discoverDocument(root, "文件.pdf");
		const extracted = path.join(root, "extracted");
		await mkdir(path.join(extracted, "images"), { recursive: true });
		await writeFile(path.join(extracted, "文件.md"), "# PDF 标题\n\n![图](images/p1.jpg)\n", "utf8");
		await writeFile(path.join(extracted, "images", "p1.jpg"), "image");
		let extractedSource = "";
		const result = await convertDocument(root, discovered.doc_id, { pages: 3 }, async (source) => {
			extractedSource = source;
			return {
				markdown: path.join(extracted, "文件.md"),
				imagesDir: path.join(extracted, "images"),
				truncated: true,
			};
		});
		assert.equal(extractedSource, path.join(root, "inbox", "文件.pdf"));
		assert.equal(result.state.mineru_truncated, true);
		assert.equal(result.state.mineru_pages, 3);
		assert.equal(await readFile(path.join(root, ".ingest", "work", discovered.doc_id, "doc.md"), "utf8"), "# PDF 标题\n\n![图](images/p1.jpg)\n");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("PDF convert cleans up MinerU outputDir after copying", async () => {
	const root = await fixture();
	try {
		await writeFile(path.join(root, "inbox", "文件.pdf"), "%PDF-test");
		const discovered = await discoverDocument(root, "文件.pdf");
		const outputDir = path.join(root, "inbox", "文件.extracted");
		await mkdir(path.join(outputDir, "images"), { recursive: true });
		await writeFile(path.join(outputDir, "文件.md"), "# PDF 标题\n\n![图](images/p1.jpg)\n", "utf8");
		await writeFile(path.join(outputDir, "images", "p1.jpg"), "image");
		const result = await convertDocument(root, discovered.doc_id, {}, async () => ({
			markdown: path.join(outputDir, "文件.md"),
			imagesDir: path.join(outputDir, "images"),
			outputDir,
		}));
		assert.equal(await exists(path.join(root, ".ingest", "work", discovered.doc_id, "doc.md")), true);
		assert.equal(await exists(outputDir), false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
