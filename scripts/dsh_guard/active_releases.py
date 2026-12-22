"""Explicit installation baselines. Only advance a role after its live probe succeeds."""
from hashlib import sha256
import json
from pathlib import Path

ARCHIVES = Path(__file__).resolve().parents[2]
CURRENT = ARCHIVES / 'release'

def manifest():
    file = CURRENT / 'manifest.json'
    raw = file.read_bytes()
    expected = '6c166039dd7a611e2ac9dc45a837f8f79e73bf5b95499fa81712ec399816ba98'
    if file.resolve() != file or sha256(raw).hexdigest() != expected:
        raise RuntimeError('Unexpected deployment manifest: ' + str(CURRENT))
    return json.loads(raw)
