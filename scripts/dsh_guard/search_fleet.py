"""Read-only finder and workspace acceptance. stdout contains aggregate checks only.

Run --offline --release PATH for a synthetic title replay without SSH.
Run --release PATH --require-branch ID [ID ...] on a matching live fleet.
firstMs / repeatMs measure two different misses in up to 16 idle DSH tasks.
These checks verify Host-side anchors and do not assert visual scrolling.
"""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import inspect
import json
from pathlib import Path
import shlex
import subprocess
import sys
import tarfile
import zlib

from active_releases import CURRENT


def replay_titles(source, payload):
    # Linux limits each argument independently. Pass both the renderer and the
    # title fixture via stdin, keeping task data out of argv and script source.
    bootstrap="""
import {readFileSync} from 'node:fs'
const [source,input]=JSON.parse(readFileSync(0,'utf8'))
globalThis.finderInput=input
await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))
"""
    proc=subprocess.run(['node','--input-type=module','-e',bootstrap],
                        input=json.dumps([source,payload]).encode(),capture_output=True,timeout=15)
    if proc.returncode: raise RuntimeError('Renderer replay failed')
    result=json.loads(proc.stdout)
    if set(result)!={'titleReplay','aliasReplay'} or any(type(n) is not int or n<0 for n in result.values()):
        raise RuntimeError('Unexpected renderer output')
    return result


def visible_message(event, meta=None):
    """Select positive search probes from visible dialogue, never Host injections."""
    kind=event.get('type')
    data=event.get('data') or {}
    msg=data.get('message') if kind=='assistant/message' else data if kind=='user/message' else None
    if not isinstance(msg,dict) or msg.get('role') not in ('user','assistant'):
        return None
    src=msg.get('source') or {}
    if not isinstance(src,dict) or src.get('form'):
        return None
    if meta is not None:
        # Legacy imports without reliable provenance cannot be positive samples.
        return msg if meta.get('origin') in ('human','assistant') else None
    if msg['role']=='user':
        return msg if src.get('kind') in (None,'user','retry') else None
    return msg if src.get('kind') in (None,'model','assistant') else None


def audit(o, inventory):
    o.login()
    routes = o.configured_routes()
    for kind in ('codex','agy'):
        mode = os.environ.get('DSH_'+kind.upper()+'_MODE','proxy')
        require(routes.get(kind) is (mode!='disabled'))
    projects = [p for p in o.memberships() if p['primary']]
    require(projects)
    return [audit_project(o, inventory, p) for p in projects]


