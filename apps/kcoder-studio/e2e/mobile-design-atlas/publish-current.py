"""Run over the authorized SSH connection; publish only the owned current-V3 atlas."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request

def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate_archive_members(members):
    seen = set()
    for entry in members:
        path = PurePosixPath(entry.name)
        require(not path.is_absolute() and ".." not in path.parts and entry.isfile(),
                "Archive members must be contained regular files")
        require(entry.name not in seen, "Archive members must have unique paths")
        seen.add(entry.name)


def main(argv):
    expected_hash, release_id, archive_path = argv
    require(re.fullmatch(r"[0-9a-f]{64}", expected_hash), "Atlas validation failed at check 15")
    require(re.fullmatch(r"[0-9]{8}-[0-9]{6}", release_id), "Atlas validation failed at check 16")
    archive = Path(archive_path)
    require(archive == Path("/opt/kcoder-design-atlas-v1") / ("current-v3-" + release_id + ".tar.gz"), "Atlas validation failed at check 18")
    require(hashlib.sha256(archive.read_bytes()).hexdigest() == expected_hash, "Atlas validation failed at check 19")
    release = Path("/var/www/kcoder-review") / ("mobile-design-atlas-current-v3-" + release_id)
    require(not release.exists(), "Atlas validation failed at check 21")
    release.mkdir(mode=0o755)
    with tarfile.open(archive) as bundle:
        validate_archive_members(bundle.getmembers())
        bundle.extractall(release)
    for path in release.rglob("*"):
        os.chmod(path, 0o755 if path.is_dir() else 0o644)
    catalog = json.loads((release / "catalog.json").read_text())
    require(catalog["v3Only"] and catalog["edition"] == "05", "Atlas validation failed at check 31")
    for state in catalog["states"]:
        require(state["transition"]["from"] and state["transition"]["trigger"]["steps"] and state["transition"]["next"], "Atlas validation failed at check 33")
        require(state["version"] == "V3" and state["freshness"] == "本次组件采样", "Atlas validation failed at check 34")(state["rendererTreeSha256"] == catalog["rendererTreeSha256"], "Atlas validation failed at check 35")
        for variant in state["variants"]:
            require(variant["source"].startswith("current-fixture/App.tsx?"), "Atlas validation failed at check 37")
            require(hashlib.sha256((release / variant["image"]).read_bytes()).hexdigest() == variant["sha256"], "Atlas validation failed at check 38")
    unit = Path("/etc/systemd/system/kcoder-design-atlas-v1.service")
    require(unit.is_file() and "/opt/kcoder-design-atlas-v1/atlas-server" in unit.read_text(), "Atlas validation failed at check 40")
    drop_dir = Path(str(unit) + ".d")
    require((drop_dir / "02-content.conf").is_file(), "Atlas validation failed at check 42")
    drop = drop_dir / "90-current-content.conf"
    previous = drop.read_bytes() if drop.exists() else None
    staged = drop_dir / ".90-current-content.conf.tmp"
    require(not staged.exists(), "Atlas validation failed at check 46")
    staged.write_text("[Service]\nExecStart=\nExecStart=/opt/kcoder-design-atlas-v1/atlas-server -root " + str(release)
                    + " -config /etc/kcoder-design-atlas-v1/auth.json -listen 127.0.0.1:18673\n")
    os.chmod(staged, 0o644)
    os.replace(staged, drop)
    try:
        subprocess.run(["systemctl", "daemon-reload"], check=True)
        subprocess.run(["systemctl", "restart", "kcoder-design-atlas-v1.service"], check=True)
        for _ in range(30):
            try:
                with urllib.request.urlopen("http://127.0.0.1:18673/fixtures/mobile-design-atlas-v1/login", timeout=2) as response:
                    require(response.status == 200, "Atlas validation failed at check 57")
                break
            except (urllib.error.URLError, OSError):
                time.sleep(0.1)
        else:
            raise RuntimeError("Owned atlas did not become healthy")
        try:
            urllib.request.urlopen("http://127.0.0.1:18673/fixtures/mobile-design-atlas-v1/catalog.json", timeout=2)
            raise RuntimeError("Public catalog must require a session")
        except urllib.error.HTTPError as error:
            require(error.code == 401, "Atlas validation failed at check 67")
        print(json.dumps({"edition": catalog["edition"], "v3Only": True, "states": len(catalog["states"]), "pngs": catalog["imageCount"],
                          "sourceTreeSha256": catalog["rendererTreeSha256"], "release": str(release)}))
    except Exception:
        if previous is None:
            drop.unlink(missing_ok=True)
        else:
            staged.write_bytes(previous)
            os.chmod(staged, 0o644)
            os.replace(staged, drop)
        subprocess.run(["systemctl", "daemon-reload"], check=True)
        subprocess.run(["systemctl", "restart", "kcoder-design-atlas-v1.service"], check=True)
        raise


if __name__ == "__main__":
    main(sys.argv[1:])
