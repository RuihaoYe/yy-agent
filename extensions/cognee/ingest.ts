import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

export const DATASETS = ["my", "tzvtc-fw", "edu-digital", "others"] as const;
export type Dataset = (typeof DATASETS)[number];

/** Load project configuration lazily; extension discovery never touches project I/O. */
export async function loadProjectEnv(root: string): Promise<void> {
	let text: string;
	try {
		text = await readFile(path.join(root, ".env"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const separator = line.indexOf("=");
		if (separator < 1) continue;
		const key = line.slice(0, separator).trim();
		if (key !== "COGNEE_API_URL" && key !== "COGNEE_API_TOKEN" && !key.startsWith("INGEST_")) continue;
		let value = line.slice(separator + 1).trim();
		if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
			value = value.slice(1, -1);
		}
		if (process.env[key] === undefined) process.env[key] = value;
	}
}

const MAX_CHUNK_BYTES = 10 * 1024 * 1024;
const DEFAULT_COGNIFY_TIMEOUT_MIN = 30;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const STAGES = ["discover", "convert", "analyze", "archive", "chunk", "contextualize", "add", "cognify"] as const;

type StageName = (typeof STAGES)[number];
type Pipeline = "add_pipeline" | "cognify_pipeline";

export interface IngestState {
	doc_id: string;
	sha256: string;
	original_filename: string;
	dataset: Dataset;
	canonical_name: string;
	archive_dir: string;
	stage: number | StageName;
	status: "active" | "awaiting_user" | "failed" | "done";
	doc_no?: string;
	title: string;
	is_official: boolean;
	chunk_count?: number;
	chunk_ranges?: [number, number][];
	context_skipped?: number[];
	[key: string]: unknown;
}

export interface OperationDetails {
	doc_id: string;
	dataset: Dataset;
	operation: "add" | "cognify";
	status: string;
	data_names?: string[];
	node_set_used?: string[];
	labels_used?: string;
	prompt_file?: string;
	pipeline_run_id?: string;
	already_completed?: boolean;
}

export class CogneeApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "CogneeApiError";
	}
}

interface PipelineRunInfo {
	status: string;
	pipeline_run_id: string;
	dataset_id: string;
	dataset_name: string;
}

interface DatasetInfo {
	id: string;
	name: string;
}

interface ClientOptions {
	baseUrl?: string;
	apiToken?: string;
	pollIntervalMs?: number;
	fetchImpl?: typeof fetch;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	now?: () => number;
}

function requiredString(state: IngestState, key: string): string {
	const value = state[key];
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`状态文件字段 ${key} 缺失或不是非空字符串`);
	}
	return value;
}

function validateDocId(docId: string): void {
	if (!/^[a-f0-9]{12}$/.test(docId)) {
		throw new Error(`无效 doc_id：${docId}；应为源文件 sha256 的前 12 位小写十六进制字符`);
	}
}

function stageIndex(stage: IngestState["stage"]): number {
	if (typeof stage === "number" && Number.isInteger(stage) && stage >= 0 && stage <= STAGES.length) {
		return stage;
	}
	if (typeof stage === "string") {
		const index = STAGES.indexOf(stage as StageName);
		if (index >= 0) return index;
	}
	throw new Error(`状态文件 stage 无效：${JSON.stringify(stage)}`);
}

function advancedStage(state: IngestState, stage: StageName): number | StageName {
	// 数值 stage 采用 1-based 编号（1..8）：完成 stage N 后推进到 N+1。
	return typeof state.stage === "number" ? STAGES.indexOf(stage) + 1 : stage;
}

function stateFile(root: string, docId: string): string {
	validateDocId(docId);
	return path.join(root, ".ingest", `${docId}.json`);
}

