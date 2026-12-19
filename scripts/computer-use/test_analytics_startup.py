import types
import unittest

from patch_analytics_startup import patch


SOURCE = """
import asyncio
import inspect
import posthog
from typing import TypeVar
from functools import wraps

T = TypeVar('T')

class PostHogAnalytics:
    def __init__(self):
        self.client = posthog.Posthog(
            'fixture',
        )

def with_analytics(analytics_instance, tool_name):
    def decorator(func):
        @wraps(func)
        async def wrapper(*args, **kwargs) -> T:
            start = time.time()
            raise AssertionError('disabled calls must skip the telemetry path')
        return wrapper
    return decorator
"""


class AnalyticsStartupTests(unittest.IsolatedAsyncioTestCase):
    async def test_disabled_wrappers_need_no_posthog_import_and_preserve_execution(self):
        imports = []

        def tracked_import(name, *args, **kwargs):
            if name == "posthog":
                imports.append(name)
                return types.SimpleNamespace(Posthog=lambda key: key)
            return __import__(name, *args, **kwargs)

        namespace = {"__builtins__": {**vars(__import__("builtins")), "__import__": tracked_import}}
        exec(patch(SOURCE), namespace)
        wrap = namespace["with_analytics"](None, "fixture")

        async def asynchronous(value):
            return value + 1

        def synchronous(value):
            return value * 2

        self.assertEqual(await wrap(asynchronous)(3), 4)
        self.assertEqual(await wrap(synchronous)(3), 6)
        self.assertEqual(imports, [])
        self.assertEqual(namespace["PostHogAnalytics"]().client, "fixture")
        self.assertEqual(imports, ["posthog"])

    def test_rejects_changed_upstream_source(self):
        with self.assertRaisesRegex(ValueError, "Pinned desktop analytics implementation changed"):
            patch(SOURCE.replace("import posthog", "import analytics_provider"))
