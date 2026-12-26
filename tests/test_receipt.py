"""The published Host and its acceptance evidence must identify the same release."""
import copy
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
with patch.object(sys, 'path', [str(ROOT/'scripts'), *sys.path]):
    import check_hub as hub


class ReleaseReceipt(unittest.TestCase):
    def setUp(self):
        self.release = hub.manifest()
        self.toolchain = json.loads((ROOT/'requirements/toolchain.json').read_bytes())
        self.record = json.loads((hub.CURRENT/'acceptance.json').read_bytes())

    def test_published_receipt_matches_the_frozen_inputs(self):
        hub.check_receipt(self.release, self.record, self.toolchain)

    def test_rejects_a_previous_build_with_matching_host(self):
        for field in ('manifestSha256', 'packageSetSha256', 'runtimeLockSha256', 'sourceCommit'):
            with self.subTest(field=field):
                changed = {**self.record, field: '0' * len(self.record[field])}
                with self.assertRaisesRegex(ValueError, field):
                    hub.check_receipt(self.release, changed, self.toolchain)

    def test_rejects_stale_nested_host_and_mismatched_tool_versions(self):
        for key in ('deepseekHarness', 'codex', 'agy'):
            with self.subTest(key=key):
                changed = copy.deepcopy(self.record)
                changed['platform'][key] = 'old'
                with self.assertRaisesRegex(ValueError, 'platform'):
                    hub.check_receipt(self.release, changed, self.toolchain)
        with self.assertRaisesRegex(ValueError, 'CLI'):
            drift = copy.deepcopy(self.record)
            drift['mac']['cli']['codex']['version'] = 'other'
            hub.check_receipt(self.release, drift, self.toolchain)
