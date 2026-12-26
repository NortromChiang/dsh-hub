"""Probe the real target libraries, not a version string. No provider turns."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import tarfile

HERE = Path(__file__).resolve().parent
HUB = HERE.parents[1]
PROJECT = HUB.parent
TMP = PROJECT/'_tmp'
sys.path.insert(0, str(HERE.parent/'dsh_tree'))
CODING='@jingyi0605/codingns4dsh'

WORKFLOWS = '@local/dsh-workflows'

# Explicit allowlist. An unknown catalog stays unavailable. No default/premium fallback.
def smoke_choice(adapter, models):
    allowed = {'codex':'gpt-6.1-terra', 'antigravity':'gemini-4-hydrogen'}
    if adapter in allowed:
        for model in models:
            if model.get('id') != allowed[adapter] or not isinstance(model.get('efforts'),list):
                continue
            for tier in ('minimal','low'):
                if tier in model['efforts']:
                    return {'modelId':model['id'],'effortId':tier}
    raise ValueError('No verified budget model or low effort for '+adapter)

def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)

def run(cmd, cwd, env, expected_skip=0):
    task = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=210)
    log = task.stdout + task.stderr
    if task.returncode:
        print('\n'.join(line[:175] for line in log.splitlines() if re.search(r'✖|not ok|Error:|error TS',line))[:1800],file=sys.stderr)
        raise RuntimeError(f'{Path(cmd[0]).name} test failed')
    if '--test' not in cmd:
        return
    if expected_skip:
        reasons = [line for line in log.splitlines() if '# SKIP' in line]
        check(len(reasons)==1 and 'Plan listing and literal search stay within the opened workspace directory' in reasons[0],
              'Unexpected skipped regression')
    result = {k:int(v) for k,v in re.findall(r'^(?:ℹ|#) (tests|pass|fail|cancelled|skipped|todo) (\d+)',log,re.M)}
    check(result.get('tests',0)>0 and result['pass']+expected_skip==result['tests'] and result['skipped']==expected_skip, str(result))
    return result

def regression(source, mac, linux, version):
    # Use the exact sources for the installer. Dependencies are supplied by the local lock.
    env={**os.environ,'TMPDIR':str(TMP),'DSH_TELEMETRY_DISABLED':'1','AGY_CLI_DISABLE_AUTO_UPDATE':'true'}
    # Use the frozen source version, never file discovery, to decide whether
    # the goal tests are mandatory. Older UX releases retain their old totals.
    adapter=json.loads((source/'package.json').read_text())
    ux=re.search(r'\.ux\.(\d+)$',adapter['version'])
    check(adapter['name']=='@jingyi0605/codingns4dsh' and ux,'Unrecognized Codingns source')
    goals=int(ux[1])>=28
    goal_specs=['tests/ordinary-goal.spec.ts','tests/ordinary-goal-stream.spec.ts']
    if goals:
        for name in [*goal_specs,'tests/register-source-loader.mjs']:
            file=source/name
            check(file.is_file() and file.resolve()==source.resolve()/name,'Missing frozen Goal regression: '+name)
    signed=mac/'Contents/MacOS/DeepSeek Harness'
    mac_modules=mac/'Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai'
    check(linux.is_dir() and signed.is_file(),'Missing candidate host')
    for cmd in (['codesign','--verify','--deep','--strict',str(mac)],['codesign','-dv','--verbose=4',str(mac)]):
        cert=subprocess.run(cmd,capture_output=True,text=True,check=True)
    check('TeamIdentifier=NAN929V4UM' in cert.stderr and 'Identifier=com.deepseek.dsh' in cert.stderr,'Mac identity')
    for runtime,exe,extra in [(mac_modules,str(signed),{'ELECTRON_RUN_AS_NODE':'1'}),(linux,'node',{})]:
        js="""const fs=require('node:fs'),path=require('node:path')
