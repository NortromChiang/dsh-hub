"""Replay the frozen release against both real runtimes. No provider requests."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from verify import HERE, HUB, TMP, check, regression, run, workflow_bundle
from fleet import registered, names, runtime_tests
from hashlib import sha256
def digest(p):return sha256(p.read_bytes()).hexdigest()
from active_releases import CURRENT, manifest
from layout import projection, SOURCE
import shutil
from hub_config import load

def replay_hub(release, profiles, runtime):
    # Decide from the pinned manifest. Missing files in a newer build must
    # fail validation instead of silently disabling the regression suite.
    enabled = set()
    for role in ('mac', 'linux'):
        version = profiles[role]['@local/dsh-history-catalog']['version']
        numbers = tuple(map(int, version.split('.')))
        check(len(numbers) == 3, 'Invalid History Catalog version')
        enabled.add(numbers >= (0, 10, 0))
    check(len(enabled) == 1, 'Inconsistent Hub feature set across roles')
    if True in enabled:
        subprocess.run([sys.executable, '-B', HERE/'hub/check.py', '--source',
                        release, '--runtime', runtime], check=True)
    else:
        print('Legacy Hub release predates the extended suite', flush=True)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fleet',action='store_true',help='Also run the Linux tests against each deployed entry')
    args = parser.parse_args()
    os.umask(0o077)
    os.environ.update(TMPDIR=str(TMP), PYTHONDONTWRITEBYTECODE='1',
        PATH=str(TMP/'dsh-runtime/node/bin')+os.pathsep+os.environ['PATH'])
    version = CURRENT
    print('Checking',version.name,flush=True)
    receipt = json.loads((version/'acceptance.json').read_text())
    local=load()['desktop']
    for field in ('runtime', 'node_modules', 'store'):
        check(local.get(field), 'Full release replay needs desktop.' + field)
    archive=Path(local['runtime'])
    check(archive.resolve()==archive and digest(archive)==receipt['runtimeSha256'],'Linux Host archive changed')
    release=manifest()
    profiles=release['profiles']
    workflows=workflow_bundle(release)
    spec=profiles['linux']['@jingyi0605/codingns4dsh']
    package=version/'latest'/spec['file']
    check(package.resolve()==package and digest(package)==spec['sha256'],'Adapter drift')
    modules=Path(local['node_modules'])
    with TemporaryDirectory(dir=TMP,prefix='dsh-replay-') as folder, projection() as view:
        root=Path(folder)
        subprocess.run([sys.executable,'-B',HUB/'scripts/build-codingns.py',root/'build',
                        '--node-modules',modules,'--sandbox-dir',Path(local['store'])/'dependencies/sandbox'],check=True)
        check(digest(root/'build'/spec['file'])==spec['sha256'],'Rebuild differs')
        src=root/'candidate'
        shutil.copytree(SOURCE/'codingns4dsh',src,ignore=shutil.ignore_patterns('node_modules','dist'))
        (src/'node_modules').symlink_to(modules,target_is_directory=True)
        subprocess.run(['/usr/bin/tar','-xzf',archive,'-C',root],check=True)
        check(digest(root/'app/package-lock.json')==digest(version/'linux-package-lock.json'),'Linux lock mismatch')
        summary=regression(src,Path('/Applications/DeepSeek Harness.app'),
                           root/'app/node_modules/@deepseek-ai',receipt['host'])
        print(json.dumps(summary),flush=True)
        check(summary==receipt['tests']['runtime'],'Unexpected test coverage or results')
        if workflows:
            selector=run(['node','--test','--test-reporter=tap',str(HERE/'workflows_selector.spec.ts')],
                         src,{**os.environ,'DSH_WORKFLOWS_UX':str(src)})
            check(selector['pass']==3,'Incomplete Host session selector coverage')
            print('3 scoped selection tests passed',flush=True)
        # Run the independent picker checks against the extracted release, including
        # its own React and CLI slot fixtures. The daily profile is never modified.
        spec = src/'tests/hub-picker-recovery.spec.ts'
        with spec.open('xb') as target:
            target.write((HERE/'picker-recovery.spec.ts').read_bytes())
        result = run(['node','--import','./tests/register-css-loader.mjs','--test',
                      '--test-reporter=tap',str(spec)], src, os.environ.copy())
        check(result['pass'] == 4, 'Incomplete Codex or AGY picker recovery coverage')
        print('4 picker recovery tests passed',flush=True)
        replay_hub(view, profiles, root/'app/node_modules/@deepseek-ai')
        if args.fleet:
            for n in range(1,len(names)):
                remote=registered(names[n],'r'+str(n))
                passed=runtime_tests(remote,src)
                print(remote.name,passed,'installed entry tests passed',flush=True)

if __name__=='__main__':
    main()
