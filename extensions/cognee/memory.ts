import { type CogneeClient, type Dataset } from "./ingest.ts";

export interface RememberQAParams {
	dataset: Dataset;
	sessionId: string;
	/** 问题/主题。 */
	question: string;
	/** 回答/内容；存纯笔记时可为空字符串。 */
	answer: string;
	/** 附加上下文，如来源、日期、相关文档。 */
	context?: string;
}

export interface RememberResult {
	ok: boolean;
	dataset: string;
	session_id: string;
	entry: Record<string, unknown>;
	response: Record<string, unknown>;
}

/**
 * 将一轮问答（或一条笔记）写入 cognee session cache（POST /api/v1/remember/entry）。
 * Typed session entries 默认不自动建图；如需图谱级检索可再调 /api/v1/improve。
 */
export async function rememberQA(client: CogneeClient, params: RememberQAParams, signal?: AbortSignal): Promise<RememberResult> {
	const entry: Record<string, unknown> = {
		type: "qa",
		question: params.question,
		answer: params.answer,
	};
	if (params.context) entry.context = params.context;
	const body: Record<string, unknown> = {
		dataset_name: params.dataset,
		session_id: params.sessionId,
		entry,
	};
	const response = await client.postJson<Record<string, unknown>>("/api/v1/remember/entry", body, signal);
	return {
		ok: true,
		dataset: params.dataset,
		session_id: params.sessionId,
		entry,
		response,
	};
}
