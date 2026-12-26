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

    def test_api_reader_uses_only_its_own_ephemeral_cookie_and_closes_on_renewal(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        requests = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append((self.path,self.headers.get('Cookie')))
                if self.path == '/connect?token=fixture&interactions=none':
                    self.send_response(302)
                    self.send_header('Location', './api/remote.mux')
                    self.send_header('Set-Cookie', 'fixture=one; Path=/; HttpOnly')
                    self.end_headers()
                elif self.path == '/' and self.headers.get('Cookie') == 'fixture=one':
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'<script src="/plugins/??example/client.js&rev=01234567"></script>')
                else:
                    self.send_response(403)
                    self.end_headers()
            def log_message(self, *args):
                pass
        with HTTPServer(('127.0.0.1',0), Handler) as server, tempfile.TemporaryDirectory() as d:
            thread = threading.Thread(target=server.serve_forever, args=(.02,), daemon=True)
            thread.start()
            self.addCleanup(thread.join,2)
            try:
                instance = object.__new__(module.Observer)
                instance.origin = 'http://127.0.0.1:'+str(server.server_port)
                instance.runtime = Path(d)
                (Path(d)/'web.pid').write_text('123')
                logfile = Path(d)/'web-startup.private.log'
                logfile.write_text('dsh web: '+instance.origin+'/?token=fixture\n')
                logfile.chmod(0o600)
                one,two = object(),object()
                with patch.object(instance, 'check_process'), \
                        patch.object(module,'api_lifetime',side_effect=[one,two]) as open_peer, \
                        patch.object(module,'disconnect_api') as close_peer:
                    self.assertEqual(instance.login(True), ['/plugins/??example/client.js&rev=01234567'])
                    first = instance.cookies
                    open_peer.assert_called_once_with(instance.origin, first)
                    self.assertEqual(instance.launch, instance.origin+'/?token=fixture')
                    instance.login()
                    self.assertIsNot(first,instance.cookies)
                    close_peer.assert_called_once_with(one)
                    instance.close()
                    instance.close()
                    self.assertEqual([c.args[0] for c in close_peer.call_args_list],[one,two])
                self.assertEqual(requests, [('/connect?token=fixture&interactions=none',None),
                                            ('/','fixture=one')]*2)
            finally:
                server.shutdown()

    def test_bad_mux_response_never_follows_redirect_or_starts_peer(self):
        from email.message import Message
        from urllib.error import HTTPError
        origin = 'http://127.0.0.1:8123'
        with patch.object(module, 'build_opener') as opener, patch.object(module,'api_lifetime') as start:
            for location in ['/', '//example.invalid/api/remote.mux', './api/remote.mux?other']:
                headers = Message()
                headers['Location'] = location
                opener.return_value.open.side_effect = HTTPError(origin,302,'redirect',headers,io.BytesIO())
                with self.assertRaises(module.ConfigurationError):
                    module.connect_api(origin,origin+'/?token=example',CookieJar())
            for launch in ('http://127.0.0.1:8124/?token=example',origin+'/?token=a&interactions=answer'):
                with self.assertRaises(module.ConfigurationError):
                    module.connect_api(origin, launch, CookieJar())
            self.assertEqual(opener.return_value.open.call_count,3)
            start.assert_not_called()

    def test_lifetime_worker_never_gets_credentials_in_argv_and_closes_on_timeout(self):
        from unittest.mock import MagicMock
        with tempfile.TemporaryDirectory() as base:
            runtime = Path(base).resolve()/'runtime'
            (runtime/'app/node_modules/ws').mkdir(parents=True)
            (runtime/'node-v24.22.3-linux-x64/bin').mkdir(parents=True)
            (runtime/'node-v24.22.3-linux-x64/bin/node').touch()
            jar = MagicMock()
            jar.add_cookie_header.side_effect = lambda req:req.add_header('Cookie','fixture=secret-test')
            with patch.dict(module.os.environ,{'base':str(runtime.parent)}), \
                    patch('subprocess.Popen') as spawn, patch('select.select',return_value=([],[],[])):
                with self.assertRaises(module.ConfigurationError):
                    module.api_lifetime('http://127.0.0.1:8123', jar)
                self.assertNotIn('secret-test',repr(spawn.call_args))
                child = spawn.return_value
                self.assertIn(b'fixture=secret-test',child.stdin.write.call_args.args[0])
                child.stdin.close.assert_called_once()
                child.stdout.close.assert_called_once()
                child.wait.assert_called_once()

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
        closed = []
        class Client:
            def close(self):
                closed.append(True)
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
        self.assertEqual(closed,[True])
        rows = [json.loads(row) for row in output.getvalue().splitlines()[1:]]
        self.assertEqual([3, 0, 1, 2], [rows[0]['id'], *sorted(r['id'] for r in rows[1:])])
        self.assertTrue(all('action' in r['value'] for r in rows))
