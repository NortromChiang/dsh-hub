"""Explicit installation baselines. Only advance a role after its live probe succeeds."""
from hashlib import sha256
import json
from pathlib import Path

ARCHIVES = Path(__file__).resolve().parents[2]
CURRENT = ARCHIVES / 'release'

def manifest():
    file = CURRENT / 'manifest.json'
    raw = file.read_bytes()
    expected = '04173f5de628e882c190011195d8547af9e4d5a6cf6d4139afd37a1fb90713f3'
    if file.resolve() != file or sha256(raw).hexdigest() != expected:
        raise RuntimeError('Unexpected deployment manifest: ' + str(CURRENT))
    return json.loads(raw)