export async function readIngestState(root: string, docId: string): Promise<IngestState> {
	const file = stateFile(root, docId);
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(file, "utf8"));
	} catch (error) {
		throw new Error(`无法读取状态文件 ${file}：${errorMessage(error)}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`状态文件 ${file} 必须是 JSON 对象`);
	}
	const state = parsed as IngestState;
	if (state.doc_id !== docId) throw new Error(`状态文件 doc_id 与 ${docId} 不一致`);
	return state;
}

async function mutateState(
	root: string,
	docId: string,
	mutate: (state: IngestState) => void,
): Promise<IngestState> {
	const file = stateFile(root, docId);
	return withFileMutationQueue(file, async () => {
		const state = await readIngestState(root, docId);
		mutate(state);
		const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
		try {
			await mkdir(path.dirname(file), { recursive: true });
			await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
			await rename(temp, file);
		} finally {
			await rm(temp, { force: true });
		}
		return state;
	});
}

function clearFailure(state: IngestState): void {
	delete state.reason;
	delete state.error_stage;
	delete state.error_message;
}

async function markFailed(root: string, docId: string, stage: StageName, error: unknown): Promise<void> {
	try {
		await mutateState(root, docId, (state) => {
			state.status = "failed";
			state.error_stage = stage;
			state.error_message = errorMessage(error);
		});
	} catch {
		// Preserve the original pipeline error if persisting the failure also fails.
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function ensureRunnable(state: IngestState): void {
	if (state.status === "awaiting_user") {
		throw new Error(`文档 ${state.doc_id} 正在等待人工决策（${String(state.reason ?? "unknown")}），不能入库`);
	}
}

function datasetOf(state: IngestState): Dataset {
	if (!DATASETS.includes(state.dataset)) {
		throw new Error(`dataset ${JSON.stringify(state.dataset)} 不在硬编码清单 ${DATASETS.join(", ")} 中；已拒绝发送给 cognee`);
	}
	return state.dataset;
}

function archiveDir(root: string, state: IngestState): string {
	const dataset = datasetOf(state);
	const canonicalName = requiredString(state, "canonical_name");
	const expected = path.resolve(root, "kb", dataset, canonicalName);
	const configured = requiredString(state, "archive_dir");
	const actual = path.isAbsolute(configured) ? path.resolve(configured) : path.resolve(root, configured);
	if (actual !== expected) {
		throw new Error(`archive_dir 与 kb/${dataset}/${canonicalName} 不一致，已拒绝读取：${configured}`);
	}
	return actual;
}

interface PreparedChunk {
	name: string;
	buffer: Buffer;
	metadata: Record<string, unknown>;
}

function chunkContext(markdown: string, skipped: boolean): string | undefined {
	if (skipped || /^\s*(?:\r?\n)/.test(markdown)) return undefined;
	const match = /\r?\n[\t ]*\r?\n/.exec(markdown);
	if (!match || match.index === 0) return undefined;
	const context = markdown.slice(0, match.index).trim();
	return context || undefined;
}

async function prepareChunks(root: string, state: IngestState): Promise<PreparedChunk[]> {
	const dataset = datasetOf(state);
	const canonicalName = requiredString(state, "canonical_name");
	const dir = path.join(archiveDir(root, state), "_chunks");
	const entries = await readdir(dir, { withFileTypes: true });
	const escaped = canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(`^${escaped}_(\\d+)\\.md$`);
	const numbered: { index: number; name: string }[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const match = pattern.exec(entry.name);
		if (match) numbered.push({ index: Number(match[1]), name: entry.name });
	}
	numbered.sort((a, b) => a.index - b.index);
	if (numbered.length === 0) throw new Error(`未找到待上传 chunk：${dir}`);
	for (let i = 0; i < numbered.length; i++) {
		if (numbered[i].index !== i + 1) {
			throw new Error(`chunk 编号必须从 1 连续递增；期望 ${i + 1}，实际 ${numbered[i].index}`);
		}
	}
	if (state.chunk_count !== undefined && state.chunk_count !== numbered.length) {
		throw new Error(`chunk_count=${state.chunk_count} 与 _chunks 实际文件数 ${numbered.length} 不一致`);
	}
	if (!Array.isArray(state.chunk_ranges) || state.chunk_ranges.length !== numbered.length) {
		throw new Error("chunk_ranges 缺失或与 chunk 文件数不一致");
	}

	const skipped = new Set(Array.isArray(state.context_skipped) ? state.context_skipped : []);
	const chunks: PreparedChunk[] = [];
	for (let i = 0; i < numbered.length; i++) {
		const file = path.join(dir, numbered[i].name);
		const info = await stat(file);
		if (info.size > MAX_CHUNK_BYTES) {
			throw new Error(`chunk 超过 cognee 单文件 10 MB 限制：${numbered[i].name}（${info.size} bytes）`);
		}
		const range = state.chunk_ranges[i];
		if (!Array.isArray(range) || range.length !== 2 || !range.every((n) => Number.isInteger(n) && n >= 1)) {
			throw new Error(`chunk_ranges[${i}] 无效：${JSON.stringify(range)}`);
		}
		const buffer = await readFile(file);
		const context = chunkContext(buffer.toString("utf8"), skipped.has(i + 1));
		const metadata: Record<string, unknown> = {
			doc_id: state.doc_id,
			chunk_index: i + 1,
			chunk_total: numbered.length,
			line_range: range,
			doc_no: typeof state.doc_no === "string" ? state.doc_no : "",
			title: requiredString(state, "title"),
			is_official: state.is_official === true,
			dataset,
			original_filename: requiredString(state, "original_filename"),
			sha256: requiredString(state, "sha256"),
		};
		if (context !== undefined) metadata.context = context;
		chunks.push({ name: numbered[i].name, buffer, metadata });
	}
	return chunks;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("操作已取消"));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", aborted);
			resolve();
		}, ms);
		const aborted = () => {
			clearTimeout(timer);
			reject(new Error("操作已取消"));
		};
		signal?.addEventListener("abort", aborted, { once: true });
	});
}

function pipelineStatus(
	body: unknown,
	datasetId: string,
	datasetName: Dataset,
	pipeline: Pipeline,
): string {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new Error(`cognee status 响应不是对象：${JSON.stringify(body)}`);
	}
	const root = body as Record<string, unknown>;
	const candidates = [root[datasetId], root[datasetName]];
	for (const candidate of candidates) {
		if (typeof candidate === "string") return candidate;
		if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
			const nested = (candidate as Record<string, unknown>)[pipeline];
			if (typeof nested === "string") return nested;
		}
	}
	throw new Error(`cognee status 响应中找不到 dataset ${datasetName} (${datasetId}) 的 ${pipeline} 状态`);
}

export class CogneeClient {
	private readonly baseUrl: string;
	private readonly apiToken?: string;
	private readonly fetchImpl: typeof fetch;
	private readonly pollIntervalMs: number;
	private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	private readonly now: () => number;
	private readonly datasetIds = new Map<string, string>();

	constructor(options: ClientOptions = {}) {
		this.baseUrl = (options.baseUrl ?? process.env.COGNEE_API_URL ?? "http://localhost:8000").replace(/\/+$/, "");
		this.apiToken = options.apiToken ?? process.env.COGNEE_API_TOKEN;
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.sleep = options.sleep ?? defaultSleep;
		this.now = options.now ?? Date.now;
	}

	private async request<T>(endpoint: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
		const headers = new Headers(init.headers);
		if (this.apiToken) headers.set("authorization", `Bearer ${this.apiToken}`);
		const response = await this.fetchImpl(`${this.baseUrl}${endpoint}`, { ...init, headers, signal });
		if (!response.ok) {
			const body = (await response.text()).slice(0, 2_000);
			throw new CogneeApiError(response.status, `cognee HTTP ${response.status} ${response.statusText}${body ? `：${body}` : ""}`);
		}
		return (await response.json()) as T;
	}

	/** POST a JSON body to an /api/v1 endpoint; used by retrieval operations in query.ts. */
	async postJson<T>(endpoint: string, body: unknown, signal?: AbortSignal): Promise<T> {
		return this.request<T>(
			endpoint,
			{ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
			signal,
		);
	}

	async resolveDatasetId(dataset: Dataset, signal?: AbortSignal): Promise<string> {
		const cached = this.datasetIds.get(dataset);
		if (cached) return cached;
		const datasets = await this.request<DatasetInfo[]>("/api/v1/datasets", {}, signal);
		const match = datasets.find((item) => item.name === dataset);
		if (!match) {
			throw new Error(`cognee 中不存在 dataset ${dataset}；请先手动创建，扩展不会自动建集`);
		}
		this.datasetIds.set(dataset, match.id);
		return match.id;
	}

	async add(
		dataset: Dataset,
		canonicalName: string,
		chunks: PreparedChunk[],
		signal?: AbortSignal,
	): Promise<PipelineRunInfo> {
		const form = new FormData();
		for (const chunk of chunks) {
			form.append("data", new Blob([new Uint8Array(chunk.buffer)], { type: "text/markdown" }), chunk.name);
		}
		const label = `${dataset}/${canonicalName.replace(/,/g, "，")}`;
		form.append("labels", JSON.stringify(chunks.map(() => label)));
		form.append("external_metadata", JSON.stringify(chunks.map((chunk) => chunk.metadata)));
		form.append("datasetName", dataset);
		// FastAPI list-valued form fields are encoded as repeated fields, not a JSON string.
		form.append("node_set", dataset);
		form.append("node_set", `doc:${chunks[0].metadata.doc_id}`);
		form.append("run_in_background", "true");
		return this.request<PipelineRunInfo>("/api/v1/add", { method: "POST", body: form }, signal);
	}

	async cognify(dataset: Dataset, customPrompt: string | undefined, signal?: AbortSignal): Promise<Record<string, PipelineRunInfo>> {		const body: Record<string, unknown> = { datasets: [dataset], runInBackground: true };
		if (customPrompt !== undefined) body.customPrompt = customPrompt;
		return this.request<Record<string, PipelineRunInfo>>(
			"/api/v1/cognify",
			{ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
			signal,
		);
	}

	async waitForPipeline(
		dataset: Dataset,
		datasetId: string,
		pipeline: Pipeline,
		timeoutMin: number,
		signal?: AbortSignal,
		onStatus?: (status: string, elapsedSeconds: number) => void,
	): Promise<string> {
		const started = this.now();
		const timeoutMs = timeoutMin * 60_000;
		for (;;) {
			const query = new URLSearchParams();
			query.append("dataset", datasetId);
			query.append("pipeline", pipeline);
			const body = await this.request<unknown>(`/api/v1/datasets/status?${query}`, {}, signal);
			const status = pipelineStatus(body, datasetId, dataset, pipeline);
			const elapsedMs = this.now() - started;
			onStatus?.(status, Math.floor(elapsedMs / 1_000));
			if (status === "DATASET_PROCESSING_COMPLETED") return status;
			if (/FAILED|ERRORED|ERROR/.test(status)) {
				throw new Error(`${pipeline} 失败：${status}`);
			}
			if (status !== "DATASET_PROCESSING_INITIATED" && status !== "DATASET_PROCESSING_STARTED") {
				throw new Error(`${pipeline} 返回未知状态：${status}`);
			}
			if (elapsedMs >= timeoutMs) {
				throw new Error(`${pipeline} 轮询超时（${timeoutMin} 分钟），最后状态：${status}`);
			}
			await this.sleep(Math.min(this.pollIntervalMs, Math.max(1, timeoutMs - elapsedMs)), signal);
		}
	}
}

export function cognifyTimeoutMinutes(): number {
	const raw = process.env.INGEST_COGNIFY_TIMEOUT_MIN;
	if (raw === undefined || raw.trim() === "") return DEFAULT_COGNIFY_TIMEOUT_MIN;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) {
		throw new Error(`INGEST_COGNIFY_TIMEOUT_MIN 必须是正数，当前值：${raw}`);
	}
	return value;
}

async function loadPrompt(root: string, dataset: Dataset): Promise<{ text?: string; file: string }> {
	for (const relative of [`prompts/${dataset}.txt`, "prompts/default.txt"]) {
		try {
			const text = await readFile(path.join(root, relative), "utf8");
			if (text.trim()) return { text, file: relative };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return { file: "default" };
}

const activeDocuments = new Set<string>();

async function exclusive<T>(docId: string, run: () => Promise<T>): Promise<T> {
	if (activeDocuments.has(docId)) throw new Error(`文档 ${docId} 已有入库操作正在执行`);
	activeDocuments.add(docId);
	try {
		return await run();
	} finally {
		activeDocuments.delete(docId);
	}
}

function addConflictMessage(error: unknown): unknown {
	if (error instanceof CogneeApiError && error.status === 409) {
		return new Error(`${error.message}\n同名 chunk 内容发生变化。请删除该文档在 cognee 中的旧数据或人工确认后重试；stage 保持为 5，未自动回退。`);
	}
	return error;
}

export async function addDocument(
	root: string,
	docId: string,
	client = new CogneeClient(),
	signal?: AbortSignal,
	onUpdate?: (details: OperationDetails) => void,
): Promise<OperationDetails> {
	return exclusive(docId, async () => {
		const initial = await readIngestState(root, docId);
		const dataset = datasetOf(initial);
		if (stageIndex(initial.stage) >= 7) {
			return { doc_id: docId, dataset, operation: "add", status: "already_completed", already_completed: true };
		}
		if (stageIndex(initial.stage) !== 6) throw new Error(`ingest_add 要求上一成功 stage 为 contextualize(6)，当前为 ${initial.stage}`);
		ensureRunnable(initial);
		try {
			const canonicalName = requiredString(initial, "canonical_name");
			const chunks = await prepareChunks(root, initial);
			const dataNames = chunks.map((chunk) => chunk.name);
			const nodeSet = [dataset, `doc:${docId}`];
			const label = `${dataset}/${canonicalName.replace(/,/g, "，")}`;
			await mutateState(root, docId, (state) => {
				state.status = "active";
				state.ingest_method = "multipart";
				state.add_started_at = new Date().toISOString();
				clearFailure(state);
			});
			const datasetId = await client.resolveDatasetId(dataset, signal);
			const run = await client.add(dataset, canonicalName, chunks, signal);
			onUpdate?.({ doc_id: docId, dataset, operation: "add", status: run.status, pipeline_run_id: run.pipeline_run_id });
			// Use the same bounded wait as cognify so a lost add worker cannot hang forever.
			const timeout = cognifyTimeoutMinutes();
			const finalStatus = await client.waitForPipeline(dataset, datasetId, "add_pipeline", timeout, signal, (status, elapsedSeconds) => {
				onUpdate?.({ doc_id: docId, dataset, operation: "add", status: `${status} (${elapsedSeconds}s)`, pipeline_run_id: run.pipeline_run_id });
			});
			const result: OperationDetails = {
				doc_id: docId,
				dataset,
				operation: "add",
				status: finalStatus,
				data_names: dataNames,
				node_set_used: nodeSet,
				labels_used: label,
				pipeline_run_id: run.pipeline_run_id,
			};
			await mutateState(root, docId, (state) => {
				if (stageIndex(state.stage) !== 6) throw new Error(`add 完成时 stage 已变化为 ${state.stage}，拒绝回退状态`);
				state.stage = advancedStage(state, "add");
				state.status = "active";
				state.ingest_method = "multipart";
				state.data_names = dataNames;
				state.node_set_used = nodeSet;
				state.labels_used = label;
				state.add_result = result;
				state.add_finished_at = new Date().toISOString();
				clearFailure(state);
			});
			return result;
		} catch (rawError) {
			const error = addConflictMessage(rawError);
			await markFailed(root, docId, "add", error);
			throw error;
		}
	});
}

export async function cognifyDocument(
	root: string,
	docId: string,
	client = new CogneeClient(),
	signal?: AbortSignal,
	onUpdate?: (details: OperationDetails) => void,
): Promise<OperationDetails> {
	return exclusive(docId, async () => {
		const initial = await readIngestState(root, docId);
		const dataset = datasetOf(initial);
		if (initial.status === "done" || stageIndex(initial.stage) >= 8) {
			return { doc_id: docId, dataset, operation: "cognify", status: "already_completed", already_completed: true };
		}
		if (stageIndex(initial.stage) !== 7) throw new Error(`ingest_cognify 要求上一成功 stage 为 add(7)，当前为 ${initial.stage}`);
		ensureRunnable(initial);
		try {
			const prompt = await loadPrompt(root, dataset);
			const timeout = cognifyTimeoutMinutes();
			await mutateState(root, docId, (state) => {
				state.status = "active";
				state.prompt_file = prompt.file;
				state.cognify_timeout = timeout;
				state.cognify_started_at = new Date().toISOString();
				clearFailure(state);
			});
			const datasetId = await client.resolveDatasetId(dataset, signal);
			const runs = await client.cognify(dataset, prompt.text, signal);
			const run = runs[datasetId] ?? Object.values(runs)[0];
			onUpdate?.({ doc_id: docId, dataset, operation: "cognify", status: run?.status ?? "started", pipeline_run_id: run?.pipeline_run_id });
			const finalStatus = await client.waitForPipeline(dataset, datasetId, "cognify_pipeline", timeout, signal, (status, elapsedSeconds) => {
				onUpdate?.({ doc_id: docId, dataset, operation: "cognify", status: `${status} (${elapsedSeconds}s)`, pipeline_run_id: run?.pipeline_run_id, prompt_file: prompt.file });
			});
			const result: OperationDetails = {
				doc_id: docId,
				dataset,
				operation: "cognify",
				status: finalStatus,
				prompt_file: prompt.file,
				pipeline_run_id: run?.pipeline_run_id,
			};
			await mutateState(root, docId, (state) => {
				if (stageIndex(state.stage) !== 7) throw new Error(`cognify 完成时 stage 已变化为 ${state.stage}，拒绝回退状态`);
				state.stage = advancedStage(state, "cognify");
				state.status = "done";
				state.cognify_result = result;
				state.cognify_finished_at = new Date().toISOString();
				clearFailure(state);
			});
			return result;
		} catch (error) {
			await markFailed(root, docId, "cognify", error);
			throw error;
		}
	});
}
