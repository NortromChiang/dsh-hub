"""The remote tree, history and navigation share one authorized connection."""
from contextlib import redirect_stdout
from http.cookiejar import CookieJar
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
file = root / 'scripts/dsh_tree/observer.py'
spec = importlib.util.spec_from_file_location('tree_observer', file)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class Navigation(unittest.TestCase):
    def test_single_directory_before_and_after_migration(self):
        tables = {'workspaces': {'a': {'path': '/work'}, 'b': {'defaultEnvironmentId': 'e'}},
                  'environments': {'e': {'resources': [{'kind': 'dir', 'path': '/qa'}]}}}
        lookup = lambda key: module.registered_directory({'tables': tables}, key)
        self.assertEqual(lookup('a'), '/work')
        self.assertEqual(lookup('b'), '/qa')
        self.assertIsNone(lookup('c'))
        tables['workspaces']['a'] = {'defaultEnvironmentId': 'e'}
        self.assertIsNone(lookup('b'))
        del tables['workspaces']['a']
        tables['workspaces']['b']['path'] = '/stale'
        self.assertIsNone(lookup('b'))
        del tables['workspaces']['b']['path']
        d = {'kind': 'dir', 'path': '/qa'}
        for value in [[], [d, d], [dict(d, kind='file')], [dict(d, path='../qa')]]:
            tables['environments']['e']['resources'] = value
            self.assertIsNone(lookup('b'))
        del tables['environments']
        self.assertIsNone(lookup('b'))

    def test_published_observer_matches_the_live_connector(self):
        self.assertEqual(file.read_bytes(), (root / 'source/plugins/desktop-projects/runtime-support/observer.py').read_bytes())

    def test_reader_uses_separate_http_client_without_renewing_login(self):
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            (folder / 'web.pid').write_text('123')
            def init(obj, profile):
                obj.profile, obj.origin, obj.runtime = profile, 'http://127.0.0.1:8765', folder
                obj.config = {'test': 1}
            with patch.object(module.Observer, '__init__', init), \
                    patch.object(module.Observer, 'login', side_effect=AssertionError('extra login')), \
                    patch.object(module.Observer, 'check_process') as checked:
                source = module.Observer('sample')
                source.pid, source.cookies, source.launch = '123', CookieJar(), 'fixture'
                source.client = object()
                reader = source.reader()
                checked.assert_called_once()
                self.assertIsNot(source.client, reader.client)
                self.assertEqual(reader.pid, source.pid)
                self.assertEqual(reader.launch, source.launch)
                self.assertIs(next(h.cookiejar for h in reader.client.handlers if hasattr(h, 'cookiejar')), source.cookies)
                source.config['test'] = 2
                self.assertRaises(module.ConfigurationError, source.reader)
                source.config['test'] = 1
                (folder / 'web.pid').write_text('124')
                self.assertRaises(module.ConfigurationError, source.reader)
                source.origin = 'http://127.0.0.1:8766'
                (folder / 'web.pid').write_text('123')
                self.assertRaises(module.ConfigurationError, source.reader)

    def test_navigation_does_not_queue_behind_full_tree_or_directory_reads(self):
        release, started = threading.Event(), [threading.Event() for _ in range(3)]
        output = io.StringIO()
        class Client:
            def login(self, capture_batches):
                return []
            def reader(self):
                return self
            def query(self, item):
                if item['action'] != 'frame':
                    started[item['id']].set()
                    if not release.wait(2):
                        return {'late': True}
                return {'action': item['action']}
        def commands():
            try:
                for n, action in enumerate(['tree', 'history', 'history', 'frame']):
                    yield json.dumps(dict(action=action, id=n))
                    if n < 3:
                        self.assertTrue(started[n].wait(1))
                self.assertIn('"action":"frame"', output.getvalue())
                self.assertNotIn('late', output.getvalue())
            finally:
                release.set()
                for _ in range(100):
                    if output.getvalue().count('\n') == 5:
                        break
                    threading.Event().wait(.01)
        with patch.object(module.sys, 'stdin', commands()), redirect_stdout(output):
            module.serve(Client(), 8234)
        rows = [json.loads(row) for row in output.getvalue().splitlines()[1:]]
        self.assertEqual([3, 0, 1, 2], [rows[0]['id'], *sorted(r['id'] for r in rows[1:])])
        self.assertTrue(all('action' in r['value'] for r in rows))
