"""Launch only the pinned, adjacent Windows-MCP runtime; never install packages."""
import sys

# Defense in depth; bundled Python disables bytecode during encoding bootstrap.
sys.dont_write_bytecode = True

from pathlib import Path
import json
import os
import site


def _long_import_path(path):
    """Retain extended local paths when CPython expands python314._pth."""
    if (len(path.encode("utf-16-le", "surrogatepass")) >= 320
            and path[0].isascii() and path[0].isalpha() and path[1:3] == ":\\"):
        return "\\\\?\\" + path
    return path


def _init_windows_mime_types():
    """Use Python defaults and the Windows registry, without Unix MIME files."""
    import mimetypes

    # FastMCP registers Markdown on import. Under a verbatim Windows cwd,
    # probing /etc and /usr can stall even when all worker files are local.
    # On a first init, files=[] alone still prepends knownfiles in Python 3.14.
    mimetypes.knownfiles = []
    mimetypes.init()


def _prepare_mcp(server, input_stream, output_stream):
    """Build the pinned tool registry without entering the desktop lifespan."""
    server._build_mcp()
    if server.desktop is not None or server.watchdog is not None or server.analytics is not None:
        raise RuntimeError("Unexpected desktop state during MCP preparation")
    output_stream.write(b"KCODER_MCP_READY_V1\n")
    output_stream.flush()
    # The private host pipe is the only input. Do not accept MCP frames or
    # user commands here. Read only the activation line, never the next RPC.
    line = input_stream.readline(80)
    parts = line.removesuffix(b"\n").split(b" ")
    if (not line.endswith(b"\n") or len(parts) != 3 or parts[0] != b"KCODER_MCP_ACTIVATE_V1"
            or not all(field.isdigit() for field in parts[1:])
            or not 0 < int(parts[1]) <= 0x7fffffff or not 0 < int(parts[2]) <= 0xffffffff):
        raise SystemExit("Missing desktop activation")
    os.environ["KCODER_DESKTOP_INPUT_TAG"] = parts[1].decode("ascii")
    os.environ["KCODER_DESKTOP_RECOVERY_PID"] = parts[2].decode("ascii")


# comtypes initializes the importing thread; use the same COM model as UIA
# executor threads instead of creating an STA without a Windows message pump.
sys.coinit_flags = 0
if sys.platform == "win32":
    sys.path[:] = [_long_import_path(entry) for entry in sys.path]
    _init_windows_mime_types()
root = Path(__file__).resolve().parent
if sys.platform == "win32":
    root = Path(_long_import_path(str(root)))
site.addsitedir(str(root / "packages"))
sys.path.insert(0, str(root / "source" / "src"))
if sys.platform == "win32" and str(root).startswith("\\\\?\\"):
    # Under a verbatim prefix, GetFullPathName does not collapse pywin32's
    # win32com\..\win32comext. Use the sealed sibling directory directly.
    import win32com
    win32com.__path__.insert(1, str(root / "packages" / "win32comext"))
os.environ["ANONYMIZED_TELEMETRY"] = "false"
os.environ["WINDOWS_MCP_WATCHDOG"] = "false"
os.environ["PYTHONIOENCODING"] = "utf-8"
# comtypes creates/imports its generated package as soon as client is imported.
# Install an explicit per-worker package first; assigning client.gen_dir only
# afterwards is too late and leaves __init__.py inside immutable resources.
import tempfile
import types
from importlib.machinery import ModuleSpec
import comtypes

_comtypes_cache = tempfile.TemporaryDirectory(prefix="kcoder-comtypes-")
if Path(_comtypes_cache.name).resolve().is_relative_to(root):
    raise RuntimeError("Worker temporary directory must be outside bundled resources")
_generated = types.ModuleType("comtypes.gen")
_generated.__package__ = "comtypes.gen"
_generated.__path__ = [_comtypes_cache.name]
_generated.__spec__ = ModuleSpec("comtypes.gen", loader=None, is_package=True)
_generated.__spec__.submodule_search_locations = _generated.__path__
sys.modules["comtypes.gen"] = _generated
comtypes.gen = _generated
import comtypes.client
comtypes.client.gen_dir = _comtypes_cache.name
if sys.argv[1:] == ["--kcoder-runtime-check"]:
    import importlib.metadata
    import windows_mcp.__main__
    import pythoncom
    import win32api
    import comtypes
    import importlib.util
    assert importlib.util.find_spec("dxcam") is not None
    names = ["fastmcp", "pywin32", "comtypes", "dxcam", "thefuzz"]
    print(json.dumps({"python": sys.version.split()[0], "desktopProbe": "not_run", "dependencies": {
        name: importlib.metadata.version(name) for name in names
    }}))
else:
    import windows_mcp.__main__ as server
    # Desktop host has its own explicit policy; never inherit another client's
    # ~/.windows-mcp settings or allow callers to select a network transport.
    preparing = sys.argv[1:] == ["--kcoder-mcp-prewarm-v1"]
    if sys.argv[1:] and not preparing:
        raise SystemExit("KCoder desktop worker does not accept custom arguments")
    for name in list(os.environ):
        if name.startswith("WINDOWS_MCP_"):
            del os.environ[name]
    os.environ["WINDOWS_MCP_WATCHDOG"] = "false"
    if preparing:
        _prepare_mcp(server, sys.stdin.buffer, sys.stdout.buffer)
    server.main(args=["serve", "--transport", "stdio", "--config", str(root / "worker.toml"),
               "--tools", "Snapshot,Screenshot,DisplayInventory,App,Click,Type,Scroll,Move,Shortcut,WaitFor"])
