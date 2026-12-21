set -eu
umask 077
pilot_root="${base:?}"
test "$(realpath "$pilot_root")" = "$pilot_root"
test -O "$pilot_root"
python3 - "$pilot_root" <<'PY'
import os
from pathlib import Path
import signal
import sys
import time

root = Path(sys.argv[1])
runtime = root / 'runtime'
pidfile = runtime / 'web.pid'
if not pidfile.exists():
    print('No owned R1 Web PID remains')
    raise SystemExit(0)
pid = int(pidfile.read_text())
proc = Path(f'/proc/{pid}')
command_line = proc / 'cmdline'
expected = [
    str(runtime / 'node-v24.22.3-linux-x64/bin/node').encode(),
    str(runtime / 'app/node_modules/@deepseek-ai/dsh/lib/bin.js').encode(),
    b'--profile', b'web', b'--host', b'127.0.0.1', b'--port', os.environ['port'].encode(), b'--no-open',
]
if proc.exists():
    if proc.stat().st_uid != os.getuid() or command_line.read_bytes().split(b'\0')[:-1] != expected:
        raise SystemExit('Owned Web process identity mismatch, left running')
    os.kill(pid, signal.SIGTERM)
    for _ in range(100):
        if not proc.exists() or (proc / 'stat').read_text().split()[2] == 'Z':
            break
        time.sleep(0.1)
    else:
        raise SystemExit('Owned Web process did not exit on SIGTERM')
pidfile.unlink()
print('Owned R1 Web process closed')
PY
