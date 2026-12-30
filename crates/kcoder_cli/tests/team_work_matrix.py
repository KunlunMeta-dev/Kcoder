"""Run the isolated Linux team scenarios as individual full-tier assertions.

The project runner owns this process group, its timeout and log draining.
Keep this list independent of Markdown, environment values and test output.
"""
import argparse
import json
import os
import subprocess
import sys
import time
from hashlib import sha256
from pathlib import Path

CASES = (
    ("team_work_input_restart.py",),
    ("team_work_input_restart.py", "--crash"),
    ("team_work_input_restart.py", "--crash", "--cut", "first-delta", "--lease-check", "held"),
    ("team_work_input_restart.py", "--crash", "--cut", "first-delta", "--lease-check", "replaced"),
    ("team_work_input_restart.py", "--crash", "--cut", "first-delta", "--lease-check", "transient"),
    ("team_work_stop_tool.py",),
    ("team_work_role.py",),
    ("team_work_studio.py",),
    ("team_workspace_studio.py",),
    ("team_workspace_verify.py",),
    ("team_workspace_command.py",),
    ("team_workspace_layout.py",),
    ("team_report_races.py", "--stress-seeds", "4"),
    ("team_work_parallel_mcp.py",),
    ("team_work_completion.py",),
    ("team_work_library.py",),
    ("team_work_feedback.py",),
    ("team_work_feedback.py", "--return-for-changes"),
    ("team_work_reopen.py",),
    ("team_work_pending.py",),
    ("team_work_untrusted.py",),
    ("team_work_executor.py",),
    ("team_work_review_policy.py",),
    ("team_work_prepared_crash.py",),
    ("team_workspace_contend.py",),
    ("team_workspace_terminals.py",),
    ("team_work_site.py",),
    ("team_work_integration.py",),
    ("team_work_integration.py", "--retain"),
    ("team_work_site.py", "--managed"),
    ("team_work_site.py", "--detached"),
    ("team_worker_target.py",),
    ("team_work_routing.py",),
    ("team_work_routing.py", "--blocked"),
    ("team_work_routing.py", "--compare"),
    ("team_work_routing.py", "--compatibility"),
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if sys.platform != "linux" or not __debug__:
        parser.error("an assertion-enabled Linux interpreter is required")
    folder = Path(__file__).resolve().parent
    binary = args.binary.resolve(strict=True)
    if not binary.is_file() or not os.access(binary, os.X_OK):
        parser.error("build the current Linux debug CLI first")
    target = args.out.resolve(strict=True) / "assertions.json"
    if len(CASES) != len(set(CASES)) or not CASES:
        parser.error("the selected team cases must be unique and non-empty")
    # Each scenario creates a fresh private profile and its own loopback server.
    # Never forward credentials, provider selectors, SSH or live-test switches.
    env = {name: os.environ[name] for name in ("PATH", "HOME", "TMPDIR", "LANG", "USER") if name in os.environ}
    env.update(NO_PROXY="localhost,127.0.0.1,::1", TZ="UTC")
    with binary.open("rb") as source:
        identity = sha256()
        for block in iter(lambda: source.read(1024 * 1024), b""):
            identity.update(block)
    checks = []
    with target.open("x", encoding="utf8") as output:
        for script, *flags in CASES:
            name = " ".join((script, *flags))
            print("Running", name, flush=True)
            started = time.monotonic()
            # Do not create a detached session. The suite owner must be able to
            # stop the children even after the interpreter exits unexpectedly.
            result = subprocess.run(
                [sys.executable, "-I", "-B", folder / script, binary, *flags],
                env=env, stdin=subprocess.DEVNULL, check=False,
            )
            checks.append({
                "name": name, "ok": result.returncode == 0, "exitCode": result.returncode,
                "elapsedMs": round(1000 * (time.monotonic() - started)),
            })
            if result.returncode < 0:
                break
        ok = len(checks) == len(CASES) and all(c["ok"] for c in checks)
        json.dump({"ok": ok, "binarySha256": identity.hexdigest(), "checks": checks}, output, indent=2)
        output.write("\n")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
