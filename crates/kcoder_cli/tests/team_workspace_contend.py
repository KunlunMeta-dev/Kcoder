"""Linux T06. Two actual stdio hosts, independent temporary profiles and a local Git fixture."""
import argparse
from contextlib import contextmanager
import ctypes
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import tempfile
import time

Client = runpy.run_path(str(Path(__file__).with_name("team_work_baseline.py")))["Client"]


def wait_for(ready, label):
    deadline = time.monotonic() + 10
    while not ready():
        if time.monotonic() >= deadline:
            raise AssertionError(label)
        time.sleep(.025)


def environment(root):
    return dict(HOME=str(root), TMPDIR=str(root), PATH="/usr/bin:/bin",
                KCODER_TEAM_PILOT="1", KCODER_TEAM_PILOT_PARENT=str(os.getpid()), KCODER_CONFIG_DIR=str(root), GIT_CONFIG_NOSYSTEM="1",
                GIT_CEILING_DIRECTORIES=str(root.parent), NO_PROXY="localhost,127.0.0.1")


def git(repo, *args):
    cmd = ["/usr/bin/git", "-C", str(repo), "-c", "commit.gpgsign=false", *args]
    result = subprocess.run(cmd, env=environment(repo), capture_output=True, check=True, timeout=10)
    return result.stdout.decode().rstrip()


def init(repo):
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.name", "Fixture")
    git(repo, "config", "user.email", "fixture@example.invalid")
    git(repo, "commit", "--allow-empty", "-qm", "initial")


