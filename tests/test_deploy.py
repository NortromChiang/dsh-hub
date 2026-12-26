"""Synthetic metadata, fake Host/installer, real files, queue comparison and APFS exchange."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from dsh_guard import deploy as d


def store(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.write_text(json.dumps(value))
    path.chmod(0o600)


def data(path):
    return json.loads(path.read_bytes())


def idle():
    queue = dict.fromkeys(('active', 'unknown', 'steps', 'jobs', 'approvals', 'tools', 'claimed',
                           'pendingClaims', 'interruptedClaims', 'nextTurn', 'nextStep', 'queued',
                           'scheduledContext'), 0)
    queue.update(clear=True, notices=[], files=1)
    return dict(queue=queue, pending={'receipt':0}, workflows=dict(active=0,unsettled=0),
                hmrIdle=True, receiptDigests={}, schedules=0)


class Checks(unittest.TestCase):
    def test_queue_must_be_empty_even_for_a_context_notice(self):
        d.approved_idle(idle())
        for key in idle()['queue']:
            state = idle()
            state['queue'][key] = False if key == 'clear' else 1
            if key == 'files':
                continue
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                d.approved_idle(state)
        for name, key in [('workflows','active'), ('workflows','unsettled'), ('pending','receipt')]:
            state = idle()
            state[name][key] = 1
            with self.assertRaises(RuntimeError):
                d.approved_idle(state)

    def test_previous_file_is_resolved_from_the_profile_and_compared_to_manifest(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            path = root/'package.tgz'
            path.write_bytes(b'fixture')
            rows = {'@example/sample':dict(file=path.name, sha256=d.digest(path), directory='../unrelated')}
            store(root/'package.json', dict(dependencies={'@example/sample':'file:'+str(path)}))
            self.assertEqual(d.prior_files(root, rows), {'@example/sample':path})
            path.write_bytes(b'changed')
            with self.assertRaises(RuntimeError):
                d.prior_files(root, rows)


class FakeHost:
    NODE = Path(shutil.which('node') or 'node')
    CONFIG = ('cordis.yml','cordis.patch.yml','pnpm-workspace.yaml')
    METADATA = ('package.json','pnpm-lock.yaml')
    CONTROL = ('storages/schedule.json','desktop-projects/hub-runtime.json')
    SYNTHETIC_SETTINGS = 'isolated-only'
    closed = False
    pid = 1

    def __init__(self, root):
        self.HUB, self.HOME, self.store = root/'repo', root/'desktop', root/'private'
        self.PROFILE = self.HOME / 'profiles/desktop'
        self.previous = root/'old.json'
        for version, dest, archive in [('1',self.previous,root/'archives/old.tgz'),
                                       ('2',self.HUB/'release/manifest.json',self.HUB/'release/latest/new.tgz')]:
            store(archive, {'version':version})
            row = dict(file=archive.name, sha256=d.digest(archive), version=version)
            store(dest, dict(profiles=dict(mac={'@fixture/sample':row})))
        for key in self.CONFIG + self.METADATA:
            store(self.PROFILE/key, 'settings')
        store(self.PROFILE/'package.json', dict(dependencies={'@fixture/sample':'file:'+str(root/'archives/old.tgz')}))
        store(self.PROFILE/'node_modules/plugin.json', {'version':'1'})
        store(self.HOME/'storages/schedule.json', dict(tables=dict(tasks={})))
        store(self.HOME/'desktop-projects/hub-runtime.json', {'version':1})
        store(self.HOME/'sessions/a/b/session.v4.jsonl', {'type':'session/start'})
        with closing(sqlite3.connect(self.HOME/'desktop-projects/test.sqlite')) as db:
            db.execute('CREATE TABLE fixture(a)')
        self.config = dict(store=str(self.store),data_dir=str(self.HOME))

    def signed(self): pass
    def reject_escaping_links(self, path): pass
    def directory(self, path): return path
    def db(self, path): return closing(sqlite3.connect(path.as_uri()+'?mode=ro', uri=True))
    def packages(self):
        _, rows = d.manifest(self.HUB/'release/manifest.json')
        return rows, {k:self.store/'packages'/v['sha256']/v['file'] for k,v in rows.items()}
    def queue(self, home): return idle()['queue']
    def outstanding(self, home): return idle()['pending'], {}
    def workflows(self, home): return idle()['workflows']
    def daily_process(self): return [100,self.pid]
    def journal_status(self, home, pid): return {'clean':True}
    def state(self):
        return dict(idle(), pid=self.daily_process(), config={k:d.digest(self.HOME/k) for k in self.CONTROL})
    def fingerprint(self, directory):
        return hashlib.sha256(json.dumps({str(p.relative_to(directory)):d.digest(p)
            for p in directory.rglob('*') if p.is_file()}, sort_keys=True).encode()).hexdigest()
    def profile_state(self, profile, rows, files):
        if d.prior_files(profile, rows) != files:
            raise RuntimeError('fixture-source')
        versions = {k:v['version'] for k,v in rows.items()}
        if data(profile/'node_modules/plugin.json')['version'] != versions['@fixture/sample']:
            raise RuntimeError('fixture-module')
        return dict(meta={k:d.digest(profile/k) for k in self.CONFIG+self.METADATA},
                    packages=versions,modules=self.fingerprint(profile/'node_modules'))
    def verify_isolated(self, installed, profile):
        return dict(verified=(profile/'cordis.patch.yml').read_text()==self.SYNTHETIC_SETTINGS)
    def validate_services(self, replay):
        if replay != {'verified':True}:
            raise RuntimeError('fixture-replay')


class ColdFixture(d.Deployment):
    def closed(self):
        if not self.mac.closed:
            raise RuntimeError('still-running')
    def install_offline(self, root, profile, source, files):
        source['dependencies'] = {k:'file:'+str(path) for k,path in files.items()}
        store(profile/'package.json', source)
        store(profile/'node_modules/plugin.json', {'version':'2'})


@unittest.skipUnless(sys.platform == 'darwin', 'requires macOS renamex_np')
class Exchange(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.mac = FakeHost(Path(tmp.name).resolve())
        self.runbook = ColdFixture(self.mac, self.mac.config, self.mac.previous)
        for action in ('stage','backup','ready'):
            self.runbook.run(action)

    def test_activation_and_rollback_keep_current_preferences_and_data(self):
        m = self.mac
        with self.assertRaisesRegex(RuntimeError,'still-running'):
            self.runbook.run('activate')
        for job, version in [(self.runbook,'2'),(ColdFixture(m,m.config,m.previous,rollback=True),'1')]:
            if job.reverse:
                store(m.PROFILE/'cordis.patch.yml','fresh')
                store(m.HOME/'sessions/a/b/session.v4.jsonl',{'type':'session/later'})
                job.run('backup')
                job.run('ready')
            m.closed = True
            job.run('activate')
            self.assertEqual(data(m.PROFILE/'node_modules/plugin.json')['version'], version)
            m.closed = False
            m.pid += 1
            self.assertTrue(job.run('audit')['replacedHost'])
        self.assertEqual(data(m.PROFILE/'cordis.patch.yml'), 'fresh')
        self.assertEqual(data(m.HOME/'sessions/a/b/session.v4.jsonl'), {'type':'session/later'})

    def test_new_content_before_or_during_exchange_is_never_overwritten(self):
        self.mac.closed = True
        session = self.mac.HOME/'sessions/a/b/session.v4.jsonl'
        old = session.read_bytes()
        store(session, {'type':'unexpected'})
        with self.assertRaisesRegex(RuntimeError, 'session-content-changed'):
            self.runbook.run('activate')
        session.write_bytes(old)
        before = self.mac.fingerprint(self.mac.PROFILE)
        with patch.object(self.runbook, 'continuity', side_effect=[{}, RuntimeError('late-change')]):
            with self.assertRaisesRegex(RuntimeError, 'late-change'):
                self.runbook.run('activate')
        self.assertEqual(self.mac.fingerprint(self.mac.PROFILE), before)
        self.assertFalse((self.runbook.archive/'activated.json').exists())

    def test_stale_readiness_and_nearby_schedules_block_activation(self):
        self.mac.closed = True
        with patch.object(d.time, 'time', return_value=0):
            with self.assertRaisesRegex(RuntimeError,'stale-readiness'):
                self.runbook.run('activate')
        store(self.mac.HOME/'storages/schedule.json', dict(tables=dict(tasks={
            'due':dict(status='active',record=dict(scheduledAt='2000-01-01T00:00:00Z'))})))
        with self.assertRaisesRegex(RuntimeError,'schedule-due'):
            self.runbook.run('activate')


class HostTransition(unittest.TestCase):
    def test_retirement_is_exclusive_to_one_pinned_source_and_role_set(self):
        old = d.TARGET_PACKAGES | {'@example/retired'}
        self.assertEqual(d.paired_membership(d.PRIOR_MANIFEST, old, d.TARGET_PACKAGES), '@example/retired')
        for base, prior, next_set in [('wrong', old, d.TARGET_PACKAGES),
                                     (d.PRIOR_MANIFEST, old | {'extra'}, d.TARGET_PACKAGES),
                                     (d.PRIOR_MANIFEST, old, set(list(d.TARGET_PACKAGES)[1:]))]:
            with self.assertRaises(RuntimeError):
                d.paired_membership(base, prior, next_set)

    def test_arbitrary_pnpm_changes_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            a, b = root/'live', root/'staged'
            a.write_text('autoInstallPeers: false\n')
            b.write_text(a.read_text()+'minimumReleaseAgeExclude:\n  - other\n')
            with self.assertRaisesRegex(RuntimeError,'unexpected-pnpm-preferences'):
                d.preserve_workspace_settings(a, b)
            self.assertNotEqual(b.read_bytes(), a.read_bytes())


@unittest.skipUnless(sys.platform == 'darwin', 'requires macOS renamex_np')
class PairedExchange(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        m = self.mac = FakeHost(root)
        self.spare = m.store/'pending'/'Fixture.app'
        m.APP = root/'Fixture.app'
        m.CONTROL = (*m.CONTROL,d.WORKSPACE)
        store(m.APP/'version',d.PRIOR_HOST)
        store(self.spare/'version',d.TARGET_HOST)
        m.signed_at = lambda app,version: self.assertEqual(data(app/'version'),version)
        m.manifest = lambda: data(m.HUB/'release/manifest.json')
        m.verify_isolated = lambda installed,profile,app: dict(verified=app == self.spare)
        next_release=m.manifest()
        next_release['host']=d.TARGET_HOST
        store(m.HUB/'release/manifest.json',next_release)
        prev=data(m.previous)
        prev['host']=d.PRIOR_HOST
        extra=root/'archives/retired.tgz'
        store(extra,'retired')
        prev['profiles']['mac']['@fixture/retired']=dict(file=extra.name,sha256=d.digest(extra),version='1')
        store(m.previous,prev)
        pkg=data(m.PROFILE/'package.json')
        pkg['dependencies']['@fixture/retired']='file:'+str(extra)
        pkg['dsh']=dict(profile=dict(bundles=list(pkg['dependencies'])))
        store(m.PROFILE/'package.json',pkg)
        store(m.HOME/d.WORKSPACE,dict(unit=dict(name='workspace',version=2),
              tables=dict(workspaces={}),**{'global':dict(workspaceIds=[])}))
        self.start_patch('PRIOR_MANIFEST',d.digest(m.previous))
        self.start_patch('TARGET_PACKAGES',{'@fixture/sample'})
        self.job=self.new_job()
        for step in ('stage','backup','ready'):
            self.job.run(step)

    def start_patch(self, key, value):
        p = patch.object(d,key,value)
        p.start()
        self.addCleanup(p.stop)

    def new_job(self, reverse=False):
        m=self.mac
        return ColdFixture(m,m.config,m.previous,rollback=reverse,paired_app=self.spare)

    def test_recovery_preserves_current_registry_and_config(self):
        m=self.mac
        m.closed=True
        self.job.run('activate')
        m.closed=False
        m.pid+=1
        file=m.HOME/d.WORKSPACE
        new=data(file)
        new['unit']['version']=3
        new['tables']['environments']={}
        store(file,new)
        self.assertTrue(self.job.run('audit')['replacedHost'])
        # A user change after the upgrade must survive reversal.
        new['global']['pinnedSessionIds']=['current']
        store(file,new)
        before=file.read_bytes()
        reverse=self.new_job(True)
        for step in ('backup','ready'):
            reverse.run(step)
        m.closed=True
        reverse.run('activate')
        m.closed=False
        m.pid+=1
        self.assertTrue(reverse.run('audit')['replacedHost'])
        self.assertEqual(data(file)['global']['pinnedSessionIds'], ['current'])
        self.assertEqual((reverse.archive/'current-v3.json').read_bytes(),before)

    def test_late_failure_restores_both_directories(self):
        m=self.mac
        m.closed=True
        old=m.fingerprint(m.PROFILE)
        with patch.object(self.job,'continuity',side_effect=[{}, RuntimeError('failed-late')]):
            with self.assertRaisesRegex(RuntimeError,'failed-late'):
                self.job.run('activate')
        self.assertEqual(m.fingerprint(m.PROFILE),old)
        self.job.check_apps()
