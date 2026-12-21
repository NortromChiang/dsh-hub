"""Prove release gates run before any host access or profile mutation."""
from contextlib import redirect_stderr, redirect_stdout
import io
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'scripts'))
import check_hub
import dsh_guard
import hub_config
import hub_skill
from dsh_guard import deploy


class ReleaseChecks(unittest.TestCase):
    def setUp(self):
        sandbox = tempfile.TemporaryDirectory()
        self.addCleanup(sandbox.cleanup)
        root = Path(sandbox.name).resolve()
        self.home = root/'absent'
        self.out = io.StringIO()
        for p in (patch.dict(os.environ, HOME=str(self.home)), patch.object(check_hub, 'TMP', root),
                  patch.object(dsh_guard, "workflows_mac", create=True), patch.object(sys, 'path', sys.path.copy())):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(os.umask, os.umask(0o077))

    def test_full_release_and_explicit_check_fail_before_access(self):
        for flags in (['--mac', '--tests'], ['--skill'], ['--candidate', '--skill']):
            with self.subTest(flags=flags), patch.object(sys, 'argv', ['check_hub.py', *flags]), \
                    patch.object(check_hub, 'inspect') as inspect, patch.object(check_hub, 'test') as test, \
                    redirect_stderr(self.out), self.assertRaises(SystemExit) as error:
                check_hub.main()
            self.assertEqual(error.exception.code, 1)
            self.assertIn('Missing or stale', self.out.getvalue())
            inspect.assert_not_called()
            test.assert_not_called()
        self.assertFalse(self.home.exists())

    def test_clean_checkout_candidate_and_read_only_diagnostics(self):
        for flags in ([], ['--candidate', '--mac', '--tests'], ['--mac']):
            with self.subTest(flags=flags), patch.object(sys, 'argv', ['check_hub.py', *flags]), \
                    patch.object(check_hub, 'inspect') as inspect, patch.object(check_hub, 'test'), \
                    patch.object(hub_skill, 'check', side_effect=AssertionError), redirect_stdout(self.out):
                check_hub.main()
                inspect.assert_called_once_with(offline=flags != ['--mac'])
        self.assertFalse(self.home.exists())

    def test_cold_stage_and_ready_reject_before_private_config(self):
        for action in ('stage', 'ready'):
            with self.subTest(action=action), patch.object(sys, 'argv', ['deploy.py', '--previous', 'unused', action]), \
                    patch.object(hub_config, 'load') as load, redirect_stdout(self.out), self.assertRaises(SystemExit):
                deploy.main()
            load.assert_not_called()
            self.assertIn('Missing or stale', self.out.getvalue())

    def test_recovery_and_post_shutdown_do_not_depend_on_skill(self):
        for flags in (['--rollback', 'ready'], ['--rollback', 'activate'], ['activate'], ['audit']):
            with self.subTest(flags=flags), patch.object(sys, 'argv', ['deploy.py', '--previous', 'unused', *flags]), \
                    patch.object(hub_config, 'load', return_value={'desktop': {}}), \
                    patch.object(deploy, 'Deployment') as fake, redirect_stdout(self.out), \
                    patch.object(hub_skill, 'check', side_effect=AssertionError):
                fake.return_value.run.return_value = {}
                deploy.main()
                fake.return_value.run.assert_called_once_with(flags[-1])
