"""Check deployment drift before starting provider turns. No prompts, installs or restarts."""
import argparse
import json
import os
import plistlib
from pathlib import Path
import subprocess
import sys
from verify import HERE,HUB,PROJECT,TMP,check
from fleet import cli, probe, registered, names
from picker import check_pickers
from active_releases import CURRENT, manifest
from dsh_remote import config

def compare(label, actual, reference, modes):
    for provider in ('codex','agy'):
        if modes[provider]=='disabled':
            check(provider not in actual, 'Unexpected provider probe on '+label)
            continue
        check(provider in actual and actual[provider]['version']==reference[provider]['version'],
              label+' '+provider+' changed; run candidate verification')
        if provider=='agy':
            check(actual['agy']['acpList'],'AGY contract changed on '+label)
        else:
            check(actual['codex']['inspected']>0 and actual['codex']['inspected']==actual['codex']['rejected'] and
                  (not reference['codex']['resumable'] or actual['codex']['resumable']>0),'Codex contract changed on '+label)

def check_linux_cli(key, actual, baseline, remote):
    # A new slot number cannot inherit a historical Host identity. Check the
    # common toolchain against every frozen Linux CLI contract instead.
    if remote.legacy and key in baseline:
        compare(key,actual,baseline[key]['cli'],remote.providers)
        return
    check(baseline,'Missing Linux CLI contract')
    for receipt in baseline.values():
        compare(key,actual,receipt['cli'],remote.providers)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fleet',action='store_true',help='Include all registered Linux web Hosts')
    args=parser.parse_args()
    baseline=CURRENT
    release=manifest()
    acceptance=json.loads((baseline/'acceptance.json').read_text())
    info=plistlib.loads(Path('/Applications/DeepSeek Harness.app/Contents/Info.plist').read_bytes())
    check(info['CFBundleShortVersionString']==acceptance['host']==release['host'],'Mac DSH version drift')
    os.environ.update(TMPDIR=str(TMP),PYTHONDONTWRITEBYTECODE='1',
        PATH=str(TMP/'dsh-runtime/node/bin')+os.pathsep+os.environ['PATH'])
    subprocess.run([sys.executable,'-B',str(HERE.parent/'check_hub.py'),'--mac'],cwd=PROJECT,check=True)
    subprocess.run([sys.executable,'-B','-m','unittest','discover','-s',str(HERE),'-p','test_*.py'],check=True,cwd=PROJECT)
    from layout import projection
    with projection() as source:
        subprocess.run(['node','--test',*sorted(HERE.glob('*.test.mjs'))],check=True,cwd=PROJECT,
                       env={**os.environ,'DSH_GUARD_SOURCE':str(source)})
    home=Path(config['desktop']['data_dir'])
    modes=config['desktop'].get('providers',{'codex':'proxy','agy':'proxy'})
    local=json.loads(subprocess.check_output(['node',str(HERE/'cli-probe.mjs'),
        str(home/'profiles/desktop/node_modules/@local/dsh-history-catalog'),
        str(home/'desktop-projects/catalog/config.json'),json.dumps(modes)],timeout=155))
    print('Mac',json.dumps(local),flush=True)
    if config['desktop']['local_ids']:
        subprocess.run(['node',str(HERE/'workspaces.mjs'),json.dumps(modes)],cwd=PROJECT,check=True,timeout=155)
    issues=[]
    try:compare('Mac',local,acceptance['mac']['cli'],modes)
    except RuntimeError as err:issues.append(str(err))
    if args.fleet:
        ids=range(1,len(names))
        issues.extend(check_pickers(ids))
        for n in ids:
            key='r'+str(n)
            try:
                remote=registered(names[n],key)
                probe(remote,key,release,False)
                actual=cli(remote)
                print(key,json.dumps(actual),flush=True)
                check_linux_cli(key,actual,acceptance['linux'],remote)
            except (RuntimeError,ValueError,KeyError,OSError,subprocess.TimeoutExpired) as err:
                issues.append(key+' '+(str(err)[:140] if type(err) is RuntimeError else type(err).__name__))
    if issues:raise SystemExit('\n'.join(issues))
    print('Host, roles and configured CLI contracts verified')

if __name__=='__main__':main()
