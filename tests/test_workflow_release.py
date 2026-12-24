"""A candidate must include both subscription adapters and the complete collaboration runtime."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
with patch.object(sys, 'path', [str(ROOT/'scripts'), str(ROOT/'scripts/dsh_guard'), *sys.path]):
    from dsh_guard import workflows_release as release, workflows_mac as mac, verify


def packages(ux=30, version='1.0.0'):
    return {'profiles': {role: {
        verify.CODING: {'version': f'0.2.3-beta.10.ux.{ux}'},
        verify.WORKFLOWS: {'version': version, 'file': f'local-dsh-workflows-{version}.tgz'}
    } for role in ('mac', 'linux')}}


class CollaborationRelease(unittest.TestCase):
    def test_rejects_an_incomplete_pair_and_accepts_the_original_rollback(self):
        self.assertEqual(verify.workflow_bundle(packages())['version'], '1.0.0')
        self.assertEqual(verify.workflow_bundle(packages(31, '1.1.0'))['version'], '1.1.0')
        with self.assertRaisesRegex(RuntimeError, 'workflow Plan adapter'):
            verify.workflow_bundle(packages(30, '1.1.0'))
        self.assertEqual(verify.workflow_bundle(packages(29, '0.3.2'))['version'], '0.3.2')
        with self.assertRaisesRegex(RuntimeError, 'scoped subscription tools'):
            verify.workflow_bundle(packages(29))
        different = packages()
        different['profiles']['linux'][verify.CODING]['version'] = '0.2.3-beta.10.ux.29'
        with self.assertRaisesRegex(RuntimeError, 'shared package'):
            verify.workflow_bundle(different)

    def test_roles_and_bridge_modules_and_tests_are_required(self):
        root = ROOT/'source/plugins/workflows'
        _, tree = release.inspect_source(root)
        for path in release.TEAM_RUNTIME | release.TEAM_TESTS | release.PLAN_RUNTIME:
            with self.subTest(path=path), patch.object(release, 'files', return_value={k:v for k,v in tree.items() if k != path}):
                with self.assertRaisesRegex(ValueError, 'Missing collaboration files'):
                    release.inspect_source(root)

    def test_both_replay_starts_require_real_workflow_tools(self):
        row = dict(configured=True, version='1.0.0', execution='native', workspace=True,
                   sessionModels=True, workflowTools=True, sourceMissing=[], cli=True)
        report = dict(clean=True, verified=True, shutdown=2, byteMatches=2, modelTurns=0, canceled=0,
                      services=[row, row.copy()])
        with patch.object(mac, 'manifest', return_value=packages()):
            mac.validate_services(report)
            del report['services'][1]['workflowTools']
            with self.assertRaisesRegex(RuntimeError, 'workflow-tools-unavailable'):
                mac.validate_services(report)
        for item in report['services']:
            item.update(version='1.1.0', workflowTools=True, workflowPlan=True)
        with patch.object(mac, 'manifest', return_value=packages(31, '1.1.0')):
            mac.validate_services(report)
            del report['services'][0]['workflowPlan']
            with self.assertRaisesRegex(RuntimeError, 'workflow-plan-unavailable'):
                mac.validate_services(report)
        for item in report['services']:
            item.update(version='0.3.2')
            item.pop('workflowTools', None)
        with patch.object(mac, 'manifest', return_value=packages(29, '0.3.2')):
            mac.validate_services(report)
