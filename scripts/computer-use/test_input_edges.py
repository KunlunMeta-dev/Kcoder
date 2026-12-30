"""Exercise the patched pinned methods without delivering input to the desktop."""
import ast
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

from patch_input_edges import patch, TYPE, SHORTCUT, SCROLL


def exercise(service, inputs, case):
    namespace = {
        "uia": Mock(),
        "_KEY_ALIASES": {},
        "get_desktop": lambda: SimpleNamespace(scroll=lambda *args: None),
        "_desktop_point": lambda desktop, loc, *args, **kwargs: loc,
    }
    methods = [node for code in (service, inputs) for node in ast.walk(ast.parse(code))
               if isinstance(node, ast.FunctionDef)
               and node.name in ("_escape_text_for_sendkeys", "shortcut", "scroll_tool", "type")]
    for method in methods:
        method.decorator_list = []
    exec(compile(ast.Module(methods, type_ignores=[]), "worker", "exec",
                 flags=__import__("__future__").annotations.compiler_flag), namespace)
    send = namespace["uia"].SendKeys
    for chord, expected in [("ctrl++", "{ctrl}{OEM_PLUS}"), ("ctrl+c", "{ctrl}c"),
                            ("ctrl+shift++", "{ctrl}{shift}{OEM_PLUS}"), ("+", "{OEM_PLUS}")]:
        send.reset_mock()
        namespace["shortcut"](None, chord)
        case.assertEqual(send.call_count, 1)
        case.assertEqual(send.call_args.args[0], expected)
    send.reset_mock()
    with case.assertRaises(ValueError):
        namespace["shortcut"](None, "ctrl+")
    send.assert_not_called()
    case.assertEqual(namespace["scroll_tool"](wheel_times=3), "Scrolled vertical down by 3 wheel times.")
    case.assertIn("at (5,9)", namespace["scroll_tool"](loc=[5, 9]))
    obj = SimpleNamespace(_LONG_TEXT_PASTE_THRESHOLD=256)
    for text in ("", "\r"):
        send.reset_mock()
        namespace["type"](obj, loc=(5, 9), text=text, clear=False, press_enter=True)
        case.assertEqual([c.args[0] for c in send.call_args_list], ["{Enter}"])


class PinnedInputs(unittest.TestCase):
    def test_input_edges(self):
        service = '''def _escape_text_for_sendkeys(text):
    return text.strip("\\r")

class Desktop:
    def type(self, loc, text, clear, press_enter):
        if not clear:
            escaped_text = _escape_text_for_sendkeys(text)
''' + TYPE + '''
        if press_enter:
            uia.SendKeys("{Enter}")

    def shortcut(self, shortcut):
''' + SHORTCUT + '''
            else:
                sendkeys_str += "{" + key + "}"
        uia.SendKeys(sendkeys_str)
'''
        inputs = '''def scroll_tool(loc=None, type="vertical", direction="down", wheel_times=1):
        return (
            f"Scrolled {type} {direction} by {wheel_times} wheel times"
''' + SCROLL + '''
        )
'''
        results = patch(service, inputs)
        exercise(*results, self)
        with self.assertRaises(ValueError):
            patch(*results)


if __name__ == "__main__":
    if len(sys.argv) == 2 and not sys.argv[1].startswith("-"):
        worker = Path(sys.argv[1])
        exercise(*patch(*(worker.joinpath(p).read_text(encoding="utf-8")
                          for p in ("desktop/service.py", "tools/input.py"))), unittest.TestCase())
        print("Verified pinned Type, Shortcut and Scroll with isolated input stubs")
    else:
        unittest.main()
