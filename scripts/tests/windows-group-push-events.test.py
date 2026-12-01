"""Offline Linux integration tests for the actual Git notification boundary."""

import importlib.util
import json
import os
from pathlib import Path
import selectors
import shlex
import subprocess
import sys
import tempfile
import unittest


PROGRAM = Path(__file__).with_name("windows-group-push-events.py")
SPEC = importlib.util.spec_from_file_location("push_events", PROGRAM)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class PushEvents(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="kwt-event-contract-")
        self.root = Path(self.temporary.name)
        self.remote = self.root / "remote.git"
        self.repo = self.root / "claude"
        self.other = self.root / "other"
        self.state = self.root / "state"
        for name in ("outbox", "acks"):
            (self.state / name).mkdir(parents=True)
        self.git(self.root, "init", "--bare", str(self.remote))
        self.git(self.root, "clone", str(self.remote), str(self.repo))
        self.git(self.repo, "config", "user.email", "fixture@example.invalid")
        self.git(self.repo, "config", "user.name", "Fixture")
        self.git(self.repo, "checkout", "-b", "group-talk-windowstest")
        self.config = {"repository": str(self.repo), "branch": "group-talk-windowstest",
                       "stateRoot": str(self.state), "allowedOrigins": [str(self.remote)]}
        self.config_file = self.state / "config.json"
        self.config_file.write_text(json.dumps(self.config), encoding="utf-8")
        hook = self.repo / ".git/hooks/reference-transaction"
        hook.write_text("#!/bin/sh\n[ \"$1\" = committed ] || exit 0\nexec " +
                        shlex.join([sys.executable, str(PROGRAM), "hook", "--config", str(self.config_file)]) +
                        ' "$1"\n', encoding="utf-8")
        hook.chmod(0o755)

    def tearDown(self):
        self.temporary.cleanup()

    @staticmethod
    def git(cwd, *args, check=True):
        env = os.environ.copy()
        env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        return subprocess.run(["git", "-C", str(cwd), *args], check=check,
                              text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)

    def commit(self, title="source"):
        self.git(self.repo, "commit", "--allow-empty", "-m", title)
        return self.git(self.repo, "rev-parse", "HEAD").stdout.strip()

    def events(self):
        return sorted(path.stem for path in (self.state / "outbox").glob("*.json"))

    def start_stream(self, heartbeat_seconds=None):
        command = [sys.executable, str(PROGRAM), "stream", "--config", str(self.config_file)]
        if heartbeat_seconds is not None:
            command = [sys.executable, "-c", "import runpy,json,sys; "
                       "module=runpy.run_path(sys.argv[1]); "
                       "module['stream'](json.load(open(sys.argv[2])),float(sys.argv[3]))",
                       str(PROGRAM), str(self.config_file), str(heartbeat_seconds)]
        child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, bufsize=0)
        child.kwt_pending = b""
        self.addCleanup(lambda: child.poll() is None and child.kill())
        return child

    def read_frame(self, child):
        while b"\n" not in child.kwt_pending:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                self.assertTrue(selector.select(5), "event stream did not deliver")
            chunk = os.read(child.stdout.fileno(), 65536)
            self.assertTrue(chunk, "event stream closed before delivering a frame")
            child.kwt_pending += chunk
        line, child.kwt_pending = child.kwt_pending.split(b"\n", 1)
        return json.loads(line)

    def expect_ready(self, child):
        ready = self.read_frame(child)
        self.assertEqual("stream-ready", ready["kind"])
        self.assertEqual(str(self.repo), ready["repository"])
        self.assertEqual(child.pid, ready["pid"])
        return ready

    def test_only_successful_source_push_not_fetch_receipts_or_other_branches(self):
        source = self.commit()
        self.assertEqual([], self.events())  # Local commit is not publication.
        self.git(self.repo, "push", "origin", "group-talk-windowstest")
        self.assertEqual([source], self.events())
        self.git(self.repo, "push", "origin", "group-talk-windowstest")
        self.assertEqual([source], self.events())  # Up-to-date push is not a new event.
        self.commit("test(windows): " + source)
        self.git(self.repo, "push", "origin", "group-talk-windowstest")
        self.assertEqual([source], self.events())
        self.git(self.repo, "checkout", "-b", "unrelated")
        self.commit("other work")
        self.git(self.repo, "push", "origin", "unrelated")
        self.assertEqual([source], self.events())
        self.git(self.repo, "checkout", "group-talk-windowstest")
        self.git(self.root, "clone", "--branch", "group-talk-windowstest", str(self.remote), str(self.other))
        self.git(self.other, "config", "user.email", "fixture@example.invalid")
        self.git(self.other, "config", "user.name", "Fixture")
        self.git(self.other, "commit", "--allow-empty", "-m", "pushed elsewhere")
        self.git(self.other, "push", "origin", "group-talk-windowstest")
        self.git(self.repo, "fetch", "origin")
        self.assertEqual([source], self.events())  # Receipt/source fetched from another owner never wakes.
        self.commit("rejected non-fast-forward")
        result = self.git(self.repo, "push", "origin", "group-talk-windowstest", check=False)
        self.assertNotEqual(0, result.returncode)
        self.assertEqual([source], self.events())

    def test_stream_replays_unacknowledged_event_and_blocks_until_new_event(self):
        source = self.commit()
        self.git(self.repo, "push", "origin", "group-talk-windowstest")
        for attempt in range(2):
            with self.start_stream() as child:
                self.expect_ready(child)
                self.assertEqual(source, self.read_frame(child)["eventId"])
                if attempt:
                    child.stdin.write((json.dumps({"ack": source}) + "\n").encode())
                    child.stdin.flush()
                child.stdin.close()
                self.assertEqual(0, child.wait(timeout=5))
        with self.start_stream() as child:
            self.expect_ready(child)
            self.assertEqual(b"", child.kwt_pending)
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                self.assertFalse(selector.select(0.1), "acknowledged event was replayed")
            next_source = self.commit("next source")
            self.git(self.repo, "push", "origin", "group-talk-windowstest")
            self.assertEqual(next_source, self.read_frame(child)["eventId"])
            child.stdin.close()
            self.assertEqual(0, child.wait(timeout=5))

    def test_heartbeat_is_not_a_push_and_stdin_eof_releases_the_receiver_lease(self):
        with self.start_stream(0.05) as child:
            ready = self.expect_ready(child)
            frame = self.read_frame(child)
            self.assertEqual("stream-heartbeat", frame["kind"])
            self.assertEqual(ready["streamId"], frame["streamId"])
            self.assertEqual([], self.events())
            child.stdin.close()
            self.assertEqual(0, child.wait(timeout=5))
        with self.start_stream() as replacement:
            self.expect_ready(replacement)
            replacement.stdin.close()
            self.assertEqual(0, replacement.wait(timeout=5))

    def test_competing_receiver_cannot_take_an_active_stream_lease(self):
        with self.start_stream(0.05) as owner:
            self.expect_ready(owner)
            with self.start_stream() as competitor:
                self.assertNotEqual(0, competitor.wait(timeout=5))
                self.assertEqual(b"", competitor.stdout.read())
            self.assertEqual("stream-heartbeat", self.read_frame(owner)["kind"])
            owner.stdin.close()
            self.assertEqual(0, owner.wait(timeout=5))


if __name__ == "__main__":
    unittest.main(verbosity=2)
