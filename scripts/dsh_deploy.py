#!/usr/bin/env python3
"""Manage loopback DSH and the project-scoped history migration on one registered SSH host."""
import sys, os, subprocess, json, signal, time, shlex
from pathlib import Path
from dsh_remote import Remote, checked, scripts

start=r'''
cd "$base"
test ! -e runtime/web.pid
test -s dsh-home/profiles/web/package.json
test "$(stat -c %a .)" = 700
test -O .
python3 - <<'PY'
from pathlib import Path
import socket,os
p=Path("dsh-home/profiles/web/cordis.patch.yml")
data=p.read_text() if p.exists() else ''
if os.environ['stage'] != 'r1' and 'id: session-title-llm' not in data:
 if [line.strip() for line in data.splitlines() if line.strip() and not line.lstrip().startswith('#')] in (['[]'],['--- []']):data=''
 p.write_text(data.rstrip()+'\n- id: session-title-llm\n  disabled: true\n')
with socket.socket() as s:
 assert s.connect_ex(('127.0.0.1',int(os.environ['port'])))!=0
PY
nohup bash "$base/launch-remote-web.sh" </dev/null > "$base/runtime/start.log" 2>&1 &
for i in $(seq 1 110); do
 status=$(curl -sS --max-time 3 --noproxy '*' -w '%{http_code}' -o /dev/null http://127.0.0.1:$port/api/connection 2>/dev/null || true)
 if test "$status" = 401; then
   echo "private $name DSH $port ready, anonymous $status"
   exit 0
 fi
 sleep 1
done
exit 1
'''
stop=r'''
cd "$base"
bash stop-remote-web.sh
bash seal-remote-web.sh
'''
scan=r'''
cd "$base"
export DSH_HISTORY_CATALOG_CONFIG="$base/catalog/config.json"
export CODINGNS_CODEX_PROXY="http://127.0.0.1:$codexPort"
export CODINGNS_ANTIGRAVITY_PROXY="http://127.0.0.1:$agyPort"
node "$DSH_HOME/profiles/web/node_modules/@local/dsh-history-catalog/src/cli.mjs" scan --restart --config "$DSH_HISTORY_CATALOG_CONFIG" >catalog/stage-scan.json
python3 - <<'PY'
import json
x=json.load(open('catalog/stage-scan.json'))
if isinstance(x,list):print([{k:s.get(k) for k in ['vendor','status','nativeCount','counts','reasons','reason']} for s in x])
else:print(list(x.keys()))
PY
'''
def run(r,action):
    if not r.legacy:
        checked(action in ('start','stop'),'Only existing profiles are managed here')
        if action=='start':
            inline=shlex.quote((scripts/'dsh_desktop/launch-remote-web.sh').read_text())
            r.run(start.replace('bash "$base/launch-remote-web.sh"', 'bash -c '+inline))
        else:
            r.run(stop)
        return
    if r.stage==1:
        checked(action in ('start','stop'),'Only start/stop the pre-existing pilot')
        folder=scripts/'dsh_desktop'
        if action=='start':
            inline=shlex.quote((folder/'launch-remote-web.sh').read_text())
            r.run(start.replace('bash "$base/launch-remote-web.sh"', 'bash -c '+inline))
        else:
            for name in ('stop-remote-web.sh','seal-remote-web.sh'):
                r.run((folder/name).read_text())
        return
    checked(action in ('start','stop'),'Only existing profiles are managed here')
    r.run(dict(start=start,stop=stop)[action])
