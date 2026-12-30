"""Native target lifecycle with isolated UNIX identity and committed artifacts."""
import argparse
import hashlib
import json
import os
from contextlib import contextmanager
from pathlib import Path
import runpy
import select
import shutil
import subprocess
import tempfile
import time

helpers = runpy.run_path(str(Path(__file__).with_name("team_workspace_contend.py")))
git = helpers["git"]


def digest(value):
    return hashlib.sha256(json.dumps(value, separators=(",", ":")).encode()).hexdigest()


def read(child):
    assert select.select([child.stdout], [], [], 12)[0], "target timeout"
    data = child.stdout.readline(16385)
    assert data.endswith(b"\n") and len(data) <= 16384, "missing target receipt"
    return json.loads(data)


def fixture(root):
    repo = root / "repository"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.name", "Test")
    git(repo, "config", "user.email", "test@example.invalid")
    leaf = repo / "report"
    leaf.write_text("private local content")
    git(repo, "add", "report")
    git(repo, "commit", "-qm", "base")
    base = git(repo, "rev-parse", "HEAD")
    leaf.write_text("approved output")
    git(repo, "commit", "-qam", "new")
    head = git(repo, "rev-parse", "HEAD")
    tree = git(repo, "rev-parse", "HEAD^{tree}")
    return repo, dict(version=1, workerId="target-a", epoch=1, expiresAt=int(time.time())+1800,
                      workspace=str(repo), repositoryId="test-one", baseCommit=base, commit=head,
                      tree=tree, parents=[base])


def run(binary):
    with tempfile.TemporaryDirectory(prefix="worker-private-") as folder:
        root = Path(folder)
        repo, grant = fixture(root)
        profile=root/"profile"
        profile.mkdir(mode=0o700)
        permit_file = profile / "team-worker-grant-v1.json"

        def approve(**changes):
            permit_file.write_text(json.dumps({**grant, **changes}))
            permit_file.chmod(0o600)

        def invoke():
            return subprocess.Popen([binary, "--internal-team-worker-v1", "--cwd", str(repo)], cwd=repo,
                                    env=helpers["environment"](profile), stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

        def closed():
            with invoke() as child:
                data = child.communicate(b"",timeout=10)[0]
                assert child.returncode != 0 and not data

        original = digest(["test-one", grant["baseCommit"], grant["commit"], grant["tree"],grant["parents"]])
        binding = "a"*64
        permit = "c"*64
        edges = [[1], []]
        scoped = dict(permit=permit,planHash=digest(edges))

        @contextmanager
        def target(expected="ready"):
            with invoke() as child:
                try:
                    hello = read(child)
                    assert hello["workerId"] == grant["workerId"] and hello["platform"] == "linux"
                    assert hello["artifact"] == original and hello["status"] == expected
                    assert hello["version"]==1 and hello["slots"]==1 and hello["heartbeatMs"]==15000
                    assert str(repo) not in str(hello) and "private" not in str(hello)
                    def send(action, code=None, **params):
                        row=dict(action=action,binding=binding,registration=1)
                        row.update(params)
                        child.stdin.write(json.dumps(row).encode()+b"\n")
                        child.stdin.flush()
                        response=read(child)
                        if code:
                            assert response==dict(error=code),response
                            return
                        assert "ok" in response and response["ok"]["binding"]==row["binding"], response
                        assert response["ok"]["registration"]==row["registration"]
                        return response["ok"]
                    yield send,hello
                finally:
                    child.stdin.close()
                    assert child.wait(timeout=10)==0

        closed()
        approve(expiresAt=1)
        closed()
        approve(workspace=str(root))
        closed()
        approve()
        permit_file.chmod(0o644)
        closed()
        approve()
        with target() as (send,hello):
            assert hello["available"]==1
            send("register","PILOT_ENVELOPE",account="another")
            send("register","PILOT_ENVELOPE",command="ignored")
            send("register","PILOT_ENVELOPE",workspace=str(root))
            assert send("inspect")["state"]=="absent"
            send("register")
            assert (profile/"team-worker-state-v1.json").stat().st_mode & 0o077 == 0
            send("claim","PILOT_HEARTBEAT")
            send("heartbeat")
            assert send("claim")["starts"]==0
            send("register","PILOT_CAPACITY",registration=2,binding="b"*64)
            assert send("arm",**scoped)["state"]=="armed"
        with target() as (send,hello):
            assert hello["available"]==0
            send("execute","PILOT_HEARTBEAT",edges=edges,**scoped)
            send("heartbeat")
            send("execute","PILOT_STALE",edges=edges,planHash=digest(edges),permit="b"*64)
            (repo / "local").write_text("private edit")
            send("execute","PILOT_ARTIFACT",edges=edges,**scoped)
            assert send("inspect")["starts"]==0
        with target("changed") as (send,hello):
            assert send("inspect")["state"]=="armed"
            send("heartbeat","PILOT_ARTIFACT")
        (repo/"local").unlink()
        # A byte-identical checkout at the old pathname is not the same
        # authorized receiver. Old receipts must still be inspectable.
        previous=root/"prior"
        repo.rename(previous)
        shutil.copytree(previous,repo)
        with target("changed") as (send,_):
            assert send("inspect")["state"]=="armed"
            send("heartbeat","PILOT_ARTIFACT")
        repo.rename(root/"duplicate")
        previous.rename(repo)
        with target() as (send,hello):
            send("heartbeat")
            first=send("execute",edges=edges,**scoped)
            assert first["result"]==dict(order=[1,0],actual=3,artifact=original)
            assert first["starts"]==1 and first["state"]=="completed"
            assert send("execute",edges=edges,**scoped)==first
        with target() as (send,_):
            assert send("inspect")==first
            assert send("report")["state"]=="reported"
            released=send("release")
            assert released["released"] and released==send("release")
            assert released["starts"]==1
        with target() as (send,hello):
            assert hello["available"]==1
            second=dict(binding="b"*64,registration=2)
            send("register",**second)
            send("heartbeat","PILOT_STALE")
            send("heartbeat",**second)
            send("claim",**second)
            assert send("stop",**second)["starts"]==0
            assert send("release",**second)["released"]
            assert send("inspect")==released
            approve(expiresAt=1)
            send("inspect","PILOT_REVOKED")
        assert git(repo,"status","--porcelain")==""
        print(json.dumps(dict(authorizedStarts=1,receiptSurvivesRestart=True,changedRejected=True,
                              supersededBlocked=True,releaseOnce=True,permissionsRevoked=True)))


if __name__=="__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary",type=Path)
    run(parser.parse_args().binary.resolve(strict=True))
