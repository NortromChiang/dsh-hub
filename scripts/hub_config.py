"""Load the local control-plane mapping. Never read it when building packages."""
import json
import os
from pathlib import Path
import re
import stat
import sys
try:
    import tomllib
except ImportError:
    try:
        import tomli as tomllib
    except ImportError:
        from pip._vendor import tomli as tomllib  # Apple Command Line Tools Python

ROOT = Path(__file__).resolve().parents[1]
PATH_KEYS = ('data_dir','catalog','installation','registry','routes','store','runtime','history','node_modules','browser')

def require(flag,key):
    if not flag: raise ValueError('Invalid local configuration: '+key)

def validate(cfg):
    desktop = cfg['desktop']
    for key in PATH_KEYS:
        path = Path(desktop[key]).expanduser()
        require(path.is_absolute() and '..' not in path.parts,key)
        desktop[key] = str(path)
    require(len(set(desktop['local_ids']))==len(desktop['local_ids'])==2,'local_ids')
    require(re.fullmatch(r'127\.0\.0\.1:\d{2,5}',desktop['proxy']),'proxy')
    notices=desktop.get('notice_digests',{})
    require(isinstance(notices,dict) and set(notices).issubset({'schedule','user-approval'})
            and all(isinstance(d,str) and re.fullmatch(r'[a-f0-9]{64}',d) for d in notices.values())
            and len(set(notices.values()))==len(notices),'notice_digests')
    rows=cfg['remote']
    require(len(rows)==6,'remote')
    for key in ('profile','label','port','hostId','projectId','catalog_id'):
        require(len(set(r[key] for r in rows))==len(rows),key)
    for i,r in enumerate(rows,1):
        require(r['profile']==f'r{i}','profile')
        for key in ('state','label','catalog_id','projectId'):
            require(re.fullmatch('[A-Za-z0-9][A-Za-z0-9._-]{0,127}',r[key]),key)
        require(re.fullmatch('[A-Za-z0-9][A-Za-z0-9._:-]{0,159}',r['hostId']),'hostId')
        require(r['projectKind']=='remote' and r['hostDisplayName']==r['label'],'hostDisplayName')
        require(type(r['port']) is int and 1024<=r['port']<=65535,'port')
        require(type(r['long_stream']) is bool,'long_stream')
        require(Path(r['path']).is_absolute() and '..' not in Path(r['path']).parts,'path')
        if i!=1: require(r['catalog_id']==r['hostId'].split(':')[-1],'catalog_id')
    return cfg

def load(path=None):
    file=Path(path or ROOT/'dsh.local.toml').absolute()
    require(file.resolve(strict=True)==file,'path')
    with os.fdopen(os.open(file,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as fp:
        st=os.fstat(fp.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_nlink==1 and st.st_uid==os.getuid()
                and not st.st_mode&0o077 and st.st_size<262144,'owner or mode')
        return validate(tomllib.loads(fp.read().decode('utf-8')))

if __name__=='__main__':
    cfg=load()
    if sys.argv[1:]==['labels']:print(json.dumps(['Mac',*[r['label'] for r in cfg['remote']]]))
    elif sys.argv[1:]==['local-ids']:print(json.dumps(cfg['desktop']['local_ids']))
    elif len(sys.argv)==1:print('Local mapping valid')
    else:raise SystemExit('Expected labels or local-ids')
