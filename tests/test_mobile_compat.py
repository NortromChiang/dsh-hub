"""Exercise the public launcher without reading a local configuration or starting a Host."""
from contextlib import redirect_stderr
from io import StringIO
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'scripts'))
from dsh_mobile import daily


class Compatibility(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()

    def test_public_arguments(self):
        self.assertEqual(daily.arguments(['check']), ['check'])
        for action in ['start','stop','status']:
            self.assertEqual(daily.arguments([action,'window-one']),[action,'window-one'])
        for args in [[], ['check','extra'], ['start'], ['start','../x'], ['status','/outside'],
                     ['stop','-f'], ['start','a','b'], ['inspect','window']]:
            with self.subTest(args=args), redirect_stderr(StringIO()), self.assertRaises(SystemExit):
                daily.arguments(args)

    def test_archive_requires_owner_only_and_no_escaping_links(self):
        root = self.root/'mobile'
        deps = root/'deps'
        root.mkdir(mode=0o700)
        deps.mkdir(mode=0o700)
        script = root/'entry.mjs'
        script.write_text('1')
        baseline = daily.fingerprint(root)
        script.write_text('2')
        self.assertNotEqual(baseline, daily.fingerprint(root))
        script.write_text('1')
        (deps/'outside').symlink_to('../entry.mjs')
        with self.assertRaises(RuntimeError):
            daily.fingerprint(root)
        (deps/'outside').unlink()
        self.assertEqual(baseline, daily.fingerprint(root))
        root.chmod(0o755)
        with self.assertRaises(RuntimeError):
            daily.fingerprint(root)

    def test_symlinks_are_rejected_even_for_unchanged_desktop_bindings(self):
        folder = self.root/'desktop-projects'
        folder.mkdir(mode=0o700)
        mapping = folder/'hub-runtime.json'
        data = dict(version=1)
        mapping.write_text(json.dumps(data))
        mapping.chmod(0o600)
        daily.check_map(self.root, data)
        with self.assertRaises(RuntimeError):
            daily.check_map(self.root, dict(version=2))
        mapping.chmod(0o644)
        with self.assertRaises(RuntimeError):
            daily.check_map(self.root, data)
        mapping.chmod(0o600)
        mapping.rename(folder/'other')
        mapping.symlink_to('other')
        with self.assertRaises(RuntimeError):
            daily.check_map(self.root, data)
