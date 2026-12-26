"""Synthetic native journals, including the first launch of an upgraded Host."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
with patch.object(sys, 'path', [str(ROOT/'scripts'),str(ROOT/'scripts/dsh_guard'),*sys.path]):
    from dsh_guard import workflows_mac as mac


class WorkflowJournal(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.key = mac.sha(b'workspace')
        self.catalog = self.home/'desktop-projects/catalog'
        self.folder = self.catalog/'workflows'/self.key
        self.open_journal()
        self.conn = sqlite3.connect(self.folder/'runs.sqlite', isolation_level=None)
        self.addCleanup(self.conn.close)
        self.sql = self.conn.execute
        self.put_run('', 'completed')

    def open_journal(self):
        source = "import {openJournal} from './src/journal.mjs'; openJournal(process.argv[1]).close()"
        subprocess.run(['node','--input-type=module','-e',source,self.folder], check=True,
                       cwd=ROOT/'source/plugins/workflows', timeout=10)

    def put_run(self, prefix, phase, **fields):
        row = dict(workspaceId='workspace', phase=phase, **fields)
        self.sql('INSERT OR REPLACE INTO '+prefix+'runs VALUES(?,?,?,?,?)',
                 (prefix+'run','workspace',1,prefix+'creation',json.dumps(row)))

    def audit(self):
        (self.home/'storages').mkdir(exist_ok=True)
        (self.home/'storages/workspace.json').write_text(json.dumps(
            dict(tables=dict(workspaces=dict(workspace=dict(path=str(self.home)))))))
        (self.catalog/'config.json').write_text(json.dumps(
            dict(projects=[dict(projectId='local',workspaceId='workspace',roots=[str(self.home)])])))
        with patch.object(mac, 'load', return_value={'desktop':{'local_ids':['local']}}), \
                patch.object(mac.subprocess, 'check_output', return_value=b'123'):
            return mac.journal_status(self.home,123)['local']

    def test_old_journal_and_fresh_empty_extension_have_identical_backup_and_audit_state(self):
        for table in ('lead_inputs','lead_outbox','lead_log','lead_bindings','lead_runs','lead_meta'):
            self.sql('DROP TABLE '+table)
        before = mac.workflows(self.home), self.audit()
        self.assertEqual(before[0]['count'], 1)
        self.assertEqual(before[1]['schema'], 1)
        self.open_journal()
        self.assertEqual(before, (mac.workflows(self.home),self.audit()))
        self.put_run('lead_', 'cancelled')
        self.assertEqual(mac.workflows(self.home)['count'], 2)
        self.assertEqual(self.audit()['runs'], 2)

    def test_both_journals_block_paused_runs_outstanding_actions_and_unknown_outbox_phases(self):
        for prefix in ('','lead_'):
            for phase,action in [('paused',None),('blocked',None),('completed','pending')]:
                self.put_run(prefix,phase,actionId=action)
                self.assertEqual(mac.workflows(self.home)['active'], 1)
            self.put_run(prefix,'completed')
            table = prefix+'outbox'
            for phase in ('queued','sent','unknown','future',None,'settled','cancelled','closedByOwner'):
                self.sql('INSERT OR REPLACE INTO '+table+' VALUES(?,?,?,?,?)',
                         ('a',prefix+'run',phase,'{}',None))
                row = mac.workflows(self.home)
                self.assertEqual(row['active'], 0)
                self.assertEqual(row['unsettled'], int(phase not in ('settled','cancelled','closedByOwner')))

    def test_discussions_remain_in_flight_after_a_round_ends_until_receipt_and_binding_agree(self):
        self.put_run('lead_', 'completed')
        lead = dict(sessionId='owner',workspaceId='workspace',runId='lead_run')
        for phase in ('queued','sent','unknown'):
            chat = dict(phase=phase,inputId='question')
            self.sql('INSERT OR REPLACE INTO lead_bindings VALUES(?,?)', ('owner',json.dumps(dict(lead,chat=chat))))
            self.assertEqual(mac.workflows(self.home)['unsettled'], 1)
        self.sql("INSERT INTO lead_inputs VALUES('question','owner','lead_run','discussion','{}')")
        self.assertEqual(self.audit()['unsettled'], 1)
        self.sql('UPDATE lead_bindings SET data=?', (json.dumps(lead),))
        self.assertEqual(mac.workflows(self.home)['unsettled'], 1)
        receipt = dict(receipt=dict(status='completed'),text='private discussion')
        self.sql('UPDATE lead_inputs SET data=?', (json.dumps(receipt),))
        after = mac.workflows(self.home)
        self.assertEqual(after['unsettled'], 0)
        self.assertNotIn(receipt['text'],json.dumps([after,self.audit()]))
        self.sql('UPDATE lead_inputs SET data=?', (json.dumps(dict(receipt,text='changed')),))
        self.assertNotEqual(mac.workflows(self.home)['digest'], after['digest'])

    def test_schema_or_workspace_drift_fails_closed(self):
        for sql in ("PRAGMA user_version=2", "DROP TABLE lead_log", "UPDATE lead_meta SET version=2",
                    "UPDATE runs SET workspace='other'", "INSERT INTO lead_bindings VALUES('a','{}')"):
            with self.subTest(sql=sql), closing(sqlite3.connect(':memory:',isolation_level=None)) as bad:
                self.conn.backup(bad)
                bad.execute(sql)
                with self.assertRaises((RuntimeError,KeyError)):
                    mac.journal_snapshot(bad,self.key)
