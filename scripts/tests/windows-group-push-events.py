"""Successful Git push -> durable outbox -> blocking SSH event stream.

This is installed only in the explicitly configured Claude checkout. It neither
polls Git nor needs GitHub Actions, a public webhook, or a copied GitHub token.
"""

import argparse
import ctypes
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import selectors
import subprocess
import sys
import tempfile
import uuid


SHA = re.compile(r"[0-9a-f]{40}\Z")


def atomic_create(path, value):
    """Publish complete bytes once, without replacing a retained receipt."""
    fd, temporary = tempfile.mkstemp(prefix=".event-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(value, output, separators=(",", ":"))
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        try:
            os.link(temporary, path)
        except FileExistsError:
            pass
    finally:
        os.unlink(temporary)


def git(config, *args):
    env = os.environ.copy()
    for key in ("GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"):
        env.pop(key, None)
    return subprocess.check_output(
        ["git", "-C", config["repository"], *args], env=env, text=True
    ).strip()


def record_push(config, phase, updates):
    if phase != "committed":
        return
    repository = Path(config["repository"]).resolve()
    if Path.cwd().resolve() != repository:
        return  # A common hooks directory can serve several unrelated worktrees.
    tracking = "refs/remotes/origin/" + config["branch"]
    for update in updates.splitlines():
        fields = update.split()
        if len(fields) != 3:
            continue
        _old, new, ref = fields
        if ref != tracking or not SHA.fullmatch(new) or new == "0" * 40:
            continue
        # Fetches also update tracking refs. The committed reflog must prove
        # that this exact ref transition was an acknowledged successful push.
        reflog = git(config, "reflog", "show", "-1", "--format=%H%x09%gs", tracking)
        if reflog != new + "\tupdate by push":
            continue
        origin = git(config, "remote", "get-url", "--push", "origin")
        if origin not in config["allowedOrigins"]:
            raise ValueError("Push origin differs from the installed event configuration")
        title = git(config, "show", "-s", "--format=%s", new)
        if title.startswith("test(windows):") and not git(config, "diff-tree", "--no-commit-id", "--name-only", "-r", new):
            continue
        tree = git(config, "rev-parse", new + "^{tree}")
        state = Path(config["stateRoot"])
        atomic_create(state / "outbox" / (new + ".json"), {
            "eventVersion": 1, "eventId": new, "commit": new, "tree": tree,
            "branch": config["branch"], "repository": str(repository),
            "kind": "claude-push",
            "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        })


def stream(config, heartbeat_seconds=15):
    state = Path(config["stateRoot"])
    with (state / "stream.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        libc = ctypes.CDLL(None, use_errno=True)
        fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
        if fd < 0:
            raise OSError(ctypes.get_errno(), "inotify_init1 failed")
        try:
            # Subscribe before reading the backlog, so a push cannot fall in
            # the gap between the initial drain and the blocking wait.
            watch = libc.inotify_add_watch(fd, os.fsencode(state / "outbox"), 0x100 | 0x80)
            if watch < 0:
                raise OSError(ctypes.get_errno(), "inotify_add_watch failed")
            sent = set()
            incoming = b""
            stream_id = uuid.uuid4().hex
            def control(kind):
                print(json.dumps({"streamVersion": 1, "kind": kind, "streamId": stream_id,
                                  "pid": os.getpid(), "branch": config["branch"],
                                  "repository": str(Path(config["repository"]).resolve())}), flush=True)

            with selectors.DefaultSelector() as selector:
                selector.register(fd, selectors.EVENT_READ)
                selector.register(sys.stdin.fileno(), selectors.EVENT_READ)
                control("stream-ready")
                drain = True
                while True:
                    if drain:
                        for path in sorted((state / "outbox").glob("*.json")):
                            event_id = path.stem
                            if event_id in sent or (state / "acks" / path.name).exists():
                                continue
                            print(path.read_text(encoding="utf-8").strip(), flush=True)
                            sent.add(event_id)
                        drain = False
                    activity = selector.select(heartbeat_seconds)
                    if not activity:
                        # Connection liveness only: no Git query or outbox scan.
                        control("stream-heartbeat")
                    for key, _mask in activity:
                        if key.fd == fd:
                            os.read(fd, 65536)
                            drain = True
                        else:
                            chunk = os.read(sys.stdin.fileno(), 65536)
                            if not chunk:
                                return
                            incoming += chunk
                            if len(incoming) > 65536:
                                raise ValueError("Oversized stream acknowledgement")
                            while b"\n" in incoming:
                                line, incoming = incoming.split(b"\n", 1)
                                event_id = json.loads(line)["ack"]
                                if not SHA.fullmatch(event_id) or event_id not in sent:
                                    raise ValueError("Invalid stream acknowledgement")
                                atomic_create(state / "acks" / (event_id + ".json"), {"ack": event_id})
        finally:
            os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["hook", "stream"])
    parser.add_argument("--config", required=True)
    parser.add_argument("phase", nargs="?")
    args = parser.parse_args()
    config = json.loads(Path(args.config).read_text(encoding="utf-8"))
    if not re.fullmatch(r"[A-Za-z0-9_/-]+", config["branch"]):
        raise ValueError("Invalid configured branch")
    if args.mode == "stream":
        stream(config)
    else:
        updates = sys.stdin.read(65537)
        if len(updates) > 65536:
            raise ValueError("Oversized reference transaction")
        record_push(config, args.phase, updates)


if __name__ == "__main__":
    main()
