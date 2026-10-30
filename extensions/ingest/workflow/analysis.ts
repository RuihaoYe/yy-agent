import {
	chars,
	clearFailure,
	DATASETS,
	type Dataset,
	fail,
	markdownPath,
	readWorkflowState,
	requireStage,
	textOf,
	withDocumentQueue,
	writeState,
	type WorkflowState,
} from "./common.ts";

const DOC_NO_RE = /[一-龥]{1,12}[〔【\[（(]\d{4}[〕】\]）)]\s*\d+\s*号/g;
const OFFICIAL_FEATURES = ["版头", "印发", "抄送", "主送", "特此通知", "附件"];
const FROZEN_ANALYSIS_FIELDS = [
	"doc_no",
	"is_official",
	"title",
	"title_source",
	"contains_multiple_docs",
	"dataset",
	"dataset_reason",
	"dataset_candidates",
	"dataset_source",
	"canonical_name",
] as const;

export interface AnalysisFields {
	doc_no?: string;
	is_official: boolean;
	title: string;
	title_source: "extracted" | "llm_generated";
	contains_multiple_docs?: boolean;
	dataset: Dataset;
	dataset_reason?: string;
	dataset_candidates?: string[];
	dataset_source: "llm" | "user" | "fallback_others";
	canonical_name: string;
}

function cleanTitle(value: string): string {
	return value.replace(/[《》]/g, "").replace(/\s+/g, " ").trim();
}

function normalizeDocNo(value: string): string {
	return value.trim().replace(/\s+/g, "").replace(/[〔【\[（(](\d{4})[〕】\]）)]/g, "〔$1〕");
}

function cleanComponent(value: string): string {
	return cleanTitle(value).replace(/[\x00-\x1f/\\]+/g, "_").trim().replace(/\.+$/, "");
}

async function analysisInput(root: string, state: WorkflowState) {
	const content = await textOf(markdownPath(root, state));
	const candidates = Array.from(new Set(Array.from(content.matchAll(DOC_NO_RE), (match) => normalizeDocNo(match[0]))));
	const features = OFFICIAL_FEATURES.filter((word) => content.includes(word));
	return {
		doc_id: state.doc_id,
		original_filename: state.original_filename,
		head: chars(content).slice(0, 500).join(""),
		doc_no_candidates: candidates,
		official_feature_hits: features,
		doc_no_ambiguous: candidates.length >= 2 || (candidates.length === 0 && features.length >= 2),
	};
}

export async function getAnalysisInput(root: string, docId: string) {
	const state = await readWorkflowState(root, docId);
	if (state.stage < 1) fail("请先完成 convert");
	return analysisInput(root, state);
}

export async function recordAnalysis(root: string, docId: string, fields: AnalysisFields) {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		if (state.stage >= 2) {
			const same = FROZEN_ANALYSIS_FIELDS.every((key) => {
				const incoming = fields[key] === undefined ? state[key] : fields[key];
				return JSON.stringify(state[key]) === JSON.stringify(incoming);
			});
			if (same) return { doc_id: docId, already_completed: true, state };
			fail("stage 2 语义结果已经冻结，不能修改");
		}
		requireStage(state, 1);
		if (!DATASETS.includes(fields.dataset)) fail(`dataset 必须属于 ${DATASETS.join(", ")}`);
		const title = cleanTitle(String(fields.title ?? ""));
		if (!title) fail("title 不能为空");
		if (!["extracted", "llm_generated"].includes(fields.title_source)) fail("title_source 必须为 extracted 或 llm_generated");
		if (!["llm", "user", "fallback_others"].includes(fields.dataset_source)) fail("dataset_source 必须为 llm、user 或 fallback_others");
		const docNo = normalizeDocNo(fields.doc_no ?? "");
		if (typeof fields.is_official !== "boolean") fail("is_official 必须是布尔值");
		if (fields.is_official && !docNo) fail("正式发文必须提供 doc_no；非正式发文请将 is_official 设为 false");
		const canonical = cleanComponent(String(fields.canonical_name ?? ""));
		if (!canonical || canonical === "." || canonical === "..") fail("canonical_name 不能为空");
		const canonicalBytes = Buffer.byteLength(canonical, "utf8");
		if (canonicalBytes > 240) fail(`规范名超过 240 bytes（${canonicalBytes}）：${canonical}；请让用户提供较短名称后重试`);
		const candidates = fields.dataset_candidates ?? [];
		if (!Array.isArray(candidates) || candidates.some((item) => typeof item !== "string")) fail("dataset_candidates 必须是字符串数组");
		state.doc_no = docNo;
		state.is_official = fields.is_official;
		state.title = title;
		state.title_source = fields.title_source;
		state.contains_multiple_docs = fields.contains_multiple_docs === true;
		state.dataset = fields.dataset;
		state.dataset_reason = fields.dataset_reason ?? "";
		state.dataset_candidates = candidates;
		state.dataset_source = fields.dataset_source;
		state.canonical_name = canonical;
		state.stage = 2;
		state.status = "active";
		clearFailure(state);
		await writeState(root, state);
		return { doc_id: docId, state };
	});
}
