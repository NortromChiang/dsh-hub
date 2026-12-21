"""Read local macOS display receipts for an isolated DSH session. Never submit a notification."""
import argparse
from datetime import datetime
import json
import re
import subprocess
from uuid import UUID

PREDICATE = ('(process == "usernoted" OR process == "NotificationCenter") '
             'AND eventMessage CONTAINS "com.deepseek.dsh"')
ISSUED = re.compile(r'\busernoted\[.*\bPresenting <NotificationRecord app:"com\.deepseek\.dsh" '
                    r'.*?req:"(?P<tag>.*?)" uuid:"(?P<record>[\w-]+)".*?> as (?P<style>banner|alert)\b')
SHOWN = re.compile(r'\bNotificationCenter\[.*\[com\.deepseek\.dsh:(?P<record>[\w-]+):[^]]+\]'
                   r'.*?\bdisplaying as (?P<style>banner|alert)\b')
STAMP = '%Y-%m-%d %H:%M:%S'
EVENT = re.compile(r'#(plan|done|question|approval|failed|unknown|blocked):(?:live|[0-9]+):[0-9]+$')
# The display-state decision carries ident only. Require the intervening
# NotificationCenter visibility record to bind it to the issued UUID.
IDENT = re.compile(r'\bident:"(?P<ident>[\w-]+)"')
CENTER = r'\bNotificationCenter\[(?P<thread>[^\]]+)\]'
VISIBILITY = re.compile(CENTER + r'.*?\blistItem: com\.deepseek\.dsh:(?P<record>[\w-]+):(?P<ident>[\w-]+) '
                        r'from app com\.deepseek\.dsh, .*?\bvisibility: \[(?P<flags>[^\]]*)\]')
SHARED = re.compile(CENTER + r'.*?\s(?P<ident>[\w-]+) \(com\.deepseek\.dsh\) '
                    r'muted by display state \(displayShared\)\s*$')


def _records(lines, session):
    """Join two independent processes by record, style and time. Export no notification content."""
    sent, shown, kinds, identifiers = {}, {}, {}, {}
    for line in lines:
        issue = ISSUED.search(line)
        display = SHOWN.search(line)
        if not (issue or display):
            continue
        time = datetime.strptime(line[:23], STAMP+'.%f')
        key = (issue or display).group('record','style')
        if issue and '"'+session+'"' in issue['tag']:
            sent[key] = time
            identifier = IDENT.search(issue[0].partition('req:"')[0])
            identifiers[key] = identifier['ident'] if identifier else None
            kind = EVENT.search(issue['tag'])
            if kind:
                kinds[key] = {'event': kind[1]}
        if display:
            shown[key] = min(time, shown.get(key, time))
    displayed = {key: {'displayed': time.isoformat(timespec='milliseconds'), 'style': key[1], **kinds.get(key, {})}
                 for key, time in shown.items() if key in sent and abs((time-sent[key]).total_seconds()) < 3}
    return sent, identifiers, kinds, displayed


def receipts(lines, session):
    """Only an explicit display observation can pass the display check."""
    displayed = _records(lines, session)[3]
    return sorted(displayed.values(), key=lambda row: row['displayed'])


def diagnose(lines, session):
    """Explain missing displays without exposing content, timestamps, IDs or request tags."""
    lines = list(lines)
    sent, identifiers, kinds, displayed = _records(lines, session)
    visibility, shared, owners = {}, {}, {}
    for line in lines:
        visible = VISIBILITY.search(line)
        muted = SHARED.search(line)
        if not (visible or muted):
            continue
        time = datetime.strptime(line[:23], STAMP+'.%f')
        thread, ident = (visible or muted).group('thread', 'ident')
        if visible:
            # A reused short identifier is not reliable evidence for either record.
            owners.setdefault(ident, set()).add(visible['record'])
            if 'muted' in (flag.strip() for flag in visible['flags'].split(',')):
                visibility.setdefault((visible['record'], ident), set()).add((thread, time))
        if muted:
            shared.setdefault((thread, ident), set()).add(time)

    events = []
    for key, start in sorted(sent.items(), key=lambda pair: pair[1]):
        ident = identifiers[key]
        reason = 'unconfirmed'
        if key in displayed:
            reason = 'displayed'
        elif owners.get(ident) == {key[0]}:
            # The paired NC decisions share a thread and occur within milliseconds.
            if any(abs((at-start).total_seconds()) < 3 and abs((why-start).total_seconds()) < 3
                   and abs((at-why).total_seconds()) < 0.25
                   for thread, at in visibility.get((key[0], ident), ())
                   for why in shared.get((thread, ident), ())):
                reason = 'displayShared'
        events.append({**kinds.get(key, {}), 'style': key[1], 'result': reason})
    counts = {name: sum(item['result'] == name for item in events)
              for name in ('displayed', 'displayShared', 'unconfirmed')}
    return {'issued': len(sent), **counts, 'events': events}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--diagnose', action='store_true',
                        help='Print a redacted delivery summary. Muted notifications still fail the display check.')
    parser.add_argument('--session', required=True)
    parser.add_argument('--start', required=True)
    parser.add_argument('--end', required=True)
    parser.add_argument('--expected', required=True, type=int)
    parser.add_argument('--events', help='Optional comma-separated sequence, e.g. plan,plan,done,question,done')
    args = parser.parse_args()
    session = 'session-'+str(UUID(args.session.removeprefix('session-')))
    seconds = (datetime.strptime(args.end, STAMP)-datetime.strptime(args.start, STAMP)).total_seconds()
    if not 0 < seconds <= 7200 or args.expected < 1:
        parser.error('Use a positive expected count and a window of at most two hours')
    result = subprocess.run(['/usr/bin/log','show','--style','compact','--info','--start',args.start,
                             '--end',args.end,'--predicate',PREDICATE], capture_output=True,
                            text=True, check=True, timeout=90)
    lines = result.stdout.splitlines()
    rows = receipts(lines, session)
    print(json.dumps(diagnose(lines, session) if args.diagnose else rows))
    if args.events and args.events.split(',') != [row.get('event') for row in rows]:
        raise SystemExit('Unexpected displayed events or order')
    if len(rows) != args.expected:
        raise SystemExit('Expected %d macOS displays, verified %d. Check settings and log availability.' %
                         (args.expected,len(rows)))


if __name__ == '__main__':
    main()
