"""Offline protected-directory and Git checkout tests with real local shell calls.

Linux Q49 only: --full-root must name an empty, private, disposable tmpfs
mounted in a private mount namespace, for example with mode=0700,size=128k.
The profile, source checkout and provider stay outside the full filesystem.
"""

import argparse
import errno
import json
import os
import runpy
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
from contextlib import contextmanager
from http.server import ThreadingHTTPServer
from pathlib import Path

workspace = runpy.run_path(str(Path(__file__).with_name("team_workspace_studio.py")))
role = workspace["studio"]["role"]


def git(path, *args):
    return subprocess.check_output(
        ["git", "-c", "user.name=local-test", "-c", "user.email=test@localhost", *args],
        cwd=path,
        text=True,
        stderr=subprocess.STDOUT,
        timeout=10,
    ).strip()


class Provider(role["Provider"]):
    def extra_reply(self, body):
        history = body["messages"]
        assignment = next(
            m["content"] for m in history if m["role"] == "user" and "Your assignment" in str(m["content"])
        )
        key = assignment.split("Your assignment · fixture-", 1)[1][0]
        if any(m["role"] == "tool" for m in history):
            self.server.results[key] = [str(m["content"])[:1400] for m in history if m["role"] == "tool"]
            return {"role": "assistant", "content": "done"}, "stop"
        self.server.calls.append(key)
        self.server.ready[key].set()
        if key == "A":
            assert self.server.release.wait(25)
        call = {
            "index": 0,
            "id": "write-" + key,
            "type": "function",
            "function": {
                "name": "PowerShell" if os.name == "nt" else "bash",
                "arguments": json.dumps({"command": self.server.commands[key]}),
            },
        }
        calls = [call]
        if key == "R":
            call["index"] = 1
            calls.insert(0, {
                "index": 0,
                "id": "read-R",
                "type": "function",
                "function": {
                    "name": "read",
                    "arguments": json.dumps({"file_path": "member.txt", "format": "raw"}),
                },
            })
        return {"role": "assistant", "tool_calls": calls}, "tool_calls"


def command(key):
    if os.name == "nt":
        return f"Set-Content -LiteralPath member.txt -NoNewline -Encoding ascii -Value '{key}'"
    return f"printf {key} > member.txt"


@contextmanager
def configured_root(port):
    with tempfile.TemporaryDirectory(prefix="team-checkouts-") as d:
        private = Path(d).resolve()
        workspace["configure"](private, port)
        if os.name != "nt":
            yield private
            return

        # Under elevated SSH Python's 0700 ACL can grant Administrators
        # instead of the restricted child's user. PowerShell resolves all
        # ancestors for paths containing '~'. Use normal inherited access
        # in a fresh, synthetic profile, without changing any existing ACL.
        base = private.with_name(private.name + "-团队项目")
        base.mkdir()
        try:
            for name in ("home", "tmp", "profile", "workspace"):
                (base / name).mkdir()
            profile = base / "profile"
            shutil.copyfile(private / "profile/settings.json", profile / "settings.json")
            (profile / "trusted-folders.json").write_text(json.dumps({
                "trusted": [str(base / "workspace")], "never": [],
            }))
            yield base
        finally:
            # Let TemporaryDirectory handle read-only Git objects as well.
            base.rename(private / "finished")


def check_read_only_member(client, server, root):
    directory = root / "只读目录"
    directory.mkdir()
    marker = directory / "member.txt"
    marker.write_bytes(b"read-only-marker")
    server.ready["R"] = threading.Event()
    _, address, revision = workspace["plan"](client, "readonly", {"R": []})
    request = workspace["launch"](address, revision)
    request["layout"] = {
        "mode": "protected",
        "members": [{"nodeId": "R", "readOnly": True, "directory": directory.name}],
    }
    client.call("team/run/start", **request)
    final = workspace["status"](client, address, lambda r: not r["scheduled"])
    assert final["state"] == "completed", (final, server.results)
    assert server.calls.count("R") == 1, server.calls
    results = server.results["R"]
    assert len(results) == 2 and "read-only-marker" in results[0], results
    assert "sandbox is read-only" in results[1], results
    assert marker.read_bytes() == b"read-only-marker"
    assert not (root / "member.txt").exists()
    print("read-only member read marker and could not overwrite it", flush=True)


