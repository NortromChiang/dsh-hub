"""All files, paths and identities in these tests are temporary fixtures."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from hub_config import validate, tomllib, guest_slot, report_scope
from project_runtime import check_routes, projection


def example(name):
    return tomllib.loads((ROOT / 'config' / (name + '.example.toml')).read_text())


class RegistryTests(unittest.TestCase):
    def test_legacy_counts_and_stage_continuity(self):
        for local, remote in ((1, 0), (1, 1), (2, 3), (2, 6), (3, 8)):
            with self.subTest(local=local, remote=remote):
                old = example('dsh')
                old['desktop']['local_ids'] = ['app%d' % i for i in range(local)]
                for i in range(7, remote+1):
                    old['remote'].append(dict(old['remote'][-1], profile='r%d' % i, label='lab%d' % i,
                        hostDisplayName='lab%d' % i, projectId='code%d' % i, hostId='managed:lab%d' % i,
                        port=38100+i, catalog_id='lab%d' % i))
                old['remote'] = old['remote'][:remote]
                self.assertEqual(len(validate(old)['remote']), remote)
        old['remote'][1]['profile']='r99'
        with self.assertRaises(ValueError):
            validate(old)

    def test_minimal_and_shared_host(self):
        config = validate(example('local'))
        self.assertEqual(config['remote'], [])
        self.assertEqual(config['desktop']['providers'], {'codex':'disabled','agy':'disabled'})
        mixed = validate(example('projects'))
        self.assertEqual(len(mixed['local']), 1)
        host, = mixed['remote']
        self.assertEqual([p['projectId'] for p in host['projects']], ['training', 'evaluation'])
        self.assertEqual(host['providers'], {'codex':'proxy','agy':'direct'})

    def test_invalid_registration(self):
        for target, key, value in [
            ('root','version',True), ('root','version',3), ('root','projects',[]),
            ('project','workspace_id','invalid'), ('project','host','missing'),
            ('project','path','/some/../where'), ('project','path','folder'),
            ('project','id','training'), ('project','path','/workspace/training'),
            ('project','workspace_id','00000000-0000-4000-8000-000000000002'),
            ('ssh','address','-oProxyCommand=bad'), ('ssh','port',True), ('ssh','password','bad'),
            ('ssh','user','name@host'), ('host','providers',{'agy':'unknown'}),
            ('host','proxy_ports',{}), ('host','proxy_ports',{'codex':38101}),
            ('host','proxy_ports',{'codex':18101,'agy':18102}), ('host','label','Mac'),
            ('host','state','../folder'), ('host','id','local'),
        ]:
            cfg = example('projects')
            host = cfg['hosts'][0]
            {'root':cfg, 'project':cfg['projects'][2], 'host':host, 'ssh':host['ssh']}[target][key] = value
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                validate(cfg)

    def test_stable_host_ids_when_order_changes(self):
        c = example('projects')
        c['hosts'].append(dict(c['hosts'][0], id='another', label='lab-two', state='separate', port=38102))
        c['projects'].append(dict(c['projects'][1], host='another'))
        first = validate(c)['remote']
        c['hosts'].reverse()
        second = validate(c)['remote']
        self.assertEqual(first[0]['projects'], second[1]['projects'])
        self.assertEqual(first[0]['hostId'], second[1]['hostId'])
        self.assertNotEqual(first[0]['profile'], second[1]['profile'])
        before = dict(version=2,remote=first)
        after = dict(version=2,remote=second)
        self.assertEqual(guest_slot(before,1), guest_slot(after,2))
        self.assertNotEqual(guest_slot(before,1), guest_slot(after,1))
        for key in ('id','label','state','port'):
            dup = copy.deepcopy(c)
            dup['hosts'][0][key] = dup['hosts'][1][key]
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate(dup)

    def test_report_identity_changes_with_the_registration(self):
        self.assertEqual(report_scope(validate(example('dsh'))), '')
        cfg = validate(example('projects'))
        original = report_scope(cfg)
        self.assertEqual(len(original), 64)
        self.assertEqual(original, report_scope(copy.deepcopy(cfg)))
        cfg['remote'][0]['ssh']['address'] = 'another.example.invalid'
        self.assertNotEqual(original, report_scope(cfg))

    def test_explicit_routes_only(self):
        modes = dict(codex='direct', agy='disabled')
        check_routes(modes,[dict(kind='codex')])
        for rows in ([], [dict(kind='codex',proxy=None)], [dict(kind='agy'),dict(kind='codex')]):
            with self.assertRaises(ValueError):
                check_routes(modes,rows)
        modes['codex']='proxy'
        check_routes(modes,[dict(kind='codex',proxy='http://127.0.0.1:18001')])
        for bad in ['http://example.invalid:99','http://localhost:65536','https://localhost:9000']:
            with self.assertRaises(ValueError):
                check_routes(modes,[dict(kind='codex',proxy=bad)])

    def test_projection_matrix(self):
        for local, remote in ((0,1), (1,0), (1,1), (4,1)):
            with self.subTest(local=local, remote=remote), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                c = example('projects')
                c['desktop'] = dict(data_dir=str(root))
                c['hosts'] = c['hosts'][:remote]
                c['projects'] = c['projects'][1:] if remote else []
                entries = []
                workspaces = {}
                for i in range(local):
                    folder = root/('folder-%d' % i)
                    folder.mkdir()
                    wid = '10000000-0000-4000-8000-%012d' % i
                    c['projects'].append(dict(host='local',id=folder.name,workspace_id=wid,path=str(folder)))
                    entries.append(dict(projectId=folder.name,workspaceId=wid,roots=[str(folder)]))
                    workspaces[wid] = dict(path=str(folder))
                cfg = validate(c)
                def save(path, data):
                    path.parent.mkdir(parents=True,exist_ok=True)
                    path.write_text(json.dumps(data))
                    path.chmod(0o600)
                if local:
                    save(root/'storages/workspace.json',dict(tables=dict(workspaces=workspaces)))
                store = root/'desktop-projects'
                save(store/'installation.json',dict(version=1,repo=str(root)))
                save(store/'catalog/config.json',dict(hostId='desktop',projects=entries,sources=[]))
                exported = projection(cfg)
                self.assertEqual(len(exported['remote']),remote)
                self.assertEqual(exported['local'],cfg['local'])
                self.assertEqual(exported['version'],2)
                for forbidden in ('identity_file','address','ssh','proxy_ports','example.invalid'):
                    self.assertNotIn(forbidden,json.dumps(exported))
                if local:
                    cfg['local'][0]['path'] = str(root)
                    with self.assertRaises(ValueError):
                        projection(cfg)
                else:
                    save(store/'installation.json',dict(version=1,repo=str(root),tree=dict(hosts=['unexpected'])))
                    with self.assertRaises(ValueError):
                        projection(cfg)
