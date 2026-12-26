"""Adapt input behavior in the pinned desktop service and scroll tool."""
import ast
from pathlib import Path
import sys


TYPE = '            uia.SendKeys(escaped_text, interval=0.04, waitTime=0.05)'
SHORTCUT = '''        keys = shortcut.split("+")
        sendkeys_str = ""
        for key in keys:
            key = key.strip()
            if len(key) == 1:
                sendkeys_str += key'''
KEYS = '''        shortcut = shortcut.strip()
        # A trailing plus is a key, not two empty parts. Use the native key
        # name because this UIA version treats bare "+" as Unicode text.
        if shortcut == "+":
            keys = ["+"]
        elif shortcut.endswith("++"):
            keys = shortcut[:-2].split("+") + ["+"]
        else:
            keys = shortcut.split("+")
        sendkeys_str = ""
        for key in keys:
            key = key.strip()
            if not key:
                raise ValueError("Empty shortcut key. Use Ctrl++ for the plus key.")
            if key == "+":
                sendkeys_str += "{OEM_PLUS}"
            elif len(key) == 1:
                sendkeys_str += _escape_text_for_sendkeys(key)'''
SCROLL = '''            + f" at ({loc[0]},{loc[1]})."
            if loc
            else ""'''


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise ValueError("Pinned input implementation changed or patch already applied")
    return source.replace(old, new)


def patch(service, inputs):
    service = replace_once(service, TYPE, '            if escaped_text:\n    ' + TYPE)
    service = replace_once(service, SHORTCUT, KEYS)
    inputs = replace_once(inputs, SCROLL, '            + (f" at ({loc[0]},{loc[1]})." if loc else ".")')
    ast.parse(service)
    ast.parse(inputs)
    return service, inputs


if __name__ == "__main__":
    root = Path(sys.argv[1])
    paths = (root / "desktop/service.py", root / "tools/input.py")
    results = patch(*(path.read_text(encoding="utf-8") for path in paths))
    for path, code in zip(paths, results):
        path.write_text(code, encoding="utf-8")