const split = process.argv[2]==='0.4.0-rc.1'
const trigger = split ? 'dsh-client-input-trigger' : 'dsh-client-ui-input-trigger'
for(const unit of new Set(['dsh','dsh-compaction-basic','dsh-session','dsh-client-ui-commands',trigger,'dsh-client-ui-input-trigger','dsh-client-ui-sidebar-right','dsh-client-ui-plan','dsh-session-store','dsh-attachment'])){
 const dir=path.join(process.argv[1],unit)
 if(JSON.parse(fs.readFileSync(path.join(dir,'package.json'))).version!==process.argv[2]) throw Error('Host version drift '+unit)
}
for(const [unit,source,terms] of [
 ['dsh-client-ui-conversation','client',['slash/input-consume-token','slash/input-begin-command','conversation.input','data-conversation-session']],
 ['dsh-client-ui-sidebar-right','client',['active(){','isExpanded(){','replaceTab','openResource(','this.mounted','kind:chosen.kind,contentId:address']],
 [trigger,'client',['const WORD_CHAR=','function boundaryOk(','const detectTrigger=']],
 ['dsh-client-ui-plan','client',['conversation.plan-review.actions','sidebar.right.pane.tab','/plan off']],
 ['dsh-session-store','index',['validateSessionLog']],['dsh-plan-mode','index',['plan/mode','exit_plan_mode']],
 ['dsh-attachment','index',['admitPromptContent']],['dsh-compaction-basic','index',['compactPressure','compactIfNeeded']]]){
 const code=fs.readFileSync(path.join(process.argv[1],unit,'lib',source+'.js'),'utf8')
 for(const term of terms) if(!code.includes(term))throw Error('Contract changed '+unit+' '+term)
 if(unit===trigger){
   const snippet=code.slice(code.indexOf('const WORD_CHAR='),code.indexOf('const detectTrigger='))
   const owns=require('node:vm').runInNewContext(snippet+';boundaryOk',{}, {timeout:1000})
   for(const prefix of ['','正文','X','5','_','。','，','(', ' ','🌟','𠮷']){
     const native=!/[\\p{L}\\p{N}_]/u.test(prefix.charAt(prefix.length-1))
     if(owns(prefix+'/plan',prefix.length,'/')!==native)throw Error('Host changed slash ownership')
   }
   if(split)for(const prefix of ['https:', 'https:/', 'folder', '/']){
     if(owns(prefix+'/plan',prefix.length,'/'))throw Error('Host changed slash exclusions')
   }
 }
}"""
        run([exe,'-e',js,str(runtime),version],source,{**env,**extra})
    run(['node','node_modules/typescript/bin/tsc','-p','tsconfig.json'],source,env)
    base=['--import','./tests/register-css-loader.mjs','--test','--test-reporter=tap','--test-concurrency=3']
    suites='native-session-bridge external-compaction-pressure native-compaction-regressions session-compaction cli-native-compaction dsh-capability-registry dsh-capability-adapters cli-adapters-codex-lifecycle cli-adapters-codex-permissions cli-auto-compaction-display a0-subscription-hardening antigravity-plan-isolation plan-readonly-entry cli-adapters-antigravity-permissions session-title-optimization history-binding cli-adapters-antigravity-image subscription-model-catalog client-model-catalog-scope session-model-selection'.split()
    mac_suites=['external-compaction-pressure']
    if int(ux[1])>=32:
        # Verify actual session data, projection cache and replay on both Host libraries.
        # All usage samples are synthetic. No external adapter or provider is launched.
        shared=['session-performance','cli-adapters-claude-accounting','peer-host-attachments']
        suites.extend([*shared,'session-prompt-translation','host-entry'])
        mac_suites.extend(shared)
    specs=[f'tests/{x}.spec.ts' for x in suites]
    # The Linux-only directory test is run on the installed Linux entry by the fleet probe.
    summary={'linuxRuntime':run(['node',*base,*specs],source,{**env,'CODINGNS_STAGE0_RUNTIME_DIR':str(linux)},int(sys.platform!='linux'))}
    summary['macRuntime']=run([str(signed),*base,*(f'tests/{x}.spec.ts' for x in mac_suites)],source,
            {**env,'CODINGNS_STAGE0_RUNTIME_DIR':str(mac_modules),'ELECTRON_RUN_AS_NODE':'1'})
    if goals:
        summary['ordinaryGoal']=run(['node','--import','./tests/register-source-loader.mjs',
            '--test','--test-reporter=tap',*goal_specs],source,{**env,'CODINGNS_STAGE0_RUNTIME_DIR':str(linux)})
    return summary

def workflow_bundle(manifest):
    # UX29 introduced the Host-only session selector. Require the new package
    # in BOTH roles from this release onward, never by mere file discovery.
    profiles=manifest['profiles']
    check(set(profiles)=={'mac','linux'},'Missing profile')
    enabled=set()
    for pkgs in profiles.values():
        ux=re.search(r'\.ux\.(\d+)$',pkgs.get(CODING,{}).get('version',''))
        enabled.add(bool(ux and int(ux[1])>=29))
    check(len(enabled)==1,'Inconsistent selector capability across profiles')
    if False in enabled:
        check(all(WORKFLOWS not in p for p in profiles.values()),'Workflow requires a session selector')
        return None
    for name in (CODING,WORKFLOWS):
        check(name in profiles['mac'] and profiles['mac'][name]==profiles['linux'].get(name),
              'Inconsistent or missing shared package: '+name)
    spec=profiles['mac'][WORKFLOWS]
    version=spec['version']
    check(re.fullmatch(r'\d+\.\d+\.\d+',version) and tuple(map(int,version.split('.')))>=(0,2,0)
          and spec['file']=='local-dsh-workflows-'+version+'.tgz',
          'Expected a stable native Workflows release')
    if int(version.split('.')[0]) >= 1:
        ux=re.search(r'\.ux\.(\d+)$',profiles['mac'][CODING]['version'])
        check(ux and int(ux[1])>=30,'Collaboration requires scoped subscription tools')
        if tuple(map(int,version.split('.')[:2])) >= (1,1):
            check(int(ux[1])>=31,'Native Plan requires the scoped workflow Plan adapter')
    return spec

def verify_bundles(manifest):
    TMP.mkdir(mode=0o700,parents=True,exist_ok=True)
    check(TMP.resolve()==TMP and TMP.is_dir(), "Invalid project scratch directory")
    workflow=workflow_bundle(manifest)
    if workflow:
        from workflows_release import inspect_source, inspect_package
        root=HUB/'release/latest'
        pkg,tree=inspect_source(HUB/'source/plugins/workflows')
        check(pkg['version']==workflow['version'] and
              {'src/native-contract.mjs','src/native-engine.mjs','src/native-driver.mjs',
               'tests/native-driver.test.mjs','tests/native-engine.test.mjs'}<=tree.keys(),
              'Incomplete native workflow sources')
        inspect_package(root/workflow['file'],tree)
    for role,pkgs in manifest['profiles'].items():
        names=set()
        for name,desc in pkgs.items():
            f=HUB/'release/latest'/desc['file']
            check(f.resolve()==f and f.is_relative_to(HUB/'release/latest') and hashlib.sha256(f.read_bytes()).hexdigest()==desc['sha256'],name)
            with tempfile.TemporaryDirectory(dir=TMP) as work:
                with tarfile.open(f) as tar:
                    pkg=json.load(tar.extractfile('package/package.json'))
                    check(pkg['version']==desc['version'] and pkg['name']==name,name)
                    if name.startswith('@local/'):
                        check(pkg['engines']['dsh']==manifest['host'],name)
                    for member in tar:
                        if member.isfile() and member.name.endswith(('.js','.mjs')) and not member.name.startswith('package/data/'):
                            check('..' not in Path(member.name).parts and member.name.startswith('package/'),'Invalid member')
                            script=Path(work)/'check.mjs'
                            script.write_bytes(tar.extractfile(member).read())
                            subprocess.run(['node','--check',str(script)],check=True)
            names.add(name)
        expected={'@jingyi0605/codingns4dsh','@local/dsh-history-catalog','@local/dsh-usage-ledger'}
        expected.update({'@local/dsh-desktop-projects'} if role=='mac' else {'@local/dsh-project-guest'})
        if workflow:
            expected.add(WORKFLOWS)
        check(names==expected,'Incomplete profile')

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source',type=Path)
    parser.add_argument('--mac',type=Path,default=Path('/Applications/DeepSeek Harness.app'))
    parser.add_argument('--linux-modules',type=Path)
    parser.add_argument('--target')
    parser.add_argument('--manifest',type=Path)
    args=parser.parse_args()
    check(args.manifest or args.source,'Choose a target')
    if args.manifest:
        verify_bundles(json.loads(args.manifest.read_text()))
        print('Verified plugin manifests, packages and scripts')
    if args.source:
        print(json.dumps(regression(args.source,args.mac,args.linux_modules,args.target)))
