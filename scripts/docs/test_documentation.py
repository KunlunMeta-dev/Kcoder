import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from check_documentation import check, example_errors, link_errors
from generate_references import cli_reference, jsonc, rust_brace_end, schema_rows, tool_reference


class DocumentationContracts(unittest.TestCase):
    def workspace(self):
        temporary = tempfile.TemporaryDirectory(prefix="kcoder-doc-contract-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        subprocess.run(["git", "init", "-q", str(root)], check=True)
        return root

    def test_jsonc_preserves_urls_and_comment_looking_strings(self):
        result = jsonc('''{
          // Source comments are not data.
          "url": "https://example.invalid/a/*literal*/",
          "literal": ",] // keep this",
          "array": [true, false,], /* trailing comma */
        }''')
        self.assertEqual(result["url"], "https://example.invalid/a/*literal*/")
        self.assertEqual(result["literal"], ",] // keep this")
        self.assertEqual(result["array"], [True, False])
        with self.assertRaises(ValueError):
            jsonc('{/* unclosed')

    def test_cli_env_file_field_is_not_swallowed_as_an_attribute_continuation(self):
        reference = cli_reference()
        self.assertIn("| `--env-file` |", reference)
        store_row = next(line for line in reference.splitlines() if "| `--store` |" in line)
        self.assertNotIn("env_file: Option", store_row)

    def test_tool_reference_skips_only_test_items_and_keeps_source_lines(self):
        root = self.workspace()
        path = root / "crates/kcoder_tools/src/example.rs"
        path.parent.mkdir(parents=True)
        source = '''#[cfg(test)]
use crate::{First, Second};
pub struct RealInput;
impl Tool for Before {}
#[cfg(test)]
#[path = "examples.rs"]
mod examples;
#[cfg(test)]
mod tests {
    pub struct FakeInput;
    impl Tool for Stub { fn name() { let s = r#"}"#; } }
}
// impl Tool for Comment {}
const HELP: &str = r##"impl Tool for Literal {}"##;
#[cfg(test)]
#[async_trait]
impl Tool for Fixture {}
impl Tool for After {}
'''
        path.write_text(source, encoding="utf-8")
        with patch("generate_references.ROOT", root), patch.dict(
                "generate_references.TOOL_INPUT_DECLARATION_SOURCES", clear=True):
            rows = [row for row in tool_reference().splitlines() if row.startswith("| `")]
        self.assertEqual(len(rows), 2)
        for row, name in zip(rows, ("Before", "After")):
            self.assertIn(f"| `{name}` | `RealInput` |", row)
            line = source.splitlines().index(f"impl Tool for {name} {{}}") + 1
            self.assertIn(f"example.rs#L{line})", row)

    def test_cli_reference_includes_scoped_history_subcommands(self):
        reference = cli_reference()
        self.assertIn("## HistoryAction", reference)
        self.assertIn("## HistorySelection", reference)
        self.assertIn("cli_args/migration_history.rs", reference)
        self.assertIn("| `--resume-job` |", reference)
        self.assertIn("| `--target-profile` |", reference)
        self.assertIn("crates/kcoder_cli/src/internal/migration_client/cli_args.rs", reference)
        self.assertIn("## MigrationResourceArgs", reference)
        self.assertIn("| `--resource-max-payload-files` |", reference)

    def test_document_links_decode_utf8_under_a_non_utf8_host_locale(self):
        root = self.workspace()
        (root / "page.md").write_text("# 中文 🦄\n[Target](target.md#target)\n", encoding="utf-8")
        (root / "target.md").write_text("# Target\n中文 🦄\n", encoding="utf-8")
        child = subprocess.run(
            [sys.executable, "-X", "utf8=0", "-c",
             "from pathlib import Path; import sys; sys.path.insert(0, sys.argv[2]); "
             "from check_documentation import link_errors; "
             "root=Path(sys.argv[1]); assert link_errors(root,root/'page.md') == []",
             str(root), str(Path(__file__).resolve().parent)],
            cwd=Path(__file__).parent,
            env={**os.environ, "LC_ALL": "C", "LANG": "C", "PYTHONCOERCECLOCALE": "0", "PYTHONUTF8": "0"},
            capture_output=True,
        )
        self.assertEqual(child.returncode, 0, child.stderr.decode("utf-8", errors="replace")[:1000])

    def test_rust_source_braces_ignore_raw_strings_chars_and_nested_comments(self):
        source = '''{ let raw = r##"{ unbalanced"##; let x = '}';
          /* outer { /* nested } */ comment */
          if true { call("}"); }
        } trailing'''
        end = rust_brace_end(source, 0)
        self.assertEqual(source[end:], "} trailing")
        with self.assertRaises(ValueError):
            rust_brace_end('{ let a = "}";', 0)

    def test_recursive_schema_has_bounded_real_field_coverage(self):
        root = {"$defs": {"Node": {"type": "object", "properties": {
            "label": {"type": "string"}, "child": {"$ref": "#/$defs/Node"},
        }}}}
        rows = list(schema_rows(root, {"$ref": "#/$defs/Node"}, "node"))
        self.assertEqual([name for name, _ in rows], ["node", "node.label", "node.child"])

    def test_links_require_existing_targets_anchors_and_repository_boundaries(self):
        root = self.workspace()
        source = root / "source.rs"
        source.write_text("first\nsecond\n", encoding="utf-8")
        doc = root / "README.md"
        doc.write_text('# 内容\n\n[源码](source.rs#L2)\n[标题](#内容)\n', encoding="utf-8")
        self.assertEqual(link_errors(root, doc), [])
        doc.write_text('# 内容\n\n[缺失](missing.md)\n[越界](../outside)\n[行号](source.rs#L9)\n[标题](#missing)\n', encoding="utf-8")
        self.assertEqual(len(link_errors(root, doc)), 4)

    def test_examples_reject_invalid_json_and_unclosed_fences(self):
        root = self.workspace()
        doc = root / "README.md"
        doc.write_text('# 示例\n\n```json\n{"a":1}\n```\n', encoding="utf-8")
        self.assertEqual(example_errors(root, doc), [])
        doc.write_text('# 示例\n\n```json\n"a":1\n```\n```js\nunfinished\n', encoding="utf-8")
        self.assertEqual(len(example_errors(root, doc)), 2)

    def test_coverage_does_not_accept_declared_completion_without_documents(self):
        root = self.workspace()
        (root / "docs").mkdir()
        (root / "new-package").mkdir()
        (root / "new-package/Cargo.toml").write_text('[package]\nname="new"\nversion="1.0.0"\n', encoding="utf-8")
        manifest = {"requiredDocs": ["docs/missing.md"], "generatedReferences": [], "modules": []}
        (root / "docs/coverage.json").write_text(json.dumps(manifest), encoding="utf-8")
        subprocess.run(["git", "add", "."], cwd=root, check=True)
        with contextlib.redirect_stdout(io.StringIO()):
            errors = check(root)
        self.assertIn("Missing required document: docs/missing.md", errors)
        self.assertIn("Uncovered source package: new-package", errors)

    def test_public_snapshot_mode_rejects_accidental_private_docs(self):
        root = self.workspace()
        (root / "README.md").write_text('# KCoder\n', encoding="utf-8")
        self.assertEqual(check(root, public_snapshot=True), [])
        (root / "docs").mkdir()
        self.assertTrue(check(root, public_snapshot=True))


if __name__ == "__main__":
    unittest.main()
