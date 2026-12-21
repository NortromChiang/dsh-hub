set -eu
umask 077
pilot_root="${base:?}"
python3 - "$pilot_root" <<'PY'
import json
import os
from pathlib import Path
import re
import socket
import sys
from tempfile import NamedTemporaryFile

root = Path(sys.argv[1])
runtime = root / 'runtime'
assert root.resolve() == root and root.stat().st_uid == os.getuid()
assert not (runtime / 'web.pid').exists()
with socket.socket() as probe:
    probe.settimeout(2)
    assert probe.connect_ex(('127.0.0.1',int(os.environ['port']))) != 0
log = runtime / 'web-startup.private.log'
redacted = runtime / 'web-shutdown.redacted.log'
credentials = 0
if log.exists():
    assert log.is_file() and not log.is_symlink() and log.stat().st_uid == os.getuid()
    contents, credentials = re.subn(r'(?<=\?token=)[^\s&]+', '[redacted]', log.read_text())
    assert credentials >= 1 and re.search(r'\?token=(?!\[redacted\])', contents) is None
    with NamedTemporaryFile(mode='w', dir=runtime, prefix='.web-redacted-', delete=False) as artifact:
        artifact.write(contents)
    Path(artifact.name).replace(redacted)
    log.unlink()
assert redacted.is_file() and re.search(r'\?token=(?!\[redacted\])', redacted.read_text()) is None
print(json.dumps({'ownedPidFileGone': True, 'listenerClosed': True, 'credentialOccurrencesRemoved': credentials, 'redactedLogRetained': True}))
PY