def audit_project(o, inventory, p):
    from urllib.error import HTTPError
    import subprocess
    import unicodedata

    def fold(value):
        return unicodedata.normalize('NFC',value).lower()

    def word(value):
        if not isinstance(value,str):
            return None
        found = re.search(r'[\u4e00-\u9fff]{2,6}|[a-zA-Z]{3,8}|[a-zA-Z0-9\u4e00-\u9fff]', value)
        if found:
            return found.group()

    ps = dict(workspaceId=p['workspaceId'],projectId=p['projectId'])
    endpoint='/api/dsh-history-catalog'
    rows=o.rpc('session/list',{})['items']
    summary=o.summarize([dict(p)],rows,o.links())[0]
    candidates=[r for r in summary['sessions'] if not r['blank'] and not r['running'] and SESSION_ID.fullmatch(r['sessionId'])]
    require(candidates)
    stats=dict(project=1,dsh=len(candidates),locatorSupport=locate)
    phase='list'
    def check(value):
        if not value:
            raise RuntimeError(phase)

    try:
        # All request content stays in this Host. Sample visible DSH text and
        # path mentions independently of the new search endpoint.
        text=file=branch=native=side=agy=None
        def sample(key, parts, source):
            nonlocal text,file,branch,native,agy
            for part in parts:
                if not isinstance(part,dict) or part.get('type')!='text':
                    continue
                phrase=part.get('text')
                if not isinstance(phrase,str) or phrase.startswith(('[历史工具记录]','[历史系统消息]','[原生内容缺失]','[历史附件]')):
                    continue
                if source=='dsh' and not text and word(phrase): text=key,word(phrase)
                if source=='codex' and not native and word(phrase): native=key,word(phrase)
                if source=='agy' and not agy and word(phrase): agy=key,word(phrase)
                # URLs ending in a file extension must not become file samples.
                # Exclude network paths and oversized tokens independently.
                if not file:
                    for token in re.split(r'[\s`"\'=<>:,()\[\]{};|，。]+',phrase):
                        if token.startswith('//') or len(token)>512: continue
                        match=re.search(r'\.(?:md|py|cpp|hpp|cc|sh|json|txt|mlir|yaml|rs|go|h|c)\b|src/|tests?/',token,re.I)
                        if match:
                            file=key,match.group()
                            stats['fileSource']=source
                            break
                match=re.search(r'(?:\brefs/heads/|\bgit\s+(?:checkout|switch)\s+(?:-[\w-]+\s+)*|(?:分支|branch)\s*(?:[：:=]\s*)?)["\'`]?([A-Za-z0-9._/-]{2,42})',phrase,re.I)
                if not branch and match: branch=key,match[1]
        for row in candidates[:12]:
            key=row['sessionId']
            page=o.rpc('session/events',dict(address=dict(kind='session',sessionId=key),maxMessages=12))
            meta=None
            for wrapper in page['records']:
                event=wrapper['event']
                value=visible_message(event,meta)
                meta=(event.get('data') or {}) if event['type']=='plugin:local/history-import/item' else None
                if value:
                    sample(key,value.get('content') or [],'dsh')
            if text and file: break
        stats.update(textSample=bool(text),fileSample=bool(file))
        check(text)
        catalog=o.query(dict(ps,action='history',limit=50))
        check(isinstance(catalog.get('entries'),list))
        entries=list(catalog['entries'])
        cursor=catalog.get('nextCursor')
        seen=set()
        while cursor:
            check(cursor not in seen and len(seen)<40)
            seen.add(cursor)
            page=o.query(dict(ps,action='history',limit=50,cursor=cursor))
            entries.extend(page['entries'])
            cursor=page.get('nextCursor')
        check(len(entries)==len({x['entryKey'] for x in entries}))
        catalog.update(entries=entries,nextCursor=None)
        stats['catalog']=len(entries)
        side=next((r['entryKey'] for r in entries if r.get('taskRole')=='side'),None)
        codex=[r for r in entries if r['vendor']=='codex' and r.get('taskRole')!='side' and r.get('readable')]
        for row in codex:
            name=word(row.get('branch'))
            if name: branch=row['entryKey'],name;break
        if codex:
            phase='native-read'
            # Test cold catalogs too. read() checks current account, cwd and
            # vendor before returning verified thread metadata and content.
            samples={r['entryKey']:r for r in codex[:4]+codex[-3:]+codex[6::5][:5]}
            for i,row in enumerate(samples.values()):
                key=row['entryKey']
                try:
                    page=o.post(endpoint,dict(action='read',projectId=ps['projectId'],entryKey=key,kind='items',limit=24),timeout=40)
                except HTTPError:
                    continue
                if word(page.get('branch')): branch=key,word(page['branch'])
                for wrapper in page['items']:
                    item=wrapper.get('item',wrapper)
                    if not file and item.get('type')=='fileChange':
                        for change in item.get('changes') or []:
                            path=change.get('path') or change.get('file_path')
                            if word(path):
                                file=key,word(path)
                                stats['fileSource']='fileChange'
                                break
                    if item.get('type') not in ('userMessage','agentMessage'): continue
                    parts=item.get('content')
                    if not isinstance(parts,list): parts=[{'type':'text','text':item.get('text')}]
                    sample(key,parts,'codex')
                if native and branch and file: break
                if native and file and i>=3: break
        phase='agy-read'
        for row in [r for r in entries if r['vendor']=='agy' and r.get('taskRole')!='side' and r.get('readable')][:3]:
            key=row['entryKey']
            req=dict(action='read',projectId=ps['projectId'],entryKey=key)
            try:
                turns=o.post(endpoint,dict(req,kind='turns',limit=2),timeout=35)
                if not turns['items']: continue
                page=o.post(endpoint,dict(req,kind='items',turnId=turns['items'][0]['id'],limit=12),timeout=35)
            except HTTPError:
                continue
            for item in page['items']:
                if item.get('type') in ('userMessage','agentMessage'):
                    sample(key,[{'type':'text','text':item.get('text')}],'agy')
            if agy: break
        stats.update(nativeSample=bool(native),branchSample=bool(branch),fileSample=bool(file),agySample=bool(agy))
        # Run the release's original renderer functions on the authorized title
        # projection. The fetch replay can answer list only, never other routes.
        phase='title-replay'
        source=replay
        payload=dict(summary=dict(summary,host=os.environ['name'],profile=o.stage,status='ready',generation='qa'),
                     catalog=catalog)
        stats.update(replay_titles(source,payload))
        check(stats['titleReplay']>0)

        if inventory:
            return stats

        anchors={}
        def verify_anchor(key,hit,query):
            nonlocal phase
            phase='locate-'+hit['field']
            locator=hit['locator']
            check(isinstance(locator,str) and re.fullmatch('[0-9a-f-]{36}',locator))
            request=dict(ps,action='search',field='location',query=locator,keys=[key])
            point=o.post(endpoint,request)
            check(point['query']==query and point['field']==hit['field'] and point['snippet']==hit['snippet'])
            anchors[key]=request
            if point.get('requestId'):
                page=o.post(endpoint,dict(action='cross-side',sessionId=key))
                check(point['sideRevision']==page['sideRevision'])
                for _ in range(32):
                    row=next((x for x in page['sideTurns'] if x['requestId']==point['requestId']),None)
                    if row is not None or not page.get('sideBefore'): break
                    page=o.post(endpoint,dict(action='cross-side',sessionId=key,sideBefore=page['sideBefore']))
                check(row and point['part'] in ('text','question') and fold(query) in fold(row[point['part']]))
                stats['sideAnchor']=True
            elif type(point.get('seq')) is int:
                seq=point['seq']
                check(seq>=0)
                state=o.rpc('session/state',dict(sessionId=key))
                check(state['cursor']>=seq)
                page=o.rpc('session/events',dict(address=dict(kind='session',sessionId=key),maxMessages=10,
                                               throughSeq=state['cursor'],beforeSeq=seq+1))
                event=next((x['event'] for x in page['records'] if x['event']['seq']==seq),None)
                check(event and event['type'] in ('user/message','assistant/message','tool/call','workspace/changes'))
                value=event['data']
                if event['type']=='assistant/message': value=value['message']
                if point.get('messageId'): check(value.get('id')==point['messageId'])
                if event['type'] in ('user/message','assistant/message'):
                    check(any(part.get('type')=='text' and fold(query) in fold(part.get('text') or '') for part in value['content']))
                    stats['dshAnchor']=True
            elif point.get('itemId'):
                req=dict(action='read',projectId=ps['projectId'],entryKey=key,kind='items',limit=50)
                cursor=point.get('cursor')
                if isinstance(cursor,dict):
                    check(cursor.get('turns'))
                    req['turnId']=cursor['turns'][0]
                    cursor=cursor.get('items')
                if cursor: req['cursor']=cursor
                page=o.post(endpoint,req,timeout=40)
                check(any(x.get('item',x).get('id')==point['itemId'] and
                          (not x.get('turnId') or not point.get('turnId') or x.get('turnId')==point['turnId'])
                          for x in page['items']))
                owner=next((x.get('ownerSessionId') for x in entries if x['entryKey']==key),None)
                if owner in p['ids']-p['archivedIds']:
                    check(o.post(endpoint,dict(request,keys=[owner]))==point)
                    stats['ownerAnchor']=True
                stats['nativeAnchor']=True
            else:
                check(hit['field']=='branch')
                stats['metadataBranch']=True
            stats['locators']=stats.get('locators',0)+1

        def search(field,key,query,positive=True):
            nonlocal phase
            step='search-'+('dsh-' if key.startswith('session-') else 'native-')+field
            args=dict(field=field,keys=[key],query=query)
            if locate: args.update(locate=True)
            found=[]
            seen=set()
            while True:
                phase=step+'-query'
                page=o.query(dict(ps,action='history',search=args))
                phase=step+'-skipped'
                check(not page.get('error') and page['skipped']==0)
                for hit in page['hits']:
                    phase=step+'-keys'
                    check(set(hit)==({'key','field','snippet','locator'} if locate else {'key','field','snippet'}) and hit['key']==key and
                          hit['field'] in ('text','file','branch','side') and
                          (field=='all' or hit['field']==field or (field=='text' and hit['field']=='side')))
                    phase=step+'-snippet'
                    check(isinstance(hit['snippet'],str) and 0<len(hit['snippet'])<=256 and fold(query) in fold(hit['snippet']))
                    if locate: verify_anchor(key,hit,query)
                    found.append(hit)
                token=page.get('nextCursor')
                if not token: break
                phase=step+'-cursor'
                check(token not in seen and len(seen)<10)
                seen.add(token)
                args.update(cursor=token)
            phase=step+('-absent' if not found else '-count')
            if positive is not None: check(len(found)==int(positive))
            return bool(found)

        check(search('text',*text))
        stats['text']=True
        check(search('all',*text))
        stats['all']=True
        if not file:
            for row in candidates[:5]:
                key=row['sessionId']
                if search('file',key,'/',None):
                    file=key,'/'
                    break
        stats['file']=bool(file and search('file',*file))
        if locate and file: stats['fileAll']=search('all',*file)
        if not file: search('file',text[0],str(uuid.uuid4()),False)
        stats['branch']=bool(branch and search('branch',*branch))
        if not branch: search('branch',text[0],str(uuid.uuid4()),False)
        stats['native']=bool(native and search('text',*native))
        stats['agy']=bool(agy and search('text',*agy))
        stats['sideExcluded']=False
        if side:
            search('all',side,'a',False)
            stats['sideExcluded']=True
        if locate:
            phase='side-sampling'
            # The source of truth is the authorized visible side pane. Never
            # sample native side copies, drafts, or a task outside this project.
            owners={r.get('ownerSessionId') for r in entries if r.get('taskRole')=='side'}
            stats['sideSample']=False
            for item in sorted(candidates,key=lambda r:r['sessionId'] not in owners)[:8]:
                key=item['sessionId']
                try:
                    page=o.post(endpoint,dict(action='cross-side',sessionId=key))
                except HTTPError:
                    continue
                phrase=next((word(turn.get(name)) for turn in page.get('sideTurns',[])
                             for name in ('question','text') if word(turn.get(name))),None)
                if phrase:
                    stats['sideSample']=True
                    check(search('side',key,phrase))
                    break
            phase='timed-scan'
            keys=[item['sessionId'] for item in candidates[:16]]
            timings=[]
            for _ in range(2):
                started=time.monotonic()
                query=dict(query=str(uuid.uuid4()),field='all',keys=keys,locate=True)
                for i in range(12):
                    result=o.query(dict(ps,action='history',search=query))
                    check(not result.get('error') and result['hits']==[] and result['skipped']==0)
                    if not result.get('nextCursor'): break
                    query['cursor']=result['nextCursor']
                else:
                    check(False)
                timings.append(round((time.monotonic()-started)*1000))
            stats.update(timedDsh=len(keys),firstMs=timings[0],repeatMs=timings[1])
        phase='access'
        base=dict(ps,action='search',query='fixture',field='text',keys=[text[0]])
        outside='session-'+str(uuid.uuid4())
        checks=[(dict(projectId='missing-'+str(uuid.uuid4())),403),
                (dict(workspaceId=str(uuid.uuid4())),403),
                (dict(keys=[outside]),403),
                (dict(keys=[text[0],outside]),403),
                (dict(keys=[text[0],text[0]]),400),
                (dict(field='other'),400),
                (dict(cursor=str(uuid.uuid4())),409)]
        if locate:
            token=anchors[text[0]]['query']
            checks.extend([(dict(field='location',query=token,workspaceId='wrong'),403),
                           (dict(field='location',query=str(uuid.uuid4())),409),
                           (dict(field='location',query=token,keys=[outside]),403)])
            if len(candidates)>1:
                other=next(r['sessionId'] for r in candidates if r['sessionId']!=text[0])
                checks.append((dict(field='location',query=token,keys=[other]),409))
            check(stats.get('dshAnchor') and (not native or stats.get('nativeAnchor')))
        tests=0
        for overrides,expected in checks:
            try:
                o.post(endpoint,dict(base,**overrides))
            except HTTPError as e:
                check(e.code==expected and set(json.load(e))=={'error'})
                tests+=1
            else:
                check(False)
        check(o.query(dict(ps,action='history',search=dict(query='fixture',field='text',keys=[outside])))=={'error':'invalid-search'})
        stats['denials']=tests+1
        phase='membership'
        check(any(r['workspaceId']==p['workspaceId'] and r['projectId']==p['projectId'] and r['path']==p['path'] and
                  text[0] in r['ids']-r['archivedIds'] for r in o.memberships()))
        return stats
    except Exception as e:
        # No server response text, command details or input appears in failures.
        stats.update(failed=phase,kind=type(e).__name__)
        if isinstance(e,HTTPError):stats.update(status=e.code)
        return stats


