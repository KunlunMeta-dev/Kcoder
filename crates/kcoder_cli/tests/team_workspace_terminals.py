"""Linux local terminal ownership across two linked checkouts and several hosts."""
import argparse
import json
from pathlib import Path
import runpy
import socket
import tempfile

fixture = runpy.run_path(str(Path(__file__).with_name("team_workspace_contend.py")))
init, git, command, server, wait_for = (fixture[k] for k in ("init", "git", "command", "server", "wait_for"))


def start(client):
    return client.call("terminal/start", rows=24, cols=100)["session_id"]


def denied(client, operation, error):
    before = client.call("terminal/list")["sessions"]
    try:
        operation()
    except RuntimeError as exc:
        assert error in str(exc), exc
    else:
        raise AssertionError(f"expected {error}")
    assert client.call("terminal/list")["sessions"] == before


def write(client, session, branch):
    # Fixed words, no user-supplied paths or source contents.
    assert branch in ("one", "two")
    call = (f"printf '%s' {branch} > shared.txt; "
            "printf '%s\\n' \"$KCODER_TEAM_TEST_PORT\" \"$CARGO_TARGET_DIR\" "
            "\"$KCODER_TEAM_SITE_ID\" \"$KCODER_TEAM_SITE_HEAD\" > observed.txt\n")
    client.call("terminal/write", session_id=session, data=call)


def observed(root):
    path = root / "observed.txt"
    wait_for(lambda: path.exists() and len(path.read_text().splitlines()) == 4, "terminal output")
    return path.read_text().splitlines()


def team_workspace_preserves_dirty_and_unowned_paths(binary):
    with tempfile.TemporaryDirectory(prefix="kcoder-terminal-sites-") as folder:
        root = Path(folder).resolve()
        main, linked, alias = root / "source", root / "linked", root / "alias"
        init(main)
        (main / "shared.txt").write_text("base")
        git(main, "add", "shared.txt")
        git(main, "commit", "-qm", "base")
        original = git(main, "rev-parse", "HEAD")
        git(main, "worktree", "add", "-b", "parallel", str(linked))
        alias.symlink_to(main, target_is_directory=True)
        nested = main / "nested"
        init(nested)
        (main / "user.txt").write_text("keep the untracked note")
        (linked / "staged.txt").write_text("preserve the index")
        git(linked, "add", "staged.txt")
        index_before = git(linked, "write-tree")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        with server(binary, root / "A", main, site_port=port) as first, \
             server(binary, root / "B", alias, site_port=0) as other, \
             server(binary, root / "C", linked, site_port=port) as conflict, \
             server(binary, root / "D", linked, site_port=0) as parallel, \
             server(binary, root / "E", nested, site_port=0) as child:
            one = start(first)
            denied(other, lambda: start(other), "git_workspace_busy")
            denied(child, lambda: start(child), "git_workspace_busy")
            assert command(other, "git_add_all") == "git_workspace_busy"
            assert command(other, "workspace_create_text_file", ["peer.txt"], path=str(main),
                           stdin="must not write") == "git_workspace_busy"
            assert command(conflict, "git_checkout", ["main"]) == "git_workspace_busy"
            denied(conflict, lambda: start(conflict), "team_test_port_busy")
            # A blocked port must not hold the unrelated worktree or branch.
            two = start(parallel)
            write(first, one, "one")
            write(parallel, two, "two")
            port1, cache1, site1, head1 = observed(main)
            port2, cache2, site2, head2 = observed(linked)
            assert int(port1) == port and int(port2) != port and int(port2) > 0
            assert cache1 != cache2 and all(Path(c).is_dir() for c in [cache1, cache2])
            assert site1 and site2 and site1 != site2 and head1 == head2 == original
            assert (main / "shared.txt").read_text() == "one"
            assert (linked / "shared.txt").read_text() == "two"
            assert (main / "user.txt").read_text() == "keep the untracked note"
            assert not (main / "peer.txt").exists()
            assert git(linked, "write-tree") == index_before
            assert git(main, "rev-parse", "HEAD") == git(linked, "rev-parse", "HEAD") == original
            assert first.call("terminal/close", session_id=one)["closed"]
            wait_for(lambda: not first.call("terminal/list")["sessions"], "controlled close")
            next_one = start(other)
            assert next_one != one
            denied(first, lambda: first.call("terminal/write", session_id=one, data="echo stale\n"), "not found")
            assert command(first, "git_add_all") == "git_workspace_busy"
            assert parallel.call("terminal/close", session_id=two)["closed"]
            wait_for(lambda: not parallel.call("terminal/list")["sessions"], "second terminal close")
            old = root / "saved-source"
            main.rename(old)
            init(main)
            denied(other, lambda: other.call("terminal/write", session_id=next_one,
                                             data="echo stale > replacement.txt\n"), "git_workspace_changed")
            assert other.call("terminal/close", session_id=next_one)["closed"]
            assert not (main / "replacement.txt").exists()
            assert (old / "user.txt").read_text() == "keep the untracked note"
        with socket.socket() as busy:
            busy.bind(("127.0.0.1", port))
            busy.listen()
            with server(binary, root / "F", main, site_port=port) as latest:
                denied(latest, lambda: start(latest), "team_test_port_busy")
                assert command(latest, "git_add_all") == "ok"
        print(json.dumps({"simultaneous": 2, "alias": "blocked", "nested": "blocked",
                          "portConflict": "released", "attemptCaches": 2, "staleWrite": "blocked",
                          "untrackedRetained": True, "indexUnchanged": True, "branchTipsUnchanged": True}))


