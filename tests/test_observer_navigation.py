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

    def test_standby_matches_native_restoration_before_sidebar_filtering(self):
        registry = {'global': {'workspaceIds': ['b', 'a'], 'archivedSessionIds': []},
                    'tables': {'workspaces': {'a': {'sessionIds': ['draft', 'recent']},
                                             'b': {'sessionIds': ['other']}}}}
        projects = [{'workspaceId': 'a', 'path': '/a'}]
        draft = dict(sessionId='draft', cwd='/a', updatedAt=1, blank=True, running=False)
        recent = dict(sessionId='recent', cwd='/a', updatedAt=6, blank=False,
                      projections={'values': {'sessionListMetadata': {'lastPromptAt': 2}}})
        other = dict(sessionId='other', cwd='/b', updatedAt=4, blank=False)
        idle = dict(queued=0, nextTurn=0, nextStep=0, questions=0, approvals=0, context=0,
                    scheduled=0, scheduleNotices=0, linkedQueue=0, sourceMissing=[])
        pulses = {'states': {'draft': idle}}
        def allowed(rows=None):
            return module.can_restore_blank(registry, projects, rows or [draft, recent, other], pulses)
        self.assertTrue(allowed())  # last prompt belongs to b, last native update belongs to a
        for time in (6, 7):  # on ties b is first in native order and is not registered
            self.assertFalse(allowed([draft, recent, dict(other, updatedAt=time)]))
        registry['global']['archivedSessionIds'] = ['recent']
        self.assertTrue(allowed())  # archived sessions participate in workspace recency
        registry['global']['archivedSessionIds'] = ['draft']
        self.assertFalse(allowed())
        registry['global']['archivedSessionIds'] = []
        self.assertFalse(allowed([draft, recent]))
        self.assertFalse(allowed([draft, recent, other, other]))
        for key in ('running', 'pending', 'reply', 'queued', 'unsettled'):
            self.assertFalse(allowed([dict(draft, **{key: True}), recent, other]))
        self.assertFalse(allowed([dict(draft, cwd='/elsewhere'), recent, other]))
        for key in ('context', 'queued', 'scheduled', 'approvals', 'questions', 'claimed', 'nextStep'):
            pulses['states']['draft'] = dict(idle, **{key: 1})
            self.assertFalse(allowed())
        pulses['states']['draft'] = dict(idle, sourceMissing=['queue'])
        self.assertFalse(allowed())
        pulses['states']['draft'] = {}
        self.assertFalse(allowed())
        pulses['states']['draft'] = idle
        registry['tables']['workspaces']['a']['sessionIds'].append('draft2')
        self.assertFalse(allowed([draft, recent, other, dict(draft, sessionId='draft2')]))
        pulses['states']['draft2'] = idle
        self.assertTrue(allowed([draft, recent, other, dict(draft, sessionId='draft2')]))
        registry['tables']['workspaces']['b']['sessionIds'] = []
        self.assertFalse(allowed([draft, recent, dict(draft, sessionId='draft2')]))

    def test_unsafe_standby_is_skipped_without_creating_a_browser_channel(self):
        observer = module.Observer.__new__(module.Observer)
        observer.memberships = lambda: [{'projectId': 'p', 'workspaceId': 'w'}]
        observer.can_park = lambda: False
        calls = []
        observer.post = lambda path, payload: calls.append(path) or {'ok': True}
        request = dict(action='frame', channel='test', projectId='p', workspaceId='w')
        self.assertEqual(observer.query(dict(request, standby=True)), {'skipped': True})
        self.assertEqual(calls, [])
        self.assertEqual(observer.query(dict(request, reuse=True)), {})
        self.assertEqual(calls, ['/api/dsh-project-guest'])

    def test_list_standby_requires_an_inline_head_hook_and_current_guest(self):
        script = '/* dsh-project-standby-v1 */(function(){})()'
        for template, expected in [
            ('<head><script>{}</script></head>',True), ('<head>{}</head>',False),
            ('<head></head><body><script>{}</script></body>',False),
            ('<head><script src="app.js">{}</script></head>',False),
            ('<head><script>/* previous */{}</script></head>',False),
        ]:
            parser = module.ClientBatches()
            parser.feed(template.format(script))
            self.assertEqual(parser.standby, expected)
        observer = module.Observer.__new__(module.Observer)
        project = dict(projectId='p', workspaceId='w', primary=True)
        observer.memberships = lambda: [project]
        observer.can_park = lambda: self.fail('guarded startup never attempts to restore a blank')
        calls = []
        reply = {'ok': True}
        observer.post = lambda path, payload: calls.append(payload) or reply
        observer.launch = 'http://127.0.0.1:12345/?fixture'
        query = dict(action='frame', channel='test', projectId='p', workspaceId='w', standby=True, syncLists=True)
        observer.standby = False
        self.assertEqual(observer.query(query), {'skipped':True})
        observer.standby = True
        self.assertEqual(observer.query(dict(query, reuse=True)), {'skipped':True})
        project['primary'] = False
        self.assertEqual(observer.query(query), {'skipped':True})
        self.assertEqual(calls, [])
        project['primary'] = True
        self.assertEqual(observer.query(query), {'skipped':True})
        self.assertEqual(calls[0]['standby'], 'lists-v1')
        reply['standby'] = 'lists-v1'
        self.assertEqual(observer.query(query), {'launch':'fixture','standby':'lists-v1'})
        reply['ok'] = False
        self.assertEqual(observer.query(query), {'error':'guest-unavailable'})

    def test_batch_proofs_are_for_anonymous_immutable_revisioned_scripts_only(self):
        from hashlib import sha256
        from http.server import BaseHTTPRequestHandler, HTTPServer

        batch = '/plugins/??example/client.js&rev=01234567'
        head = b'abc();\n//# sourceMappingURL=??example/client.js.map'
        payload = head + b'&rev=01234567\n'
        requests = []
        mode = 'normal'

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append((self.path, self.headers.get('Cookie'), self.headers.get('Authorization')))
                self.send_response(302 if mode == 'redirect' else 200)
                if mode == 'redirect':
                    self.send_header('Location', '/session')
                if mode == 'cookie':
                    self.send_header('Set-Cookie', 'new=1')
                self.send_header('Cache-Control', 'private' if mode == 'private' else 'public, max-age=31536000, immutable')
                self.send_header('Content-Type', 'application/json' if mode == 'json' else 'text/javascript; charset=utf-8')
                self.end_headers()
                self.wfile.write(payload if mode != 'corrupt' else payload + b'?')

            def log_message(self, *args):
                pass

        with HTTPServer(('127.0.0.1', 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, args=(.015,), daemon=True)
            thread.start()
            try:
                origin = 'http://127.0.0.1:' + str(server.server_port)
                self.assertEqual(module.batch_proofs(origin, [batch]), [
                    dict(size=len(payload), sha256=sha256(payload).hexdigest(), prefix=sha256(head).hexdigest())])
                for mode in ('redirect', 'cookie', 'private', 'json', 'corrupt'):
                    self.assertEqual(module.batch_proofs(origin, [batch]), [])
                for path in ('/api/session/list', '/plugins/??../client.js&rev=01234567', batch + '&extra=1'):
                    self.assertEqual(module.batch_proofs(origin, [path]), [])
                self.assertEqual(module.batch_proofs(origin + '/extra', [batch]), [])
                self.assertEqual(module.batch_proofs(origin, [batch] * 7), [])
                self.assertEqual(requests, [(batch, None, None)] * 6)
            finally:
                server.shutdown()
                thread.join(2)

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
                source.standby = True
                reader = source.reader()
                checked.assert_called_once()
                self.assertIsNot(source.client, reader.client)
                self.assertEqual(reader.pid, source.pid)
                self.assertEqual(reader.launch, source.launch)
                self.assertTrue(reader.standby)
                self.assertIs(next(h.cookiejar for h in reader.client.handlers if hasattr(h, 'cookiejar')), source.cookies)
                source.config['test'] = 2
                self.assertRaises(module.ConfigurationError, source.reader)
                source.config['test'] = 1
                (folder / 'web.pid').write_text('124')
                self.assertRaises(module.ConfigurationError, source.reader)
                source.origin = 'http://127.0.0.1:8766'
                (folder / 'web.pid').write_text('123')
                self.assertRaises(module.ConfigurationError, source.reader)

    def test_navigation_does_not_queue_behind_tree_history_or_standby_reads(self):
        release, started = threading.Event(), [threading.Event() for _ in range(4)]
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
                if item['action'] != 'frame' or item.get('standby'):
                    started[item['id']].set()
                    if not release.wait(2):
                        return {'late': True}
                return {'action': item['action']}
        def commands():
            try:
                for n, action in enumerate(['tree', 'history', 'history', 'frame', 'frame']):
                    yield json.dumps(dict(action=action, id=n, standby=n == 3))
                    if n < 4:
                        self.assertTrue(started[n].wait(1))
                self.assertIn('"action":"frame"', output.getvalue())
                self.assertNotIn('late', output.getvalue())
            finally:
                release.set()
                for _ in range(100):
                    if output.getvalue().count('\n') == 6:
                        break
                    threading.Event().wait(.01)
        with patch.object(module.sys, 'stdin', commands()), redirect_stdout(output):
            module.serve(Client(), 8234)
        self.assertEqual(closed,[True])
        rows = [json.loads(row) for row in output.getvalue().splitlines()[1:]]
        self.assertEqual([4, 0, 1, 2, 3], [rows[0]['id'], *sorted(r['id'] for r in rows[1:])])
        self.assertTrue(all('action' in r['value'] for r in rows))

    def test_login_shell_carries_one_observer_below_the_remote_argument_limit(self):
        import shlex
        import subprocess
        import types
        # Neither the private project map nor a production SSH command is needed.
        fake = types.SimpleNamespace(Remote=None, names=[], desktop={}, checked=self.assertTrue)
        spec = importlib.util.spec_from_file_location('fixture_connector', file.with_name('connect.py'))
        connector = importlib.util.module_from_spec(spec)
        with patch.dict(module.sys.modules, {'dsh_remote': fake}), patch.object(module.sys, 'path', module.sys.path.copy()):
            spec.loader.exec_module(connector)
        for stage in [1, 2]:
            host = types.SimpleNamespace(stage=stage, port=8010, dest='fixture', ssh=['ssh'], preamble='set -eu\n')
            with patch.object(connector.os, 'execvp') as start:
                connector.launch(host, 'r' + str(stage), False)
            _, argv = start.call_args.args
            self.assertLess(len(argv[-1].encode()), 112 * 1024)
            program = shlex.split(argv[-1])
            self.assertEqual(program[:2], ['bash', '-c'])
            self.assertEqual(len(program), 3)
            self.assertEqual(program[2].count('class Observer:'), 1)
            self.assertEqual(program[2].count('"$observer_code"'), 2)
            subprocess.run(['bash', '-n', '-c', program[2]], check=True)
