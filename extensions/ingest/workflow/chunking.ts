import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	clearFailure,
	documentLines,
	ensureActive,
	envInt,
	fail,
	pathExists,
	readWorkflowState,
	requireStage,
	requiredString,
	runSubagent,
	type SubagentRunner,
	withDocumentQueue,
	writeState,
	type WorkflowState,
} from "./common.ts";

/**
 * 按行取文档内容，直至大小达到sliceSize
 */
async function makeSlice(root: string, state: WorkflowState, cursor: number, sliceSize: number) {
	const lines = await documentLines(root, state);
	if (!Number.isInteger(cursor) || cursor < 1 || cursor > lines.length + 1) {
		fail(`cursor 越界：${cursor}，总行数 ${lines.length}`);
	}
	if (cursor === lines.length + 1) {
		return { cursor, slice_end: lines.length, slice_lines: 0, slice_text: "", done: true, total_lines: lines.length, slice_size: sliceSize };
	}
	if (cursor !== (state.chunk_next ?? 1)) {
		fail(`cursor=${cursor} 与状态 chunk_next=${state.chunk_next ?? 1} 不一致`);
	}

	let used = 0;
	let end = cursor - 1;
	while (end < lines.length) {
		used += Buffer.byteLength(lines[end], "utf8");
		end += 1;
		if (used >= sliceSize) break;
	}
	const selected = lines.slice(cursor - 1, end);
	return {
		cursor,
		slice_end: end,
		slice_lines: selected.length,
		slice_text: selected.join(""),
		slice_size: sliceSize,
		done: false,
		total_lines: lines.length,
	};
}

/**
 * 序列化执行文件切分
 */
export async function sliceDocument(root: string, docId: string, cursor: number) {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		requireStage(state, 4);

		const size = envInt("INGEST_SLICE_SIZE_KB", 64) * 1024;
		const result = await makeSlice(root, state, cursor, size);
		state.slice_size_used = size;
		await writeState(root, state);
		return { doc_id: docId, ...result };
	});
}

async function appendChunks(root: string, docId: string, ranges: [number, number][], fallback: boolean) {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		requireStage(state, 4);
		ensureActive(state);
		const lines = await documentLines(root, state);
		if (!Array.isArray(ranges) || ranges.length === 0) fail("ranges 不能为空");
		let expectedStart = state.chunk_next ?? 1;
		const normalized: [number, number][] = [];
		for (const item of ranges) {
			if (!Array.isArray(item) || item.length !== 2 || item.some((n) => !Number.isInteger(n))) fail(`无效行区间：${JSON.stringify(item)}`);
			const [start, end] = item;
			if (start !== expectedStart || end < start || end > lines.length) {
				fail(`行区间不连续或越界：${JSON.stringify(item)}，期望起点 ${expectedStart}，总行数 ${lines.length}`);
			}
			normalized.push([start, end]);
			expectedStart = end + 1;
		}
		const chunksDir = path.join(root, requiredString(state, "archive_dir"), "_chunks");
		await mkdir(chunksDir, { recursive: true });
		const canonical = requiredString(state, "canonical_name");
		const existingRanges = state.chunk_ranges ?? (state.chunk_ranges = []);
		const stats = state.chunk_stats ?? (state.chunk_stats = []);
		const created: string[] = [];
		try {
			for (const [start, end] of normalized) {
				const number = existingRanges.length + created.length + 1;
				const file = path.join(chunksDir, `${canonical}_${number}.md`);
				if (await pathExists(file)) fail(`chunk 已存在，拒绝覆盖：${file}`);
				const chunkText = lines.slice(start - 1, end).join("");
				await writeFile(file, chunkText, "utf8");
				created.push(file);
				stats.push({
					chunk_index: number,
					line_range: [start, end],
					han_chars: (chunkText.match(/[一-鿿]/g) ?? []).length,
					preview: chunkText.trimStart().split(/\r\n|\r|\n/)[0]?.slice(0, 40) ?? "",
				});
			}
			existingRanges.push(...normalized);
			state.chunk_next = expectedStart;
			state.chunk_count = existingRanges.length;
			state.chunk_fallback = state.chunk_fallback === true || fallback;
			if (expectedStart > lines.length) {
				state.stage = 5;
				state.status = "active";
			}
			clearFailure(state);
			await writeState(root, state);
		} catch (error) {
			await Promise.all(created.map((file) => rm(file, { force: true })));
			throw error;
		}
		return { doc_id: docId, written: normalized.length, next_cursor: expectedStart, chunk_complete: state.stage === 5, state };
	});
}

