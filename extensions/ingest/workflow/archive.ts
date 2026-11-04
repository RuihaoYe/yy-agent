import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	clearFailure,
	ensureActive,
	envInt,
	fail,
	pathExists,
	readWorkflowState,
	relative,
	requireStage,
	requiredString,
	textOf,
	withDocumentQueue,
	workDir,
	writeState,
} from "./common.ts";

export async function archiveDocument(root: string, docId: string) {
	return withDocumentQueue(root, docId, async () => {
		const state = await readWorkflowState(root, docId);
		if (state.stage >= 4) return { doc_id: docId, already_completed: true, state };
		requireStage(state, 3);
		ensureActive(state);

		const dataset = requiredString(state, "dataset");
		const canonical = requiredString(state, "canonical_name");
		const target = path.join(root, "kb", dataset, canonical);
		if (await pathExists(target)) fail(`同名文档目录已存在：${target}；不会自动改名或加后缀`);
		const source = path.join(root, requiredString(state, "source_path"));
		const work = workDir(root, docId);
		const markdown = path.join(work, "doc.md");
		if (!(await pathExists(source)) || !(await pathExists(markdown))) fail("归档所需的原件或 doc.md 缺失，未做任何移动");
		await mkdir(path.dirname(target), { recursive: true });
		const temp = path.join(path.dirname(target), `.${canonical}.${randomUUID()}.tmp`);
		const rawDir = path.join(temp, "_raw");
		const assets = path.join(temp, "_assets");
		await mkdir(rawDir, { recursive: true });
		await mkdir(assets);
		await mkdir(path.join(temp, "_chunks"));
		let renamed = false;
		try {
			const archivedMarkdown = (await textOf(markdown)).replace(/\]\(images\//g, "](_assets/").replace(/src="images\//g, 'src="_assets/');
			await writeFile(path.join(temp, `${canonical}.md`), archivedMarkdown, "utf8");
			await cp(source, path.join(rawDir, `${canonical}${requiredString(state, "extension")}`), { preserveTimestamps: true });
			const images = path.join(work, "images");
			if (await pathExists(images)) {
				for (const entry of await readdir(images, { withFileTypes: true })) {
					if (entry.isFile()) await cp(path.join(images, entry.name), path.join(assets, entry.name), { preserveTimestamps: true });
				}
			}
			await rename(temp, target);
			renamed = true;
			state.stage = 4;
			state.status = "active";
			state.archive_dir = relative(root, target);
			state.chunk_next = 1;
			state.chunk_ranges = [];
			state.chunk_count = 0;
			state.chunk_stats = [];
			state.oversize_warn_chars = envInt("INGEST_OVERSIZE_WARN_CHARS", 5000);
			clearFailure(state);
			await writeState(root, state);
		} catch (error) {
			if (renamed) await rm(target, { recursive: true, force: true });
			throw error;
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
		await unlink(source);
		await rm(work, { recursive: true, force: true });
		return { doc_id: docId, archive_dir: state.archive_dir, state };
	});
}
