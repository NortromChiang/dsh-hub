import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from project_runtime import projection, write_projection


class ProjectMap(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        store = self.home / 'desktop-projects'
        desktop = dict(data_dir=str(self.home), installation=store/'installation.json',
                       catalog=store/'catalog/config.json', local_ids=['main', 'journal'])
        self.config = dict(desktop=desktop, remote=[
            dict(label='west', profile='r1', state='legacy', credential='must-not-appear'),
            dict(label='east', profile='r2', state='stable')])
        self.projects = []
        workspaces = {}
        for name in ['main', 'journal', 'other']:
            path = self.home / name
            path.mkdir()
            workspaces['ws-'+name] = dict(path=str(path))
            self.projects.append(dict(projectId=name, workspaceId='ws-'+name, roots=[str(path)]))
        self.save(desktop['installation'], dict(repo=str(self.home/'main'), version=1,
                                                tree=dict(hosts=['east', 'west'])))
        self.save(desktop['catalog'], dict(projects=self.projects))
        self.save(self.home/'storages/workspace.json', dict(tables=dict(workspaces=workspaces)))

    def save(self, path, data):
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.write_text(json.dumps(data))
        path.chmod(0o600)

    def test_private_export_is_exclusive_and_omits_unrelated_fields(self):
        data = projection(self.config)
        self.assertEqual([r['profile'] for r in data['remote']], ['r2', 'r1'])
        self.assertEqual(len(data['local']), 2)
        dest = self.home/'out'
        write_projection(dest, data)
        self.assertEqual(dest.stat().st_mode & 0o777, 0o600)
        self.assertNotIn('must-not-appear', dest.read_text())
        self.assertNotIn('other', dest.read_text())
        with self.assertRaises(FileExistsError):
            write_projection(dest, data)

    def test_mismatches_fail_closed(self):
        self.config['remote'][0]['profile'] = 'r2'
        with self.assertRaises(ValueError):
            projection(self.config)
        self.config['remote'][0]['profile'] = 'r1'
        self.projects[0]['workspaceId'] = 'ws-other'
        self.save(self.config['desktop']['catalog'], dict(projects=self.projects))
        with self.assertRaises(ValueError):
            projection(self.config)
