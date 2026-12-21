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

def compare(label, actual, reference):
    for provider in ['codex','agy']:
        check(actual[provider]['version']==reference[provider]['version'],
              label+' '+provider+' changed to '+actual[provider]['version']+'; run candidate verification')
    check(actual['agy']['acpList'] and actual['codex']['inspected']>0 and
          actual['codex']['inspected']==actual['codex']['rejected'] and
          (not reference['codex']['resumable'] or actual['codex']['resumable']>0),'CLI contract changed on '+label)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fleet',action='store_true',help='Include the six registered Linux web Hosts')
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
    home=Path.home()/'.dsh'
    local=json.loads(subprocess.check_output(['node',str(HERE/'cli-probe.mjs'),
        str(home/'profiles/desktop/node_modules/@local/dsh-history-catalog'),
        str(home/'desktop-projects/catalog/config.json')],timeout=155))
    print('Mac',json.dumps(local),flush=True)
    subprocess.run(['node',str(HERE/'workspaces.mjs')],cwd=PROJECT,check=True,timeout=155)
    issues=[]
    try:compare('Mac',local,acceptance['mac']['cli'])
    except RuntimeError as err:issues.append(str(err))
    if args.fleet:
        issues.extend(check_pickers(range(1,7)))
        for n in range(1,7):
            key='r'+str(n)
            try:
                remote=registered(names[n],key)
                probe(remote,key,release,False)
                actual=cli(remote)
                print(key,json.dumps(actual),flush=True)
                compare(key,actual,acceptance['linux'][key]['cli'])
            except (RuntimeError,ValueError,KeyError,OSError,subprocess.TimeoutExpired) as err:
                issues.append(key+' '+(str(err)[:140] if type(err) is RuntimeError else type(err).__name__))
    if issues:raise SystemExit('\n'.join(issues))
    print('Host, roles, CLI versions and functional contracts verified')

if __name__=='__main__':main()
