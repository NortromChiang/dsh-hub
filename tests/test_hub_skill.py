"""Exercise skill publication against a disposable home, never the live skill."""
from copy import deepcopy
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'scripts'))
import hub_skill as skill


class SkillTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        base = Path(temporary.name).resolve()
        self.home = base/'home'
        self.target = self.home/'.agents/skills/dsh-hub'
        self.root = base/'hub'
        self.background = self.target/'references/README.md'
        self.body = self.target/'SKILL.md'
        for name in ('README.md', 'AGENTS.md', 'CONTRIBUTING.md', skill.TEMPLATE, 'scripts/dsh_guard/README.md'):
            dst = self.root/name
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(skill.ROOT/name, dst)
        for p in (patch.dict(os.environ, HOME=str(self.home)), patch.object(skill, 'ROOT', self.root)):
            p.start()
            self.addCleanup(p.stop)

    def test_missing_read_only_then_sync_and_noop(self):
        with self.assertRaisesRegex(RuntimeError, 'references/README.md, SKILL.md'):
            skill.check()
        self.assertFalse(self.home.exists())
        skill.check(sync=True)
        self.assertEqual(self.background.read_bytes(), (self.root/'README.md').read_bytes())
        self.assertIn(str(self.root/'README.md'), self.body.read_text())
        self.assertNotIn('{{HUB}}', self.body.read_text())
        self.assertEqual(self.body.stat().st_mode & 0o777, 0o600)
        with patch.object(skill, 'replace', side_effect=AssertionError):
            skill.check(sync=True)
            skill.check()

    def test_independent_drift_never_repaired_by_check(self):
        skill.check(sync=True)
        for path in (self.body, self.background):
            with self.subTest(file=path.name):
                good = path.read_bytes()
                path.write_bytes(b'local change')
                with self.assertRaisesRegex(RuntimeError, path.name):
                    skill.check()
                self.assertEqual(path.read_bytes(), b'local change')
                skill.check(sync=True)
                self.assertEqual(path.read_bytes(), good)

    def test_matching_copies_still_reject_stale_versions_on_either_role(self):
        skill.check(sync=True)
        original = skill.manifest()
        for role, rows in original['profiles'].items():
            for name in rows:
                with self.subTest(role=role, package=name):
                    changed = deepcopy(original)
                    changed['profiles'][role][name]['version'] += '.1'
                    with patch.object(skill, 'manifest', return_value=changed):
                        with self.assertRaisesRegex(RuntimeError, 'index differs'):
                            skill.check(sync=True)
        skill.check()

    def test_extra_unlisted_packages_block_sync(self):
        for role in ('mac', 'linux'):
            release = deepcopy(skill.manifest())
            release['profiles'][role]['@test/unlisted'] = {'version': '1.0.0'}
            with self.assertRaisesRegex(RuntimeError, 'membership'):
                skill.expected_files(release)

    def test_missing_link_and_stale_command_block_sync(self):
        source = self.root/'README.md'
        source.write_text(source.read_text().replace('`/workflow`', '`/old-command`'))
        with self.assertRaisesRegex(RuntimeError, 'workflow command'):
            skill.check(sync=True)
        source.write_text(source.read_text().replace('`/old-command`', '`/workflow`'))
        (self.root/'AGENTS.md').unlink()
        with self.assertRaisesRegex(RuntimeError, 'Broken repository link'):
            skill.check(sync=True)
        self.assertFalse(self.home.exists())

    def test_shared_links_rejected_before_either_write(self):
        skill.check(sync=True)
        self.background.write_text('keep')
        self.body.unlink()
        self.body.symlink_to(self.root/'README.md')
        with self.assertRaisesRegex(RuntimeError, 'linked'):
            skill.check(sync=True)
        self.assertEqual(self.background.read_text(), 'keep')
        self.assertTrue(self.body.is_symlink())

    def test_failed_second_write_restores_previous_snapshot(self):
        skill.check(sync=True)
        self.body.write_text('previous rules')
        self.background.write_text('previous snapshot')
        real = skill.replace

        def fail_body(path, data):
            if path == self.body:
                raise OSError('simulated second write failure')
            real(path, data)

        with patch.object(skill, 'replace', side_effect=fail_body):
            with self.assertRaisesRegex(OSError, 'second write'):
                skill.check(sync=True)
        self.assertEqual(self.body.read_text(), 'previous rules')
        self.assertEqual(self.background.read_text(), 'previous snapshot')
