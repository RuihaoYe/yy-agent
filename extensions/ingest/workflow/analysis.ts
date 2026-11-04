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
	"dataset",
	"canonical_name",
	"chunking_guideline",
] as const;

export interface AnalysisFields {
	doc_no?: string;
	is_official: boolean;
	title: string;
	dataset: Dataset;
	canonical_name: string;
	chunking_guideline: string;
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
	if (state.stage < 2) fail("请先完成 convert");
	return analysisInput(root, state);
}

export async function recordAnalysis(root: string, docId: string, fields: AnalysisFields) {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		if (state.stage >= 3) {
			const same = FROZEN_ANALYSIS_FIELDS.every((key) => {
				const incoming = fields[key] === undefined ? state[key] : fields[key];
				return JSON.stringify(state[key]) === JSON.stringify(incoming);
			});
			if (same) return { doc_id: docId, already_completed: true, state };
			fail("stage 3 语义结果已经冻结，不能修改");
		}
		requireStage(state, 2);

		if (!DATASETS.includes(fields.dataset)) fail(`dataset 必须属于 ${DATASETS.join(", ")}`);
		const title = cleanTitle(String(fields.title ?? ""));
		if (!title) fail("title 不能为空");
		const docNo = normalizeDocNo(fields.doc_no ?? "");
		if (typeof fields.is_official !== "boolean") fail("is_official 必须是布尔值");
		if (fields.is_official && !docNo) fail("正式发文必须提供 doc_no；非正式发文请将 is_official 设为 false");
		const canonical = cleanComponent(String(fields.canonical_name ?? ""));
		if (!canonical || canonical === "." || canonical === "..") fail("canonical_name 不能为空");
		const canonicalBytes = Buffer.byteLength(canonical, "utf8");
		if (canonicalBytes > 240) fail(`规范名超过 240 bytes（${canonicalBytes}）：${canonical}；请让用户提供较短名称后重试`);
		const chunkingGuideline = String(fields.chunking_guideline ?? "").trim();
		if (!chunkingGuideline) fail("chunking_guideline 不能为空");
		state.doc_no = docNo;
		state.is_official = fields.is_official;
		state.title = title;
		state.dataset = fields.dataset;
		state.canonical_name = canonical;
		state.chunking_guideline = chunkingGuideline;
		state.stage = 3;
		state.status = "active";
		clearFailure(state);
		await writeState(root, state);
		return { doc_id: docId, state };
	});
}
