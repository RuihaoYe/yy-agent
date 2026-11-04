/**
 * pi-subagents structured delegation API 的本地镜像契约。
 *
 * 官方导出位于 "pi-subagents/delegation"（见 pi-subagents docs/extension-api.md
 * "Structured delegation API"），但该包由 pi 的包管理器安装在宿主侧，扩展内
 * 无法直接解析该模块名；事件名与载荷结构是稳定公共契约，此处仅镜像常量与
 * 最小类型子集（文本结果模式）。
 */

export const SUBAGENT_DELEGATION_REQUEST_EVENT = "prompt-template:subagent:request";
export const SUBAGENT_DELEGATION_RESPONSE_EVENT = "prompt-template:subagent:response";
export const SUBAGENT_DELEGATION_CANCEL_EVENT = "prompt-template:subagent:cancel";

export type SubagentDelegationResultRequest = { kind: "text" } | { kind: "structured"; schema: Record<string, unknown> };

export interface SubagentDelegationRequest {
	requestId: string;
	ownerRunId: string;
	nodeId: string;
	agent: string;
	task: string;
	context: "fresh" | "fork";
	cwd: string;
	result: SubagentDelegationResultRequest;
}

export type SubagentDelegationStatus =
	| "completed"
	| "failed"
	| "timed_out"
	| "cancelled"
	| "interrupted"
	| "tool_budget_exhausted"
	| "structured_output_failed"
	| "acceptance_failed"
	| "invalid_request"
	| "unavailable_context"
	| "duplicate_node";

export interface SubagentDelegationResponse {
	requestId: string;
	ownerRunId?: string;
	nodeId?: string;
	status: SubagentDelegationStatus;
	error?: string;
	result?: { kind: "text"; text: string } | { kind: "structured"; value: unknown };
}
