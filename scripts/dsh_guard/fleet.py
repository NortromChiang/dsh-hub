"""Read-only live checks on registered hosts. Never submit prompts or change sessions."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import shlex
import sys
import tarfile
from verify import HUB, HERE, check
sys.path[:0]=[str(HERE.parent/'dsh_tree'),str(HERE.parent)]
from connect import registered,names
import subprocess,re

def command(r,s,timeout=120):
    result=subprocess.run(r.ssh_cmd(s),capture_output=True,timeout=timeout)
    if result.returncode:
        # Keep sensitive command details local; never log arguments or startup URLs.
        line=(result.stderr.decode(errors='replace').splitlines() or ['failed'])[-1].split(':')[0]
        code=line if re.fullmatch('[A-Za-z]{1,50}Error',line) else 'failed'
        raise RuntimeError('Remote operation failed: '+str(result.returncode)+' '+code)
    return result.stdout.decode().strip()

def runtime_tests(remote, source, stage=None, *, plugin_only=False):
    # Execute the same spec against installed JS entry points, not a copy of the driver.
    selected='''profile="$DSH_HOME/profiles/web"
runtime="$base/runtime/app"'''
    if stage:
        import re
        check(re.fullmatch('[a-z0-9-]{1,48}',stage),'Invalid stage')
        selected=f'profile="$base/tree-{stage}/profiles/web"\nruntime="$base/host-{stage}/app"'
        if plugin_only:
            selected=f'profile="$base/tree-{stage}/profiles/web"\nruntime="$base/runtime/app"'
    script=selected+'''
set -eu
umask 077
temp=$(mktemp -d "$TMPDIR/guard.XXXXXXXX")
trap 'rm -rf -- "$temp"' EXIT
cd "$temp"
export CODINGNS_STAGE0_RUNTIME_DIR="$runtime/node_modules/@deepseek-ai"
ln -s "$profile/node_modules/@jingyi0605/codingns4dsh/data/build/dist" "$temp/dist"
ln -s "$runtime/node_modules" "$temp/node_modules"
export DSH_VERIFIED_PLAN_ENTRY="$(realpath "$temp/dist/host/cli-bridge/plan-readonly-entry.js")"
'''
    for name in ('plan-readonly-entry','external-compaction-pressure'):
        spec=(source/'tests'/f'{name}.spec.ts').read_text()
        spec=spec.replace("'--import', resolve('tests/register-source-loader.mjs'), resolve('src/host/cli-bridge/plan-readonly-entry.ts')","process.env.DSH_VERIFIED_PLAN_ENTRY!")
        spec=spec.replace("from '../src/","from './dist/")
        check('../src/' not in spec and 'register-source-loader' not in spec and '\nGUARD_EOF\n' not in spec,'Unrecognized test dependencies')
        script+=f"cat > {name}.spec.mts <<'GUARD_EOF'\n{spec}\nGUARD_EOF\n"
    script+="""
node --test --test-reporter=tap *.spec.mts > result 2>&1 || {
  grep -E '^not ok|^# Error|^# SyntaxError|^# TypeError|^  error:' result | cut -c1-170 | head -8; exit 0; }
grep -E '^# (tests|pass|fail|skipped|cancelled) ' result
"""
    summary=command(remote,script,timeout=80)
    check('# tests 8' in summary and '# pass 8' in summary and '# skipped 0' in summary, 'Installed test failure '+summary[:420])
    return 8

def package_map(release):
    result={}
    for name,desc in release['profiles']['linux'].items():
        path=HUB/'release/latest'/desc['file']
        check(path.resolve()==path and sha256(path.read_bytes()).hexdigest()==desc['sha256'], 'Archive changed')
        with tarfile.open(path) as tg:
            for item in tg:
                if item.isfile():
                    check(item.name.startswith('package/') and '..' not in Path(item.name).parts,'Invalid package')
                    result[name+'/'+item.name[8:]]=sha256(tg.extractfile(item).read()).hexdigest()
    return result

def probe(remote,profile,release,refresh):
    import zlib,base64
    packed=base64.b64encode(zlib.compress(json.dumps(package_map(release)).encode(),9)).decode()
    payload=(HERE.parent/'dsh_tree/observer.py').read_text()+"""
import hashlib,base64,zlib
s=Observer(sys.argv[1])
st=s.probe()
method='permissionPresets/catalog'
permission=s.post('/api/'+method,{'type':'client-request','rpcId':str(uuid.uuid4()),'method':method,'payload':{'args':{}}})['result']
require(permission['ok'])
catalog=permission['value']
require(any(o['value']==catalog['defaultPreset'] for o in catalog['options']))
st['defaultPreset']=catalog['defaultPreset']
local=read_json(s.root/'runtime/app/node_modules/@deepseek-ai/dsh/package.json')['version']
mods=s.root/'dsh-home/profiles/web/node_modules'
bundles=s.post('/api/pluginManager/listBundles',{'type':'client-request','rpcId':str(uuid.uuid4()),'method':'pluginManager/listBundles','payload':{'args':{}}})['result']['value']
entries=s.post('/api/pluginManager/listPlugins',{'type':'client-request','rpcId':str(uuid.uuid4()),'method':'pluginManager/listPlugins','payload':{'args':{}}})['result']['value']
plugins={v['name']:[v['version'],[row.get('fiberPhase') for row in entries if row.get('moduleName')==v['name'] and row.get('enabled')]] for v in bundles if v['name'].startswith(('@local/','@jingyi'))}
require(local==sys.argv[2])
for path,digest in json.loads(zlib.decompress(base64.b64decode(sys.stdin.read()))).items():
 file=mods/path
 require(file.is_file() and hashlib.sha256(file.read_bytes()).hexdigest()==digest)