def non_git_directory_preserves_identity_and_alias_exclusion(binary):
    with tempfile.TemporaryDirectory(prefix="kcoder-plain-sites-") as folder:
        root = Path(folder).resolve()
        plain = root / ("团队交付 " * 12).strip() / ("接口资料 " * 12).strip()
        plain.mkdir(parents=True)
        (plain / "未提交.txt").write_text("keep local content", encoding="utf-8")
        alias = root / "alias"
        alias.symlink_to(plain, target_is_directory=True)
        with server(binary, root / "A", plain, site_port=0) as owner, \
             server(binary, root / "B", alias, site_port=0) as peer:
            one = start(owner)
            denied(peer, lambda: start(peer), "git_workspace_busy")
            assert command(peer, "workspace_create_text_file", ["blocked.txt"], path=str(plain),
                           stdin="not allowed") == "git_workspace_busy"
            assert not (plain / "blocked.txt").exists()
            write(owner, one, "one")
            assert observed(plain)[-1] == ""
            assert (plain / "shared.txt").read_text() == "one"
            assert owner.call("terminal/close", session_id=one)["closed"]
            wait_for(lambda: not owner.call("terminal/list")["sessions"], "finish plain terminal")
            two = start(peer)
            assert peer.call("terminal/close", session_id=two)["closed"]
            wait_for(lambda: not peer.call("terminal/list")["sessions"], "finish alias terminal")
            try:
                peer.call("runtime.worktrees.prepare", deviceId="local", worktreeId="not-a-repository",
                          sourcePath=str(plain), branch="temporary")
            except RuntimeError as error:
                assert error.args[0] == "runtime.worktrees.prepare"
            else:
                raise AssertionError("plain directory became a managed worktree")
            assert not (plain / ".git").exists()
            assert (plain / "未提交.txt").read_text(encoding="utf-8") == "keep local content"
            print(json.dumps({"nonGit": True, "aliasConflict": "blocked", "handoff": "released",
                              "repositoryCreated": False, "userFilePreserved": True}))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    binary = parser.parse_args().binary.resolve(strict=True)
    team_workspace_preserves_dirty_and_unowned_paths(binary)
    non_git_directory_preserves_identity_and_alias_exclusion(binary)
