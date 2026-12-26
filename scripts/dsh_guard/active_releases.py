"""Explicit installation baselines. Only advance a role after its live probe succeeds."""
from hashlib import sha256
import json
from pathlib import Path

ARCHIVES = Path(__file__).resolve().parents[2]
CURRENT = ARCHIVES / 'release'

def manifest():
    file = CURRENT / 'manifest.json'
    raw = file.read_bytes()
    expected = 'b2844896a35ff88aa61fe30e49324ee23c9bc30fc733fc0f0cd7f4a40c52cef8'
    if file.resolve() != file or sha256(raw).hexdigest() != expected:
        raise RuntimeError('Unexpected deployment manifest: ' + str(CURRENT))
    return json.loads(raw)
