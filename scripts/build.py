#!/usr/bin/env python3
"""Reproducible desktop and managed-host bundles. Never loads a private mapping."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
from dsh_tree.build import build, pack, filename, require
from dsh_guard import workflows_release as workflow
import privacy

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT/'source/plugins'
HOST = json.loads((ROOT/'requirements/toolchain.json').read_text())['deepseekHarness']
CODING = '@jingyi0605/codingns4dsh'

def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()

def inventory(out):
    privacy.load_private_words()
    manifest={'host':HOST,'profiles':{'mac':{},'linux':{}}}
    for file in sorted(out.glob('*.tgz')):
        require(file.resolve()==file,'Unsafe archive path')
        privacy.scan(file.name,file.read_bytes())
        with tarfile.open(file) as tg:
            meta=json.load(tg.extractfile('package/package.json'))
            name=meta['name']
            require(filename(meta)==file.name,'Package name mismatch')
            if name!=CODING:require(meta['engines']['dsh']==HOST,'Wrong host target')
            for item in tg:
                require(item.name.startswith('package/') and (item.isfile() or item.isdir()),'Unexpected package entry')
        version=meta['version']
        if name in (CODING,'@local/dsh-workflows'):
            roles=('linux','mac')
        elif name=='@local/dsh-project-guest':roles=('linux',)
        elif name in ('@local/dsh-desktop-projects','@local/dsh-mobile-stream'):roles=('mac',)
        else:
            component={'@local/dsh-usage-ledger':'usage-ledger','@local/dsh-history-catalog':'history-catalog'}[name]
            roles=[role for role,src in [('mac','mac'),('linux','web')]
                   if json.loads((SOURCE/component/src/'package.json').read_text())['version']==version]
            require(len(roles)==1,'Expected independent profile versions')
        for role in roles:
            rows=manifest['profiles'][role]
            require(name not in rows,'Duplicate plugin')
            rows[name]=dict(file=file.name,version=version,sha256=digest(file))
    require(len(list(out.glob('*.tgz')))==9,'Nine distinct packages required')
    common={CODING,'@local/dsh-workflows','@local/dsh-history-catalog','@local/dsh-usage-ledger'}
    require(set(manifest['profiles']['mac'])==common|{'@local/dsh-desktop-projects','@local/dsh-mobile-stream'},'Mac membership')
    require(set(manifest['profiles']['linux'])==common|{'@local/dsh-project-guest'},'Linux membership')
    return manifest

def checksums(manifest):
    pairs={(p['file'],p['sha256']) for profile in manifest['profiles'].values() for p in profile.values()}
    return ''.join(f'{sha}  {file}\n' for file,sha in sorted(pairs))

def run(out,helpers,modules,store):
    require(out.resolve()==out and not out.exists(),'Use a new absolute output path')
    out.mkdir(parents=True,mode=0o700)
    subprocess.run([sys.executable,'-B',ROOT/'scripts/build-codingns.py',out,'--sandbox-dir',helpers,
                    *(['--node-modules',modules] if modules else ['--store-dir',store])],check=True)
    for guest in [False,True]:
        build(guest,out,SOURCE/'desktop-projects')
    for src in [SOURCE/'mobile-stream',*(SOURCE/s/p for s in ('usage-ledger','history-catalog') for p in ('mac','web'))]:
        pack(src,out/filename(json.loads((src/'package.json').read_bytes())))
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        src=SOURCE/'workflows'
        spec,tree=workflow.inspect_source(src)
        tgz,versions=workflow.build(src,Path(tmp))
        workflow.inspect_package(tgz,tree)
        shutil.move(tgz,out/tgz.name)
    return inventory(out)

if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('output',type=Path)
    ap.add_argument('--sandbox-dir',type=Path,required=True)
    deps=ap.add_mutually_exclusive_group(required=True)
    deps.add_argument('--node-modules',type=Path)
    deps.add_argument('--store-dir',type=Path)
    ap.add_argument('--verify',action='store_true')
    args=ap.parse_args()
    output=args.output.absolute()
    os.umask(0o077)
    manifest=run(output,args.sandbox_dir,args.node_modules,args.store_dir)
    if args.verify:
        expected=json.loads((ROOT/'release/manifest.json').read_bytes())
        require(all(expected[k]==v for k,v in manifest.items()),'Package set differs from release')
        require((ROOT/'release/SHA256SUMS').read_text()==checksums(manifest),'Digest inventory mismatch')
    (output/'manifest.json').write_text(json.dumps(manifest,sort_keys=True,indent=2)+'\n')
    (output/'SHA256SUMS').write_text(checksums(manifest))
    print('Verified nine unique packages across two profiles')
