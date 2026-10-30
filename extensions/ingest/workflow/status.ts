import { readdir } from "node:fs/promises";
import path from "node:path";
import {
	IngestError,
	readWorkflowState,
	STAGES,
	type StageName,
	withDocumentQueue,
	writeState,
} from "./common.ts";

export async function getStatus(root: string, docId: string) {
	return { state: await readWorkflowState(root, docId) };
}

export async function listDocuments(root: string) {
	const directory = path.join(root, ".ingest");
	let files: string[];
	try {
		files = (await readdir(directory)).filter((file) => file.endsWith(".json")).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { documents: [] };
		throw error;
	}
	const documents = [];
	for (const file of files) {
		try {
			const state = await readWorkflowState(root, file.slice(0, -5));
			documents.push({
				doc_id: state.doc_id,
				original_filename: state.original_filename,
				canonical_name: state.canonical_name,
				stage: state.stage,
				status: state.status,
				reason: state.reason,
				error_stage: state.error_stage,
			});
		} catch (error) {
			if (!(error instanceof IngestError)) throw error;
		}
	}
	return { documents };
}

export async function pauseDocument(root: string, docId: string, reason: "doc_no_ambiguous" | "dataset_ambiguous") {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		state.status = "awaiting_user";
		state.reason = reason;
		await writeState(root, state);
		return { state };
	});
}

export async function failDocument(root: string, docId: string, message: string, stage?: StageName) {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		state.status = "failed";
		state.error_stage = stage ?? STAGES[state.stage];
		state.error_message = message;
		await writeState(root, state);
		return { state };
	});
}
