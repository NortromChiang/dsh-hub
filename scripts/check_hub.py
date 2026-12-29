"""Inspect packages, current signed desktop and the four trusted entry points."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import hub_skill
from build import inventory, checksums, require, digest
from hub_config import ROOT, load

HERE=ROOT/'scripts'
GUARD=HERE/'dsh_guard'
sys.path.insert(0,str(GUARD))
from active_releases import manifest, CURRENT
from layout import projection, TMP

def run(*args, env=None):
    subprocess.run(args,check=True,cwd=ROOT,env=env)

def check_receipt(release, receipt, toolchain):
    require(receipt['host']==release['host']==toolchain['deepseekHarness'], 'Host version mismatch')
    require(receipt['platform']==toolchain, 'Receipt platform mismatch')
    for provider in ('codex', 'agy'):
        require(receipt['mac']['cli'][provider]['version']==toolchain[provider], 'Mac CLI version mismatch')
    require(receipt['sourceCommit']==release['sourceCommit'], 'Receipt sourceCommit mismatch')
    for field, name in [('manifestSha256','manifest.json'), ('packageSetSha256','SHA256SUMS'),
                        ('runtimeLockSha256','linux-package-lock.json')]:
        require(receipt[field]==digest(CURRENT/name), 'Receipt '+field+' mismatch')


def inspect(offline=False):
    release=manifest()
    check_receipt(release, json.loads((CURRENT/'acceptance.json').read_bytes()),
                  json.loads((ROOT/'requirements/toolchain.json').read_bytes()))
    actual=inventory(CURRENT/'latest')
    require(all(release[k]==v for k,v in actual.items()),'Package manifest mismatch')
    require((CURRENT/'SHA256SUMS').read_text()==checksums(release),'SHA256SUMS mismatch')
    require(not (CURRENT/'latest').is_symlink(),'Unexpected release alias')
    print('OK  Six plugin identities, eight verified archives')
    if offline:return
    import workflows_mac as mac
    from project_runtime import projection as mapping
    from dsh_tree.connect import registered,names
    local=load()
    mac.signed()
    mac.profile_state(mac.PROFILE,*mac.packages())
    runtime=Path(local['desktop']['data_dir'])/'desktop-projects/hub-runtime.json'
    require(runtime.resolve()==runtime and runtime.stat().st_uid==os.getuid() and not runtime.stat().st_mode&0o077 and
            runtime.stat().st_nlink==1 and json.loads(runtime.read_bytes())==mapping(local),'Desktop binding drift')
    for source in (HERE/'entrypoints').rglob('*'):
        if source.is_dir():continue
        rel=source.relative_to(HERE/'entrypoints')
        for f in (HERE/rel,ROOT.parent/'scripts'/rel):
            require(f.resolve()==f and f.is_file() and f.stat().st_uid==os.getuid() and not f.stat().st_mode&0o022,'Untrusted desktop entry')
        require(digest(source)==digest(ROOT.parent/'scripts'/rel),'Desktop entry differs')
    for i,host in enumerate(names[1:],1):
        require(registered(host,'r'+str(i)).name==host,'Invalid registration')
    data=mac.run('audit')
    require(all(v['integrity'] and v['attached'] for v in data['journals'].values()) and set(data['journals'])==set(local['desktop']['local_ids']),'Missing workspace journal')
    print(f"OK  Signed desktop, installed files, four entry points, {len(data['journals'])} local journals and {len(names)-1} remote registrations")

def test(with_mac):
    env=os.environ.copy()
    if with_mac:
        local=load()['desktop']
        for field in ('runtime','browser','node_modules'):
            require(local.get(field),'Full Mac tests need desktop.'+field)
        env.update(DSH_WF_RUNTIME_ARCHIVE=local['runtime'], WORKFLOW_PLAYWRIGHT=local['browser'],
                   DSH_CODINGNS_MODULES=local['node_modules'],DSH_WORKFLOW_CONTRACT=str(ROOT))
    for suite,pat in [('tests','test*.py'),('scripts/dsh_guard','test_*.py'),('scripts/dsh_f1','test*.py')]:
        run(sys.executable,'-B','-m','unittest','discover','-s',suite,'-p',pat)
    run('node','--test',*sorted((ROOT/'tests').glob('*.test.mjs')),
        *sorted((ROOT/'source/plugins/desktop-projects/test').glob('*.test.mjs')),env=env)
    if with_mac:
        panels = [ROOT/'source/plugins'/plugin/'tests/fonts.test.mjs' for plugin in ('history-catalog','usage-ledger')]
        run('node','--test',*panels,*sorted((ROOT/'source/plugins/workflows/tests').glob('*.test.mjs')),env=env)
        for role in ('mac','linux'):
            run('node','--test',GUARD/'receipt-replay.mjs',env={**env,'DSH_GUARD_ROLE':role})
    with projection() as view:
        run('node','--test',*sorted(GUARD.glob('*.test.mjs')),env={**env,'DSH_GUARD_SOURCE':str(view)})

def main():
    p=argparse.ArgumentParser(description=__doc__)
    for name in ['mac','tests','candidate']:p.add_argument('--'+name,action='store_true')
    p.add_argument('--skill',action='store_true',
                   help='Require the shared skill and README snapshot (automatic for full Mac acceptance)')
    a=p.parse_args()
    os.umask(0o077)
    TMP.mkdir(mode=0o700,exist_ok=True)
    os.environ.update(TMPDIR=str(TMP),PYTHONDONTWRITEBYTECODE='1')
    try:
        if a.skill or (a.mac and a.tests and not a.candidate):
            hub_skill.check()
            print('OK  Shared DSH Hub skill, README snapshot and release index')
        elif a.candidate or not a.mac:
            hub_skill.expected_files()
            print('OK  Repository skill template and release index only')
    except (RuntimeError, OSError) as exc:
        p.exit(1, (str(exc) if isinstance(exc, RuntimeError) else 'Skill file access failed') + '\n')
    inspect(offline=not a.mac or a.candidate)
    if a.tests:test(a.mac)
    print('OK  Hub checks completed')

if __name__=='__main__':main()
