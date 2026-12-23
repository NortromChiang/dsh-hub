import hashlib
import json
import sqlite3
import unittest

from workflows_mac import journal_snapshot


class TeamJournalTest(unittest.TestCase):
    def test_empty_extension_preserves_rollback_digest_and_active_work_blocks_shutdown(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.executescript('''PRAGMA user_version=1;
            CREATE TABLE runs(workspace,data);
            CREATE TABLE outbox(phase);
            CREATE TABLE drafts(data);
            CREATE TABLE log(data);''')
        key = hashlib.sha256(b'fixture').hexdigest()

        def capture():
            db.commit()
            return journal_snapshot(db, key, 'fixture')

        original = capture()
        db.executescript('''CREATE TABLE collab_meta(version);
            INSERT INTO collab_meta VALUES(1);
            CREATE TABLE collab_runs(id,workspace,owner,version,phase,data);
            CREATE TABLE collab_bindings(session,run,data);
            CREATE TABLE collab_log(run,version,data);
            CREATE TABLE collab_outbox(id,phase);''')
        self.assertEqual(capture(), original)
        row = dict(id='run', workspaceId='fixture', version=1, owner='s', phase='running',
                   messages=[dict(state='pending')], dispatches=[dict(phase='sent')])
        db.execute("INSERT INTO collab_runs VALUES ('run','fixture','s',1,'running',?)", [json.dumps(row)])
        db.execute("INSERT INTO collab_outbox VALUES ('send','unknown')")
        result = capture()
        self.assertEqual([result[k] for k in ('runs','active','actions','unsettled')], [1,1,1,2])
        self.assertNotEqual(result['digest'], original['digest'])
        db.execute("UPDATE collab_runs SET workspace='other'")
        with self.assertRaises(RuntimeError):
            capture()
