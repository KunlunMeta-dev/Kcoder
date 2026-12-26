"""Exercise the required-checks action and its repository wiring."""

import json
import os
from pathlib import Path
import re
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[2]
ACTION = ROOT / ".github/actions/require-job-success/index.cjs"
EXPECTED_JOBS = {
    "searxng-runtime", "relay", "repository-tooling", "gateway-desktop",
    "python-runtime", "provider-sdk", "windows-scripts", "studio-frontend",
    "mobile-frontend", "file-size", "skills", "rust", "windows-portable",
    "specs-process-darwin", "specs-process-bsd",
}


class RequiredChecksTests(unittest.TestCase):
    def execute_action(self, raw_input=None):
        env = {"PATH": os.environ.get("PATH", os.defpath)}
        if raw_input is not None:
            env["INPUT_RESULTS"] = raw_input
        return subprocess.run(
            ["node", str(ACTION)],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )

    def test_all_direct_dependencies_must_succeed(self):
        jobs = {name: {"result": "success"} for name in EXPECTED_JOBS}
        jobs["rust"]["outputs"] = {"unrelated": "private-fixture"}
        result = self.execute_action(json.dumps(jobs))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("All 15 required jobs succeeded.", result.stdout)
        self.assertNotIn("private-fixture", result.stdout + result.stderr)

        for status in ("failure", "cancelled", "skipped", "private-fixture", None):
            with self.subTest(status=status):
                jobs["rust"] = {"result": status} if status is not None else {}
                result = self.execute_action(json.dumps(jobs))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Required job rust:", result.stderr)
                self.assertNotIn("private-fixture", result.stdout + result.stderr)

    def test_malformed_or_empty_inputs_cannot_pass(self):
        for raw in (None, "", "{malformed", "null", "[]", "{}", '{"bad id":{"result":"success"}}'):
            with self.subTest(raw=raw):
                result = self.execute_action(raw)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("succeeded", result.stdout)

    def test_workflow_calls_gate_for_pr_and_push_with_every_required_job(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        gate = workflow.split("\n  required-checks:\n", 1)[1]
        gate = re.split(r"^  [\w-]+:\n", gate, maxsplit=1, flags=re.MULTILINE)[0]
        self.assertRegex(gate, r"(?m)^    name: Required checks$")
        self.assertIn("if: ${{ always() && (github.event_name == 'pull_request' || github.event_name == 'push') }}", gate)
        needs = re.search(r"(?m)^    needs:\n((?:      - [\w-]+\n)+)", gate)
        self.assertIsNotNone(needs)
        self.assertCountEqual(re.findall(r"(?m)^      - ([\w-]+)$", needs[1]), EXPECTED_JOBS)
        self.assertIn("- uses: ./.github/actions/require-job-success", gate)
        self.assertIn("results: ${{ toJSON(needs) }}", gate)


if __name__ == "__main__":
    unittest.main()
