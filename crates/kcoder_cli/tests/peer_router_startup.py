#!/usr/bin/env python3
"""Run KCODER_CLI=/absolute/path/to/kcoder python3 -I -B peer_router_startup.py.

Use only a disposable local profile. Verify negotiation and a resident thread's
tool catalog, without starting a turn, sending a message or invoking a model.
"""
import argparse
import base64
import fcntl
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import time


CAPABILITIES = (
    "crossSessionDiscoveryV1", "crossSessionMessagesV1", "peerAgentMessagesV1",
    "agentMessageRouterPrivateV1", "sessionReadV1",
)
TOOLS = ("ListSessions", "ReadSession", "SendSessionMessage", "GetSessionMessageReceipt")


def environment(root):
    profile = root / "profile"
    profile.mkdir(mode=0o700)
    # A resident thread needs a declared provider. There is no turn/start and
    # no discovery, credentials or external endpoint.
    settings = {
        "active_provider": "offline", "credential_store": "file", "max_retries": 0,
        "auto_memory_enabled": False, "auto_tool_memory_enabled": False,
        "session_memory": {"enabled": False},
        "cross_session_messages": {"enabled": True, "wake_idle": True},
        "providers": {"offline": {
            "api_format": "openai_chat_completions", "authentication": {"mode": "none"},
            "endpoint": "http://127.0.0.1:1/v1", "default_model": "fixture",
            "no_proxy": True, "discover_models": False, "context_window_tokens": 128000,
            "max_output_tokens": 1024, "output_headroom_tokens": 1024,
            "capabilities": {"text": True, "tools": True, "reasoning": False},
        }},
    }
    (profile / "settings.json").write_text(json.dumps(settings), encoding="utf-8")
    launch = base64.urlsafe_b64encode(b'{"version":1,"mode":"localOs"}').decode().rstrip("=")
    return {
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(root), "TMPDIR": str(root),
        "XDG_CONFIG_HOME": str(root), "XDG_CACHE_HOME": str(root), "XDG_DATA_HOME": str(root),
        "KCODER_HOME": str(profile), "KCODER_CONFIG_DIR": str(profile),
        "KCODER_PRIVATE_RETENTION_PARENT_V1": "v1." + launch,
    }


def request(child, ident, method, params):
    frame = {"jsonrpc": "2.0", "id": ident, "method": method, "params": params}
    child.stdin.write(json.dumps(frame).encode() + b"\n")
    child.stdin.flush()


def response(child, ident):
    deadline = time.monotonic() + 30
    buf = b""
    while time.monotonic() < deadline:
        if not select.select([child.stdout], [], [], max(0, deadline - time.monotonic()))[0]:
            break
        chunk = os.read(child.stdout.fileno(), 65536)
        if not chunk:
            raise RuntimeError("child-exited")
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            message = json.loads(line)
            if message.get("id") == ident and "method" not in message:
                if "error" in message:
                    raise RuntimeError("rpc-failed-" + str(ident))
                return message["result"]
        if len(buf) > 2 * 1024 * 1024:
            raise RuntimeError("oversized")
    raise RuntimeError("timeout-" + str(ident))


def stop(child):
    child.stdin.close()
    try:
        code = child.wait(timeout=8)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
        raise RuntimeError("shutdown-timeout") from None
    finally:
        child.stdout.close()
    if code:
        raise RuntimeError("shutdown-failed")


def probe(cli, root, env, scenario, duration):
    router = root / "profile" / "peer-router-v1"
    header = router / "router-owner.json"
    lock = None
    observed = None
    result = {"case": scenario, "pass": False}
    try:
        if duration:
            # Stamp only the test header's access time. The delay must start
            # when the backend probes an existing router, not at exec time.
            os.utime(header, ns=(1_000_000_000, header.stat().st_mtime_ns))
            stamp = header.stat().st_atime_ns
            lock = (router / "router.lock").open("r+b")
            fcntl.flock(lock, fcntl.LOCK_SH if scenario == "shared" else fcntl.LOCK_EX)
        start = time.monotonic()
        child = subprocess.Popen(
            [str(cli), "app-server"], cwd=root / "workspace", env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            close_fds=True,
        )
        try:
            request(child, 1, "initialize", {
                "protocolVersion": "2026-07-27", "clientInfo": {"name": "owned-peer-test", "version": "1"},
                "capabilities": {"experimental": dict.fromkeys(CAPABILITIES, True)},
            })
            if lock:
                while time.monotonic() - start < 30 and child.poll() is None:
                    if header.stat().st_atime_ns != stamp:
                        observed = time.monotonic()
                        break
                    if select.select([child.stdout], [], [], 0.001)[0]:
                        break
                if observed is not None:
                    time.sleep(duration / 1000)
                    result["held_ms"] = round((time.monotonic() - observed) * 1000)
                else:
                    result["unverified"] = "router-read-not-observed"
                lock.close()
            initialized = response(child, 1)
            result["initialize_ms"] = round((time.monotonic() - start) * 1000)
            caps = initialized["capabilities"]["experimental"]
            result["capabilities"] = {name: caps.get(name) is True for name in CAPABILITIES}
            request(child, 2, "thread/start", {})
            thread = response(child, 2)["thread"]["id"]
            request(child, 3, "tools/catalog", {"threadId": thread})
            catalog = response(child, 3)
            names = {tool["name"] for tool in catalog["tools"]}
            result["tools"] = {name: name in names for name in TOOLS}
            result["pass"] = (not duration or observed is not None) and all(
                result["capabilities"].values()) and all(result["tools"].values())
        finally:
            stop(child)
    finally:
        if lock:
            lock.close()
    print(json.dumps(result, sort_keys=True), flush=True)
    return result["pass"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hold-ms", type=int, default=240, choices=range(180, 301), metavar="180..300")
    args = parser.parse_args()
    cli = Path(os.environ.get("KCODER_CLI", ""))
    if not cli.is_absolute() or not cli.is_file() or not os.access(cli, os.X_OK):
        parser.error("Set KCODER_CLI to an absolute executable path")
    with tempfile.TemporaryDirectory(prefix="kcoder-peer-probe-") as temp:
        root = Path(temp).resolve()
        (root / "workspace").mkdir(mode=0o700)
        env = environment(root)
        if not probe(cli, root, env, "seed", 0):
            return 1
        shared = probe(cli, root, env, "shared", args.hold_ms)
        writer = probe(cli, root, env, "writer", args.hold_ms)
        clean = probe(cli, root, env, "after-release", 0)
        return 0 if shared and writer and clean else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, RuntimeError) as exc:
        print(json.dumps({"pass": False, "failure": str(exc) if type(exc) is RuntimeError else type(exc).__name__}))
        sys.exit(2)
