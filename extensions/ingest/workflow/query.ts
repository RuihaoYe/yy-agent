import { getAnalysisInput } from "./analysis.ts";
import { sliceDocument } from "./chunking.ts";
import { readWorkflowState, fail } from "./common.ts";
import { getContextInput } from "./context.ts";
import { listDocuments } from "./status.ts";

export const QUERY_VIEWS = ["state", "documents", "analysis_input", "slice", "context_input", "operation"] as const;
export type QueryView = (typeof QUERY_VIEWS)[number];

export interface QueryOptions {
	docId?: string;
	view: QueryView;
	cursor?: number;
	sliceSize?: number;
	chunkIndex?: number;
	operation?: "add" | "cognify";
}

function requiredDocId(docId?: string): string {
	if (!docId) fail("该查询需要 doc_id");
	return docId;
}

export async function queryDocuments(root: string, options: QueryOptions) {
	let result: unknown;
	switch (options.view) {
		case "documents":
			result = (await listDocuments(root)).documents;
			break;
		case "state":
			result = await readWorkflowState(root, requiredDocId(options.docId));
			break;
		case "analysis_input":
			result = await getAnalysisInput(root, requiredDocId(options.docId));
			break;
		case "slice":
			if (options.cursor === undefined) fail("slice 查询需要 cursor");
			result = await sliceDocument(root, requiredDocId(options.docId), options.cursor, options.sliceSize);
			break;
		case "context_input":
			if (options.chunkIndex === undefined) fail("context_input 查询需要 chunk_index");
			result = await getContextInput(root, requiredDocId(options.docId), options.chunkIndex);
			break;
		case "operation": {
			if (!options.operation) fail("operation 查询需要 operation=add 或 operation=cognify");
			const state = await readWorkflowState(root, requiredDocId(options.docId));
			result = options.operation === "add" ? (state.add_result ?? null) : (state.cognify_result ?? null);
			break;
		}
	}
	return { view: options.view, result };
}
