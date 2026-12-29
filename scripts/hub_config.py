"""Load the local control-plane mapping. Never read it when building packages."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
if __package__:
    from .project_registry import normalize, slug
else:
    from project_registry import normalize, slug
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

def validate_notices(desktop):
    notices=desktop.get('notice_digests',{})
    require(isinstance(notices,dict) and set(notices).issubset({'schedule','user-approval'})
            and all(isinstance(d,str) and re.fullmatch(r'[a-f0-9]{64}',d) for d in notices.values())
            and len(set(notices.values()))==len(notices),'notice_digests')

def validate(cfg):
    version=cfg.get('version',1)
    require(type(version) is int and version in (1,2),'version')
    if version==2:
        normalized=normalize(cfg)
        validate_notices(normalized['desktop'])
        return normalized
    require(not {'projects','hosts'} & cfg.keys(),'version')
    desktop = cfg['desktop']
    for key in PATH_KEYS:
        path = Path(desktop[key]).expanduser()
        require(path.is_absolute() and '..' not in path.parts,key)
        desktop[key] = str(path)
    ids=desktop['local_ids']
    require(isinstance(ids,list) and ids and all(slug(x) for x in ids) and len(set(ids))==len(ids),'local_ids')
    require(re.fullmatch(r'127\.0\.0\.1:\d{2,5}',desktop['proxy']),'proxy')
    validate_notices(desktop)
    rows=cfg.setdefault('remote',[])
    require(isinstance(rows,list) and len(rows)<=999,'remote')
    for key in ('profile','label','port','hostId','projectId','catalog_id'):
        require(len(set(r[key] for r in rows))==len(rows),key)
    for i,r in enumerate(rows,1):
        require(r['label'] not in ('Mac','localhost','local'),'label')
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
                and not st.st_mode&0o077 and st.st_size<4*1024*1024,'owner or mode')
        return validate(tomllib.loads(fp.read().decode('utf-8')))

def report_scope(cfg):
    if cfg.get('version', 1) == 1:
        return ''
    return hashlib.sha256(json.dumps(cfg, sort_keys=True).encode()).hexdigest()


def guest_slot(cfg, number):
    row = cfg['remote'][number - 1]
    if cfg.get('version', 1) == 1:
        return row['profile']
    # A reordered list must never lend a browser profile to another SSH target.
    identity = [row[k] for k in ('hostId', 'catalog_id', 'state', 'ssh')]
    return 'host-' + hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()

if __name__=='__main__':
    import argparse
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',nargs='?',choices=['labels','local-ids','summary','guest-slots','report-scope'],default='summary')
    parser.add_argument('--config',type=Path)
    args=parser.parse_args()
    cfg=load(args.config)
    if args.action=='labels':print(json.dumps(['Mac',*[r['label'] for r in cfg['remote']]]))
    elif args.action=='report-scope':print(report_scope(cfg))
    elif args.action=='guest-slots':
        print(json.dumps([None]+[guest_slot(cfg,i+1) for i in range(len(cfg['remote']))]))
    elif args.action=='local-ids':print(json.dumps(cfg['desktop']['local_ids']))
    else:
        print('Local mapping valid: v%d, %d local projects, %d remote projects on %d Hosts' %
              (cfg.get('version',1),len(cfg['desktop']['local_ids']),
               sum(len(row.get('projects',[row])) for row in cfg['remote']),len(cfg['remote'])))