pulses=s.post('/api/dsh-history-catalog',{'action':'hub-pulses'})
require(isinstance(pulses.get('events'),dict))
projects=[p for p in s.memberships() if p['primary']]
require(projects)
histories=[]
entries=0
for project in projects:
 status=s.post('/api/dsh-history-catalog',{'action':'list','projectId':project['projectId'],'limit':50,'refresh':sys.argv[3]=='refresh'},timeout=90)
 histories.append([(i['origin'],i['status']) for i in status['sources']])
 entries+=len(status['entries'])
st.update(hostVersion=local,plugins=plugins,histories=histories,entries=entries,routes=s.configured_routes(),pulses=True)
print(json.dumps(st))
"""
    import subprocess
    script='python3 -B -c '+shlex.quote(payload)+' '+profile+' '+shlex.quote(release['host'])+(' refresh' if refresh else ' cached')
    proc=subprocess.run(remote.ssh_cmd(script),input=packed.encode(),capture_output=True,timeout=150)
    if proc.returncode:
        reason=(proc.stderr.decode(errors='replace').splitlines() or ['failed'])[-1].split(':')[0]
        raise RuntimeError('Live guard failed on '+profile+(' '+reason if reason.isidentifier() else ''))
    data=json.loads(proc.stdout)
    print(json.dumps(data),flush=True)
    check(data['host']==remote.name and data['profile']==profile and
          all(data['routes'].get(kind) is (mode!='disabled') for kind,mode in remote.providers.items()),
          'Route or host mismatch')
    check(set(data['plugins'])==set(release['profiles']['linux']),'Plugin membership changed')
    for name,expected in release['profiles']['linux'].items():
        version,phases=data['plugins'][name]
        check(expected['version']==version and phases and set(phases)=={'active'},'Inactive plugin '+name)
    origins={'codex':'codex-local','agy':'cli'}
    check(len(data['histories'])==(1 if remote.legacy else len(remote.projects)) and
          all([origins[kind],'complete'] in history
          for history in data['histories'] for kind,mode in remote.providers.items() if mode!='disabled'),
          'Incomplete native history')
    return data

def cli(remote,stage=None):
    folder='"$DSH_HOME/profiles/web"'
    if stage:
        import re
        check(re.fullmatch('[a-z0-9-]{1,48}',stage),'Invalid stage')
        folder='"$base/tree-'+stage+'/profiles/web"'
    # An SSH shell does not inherit the authenticated web Host's routing flags.
    # Mirror only this one boolean. Never pass through the Host's environment.
    flag=r"""
set -eu
pid="$(cat "$base/runtime/web.pid")"
case "$pid" in ''|*[!0-9]*) exit 1;; esac
test -O "/proc/$pid/environ"
unset DSH_CODEX_LONG_STREAM
if grep -zqxF DSH_CODEX_LONG_STREAM=1 "/proc/$pid/environ"; then
  test "$DSH_EXPECT_LONG_STREAM" = 1
  export DSH_CODEX_LONG_STREAM=1
fi
if test "$DSH_EXPECT_LONG_STREAM" = 1; then test "${DSH_CODEX_LONG_STREAM:-0}" = 1; fi
"""
    script=flag+'node --input-type=module - '+folder+'/node_modules/@local/dsh-history-catalog "$base/catalog/config.json" '+shlex.quote(json.dumps(remote.providers))+' <<\'JS\'\n'+(HERE/'cli-probe.mjs').read_text()+'\nJS'
    return json.loads(command(remote,script,timeout=155))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest',type=Path)
    parser.add_argument('ids',nargs='+',type=int,choices=range(1,len(names)))
    parser.add_argument('--source',type=Path)
    parser.add_argument('--staged',action='store_true')
    parser.add_argument('--plugin-only',action='store_true',help='Check a staged profile against the installed Host')
    parser.add_argument('--refresh',action='store_true')
    args=parser.parse_args()
    release=json.loads(args.manifest.read_text())
    stage=args.manifest.parent.name if args.staged else None
    for n in args.ids:
        key='r'+str(n)
        remote=registered(names[n],key)
        if not stage:probe(remote,key,release,args.refresh)
        if args.source:print(key,'runtime pass',runtime_tests(remote,args.source,stage,plugin_only=args.plugin_only),flush=True)
        print(key,json.dumps(cli(remote,stage)),flush=True)
