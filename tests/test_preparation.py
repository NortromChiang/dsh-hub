import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'scripts'))
from hub_config import tomllib,validate
from prepare_projects import prepare
from project_runtime import write_projection


class PrepareTest(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name).resolve()
        self.data=self.root/'desktop'
        self.output=self.root/'proposal'
        self.ws=self.data/'storages/workspace.json'
        self.ws.parent.mkdir(parents=True)
        cfg=tomllib.loads((ROOT/'config/projects.example.toml').read_text())
        cfg['desktop']['data_dir']=str(self.data)
        self.project=self.root/'sample'
        self.project.mkdir()
        cfg['projects'][0]['path']=str(self.project)
        self.cfg=validate(cfg)
        self.wid=self.cfg['local'][0]['workspaceId']
        write_projection(self.ws,dict(tables=dict(workspaces={self.wid:dict(
            defaultEnvironmentId='test',sessionIds=['not-in-output'])},
            environments={'test':dict(resources=[dict(kind='dir',path=str(self.project))])})))
        self.source=self.root/'tools.json'
        write_projection(self.source,dict(sources=[dict(id='tools',kind='codex',command='/tools/codex',
            cwd='/workspace',codexHome='/workspace/config')]))

    def test_stages_only_bindings_and_refuses_replacement(self):
        before=self.ws.read_bytes()
        runtime=prepare(self.cfg,self.output,self.source)
        self.assertEqual(self.ws.read_bytes(), before)
        self.assertFalse((self.data/'desktop-projects').exists())
        self.assertEqual(len(runtime['remote'][0]['projects']),2)
        self.assertEqual(runtime,json.loads((self.output/'desktop-projects/hub-runtime.json').read_bytes()))
        for path in self.output.rglob('*'):
            self.assertEqual(path.stat().st_mode & 0o077,0)
            if path.is_file():
                for private in ('not-in-output','identity_file','example.invalid'):
                    self.assertNotIn(private,path.read_text())
        with self.assertRaises(ValueError):
            prepare(self.cfg,self.output,self.source)

    def test_no_live_target_or_partial_proposal_on_conflict(self):
        with self.assertRaises(ValueError):
            prepare(self.cfg,self.data/'desktop-projects',self.source)
        with self.assertRaises(ValueError):
            prepare(self.cfg,self.output)
        self.cfg['local'][0]['path']=str(self.root)
        with self.assertRaises(ValueError):
            prepare(self.cfg,self.output,self.source)
        self.assertFalse(self.output.exists())

    def test_pure_local_without_subscription_tools(self):
        self.cfg['remote']=[]
        self.cfg['desktop']['providers']['codex']='disabled'
        self.assertEqual(prepare(self.cfg,self.output)['remote'],[])