def test(binary, server, isolated, fault=None):
    with configured_root(server.server_port) as base:
        root = base / "workspace"
        for path in ("代码", "代码/api", "其他"):
            (root / path).mkdir()
        mode_only = fault in ("mode-before", "mode-after")
        after = fault in ("after", "mode-after")
        initial = "A" if mode_only else "initial"
        server.commands = {key: command(key) for key in "ABCR"}
        if mode_only:
            server.commands["A"] = "chmod u+x member.txt"
        if isolated:
            git(root, "init", "-q")
            (root / "member.txt").write_text(initial)
            git(root, "add", "member.txt")
            git(root, "commit", "-qm", "init")
        server.calls = []
        server.results = {}
        server.requests = []
        server.release = threading.Event()
        server.ready = {k: threading.Event() for k in "ABC"}
        if fault:
            tools = base / "tools"
            tools.mkdir()
            real = shlex.quote(shutil.which("git"))
            script = tools / "git"
            script.write_text(
                '#!/bin/sh\nif [ "$1" = apply ] && [ "$2" != --check ]; then\n'
                + "echo attempted >> "
                + shlex.quote(str(base / "attempts"))
                + "\n"
                + (real + ' "$@" || exit 72\n' if after else "")
                + "exit 71\nfi\nexec "
                + real
                + ' "$@"\n'
            )
            script.chmod(0o700)
            os.environ["PATH"] = str(tools) + os.pathsep + os.environ["PATH"]
        with workspace["host"](binary, base, verification=True, layout=True) as client:
            graph = workspace["plan"](client, "workspace", {"A": [], "B": [], "C": []})
            _, address, revision = graph
            preview = client.call("team/run/preview", **address)
            assert preview["git"] == isolated, preview
            members = [{"nodeId": k, "readOnly": False} for k in "ABC"]
            request = workspace["launch"](address, revision)
            request["verification"] = [dict(nodeId=k, command=server.commands[k], file="member.txt") for k in "ABC"]
            layout = {"mode": "protected", "members": members}
            request["layout"] = layout
            if isolated:
                layout.update(mode="worktree", baseCommit=preview["baseCommit"])
                assert not preview["dirty"]
                if os.name == "nt":
                    assert preview["pathTooLong"] is False
                    # Even a relatively short Unicode path can exceed Git's byte limit.
                    long_root = base / "tmp" / ("长" * 65)
                    client.call("runtime.worktrees.settings.update", worktreeRoot=str(long_root))
                    assert client.call("team/run/preview", **address)["pathTooLong"]
                    workspace["deny"](client, "team/run/start", **request)
                    assert not git(root, "branch", "--list", "kcoder/member-*")
                    assert not server.calls
                    client.call("runtime.worktrees.settings.update", worktreeRoot="")
                    print("overlong Git argument rejected before branch creation", flush=True)
                (root / "member.txt").write_text("keep me")
                workspace["deny"](client, "team/run/start", **request)
                assert not server.calls and (root / "member.txt").read_text() == "keep me"
                (root / "member.txt").write_text(initial)
            else:
                for m, path in zip(members, ["代码", "代码/api", "其他"]):
                    m["directory"] = path
                members[0]["directory"] = "../outside"
                workspace["deny"](client, "team/run/start", **request)
                if os.name == "posix":
                    (root / "alias").symlink_to(root / "代码", target_is_directory=True)
                    members[0]["directory"] = "alias"
                    workspace["deny"](client, "team/run/start", **request)
                    assert not server.calls
                members[0]["directory"] = "代码"
            start = client.call("team/run/start", **request)
            assert start["layout"] == layout
            try:
                assert server.ready["A"].wait(15), client.call("team/run/read", **address)
                assert server.ready["C"].wait(15), client.call("team/run/read", **address)
                if isolated:
                    assert server.ready["B"].wait(10)
                else:
                    assert not server.ready["B"].wait(0.5)
            finally:
                server.release.set()
            final = workspace["status"](client, address, lambda r: not r["scheduled"])
            assert sorted(server.calls) == list("ABC"), final
            assert final["state"] == "completed", (final, server.results)
            assert all(m["verification"]["status"] == "verified" for m in final["members"])
            if not isolated:
                assert not (root / ".git").exists()
                assert [(root / m["directory"] / "member.txt").read_text() for m in members] == list("ABC")
                check_read_only_member(client, server, root)
            else:
                assert (root / "member.txt").read_text() == initial
                branches = git(root, "worktree", "list", "--porcelain")
                paths = [Path(line[9:]) for line in branches.splitlines() if line.startswith("worktree ")]
                assert len(paths) == 4, branches
                if os.name == "nt":
                    print("default checkout bytes", [len(str(p).encode()) for p in paths if p != root], flush=True)
                assert sorted((p / "member.txt").read_text() for p in paths if p != root) == list("ABC")
                ref = dict(**address, graphRevision=revision, runId=start["runId"])
                checkout = next(p for p in paths if p != root and (p / "member.txt").read_text() == "A")
                (checkout / "member.txt").write_text("mutated after verification")
                assert client.call("team/run/diff", **ref, nodeId="A")["state"] == "stale"
                (checkout / "member.txt").write_text("A")
                (checkout / "unreviewed.txt").write_text("extra")
                assert client.call("team/run/diff", **ref, nodeId="A")["state"] == "stale"
                (checkout / "unreviewed.txt").unlink()
                preview = client.call("team/run/diff", **ref, nodeId="A")
                assert preview["state"] == "ready" and preview["files"] == ["member.txt"], preview
                if mode_only:
                    assert "old mode 100644" in preview["patch"] and "new mode 100755" in preview["patch"]
                else:
                    assert "-initial" in preview["patch"] and "+A" in preview["patch"]
                apply = dict(**ref, nodeId="A", requestId="applyA", digest=preview["digest"], confirmed=True)
                workspace["deny"](client, "team/run/apply", **{**apply, "confirmed": False})
                (root / "member.txt").write_text("user edit")
                workspace["deny"](client, "team/run/apply", **apply)
                assert (root / "member.txt").read_text() == "user edit"
                (root / "member.txt").write_text(initial)
                before = git(root, "rev-parse", "HEAD")
                if fault:
                    workspace["deny"](client, "team/run/apply", **apply)
                    observed = client.call("team/run/diff", **ref, nodeId="A")
                    assert observed["state"] == ("matches" if after else "unchanged"), observed
                    assert client.call("team/run/apply", **apply)["state"] == observed["state"]
                    assert (base / "attempts").read_text().splitlines() == ["attempted"]
                    close = {**apply, "requestId": "end-original"}
                    if fault == "missing":
                        checkout.rename(base / "preserved-checkout")
                        unavailable = client.call("team/run/diff", **ref, nodeId="A")
                        assert unavailable["state"] == "unconfirmed" and not unavailable["files"]
                        assert unavailable["digest"] != apply["digest"] and not unavailable["head"]
                        workspace["deny"](client, "team/run/reconcile", **close)
                        close["digest"] = unavailable["digest"]
                        workspace["deny"](client, "team/run/apply", **close)
                    assert client.call("team/run/reconcile", **close)["state"] == "closed"
                    assert client.call("team/run/reconcile", **close)["state"] == "closed"
                    assert (root / "member.txt").read_text() == ("A" if after else initial)
                    if mode_only:
                        assert bool((root / "member.txt").stat().st_mode & 0o100) == after
                    assert (base / "attempts").read_text().splitlines() == ["attempted"]
                    assert client.call(
                        "team/project/archive",
                        threadId=address["threadId"],
                        workId=address["workId"],
                        requestId="archive",
                        archived=True,
                        confirmed=True,
                    )["archived"]
                    print("reconciled", fault, "without replay", flush=True)
                    return
                applied = client.call("team/run/apply", **apply)
                assert applied["state"] == "applied" and applied["appliedBy"], applied
                assert (root / "member.txt").read_text() == "A"
                (root / "member.txt").write_text("after first")
                assert client.call("team/run/apply", **apply)["state"] == "applied"
                assert (root / "member.txt").read_text() == "after first"
                conflict = client.call("team/run/diff", **ref, nodeId="B")
                assert conflict["state"] == "conflict", conflict
                assert git(root, "rev-parse", "HEAD") == before
                assert not git(root, "diff", "--cached", "--name-only")
                git(root, "commit", "--allow-empty", "-qm", "new fixture baseline")
                assert client.call("team/run/diff", **ref, nodeId="C")["state"] == "stale"
                assert (root / "member.txt").read_text() == "after first"
                assert all(p.is_dir() for p in paths)
            print("isolated" if isolated else "protected", server.calls, "verified", flush=True)


