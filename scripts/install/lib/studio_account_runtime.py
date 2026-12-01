"""Map authenticated principals to private, non-login Linux worker identities."""

import ctypes
import grp
import hashlib
import os
from pathlib import Path
import pwd
import shutil
import stat
import subprocess

from studio_account_files import AccountError, locked, trusted_directory, write_private_json


def worker_name(principal_id, instance_id):
    return "kcu_" + hashlib.sha256((instance_id + "\0" + principal_id).encode()).hexdigest()[:24]


def validate_binding(binding, principal_id):
    name = worker_name(principal_id, binding["instance"])
    account = pwd.getpwnam(name)
    home = Path(binding["home"])
    info = home.lstat()
    if account.pw_uid != binding["uid"] or account.pw_gid != binding["gid"] or account.pw_uid < 1000 or account.pw_gid == 0:
        raise AccountError("Worker identity does not match its local binding")
    if account.pw_dir != str(home) or not stat.S_ISDIR(info.st_mode) or info.st_uid != account.pw_uid:
        raise AccountError("Worker home does not match its account")
    return account


def available_worker_id():
    # An unmapped container UID can still own live processes in the host namespace.
    limits = {"UID_MIN": 1000, "UID_MAX": 60000, "GID_MIN": 1000, "GID_MAX": 60000}
    for line in Path("/etc/login.defs").read_text().splitlines():
        fields = line.partition("#")[0].split()
        if len(fields) == 2 and fields[0] in limits:
            limits[fields[0]] = int(fields[1])
    occupied = set()
    for status in Path("/proc").glob("[0-9]*/status"):
        try:
            record = status.read_bytes()
        except (FileNotFoundError, ProcessLookupError):
            continue
        for line in record.splitlines():
            key, _, values = line.partition(b":")
            if key in (b"Uid", b"Gid", b"Groups"):
                occupied.update(map(int, values.split()))
    for candidate in range(max(1000, limits["UID_MIN"], limits["GID_MIN"]),
                           min(limits["UID_MAX"], limits["GID_MAX"]) + 1):
        if candidate in occupied:
            continue
        try:
            pwd.getpwuid(candidate)
        except KeyError:
            try:
                grp.getgrgid(candidate)
            except KeyError:
                return candidate
    raise AccountError("No unused worker UID and GID are available in the configured range")


def ensure_binding(store, identity, homes_root=Path("/var/lib/kcoder-users")):
    homes = trusted_directory(homes_root)
    with locked(store.lock):
        data = store._load()
        current = next((item for item in data["accounts"] if item["id"] == identity["id"]), None)
        if not current or current["disabled"] or current["revision"] != identity["revision"]:
            raise AccountError("Account authorization has changed")
        binding = data["bindings"].get(identity["id"])
        if binding:
            validate_binding(binding, identity["id"])
            return binding
        name = worker_name(identity["id"], data["instance"])
        try:
            pwd.getpwnam(name)
        except KeyError:
            pass
        else:
            raise AccountError("Refusing to adopt an unregistered worker account")
        instance_homes = trusted_directory(homes / data["instance"])
        home = instance_homes / identity["id"]
        if os.path.lexists(home):
            raise AccountError("Worker directory already exists without a binding")
        # useradd owns the system database locks and rejects a concurrently claimed UID.
        while True:
            allocated_id = available_worker_id()
            created = subprocess.run(["/usr/sbin/useradd", "--uid", str(allocated_id),
                                      "--user-group", "--no-create-home", "--no-log-init",
                                      "--home-dir", str(home), "--shell", "/usr/sbin/nologin",
                                      "--password", "*", name],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if created.returncode != 4:
                created.check_returncode()
                break
            # Retry only a confirmed UID collision, never a policy rejection.
            try:
                pwd.getpwuid(allocated_id)
            except KeyError:
                created.check_returncode()
        account = pwd.getpwnam(name)
        try:
            if account.pw_uid != allocated_id or account.pw_gid != allocated_id:
                raise AccountError("Worker allocation did not reserve the selected UID and GID")
            for directory in [home, home / ".config", home / ".config/kcoder", home / "workspace", home / "tmp"]:
                directory.mkdir()
                os.chown(directory, account.pw_uid, account.pw_gid)
            settings = home / ".config/kcoder/settings.json"
            write_private_json(settings, {"providers": {}})
            os.chown(settings, account.pw_uid, account.pw_gid)
            binding = {"uid": account.pw_uid, "gid": account.pw_gid, "home": str(home), "instance": data["instance"]}
            validate_binding(binding, identity["id"])
            data["bindings"][identity["id"]] = binding
            write_private_json(store.path, data)
            return binding
        except Exception:
            # The new account has no usable password or SSH key and has not run any client code.
            if pwd.getpwnam(name).pw_uid == account.pw_uid:
                subprocess.run(["/usr/sbin/userdel", name], check=True,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if home.exists():
                    shutil.rmtree(home)
            raise


def trusted_runtime(path):
    runtime = Path(path).resolve(strict=True)
    for candidate in [runtime, *runtime.parents]:
        info = candidate.stat()
        if info.st_uid != 0:
            raise AccountError("Worker runtime is writable by an unprivileged user")
    if not runtime.is_file() or not os.access(runtime, os.X_OK):
        raise AccountError("Worker runtime is not executable")
    return str(runtime)


def drop_to_worker(binding, identity):
    account = validate_binding(binding, identity["id"])
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
        raise AccountError("Cannot disable privilege acquisition")
    os.setgroups([])
    os.setgid(account.pw_gid)
    os.setuid(account.pw_uid)
    if os.getuid() != account.pw_uid or os.geteuid() != account.pw_uid or os.getgroups():
        raise AccountError("Privilege drop did not complete")
    os.chdir(binding["home"])
    home = binding["home"]
    return {"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": home,
            "USER": account.pw_name, "LOGNAME": account.pw_name,
            "XDG_CONFIG_HOME": home + "/.config", "KCODER_CONFIG_DIR": home + "/.config/kcoder",
            "TMPDIR": home + "/tmp", "KCODER_ACCOUNT_PRINCIPAL_ID": identity["id"]}
