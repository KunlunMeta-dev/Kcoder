import unittest
from collections import Counter
from pathlib import Path
import tomllib

from full_matrix_shard import SHARDS, command_for, shard_for


class FullMatrixShardTests(unittest.TestCase):
    def test_every_full_suite_is_requested_exactly_once(self):
        with (Path(__file__).resolve().parents[2] / "tests/matrix.toml").open("rb") as source:
            matrix = tomllib.load(source)
        expected = [suite["id"] for suite in matrix["suite"] if "full" in suite["tiers"]]
        requested = []
        for shard in SHARDS:
            command = command_for(matrix, shard)
            ids = [command[i + 1] for i, flag in enumerate(command) if flag == "--suite"]
            self.assertTrue(ids)
            self.assertEqual(ids, [suite for suite in expected if shard_for(suite) == shard])
            requested.extend(ids)
        self.assertEqual(Counter(requested), Counter(expected))

    def test_release_build_and_its_install_check_share_a_job(self):
        self.assertEqual(shard_for("installed-cli"), shard_for("build-release-cli"))
        self.assertEqual(shard_for("studio-desktop-package-contract"), shard_for("studio-desktop-package-build"))
        self.assertEqual(shard_for("studio-model-stream-stdio"), shard_for("studio-manual-model-stream-reconnect"))
