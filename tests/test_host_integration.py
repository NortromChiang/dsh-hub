"""Replay the Mac tree against three process-isolated observers with fake RPCs and no SSH."""
import os,sys,json,subprocess,tempfile,sqlite3,shlex
from pathlib import Path
from unittest.mock import patch
import unittest
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'scripts'))
from project_registry import normalize
from project_runtime import projection,write_projection
from dsh_tree.observer import Observer,serve,ConfigurationError,require
import hub_config
def save(path,data):
    path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    path.write_text(json.dumps(data))
    path.chmod(0o600)

def build(work):
    hosts=[]
    projects=[]
    base=work/'desktop'
    for i in range(3):
        key='stable'+str(i)
        hosts.append(dict(id=key,label='lab'+str(i),state='lab-state',port=31111+i,
                    ssh=dict(address=key+'.example.invalid',user='nobody',identity_file=str(work/'absent')),
                    providers=[{'codex':'direct','agy':'direct'},{'codex':'direct'},{}][i]))
    for key in ['local',*[h['id'] for h in hosts]]:
        state=base if key=='local' else work/key
        store=state/'desktop-projects' if key=='local' else state
        projects_registry=[]
        spaces={}
        rows=[]
        db=store/'catalog/imports.sqlite'
        db.parent.mkdir(mode=0o700,parents=True)
        with sqlite3.connect(db) as con:
            con.execute('CREATE TABLE history_imports(project_id TEXT,workspace_id TEXT, entry_key TEXT,session_id TEXT,provenance TEXT,phase TEXT)')
            for i in (1,2):
                path=work/('root'+str(i))/'common'
                path.mkdir(parents=True,exist_ok=True)
                pid='work'+str(i)
                wid='00000000-0000-4000-8000-00000000000'+str(i)
                sid='session-'+wid
                projects.append(dict(id=pid,host=key,workspace_id=wid,path=str(path)))
                projects_registry.append(dict(projectId=pid,workspaceId=wid,roots=[str(path)]))
                rows.append(dict(sessionId=sid,agentAvailable=False,running=False,blank=False,cwd=str(path),updatedAt=1,projections=dict(values=dict(title=key+'-'+pid))))
                spaces[wid]=dict(path=str(path),sessionIds=[sid],title='common')
                ek=key+'-entry-'+str(i)
                con.execute('INSERT INTO history_imports VALUES (?,?,?,?,?,?)',(pid,wid,ek,sid,'{"vendor":"codex"}','ready'))
                con.execute('INSERT INTO history_imports VALUES (?,?,?,?,?,?)',(pid,'bad','wrong',sid,'{"vendor":"codex"}','ready'))
        if key=='local':
            (store/'ledger').mkdir()
            save(store/'installation.json',dict(version=1,repo=str(work),tree=dict(hosts=['lab2','lab0','lab1'])))
            save(work/'scripts/dsh_open.py','not executable')
            save(work/'scripts/dsh_tree/connect.py','not executable')
            sources=[]
            data=base
        else:
            data=state/'dsh-home'
            (state/'stage-id').write_text(key)
            (state/'runtime').mkdir()
            (state/'runtime/web.pid').write_text('9999999')
            save(state/'sessions.json',rows)
            sources=[dict(kind=k) for k in next(h['providers'] for h in hosts if h['id']==key)]
        save(data/'storages/workspace.json',dict(tables=dict(workspaces=spaces)))
        save(store/'catalog/config.json',dict(hostId=key,version=1,sources=sources,projects=projects_registry))
    cfg=normalize(dict(version=2,desktop=dict(data_dir=str(base)),hosts=hosts,projects=projects))
    get=lambda c:[hub_config.guest_slot(c,i+1) for i in range(len(c['remote']))]
    slots=get(cfg)
    assert len(set(slots))==3
    flipped=normalize(dict(version=2,desktop=dict(data_dir=str(base)),hosts=list(reversed(hosts)),projects=projects))
    assert get(flipped)==list(reversed(slots))
    flipped['remote'][0]['ssh']['address']='changed.example.invalid'
    assert get(flipped)[0] not in slots
    runtime=projection(cfg)
    write_projection(base/'desktop-projects/hub-runtime.json',runtime)
    assert 'example.invalid' not in str(runtime)
    with patch.object(hub_config,'load',return_value=cfg):
        import dsh_remote
        dsh_remote.eval_root=work/'runtime'
        for i in range(1,4):
            r=dsh_remote.Remote(i)
            env={}
            for line in r.preamble.splitlines():
                if not line.startswith('export '):continue
                for word in shlex.split(line)[1:]:
                    k,_,v=word.partition('=')
                    if k in {'stage','port','DSH_CATALOG_ID','DSH_PROJECT_SCHEMA','DSH_PROJECT_BINDINGS','DSH_CODEX_MODE','DSH_AGY_MODE','worktree','hostId','codexPort','agyPort'}:env[k]=v
            env['base']=str(work/r.host)
            save(work/(r.name+'.json'),env)

class Fake(Observer):
    def login(self,capture_batches=False):
        self.pid='9999999'
        self.standby=False
        return []
    def check_process(self):
        self.launch_env={'CODINGNS_CODEX_PROXY':os.environ['DSH_CODEX_MODE'],'CODINGNS_ANTIGRAVITY_PROXY':os.environ['DSH_AGY_MODE']}
    def reader(self):
        return self
    def rpc(self,method,payload):
        assert method=='session/list'
        return {'items':json.loads((self.root/'sessions.json').read_text())}
    def post(self,path,body,timeout=15):
        assert path=='/api/dsh-history-catalog'
        if body['action']=='projects':return {'projects':self.config['projects']}
        if body['action']=='hub-pulses':return {'events':{}}
        if body['action']=='list':
            pid=body['projectId']
            return {'entries':[dict(title=os.environ['hostId']+'-'+pid,refreshed=bool(body.get('refresh')))]}
        raise AssertionError(body['action'])
    def unsettled(self):
        return set()
if __name__=='__main__' and len(sys.argv)>1:
    base=Path(sys.argv[1])
    env=json.loads((base/(sys.argv[2]+'.json')).read_text())
    os.environ.update(env)
    def no_network(*a,**kw):
        raise AssertionError('no network')
    with patch('socket.create_connection',no_network), patch('socket.socket',no_network):
        o=Fake(sys.argv[3])
        serve(o,int(env['port']))

class MultiHostIntegration(unittest.TestCase):
    def test_binding_and_history_across_identical_workspaces(self):
        with tempfile.TemporaryDirectory() as temp:
            work = Path(temp).resolve()
            build(work)
            subprocess.run(['node',str(Path(__file__).with_name('host-integration.mjs')),str(work)],
                           cwd=root,check=True,timeout=30)
