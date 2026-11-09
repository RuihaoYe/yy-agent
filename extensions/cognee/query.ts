import { type CogneeClient, type Dataset } from "./ingest.ts";

export interface RetrievalParams {
	query: string;
	datasets?: Dataset[];
	searchType?: string;
}

export interface RecallItem {
	kind?: string;
	search_type?: string;
	text?: string;
	score?: number;
	dataset_name?: string;
	metadata?: { document_name?: string } & Record<string, unknown>;
	[key: string]: unknown;
}

function retrievalBody(params: RetrievalParams): Record<string, unknown> {
	const body: Record<string, unknown> = { query: params.query };
	if (params.datasets && params.datasets.length > 0) body.datasets = params.datasets;
	if (params.searchType) body.searchType = params.searchType;
	return body;
}

/** Raw retrieval: relevant chunks/entities with scores and sources, no LLM synthesis. */
export async function searchKnowledge(client: CogneeClient, params: RetrievalParams, signal?: AbortSignal): Promise<RecallItem[]> {
	return client.postJson<RecallItem[]>("/api/v1/recall", retrievalBody(params), signal);
}

/** Natural-language question answering: LLM-completed answer grounded in retrieved content. */
export async function queryKnowledge(client: CogneeClient, params: RetrievalParams, signal?: AbortSignal): Promise<string[]> {
	return client.postJson<string[]>("/api/v1/search", retrievalBody(params), signal);
}
