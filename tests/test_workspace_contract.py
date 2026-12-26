"""Offline packages and the self-contained SSH probe must share one root contract."""
from pathlib import Path
import unittest

HUB = Path(__file__).resolve().parents[1]
PLUGINS = HUB / 'source/plugins'


class WorkspaceContract(unittest.TestCase):
    def test_published_adapters(self):
        canonical = (HUB / 'source/common/workspace.mjs').read_bytes()
        for package in ('desktop-projects', 'history-catalog/mac', 'history-catalog/web', 'workflows'):
            self.assertEqual((PLUGINS/package/'src/workspace.mjs').read_bytes(), canonical, package)
        probe = (HUB / 'scripts/dsh_f1/ordinary-usage.mjs').read_bytes()
        self.assertIn(canonical.split(b'// Return only')[0], probe)
        for role in ('mac', 'web'):
            self.assertEqual((PLUGINS/'usage-ledger'/role/'src/ordinary-usage.mjs').read_bytes(), probe)
