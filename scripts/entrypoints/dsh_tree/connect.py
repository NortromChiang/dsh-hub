#!/usr/bin/python3
"""Entry kept at the path registered in the signed DSH desktop profile."""
from pathlib import Path
import os, sys

root = Path(__file__).resolve().parents[2]
target = root / 'dsh-hub/scripts/dsh_tree/connect.py'
if target.resolve(strict=True) != target or target.stat().st_uid != os.getuid() or target.stat().st_mode & 0o022:
    raise SystemExit("Invalid DSH Hub entry")
os.execv(sys.executable, [sys.executable, '-B', '-u', str(target), *sys.argv[1:]])
