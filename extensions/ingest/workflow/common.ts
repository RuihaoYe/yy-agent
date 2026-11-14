import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

export const DATASETS = ["my", "tzvtc-fw", "edu-digital", "others"] as const;
export const STAGES = [
	"discover",
	"convert",
	"analyze",
	"archive",
	"chunk",
	"contextualize",
	"add",
	"cognify",
] as const;

export type Dataset = (typeof DATASETS)[number];
export type StageName = (typeof STAGES)[number];

interface ChunkStat {
	chunk_index: number;
	line_range: [number, number];
	han_chars: number;
	preview: string;
}

export interface WorkflowState {
	doc_id: string; // sha256 前12位
	sha256?: string;
	original_filename?: string;
	extension?: string;
	source_path?: string;
	stage: number;
	status: "active" | "awaiting_user" | "failed" | "done";
	context_next: number;
	context_skipped: number[];
	archive_dir?: string;
	canonical_name?: string;
	dataset?: Dataset;
	title?: string;
	doc_no?: string;
	chunking_guideline?: string;
	chunk_next?: number;
	chunk_ranges?: [number, number][];
	chunk_count?: number;
	chunk_stats?: ChunkStat[];
	slice_size_used?: number;
	chunk_fallback?: boolean;
	oversize_warn_chars?: number;
	context_all_skipped?: boolean;
	[key: string]: unknown;
}

export class IngestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "IngestError";
	}
}

export function fail(message: string): never {
	throw new IngestError(message);
}

/**
 * 由扩展层注入的通用 subagent 执行器：
 * 扩展层负责通过 pi-subagents structured delegation 派发 subagent 并返回文本，
 * 工作流实现只关心 agent 与任务内容。
 */
export type SubagentRunner = (agent: string, task: string) => Promise<string>;

export async function runSubagent(runner: SubagentRunner, agent: string, task: string): Promise<string> {
	try {
		return await runner(agent, task);
	} catch (error) {
		fail(`${agent} 调用失败：${errorMessage(error) || "未知错误"}`);
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function loadIngestEnv(root: string): Promise<void> {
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
		if (!key.startsWith("INGEST_")) continue;
		let value = line.slice(separator + 1).trim();
		if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
			value = value.slice(1, -1);
		}
		if (process.env[key] === undefined) process.env[key] = value;
	}
}

export function envInt(name: string, defaultValue: number): number {
	const raw = process.env[name];
	if (raw === undefined || !raw.trim()) return defaultValue;
	const value = Number(raw);
	if (!Number.isInteger(value) || value <= 0) fail(`${name} 必须是正整数，当前值：${raw}`);
	return value;
}

function validateDocId(docId: string): void {
	if (!/^[a-f0-9]{12}$/.test(docId)) fail(`无效 doc_id：${docId}`);
}

export function statePath(root: string, docId: string): string {
	validateDocId(docId);
	return path.join(root, ".ingest", `${docId}.json`);
}

export function workDir(root: string, docId: string): string {
	validateDocId(docId);
	return path.join(root, ".ingest", "work", docId);
}

export async function readWorkflowState(root: string, docId: string): Promise<WorkflowState> {
	const file = statePath(root, docId);
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(file, "utf8"));
	} catch (error) {
		fail(`无法读取状态文件 ${file}：${errorMessage(error)}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail(`状态文件无效：${file}`);
	const state = parsed as WorkflowState;
	if (state.doc_id !== docId) fail(`状态文件无效或 doc_id 不一致：${file}`);
	if (!Number.isInteger(state.stage) || state.stage < 0 || state.stage > STAGES.length) {
		fail(`状态文件 stage 无效：${JSON.stringify(state.stage)}`);
	}
	return state;
}

export async function writeState(root: string, state: WorkflowState): Promise<void> {
	const file = statePath(root, state.doc_id);
	await mkdir(path.dirname(file), { recursive: true });
	const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
	try {
		const handle = await open(temp, "w", 0o600);
		try {
			await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temp, file);
	} finally {
		await rm(temp, { force: true });
	}
}

export function withDocumentQueue<T>(root: string, docId: string, run: () => Promise<T>): Promise<T> {
	return withFileMutationQueue(statePath(root, docId), run);
}

export function clearFailure(state: WorkflowState): void {
	delete state.reason;
	delete state.error_stage;
	delete state.error_message;
}

export function ensureActive(state: WorkflowState): void {
	if (state.status === "awaiting_user") fail(`文档正在等待人工决策：${String(state.reason ?? "unknown")}`);
	if (state.status === "done") fail("文档已处理完成");
}

export function requireStage(state: WorkflowState, expected: number): void {
	if (state.stage !== expected) {
		fail(`当前操作为 ${STAGES[expected]}(${expected})，要求上一成功 stage 匹配；实际为 ${STAGES[state.stage]}(${state.stage})`);
	}
}

export function relative(root: string, file: string): string {
	const result = path.relative(path.resolve(root), path.resolve(file));
	if (!result || result === "..") {
		if (!result) return ".";
		fail(`路径不在项目根目录内：${file}`);
	}
	if (result.startsWith(`..${path.sep}`) || path.isAbsolute(result)) fail(`路径不在项目根目录内：${file}`);
	return result.split(path.sep).join("/");
}

export async function textOf(file: string): Promise<string> {
	const content = await readFile(file, "utf8");
	return content.startsWith("\uFEFF") ? content.slice(1) : content;
}

export function markdownPath(root: string, state: WorkflowState): string {
	if (state.stage >= 3) return path.join(root, requiredString(state, "archive_dir"), `${requiredString(state, "canonical_name")}.md`);
	return path.join(workDir(root, state.doc_id), "doc.md");
}

export async function documentLines(root: string, state: WorkflowState): Promise<string[]> {
	const content = await textOf(markdownPath(root, state));
	return content.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
}

export function requiredString(state: WorkflowState, key: string): string {
	const value = state[key];
	if (typeof value !== "string" || !value) fail(`状态文件字段 ${key} 缺失或为空`);
	return value;
}

export function chars(value: string): string[] {
	return Array.from(value);
}

export async function pathExists(file: string): Promise<boolean> {
	try {
		await stat(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}
