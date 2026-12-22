"""Explicit installation baselines. Only advance a role after its live probe succeeds."""
from hashlib import sha256
import json
from pathlib import Path

ARCHIVES = Path(__file__).resolve().parents[2]
CURRENT = ARCHIVES / 'release'

def manifest():
    file = CURRENT / 'manifest.json'
    raw = file.read_bytes()
    expected = 'fda9c6804f4dcf961e8d79fd3ada4a2e993b7fa6e1d1973c5e3de6b583545eb8'
    if file.resolve() != file or sha256(raw).hexdigest() != expected:
        raise RuntimeError('Unexpected deployment manifest: ' + str(CURRENT))
    return json.loads(raw)
