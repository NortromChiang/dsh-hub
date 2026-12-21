"""Provide immutable temporary layouts to the original profile-specific regression suites."""
from contextlib import contextmanager
from pathlib import Path
import shutil
import tempfile

HUB=Path(__file__).resolve().parents[2]
ROOT=HUB.parent
TMP=ROOT/'_tmp'
SOURCE=HUB/'source/plugins'

@contextmanager
def projection():
    TMP.mkdir(mode=0o700,exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='hub-projection-',dir=TMP) as wd:
        stage=Path(wd)
        src=stage/'src'
        src.mkdir()
        for name,folder in [('tree','desktop-projects'),('mobile','mobile-stream'),
                            ('ledger-mac','usage-ledger/mac'),('ledger-web','usage-ledger/web'),
                            ('history-mac','history-catalog/mac'),('history-web','history-catalog/web')]:
            shutil.copytree(SOURCE/folder,src/name)
        shutil.copyfile(HUB/'release/manifest.json',stage/'manifest.json')
        yield src
