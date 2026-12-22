"""Test the packaged activation gate without importing Windows-only components."""
import ast
import io
import os
from pathlib import Path
import types
import unittest
from unittest.mock import Mock, patch


def prepare_function(name="_prepare_mcp"):
    path = Path(__file__).with_name("launch.py")
    module = ast.parse(path.read_text(encoding="utf-8"))
    gate, = (node for node in module.body
             if isinstance(node, ast.FunctionDef) and node.name == name)
    namespace = {"os": os}
    exec(compile(ast.Module(body=[gate], type_ignores=[]), str(path), "exec"), namespace)
    return namespace[gate.name]


class DesktopPrewarmTest(unittest.TestCase):
    def test_long_local_import_paths_keep_unicode_and_one_prefix(self):
        extend = prepare_function("_long_import_path")
        path = "C:\\" + "客户 研发资料\\" * 50 + "DLLs"
        self.assertEqual(extend(path), "\\\\?\\" + path)
        for original in (extend(path), "C:\\短目录", "", r"\\server\share", "相对目录" * 60):
            self.assertEqual(extend(original), original)

    def test_windows_mime_init_does_not_probe_drive_relative_paths(self):
        initialize = prepare_function("_init_windows_mime_types")
        import mimetypes
        with patch.dict(vars(mimetypes), _db=None, inited=False,
                        knownfiles=["/etc/mime.types", "/usr/local/etc/mime.types"]), \
             patch("os.path.isfile", side_effect=AssertionError("unexpected file probe")), \
             patch.object(mimetypes.MimeTypes, "read_windows_registry") as registry:
            initialize()
            registry.assert_called_once()
            mimetypes.add_type("text/markdown", ".md")
            self.assertEqual(mimetypes.guess_type("image.png")[0], "image/png")
            self.assertEqual(mimetypes.guess_type("notes.md")[0], "text/markdown")

    def setUp(self):
        self.server = types.SimpleNamespace(desktop=None, watchdog=None, analytics=None,
                                            _build_mcp=Mock(), main=Mock())
        self.ready = io.BytesIO()
        self.prepare = prepare_function()

    def test_activation_leaves_the_next_mcp_frame_for_the_authorized_host(self):
        command = b'{"method":"initialize"}\n'
        data = io.BytesIO(b'KCODER_MCP_ACTIVATE_V1 100 200\n' + command)
        with patch.dict(os.environ, {}, clear=True):
            self.prepare(self.server, data, self.ready)
            self.assertEqual(os.environ["KCODER_DESKTOP_INPUT_TAG"], "100")
            self.assertEqual(os.environ["KCODER_DESKTOP_RECOVERY_PID"], "200")
        self.server._build_mcp.assert_called_once_with()
        self.server.main.assert_not_called()
        self.assertEqual(self.ready.getvalue(), b"KCODER_MCP_READY_V1\n")
        self.assertEqual(data.read(), command)

    def test_unactivated_interpreter_never_accepts_mcp_commands(self):
        for frame in [b'', b'{"method":"tools/call"}\n', b'KCODER_MCP_ACTIVATE_V1 3 2',
                      b'KCODER_MCP_ACTIVATE_V1 0 20\n', b'KCODER_MCP_ACTIVATE_V1 +2 20\n',
                      b'KCODER_MCP_ACTIVATE_V1 2147483648 20\n',
                      b'KCODER_MCP_ACTIVATE_V1 2 4294967296\n', b'X' * 300]:
            with self.subTest(frame=frame), patch.dict(os.environ, {}, clear=True):
                with self.assertRaises(SystemExit):
                    self.prepare(self.server, io.BytesIO(frame), self.ready)
                self.assertNotIn("KCODER_DESKTOP_INPUT_TAG", os.environ)
                self.assertNotIn("KCODER_DESKTOP_RECOVERY_PID", os.environ)
        self.server.main.assert_not_called()

    def test_unexpected_lifespan_is_not_advertised_as_ready(self):
        for name in ["desktop", "watchdog", "analytics"]:
            with self.subTest(name=name), patch.object(self.server, name, object()):
                with self.assertRaises(RuntimeError):
                    self.prepare(self.server, io.BytesIO(), self.ready)
                self.assertEqual(self.ready.getvalue(), b"")
