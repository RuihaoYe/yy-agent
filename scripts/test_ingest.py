#!/usr/bin/env python3
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("ingest.py")


class IngestCliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root / "inbox").mkdir()

    def tearDown(self) -> None:
        self.temp.cleanup()

    def run_cli(self, *args: str, stdin: str | None = None, ok: bool = True) -> dict:
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--root", str(self.root), *args],
            input=stdin,
            text=True,
            capture_output=True,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        )
        output = json.loads(result.stdout if result.returncode == 0 else result.stderr)
        if ok:
            self.assertEqual(result.returncode, 0, output)
            self.assertTrue(output["ok"])
        else:
            self.assertNotEqual(result.returncode, 0, output)
            self.assertFalse(output["ok"])
        return output

    def discover_text(self, content: str = "# 示例\n\n正文") -> str:
        (self.root / "inbox" / "示例.md").write_text(content, encoding="utf-8")
        return self.run_cli("discover", "--filename", "示例.md")["doc_id"]

    def analyze_and_archive(self, doc_id: str) -> dict:
        fields = {
            "doc_no": "",
            "is_official": False,
            "title": "示例文档",
            "title_source": "extracted",
            "contains_multiple_docs": False,
            "dataset": "my",
            "dataset_reason": "个人工作资料",
            "dataset_candidates": ["my"],
            "dataset_source": "llm",
            "canonical_name": "示例文档",
        }
        self.run_cli("record-analysis", doc_id, "--fields", json.dumps(fields, ensure_ascii=False))
        return self.run_cli("archive", doc_id)["state"]

    def test_full_text_workflow_and_resume(self) -> None:
        lines = [f"第 {i} 行，包含一些中文内容。\n" for i in range(1, 13)]
        original = "# 示例文档\n\n" + "".join(lines)
        doc_id = self.discover_text(original)
        self.run_cli("convert", doc_id)
        analysis = self.run_cli("analyze-input", doc_id)
        self.assertEqual(analysis["head"].splitlines()[0], "# 示例文档")
        state = self.analyze_and_archive(doc_id)
        self.assertEqual(state["stage"], 3)
        self.assertFalse((self.root / "inbox" / "示例.md").exists())

        # Re-discovering identical content locates the existing state, not a new document.
        (self.root / "inbox" / "再次投放.md").write_text(original, encoding="utf-8")
        resumed = self.run_cli("discover", "--filename", "再次投放.md")
        self.assertTrue(resumed["resume"])
        self.assertEqual(resumed["state"]["stage"], 3)

        cursor = 1
        while True:
            slice_result = self.run_cli("slice", doc_id, str(cursor), "--slice-size", "64")
            if slice_result["done"]:
                break
            count = slice_result["slice_lines"]
            boundaries = [1, count] if count > 1 else [1]
            written = self.run_cli(
                "write-chunks",
                doc_id,
                str(cursor),
                "--slice-size",
                "64",
                "--boundaries",
                json.dumps(boundaries),
            )
            cursor = written["next_cursor"]
            if written["chunk_complete"]:
                break
        state = self.run_cli("status", doc_id)["state"]
        self.assertEqual(state["stage"], 4)
        self.assertGreater(state["chunk_count"], 1)
        self.assertEqual(state["slice_size_used"], 64)
        self.assertEqual(state["oversize_warn_chars"], 5000)
        self.assertEqual(len(state["chunk_stats"]), state["chunk_count"])
        archive = self.root / state["archive_dir"]
        chunks = [archive / "_chunks" / f"示例文档_{i}.md" for i in range(1, state["chunk_count"] + 1)]
        self.assertEqual("".join(file.read_text(encoding="utf-8") for file in chunks), original)

        for index in range(1, state["chunk_count"] + 1):
            context = self.run_cli("context-input", doc_id, str(index))
            self.assertEqual(context["chunk_index"], index)
            if index == 2:
                self.run_cli("skip-context", doc_id, str(index))
            else:
                self.run_cli("write-context", doc_id, str(index), "--context", f"示例文档第 {index} 块语境\n第二行会被忽略")
        state = self.run_cli("status", doc_id)["state"]
        self.assertEqual(state["stage"], 5)
        self.assertEqual(state["context_skipped"], [2])
        self.assertFalse(state["context_all_skipped"])
        self.assertTrue(chunks[0].read_text(encoding="utf-8").startswith("示例文档第 1 块语境\n\n# 示例文档"))
        self.assertTrue(chunks[1].read_text(encoding="utf-8").startswith("# 示例文档") or not chunks[1].read_text(encoding="utf-8").startswith("示例文档第"))

    def test_invalid_boundaries_do_not_write_or_advance(self) -> None:
        doc_id = self.discover_text("第一行\n第二行\n第三行\n")
        self.run_cli("convert", doc_id)
        self.analyze_and_archive(doc_id)
        error = self.run_cli(
            "write-chunks", doc_id, "1", "--slice-size", "1024", "--boundaries", "[]", ok=False
        )
        self.assertIn("非空", error["error"])
        state = self.run_cli("status", doc_id)["state"]
        self.assertEqual(state["chunk_next"], 1)
        self.assertEqual(state["chunk_ranges"], [])
        self.assertEqual(list((self.root / state["archive_dir"] / "_chunks").iterdir()), [])

    def test_fallback_and_context_skip_all(self) -> None:
        doc_id = self.discover_text("第一段\n\n第二段\n第三段\n")
        self.run_cli("convert", doc_id)
        self.analyze_and_archive(doc_id)
        result = self.run_cli("chunk-fallback", doc_id, "1", "4")
        self.assertEqual(result["next_cursor"], 3)
        self.assertTrue(result["state"]["chunk_fallback"])
        result = self.run_cli("chunk-fallback", doc_id, "3", "4")
        self.assertTrue(result["chunk_complete"])
        self.run_cli("skip-context", doc_id, "1")
        result = self.run_cli("skip-context", doc_id, "2")
        self.assertEqual(result["state"]["stage"], 5)
        self.assertTrue(result["state"]["context_all_skipped"])

    def test_user_decision_resumes_paused_analysis(self) -> None:
        doc_id = self.discover_text()
        self.run_cli("convert", doc_id)
        self.run_cli("pause", doc_id, "--reason", "dataset_ambiguous")
        fields = {
            "doc_no": "",
            "is_official": False,
            "title": "示例",
            "title_source": "extracted",
            "dataset": "others",
            "dataset_reason": "用户选择",
            "dataset_candidates": ["my", "others"],
            "dataset_source": "user",
            "canonical_name": "示例",
        }
        result = self.run_cli("record-analysis", doc_id, "--fields", json.dumps(fields, ensure_ascii=False))
        self.assertEqual(result["state"]["stage"], 2)
        self.assertEqual(result["state"]["status"], "active")
        self.assertNotIn("reason", result["state"])

    def test_archive_conflict_keeps_original(self) -> None:
        doc_id = self.discover_text()
        self.run_cli("convert", doc_id)
        fields = {
            "doc_no": "",
            "is_official": False,
            "title": "冲突",
            "title_source": "extracted",
            "dataset": "my",
            "dataset_reason": "",
            "dataset_candidates": [],
            "dataset_source": "llm",
            "canonical_name": "冲突",
        }
        self.run_cli("record-analysis", doc_id, "--fields", json.dumps(fields, ensure_ascii=False))
        (self.root / "kb" / "my" / "冲突").mkdir(parents=True)
        self.run_cli("archive", doc_id, ok=False)
        self.assertTrue((self.root / "inbox" / "示例.md").exists())
        self.assertEqual(self.run_cli("status", doc_id)["state"]["stage"], 2)

    def test_pdf_convert_uses_mineru_output(self) -> None:
        (self.root / "inbox" / "文件.pdf").write_bytes(b"%PDF-test")
        doc_id = self.run_cli("discover", "--filename", "文件.pdf")["doc_id"]
        extracted = self.root / "extracted"
        (extracted / "images").mkdir(parents=True)
        (extracted / "文件.md").write_text("# PDF 标题\n\n![图](images/p1.jpg)\n", encoding="utf-8")
        (extracted / "images" / "p1.jpg").write_bytes(b"image")
        result = self.run_cli(
            "convert", doc_id, "--markdown", str(extracted / "文件.md"), "--images-dir", str(extracted / "images"), "--truncated", "--pages", "3"
        )
        self.assertTrue(result["state"]["mineru_truncated"])
        self.assertEqual(result["state"]["mineru_pages"], 3)


if __name__ == "__main__":
    unittest.main()
