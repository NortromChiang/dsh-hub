"""Isolated replay for the registered Host observer and session file check. Never opens a host."""
from pathlib import Path
import json
import os
import runpy
import subprocess
import tempfile
import unittest

source = Path(os.environ['DSH_GUARD_SOURCE'])
server = runpy.run_path(source / 'tree/runtime-support/observer.py')
Observer, ConfigurationError = server['Observer'], server['ConfigurationError']
audit = Path(__file__).resolve().parent.parent / 'queue/queue-audit.mjs'
session_id = 'session-00000000-0000-4100-b000-123456788888'
message = dict(id='hidden-identity', content=['sensitive'])
insert = ('agent/inbox/spliced', dict(target='next-turn', start=0, inserted=[message]))
claim = ('agent/inbox/spliced', dict(target='next-turn', start=0, inserted=[], removedCount=1))
interrupted = ('turn/end', dict(turn=1, reason=dict(kind='interrupted')))
start = ('turn/start', dict(turn=1))
step = ('step/start', dict(turn=1, step=1))
step_end = ('step/end', dict(turn=1, step=1))


class Replay(Observer):
    def __init__(self, records, queue, drift=False, migration=False, active=False):
        self.records = records
        self.queue = queue
        self.drift = drift
        self.migration = migration
        self.active = active
        self.reads = 0

    def unsettled(self):
        return set()

    def rpc(self, method, request):
        if method == 'session/list':
            return {'items': [dict(sessionId=session_id, agentAvailable=self.active, running=False)]}
        if method == 'session/state':
            self.reads += 1
            return dict(active=self.active, running=False, pendingInput=[],
                        cursor=len(self.records)-1 + int(self.drift and self.reads == 2),
                        queue=self.queue if self.active else None)
        if method == 'session/projections':
            return dict(kind='migration-required' if self.migration else 'sequenced', asOfSeq=len(self.records)-1,
                        values={'inbox': {'next-turn': self.queue, 'next-step': []}})
        assert method == 'session/events'
        end = request['beforeSeq']
        return dict(cursor=len(self.records)-1, hasMore=end > 1,
                    records=[dict(type='event', event=self.records[end-1])])


class QueueAudit(unittest.TestCase):
    def replay(self, pairs, queued=False, bad=False):
        events = [dict(type=kind, data=data, seq=i, time=1) for i, (kind, data) in enumerate(pairs)]
        reader = Replay(events, [message] if queued else [])
        with tempfile.TemporaryDirectory(dir=os.environ['TMPDIR']) as directory:
            root = Path(directory)
            path = root / 'cwd' / session_id / 'session.v4.jsonl'
            path.parent.mkdir(parents=True)
            header = dict(type='session', version=4, id=session_id)
            path.write_text(''.join(json.dumps(item) + '\n' for item in [header, *events]))
            result = subprocess.run(['node', audit, directory], text=True, capture_output=True)
            self.assertFalse(result.stderr)
            self.assertNotIn('sensitive', result.stdout)
            self.assertNotIn(session_id, result.stdout)
            self.assertNotIn('hidden-identity', result.stdout)
            report = json.loads(result.stdout)
            self.assertEqual(result.returncode, 0 if report['clear'] else 1)
            if bad:
                self.assertEqual(report['unknown'], 1)
                with self.assertRaises(ConfigurationError):
                    reader.sessions(full=True)
                return
            self.assertEqual(report['unknown'], 0)
            row = reader.sessions(full=True)[0]
            self.assertEqual(report['cutDigest'], reader.queue_cut_digest)
            self.assertEqual(report['queued'] + report['claimed'], row['queued'])
            self.assertEqual(report['claimed'], row['claimed'])
            return report

    def test_cold_queue_is_not_zero(self):
        self.assertEqual(self.replay([insert], queued=True)['queued'], 1)

    def test_interrupted_claim_and_requeue_are_not_double_counted(self):
        pending = [start, insert, claim]
        self.assertEqual(self.replay(pending)['pendingClaims'], 1)
        self.assertEqual(self.replay(pending + [interrupted])['interruptedClaims'], 1)
        self.assertEqual(self.replay(pending + [interrupted, insert], queued=True)['claimed'], 0)
        self.assertTrue(self.replay(pending + [step, step_end, interrupted])['clear'])
        self.assertTrue(self.replay(pending + [interrupted, ('session/end-seed', {'inherited': True})])['clear'])

    def test_malformed_and_unsupported_inputs_block(self):
        self.replay([claim], bad=True)
        for condition in ({'migration': True}, {'drift': True}):
            with self.assertRaises(ConfigurationError):
                Replay([], [], **condition).sessions(full=True)
        now = Replay([], [], active=True)
        self.assertEqual(now.sessions(full=True)[0]['queued'], 0)

    def test_inflight_work_remains_a_blocker(self):
        report = self.replay([start, step, ('tool/call', {'callId':'tool'}),
                              ('approval/asked', {'id':'approval'}), ('job/registered', {'jobId':'job'})])
        for key in ('active','steps','tools','approvals','jobs'):
            self.assertEqual(report[key], 1)
        self.assertFalse(report['clear'])


if __name__ == '__main__':
    unittest.main()