export async function writeChunks(root: string, docId: string, cursor: number, boundaries: number[]) {
	const state = await readWorkflowState(root, docId);
	const result = await makeSlice(root, state, cursor, envInt("INGEST_SLICE_SIZE_KB", 64) * 1024);
	if (result.done) fail("已经到达 EOF，没有可写入的 slice");
	if (!Array.isArray(boundaries) || boundaries.length === 0) fail("boundaries 必须是非空数组");
	let previous = 0;
	const ranges: [number, number][] = [];
	for (const boundary of boundaries) {
		if (!Number.isInteger(boundary) || boundary <= previous || boundary < 1 || boundary > result.slice_lines) {
			fail(`边界必须为严格递增且位于 slice 内的整数：${JSON.stringify(boundaries)}`);
		}
		ranges.push([cursor + previous, cursor + boundary - 1]);
		previous = boundary;
	}
	return appendChunks(root, docId, ranges, false);
}

export async function chunkFallback(root: string, docId: string, cursor: number, sliceEnd: number) {
	const state = await readWorkflowState(root, docId);
	const lines = await documentLines(root, state);
	if (cursor !== (state.chunk_next ?? 1) || cursor < 1 || sliceEnd < cursor || sliceEnd > lines.length) {
		fail("fallback cursor/slice_end 与当前状态或文档行数不一致");
	}
	const selected = lines.slice(cursor - 1, sliceEnd);
	let lastBlank = -1;
	for (let index = 0; index < selected.length; index += 1) {
		if (!selected[index].trim()) lastBlank = index;
	}
	const end = lastBlank >= 0 ? cursor + lastBlank : sliceEnd;
	return appendChunks(root, docId, [[cursor, end]], true);
}

export function buildChunkPrompt(guideline: string, sliceText: string): string {
	return `你是文档逻辑分块器。遵循本文档的分块基本方针，根据语义完整性划分下面的文本，返回每个 chunk 最后一行的相对行号。
只输出 JSON 数组，例如 [5,24,30]；数组至少一项，严格递增，1-based，闭区间。
不要输出解释，不要改写文本。若已标明 EOF，最后一个边界必须是 slice 末行。

<CHUNKING_GUIDELINE>
${guideline}
</CHUNKING_GUIDELINE>

<SLICE>
${sliceText}
</SLICE>`;
}

function parseBoundaries(output: string, sliceLines: number): number[] {
	const value: unknown = JSON.parse(output);
	if (!Array.isArray(value) || value.length === 0) fail("分块边界必须是非空 JSON 数组");
	let previous = 0;
	for (const boundary of value) {
		if (!Number.isInteger(boundary) || boundary <= previous || boundary < 1 || boundary > sliceLines) {
			fail("分块边界必须为严格递增且位于 slice 内的整数");
		}
		previous = boundary;
	}
	return value as number[];
}

export async function chunkDocument(root: string, docId: string, runner: SubagentRunner, signal?: AbortSignal) {
	let state = await readWorkflowState(root, docId);
	if (state.stage >= 5) return { doc_id: docId, already_completed: true, state };
	requireStage(state, 4);
	ensureActive(state);

	const guideline = requiredString(state, "chunking_guideline");
	while (state.stage === 4) {
		if (signal?.aborted) fail("操作已取消");
		const cursor = state.chunk_next ?? 1;
		const slice = await sliceDocument(root, docId, cursor);
		if (slice.done) fail("没有可写入的 slice；请检查文档内容和 chunk_next");
		const prompt = buildChunkPrompt(guideline, slice.slice_text);
		let boundaries: number[] | undefined;
		for (let attempt = 0; attempt < 2 && boundaries === undefined; attempt += 1) {
			try {
				boundaries = parseBoundaries(await runSubagent(runner, "yy-chunker", prompt), slice.slice_lines);
			} catch (error) {
				if (signal?.aborted) throw error;
			}
		}
		const written = boundaries
			? await writeChunks(root, docId, cursor, boundaries)
			: await chunkFallback(root, docId, cursor, slice.slice_end);
		state = written.state;
	}
	return { doc_id: docId, state };
}
