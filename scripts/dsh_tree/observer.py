"""Run over the registered SSH channel on its target. Only administrative summaries leave probe()."""
from http.cookiejar import CookieJar
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import sys
import threading
import time
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPCookieProcessor, ProxyHandler, HTTPRedirectHandler
import uuid
import weakref


SESSION_ID = re.compile(r'session-[a-f0-9]{8}-[a-f0-9]{4}-[45][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', re.I)
CLIENT_BATCH = re.compile(r'/?plugins/\?\?(?:[@a-zA-Z0-9/._-]+/client\.js,)*[@a-zA-Z0-9/._-]+/client\.js&rev=[a-f0-9]{8,64}')


class ClientBatches(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = []
        self.standby = False
        self.in_head = self.inline = False

    def handle_endtag(self, tag):
        if tag == 'head':
            self.in_head = False
        if tag == 'script':
            self.inline = False

    def handle_data(self, data):
        if self.inline and data.lstrip().startswith('/* dsh-project-standby-v1 */('):
            self.standby = True

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == 'head':
            self.in_head = True
        self.inline = self.in_head and tag == 'script' and 'src' not in attrs
        if tag == 'link' and attrs.get('rel') == 'preload' and attrs.get('as') == 'script':
            path = attrs.get('href')
        elif tag == 'script':
            path = attrs.get('src')
        else:
            return
        if not path or len(path) > 16000 or not CLIENT_BATCH.fullmatch(path) or len(self.paths) >= 6:
            return
        normalized = '/' + path.lstrip('/')
        if normalized not in self.paths:
            self.paths.append(normalized)


class ConfigurationError(Exception):
    pass


def require(ok):
    if not ok:
        raise ConfigurationError('Registration mismatch')


def read_json(path):
    return json.loads(path.read_text())


def registered_directory(registry, workspace_id):
    """Read one registered root. A v3 environment is authoritative, even in a mixed snapshot."""
    tables = registry['tables']
    rows = tables['workspaces']
    row = rows.get(workspace_id)
    if not isinstance(row, dict):
        return None
    if 'defaultEnvironmentId' not in row:
        directory = row.get('path')
    else:
        env_id = row['defaultEnvironmentId']
        if not isinstance(env_id, str) or not env_id or 'path' in row or sum(
                other.get('defaultEnvironmentId') == env_id for other in rows.values()) != 1:
            return None
        environment = tables.get('environments', {}).get(env_id)
        resource = environment.get('resources') if isinstance(environment, dict) else None
        if (not isinstance(resource, list) or len(resource) != 1 or
                not isinstance(resource[0], dict) or resource[0].get('kind') != 'dir'):
            return None
        directory = resource[0].get('path')
    return directory if isinstance(directory, str) and Path(directory).is_absolute() and '\0' not in directory else None


def can_restore_blank(registry, projects, rows, pulses):
    """DSH 0.4 picks the latest workspace before filtering its reusable blanks.

    Desktop sorting uses lastPromptAt and omits archived or unregistered
    sessions. Only authorize an unattended load from the full native roster.
    """
    order = registry['global']['workspaceIds']
    workspaces = registry['tables']['workspaces']
    sessions = {s['sessionId']: s for s in rows}
    if not order or len(sessions) != len(rows) or len(set(order)) != len(order):
        return False
    latest, stamp = None, -1
    for wid in order:
        ids = workspaces[wid]['sessionIds']
        # A missing row, or a workspace where DSH would fall back to its
        # creation time, cannot justify opening a document in the background.
        if not ids or any(type(sessions.get(sid, {}).get('updatedAt')) is not int for sid in ids):
            return False
        at = max(sessions[sid]['updatedAt'] for sid in ids)
        if at > stamp:  # native order breaks ties
            latest, stamp = wid, at
    project = next((p for p in projects if p['workspaceId'] == latest), None)
    if not project:
        return False
    archived = set(registry['global']['archivedSessionIds'])
    blanks = [sessions[sid] for sid in workspaces[latest]['sessionIds']
              if sid not in archived and sessions[sid]['blank'] is True and sessions[sid]['cwd'] == project['path']]
    counters = ('context', 'scheduled', 'scheduleNotices', 'linkedQueue', 'nextTurn',
                'nextStep', 'queued', 'questions', 'approvals')
    for row in blanks:  # DSH may select any eligible member in the live session order.
        sid = row['sessionId']
        if row.get('running') is not False or any(row.get(k) for k in ('pending', 'reply', 'queued', 'unsettled')):
            return False
        state = pulses.get('states', {}).get(sid)
        if (not state or state.get('sourceMissing') != [] or pulses.get('recovery', {}).get(sid)
                or state.get('claimed') or any(type(state.get(k)) is not int or state[k] != 0 for k in counters)):
            return False
    return bool(blanks)


class LocalLogin(HTTPRedirectHandler):
    """Permit only the official redirect to the same loopback DSH root."""
    def __init__(self, origin):
        self.origin = origin

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if newurl != self.origin + '/' or req.get_method() != 'GET':
            raise ConfigurationError('Unexpected redirect')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


# DSH 0.4 explicitly separates browser logins and non-interactive API peers.
# Keep the Mux socket open for the lifetime of the SSH reader. Neither the
# launch credential nor a cookie is passed as an argument or written to disk.
class ApiRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_LIFETIME = r"""
const WS = require('./node_modules/ws')
let socket
const end = () => {
  if (!socket) process.exit(0)
  socket.close()
  setTimeout(() => process.exit(0), 800).unref()
}
process.stdin.on('end', end)
process.stdin.on('error', end)
const line = require('node:readline').createInterface({input:process.stdin})
line.once('line', raw => {
  const {origin,cookie} = JSON.parse(raw)
  if (!/^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(origin) || !cookie) process.exit(1)
  socket = new WS('ws' + origin.slice(4) + '/api/remote.mux', {
    origin, headers: {cookie}, handshakeTimeout: 8000, followRedirects: false
  })
  socket.once('error', () => process.exit(1))
  socket.once('close', () => process.exit(0))
  socket.once('open', () => process.stdout.write('ready\n'))
})
"""


def disconnect_api(child):
    import subprocess
    try:
        try:
            child.stdin.close()
        except BrokenPipeError:
            pass
        child.wait(timeout=2)
    except subprocess.TimeoutExpired:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
    finally:
        child.stdout.close()


def api_lifetime(origin, cookies):
    import select
    import subprocess
    app = Path(os.environ['base'])/'runtime/app'
    node = app.parent/'node-v24.22.3-linux-x64/bin/node'
    require(app.resolve(strict=True) == app and node.resolve(strict=True) == node)
    require((app/'node_modules/ws').resolve(strict=True) == app/'node_modules/ws')
    require(all(p.stat().st_uid == os.getuid() and not (p.stat().st_mode & 0o022)
                for p in (app, node, app/'node_modules/ws')))
    data = Request(origin + '/api/remote.mux')
    cookies.add_cookie_header(data)
    cookie = data.get_header('Cookie')
    require(cookie and '\n' not in cookie and '\r' not in cookie)
    child = subprocess.Popen([node, '-e', _LIFETIME], cwd=app, env={'LANG':'C.UTF-8'},
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        child.stdin.write((json.dumps({'origin': origin, 'cookie': cookie})+'\n').encode())
        child.stdin.flush()
        require(select.select([child.stdout], [], [], 12)[0] and child.stdout.readline(6) == b'ready\n')
        return child
    except BaseException:
        disconnect_api(child)
        raise


def connect_api(origin, launch, cookies):
    from urllib.error import HTTPError
    require(re.fullmatch(r'http://127\.0\.0\.1:\d{4,5}', origin) and 1024 <= int(origin.rsplit(':', 1)[1]) <= 65535)
    require(re.fullmatch(re.escape(origin) + r'/[?]token=[A-Za-z0-9_-]+', launch))
    entry = origin + '/connect?' + urlsplit(launch).query + '&interactions=none'
    opener = build_opener(ProxyHandler({}), ApiRedirect(), HTTPCookieProcessor(cookies))
    try:
        response = opener.open(Request(entry, headers={'Origin':origin}), timeout=12)
    except HTTPError as response:
        with response:
            ok = response.code == 302 and response.headers.get_all('Location') == ['./api/remote.mux']
        if not ok:
            raise ConfigurationError('Unexpected API handoff') from None
    else:
        response.close()
        raise ConfigurationError('Missing API handoff')
    return api_lifetime(origin, cookies)


def enabled_routes_ready(routes):
    return all(ok for kind, ok in routes.items()
               if os.environ.get('DSH_' + kind.upper() + '_MODE', 'proxy') != 'disabled')


def registered_roots(cfg):
    """Bind the exact remote catalog before a launch, including all primary roots."""
    if os.environ.get('DSH_PROJECT_SCHEMA', '1') == '1':
        require(sum(p['roots'] == [os.environ['worktree']] for p in cfg['projects']) == 1)
        return {os.environ['worktree']}
    require(os.environ['DSH_PROJECT_SCHEMA'] == '2')
    bindings = json.loads(os.environ['DSH_PROJECT_BINDINGS'])
    by_id = {p['projectId']: p for p in cfg['projects']}
    require(bindings and len(by_id) == len(cfg['projects']))
    roots = set()
    for item in bindings:
        row = by_id.get(item['projectId'])
        root = item['path']
        require(row and row['workspaceId'] == item['workspaceId'] and row['roots'] == [root])
        require(Path(root).is_dir() and str(Path(root).resolve()) == root)
        require(root not in roots and sum(p['roots'] == [root] for p in cfg['projects']) == 1)
        roots.add(root)
    for kind in ('codex', 'agy'):
        mode = os.environ['DSH_' + kind.upper() + '_MODE']
        rows = [row for row in cfg['sources'] if row['kind'] == kind]
        if mode == 'disabled':
            require(not rows)
        elif mode == 'direct':
            require(len(rows) == 1 and 'proxy' not in rows[0])
        else:
            require(mode == 'proxy' and len(rows) == 1 and
                    rows[0].get('proxy') == 'http://127.0.0.1:' + os.environ[kind+'Port'])
    return roots


class Observer:
    def __init__(self, profile):
        self.stage = os.environ['stage']
        require(profile == self.stage)
        self.profile = profile
        self.standby = False
        base = Path(os.environ['base'])
        if self.stage != 'r1' or os.environ.get('DSH_PROJECT_SCHEMA') == '2':
            require((base/'stage-id').read_text().strip() == os.environ['hostId'])
        self.root = base
        self.runtime = self.root/'runtime'
        self.config_path = self.root/'catalog/config.json'
        self.port = int(os.environ['port'])
        self.origin = 'http://127.0.0.1:' + str(self.port)
        require(self.root.resolve() == self.root and self.root.stat().st_uid == os.getuid()
                and self.root.stat().st_mode & 0o077 == 0)
        self.config = self.checked_config()
        self.probe_due = 0
        self.proxy_up = {}

    def checked_config(self):
        cfg = read_json(self.config_path)
        expected = os.environ['DSH_CATALOG_ID'] if self.stage == 'r1' or os.environ.get('DSH_PROJECT_SCHEMA') == '2' else os.environ['hostId'].split(':')[-1]
        require(cfg['hostId'] == expected)
        self.primary_roots = registered_roots(cfg)
        return cfg

    def close(self):
        release = getattr(self, '_release_api', None)
        if release is not None:
            self._release_api = None
            release()

    def login(self, capture_batches=False):
        self.close()
        self.standby = False
        pid = (self.runtime/'web.pid').read_text().strip()
        require(pid.isdecimal() and int(pid) > 1)
        self.pid = pid
        self.check_process()
        startup = self.runtime/'web-startup.private.log'
        require(startup.resolve() == startup and startup.stat().st_uid == os.getuid() and
                startup.stat().st_mode & 0o077 == 0)
        links = re.findall(r'^dsh web: (' + re.escape(self.origin) + r'/[?]token=[A-Za-z0-9_-]+)$',
                           startup.read_text(), re.M)
        require(links)
        self.launch = links[-1]
        self.cookies = CookieJar()
        self.client = self.opener()
        peer = connect_api(self.origin, self.launch, self.cookies)
        self._release_api = weakref.finalize(self.cookies, disconnect_api, peer)
        try:
            with self.client.open(self.origin + '/', timeout=12) as response:
                require(response.status == 200 and response.url == self.origin + '/')
                if capture_batches:
                    parser = ClientBatches()
                    try:
                        parser.feed(response.read(1024 * 1024).decode('utf-8', errors='replace'))
                    except (OSError, ValueError):
                        return []
                    self.standby = parser.standby
                    return parser.paths
        except BaseException:
            self.close()
            raise

    def opener(self):
        return build_opener(ProxyHandler({}), LocalLogin(self.origin), HTTPCookieProcessor(self.cookies))

    def reader(self):
        # One non-interactive API peer per SSH generation. Each worker owns
        # its opener and probe state. The Host still checks every HTTP request.
        other = Observer(self.profile)
        require(other.origin == self.origin and other.config == self.config and
                (other.runtime/'web.pid').read_text().strip() == self.pid)
        other.pid = self.pid
        other.check_process()
        other.cookies = self.cookies
        other.client = other.opener()
        other.launch = self.launch
        other.standby = self.standby
        return other

    def check_process(self):
        proc = Path('/proc') / self.pid
        require(proc.stat().st_uid == os.getuid())
        keys = {'DSH_HOME', 'DSH_HISTORY_CATALOG_CONFIG', 'CODINGNS_CODEX_PROXY', 'CODINGNS_ANTIGRAVITY_PROXY'}
        self.launch_env = {}
        for pair in (proc/'environ').read_bytes().split(b'\0'):
            key, _, value = pair.partition(b'=')
            key = key.decode(errors='replace')
            if key in keys:
                self.launch_env[key] = value.decode()
        require(self.launch_env.get('DSH_HOME') == str(self.root/'dsh-home'))
        require(self.launch_env.get('DSH_HISTORY_CATALOG_CONFIG') == str(self.config_path))
        if os.environ.get('DSH_PROJECT_SCHEMA') == '2':
            for kind, key in [('codex','CODINGNS_CODEX_PROXY'),('agy','CODINGNS_ANTIGRAVITY_PROXY')]:
                mode = os.environ['DSH_' + kind.upper() + '_MODE']
                expected = 'http://127.0.0.1:' + os.environ[kind+'Port'] if mode == 'proxy' else mode
                require(self.launch_env.get(key) == expected)

    def post(self, path, body, timeout=15):
        request = Request(self.origin + path, data=json.dumps(body).encode(), method='POST',
                          headers={'Origin': self.origin, 'Content-Type': 'application/json'})
        with self.client.open(request, timeout=timeout) as response:
            require(response.status == 200)
            return json.load(response)

    def rpc(self, method, request):
        response = self.post('/api/' + method, {
            'type': 'client-request', 'rpcId': str(uuid.uuid4()), 'method': method, 'payload': {'args': {'_request' if method == 'session/list' else 'request': request}},
        })
        if not response.get('result', {}).get('ok'):
            raise RuntimeError(method + ' unavailable')
        return response['result']['value']

    def _queue_check(self, session_id, state):
        # session/state.queue == null on a cold session. session/list only has
        # cache hints. A passive sequenced projection reads both lists without
        # activating the Agent, including when there is no cached projection.
        cursor = state['cursor']
        require(type(cursor) is int and cursor >= -1 and type(state['active']) is bool)
        request = {'sessionId': session_id}
        projected = self.rpc('session/projections', request)
        require(projected and projected.get('kind') == 'sequenced' and projected['asOfSeq'] == cursor)
        inbox = projected['values']['inbox']
        targets = ('next-turn', 'next-step')
        require(all(isinstance(inbox[k], list) for k in targets))
        ids = {k: [m['id'] for m in inbox[k]] for k in targets}
        ordered = ids['next-turn'] + ids['next-step']
        require(all(isinstance(i, str) and i for i in ordered) and len(set(ordered)) == len(ordered))
        if state['active']:
            require(isinstance(state['queue'], list) and [m['id'] for m in state['queue']] == ordered)
        else:
            require(state['queue'] is None)

        # The wire view omits pending/interrupted claims. At the exact same
        # cursor, read back to a settled turn. Any possible unfinished claim
        # requires the full splice history to identify its original input.
        end = cursor + 1
        events = []
        uncertain = False
        while end:
            page = self.rpc('session/events', dict(address=dict(kind='session', sessionId=session_id),
                                                 throughSeq=cursor, beforeSeq=end, maxMessages=150))
            require(page['cursor'] == cursor and page['records'])
            for record in reversed(page['records']):
                event = record['event']
                end -= 1
                require(record['type'] == 'event' and event['seq'] == end and end >= 0)
                kind, data = event['type'], event['data']
                if kind == 'agent/inbox/spliced':
                    if data.get('removedCount', 0) and data.get('outcome') != 'canceled':
                        uncertain = True
                    # Keep only message identities while traversing older pages.
                    events.append((kind, dict(data, inserted=[m['id'] for m in data['inserted']])))
                elif kind in ('step/start', 'turn/end', 'session/end-seed'):
                    events.append((kind, data))
                    if not uncertain and (kind == 'turn/end' and data['reason']['kind'] != 'interrupted'
                                          or kind == 'session/end-seed' and data.get('inherited') is True):
                        return ids, 0
            require(page['hasMore'] is bool(end))
        queue = {k: [] for k in targets}
        pending, interrupted = [], []
        for kind, data in reversed(events):
            if kind == 'agent/inbox/spliced':
                target, start, count = data['target'], data['start'], data.get('removedCount', 0)
                inserted = data['inserted']
                require(target in queue and type(start) is int and type(count) is int and
                        0 <= start <= start + count <= len(queue[target]) and data.get('outcome') in (None, 'canceled'))
                removed = queue[target][start:start + count]
                queue[target][start:start + count] = inserted
                if data.get('outcome') == 'canceled':
                    dropped = set(removed) - set(inserted)
                    pending = [v for v in pending if v not in dropped]
                    interrupted = [v for v in interrupted if v not in dropped]
                else:
                    pending.extend(removed)
            elif kind == 'step/start':
                pending = []
            elif kind == 'turn/end':
                interrupted = pending if data['reason']['kind'] == 'interrupted' else []
                pending = []
            elif data.get('inherited') is True:
                pending, interrupted = [], []
        require(queue == ids)
        return ids, len(set(pending + interrupted) - set(ordered))

    def sessions(self, full=False):
        rows = self.rpc('session/list', {})['items']
        outstanding = self.unsettled()
        cuts = []
        for row in rows:
            sid = row['sessionId']
            if full or row['agentAvailable'] or row['running']:
                state = self.rpc('session/state', {'sessionId': sid})
                row['running'] |= state['running']
                row['pending'] = state['pendingInput'].count('approval')
                row['inputs'] = len(state['pendingInput'])
                row['reply'] = row['inputs'] > row['pending']
                if full:
                    ids, claimed = self._queue_check(sid, state)
                    cuts.append([sid, state['cursor'], ids['next-turn'], ids['next-step']])
                    row['claimed'] = claimed
                    # Existing stop callers gate on queued. Count unrepresented
                    # claims once even if the published queues are both empty.
                    row['queued'] = len(ids['next-turn']) + len(ids['next-step']) + claimed
                elif isinstance(state.get('queue'), list):
                    row['queued'] = len(state['queue'])
            if 'queued' not in row:
                row['queueUnknown'] = True
            # A side request has its own lifecycle outside DSH's main turn.
            # Never infer it is safe to restart from an idle main agent alone.
            row['unsettled'] = sid in outstanding
        if full:
            import hashlib
            ids = {row['sessionId'] for row in rows}
            require(len(ids) == len(rows) and outstanding <= ids)
            # Confirm the cut after reading all pages, including cold sessions.
            roster = self.rpc('session/list', {})['items']
            require(len(roster) == len(rows) and {item['sessionId'] for item in roster} == ids)
            for row, (_, cursor, _, _) in zip(rows, cuts):
                state = self.rpc('session/state', {'sessionId': row['sessionId']})
                require(state['cursor'] == cursor)
                row['running'] |= state['running']
                row['inputs'] = max(row['inputs'], len(state['pendingInput']))
                row['pending'] = max(row['pending'], state['pendingInput'].count('approval'))
            require(self.unsettled() == outstanding)
            self.queue_cut_digest = hashlib.sha256(json.dumps(
                sorted(cuts), ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
        return rows

    def unsettled(self):
        file = self.root/'catalog/cross-provider.sqlite'
        if not file.exists():
            return set()
        require(file.resolve() == file and file.stat().st_uid == os.getuid() and file.stat().st_mode & 0o077 == 0)
        db = sqlite3.connect(file.as_uri()+'?mode=ro', uri=True, timeout=1.5)
        try:
            uncertain = {row[0] for row in db.execute("SELECT DISTINCT task FROM runs WHERE state='unknown'")}
            # A U3 route handoff can remain busy after an apparent turn end.
            # Legacy profiles have no handoffs table.
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoffs'").fetchone():
                uncertain.update(row[0] for row in db.execute(
                    "SELECT DISTINCT task FROM handoffs WHERE status IN ('waiting','checking','blocked')"))
            return uncertain
        finally:
            db.close()

    def probe(self):
        self.login()
        rows = self.sessions(full=True)
        schedules = self.rpc('schedule/list', {'active': True})['total']
        return dict(host=os.environ['name'], profile=self.profile, sessions=len(rows), activeSchedules=schedules,
                    running=sum(bool(s['running'] or s['unsettled']) for s in rows), pending=sum(s['pending'] for s in rows),
                    unsettled=sum(s['unsettled'] for s in rows),
                    inputs=sum(s['inputs'] for s in rows), queued=sum(s['queued'] for s in rows),
                    claimed=sum(s['claimed'] for s in rows), queueUnknown=sum(bool(s.get('queueUnknown')) for s in rows),
                    cutDigest=self.queue_cut_digest)

    def configured_routes(self):
        self.check_process()
        configured = {}
        for kind, key in [('codex', 'CODINGNS_CODEX_PROXY'), ('agy', 'CODINGNS_ANTIGRAVITY_PROXY')]:
            url = 'http://127.0.0.1:'+str(int(os.environ[kind+'Port']))
            routes = [s.get('proxy') for s in self.config['sources'] if s['kind'] == kind]
            mode = os.environ.get('DSH_' + kind.upper() + '_MODE', 'proxy')
            if mode == 'direct':
                configured[kind] = self.launch_env.get(key) == 'direct' and routes == [None]
            else:
                configured[kind] = mode == 'proxy' and self.launch_env.get(key) == url and routes == [url]
        return configured

    def routes(self):
        """Probe only each registered listener and compare active, project-owned CLI settings."""
        health = self.configured_routes()
        endpoints = {}
        refresh = time.monotonic() >= self.probe_due
        for kind in health:
            if os.environ.get('DSH_' + kind.upper() + '_MODE', 'proxy') != 'proxy':
                endpoints[kind] = None
                continue
            port = int(os.environ[kind+'Port'])
            url = 'http://127.0.0.1:'+str(port)
            endpoints[kind] = url
            if health[kind] and refresh:
                try:
                    with socket.create_connection(('127.0.0.1', port), 0.5):
                        self.proxy_up[kind] = True
                except OSError:
                    self.proxy_up[kind] = False
            health[kind] &= self.proxy_up.get(kind,False)
        if refresh:
            self.probe_due = time.monotonic() + (15 if enabled_routes_ready(health) else 3)
        # Only inspect proxy variables on the CLI processes launched by this DSH.
        for group in (Path('/proc')/self.pid/'task').glob('*/children'):
            try:
                children = group.read_text().split()
            except FileNotFoundError:
                continue
            for child in children:
                folder = Path('/proc')/child
                kind = None
                try:
                    kind = (folder/'comm').read_text().strip()
                    if kind not in endpoints:
                        continue
                    data = {key.lower(): value for key, _, value in
                            (pair.partition(b'=') for pair in (folder/'environ').read_bytes().split(b'\0'))
                            if key.lower() in {b'http_proxy', b'https_proxy', b'all_proxy'}}
                    if endpoints[kind] is None:
                        if data:
                            health[kind] = False
                        continue
                    expected = endpoints[kind].encode()
                    if data.get(b'http_proxy') != expected or data.get(b'https_proxy') != expected or data.get(b'all_proxy'):
                        health[kind] = False
                except FileNotFoundError:
                    continue
                except PermissionError:
                    if kind in health:
                        health[kind] = False
        return health

    def memberships(self, registry=None):
        # A deployment or registration change ends this connection generation.
        require((self.runtime/'web.pid').read_text().strip() == self.pid)
        require(self.checked_config() == self.config)
        registered = self.post('/api/dsh-history-catalog', {'action':'projects'})['projects']
        admitted = {p['projectId'] for p in registered}
        if registry is None:
            registry = read_json(self.root/'dsh-home/storages/workspace.json')
        workspaces = registry['tables']['workspaces']
        archived = set(registry.get('global', {}).get('archivedSessionIds', []))
        projects = []
        for p in self.config['projects']:
            workspace = workspaces.get(p['workspaceId'])
            require(workspace and p['projectId'] in admitted)
            directory = registered_directory(registry, p['workspaceId'])
            require(directory and [directory] == p['roots'] and Path(directory).resolve() == Path(directory))
            ids = set(workspace['sessionIds'])
            projects.append(dict(projectId=p['projectId'], workspaceId=p['workspaceId'],
                                 primary=directory in self.primary_roots,
                                 title=workspace['title'], path=directory,
                                 ids=ids, archivedIds=ids & archived))
        require(len(projects) == len({p['workspaceId'] for p in projects}) == len({p['projectId'] for p in projects}))
        return projects

    def links(self):
        file = self.root/'catalog/imports.sqlite'
        require(file.resolve() == file and file.stat().st_uid == os.getuid() and file.stat().st_mode & 0o077 == 0)
        db = sqlite3.connect(file.as_uri()+'?mode=ro', uri=True, timeout=1.5)
        try:
            return [(project, workspace, entry, session, json.loads(meta).get('vendor'))
                    for project, workspace, entry, session, meta in db.execute(
                        "SELECT project_id,workspace_id,entry_key,session_id,provenance FROM history_imports WHERE phase='ready'")]
        finally:
            db.close()

    @staticmethod
    def summarize(projects, rows, bindings):
        def provider(selection):
            key = selection.get('provider') if isinstance(selection, dict) else None
            return {'codingns-cli-codex': 'codex', 'codingns-cli-antigravity': 'agy',
                    'deepseek-official': 'dsh', 'deepseek-account': 'dsh'}.get(key) if isinstance(key, str) else None

        for p in projects:
            # Native DSH keeps archived records in the workspace but does not
            # open them as active conversations.
            ids = p.pop('ids') - p.pop('archivedIds', set())
            sessions = []
            for row in rows:
                sid = row['sessionId']
                if sid not in ids or row.get('cwd') != p['path']:
                    continue
                values = row.get('projections', {}).get('values', {})
                title = values.get('title')
                prompt = (values.get('sessionListMetadata') or {}).get('lastPromptAt')
                models = values.get('modelSelection') or {}
                last = provider(models.get('lastUsed'))
                upcoming = provider(models.get('next'))
                sessions.append(dict(sessionId=sid, title=title if isinstance(title, str) else '',
                                     updatedAt=prompt or row['updatedAt'], hasActivity=prompt is not None,
                                     running=row['running'], queued=row.get('queued'),
                                     blank=row['blank'], vendor=last or upcoming or provider(models),
                                     lastVendor=last, nextVendor=upcoming,
                                     reply=row.get('reply', False), pending=row.get('pending', 0)))
            by_id = {s['sessionId']:s for s in sessions}
            visible = []
            for project, workspace, entry, session, vendor in bindings:
                if p['projectId'] == project and p['workspaceId'] == workspace and session in by_id:
                    visible.append(dict(entryKey=entry, sessionId=session, vendor=vendor))
                    by_id[session].update(entryKey=entry, vendor=by_id[session]['vendor'] or vendor)
            p.update(sessions=sessions, bindings=visible)
        return projects

    def snapshot(self):
        # The list is read through the live DSH API. Neither an SSH handshake nor cached
        # registrations can produce a ready response. No events are subscribed or answered.
        rows = self.sessions()
        projects = self.summarize(self.memberships(), rows, self.links())
        try:
            snapshot = self.post('/api/dsh-history-catalog', {'action': 'hub-pulses'}, timeout=3)
            pulses = snapshot['events']
            recovery = snapshot.get('recovery', {})
            states = snapshot.get('states', {})
        except Exception:
            recovery = {}
            states = None
            pulses = {}  # A rolling upgrade must not make the previous host unreachable.
        for p in projects:
            for s in p['sessions']:
                if states is None:
                    s['signalsMissing'] = True
                detail = states.get(s['sessionId']) if isinstance(states, dict) else None
                if isinstance(detail, dict):
                    bits = {key: detail[key] for key in ('main', 'side', 'handoff', 'mainReason', 'sideReason',
                            'handoffReason', 'scheduleReason') if isinstance(detail.get(key), str) and len(detail[key]) <= 160}
                    bits.update({key: detail[key] for key in ('queued', 'approvals', 'questions', 'scheduled', 'scheduleAt')
                                 if type(detail.get(key)) is int and 0 < detail[key] < 2**53})
                    if detail.get('worktree') is True:
                        bits['worktree'] = True
                    for key in ('mainPhase', 'sidePhase', 'submission'):
                        if isinstance(detail.get(key), str) and re.fullmatch('[a-z-]{1,30}', detail[key]):
                            bits[key] = detail[key]
                    for key in ('asOf', 'nextTurn', 'nextStep', 'context', 'scheduleNotices', 'claimed', 'linkedQueue', 'dshTurn'):
                        if type(detail.get(key)) is int and 0 <= detail[key] < 2**53:
                            bits[key] = detail[key]
                    if isinstance(detail.get('sourceMissing'), list):
                        bits['sourceMissing'] = [v for v in detail['sourceMissing'] if v in
                                                 ('queue', 'schedule', 'interaction', 'execution', 'submission')]
                    if isinstance(detail.get('journal'), list):
                        bits['journal'] = []
                        for event in detail['journal']:
                            if not isinstance(event, dict) or not re.fullmatch('[a-f0-9]{64}', str(event.get('eventId'))):
                                continue
                            x = {k: event[k] for k in ('eventId', 'executionId', 'lane', 'kind', 'notificationState')
                                 if isinstance(event.get(k), str) and re.fullmatch('[a-z0-9-]{1,64}', event[k])}
                            x.update({k: event[k] for k in ('at', 'readAt', 'sourceSeq', 'archivedAt', 'resolvedAt', 'linked')
                                      if type(event.get(k)) is int and 0 <= event[k] < 2**53})
                            bits['journal'].append(x)
                    s['facts'] = bits
                    s['pending'] = max(s['pending'], bits.get('approvals', 0))
                    s['reply'] = s['reply'] or bool(bits.get('questions'))
                    s['queued'] = bits.get('queued', s['queued'])
                state = recovery.get(s['sessionId']) if isinstance(recovery, dict) else None
                if state in ('unknown', 'blocked'):
                    s['recovery'] = state
                elif state == 'active' and not detail:
                    s['running'] = True
                pulse = pulses.get(s['sessionId']) if isinstance(pulses, dict) else None
                if (isinstance(pulse, dict) and pulse.get('kind') in ('done', 'plan', 'approval', 'question', 'failed')
                        and type(pulse.get('seq')) is int):
                    s['pulse'] = dict(kind=pulse['kind'], seq=pulse['seq'])
        state = dict(projects=projects, providers=self.routes())
        if os.environ.get('DSH_PROJECT_SCHEMA') == '2':
            state['hostId'] = os.environ['hostId']
            state['disabledProviders'] = [k for k in ('codex','agy')
                                          if os.environ['DSH_' + k.upper() + '_MODE'] == 'disabled']
        return state

    def can_park(self):
        # Read again at handoff. A blank can become busy between publishing
        # the tree and expanding a branch. Failure never blocks an explicit open.
        try:
            registry = read_json(self.root/'dsh-home/storages/workspace.json')
            projects = self.memberships(registry)
            rows = self.sessions()
            pulses = self.post('/api/dsh-history-catalog', {'action': 'hub-pulses'}, timeout=3)
            return can_restore_blank(registry, projects, rows, pulses)
        except Exception:
            return False

    def query(self, data):
        if data['action'] == 'tree':
            return self.snapshot()
        project = data['projectId']
        found = next((p for p in self.memberships() if p['projectId'] == project), None)
        require(found and data['workspaceId'] == found['workspaceId'])
        if data['action'] == 'task-event':
            sid = data.get('sessionId')
            require(isinstance(sid, str) and SESSION_ID.fullmatch(sid) and sid in found['ids'] - found['archivedIds'])
            require(re.fullmatch('[0-9a-f]{64}', str(data.get('eventId'))) and data.get('op') in
                    ('claim', 'read', 'archive', 'banner', 'submitted', 'dismissed', 'suppressed'))
            return self.post('/api/dsh-history-catalog', {k: data[k] for k in
                             ('action', 'op', 'sessionId', 'projectId', 'workspaceId', 'eventId')}, timeout=4)
        if data['action'] == 'history':
            # Listing checks the source identity of all adapters in the installed catalog.
            # A configuration conflict is unsafe. A transiently unavailable listener
            # can still yield a verified partial page from other catalog sources.
            if not enabled_routes_ready(self.configured_routes()):
                return {'error':'route-unavailable'}
            if 'search' in data:
                query = data['search']
                keys = query.get('keys') if isinstance(query, dict) else None
                def visible(workspace):
                    ids = workspace['ids'] - workspace.get('archivedIds', set())
                    return all(isinstance(key, str) and (re.fullmatch('[0-9a-f]{64}', key) or
                               (key in ids and SESSION_ID.fullmatch(key))) for key in keys)
                if (not isinstance(keys, list) or not 1 <= len(keys) <= (128 if query.get('messages') is True else 16) or
                        set(query) - {'query', 'field', 'keys', 'cursor', 'locate', 'messages', 'verify'} or
                        query.get('field') not in ('all', 'text', 'file', 'branch', 'side') or
                        query.get('messages', True) is not True or query.get('verify', True) is not True or
                        query.get('locate', True) is not True or not visible(found)):
                    return {'error':'invalid-search'}
                request = dict(query, action='search', projectId=project, workspaceId=found['workspaceId'])
                page = self.post('/api/dsh-history-catalog', request, timeout=56)
                updated = next((p for p in self.memberships() if p['projectId'] == project), None)
                if (not updated or updated['workspaceId'] != found['workspaceId'] or
                        updated['path'] != found['path'] or not visible(updated)):
                    return {'error':'workspace-changed'}
                return page
            request = {'action':'list','projectId':project,'limit':data['limit']}
            if data.get('finder') is True:
                request['finder'] = True
            if data.get('cursor'):
                request['cursor'] = data['cursor']
            elif data.get('refresh') is True and enabled_routes_ready(self.routes()):
                request['refresh'] = True
            page = self.post('/api/dsh-history-catalog', request, timeout=65)
            if found.get('archivedIds'):
                # A provider transcript may still be readable after the
                # imported DSH session was archived. Keep it as a preview.
                archived_entries = {entry for pid, wid, entry, sid, _ in self.links()
                                    if pid == project and wid == found['workspaceId'] and sid in found['archivedIds']}
                for entry in page.get('entries', []):
                    if entry.get('entryKey') in archived_entries:
                        entry.update(continuable=False, readonly=True)
            return page
        if data['action'] == 'frame':
            fit = dict(origin='dsh-app://app', channel=data['channel'], projectId=project,
                       workspaceId=found['workspaceId'])
            guarded = data.get('standby') is True and data.get('syncLists') is True
            if guarded:
                # Require the actual document bootstrap as well as a live,
                # scoped Guest acknowledgment. Never downgrade to a plain load.
                if not self.standby or not found['primary'] or data.get('reuse'):
                    return {'skipped': True}
                fit['standby'] = 'lists-v1'
            elif data.get('standby') is True and not self.can_park():
                # A previous Desktop may reconnect during staged rollout.
                return {'skipped': True}
            try:
                reply = self.post('/api/dsh-project-guest', fit)
            except Exception:
                return {'error':'guest-unavailable'}
            if reply.get('ok') is not True:
                return {'error':'guest-unavailable'}
            if guarded:
                if reply.get('standby') != 'lists-v1':
                    return {'skipped': True}
                return {'launch':urlsplit(self.launch).query, 'standby':'lists-v1'}
            # A trusted desktop supervisor alone performs the normal browser handoff.
            return {} if data.get('reuse') else {'launch':urlsplit(self.launch).query}
        raise ConfigurationError('Unsupported operation')


def batch_proofs(origin, paths):
    """Only attest public immutable JS advertised by this authenticated Web root.

    Each installation stamps its own revision in the source map trailer. Hash
    the common prefix for download coalescing AND the exact full response for
    authorization. A prefix alone never authorizes a cache hit.
    """
    import hashlib
    if not (re.fullmatch(r'http://127\.0\.0\.1:\d{4,5}', origin) and 0 < len(paths) <= 6):
        return []
    client = build_opener(ProxyHandler({}), ApiRedirect())
    deadline = time.monotonic() + 1.5
    proofs = []
    total = 0
    try:
        for path in paths:
            if (not path.startswith('/') or len(path) > 4096 or not CLIENT_BATCH.fullmatch(path)
                    or '..' in path or time.monotonic() >= deadline):
                return []
            # Neither the observer's credentials nor a redirect is allowed.
            with client.open(origin + path, timeout=deadline - time.monotonic()) as response:
                headers = response.headers
                cache = {v.strip().lower() for v in headers.get('Cache-Control', '').split(',')}
                if (response.status != 200 or response.url != origin + path or 'Set-Cookie' in headers
                        or 'Content-Encoding' in headers or cache != {'public', 'max-age=31536000', 'immutable'}
                        or headers.get_content_type() not in ('application/javascript', 'text/javascript')):
                    return []
                raw = response.read(12 * 1024 * 1024 + 1)
            total += len(raw)
            trailer = ('&rev=' + path.rsplit('&rev=', 1)[1] + '\n').encode()
            if (len(raw) > 12 * 1024 * 1024 or total > 24 * 1024 * 1024 or not raw.endswith(trailer)
                    or b'//# sourceMappingURL=??' not in raw[-8192:]):
                return []
            proofs.append(dict(size=len(raw), sha256=hashlib.sha256(raw).hexdigest(),
                               prefix=hashlib.sha256(memoryview(raw)[:-len(trailer)]).hexdigest()))
    except Exception:
        return []  # Caching is optional. Never hide a healthy project on a cache miss.
    return proofs


def serve(observer, local_port):
    try:
        _serve(observer, local_port)
    finally:
        observer.close()


def _serve(observer, local_port):
    """A private SSH stdio protocol, not an HTTP server or an arbitrary RPC proxy."""
    batches = observer.login(capture_batches=True)
    proofs = batch_proofs(observer.origin, batches) if batches and observer.standby else []
    print(json.dumps({'port':local_port, 'batches':batches, 'proofs':proofs}), flush=True)
    write_lock = threading.Lock()
    history = threading.BoundedSemaphore(2)
    heartbeat = threading.BoundedSemaphore(1)
    standby = threading.BoundedSemaphore(1)

    def emit(obj):
        with write_lock:
            print(json.dumps(obj, separators=(',', ':')), flush=True)

    def respond(request, slot=None):
        try:
            # A large snapshot can occupy a worker for seconds. Only that
            # worker uses the persistent route probes. Keep navigation free.
            reader = observer if slot is heartbeat else observer.reader()
            value = reader.query(request)
        except ConfigurationError:
            emit({'id':request['id'], 'error':'conflict'})
            return
        except Exception:
            value = {'error':'unavailable'}
        finally:
            if slot is not None:
                slot.release()
        emit({'id':request['id'], 'value':value})

    for line in sys.stdin:
        request = json.loads(line)
        action = request.get('action')
        slot = heartbeat if action == 'tree' else history if action == 'history' else None
        if action == 'frame' and request.get('standby') is True:
            slot = standby
        if slot is not None:
            if not slot.acquire(blocking=False):
                value = {'skipped':True} if slot is standby else {'error':'busy'}
                emit({'id':request['id'], 'value':value})
                continue
            threading.Thread(target=respond, args=(request,slot), daemon=True).start()
        else:
            respond(request)
