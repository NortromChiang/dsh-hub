import io
import sys
import tarfile
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
import privacy

class ExportTests(unittest.TestCase):
    def test_archive(self):
        for name,data in [('../escape',b'ok'),('nested',b'/Use'+b'rs/example/data'),('.env',b'synthetic')]:
            stream = io.BytesIO()
            with tarfile.open(fileobj=stream,mode='w:gz') as tf:
                item=tarfile.TarInfo(name)
                item.size=len(data)
                tf.addfile(item,io.BytesIO(data))
            with self.assertRaises(ValueError):
                privacy.scan('example.tgz',stream.getvalue())

    def test_private(self):
        privacy.BLOCKED.append(b'local-identifier')
        try:
            with self.assertRaises(ValueError):
                privacy.scan('file',b'LOCAL-Identifier')
        finally:
            privacy.BLOCKED.pop()

    def test_repository_dictionary_without_shell_setup(self):
        import os
        import subprocess
        import tempfile
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as wd, patch.dict(os.environ, {}, clear=False), patch.object(privacy,'BLOCKED',[]):
            os.environ.pop('DSH_PRIVATE_WORDS',None)
            root=Path(wd).resolve()
            subprocess.run(['git','init','-q',root],check=True)
            words=root/'local-only'
            words.write_text('Test-Machine-Id\n')
            subprocess.run(['git','-C',root,'config','--local','hub.privateWords',str(words)],check=True)
            with patch.object(privacy,'ROOT',root):
                privacy.load_private_words()
                with self.assertRaises(ValueError):privacy.scan('subject',b'test-machine-id')
                words.unlink()
                with self.assertRaises(FileNotFoundError):privacy.load_private_words()