def script(release, *, offline=False):
    manifest=json.loads((release/'manifest.json').read_text())
    archive=manifest['profiles']['mac']['@local/dsh-desktop-projects']
    path=release/'latest'/archive['file']
    if hashlib.sha256(path.read_bytes()).hexdigest()!=archive['sha256']: raise ValueError('Package mismatch')
    with tarfile.open(path) as tg:
        client=tg.extractfile('package/src/client.js').read().decode()
    locate='function searchLocation(' in client
    if client.count('return {apply:apply,')!=1:raise ValueError('Unexpected renderer')
    client=client.replace('return {apply:apply,','return {findProject,rankResults,apply:apply,')
    replay="""
import {runInNewContext} from 'node:vm'
import assert from 'node:assert/strict'
const {summary:p,catalog}=globalThis.finderInput
const row=p.sessions.find(s=>s.title?.trim()&&!s.blank)
assert(row)
const query=Array.from(row.title.trim()).slice(0,8).join('')
let loader
const fetch=async(url,opts)=>{
  assert.equal(url,'/api/dsh-desktop-projects')
  const req=JSON.parse(opts.body)
  assert.equal(req.action,'history')
  assert.equal(req.projectId,p.projectId)
  assert.equal(req.workspaceId,p.workspaceId)
  assert.equal(req.request.action,'list')
  assert.equal(req.request.query,undefined)
  const start=Number(req.request.cursor||0)
  const end=start+req.request.limit
  return Response.json({...catalog,entries:catalog.entries.slice(start,end),nextCursor:end<catalog.entries.length?String(end):null})
}
runInNewContext(CLIENT,{window:{__ModuleLoader__:{load(v){loader=v}}},fetch,AbortSignal})
const {findProject,rankResults}=loader.factory(()=>({}))
const results=[]
await findProject(p,{field:'title',query},new AbortController().signal,r=>results.push(r))
const ranked=rankResults(results)
assert.equal(ranked.filter(r=>r.s.sessionId===row.sessionId&&r.kind==='title').length,1)
assert(ranked.every(r=>r.p===p&&r.s.taskRole!=='side'))
const live=new Set(p.sessions.map(s=>s.sessionId))
const aliases=catalog.entries.filter(e=>e.taskRole==='main'&&live.has(e.ownerSessionId)&&e.title?.trim())
const side=catalog.entries.filter(e=>e.taskRole==='side'&&e.title?.trim())
let checked=0
for(const e of [...aliases.slice(0,2),...side.slice(0,1)]){
  const hits=[]
  await findProject(p,{field:'title',query:e.title.trim().slice(0,36)},new AbortController().signal,r=>hits.push(r))
  const grouped=rankResults(hits)
  assert(!grouped.some(r=>r.s.entryKey===e.entryKey&&!r.s.sessionId))
  if(e.taskRole==='main')assert.equal(grouped.filter(r=>r.s.sessionId===e.ownerSessionId).length,1)
  checked++
}
console.log(JSON.stringify({titleReplay:ranked.length,aliasReplay:checked}))
""".replace('CLIENT',json.dumps(client,ensure_ascii=False))
    code='\n'.join([(release/'../source/plugins/desktop-projects/runtime-support/observer.py').read_text(),
                    'import subprocess','locate='+repr(locate),'replay='+repr(replay),
                    inspect.getsource(replay_titles),inspect.getsource(visible_message),inspect.getsource(audit_project),inspect.getsource(audit),
                    'print(json.dumps(audit(Observer(sys.argv[1]),sys.argv[2]=="inventory")))'])
    compile(code,'<search-check>','exec')
    compressed=base64.b64encode(zlib.compress(code.encode(),9)).decode()
    if offline:
        session='session-00112233-4455-4677-8899-aabbccddeeff'
        summary=dict(host='fixture',profile='r0',workspaceId='test',projectId='test',primary=True,
                     generation='sample',status='ready',sessions=[dict(sessionId=session,title='本机标题')])
        catalog=dict(entries=[dict(entryKey='a'*64,taskRole='main',ownerSessionId=session,title='原生标题'),
                              dict(entryKey='b'*64,taskRole='side',ownerSessionId=session,title='侧聊副本')])
        result=replay_titles(replay,dict(summary=summary,catalog=catalog))
        if result['titleReplay']!=1 or result['aliasReplay']!=2:
            raise RuntimeError('Unexpected title replay coverage')
        return dict(result,offline=True,locatorSupport=locate,transportBytes=len(compressed))
    return 'python3 -B -c '+shlex.quote("import base64,zlib;exec(zlib.decompress(base64.b64decode('"+compressed+"')))")


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ids',nargs='*',type=int)
    parser.add_argument('--offline',action='store_true',help='Replay the verified renderer with synthetic titles and no remote connections')
    parser.add_argument('--inventory',action='store_true',help='Only confirm the availability of source material and replay title filtering')
    parser.add_argument('--release',type=Path,default=CURRENT)
    parser.add_argument('--require-branch',action='store_true')
    args=parser.parse_args()
    if args.offline:
        if args.ids or args.inventory: parser.error('--offline does not take host IDs or --inventory')
        print(json.dumps(script(args.release,offline=True),sort_keys=True))
        return
    from fleet import registered, command, names
    if not args.ids or any(i not in range(1,len(names)) for i in args.ids) or len(set(args.ids))!=len(args.ids):
        parser.error('Specify unique registered host IDs')
    run=script(args.release)
    def one(n):
        profile='r'+str(n)
        remote=registered(names[n],profile)
        checks=json.loads(command(remote,run+' '+profile+(' inventory' if args.inventory else ' live'),timeout=250))
        if len(checks)!=(1 if remote.legacy else len(remote.projects)):
            raise ValueError('Missing workspace audit')
        return remote.providers,checks
    failed=False
    with ThreadPoolExecutor(max_workers=3) as pool:
        queries={n:pool.submit(one,n) for n in args.ids}
        for n,f in queries.items():
            try:
                modes,checks=f.result()
                for index,data in enumerate(checks,1):
                    print('r'+str(n),index,json.dumps(data,sort_keys=True),flush=True)
                    if data.get('failed') or not args.inventory and (not data['text'] or not data['all'] or not data['file']
                            or modes['codex']!='disabled' and not data['native']
                            or modes['codex']=='disabled' and modes['agy']!='disabled' and not data['agy']
                            or args.require_branch and not data['branch']): failed=True
            except Exception as e:
                print('r'+str(n),type(e).__name__,flush=True)
                failed=True
    if failed: sys.exit(1)

if __name__=='__main__':
    main()
