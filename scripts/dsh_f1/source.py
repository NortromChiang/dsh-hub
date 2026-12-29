"""Run locally or on one registered project. Only numeric records and scoped identifiers leave the process."""
import os,sys,sqlite3,json,hashlib,subprocess,tempfile,datetime,concurrent.futures,select,time
from pathlib import Path
os.umask(0o077)
n=int(sys.argv[1])
quota='--quotas' in sys.argv
base=Path(os.environ['base']) if n else Path.cwd()/'_tmp/dsh-runtime'
home=Path.home()
when=lambda:datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')
digest=lambda x:hashlib.sha256(json.dumps(x,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
def check(value):
    if not value: raise ValueError("unverified source")
def read_ledger(folder):
    file=folder/'ledger/events.sqlite'
    check(file.is_file() and file.resolve()==file and file.stat().st_uid==os.getuid() and not file.stat().st_mode&0o077)
    # macOS SQLite cannot create WAL sidecars on a read-only connection.
    wal=Path(str(file)+'-wal')
    closed=not wal.exists()
    modified=file.stat().st_mtime_ns
    db=sqlite3.connect(file.as_uri()+'?mode=ro'+('&immutable=1' if closed else ''),uri=True,timeout=5)
    out={'tasks':[],'events':[],'sourceCoverage':[]}
    try:
        db.execute('BEGIN')
        filter=" AND digest NOT IN (SELECT digest FROM superseded)" if db.execute("SELECT 1 FROM sqlite_master WHERE name='superseded'").fetchone() else ''
        for collection,row in db.execute("SELECT collection,json FROM observations WHERE collection!='quotas'"+filter+" ORDER BY digest"):
            if collection not in out:continue
            obj=json.loads(row)
            if collection=='tasks':
                obj={k:v for k,v in obj.items() if k in ('id','parentId','kind','vendor','label')}
            out[collection].append(obj)
    finally:db.close()
    if closed:check(not wal.exists() and file.stat().st_mtime_ns==modified)
    return out

def verify_pilot_sources(events,folder,tag,registry_id):
    """The R1 native importer and the DSH catalog have distinct host IDs."""
    check(tag=='r1' and registry_id and registry_id!=os.environ['DSH_CATALOG_ID'])
    config=folder/'catalog/config.json'
    check(config.is_file() and config.resolve()==config and config.stat().st_uid==os.getuid()
          and not config.stat().st_mode&0o077)
    catalog=json.loads(config.read_bytes())
    check(catalog['hostId']==os.environ['DSH_CATALOG_ID'])
    workspaces={p['workspaceId'] for p in catalog['projects']}
    check(workspaces and all(isinstance(w,str) and w for w in workspaces))
    for e in events:
        if e['origin']=='dsh':
            check(e['hostId']==catalog['hostId'] and e['workspaceId'] in workspaces)
        else:
            check(tag=='r1' and e['origin']=='native-app' and e['hostId']==registry_id)

def augment_usage(bundle,folder,*,only_session=None):
    """Add verified pre-handoff settlements in memory, without modifying the ledger."""
    if not (folder/'catalog/config.json').is_file():
        return bundle
    # sync.py sends the identical projector in the SSH stdin payload. Only
    # scoped ids for deduplication go to Node, never the saved task labels.
    code=globals().get('_ORDINARY_USAGE_JS')
    if code is None:code=Path(__file__).with_name('ordinary-usage.mjs').read_bytes()
    node=base/('runtime/node-v24.22.3-linux-x64/bin/node' if n else
               'node/bin/node')
    summary={'tasks':[{'id':t['id']} for t in bundle['tasks']],
             'events':[{k:e.get(k) for k in ('eventId','taskId','epoch','role','source')} for e in bundle['events']]}
    options={} if only_session is None else {'onlySession':only_session}
    driver="""
const {summary,options}=JSON.parse(readFileSync(0,'utf8'))
const data=await augmentUsage(summary,process.argv[1],options)
console.log(JSON.stringify({events:data.events.slice(summary.events.length),
    tasks:data.tasks.slice(summary.tasks.length),ordinary:data.ordinary}))
"""
    response=subprocess.run([str(node),'--input-type=module','-e',code.decode('utf8')+driver,str(folder)],
        env={k:os.environ[k] for k in ('TMPDIR','LANG','PATH') if k in os.environ},
        input=json.dumps({'summary':summary,'options':options}).encode(),
        capture_output=True,check=True,timeout=25)
    delta=json.loads(response.stdout)
    check(delta['ordinary']['added']==len(delta['events']))
    return {**bundle,'events':bundle['events']+delta['events'],'tasks':bundle['tasks']+delta['tasks'],
            'ordinary':delta['ordinary']}

# The remote copy arrives as a self-contained stdin program. Only the Mac
# can load the owner-only registration, and only when invoked as a command.
desktop_config={}
def desktop_root():
    return Path(desktop_config.get('data_dir',home/'.dsh'))/'desktop-projects'

def route_mode(kind):
    if n:
        if os.environ.get('DSH_PROJECT_SCHEMA')=='2':
            return os.environ['DSH_'+kind.upper()+'_MODE']
        return 'proxy'
    return desktop_config.get('providers',{}).get(kind,'proxy')

def local_catalog():
    import stat
    file=desktop_root()/'catalog/config.json'
    check(file.resolve(strict=True)==file)
    with os.fdopen(os.open(file,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as inp:
        meta=os.fstat(inp.fileno())
        check(stat.S_ISREG(meta.st_mode) and meta.st_nlink==1 and meta.st_uid==os.getuid() and not meta.st_mode&0o077)
        return json.load(inp)

def local_proxy(vendor):
    import re
    sources=local_catalog()['sources']
    routes={}
    for kind in ('codex','agy'):
        rows=[item for item in sources if item['kind']==kind]
        mode=route_mode(kind)
        if mode=='disabled':
            check(not rows)
            continue
        row,=rows
        if mode=='direct':
            check('proxy' not in row)
            routes[kind]=None
            continue
        check(mode=='proxy')
        value=row['proxy']
        match=re.fullmatch(r'http://(127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})/?',value)
        check(match and int(match[2])<=65535)
        routes[kind]='http://'+match[1]+(':'+match[2] if match[2]!='80' else '')
    proxies=[value for value in routes.values() if value]
    check(len(set(proxies))==len(proxies) and vendor in routes)
    return routes[vendor]

def cli_env(vendor):
    mode=route_mode(vendor)
    check(mode in ('direct','proxy'))
    if n:
        port=int(os.environ[vendor+'Port'])
        check(1024<=port<=65535 if mode=='proxy' else port==0)
        url='http://127.0.0.1:'+str(port) if port else None
    else:
        url=local_proxy(vendor)
    env=dict(HOME=str(home),USER=os.environ['USER'],PATH=os.environ['PATH'],TMPDIR=os.environ['TMPDIR'],
        NO_COLOR='1',LANG='en_US.UTF-8',AGY_CLI_DISABLE_AUTO_UPDATE='true')
    if url:
        env.update(HTTP_PROXY=url,HTTPS_PROXY=url,http_proxy=url,https_proxy=url,
                   NO_PROXY='localhost,127.0.0.1,::1',no_proxy='localhost,127.0.0.1,::1')
    return env
def codex_read(method, params=None, *, allow_unavailable=False):
    cli=os.environ['codexExe'] if n else '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
    p=subprocess.Popen([cli,'app-server','-c','analytics.enabled=false'],env=cli_env('codex'),
        stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,bufsize=0)
    data=b''
    deadline=time.monotonic()+24 if allow_unavailable else None
    def call(i,name,params=None):
        nonlocal data
        req={'method':name}
        if params is not None:req['params']=params
        if i:req.update(id=i)
        p.stdin.write((json.dumps(req)+'\n').encode())
        end=time.monotonic()+20
        if deadline is not None:end=min(end,deadline)
        while i:
            check(time.monotonic()<end)
            while b'\n' not in data:
                check(select.select([p.stdout],[],[],max(0,end-time.monotonic()))[0])
                chunk=os.read(p.stdout.fileno(),65536)
                check(chunk and len(data)<4000000)
                data+=chunk
            line,data=data.split(b'\n',1)
            row=json.loads(line)
            if row.get('id')==i:
                check(isinstance(row.get('result'),dict))
                return row['result']
    def identity(i):
        value=call(i,'account/read',{'refreshToken':False})
        check(value['account']['type']=='chatgpt' and value['requiresOpenaiAuth'] is True)
        user,account=value['userId'],value['workspaceRouting']['chatgptAccountId']
        check(isinstance(user,str) and user and isinstance(account,str) and account)
        return digest(['codex:chatgpt',user,account])
    try:
        call(1,'initialize',{'clientInfo':{'name':'dsh_f1_read','version':'1.0.0'},'capabilities':{'experimentalApi':True,'explicitGatewayOauth':True}})
        call(0,'initialized',{})
        account=identity(2)
        try:result=call(3,method,params)
        except (ValueError,KeyError,OSError):
            if not allow_unavailable:raise
            result=None
        check(identity(4)==account)
    finally:
        p.stdin.close()
        try:p.wait(timeout=3)
        except subprocess.TimeoutExpired:
            p.terminate()
            try:p.wait(timeout=2)
            except subprocess.TimeoutExpired:p.kill();p.wait()
        finally:p.stdout.close()
    return account,result
def codex():
    account,result=codex_read('account/rateLimits/read',{})
    windows=[]
    for key,group in (result.get('rateLimitsByLimitId') or {'codex':result['rateLimits']}).items():
        for kind in ['primary','secondary']:
            w=group.get(kind)
            if not w:continue
            used=w.get('usedPercent')
            end=w.get('resetsAt')
            check(type(used) in (int,float) and 0<=used<=100)
            windows.append(dict(vendor='openai',accountId=account,groupId=group.get('limitId') or key,
                windowId={10080:'weekly',300:'5h'}.get(w.get('windowDurationMins'),kind),
                remainingPercent=100-used,observedAt=when(),
                resetsAt=datetime.datetime.fromtimestamp(end,datetime.timezone.utc).isoformat() if end else None))
    check(windows)
    return windows
def agy_windows(raw):
    # AGY's supported JSON reports groups and buckets. It need not identify an
    # account. Keep observations separated by environment rather than inferring
    # that every remote belongs to the same subscription.
    if raw.get('status') not in ('SUCCESS',None):return []
    fields=raw.get('command',{}).get('data') or raw.get('data') or raw
    if not isinstance(fields,dict):return []
    windows=[]
    for g in fields.get('groups') or []:
        if not isinstance(g,dict):continue
        group=g.get('name') or g.get('display_name') or g.get('displayName')
        if not isinstance(group,str) or not group.strip():continue
        for w in g.get('buckets') or []:
            if not isinstance(w,dict) or w.get('disabled'):continue
            frac=w.get('remaining_fraction',w.get('remainingFraction'))
            if type(frac) not in (int,float) or not 0<=frac<=1:continue
            label=w.get('window') or w.get('name')
            if not isinstance(label,str):continue
            end=w.get('reset_time') or w.get('resetTime')
            windows.append(dict(vendor='google',accountId=digest(['agy:host',n]),groupId=group,
                windowId=label,remainingPercent=round(frac*100,6),resetsAt=iso_end(end),observedAt=when()))
    return windows

def iso_end(value):
    try:
        moment=datetime.datetime.fromisoformat(value.replace('Z','+00:00'))
        if moment.tzinfo:return moment.astimezone(datetime.timezone.utc).isoformat()
    except (ValueError,AttributeError,TypeError):pass
    return None

def agy():
    cli=base/'agy/bin/agy'
    with tempfile.TemporaryDirectory(dir=os.environ['TMPDIR']) as tmp:
        tmp=Path(tmp)
        no=tmp/'open'
        no.write_text('#!/bin/sh\nexit 1\n')
        no.chmod(0o700)
        (tmp/'xdg-open').symlink_to(no)
        env=cli_env('agy')
        env.update(PATH=str(tmp)+':/usr/local/bin:/usr/bin:/bin',BROWSER=str(no),TMPDIR=str(tmp))
        p=subprocess.run([str(cli),'usage','--json'],env=env,cwd=tmp,
            stdin=subprocess.DEVNULL,capture_output=True,timeout=38,check=True)
        windows=agy_windows(json.loads(p.stdout))
    check(windows)
    return windows

def project_weekly(rows):
    result=dict(codex=None,gemini=None,claude=None)
    seen=set()
    for row in rows:
        if str(row.get('windowId')).casefold() not in ('weekly','weekly limit remaining'):continue
        name=str(row.get('groupId')).casefold()
        if row['vendor']=='openai' and name in ('codex','codex-main'):key='codex'
        elif row['vendor']=='google' and 'gemini' in name:key='gemini'
        elif row['vendor']=='google' and ('claude' in name or 'gpt' in name):key='claude'
        else:continue
        remaining=row.get('remainingPercent')
        if type(remaining) not in (float,int) or not 0<=remaining<=100:continue
        end=iso_end(row.get('resetsAt'))
        if end and datetime.datetime.fromisoformat(end)<=datetime.datetime.now(datetime.timezone.utc):continue
        value=dict(usedPercent=round(100-remaining,6),resetsAt=end)
        if key in seen and result[key]!=value:result[key]=None
        else:result[key]=value
        seen.add(key)
    return result

def weekly():
    check(n==0)
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        fields=[]
        requests=[pool.submit(fn) for kind,fn in (('codex',codex),('agy',agy)) if route_mode(kind)!='disabled']
        for request in requests:
            try:fields.extend(request.result())
            except Exception:pass
    return project_weekly(fields)

if __name__=='__main__':
    if not n:
        sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
        from hub_config import load
        settings=load()
        desktop_config=settings['desktop']
        legacy=settings.get('version',1)==1
    else:
        legacy=os.environ.get('DSH_PROJECT_SCHEMA')!='2'
    if '--profile-tokens' in sys.argv:
        try:
            check(n==0)
            account,profile=codex_read('account/usage/read',allow_unavailable=True)
            print(json.dumps(dict(account=account,observedAt=when(),profile=profile),separators=(',',':')))
        except Exception:
            raise SystemExit('Codex Profile account could not be verified') from None
        sys.exit(0)
    if '--weekly' in sys.argv:
        print(json.dumps(weekly(),separators=(',',':')))
        sys.exit(0)
    if n:
        check(base.resolve()==base and os.environ['stage']==f'r{n}' and base.stat().st_uid==os.getuid())
        if not legacy or n>1:check((base/'stage-id').read_text().strip()==os.environ['hostId'])
    inputs=[(f'r{n}',base)] if n else ([('a5',base/'a5')] if legacy else [])
    # The regular desktop inherited the R1.1 ledger. Counting both would duplicate it.
    if not n:
        desktop=desktop_root()
        flag=desktop/'installation.json'
        check(flag.exists())
        if flag.exists():
            check(flag.resolve()==flag and flag.stat().st_uid==os.getuid() and not flag.stat().st_mode&0o077)
            settings=json.loads(flag.read_text())
            check(settings.get('version')==1 and settings.get('repo')==str(Path.cwd()))
            inputs.append(('desktop',desktop))
        ledger_host=local_catalog()['hostId']
        check(isinstance(ledger_host,str) and ledger_host.strip())
    result={'stage':n,'profiles':{},'quotas':[],'unavailable':[]}
    for tag,folder in inputs:
        bundle=augment_usage(read_ledger(folder),folder)
        if legacy and n==1:
            verify_pilot_sources(bundle['events'],folder,tag,os.environ['hostId'])
        else:
            expected=os.environ['DSH_CATALOG_ID'] if n else ledger_host
            check(all(e['hostId']==expected for e in bundle['events']))
        result['profiles'][tag]=bundle
    if quota:
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            requests=[(name,pool.submit(fn)) for kind,name,fn in (('codex','openai',codex),('agy','google',agy))
                      if route_mode(kind)!='disabled']
            for name,f in requests:
                try:result['quotas']+=f.result()
                except Exception as e:result['unavailable'].append([name,type(e).__name__])
    result['checkedAt']=when()
    print(json.dumps(result,separators=(',',':')))

