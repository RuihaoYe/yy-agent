import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	chars,
	clearFailure,
	envInt,
	fail,
	markdownPath,
	readWorkflowState,
	requireStage,
	requiredString,
	textOf,
	withDocumentQueue,
	writeState,
	type WorkflowState,
} from "./common.ts";

async function contextInput(root: string, state: WorkflowState, chunkIndex: number) {
	requireStage(state, 4);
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

function finishContextIfNeeded(state: WorkflowState): void {
	if (state.context_next > (state.chunk_count ?? 0)) {
		state.stage = 5;
		state.status = "active";
		state.context_all_skipped = state.context_skipped.length === state.chunk_count;
	}
}

export async function writeContext(root: string, docId: string, chunkIndex: number, contextValue: string) {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		if (state.stage >= 5) return { doc_id: docId, already_completed: true, state };
		await contextInput(root, state, chunkIndex);
		let context = contextValue.split(/\r\n|\r|\n/, 1)[0]?.trim() ?? "";
		if (!context) fail("语境为空；重试仍失败时请使用 skip-context");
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
		if (state.stage >= 5) return { doc_id: docId, already_completed: true, state };
		await contextInput(root, state, chunkIndex);
		if (!state.context_skipped.includes(chunkIndex)) state.context_skipped.push(chunkIndex);
		state.context_next = chunkIndex + 1;
		finishContextIfNeeded(state);
		clearFailure(state);
		await writeState(root, state);
		return { doc_id: docId, context_next: state.context_next, state };
	});
}