def command_handoff(binary, server):
    # The command succeeded, but the submitted tree was subsequently changed
    # before the other prerequisite finished. No command may be rerun implicitly.
    with configured_root(server.server_port) as base:
        root = base / "workspace"
        git(root, "init", "-q")
        (root / "member.txt").write_text("initial")
        git(root, "add", "member.txt")
        git(root, "commit", "-qm", "initial")
        server.calls, server.results, server.requests = [], {}, []
        server.release = threading.Event()
        server.commands = {k: command(k) for k in "ABC"}
        server.ready = {k: threading.Event() for k in "ABC"}
        with workspace["host"](binary, base, verification=True, layout=True) as client:
            _, address, rev = workspace["plan"](client, "handoff", {"A": [], "B": [], "C": ["A","B"]})
            request = workspace["launch"](address, rev)
            request["verification"] = [dict(nodeId="B", command=command("B"))]
            request["layout"] = {"mode": "worktree", "baseCommit": git(root, "rev-parse", "HEAD"),
                                 "members": [dict(nodeId=k, readOnly=False) for k in "ABC"]}
            client.call("team/run/start", **request)
            def proof(run):
                return next(m for m in run["members"] if m["nodeId"] == "B")["verification"]["status"]
            try:
                workspace["status"](client, address, lambda r: proof(r) == "verified")
                paths = [Path(row[9:]) for row in git(root,"worktree","list","--porcelain").splitlines()
                         if row.startswith("worktree ")]
                path = next(p / "member.txt" for p in paths if (p / "member.txt").read_text() == "B")
                path.write_text("changed after command")
            finally:
                server.release.set()
            blocked = workspace["status"](client, address, lambda r: not r["scheduled"])
            assert blocked["state"] == "paused" and proof(blocked) == "file_changed", blocked
            assert not server.ready["C"].is_set()
            path.write_text("B")
            client.call("team/run/control", **workspace["control"](address,blocked,"resume_scoped"))
            done = workspace["status"](client, address, lambda r: not r["scheduled"])
            assert done["state"] == "completed" and sorted(server.calls) == list("ABC"), done
    print("command-only checkout changed before handoff, explicit recheck without replay", flush=True)


