"""Exercise project enumeration and CLI boundaries using only private fixtures."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
GUARD = SCRIPTS / 'dsh_guard'
USAGE = SCRIPTS / 'dsh_f1'
OFF = dict(codex='disabled', agy='disabled')


def module(path):
    spec = importlib.util.spec_from_file_location('test_subject', path)
    result = importlib.util.module_from_spec(spec)
    with patch.object(sys, 'path', [str(GUARD), str(SCRIPTS), *sys.path]):
        spec.loader.exec_module(result)
    return result


class FleetTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()

    def test_guest_checks_registration_before_writing(self):
        # No signed application is started by importing the launcher.
        scripts = self.root / 'hub/scripts'
        target = scripts / 'dsh_desktop/desktop.mjs'
        target.parent.mkdir(parents=True)
        shutil.copyfile(SCRIPTS / 'dsh_desktop/desktop.mjs', target)
        (scripts / 'hub_config.py').write_text(
            'import json\nprint(json.dumps([None] + ["r"+str(i+1) for i in range(12)]))\n')
        for stage in ['0', '13', '02', '../1', '12']:
            result = subprocess.run(['node', str(target)], capture_output=True,
                                    env=dict(os.environ, DSH_STAGE=stage), timeout=10)
            self.assertEqual(result.returncode == 0, stage == '12')
        self.assertEqual([p.name for p in (self.root / '_tmp/dsh-runtime').iterdir()], ['r12'])

    def test_local_and_remote_routes_refuse_undeclared_fallbacks(self):
        with patch.object(sys, 'argv', ['source.py', '0']):
            source = module(USAGE / 'source.py')
        source.desktop_config = dict(data_dir=str(self.root), providers=dict(OFF, codex='direct'))
        path = self.root / 'desktop-projects/catalog/config.json'
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(dict(sources=[dict(kind='codex')])))
        path.chmod(0o600)
        with patch.dict(os.environ, HTTPS_PROXY='http://127.0.0.1:18080'):
            self.assertNotIn('HTTPS_PROXY', source.cli_env('codex'))
        with self.assertRaises(ValueError):
            source.cli_env('agy')
        path.write_text(json.dumps(dict(sources=[dict(kind='codex', proxy='http://127.0.0.1:18081')])))
        with self.assertRaises(ValueError):
            source.cli_env('codex')
        source.desktop_config['providers'] = OFF
        with patch.object(source, 'codex') as codex, patch.object(source, 'agy') as agy:
            self.assertFalse(any(source.weekly().values()))
            codex.assert_not_called()
            agy.assert_not_called()
        source.n = 12
        with patch.dict(os.environ, DSH_PROJECT_SCHEMA='2', DSH_CODEX_MODE='direct', codexPort='0',
                        DSH_AGY_MODE='proxy', agyPort='18082'):
            self.assertNotIn('HTTPS_PROXY', source.cli_env('codex'))
            self.assertEqual(source.cli_env('agy')['HTTPS_PROXY'], 'http://127.0.0.1:18082')
            with patch.dict(os.environ, agyPort='0'), self.assertRaises(ValueError):
                source.cli_env('agy')

    def test_provisional_skips_unconfigured_accounts_and_ssh(self):
        remote = SimpleNamespace(Remote=Mock(), names=['', 'lab'],
            config=dict(desktop=dict(providers=OFF), remote=[dict(providers=OFF)]))
        activity = module(USAGE / 'codex_activity.py')
        with patch.dict(sys.modules, dsh_remote=remote), patch.object(activity, 'scan_host') as scan, \
                patch.object(sys, 'path', sys.path.copy()):
            self.assertEqual(activity.provisional('a'*64, False)['sources'], [])
            scan.assert_not_called()
            remote.Remote.assert_not_called()

    def test_picker_and_probe_respect_disabled_sources(self):
        with patch.dict(sys.modules, fleet=SimpleNamespace(command=Mock())) as modules:
            picker = module(GUARD / 'picker.py')
            self.assertEqual(picker.probe_picker(SimpleNamespace(providers=OFF), 'r12'), {})
            modules['fleet'].command.assert_not_called()
        target = self.root / 'catalog.json'
        command = ['node', str(GUARD / 'cli-probe.mjs'),
                   str(SCRIPTS.parent / 'source/plugins/history-catalog/mac'), str(target), json.dumps(OFF)]
        target.write_text(json.dumps(dict(sources=[])))
        result = json.loads(subprocess.check_output(command, timeout=10))
        self.assertEqual(set(result['disabled']), set(OFF))
        target.write_text(json.dumps(dict(sources=[dict(kind='codex')])))
        self.assertNotEqual(subprocess.run(command, capture_output=True, timeout=10).returncode, 0)

    def test_new_host_needs_the_pinned_contract_of_each_enabled_provider(self):
        fake = SimpleNamespace(cli=None, probe=None, registered=None, names=[''])
        with patch.dict(sys.modules, fleet=fake, dsh_remote=SimpleNamespace(config={})):
            guard = module(GUARD / 'check.py')
        remote = SimpleNamespace(legacy=False, providers=dict(OFF, agy='direct'))
        actual = dict(agy=dict(version='1.0.0', acpList=True))
        acceptance = dict(r1=dict(cli=actual))
        guard.check_linux_cli('r12', actual, acceptance, remote)
        for invalid in ({}, dict(agy=dict(version='1.0.0', acpList=False)), dict(actual,codex={})):
            with self.assertRaises(RuntimeError):
                guard.check_linux_cli('r12', invalid, acceptance, remote)

    def test_guest_menu_accepts_unique_catalog_rows(self):
        # Replace the signed desktop module with a fixture, never launch a window.
        target = self.root / 'dsh_view.mjs'
        shutil.copyfile(SCRIPTS / 'dsh_view.mjs', target)
        (self.root / 'dsh_stage_guest.mjs').write_text(
            "export const openDesktop=async()=>({close:async()=>{},projects:JSON.parse(process.argv[2])})")
        for ids, valid in [([], False), (['a'], True), (['a', 'b', 'c', 'd'], True),
                           (['a', 'a'], False), ([''], False), ([None], False)]:
            result = subprocess.run(['node', str(target), json.dumps([dict(projectId=i) for i in ids]), '--check'],
                                    capture_output=True, env=dict(os.environ, DSH_PROJECT_MENU='1', DSH_STAGE='8'),
                                    timeout=10)
            self.assertEqual(result.returncode == 0, valid)
            self.assertEqual(b'DSH_PROJECT_READY 8' in result.stdout, valid)

    def test_local_only_collection_uses_selected_desktop_without_pilot_data(self):
        scripts = self.root / 'hub/scripts'
        (scripts / 'dsh_f1').mkdir(parents=True)
        for relative in ['dsh_remote.py', 'hub_config.py', 'project_registry.py',
                         'dsh_f1/sync.py', 'dsh_f1/source.py', 'dsh_f1/ordinary-usage.mjs']:
            shutil.copyfile(SCRIPTS / relative, scripts / relative)
        binary = self.root / '_tmp/dsh-runtime/node/bin/node'
        binary.parent.mkdir(parents=True)
        binary.symlink_to(shutil.which('node'))
        data = self.root / 'fixture-home'
        desktop = data / 'desktop-projects'
        (desktop / 'ledger').mkdir(parents=True)
        (desktop / 'catalog').mkdir()
        (data / 'storages').mkdir()
        settings = (SCRIPTS.parent / 'config/local.example.toml').read_text().replace('"~/.dsh"', json.dumps(str(data)))
        private = scripts.parent / 'dsh.local.toml'
        private.write_text(settings)
        private.chmod(0o600)
        for file, content in [
            (desktop / 'installation.json', dict(version=1, repo=str(self.root))),
            (desktop / 'catalog/config.json', dict(hostId='fixture', sources=[], projects=[])),
            (data / 'storages/workspace.json', dict(tables=dict(workspaces={}))),
        ]:
            file.write_text(json.dumps(content))
            file.chmod(0o600)
        db = desktop / 'ledger/events.sqlite'
        conn = sqlite3.connect(db)
        try:
            conn.execute('CREATE TABLE observations (digest, collection, json)')
        finally:
            conn.close()
        db.chmod(0o600)
        subprocess.run([sys.executable, '-B', scripts/'dsh_f1/sync.py', '--quotas'],
                       cwd=self.root, capture_output=True, check=True, timeout=12)
        sources = self.root / '_tmp/dsh-runtime/f1/sources'
        self.assertEqual(list(sources.glob('*.json')), [sources / '0.json'])
        result = json.loads((sources / '0.json').read_text())
        self.assertEqual((result['name'], result['quotas'], result['unavailable']), ('Mac', [], []))
        self.assertEqual(list(result['profiles']), ['desktop'])