@contextmanager
def server(binary, root, workspace, *, site_port=None):
    root.mkdir(exist_ok=True)
    settings = root / "settings.json"
    settings.write_text(json.dumps({"history_enabled": False, "credential_store": "file",
                                    "session_memory": {"enabled": False},
                                    "continuous_work": {"dispatch_enabled": False}}))
    (root / "trusted-folders.json").write_text(json.dumps({"trusted": [str(workspace.resolve())], "never": []}))
    env = environment(root)
    if site_port is not None:
        env.update(KCODER_TEAM_SITE_PILOT="1", KCODER_TEAM_SITE_PORT=str(site_port))
    with subprocess.Popen([binary, "--settings-file", settings, "--cwd", workspace, "app-server", "--training-mode"],
                          env=env, cwd=workspace, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        try:
            app = Client(proc)
            app.call("initialize", protocolVersion="2026-07-27", clientInfo={"name": "ownership", "version": "1"})
            yield app
        finally:
            if proc.poll() is None:
                proc.stdin.close()
                try:
                    assert proc.wait(timeout=10) == 0
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                    raise


def command(client, key, args=(), **extra):
    try:
        result = client.call("device/execute", command_key=key, args=args, **extra)
        return "ok" if result["success"] else "command_failed"
    except RuntimeError as exc:
        for reason in ["git_workspace_busy", "git_workspace_changed"]:
            if reason in str(exc):
                return reason
        raise


def commit_until_hook(app, root):
    app.seq += 1
    app.child.stdin.write(json.dumps({"id": app.seq, "method": "device/execute",
        "params": {"command_key": "git_commit", "args": ["-m", "selected"],
                   "timeout_seconds": 20}}).encode() + b"\n")
    app.child.stdin.flush()
    ready = root / "ready"
    wait_for(lambda: ready.exists() and ready.read_text().isdigit(), "fixture hook not started")
    git_pid = int((root / "git-leader").read_text())
    assert Path(f"/proc/{git_pid}/cwd").resolve(strict=True) == root / "repo"
    return git_pid


def two_app_servers_contend_for_same_real_checkout(binary):
    with tempfile.TemporaryDirectory(prefix="kcoder-t06-") as temp:
        root = Path(temp).resolve()
        repo, alias, linked = root / "repo", root / "alias", root / "linked"
        init(repo)
        git(repo, "worktree", "add", "-b", "parallel", str(linked))
        alias.symlink_to(repo, target_is_directory=True)
        nested = repo / "nested"
        init(nested)
        (nested / "user.txt").write_text("untouched")
        (repo / "intended").write_text("intent")
        git(repo, "add", "--", "intended")
        unrelated = repo / "user.txt"
        unrelated.write_text("do not stage or remove")
        hook = repo / ".git/hooks/pre-commit"
        hook.write_text("""#!/bin/sh
set -eu
printf '%s' "$PPID" > ../git-leader
printf '%s' "$$" > ../ready
i=0
while [ ! -e ../release ]; do
    sleep .05
    i=$((i+1))
    if [ "$i" -gt 240 ]; then exit 1; fi
done
""")
        hook.chmod(0o700)
        with server(binary, root / "profile-A", repo) as a, server(binary, root / "profile-B", alias) as b, \
             server(binary, root / "profile-C", linked) as c:
            assert command(a, "git_branch") == command(b, "git_branch") == "ok"
            checks = {}
            try:
                commit_until_hook(a, root)
                checks["readDuringWrite"] = command(b, "git_branch")
                checks["alias"] = command(b, "git_add_all")
                checks["nested"] = command(b, "git_add_all", path=str(nested))
                checks["editor"] = command(b, "workspace_create_text_file", ["late.txt"],
                                           path=str(repo), stdin="blocked")
                checks["sharedRef"] = command(c, "git_checkout", ["main"])
                checks["separateBranch"] = command(c, "git_add_all")
            finally:
                (root / "release").touch()
            first = a.take(lambda e: e.get("id") == a.seq)
            assert first.get("result", {}).get("success"), first
            assert unrelated.read_text() == "do not stage or remove"
            checks["unstaged"] = git(repo, "status", "--porcelain", "--", "user.txt") == "?? user.txt"
            checks["nestedUnstaged"] = git(nested, "status", "--porcelain") == "?? user.txt"
            # Kill only the submitting host while the second Git child is
            # demonstrably running. The surviving operation still owns its
            # checkout and ref until the test releases its bounded hook.
            (repo / "intended").write_text("second")
            git(repo, "add", "intended")
            (root / "ready").unlink()
            (root / "release").unlink()
            git_pid = commit_until_hook(a, root)
            try:
                a.child.kill()
                assert a.child.wait(timeout=5) == -signal.SIGKILL
                assert os.waitpid(git_pid, os.WNOHANG) == (0, 0)
                checks["orphanCheckout"] = command(b, "git_add_all")
                checks["orphanRef"] = command(c, "git_checkout", ["main"])
                assert os.waitpid(git_pid, os.WNOHANG) == (0, 0)
            finally:
                (root / "release").touch()
            reaped = []

            def collect():
                child, status = os.waitpid(git_pid, os.WNOHANG)
                if child:
                    reaped.append(os.waitstatus_to_exitcode(status))
                return child

            wait_for(collect, "owned Git child did not exit")
            # The host's stdout pipe disappears on SIGKILL. Git may hit
            # SIGPIPE reporting a completed commit. Reconcile from the ref.
            assert reaped in ([0], [-signal.SIGPIPE]), reaped
            assert git(repo, "show", "HEAD:intended") == "second"
            checks["orphanReaped"] = reaped[0]
            checks["reconciledFromHead"] = True
            checks["afterExit"] = command(b, "workspace_create_text_file", ["later.txt"],
                                          path=str(repo), stdin="released")
            assert (repo / "later.txt").read_text() == "released"
            assert not (repo / "late.txt").exists()
            assert git(repo, "status", "--porcelain", "--", "user.txt") == "?? user.txt"
            repo.rename(root / "original")
            init(repo)
            (repo / "private").write_text("replacement")
            checks["replaced"] = command(b, "git_add_all")
            checks["replacedEditor"] = command(b, "workspace_create_text_file", ["late.txt"],
                                               path=str(repo), stdin="blocked")
            checks["replacementUnstaged"] = git(repo, "status", "--porcelain") == "?? private"
            with server(binary, root / "new-owner", repo) as fresh:
                checks["freshOwner"] = command(fresh, "git_add_all")
            print(json.dumps(checks, sort_keys=True), flush=True)
            for key in ["alias", "nested", "sharedRef", "editor", "orphanCheckout", "orphanRef"]:
                assert checks[key] == "git_workspace_busy", (key, checks)
            assert checks["replaced"] == checks["replacedEditor"] == "git_workspace_changed"
            assert checks["readDuringWrite"] == checks["separateBranch"] == "ok"
            assert checks["afterExit"] == checks["freshOwner"] == "ok"
            assert checks["unstaged"] and checks["nestedUnstaged"] and checks["replacementUnstaged"]


if __name__ == "__main__":
    if not __debug__ or not sys.platform.startswith("linux"):
        raise RuntimeError("requires Linux and enabled assertions")
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    # PR_SET_CHILD_SUBREAPER: reap only our known orphaned Git operation.
    assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0
    two_app_servers_contend_for_same_real_checkout(parser.parse_args().binary.resolve(strict=True))
