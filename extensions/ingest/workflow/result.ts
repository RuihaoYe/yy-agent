import type { WorkflowState } from "./common.ts";

type OperationDetails = Record<string, unknown> & { state?: WorkflowState };

export function compactResult(details: OperationDetails): Record<string, unknown> {
	const state = details.state;
	if (!state) throw new Error("操作结果缺少 state，无法生成精简状态");
	const result: Record<string, unknown> = {
		doc_id: details.doc_id ?? state.doc_id,
		stage: state.stage,
		status: state.status,
	};
	if (typeof details.next_cursor === "number") result.next_cursor = details.next_cursor;
	if (typeof details.context_next === "number") result.context_next = details.context_next;
	return result;
}
