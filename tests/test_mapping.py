from pathlib import Path
import tempfile
import sys
import unittest
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'scripts'))
import hub_config as config

class ConfigTests(unittest.TestCase):
    def test_map(self):
        with tempfile.TemporaryDirectory() as folder:
            f=Path(folder)/'settings'
            f.write_bytes((root/'config/dsh.example.toml').read_bytes())
            f.chmod(0o600)
            data=config.load(f)
            self.assertEqual(len(data['remote']),6)
            for key,value in [('label','a;false'),('profile','r4'),('state','../x'),('long_stream',1),('port',38103)]:
                with self.subTest(key=key), self.assertRaises(ValueError):
                    item=config.load(f)
                    item['remote'][0][key]=value
                    config.validate(item)
            for bad in [{'unregistered':'0'*64}, {'schedule':'unverified'}, {'schedule':'1'*64,'user-approval':'1'*64}]:
                with self.assertRaises(ValueError):
                    item=config.load(f)
                    item['desktop']['notice_digests']=bad
                    config.validate(item)
            f.chmod(0o644)
            with self.assertRaises(ValueError):config.load(f)
            link=Path(folder)/'link'
            link.symlink_to(f)
            with self.assertRaises(ValueError):config.load(link)
