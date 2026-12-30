"""Run one hosted full-tier shard through the normal project test runner."""

import argparse
import os
from pathlib import Path
import tomllib


SHARDS = ("native", "studio", "browser", "package")
PACKAGE = {"build-release-cli", "installed-cli", "studio-desktop-package-build", "studio-desktop-package-contract"}
BROWSER = {"studio-smoke", "studio-browser-e2e", "tui-full-turn", "tui-subagent-trace", "tui-session-resume"}


def shard_for(suite):
    if suite in PACKAGE:
        return "package"
    if suite in BROWSER or suite.startswith(("migration-", "automation-")):
        return "browser"
    if suite.startswith("studio-") or suite == "relay-unit":
        return "studio"
    return "native"


def command_for(matrix, shard):
    ids = [suite["id"] for suite in matrix["suite"] if "full" in suite["tiers"] and shard_for(suite["id"]) == shard]
    if not ids:
        raise ValueError(f"no full-tier suites in shard {shard}")
    command = ["cargo", "run", "--locked", "-p", "kcoder_test_runner", "--", "--tier", "full", "--keep-going"]
    for suite in ids:
        command.extend(["--suite", suite])
    return command


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("shard", choices=SHARDS)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    with (root / "tests/matrix.toml").open("rb") as manifest:
        command = command_for(tomllib.load(manifest), args.shard)
    # The runner expands and deduplicates dependencies within this job and owns its receipts.
    os.chdir(root)
    os.execvp(command[0], command)


if __name__ == "__main__":
    raise SystemExit(main())
