import os
from pathlib import Path
import tempfile
import shutil
import sys
import unittest
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'scripts'))
from dsh_guard.workflows_release import build, digest

class Reproducibility(unittest.TestCase):
    def test_checkout_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp)
            src=p/'src'
            shutil.copytree(root/'source/plugins/workflows',src)
            checks=[]
            for mode in [0o600,0o644]:
                for f in src.rglob('*'):
                    if f.is_file():f.chmod(mode)
                dest=p/str(mode)
                dest.mkdir()
                checks.append(digest(build(src,dest)[0]))
                self.assertEqual((src/'package.json').stat().st_mode&0o777,mode)
            self.assertEqual(*checks)
