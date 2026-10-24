#!/usr/bin/env python3
"""Deterministic helpers for the agent-driven document ingestion workflow.

The LLM orchestrates this CLI; this program does not call an LLM or cognee.
All successful results are JSON on stdout. Errors are JSON on stderr.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import uuid

DATASETS = ("my", "tzvtc-fw", "others")
STAGES = (
    "discover",
    "convert",
    "analyze",
    "archive",
    "chunk",
    "contextualize",
    "add",
    "cognify",
)
SUPPORTED_EXTENSIONS = {".pdf", ".md", ".txt"}
DOC_NO_RE = re.compile(r"[\u4e00-\u9fa5]{1,12}[〔【\[\(（]\d{4}[〕】\]\)）]\s*\d+\s*号")
OFFICIAL_FEATURES = ("版头", "印发", "抄送", "主送", "特此通知", "附件")
FROZEN_ANALYSIS_FIELDS = (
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
)


class IngestError(Exception):
    pass


def fail(message: str) -> None:
    raise IngestError(message)


def emit(value: dict, *, error: bool = False) -> None:
    stream = sys.stderr if error else sys.stdout
    print(json.dumps(value, ensure_ascii=False, indent=2), file=stream)


def load_dotenv(root: Path) -> None:
    file = root / ".env"
    if not file.is_file():
        return
    for raw in file.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if value and value[0] == value[-1] and value[0] in {'"', "'"}:
            value = value[1:-1]
        if key:
            os.environ.setdefault(key, value)


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError:
        fail(f"{name} 必须是正整数，当前值：{raw}")
    if value <= 0:
        fail(f"{name} 必须是正整数，当前值：{raw}")
    return value


def validate_doc_id(doc_id: str) -> None:
    if not re.fullmatch(r"[a-f0-9]{12}", doc_id):
        fail(f"无效 doc_id：{doc_id}")


def state_path(root: Path, doc_id: str) -> Path:
    validate_doc_id(doc_id)
    return root / ".ingest" / f"{doc_id}.json"


def work_dir(root: Path, doc_id: str) -> Path:
    validate_doc_id(doc_id)
    return root / ".ingest" / "work" / doc_id


def read_state(root: Path, doc_id: str) -> dict:
    file = state_path(root, doc_id)
    try:
        state = json.loads(file.read_text(encoding="utf-8"))
    except FileNotFoundError:
        fail(f"状态文件不存在：{file}")
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"无法读取状态文件 {file}：{exc}")
    if not isinstance(state, dict) or state.get("doc_id") != doc_id:
        fail(f"状态文件无效或 doc_id 不一致：{file}")
    stage = state.get("stage")
    if not isinstance(stage, int) or isinstance(stage, bool) or not 0 <= stage < len(STAGES):
        fail(f"状态文件 stage 无效：{stage!r}")
    return state


def write_state(root: Path, state: dict) -> None:
    file = state_path(root, state["doc_id"])
    file.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(prefix=f".{file.name}.", dir=file.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(state, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp, 0o600)
        os.replace(temp, file)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temp)


@contextlib.contextmanager
def document_lock(root: Path, doc_id: str):
    validate_doc_id(doc_id)
    lock_dir = root / ".ingest" / "locks"
    lock_dir.mkdir(parents=True, exist_ok=True)
    with (lock_dir / f"{doc_id}.lock").open("a+b") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def clear_failure(state: dict) -> None:
    for key in ("reason", "error_stage", "error_message"):
        state.pop(key, None)


def ensure_active(state: dict) -> None:
    if state.get("status") == "awaiting_user":
        fail(f"文档正在等待人工决策：{state.get('reason', 'unknown')}")
    if state.get("status") == "done":
        fail("文档已处理完成")


def require_stage(state: dict, expected: int) -> None:
    actual = state["stage"]
    if actual != expected:
        fail(f"当前操作为 {STAGES[expected]}({expected})，要求上一成功 stage 匹配；实际为 {STAGES[actual]}({actual})")


def sha256_file(file: Path) -> str:
    digest = hashlib.sha256()
    with file.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def relative(root: Path, file: Path) -> str:
    return file.resolve().relative_to(root.resolve()).as_posix()


def text_of(path: Path) -> str:
    return path.read_text(encoding="utf-8-sig")


def markdown_path(root: Path, state: dict) -> Path:
    if state["stage"] >= 3:
        return root / state["archive_dir"] / f"{state['canonical_name']}.md"
    return work_dir(root, state["doc_id"]) / "doc.md"


def document_lines(root: Path, state: dict) -> list[str]:
    return text_of(markdown_path(root, state)).splitlines(keepends=True)


def clean_title(value: str) -> str:
    return re.sub(r"\s+", " ", value.replace("《", "").replace("》", "")).strip()


def normalize_doc_no(value: str) -> str:
    value = re.sub(r"\s+", "", value.strip())
    return re.sub(r"[〔【\[\(（](\d{4})[〕】\]\)）]", r"〔\1〕", value)


def clean_component(value: str) -> str:
    value = clean_title(value)
    value = re.sub(r"[\x00-\x1f/\\]+", "_", value)
    return value.strip().rstrip(".")


def command_discover(root: Path, args: argparse.Namespace) -> dict:
    inbox = root / "inbox"
    if not inbox.is_dir():
        fail(f"inbox 目录不存在：{inbox}")
    candidates = [p for p in inbox.iterdir() if p.is_file() and not p.name.startswith(".")]
    if args.filename is not None:
        candidates = [p for p in candidates if p.name == args.filename]
        if not candidates:
            fail(f"inbox 中找不到指定文件：{args.filename}")
    if not candidates:
        fail("inbox 中没有可处理的文件")
    source = min(candidates, key=lambda p: (p.stat().st_mtime_ns, p.name))
    extension = source.suffix.lower()
    if extension not in SUPPORTED_EXTENSIONS:
        fail(f"不支持 {extension or '(无扩展名)'}；当前仅支持 pdf / md / txt，请先手动转换为 md 后重新投放。文件仍保留在 inbox")
    sha256 = sha256_file(source)
    doc_id = sha256[:12]
    with document_lock(root, doc_id):
        existing_file = state_path(root, doc_id)
        if existing_file.exists():
            state = read_state(root, doc_id)
            return {"doc_id": doc_id, "resume": True, "state": state}
        work = work_dir(root, doc_id)
        work.mkdir(parents=True, exist_ok=False)
        state = {
            "doc_id": doc_id,
            "sha256": sha256,
            "original_filename": source.name,
            "extension": extension,
            "source_path": relative(root, source),
            "stage": 0,
            "status": "active",
            "context_next": 1,
            "context_skipped": [],
        }
        write_state(root, state)
    preview = text_of(source)[:500] if extension in {".md", ".txt"} else ""
    return {"doc_id": doc_id, "resume": False, "source": relative(root, source), "preview": preview, "state": state}


def command_convert(root: Path, args: argparse.Namespace) -> dict:
    with document_lock(root, args.doc_id):
        state = read_state(root, args.doc_id)
        if state["stage"] > 1:
            return {"doc_id": args.doc_id, "already_completed": True, "state": state}
        require_stage(state, 0)
        ensure_active(state)
        source = root / state["source_path"]
        if not source.is_file():
            fail(f"源文件不存在：{source}")
        work = work_dir(root, args.doc_id)
        destination = work / "doc.md"
        images_destination = work / "images"
        if state["extension"] == ".pdf":
            if not args.markdown:
                fail("PDF 需要主 Agent 先调用 mineru_extract，再传 --markdown 和可选 --images-dir")
            markdown = Path(args.markdown).resolve()
            if not markdown.is_file():
                fail(f"MinerU Markdown 不存在：{markdown}")
            shutil.copyfile(markdown, destination)
            if images_destination.exists():
                shutil.rmtree(images_destination)
            if args.images_dir:
                images = Path(args.images_dir).resolve()
                if not images.is_dir():
                    fail(f"MinerU 图片目录不存在：{images}")
                shutil.copytree(images, images_destination)
        else:
            raw = source.read_bytes()
            if raw.startswith(b"\xef\xbb\xbf"):
                raw = raw[3:]
            destination.write_bytes(raw)
        content = text_of(destination)
        state.update(
            stage=1,
            status="active",
            md_chars=len(content),
            md_heading_count=sum(bool(re.match(r"^#{1,6}\s+", line)) for line in content.splitlines()),
            mineru_truncated=bool(args.truncated),
            mineru_pages=args.pages,
        )
        clear_failure(state)
        write_state(root, state)
    return {"doc_id": args.doc_id, "markdown": relative(root, destination), "state": state}


def analysis_input(root: Path, state: dict) -> dict:
    content = text_of(markdown_path(root, state))
    candidates = list(dict.fromkeys(normalize_doc_no(m.group()) for m in DOC_NO_RE.finditer(content)))
    features = [word for word in OFFICIAL_FEATURES if word in content]
    return {
        "doc_id": state["doc_id"],
        "original_filename": state["original_filename"],
        "head": content[:500],
        "doc_no_candidates": candidates,
        "official_feature_hits": features,
        "doc_no_ambiguous": len(candidates) >= 2 or (not candidates and len(features) >= 2),
    }


def command_analyze_input(root: Path, args: argparse.Namespace) -> dict:
    state = read_state(root, args.doc_id)
    if state["stage"] < 1:
        fail("请先完成 convert")
    return analysis_input(root, state)


def parse_fields(raw: str) -> dict:
    try:
        value = json.loads(sys.stdin.read() if raw == "-" else raw)
    except json.JSONDecodeError as exc:
        fail(f"fields 不是有效 JSON：{exc}")
    if not isinstance(value, dict):
        fail("fields 必须是 JSON 对象")
    return value


def command_record_analysis(root: Path, args: argparse.Namespace) -> dict:
    fields = parse_fields(args.fields)
    with document_lock(root, args.doc_id):
        state = read_state(root, args.doc_id)
        if state["stage"] >= 2:
            if all(state.get(key) == fields.get(key, state.get(key)) for key in FROZEN_ANALYSIS_FIELDS):
                return {"doc_id": args.doc_id, "already_completed": True, "state": state}
            fail("stage 2 语义结果已经冻结，不能修改")
        require_stage(state, 1)
        # A paused stage-2 decision is resumed by recording the user's answer.
        dataset = fields.get("dataset")
        if dataset not in DATASETS:
            fail(f"dataset 必须属于 {', '.join(DATASETS)}")
        title = clean_title(str(fields.get("title", "")))
        if not title:
            fail("title 不能为空")
        title_source = fields.get("title_source")
        if title_source not in {"extracted", "llm_generated"}:
            fail("title_source 必须为 extracted 或 llm_generated")
        dataset_source = fields.get("dataset_source")
        if dataset_source not in {"llm", "user", "fallback_others"}:
            fail("dataset_source 必须为 llm、user 或 fallback_others")
        doc_no = normalize_doc_no(str(fields.get("doc_no") or ""))
        is_official = fields.get("is_official")
        if not isinstance(is_official, bool):
            fail("is_official 必须是布尔值")
        if is_official and not doc_no:
            fail("正式发文必须提供 doc_no；非正式发文请将 is_official 设为 false")
        canonical = clean_component(str(fields.get("canonical_name", "")))
        if not canonical or canonical in {".", ".."}:
            fail("canonical_name 不能为空")
        canonical_bytes = len(canonical.encode("utf-8"))
        if canonical_bytes > 240:
            fail(f"规范名超过 240 bytes（{canonical_bytes}）：{canonical}；请让用户提供较短名称后重试")
        candidates = fields.get("dataset_candidates", [])
        if not isinstance(candidates, list) or any(not isinstance(item, str) for item in candidates):
            fail("dataset_candidates 必须是字符串数组")
        state.update(
            doc_no=doc_no,
            is_official=is_official,
            title=title,
            title_source=title_source,
            contains_multiple_docs=bool(fields.get("contains_multiple_docs", False)),
            dataset=dataset,
            dataset_reason=str(fields.get("dataset_reason", "")),
            dataset_candidates=candidates,
            dataset_source=dataset_source,
            canonical_name=canonical,
            stage=2,
            status="active",
        )
        clear_failure(state)
        write_state(root, state)
    return {"doc_id": args.doc_id, "state": state}


def command_archive(root: Path, args: argparse.Namespace) -> dict:
    with document_lock(root, args.doc_id):
        state = read_state(root, args.doc_id)
        if state["stage"] > 3:
            return {"doc_id": args.doc_id, "already_completed": True, "state": state}
        if state["stage"] == 3:
            return {"doc_id": args.doc_id, "already_completed": True, "state": state}
        require_stage(state, 2)
        ensure_active(state)
        dataset, canonical = state["dataset"], state["canonical_name"]
        target = root / "kb" / dataset / canonical
        if target.exists():
            fail(f"同名文档目录已存在：{target}；不会自动改名或加后缀")
        source = root / state["source_path"]
        work = work_dir(root, args.doc_id)
        markdown = work / "doc.md"
        if not source.is_file() or not markdown.is_file():
            fail("归档所需的原件或 doc.md 缺失，未做任何移动")
        target.parent.mkdir(parents=True, exist_ok=True)
        temp = target.parent / f".{canonical}.{uuid.uuid4().hex}.tmp"
        raw_dir = temp / "_raw"
        assets = temp / "_assets"
        raw_dir.mkdir(parents=True)
        assets.mkdir()
        (temp / "_chunks").mkdir()
        renamed = False
        try:
            archived_markdown = text_of(markdown)
            archived_markdown = archived_markdown.replace("](images/", "](_assets/").replace('src="images/', 'src="_assets/')
            (temp / f"{canonical}.md").write_text(archived_markdown, encoding="utf-8")
            shutil.copy2(source, raw_dir / f"{canonical}{state['extension']}")
            images = work / "images"
            if images.is_dir():
                for item in images.iterdir():
                    if item.is_file():
                        shutil.copy2(item, assets / item.name)
            os.replace(temp, target)
            renamed = True
            state.update(
                stage=3,
                status="active",
                archive_dir=relative(root, target),
                chunk_next=1,
                chunk_ranges=[],
                chunk_count=0,
                oversize_warn_chars=env_int("INGEST_OVERSIZE_WARN_CHARS", 5000),
            )
            clear_failure(state)
            write_state(root, state)
        except Exception:
            if renamed:
                shutil.rmtree(target, ignore_errors=True)
            raise
        finally:
            shutil.rmtree(temp, ignore_errors=True)
        source.unlink()
        shutil.rmtree(work)
    return {"doc_id": args.doc_id, "archive_dir": state["archive_dir"], "state": state}


def make_slice(root: Path, state: dict, cursor: int, slice_size: int) -> dict:
    lines = document_lines(root, state)
    if cursor < 1 or cursor > len(lines) + 1:
        fail(f"cursor 越界：{cursor}，总行数 {len(lines)}")
    if cursor == len(lines) + 1:
        return {"cursor": cursor, "slice_end": len(lines), "slice_lines": 0, "slice_text": "", "done": True, "total_lines": len(lines)}
    if cursor != state.get("chunk_next", 1):
        fail(f"cursor={cursor} 与状态 chunk_next={state.get('chunk_next', 1)} 不一致")
    used = 0
    end = cursor - 1
    while end < len(lines):
        used += len(lines[end].encode("utf-8"))
        end += 1
        if used >= slice_size:
            break
    selected = lines[cursor - 1 : end]
    return {
        "cursor": cursor,
        "slice_end": end,
        "slice_lines": len(selected),
        "slice_text": "".join(selected),
        "slice_size": slice_size,
        "done": False,
        "total_lines": len(lines),
    }


def command_slice(root: Path, args: argparse.Namespace) -> dict:
    with document_lock(root, args.doc_id):
        state = read_state(root, args.doc_id)
        require_stage(state, 3)
        size = args.slice_size or env_int("INGEST_SLICE_SIZE_KB", 64) * 1024
        if size <= 0:
            fail("slice_size 必须为正数")
        result = make_slice(root, state, args.cursor, size)
        state["slice_size_used"] = size
        write_state(root, state)
    result["doc_id"] = args.doc_id
    return result


def append_chunks(root: Path, doc_id: str, ranges: list[list[int]], fallback: bool) -> dict:
    with document_lock(root, doc_id):
        state = read_state(root, doc_id)
        require_stage(state, 3)
        ensure_active(state)
        lines = document_lines(root, state)
        if not ranges:
            fail("ranges 不能为空")
        expected_start = state.get("chunk_next", 1)
        normalized: list[list[int]] = []
        for item in ranges:
            if not isinstance(item, list) or len(item) != 2 or any(not isinstance(n, int) or isinstance(n, bool) for n in item):
                fail(f"无效行区间：{item!r}")
            start, end = item
            if start != expected_start or end < start or end > len(lines):
                fail(f"行区间不连续或越界：{item!r}，期望起点 {expected_start}，总行数 {len(lines)}")
            normalized.append([start, end])
            expected_start = end + 1
        archive = root / state["archive_dir"]
        chunks_dir = archive / "_chunks"
        chunks_dir.mkdir(exist_ok=True)
        canonical = state["canonical_name"]
        existing_ranges = state.setdefault("chunk_ranges", [])
        stats = state.setdefault("chunk_stats", [])
        created: list[Path] = []
        try:
            for start, end in normalized:
                number = len(existing_ranges) + len(created) + 1
                file = chunks_dir / f"{canonical}_{number}.md"
                if file.exists():
                    fail(f"chunk 已存在，拒绝覆盖：{file}")
                chunk_text = "".join(lines[start - 1 : end])
                file.write_text(chunk_text, encoding="utf-8")
                created.append(file)
                stats.append({
                    "chunk_index": number,
                    "line_range": [start, end],
                    "han_chars": len(re.findall(r"[\u4e00-\u9fff]", chunk_text)),
                    "preview": chunk_text.lstrip().splitlines()[0][:40] if chunk_text.strip() else "",
                })
            existing_ranges.extend(normalized)
            state["chunk_next"] = expected_start
            state["chunk_count"] = len(existing_ranges)
            state["chunk_fallback"] = bool(state.get("chunk_fallback", False) or fallback)
            if expected_start > len(lines):
                state["stage"] = 4
                state["status"] = "active"
            clear_failure(state)
            write_state(root, state)
        except Exception:
            for file in created:
                file.unlink(missing_ok=True)
            raise
    return {"doc_id": doc_id, "written": len(normalized), "next_cursor": expected_start, "chunk_complete": state["stage"] == 4, "state": state}


def command_write_chunks(root: Path, args: argparse.Namespace) -> dict:
    state = read_state(root, args.doc_id)
    result = make_slice(root, state, args.cursor, args.slice_size or env_int("INGEST_SLICE_SIZE_KB", 64) * 1024)
    if result["done"]:
        fail("已经到达 EOF，没有可写入的 slice")
    try:
        boundaries = json.loads(args.boundaries)
    except json.JSONDecodeError as exc:
        fail(f"boundaries 不是有效 JSON：{exc}")
    if not isinstance(boundaries, list) or not boundaries:
        fail("boundaries 必须是非空 JSON 数组")
    previous = 0
    ranges = []
    for boundary in boundaries:
        if not isinstance(boundary, int) or isinstance(boundary, bool) or boundary <= previous or not 1 <= boundary <= result["slice_lines"]:
            fail(f"边界必须为严格递增且位于 slice 内的整数：{boundaries!r}")
        ranges.append([args.cursor + previous, args.cursor + boundary - 1])
        previous = boundary
    return append_chunks(root, args.doc_id, ranges, False)


def command_chunk_fallback(root: Path, args: argparse.Namespace) -> dict:
    state = read_state(root, args.doc_id)
    lines = document_lines(root, state)
    if args.cursor != state.get("chunk_next", 1) or args.cursor < 1 or args.slice_end < args.cursor or args.slice_end > len(lines):
        fail("fallback cursor/slice_end 与当前状态或文档行数不一致")
    selected = lines[args.cursor - 1 : args.slice_end]
    blank_indexes = [i for i, line in enumerate(selected) if not line.strip()]
    end = args.cursor + blank_indexes[-1] if blank_indexes else args.slice_end
    return append_chunks(root, args.doc_id, [[args.cursor, end]], True)


def context_input(root: Path, state: dict, chunk_index: int) -> dict:
    require_stage(state, 4)
    count = state.get("chunk_count", 0)
    if chunk_index != state.get("context_next", 1) or not 1 <= chunk_index <= count:
        fail(f"chunk_index 应为 context_next={state.get('context_next', 1)}，总块数 {count}")
    archive = root / state["archive_dir"]
    canonical = state["canonical_name"]
    chunk_file = archive / "_chunks" / f"{canonical}_{chunk_index}.md"
    content = text_of(markdown_path(root, state))
    head_size = env_int("INGEST_CONTEXT_HEAD_CHARS", 5000)
    tail_size = env_int("INGEST_CONTEXT_TAIL_CHARS", 1000)
    excerpt = len(content) > head_size + tail_size
    head = content[:head_size]
    tail = content[-tail_size:] if excerpt else ""
    return {
        "doc_id": state["doc_id"],
        "chunk_index": chunk_index,
        "chunk_total": count,
        "title": state["title"],
        "doc_no": state.get("doc_no", ""),
        "is_excerpt": excerpt,
        "head": head,
        "tail": tail,
        "chunk": chunk_file.read_text(encoding="utf-8"),
    }


def command_context_input(root: Path, args: argparse.Namespace) -> dict:
    return context_input(root, read_state(root, args.doc_id), args.chunk_index)


def finish_context_if_needed(state: dict) -> None:
    if state["context_next"] > state["chunk_count"]:
        state["stage"] = 5
        state["status"] = "active"
        state["context_all_skipped"] = len(state.get("context_skipped", [])) == state["chunk_count"]


def command_write_context(root: Path, args: argparse.Namespace) -> dict:
    with document_lock(root, args.doc_id):
        state = read_state(root, args.doc_id)
        if state["stage"] >= 5:
            return {"doc_id": args.doc_id, "already_completed": True, "state": state}
        context_input(root, state, args.chunk_index)
        context = sys.stdin.read() if args.context == "-" else args.context
        context = context.splitlines()[0].strip() if context.splitlines() else ""
        if not context:
            fail("语境为空；重试仍失败时请使用 skip-context")
        context = context[: env_int("INGEST_CONTEXT_MAX_CHARS", 80)]
        archive = root / state["archive_dir"]
        canonical = state["canonical_name"]
        file = archive / "_chunks" / f"{canonical}_{args.chunk_index}.md"
        original = file.read_text(encoding="utf-8")
        fd, temp = tempfile.mkstemp(prefix=f".{file.name}.", dir=file.parent)
        replaced = False
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(f"{context}\n\n{original}")
            os.replace(temp, file)
            replaced = True
            state["context_next"] = args.chunk_index + 1
            finish_context_if_needed(state)
            clear_failure(state)
            write_state(root, state)
        except Exception:
            if replaced:
                file.write_text(original, encoding="utf-8")
            raise
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(temp)
    return {"doc_id": args.doc_id, "context_next": state["context_next"], "state": state}


def command_skip_context(root: Path, args: argparse.Namespace) -> dict:
    with document_lock(root, args.doc_id):
        state = read_state(root, args.doc_id)
        if state["stage"] >= 5:
            return {"doc_id": args.doc_id, "already_completed": True, "state": state}
        context_input(root, state, args.chunk_index)
        skipped = state.setdefault("context_skipped", [])
        if args.chunk_index not in skipped:
            skipped.append(args.chunk_index)
        state["context_next"] = args.chunk_index + 1
        finish_context_if_needed(state)
        clear_failure(state)
        write_state(root, state)
    return {"doc_id": args.doc_id, "context_next": state["context_next"], "state": state}


def command_status(root: Path, args: argparse.Namespace) -> dict:
    return {"state": read_state(root, args.doc_id)}


def command_list(root: Path, _args: argparse.Namespace) -> dict:
    directory = root / ".ingest"
    documents = []
    if directory.is_dir():
        for file in sorted(directory.glob("*.json")):
            try:
                state = read_state(root, file.stem)
            except IngestError:
                continue
            documents.append({key: state.get(key) for key in ("doc_id", "original_filename", "canonical_name", "stage", "status", "reason", "error_stage")})
    return {"documents": documents}


def command_pause(root: Path, args: argparse.Namespace) -> dict:
    with document_lock(root, args.doc_id):
        state = read_state(root, args.doc_id)
        state.update(status="awaiting_user", reason=args.reason)
        write_state(root, state)
    return {"state": state}


def command_fail(root: Path, args: argparse.Namespace) -> dict:
    with document_lock(root, args.doc_id):
        state = read_state(root, args.doc_id)
        state.update(status="failed", error_stage=args.stage or STAGES[state["stage"]], error_message=args.message)
        write_state(root, state)
    return {"state": state}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=".", help="项目根目录，默认当前目录")
    sub = parser.add_subparsers(dest="command", required=True)

    discover = sub.add_parser("discover")
    discover.add_argument("--filename")
    discover.set_defaults(handler=command_discover)

    convert = sub.add_parser("convert")
    convert.add_argument("doc_id")
    convert.add_argument("--markdown")
    convert.add_argument("--images-dir")
    convert.add_argument("--truncated", action="store_true")
    convert.add_argument("--pages", type=int)
    convert.set_defaults(handler=command_convert)

    analyze_input_parser = sub.add_parser("analyze-input")
    analyze_input_parser.add_argument("doc_id")
    analyze_input_parser.set_defaults(handler=command_analyze_input)

    record = sub.add_parser("record-analysis")
    record.add_argument("doc_id")
    record.add_argument("--fields", required=True, help="JSON 对象；- 表示从 stdin 读取")
    record.set_defaults(handler=command_record_analysis)

    archive = sub.add_parser("archive")
    archive.add_argument("doc_id")
    archive.set_defaults(handler=command_archive)

    slice_parser = sub.add_parser("slice")
    slice_parser.add_argument("doc_id")
    slice_parser.add_argument("cursor", type=int)
    slice_parser.add_argument("--slice-size", type=int, help="字节，覆盖 INGEST_SLICE_SIZE_KB")
    slice_parser.set_defaults(handler=command_slice)

    chunks = sub.add_parser("write-chunks")
    chunks.add_argument("doc_id")
    chunks.add_argument("cursor", type=int)
    chunks.add_argument("--boundaries", required=True, help="slice 内相对闭区间末行号 JSON 数组")
    chunks.add_argument("--slice-size", type=int)
    chunks.set_defaults(handler=command_write_chunks)

    fallback = sub.add_parser("chunk-fallback")
    fallback.add_argument("doc_id")
    fallback.add_argument("cursor", type=int)
    fallback.add_argument("slice_end", type=int)
    fallback.set_defaults(handler=command_chunk_fallback)

    context = sub.add_parser("context-input")
    context.add_argument("doc_id")
    context.add_argument("chunk_index", type=int)
    context.set_defaults(handler=command_context_input)

    write_context = sub.add_parser("write-context")
    write_context.add_argument("doc_id")
    write_context.add_argument("chunk_index", type=int)
    write_context.add_argument("--context", required=True, help="语境文本；- 表示从 stdin 读取")
    write_context.set_defaults(handler=command_write_context)

    skip = sub.add_parser("skip-context")
    skip.add_argument("doc_id")
    skip.add_argument("chunk_index", type=int)
    skip.set_defaults(handler=command_skip_context)

    status = sub.add_parser("status")
    status.add_argument("doc_id")
    status.set_defaults(handler=command_status)

    list_parser = sub.add_parser("list")
    list_parser.set_defaults(handler=command_list)

    pause = sub.add_parser("pause")
    pause.add_argument("doc_id")
    pause.add_argument("--reason", required=True, choices=("doc_no_ambiguous", "dataset_ambiguous"))
    pause.set_defaults(handler=command_pause)

    failure = sub.add_parser("fail")
    failure.add_argument("doc_id")
    failure.add_argument("--message", required=True)
    failure.add_argument("--stage", choices=STAGES, help="实际失败操作；缺省使用当前成功 stage")
    failure.set_defaults(handler=command_fail)
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    root = Path(args.root).resolve()
    try:
        load_dotenv(root)
        result = args.handler(root, args)
        emit({"ok": True, **result})
        return 0
    except IngestError as exc:
        emit({"ok": False, "error": str(exc)}, error=True)
        return 2
    except (OSError, shutil.Error) as exc:
        emit({"ok": False, "error": str(exc)}, error=True)
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
