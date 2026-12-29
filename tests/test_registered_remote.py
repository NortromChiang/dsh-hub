"""No SSH, Host, account, or desktop process is used in these tests."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'scripts'))
import hub_config
from dsh_tree.observer import Observer, ConfigurationError, registered_roots
from project_runtime import write_projection


class RegisteredRemote(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.home = Path(t.name).resolve()
        raw = hub_config.tomllib.loads((ROOT/'config/projects.example.toml').read_text())
        raw['desktop']['data_dir'] = str(self.home)
        raw['hosts'][0].update(providers={'codex':'direct'}, proxy_ports={})
        for row in raw['projects']:
            d = self.home / (row['id'] + " A's workspace")
            d.mkdir()
            row['path'] = str(d)
        cfg = hub_config.validate(raw)
        self.host, = cfg['remote']
        self.bindings = self.host['projects']
        self.catalog = dict(hostId='compute', projects=[
            dict(projectId=p['projectId'], workspaceId=p['workspaceId'], roots=[p['path']])
            for p in self.bindings], sources=[dict(kind='codex')])
        self.env = dict(DSH_PROJECT_SCHEMA='2', DSH_CODEX_MODE='direct', DSH_AGY_MODE='disabled',
                        DSH_PROJECT_BINDINGS=json.dumps(self.bindings), DSH_CATALOG_ID='compute',
                        hostId='compute', codexPort='0', agyPort='0', stage='r1', base=str(self.home),port='38101')
        self.mapping = self.home/'desktop-projects/hub-runtime.json'
        self.mapping.parent.mkdir()
        self.payload = dict(version=2,remote=[dict(profile='r1', hostId='compute', host='lab',
                                                     state='compute-web', projects=self.bindings)])
        write_projection(self.mapping,self.payload)
        spec = importlib.util.spec_from_file_location('isolated_remote',ROOT/'scripts/dsh_remote.py')
        self.remote = importlib.util.module_from_spec(spec)
        with patch.object(hub_config,'load',return_value=cfg):
            spec.loader.exec_module(self.remote)
        self.remote.eval_root = self.home/'runtime'

    def test_connection_requires_installed_mapping_and_quotes_roots(self):
        r = self.remote.Remote(1)
        self.assertEqual(r.projects,self.bindings)
        self.assertEqual(r.providers,{'codex':'direct','agy':'disabled'})
        self.assertIn('StrictHostKeyChecking=yes',r.ssh)
        self.assertIn('IdentitiesOnly=yes',r.ssh)
        self.assertNotIn('identity_file',r.preamble)
        # Parse only the data assignments in an empty, isolated environment.
        script = '\n'.join(x for x in r.preamble.splitlines() if x.startswith('export DSH_PROJECT_BINDINGS='))
        rendered=subprocess.check_output(['bash','-c',script+'\nprintf %s "$DSH_PROJECT_BINDINGS"'],
                                         env={'HOME':str(self.home)})
        self.assertEqual(json.loads(rendered), self.bindings)
        for n in (0,2,-1):
            with self.assertRaises(RuntimeError):
                self.remote.Remote(n)
        self.payload['remote'][0]['hostId']='wrong'
        self.mapping.write_text(json.dumps(self.payload))
        with self.assertRaises(RuntimeError):
            self.remote.Remote(1)

    def test_multiple_primary_roots_and_first_host_id(self):
        (self.home/'catalog').mkdir()
        (self.home/'catalog/config.json').write_text(json.dumps(self.catalog))
        (self.home/'stage-id').write_text('wrong')
        with patch.dict(os.environ,self.env):
            with self.assertRaises(ConfigurationError):
                Observer('r1')
            (self.home/'stage-id').write_text('compute')
            server=Observer('r1')
            self.assertEqual(server.primary_roots,{p['path'] for p in self.bindings})
            (self.home/'runtime').mkdir()
            (self.home/'runtime/web.pid').write_text('100')
            server.pid='100'
            server.post=lambda *a: self.catalog
            registry=dict(tables=dict(workspaces={p['workspaceId']:dict(title=p['projectId'],
                sessionIds=[],path=p['path']) for p in self.bindings}))
            self.assertEqual([p['primary'] for p in server.memberships(registry)],[True,True])
            for field, value in [('workspaceId','another'),('roots',['/another']),('projectId','missing')]:
                bad=copy.deepcopy(self.catalog)
                bad['projects'][1][field]=value
                with self.assertRaises(ConfigurationError):
                    registered_roots(bad)
            for sources in ([],[dict(kind='codex',proxy='http://localhost:18001')],
                            [dict(kind='codex'),dict(kind='agy')]):
                with self.assertRaises(ConfigurationError):
                    registered_roots(dict(self.catalog,sources=sources))

    def test_disabled_is_not_a_failed_route_and_does_not_open_sockets(self):
        with patch.dict(os.environ,self.env), patch('socket.create_connection',side_effect=AssertionError):
            obs=Observer.__new__(Observer)
            obs.check_process=lambda:None
            obs.launch_env=dict(CODINGNS_CODEX_PROXY='direct',CODINGNS_ANTIGRAVITY_PROXY='disabled')
            obs.config=self.catalog
            obs.probe_due=0
            obs.proxy_up={}
            obs.pid='synthetic-test'
            self.assertEqual(obs.routes(),dict(codex=True,agy=False))
            obs.memberships=lambda:self.bindings
            obs.post=lambda path,request,timeout:request
            query=dict(action='history',projectId='training',workspaceId=self.bindings[0]['workspaceId'],
                       limit=10,refresh=True)
            self.assertTrue(obs.query(query)['refresh'])
            obs.launch_env['CODINGNS_CODEX_PROXY']='http://localhost:18001'
            self.assertEqual(obs.query(query),dict(error='route-unavailable'))
            os.environ['DSH_CODEX_MODE']='disabled'
            obs.launch_env['CODINGNS_CODEX_PROXY']='disabled'
            obs.config['sources']=[]
            self.assertTrue(obs.query(query)['refresh'])

    def test_launch_modes_are_explicit(self):
        shell=(ROOT/'scripts/dsh_desktop/launch-remote-web.sh').read_text()
        selectors=shell[shell.index('subscription_route()'):shell.index('export XDG_')]
        for mode,port,expected in [('proxy',18001,'http://127.0.0.1:18001'),('disabled',0,'disabled'),
                                   ('direct',0,'direct'),('unknown',0,None),('proxy',0,None)]:
            result=subprocess.run(['bash','-c','set -eu\n'+selectors+'echo "$CODINGNS_CODEX_PROXY"'],
                env=dict(DSH_CODEX_MODE=mode,DSH_AGY_MODE='disabled',codexPort=str(port),agyPort='0'),
                capture_output=True,text=True)
            self.assertEqual(result.returncode==0,expected is not None)
            if expected:
                self.assertEqual(result.stdout.strip(),expected)
