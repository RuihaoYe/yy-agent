/**
 * MinerU Extension
 *
 * Turns documents (PDF etc.) into Markdown via the MinerU API.
 * Always uses the paid `extract` mode; token comes from MINERU_API_TOKEN.
 *
 * Loaded as a directory extension. The npm dependency `mineru-open-sdk`
 * must be installed in this directory (npm install) before first use.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MinerU } from "mineru-open-sdk";

const MINERU_TOOL = "mineru_extract";

const Params = Type.Object({
	source: Type.String({
		description: "Local file path or URL (http/https) of the document to parse",
	}),
	ocr: Type.Optional(Type.Boolean({ description: "Force OCR for all pages (default: auto)" })),
	formula: Type.Optional(Type.Boolean({ description: "Enable formula recognition (default: true)" })),
	table: Type.Optional(Type.Boolean({ description: "Enable table recognition (default: true)" })),
	language: Type.Optional(
		Type.String({ description: "OCR language, e.g. 'ch', 'en', 'japan' (default: 'ch')" }),
	),
	pages: Type.Optional(
		Type.String({ description: "Page range to extract, e.g. '1-10' or '1,3,5'" }),
	),
	timeout: Type.Optional(
		Type.Number({ description: "Max seconds to wait for extraction (default: 600)" }),
	),
});

type ExtractParams = {
	source: string;
	ocr?: boolean;
	formula?: boolean;
	table?: boolean;
	language?: string;
	pages?: string;
	timeout?: number;
};

interface MineruResult {
	outputDir: string;
	markdownFile: string;
	imageCount: number;
	truncated: boolean;
	headings: string[];
	summary: string;
	markdown: string;
}

interface MineruDetails {
	outputDir: string;
	markdownFile: string;
	imageCount: number;
	truncated?: boolean;
}

async function runExtraction(params: ExtractParams, signal?: AbortSignal): Promise<MineruResult> {
	const token = process.env.MINERU_API_TOKEN;
	if (!token) {
		throw new Error(
			"MINERU_API_TOKEN environment variable is not set. Get a free token at https://mineru.net and export it before using this tool.",
		);
	}

	const client = new MinerU(token);
	const isUrl = /^https?:\/\//i.test(params.source);
	const isLocalFile = !isUrl && existsSync(params.source);

	let outputRoot: string;
	let stem: string;
	if (isUrl) {
		stem = params.source.split("/").pop()?.replace(/\.[^.]+$/, "") || "mineru-output";
		outputRoot = path.join(process.cwd(), "inbox", `${stem}.extracted`);
	} else if (isLocalFile) {
		const parsed = path.parse(params.source);
		outputRoot = path.join(parsed.dir, `${parsed.name}.extracted`);
		stem = parsed.name;
	} else {
		throw new Error(
			`Source not found: ${params.source}. Provide an existing local path or an http(s) URL.`,
		);
	}

	const imagesDir = path.join(outputRoot, "images");

	const result = await client.extract(params.source, {
		ocr: params.ocr,
		formula: params.formula ?? true,
		table: params.table ?? true,
		language: params.language ?? "ch",
		pages: params.pages,
		timeout: params.timeout ?? 600,
	});

	if (!result.markdown) {
		throw new Error(
			`MinerU extraction failed for "${params.source}": ${result.error || "no markdown returned"} (state=${result.state})`,
		);
	}

	await mkdir(imagesDir, { recursive: true });

	// Save extracted images
	const imageFiles: string[] = [];
	for (const img of result.images) {
		const safeName = img.name.replace(/[\\/]/g, "_");
		const imgPath = path.join(imagesDir, safeName);
		await writeFile(imgPath, Buffer.from(img.data));
		imageFiles.push(imgPath);
	}

	// Patch markdown image references to point at local images dir
	let markdown = result.markdown;
	if (imageFiles.length > 0) {
		for (const img of result.images) {
			const safeName = img.name.replace(/[\\/]/g, "_");
			markdown = markdown.split(img.path).join(`images/${safeName}`);
		}
	}

	const markdownFile = path.join(outputRoot, `${stem}.md`);
	await writeFile(markdownFile, markdown, "utf8");

	const truncation = truncateHead(markdown, {
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: DEFAULT_MAX_BYTES,
	});

	const headings: string[] = [];
	for (const line of markdown.split("\n")) {
		const m = line.match(/^#{1,3}\s+(.*)$/);
		if (m) headings.push(line.slice(0, 80));
		if (headings.length >= 40) break;
	}

	const summaryLines = [
		`Extraction complete for: ${params.source}`,
		`Markdown saved to: ${markdownFile}`,
		imageFiles.length > 0
			? `Images saved to: ${imagesDir} (${imageFiles.length} image${imageFiles.length > 1 ? "s" : ""})`
			: "No images extracted.",
	];
	if (truncation.truncated) {
		summaryLines.push(
			`NOTE: Markdown below is truncated. Read ${markdownFile} with the read tool for the full content.`,
		);
	}
	if (headings.length > 0) {
		summaryLines.push("", "Document outline (first 40 headings):", ...headings);
	}
	if (signal?.aborted) {
		summaryLines.push("(Note: extraction was aborted by user; partial results returned.)");
	}

	return {
		outputDir: outputRoot,
		markdownFile,
		imageCount: imageFiles.length,
		truncated: truncation.truncated,
		headings,
		summary: summaryLines.join("\n"),
		markdown: truncation.content,
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: MINERU_TOOL,
		label: "MinerU Extract",
		description: `Parse a document (PDF, DOC, etc.) into Markdown using the MinerU API (extract mode, requires MINERU_API_TOKEN).
Saves the Markdown file and extracted images next to the source file (or in ./inbox/<stem>.extracted for URLs).
Returns the Markdown content, truncated to ${DEFAULT_MAX_LINES} lines / ${DEFAULT_MAX_BYTES} bytes if too long; the full file path is reported in the result so you can read it again with the read tool.`,
		parameters: Params,
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		},

		async execute(_toolCallId, params, signal) {
			const r = await runExtraction(params, signal);
			const content = [
				{ type: "text" as const, text: r.summary },
				{ type: "text" as const, text: `--- Markdown content ---` },
				{ type: "text" as const, text: r.markdown },
			];
			const details: MineruDetails = {
				outputDir: r.outputDir,
				markdownFile: r.markdownFile,
				imageCount: r.imageCount,
				truncated: r.truncated,
			};
			return { content, details };
		},
	});

	// /mineru command: parse a path or URL on demand
	pi.registerCommand("mineru", {
		description: "Parse a document with MinerU: /mineru <local-path-or-url>",
		handler: async (args, ctx) => {
			const source = args.trim();
			if (!source) {
				ctx.ui.notify("Usage: /mineru <local-path-or-url>", "error");
				return;
			}
			ctx.ui.notify(`Running MinerU extraction on ${source} ...`, "info");
			try {
				const r = await runExtraction({ source });
				ctx.ui.notify(`Done. Markdown saved to: ${r.markdownFile}`, "info");
			} catch (e: any) {
				ctx.ui.notify(`MinerU failed: ${e?.message ?? e}`, "error");
			}
		},
	});
}
