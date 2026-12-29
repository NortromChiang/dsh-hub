"""Open the signed DSH guest with a private SSH forward and no public listener."""
from pathlib import Path
import os, subprocess, sys, time, socket, inspect
from dsh_tree.observer import registered_roots, require
from dsh_remote import Remote, checked, repo
from dsh_deploy import run
args=sys.argv[2:]
checked(args in ([],['--check'],['--tree'],['--tree','--check']),'Unknown window options')
scoped='--tree' in args
check='--check' in args
r=Remote(int(sys.argv[1]))
checks=inspect.getsource(require)+inspect.getsource(registered_roots)
ready=r.read("""cd "$base"
test -O .
test "$(stat -c %a .)" = 700
test "$(realpath .)" = "$base"
test -e catalog/imports.sqlite
test -f catalog/config.json
if test "$stage" != r1 || test "$DSH_PROJECT_SCHEMA" = 2; then test "$(cat stage-id)" = "$hostId"; fi
python3 -B - <<'PY'
import json,os
from pathlib import Path
class ConfigurationError(Exception):
    pass
"""+checks+"""
cfg=json.load(open('catalog/config.json'))
expected=os.environ['DSH_CATALOG_ID'] if os.environ['stage']=='r1' or os.environ['DSH_PROJECT_SCHEMA']=='2' else os.environ['hostId'].split(':')[-1]
require(cfg['hostId']==expected)
registered_roots(cfg)
PY
if test -f runtime/web.pid; then
 if kill -0 "$(cat runtime/web.pid)" 2>/dev/null; then echo active; else echo stale; fi
else echo stopped; fi""")
if ready=='stale':
    run(r,'stop')
    ready='stopped'
checked(ready in ['stopped','active'],'Remote not ready')
if ready=='stopped':run(r,'start')
proc=subprocess.Popen(r.tunnel())
try:
    for _ in range(120):
        if proc.poll() is not None:raise RuntimeError('SSH forward not available')
        with socket.socket() as s:
            if s.connect_ex(('127.0.0.1',r.port))==0:break
        time.sleep(.1)
    else:raise RuntimeError('Private connection did not become available')
    checked(proc.poll() is None,'SSH endpoint unavailable')
    # The signed viewer receives only a scoped navigation ID over stdin.
    # The original command-line launcher keeps its unscoped, interactive mode.
    subprocess.run(['node',str(Path(__file__).with_name('dsh_view.mjs')),'view',*args],cwd=repo,
        env=dict(os.environ,DSH_STAGE=str(r.stage),DSH_VIEW_PORT=str(r.port)),check=True)
finally:
    if proc.poll() is None:
        proc.terminate()
        proc.wait(timeout=15)
    if check and ready=='stopped':
        run(r,'stop')
    else:
        print('本地转发已退出。远端回环服务保留，以免中断进行中的任务。')

