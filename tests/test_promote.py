"""Use synthetic package bytes and actual Darwin directory exchanges."""
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'scripts'))
import promote as p


@unittest.skipUnless(sys.platform == 'darwin', 'Mac release directory exchange')
class RestorePinnedPackages(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.release, self.out = self.root/'release', self.root/'build'
        self.latest = self.release/'latest'
        self.release.mkdir()
        self.out.mkdir()
        seen = set()
        for packages in p.active_releases.manifest()['profiles'].values():
            for name, row in packages.items():
                if row['file'] in seen:
                    continue
                seen.add(row['file'])
                meta = dict(name=name, version=row['version'], engines={'dsh':p.build.HOST})
                buf = json.dumps(meta).encode()
                item = tarfile.TarInfo('package/package.json')
                item.size = len(buf)
                with tarfile.open(self.out/row['file'], 'w:gz') as tg:
                    tg.addfile(item, io.BytesIO(buf))
        self.metadata = p.build.inventory(self.out)
        self.full = dict(self.metadata, sourceCommit='0'*40)
        self.package = next(self.out.glob('*.tgz')).name
        for path, obj in [(self.release,self.full), (self.out,self.metadata)]:
            (path/'manifest.json').write_text(json.dumps(obj, indent=2, sort_keys=True)+'\n')
            (path/'SHA256SUMS').write_text(p.build.checksums(self.metadata))
        for scope in (patch.object(p, 'RELEASE', self.release),
                      patch.object(p.active_releases, 'CURRENT', self.release),
                      patch.object(p.active_releases, 'manifest', return_value=self.full)):
            scope.start()
            self.addCleanup(scope.stop)

    def test_stale_skill_inputs_block_before_exchange(self):
        with patch.object(p.hub_skill, 'expected_files', side_effect=RuntimeError('stale index')) as check:
            with self.assertRaisesRegex(RuntimeError, 'stale index'):
                p.promote(self.out)
        check.assert_called_once_with(self.metadata)
        self.assertFalse(self.latest.exists())

    def test_bootstrap_then_replace_only_the_pinned_payload(self):
        p.promote(self.out)
        first = p.identity(self.latest)
        self.assertEqual(set(os.listdir(self.latest)), {x.name for x in self.out.glob('*.tgz')})
        p.promote(self.out)
        self.assertNotEqual(first, p.identity(self.latest))
        self.assertEqual(p.build.inventory(self.latest), self.metadata)
        for item in self.latest.iterdir():
            self.assertEqual(item.read_bytes(), (self.out/item.name).read_bytes())
            self.assertFalse(item.samefile(self.out/item.name))
        self.assertEqual(list(self.release.glob('.staging-*')), [])

    def test_empty_directory_is_supported_but_unknown_or_changed_content_survives(self):
        self.latest.mkdir()
        p.promote(self.out)
        marker = self.latest/'unknown'
        marker.write_bytes(b'preserve')
        with self.assertRaises(ValueError):
            p.promote(self.out)
        self.assertEqual(marker.read_bytes(), b'preserve')
        marker.unlink()
        (self.latest/self.package).write_bytes(b'corrupt')
        with self.assertRaises(ValueError):
            p.promote(self.out)
        self.assertEqual((self.latest/self.package).read_bytes(), b'corrupt')

    def test_source_tampering_and_independent_pin_failures(self):
        for path in [self.release/'SHA256SUMS', self.release/'manifest.json',
                     self.out/'manifest.json', self.out/'SHA256SUMS', self.out/self.package]:
            before = path.read_bytes()
            path.write_bytes(b'{}')
            with self.subTest(file=path.name), self.assertRaises(ValueError):
                p.promote(self.out)
            path.write_bytes(before)
        with patch.object(p.active_releases, 'manifest', side_effect=RuntimeError('wrong pin')):
            with self.assertRaisesRegex(RuntimeError, 'wrong pin'):
                p.promote(self.out)
        with patch.object(p.build, 'inventory', return_value={}):
            with self.assertRaises(ValueError):
                p.promote(self.out)
        with patch.object(p.privacy, 'BLOCKED', [b'package/package.json']):
            with self.assertRaises(ValueError):
                p.promote(self.out)
        self.assertFalse(self.latest.exists())

    def test_no_external_links_aliases_or_traversal(self):
        alias = self.root/'alias'
        alias.symlink_to(self.out)
        for invalid in (alias, self.out/'..'/'build', self.release, self.release/'latest'):
            with self.subTest(path=invalid), self.assertRaises((ValueError, OSError)):
                p.promote(invalid)
        source = self.out/self.package
        external = self.root/'kept'
        source.rename(external)
        before = sha256(external.read_bytes()).hexdigest()
        source.symlink_to(external)
        with self.assertRaises((ValueError, OSError)):
            p.promote(self.out)
        source.unlink()
        os.link(external, source)
        with self.assertRaises(ValueError):
            p.promote(self.out)
        source.unlink()
        shutil.copyfile(external, source)
        self.latest.symlink_to(self.out)
        with self.assertRaises(ValueError):
            p.promote(self.out)
        self.assertTrue(self.latest.is_symlink())
        self.assertEqual(sha256(external.read_bytes()).hexdigest(), before)

    def test_post_exchange_failure_reverses_both_initial_and_repeat_install(self):
        original = p.verify
        for initial in (True,False):
            if not initial:
                p.promote(self.out)
            previous = None if initial else p.identity(self.latest)

            def verify(folder, *args, **kwargs):
                result = original(folder, *args, **kwargs)
                if folder == self.latest and result != previous:
                    raise RuntimeError('failed readback')
                return result

            with patch.object(p, 'verify', side_effect=verify):
                with self.assertRaisesRegex(RuntimeError, 'failed readback'):
                    p.promote(self.out)
            if initial:
                self.assertFalse(self.latest.exists())
            else:
                self.assertEqual(p.identity(self.latest), previous)
                self.assertEqual(p.build.inventory(self.latest), self.metadata)
            self.assertEqual(list(self.release.glob('.staging-*')), [])
