import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch
from notification_receipt import diagnose, main, receipts

SENT = ('2026-01-02 10:20:30.001 Df usernoted[11:a] Presenting <NotificationRecord '
        'app:"com.deepseek.dsh" req:"n#dsh-app://app#["local","session-test"]" '
        'uuid:"A123" source:"FFFF"> as banner')
SHOWN = ('2026-01-02 10:20:30.002 Df NotificationCenter[9:c] '
         '[com.deepseek.dsh:A123:0123-4567] displaying as banner, body: private')


class DisplayReceipts(unittest.TestCase):
    def test_display_joined_once_even_if_reordered(self):
        for style in ['alert','banner']:
            lines = [s.replace('banner',style) for s in [SHOWN,SENT,SHOWN.replace('10:20:30','10:21:02')]]
            self.assertEqual(receipts(lines,'session-test'),
                             [{'displayed':'2026-01-02T10:20:30.002','style':style}])

    def test_preserve_event_only_and_require_actual_display(self):
        tag = SENT.replace('session-test"]', 'session-test"]#question:11:1')
        history = SHOWN.replace('displaying as banner', 'updating existing notification with content')
        self.assertEqual(receipts([tag, history], 'session-test'), [])
        self.assertEqual(receipts([tag, SHOWN], 'session-test'),
                         [{'displayed':'2026-01-02T10:20:30.002','style':'banner','event':'question'}])

    def test_dispatch_only_other_session_wrong_record_or_late_event_never_passes(self):
        for lines in [[SENT],[SHOWN],[SENT.replace('session-test','session-test2'), SHOWN],
                      [SENT,SHOWN.replace('A123','B456')],[SENT,SHOWN.replace('banner','alert')],
                      [SENT,SHOWN.replace('10:20:30','10:21:00')]]:
            self.assertEqual(receipts(lines,'session-test'),[])


IDENTIFIED = SENT.replace('req:', 'ident:"0123-4567" req:').replace('session-test"]', 'session-test"]#plan:live:1')
MUTED = ('2026-01-02 10:20:30.004 Df NotificationCenter[9:c] [system:test] '
         'listItem: com.deepseek.dsh:A123:0123-4567 from app com.deepseek.dsh, '
         'canDisplayWhileCenterIsClosed: 0, visibility: [alert, muted, test], readCount: 0')
REASON = ('2026-01-02 10:20:30.003 Df NotificationCenter[9:c] [system:state] '
          '0123-4567 (com.deepseek.dsh) muted by display state (displayShared)')


class DisplayDiagnostics(unittest.TestCase):
    def test_mute_requires_all_three_records_and_never_counts_as_display(self):
        lines = [MUTED, REASON, IDENTIFIED, REASON, MUTED]
        self.assertEqual(receipts(lines, 'session-test'), [])
        self.assertEqual(diagnose(iter(lines), 'session-test'), {
            'issued': 1, 'displayed': 0, 'displayShared': 1, 'unconfirmed': 0,
            'events': [{'event': 'plan', 'style': 'banner', 'result': 'displayShared'}],
        })
        self.assertEqual(diagnose(lines, 'session-other')['issued'], 0)

    def test_unrelated_or_incomplete_evidence_is_not_display_shared(self):
        for case, lines in enumerate([
            [SENT, MUTED, REASON], [IDENTIFIED, REASON], [IDENTIFIED, MUTED],
            [IDENTIFIED, MUTED.replace('A123', 'B100'), REASON],
            [IDENTIFIED, MUTED.replace('muted', 'unmuted'), REASON],
            [IDENTIFIED, MUTED.replace('0123-4567', '0000-1111'), REASON],
            [IDENTIFIED, MUTED, REASON.replace('0123-4567', '0000-1111')],
            [IDENTIFIED, MUTED, REASON.replace('9:c', '9:d')],
            [IDENTIFIED, MUTED, REASON.replace('displayShared', 'otherState')],
            [IDENTIFIED, MUTED, REASON.replace('com.deepseek.dsh', 'another.app')],
            [IDENTIFIED, MUTED, REASON.replace('30.003', '31.003')],
            [IDENTIFIED, MUTED.replace('30.004', '34.004'), REASON.replace('30.003', '34.003')],
            [IDENTIFIED, MUTED, MUTED.replace('A123', 'A124'), REASON],
        ]):
            with self.subTest(index=case):
                report = diagnose(lines, 'session-test')
                self.assertEqual(report['unconfirmed'], 1)
                self.assertEqual((report['displayed'], report['displayShared']), (0, 0))

    def test_display_beats_suppression_and_keeps_existing_format(self):
        lines = [IDENTIFIED, MUTED, REASON, SHOWN]
        self.assertEqual(receipts(lines, 'session-test'), [
            {'displayed': '2026-01-02T10:20:30.002', 'style': 'banner', 'event': 'plan'}])
        report = diagnose(lines, 'session-test')
        self.assertEqual((report['displayed'], report['displayShared'], report['unconfirmed']), (1, 0, 0))

    @patch('notification_receipt.subprocess.run')
    def test_diagnose_preserves_cli_gate_and_redacts_all_identifiers(self, run):
        sid = 'session-12345678-0000-4444-a000-111111111111'
        args = ['notification_receipt.py', '--session', sid, '--start', '2026-01-02 10:20:00',
                '--end', '2026-01-02 10:21:00', '--expected', '1']
        sent = IDENTIFIED.replace('session-test', sid).replace('dsh-app', 'private-payload')
        run.return_value.stdout = '\n'.join([sent, MUTED, REASON])
        for flags in (['--diagnose'], ['--diagnose', '--events', 'plan']):
            out = io.StringIO()
            with patch('sys.argv', args+flags), redirect_stdout(out), self.assertRaises(SystemExit) as failure:
                main()
            self.assertTrue(failure.exception.code)
            report = json.loads(out.getvalue())
            self.assertEqual((report['issued'], report['displayed'], report['displayShared']), (1, 0, 1))
            for value in (sid, '0123-4567', 'A123', 'private-payload', '2026-01-02', '9:c'):
                self.assertNotIn(value, out.getvalue())
        run.return_value.stdout += '\n' + SHOWN
        out = io.StringIO()
        with patch('sys.argv', args+['--events', 'plan']), redirect_stdout(out):
            main()
        self.assertEqual(json.loads(out.getvalue()), receipts([sent, SHOWN], sid))
        out = io.StringIO()
        with patch('sys.argv', args+['--diagnose', '--events', 'plan']), redirect_stdout(out):
            main()
        self.assertEqual(json.loads(out.getvalue())['displayed'], 1)