@contextmanager
def active_peer(peer, head):
    # A real Git process must keep serving the original checkout both before
    # and after the separate team's failed allocation.
    import select

    with subprocess.Popen(
        ["git", "cat-file", "--batch-check"], cwd=peer, stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, text=True,
    ) as reader:
        def probe():
            assert reader.poll() is None
            reader.stdin.write("HEAD\n")
            reader.stdin.flush()
            assert select.select([reader.stdout], [], [], 5)[0], "Git peer is unresponsive"
            assert reader.stdout.readline().split()[:2] == [head, "commit"]

        try:
            probe()
            yield
            probe()
        finally:
            try:
                reader.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                reader.kill()
                reader.communicate()
                raise
        assert reader.returncode == 0


def full_checkout(binary, mount):
    # Never fill a shared filesystem or use a caller's existing directory as
    # the checkout. The size bound also caps this test's allocation loop.
    if sys.platform != "linux" or not mount.is_absolute() or mount.resolve(strict=True) != mount:
        raise ValueError("An absolute Linux tmpfs mount is required")
    info = mount.lstat()
    fs = os.statvfs(mount)
    observed = subprocess.run(
        ["findmnt", "--noheadings", "--mountpoint", str(mount), "--output", "FSTYPE,FSROOT,PROPAGATION"],
        text=True, stdout=subprocess.PIPE, timeout=5,
    )
    if (
        observed.returncode != 0
        or observed.stdout.split() != ["tmpfs", "/", "private"]
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
        or not 65536 <= fs.f_blocks * fs.f_frsize <= 1048576
        or fs.f_bavail != fs.f_blocks
        or any(mount.iterdir())
        or info.st_dev == mount.parent.stat().st_dev
        or not os.path.samestat(info, mount.lstat())
    ):
        raise ValueError("Expected an empty private 64 KiB to 1 MiB disposable tmpfs")
    with workspace["fixture"](["A"]) as (base, server), tempfile.TemporaryDirectory(
        dir=mount, prefix="owned-"
    ) as directory:
        target = Path(directory)
        assert base.stat().st_dev != target.stat().st_dev == info.st_dev
        root = base / "workspace"
        git(root, "init", "-q")
        marker = root / "member.txt"
        marker.write_bytes(b"source")
        git(root, "add", "member.txt")
        git(root, "commit", "-qm", "init")
        head = git(root, "rev-parse", "HEAD")
        peer = target / "prior"
        git(root, "worktree", "add", "-q", "-b", "q49-live-peer", str(peer), head)
        git(root, "worktree", "lock", "--reason", "active fixture work", str(peer))
        saved = peer / "member.txt"
        saved.write_bytes(b"unsaved peer change")
        before = git(root, "worktree", "list", "--porcelain")
        events = []
        with (
            active_peer(peer, head),
            workspace["host"](binary, base, verification=True, layout=True, events=events) as client,
        ):
            settings = client.call(
                "runtime.worktrees.settings.update", deviceId="local",
                worktreeRoot=str(target), autoCleanupEnabled=False,
            )
            assert settings["worktreeRoot"] == str(target), settings
            _, address, revision = workspace["plan"](client, "full", {"A": []})
            preview = client.call("team/run/preview", **address)
            assert preview["git"] and not preview["dirty"] and preview["baseCommit"] == head
            request = workspace["launch"](address, revision)
            request["layout"] = {
                "mode": "worktree", "baseCommit": head,
                "members": [{"nodeId": "A", "readOnly": False}],
            }
            assert not server.calls and not events
            with (target / "ballast").open("xb", buffering=0) as stream:
                try:
                    for _ in range(fs.f_blocks + 1):
                        stream.write(bytes(fs.f_frsize))
                except OSError as exc:
                    if exc.errno != errno.ENOSPC:
                        raise
                else:
                    raise AssertionError("The disposable filesystem did not reach ENOSPC")
                assert os.statvfs(target).f_bavail == 0
                started = client.call("team/run/start", **request)
                assert started["state"] == "running" and started["runId"], started
                final = workspace["status"](client, address, lambda run: not run["scheduled"])
                assert final["state"] == "unknown" and final["runId"] == started["runId"], final
                assert all(not m.get("turnId") for m in final["members"]), final
                # A failed storage preflight elsewhere must not count as
                # coverage of the actual managed checkout allocation.
                assert any(p.name.startswith(f"member-{started['runId']}-") for p in target.iterdir())
                assert not server.calls and not events and os.statvfs(target).f_bavail == 0
            assert git(root, "worktree", "list", "--porcelain") == before
            assert git(root, "rev-parse", "HEAD") == head
            assert marker.read_bytes() == b"source" and saved.read_bytes() == b"unsaved peer change"
            assert not server.calls and not events
        assert not server.calls and not events
        print(json.dumps({
            "fault": "ENOSPC", "bytes": fs.f_blocks * fs.f_frsize,
            "runId": final["runId"], "state": final["state"], "modelRequests": len(server.calls),
            "turnEvents": len(events), "originalPreserved": True, "peerPreserved": True,
            "peerGitResponsive": True,
        }), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    parser.add_argument(
        "--full-root", type=Path, help="Only run Q49 on a pre-mounted disposable private Linux tmpfs"
    )
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    if args.full_root is not None:
        try:
            full_checkout(args.binary.resolve(strict=True), args.full_root)
        except ValueError as exc:
            parser.error(str(exc))
        raise SystemExit(0)
    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.05,))
        thread.start()
        try:
            for isolated in (False, True):
                test(args.binary.resolve(strict=True), server, isolated)
            command_handoff(args.binary.resolve(strict=True), server)
            if os.name == "posix":
                for cut in ["before", "after", "missing", "mode-before", "mode-after"]:
                    saved = os.environ["PATH"]
                    try:
                        test(args.binary.resolve(strict=True), server, True, cut)
                    finally:
                        os.environ["PATH"] = saved
        finally:
            server.shutdown()
            thread.join()
