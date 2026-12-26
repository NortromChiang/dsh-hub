import copy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from dsh_guard.workspace_migration import directory_view


class Migration(unittest.TestCase):
    def setUp(self):
        self.v2 = {'unit': {'name': 'workspace', 'version': 2},
                   'global': {'workspaceIds': ['b', 'a'], 'initialized': True, 'archivedSessionIds': ['first'],
                              'pinnedSessionIds': ['second'], 'defaultWorkspaceId': 'a'},
                   'tables': {'workspaces': {
                       'a': dict(title='项目', path='/a', sessionIds=['second', 'first'], createdAt='t', updatedAt='n'),
                       'b': dict(title='QA', path='/b', sessionIds=[], createdAt='t', updatedAt='n')}}}
        self.v3 = copy.deepcopy(self.v2)
        self.v3['unit']['version'] = 3
        envs = self.v3['tables']['environments'] = {}
        for wid, row in self.v3['tables']['workspaces'].items():
            row['defaultEnvironmentId'] = 'e-' + wid
            envs['e-' + wid] = dict(createdAt='t', updatedAt='t', resources=[dict(kind='dir', path=row.pop('path'))])

    def test_order_ownership_and_metadata_survive_projection(self):
        original = copy.deepcopy(self.v3)
        self.assertEqual(directory_view(self.v3), self.v2)
        self.assertEqual(self.v3, original)
        self.v3['tables']['workspaces']['a']['sessionIds'].reverse()
        self.assertNotEqual(directory_view(self.v3), self.v2)

    def test_no_downgrade_when_new_data_cannot_be_represented(self):
        for change in (lambda t: t['environments'].pop('e-b'),
                       lambda t: t['workspaces']['a'].update(defaultEnvironmentId='e-b'),
                       lambda t: t['environments']['e-b'].update(updatedAt='new'),
                       lambda t: t['environments']['e-a']['resources'].append(dict(kind='dir', path='/extra')),
                       lambda t: t['environments']['e-a']['resources'][0].update(path='/qa/../tmp'),
                       lambda t: t['workspaces']['a'].update(extra=True)):
            value = copy.deepcopy(self.v3)
            change(value['tables'])
            with self.assertRaises(ValueError):
                directory_view(value)
