"""Scan staged objects, complete reachable history or release archives without printing secrets."""
import argparse
import hashlib
import io
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PATTERNS = [
    rb'(?i)-----BEGIN (?:OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----',
    rb'(?<![\w])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{60,}|sk-[a-zA-Z0-9_-]{36,})',
    rb'(?i)https?://[^/\s:@]+:[^/\s@]+@',
    rb'(?i)(?<![\w.-])(?:/Users/|/home/|/data/)(?!build/)[a-z0-9._-]+/',
]
FORBIDDEN = re.compile(r'(^|/)(\.git|\.env(?:\..*)?|node_modules|dsh\.local\.toml|\.DS_Store)(/|$)|\.(?:key|pem|sqlite\w*|db|log)$',re.I)
BLOCKED = []
SEEN = set()

def git(*args):
    return subprocess.check_output(['git',*args],cwd=ROOT)

def scan(name, data, depth=0):
    path = PurePosixPath(name)
    if path.is_absolute() or '..' in path.parts or '\\' in name or FORBIDDEN.search(name) or depth>4:
        raise ValueError('Unexpected path or nesting: '+name)
    raw = name.encode()+b'\n'+data
    for p in PATTERNS:
        m = re.search(p,raw)
        if m:
            raise ValueError(f'Private or machine-specific data in {name} line {raw[:m.start()].count(bytes([10]))}')
    lower=raw.lower()
    if any(needle in lower for needle in BLOCKED):
        raise ValueError('Private identifier in '+name)
    if data.startswith(b'PK\x03\x04'):
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            for item in z.infolist():
                if item.external_attr>>28 == 10: raise ValueError('Archive link')
                scan(item.filename,z.read(item),depth+1)
    elif data.startswith(b'\x1f\x8b') or data[257:262]==b'ustar':
        with tarfile.open(fileobj=io.BytesIO(data)) as tar:
            names=set()
            for item in tar:
                if item.name in names or not (item.isfile() or item.isdir()):
                    raise ValueError('Duplicate member, link or device in '+name)
                names.add(item.name)
                scan(item.name,tar.extractfile(item).read() if item.isfile() else b'',depth+1)
    elif b'\0' in data and not name.lower().endswith(('.png','.ico','.jpg','.webp','.woff','.woff2','.ttf','.wasm','.gif','.node')) and not data.startswith(b'\x7fELF'):
        raise ValueError('Review binary: '+name)

def tree(rev):
    with subprocess.Popen(['git','cat-file','--batch'],cwd=ROOT,stdin=subprocess.PIPE,stdout=subprocess.PIPE) as batch:
        try:
            _tree(rev,batch)
        finally:
            batch.stdin.close()

def _tree(rev,batch):
    rows = git('ls-files','-s','-z') if not rev else git('ls-tree','-rz',rev)
    for row in rows.strip(b'\0').split(b'\0'):
        if not row: continue
        fields,name = row.split(b'\t',1)
        mode,typ,oid = fields.split()
        if not rev: oid = typ
        if mode not in (b'100644',b'100755'):
            raise ValueError('Link or nested repository: '+name.decode())
        if name.endswith((b'.tgz',b'.tar',b'.zip',b'.tar.gz')): raise ValueError('Archive tracked in Git')
        key=(name,oid)
        if key not in SEEN:
            batch.stdin.write(oid+b'\n')
            batch.stdin.flush()
            key_id,kind,size = batch.stdout.readline().split()
            if (key_id,kind)!=(oid,b'blob'): raise ValueError('Bad Git object')
            blob = batch.stdout.read(int(size))
            if batch.stdout.read(1)!=b'\n': raise ValueError('Short read')
            scan(name.decode(),blob)
            SEEN.add(key)

def load_private_words():
    paths = set()
    if os.environ.get('DSH_PRIVATE_WORDS'):
        paths.add(os.environ['DSH_PRIVATE_WORDS'])
    # An exported tarball has no repository-local Git configuration.
    if (ROOT/'.git').exists():
        r=subprocess.run(['git','config','--local','--path','--get','hub.privateWords'],
                         cwd=ROOT,stdout=subprocess.PIPE,text=True)
        if r.returncode not in (0,1):
            raise ValueError('Cannot read the configured privacy dictionary')
        if not r.returncode:
            paths.add(r.stdout.rstrip('\n'))
    for key in sorted(paths):
        path=Path(key)
        if not path.is_absolute() or path.resolve(strict=True)!=path or not path.is_file():
            raise ValueError('Expected an absolute, regular privacy dictionary')
        BLOCKED.extend(w.lower() for w in path.read_bytes().splitlines() if w and w.lower() not in BLOCKED)

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('mode',choices=['staged','history','files'])
    ap.add_argument('files',nargs='*',type=Path)
    args=ap.parse_args()
    load_private_words()
    if args.mode=='staged':
        tree(None)
        for role in ('AUTHOR','COMMITTER'):
            scan(role,git('var','GIT_'+role+'_IDENT'))
    elif args.mode=='history':
        scan('refs',git('for-each-ref','--format=%(refname) %(taggername) %(taggeremail) %(contents)'))
        for rev in git('rev-list','--all').splitlines():
            scan('commit',git('cat-file','commit',rev))
            tree(rev)
    else:
        if not args.files: ap.error('supply an archive or file')
        for f in args.files: scan(f.name,f.read_bytes())
    print('Privacy scan passed',args.mode,len(SEEN) or len(args.files))

if __name__=='__main__':main()
