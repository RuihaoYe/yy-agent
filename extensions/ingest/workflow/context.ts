import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	chars,
	clearFailure,
	ensureActive,
	envInt,
	fail,
	markdownPath,
	readWorkflowState,
	requireStage,
	requiredString,
	runSubagent,
	textOf,
	type SubagentRunner,
	withDocumentQueue,
	writeState,
	type WorkflowState,
} from "./common.ts";

async function contextInput(root: string, state: WorkflowState, chunkIndex: number) {
	requireStage(state, 5);

	const count = state.chunk_count ?? 0;
	if (chunkIndex !== (state.context_next ?? 1) || !Number.isInteger(chunkIndex) || chunkIndex < 1 || chunkIndex > count) {
		fail(`chunk_index 应为 context_next=${state.context_next ?? 1}，总块数 ${count}`);
	}
	const canonical = requiredString(state, "canonical_name");
	const chunkFile = path.join(root, requiredString(state, "archive_dir"), "_chunks", `${canonical}_${chunkIndex}.md`);
	const content = await textOf(markdownPath(root, state));
	const headSize = envInt("INGEST_CONTEXT_HEAD_CHARS", 5000);
	const tailSize = envInt("INGEST_CONTEXT_TAIL_CHARS", 1000);
	const contentChars = chars(content);
	const excerpt = contentChars.length > headSize + tailSize;
	return {
		doc_id: state.doc_id,
		chunk_index: chunkIndex,
		chunk_total: count,
		title: state.title,
		doc_no: state.doc_no ?? "",
		is_excerpt: excerpt,
		head: contentChars.slice(0, headSize).join(""),
		tail: excerpt ? contentChars.slice(-tailSize).join("") : "",
		chunk: await readFile(chunkFile, "utf8"),
	};
}

export async function getContextInput(root: string, docId: string, chunkIndex: number) {
	return contextInput(root, await readWorkflowState(root, docId), chunkIndex);
}

/**
 * 组装语境增强任务输入。角色与输出契约由 yy-contextualizer agent 的 system prompt 定义，
 * 这里只投递任务数据：文档（全文或首尾节选）与目标片段。
 */
export function buildContextPrompt(input: Awaited<ReturnType<typeof getContextInput>>): string {
	return `<document>
Title: ${input.title ?? ""}
DocNo: ${input.doc_no}
${input.is_excerpt ? "以下仅为文档的头部与尾部节选，非全文" : ""}
${input.head}
${input.is_excerpt ? "……（中间内容省略）……" : ""}
${input.tail}
</document>

<chunk>
${input.chunk}
</chunk>`;
}

function finishContextIfNeeded(state: WorkflowState): void {
	if (state.context_next > (state.chunk_count ?? 0)) {
		state.stage = 6;
		state.status = "active";
		state.context_all_skipped = state.context_skipped.length === state.chunk_count;
	}
}

export async function writeContext(root: string, docId: string, chunkIndex: number, contextValue: string) {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		if (state.stage >= 6) return { doc_id: docId, already_completed: true, state };

		await contextInput(root, state, chunkIndex);
		let context = contextValue.split(/\r\n|\r|\n/, 1)[0]?.trim() ?? "";
		if (!context) fail("语境为空");
		context = chars(context).slice(0, envInt("INGEST_CONTEXT_MAX_CHARS", 80)).join("");
		const canonical = requiredString(state, "canonical_name");
		const file = path.join(root, requiredString(state, "archive_dir"), "_chunks", `${canonical}_${chunkIndex}.md`);
		const original = await readFile(file, "utf8");
		const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
		let replaced = false;
		try {
			await writeFile(temp, `${context}\n\n${original}`, "utf8");
			await rename(temp, file);
			replaced = true;
			state.context_next = chunkIndex + 1;
			finishContextIfNeeded(state);
			clearFailure(state);
			await writeState(root, state);
		} catch (error) {
			if (replaced) await writeFile(file, original, "utf8");
			throw error;
		} finally {
			await rm(temp, { force: true });
		}
		return { doc_id: docId, context_next: state.context_next, state };
	});
}

export async function skipContext(root: string, docId: string, chunkIndex: number) {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		if (state.stage >= 6) return { doc_id: docId, already_completed: true, state };
		await contextInput(root, state, chunkIndex);
		if (!state.context_skipped.includes(chunkIndex)) state.context_skipped.push(chunkIndex);
		state.context_next = chunkIndex + 1;
		finishContextIfNeeded(state);
		clearFailure(state);
		await writeState(root, state);
		return { doc_id: docId, context_next: state.context_next, state };
	});
}

export async function contextualizeDocument(root: string, docId: string, runner: SubagentRunner, signal?: AbortSignal) {
	let state = await readWorkflowState(root, docId);
	if (state.stage >= 6) return { doc_id: docId, already_completed: true, state };
	requireStage(state, 5);
	ensureActive(state);

	while (state.stage === 5) {
		if (signal?.aborted) fail("操作已取消");
		const chunkIndex = state.context_next ?? 1;
		const prompt = buildContextPrompt(await getContextInput(root, docId, chunkIndex));
		let context: string | undefined;
		for (let attempt = 0; attempt < 2 && context === undefined; attempt += 1) {
			try {
				const output = await runSubagent(runner, "yy-contextualizer", prompt);
				context = output.split(/\r\n|\r|\n/, 1)[0]?.trim() || undefined;
			} catch (error) {
				if (signal?.aborted) throw error;
			}
		}
		const written = context === undefined
			? await skipContext(root, docId, chunkIndex)
			: await writeContext(root, docId, chunkIndex, context);
		state = written.state;
	}
	return { doc_id: docId, state };
}
