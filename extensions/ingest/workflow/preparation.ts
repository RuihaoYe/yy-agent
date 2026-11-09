import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	chars,
	clearFailure,
	ensureActive,
	errorMessage,
	fail,
	pathExists,
	readWorkflowState,
	relative,
	requireStage,
	requiredString,
	statePath,
	textOf,
	withDocumentQueue,
	workDir,
	writeState,
	type WorkflowState,
} from "./common.ts";

const SUPPORTED_EXTENSIONS = new Set([".pdf", ".md", ".txt"]);

async function sha256File(file: string): Promise<string> {
	const digest = createHash("sha256");
	for await (const block of createReadStream(file)) digest.update(block as Buffer);
	return digest.digest("hex");
}

export async function discoverDocument(root: string, filename?: string) {
	const inbox = path.join(root, "inbox");
	let entries;
	try {
		entries = await readdir(inbox, { withFileTypes: true });
	} catch (error) {
		fail(`无法读取 inbox 目录 ${inbox}：${errorMessage(error)}`);
	}
	let candidates = entries.filter((entry) => entry.isFile() && !entry.name.startsWith("."));
	if (candidates.length === 0) fail("inbox 中没有可处理的文件");

	if (filename !== undefined) {
		candidates = candidates.filter((entry) => entry.name === filename);
		if (candidates.length === 0) fail(`inbox 中找不到指定文件：${filename}`);
	}

	// 每次都执行一次排序，取最早的文件
	const withStats = await Promise.all(
		candidates.map(async (entry) => {
			const file = path.join(inbox, entry.name);
			return { file, name: entry.name, mtimeNs: (await stat(file, { bigint: true })).mtimeNs };
		}),
	);
	withStats.sort((a, b) => (a.mtimeNs === b.mtimeNs ? a.name.localeCompare(b.name) : a.mtimeNs < b.mtimeNs ? -1 : 1));
	const source = withStats[0].file;

	const extension = path.extname(source).toLowerCase();
	if (!SUPPORTED_EXTENSIONS.has(extension)) {
		fail(`不支持 ${extension || "(无扩展名)"}；当前仅支持 pdf / md / txt，请先手动转换为 md 后重新投放。文件仍保留在 inbox`);
	}

	const sha256 = await sha256File(source);
	const docId = sha256.slice(0, 12);
	const result = await withDocumentQueue(root, docId, async () => {
		if (await pathExists(statePath(root, docId))) {
			const state = await readWorkflowState(root, docId);
			return { doc_id: docId, resume: true, state };
		}
		const work = workDir(root, docId);
		await mkdir(path.dirname(work), { recursive: true });
		await mkdir(work);
		const state: WorkflowState = {
			doc_id: docId,
			sha256,
			original_filename: path.basename(source),
			extension,
			source_path: relative(root, source),
			stage: 1,
			status: "active",
			context_next: 1,
			context_skipped: [],
		};
		await writeState(root, state);
		return { doc_id: docId, resume: false, source: relative(root, source), state };
	});
	return result;
}

export async function convertDocument(
	root: string,
	docId: string,
	options: { markdown?: string; imagesDir?: string; outputDir?: string; truncated?: boolean; pages?: number } = {},
	extractPdf?: (source: string) => Promise<{ markdown: string; imagesDir?: string; outputDir?: string; truncated?: boolean }>,
) {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		if (state.stage > 2) return { doc_id: docId, already_completed: true, state };
		requireStage(state, 1);
		ensureActive(state);

		const source = path.join(root, requiredString(state, "source_path"));
		if (!(await pathExists(source))) fail(`源文件不存在：${source}`);
		const work = workDir(root, docId);
		const destination = path.join(work, "doc.md");
		const imagesDestination = path.join(work, "images");
		let conversionOptions = options;
		if (state.extension === ".pdf") {
			if (!conversionOptions.markdown) {
				if (!extractPdf) fail("PDF 缺少 MinerU 转换器");
				conversionOptions = { ...conversionOptions, ...(await extractPdf(source)) };
			}
			const markdownOption = conversionOptions.markdown;
			if (!markdownOption) fail("MinerU 转换结果缺少 Markdown 文件");
			const markdown = path.resolve(markdownOption);
			if (!(await pathExists(markdown))) fail(`MinerU Markdown 不存在：${markdown}`);
			await cp(markdown, destination);
			await rm(imagesDestination, { recursive: true, force: true });
			if (conversionOptions.imagesDir) {
				const images = path.resolve(conversionOptions.imagesDir);
				if (!(await pathExists(images))) fail(`MinerU 图片目录不存在：${images}`);
				await cp(images, imagesDestination, { recursive: true });
			}
			// 产物已完整复制进 work 目录，清理 MinerU 在源文件旁留下的 .extracted 目录
			if (conversionOptions.outputDir) {
				await rm(path.resolve(conversionOptions.outputDir), { recursive: true, force: true });
			}
		} else {
			let raw = await readFile(source);
			if (raw.length >= 3 && raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) raw = raw.subarray(3);
			await writeFile(destination, raw);
		}
		const content = await textOf(destination);
		state.stage = 2;
		state.status = "active";
		state.md_chars = chars(content).length;
		state.md_heading_count = content.split(/\r\n|\r|\n/).filter((line) => /^#{1,6}\s+/.test(line)).length;
		state.mineru_truncated = conversionOptions.truncated === true;
		state.mineru_pages = conversionOptions.pages ?? null;
		clearFailure(state);
		await writeState(root, state);
		return { doc_id: docId, markdown: relative(root, destination), state };
	});
}
