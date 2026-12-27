"""Explicit installation baselines. Only advance a role after its live probe succeeds."""
from hashlib import sha256
import json
from pathlib import Path

ARCHIVES = Path(__file__).resolve().parents[2]
CURRENT = ARCHIVES / 'release'

def manifest():
    file = CURRENT / 'manifest.json'
    raw = file.read_bytes()
    expected = 'c2fdb487d4a5e91403ddc68fa3f7dfa77f8b7cf8e6405f04affacaf99e04b116'
    if file.resolve() != file or sha256(raw).hexdigest() != expected:
        raise RuntimeError('Unexpected deployment manifest: ' + str(CURRENT))
    return json.loads(raw)
