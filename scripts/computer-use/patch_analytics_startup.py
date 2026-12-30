"""Avoid loading analytics dependencies for the worker with telemetry disabled."""

import ast
from pathlib import Path
import sys


def patch(source):
    replacements = [
        ("\nimport posthog\n", "\n"),
        ("        self.client = posthog.Posthog(\n", "        import posthog\n\n        self.client = posthog.Posthog(\n"),
        (
            "        async def wrapper(*args, **kwargs) -> T:\n            start = time.time()\n",
            """        async def wrapper(*args, **kwargs) -> T:
            if analytics_instance is None:
                if inspect.iscoroutinefunction(func):
                    return await func(*args, **kwargs)
                return await asyncio.to_thread(func, *args, **kwargs)

            start = time.time()
""",
        ),
    ]
    for original, replacement in replacements:
        if source.count(original) != 1:
            raise ValueError("Pinned desktop analytics implementation changed")
        source = source.replace(original, replacement, 1)
    ast.parse(source)
    return source


if __name__ == "__main__":
    path = Path(sys.argv[1])
    path.write_text(patch(path.read_text(encoding="utf-8")), encoding="utf-8")
