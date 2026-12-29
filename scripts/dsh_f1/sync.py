"""Read the Mac and the registered DSH hosts. Keep expired snapshots visibly separate."""
from pathlib import Path
import hashlib
import concurrent.futures,json,sys,os,subprocess,datetime,fcntl,tempfile
here=Path(__file__).resolve().parent
sys.path.insert(0,str(here.parent))
from hub_config import report_scope
from dsh_remote import Remote,repo,eval_root,checked,desktop,config,names
os.umask(0o077)
root=eval_root/'f1'
dest=root/'sources'

def collector_payload():
    # Keep the exact same read-only projection on both platforms. Nothing
    # needs to be copied to disk or installed on the registered hosts.
    module=(here/'ordinary-usage.mjs').read_bytes()
    return b'_ORDINARY_USAGE_JS='+repr(module).encode('ascii')+b'\n'+(here/'source.py').read_bytes()

# Frozen, private accounting evidence. No new network endpoint or quota source.
archive=Path(desktop['history']) if config.get('version',1)==1 and desktop.get('history') else None
def include_history(row,path=archive):
    if path is None or row.get('stage')!=1:return
    checked(set(row['profiles'])=={'r1'},'Expected the daily pilot profile only')
    checked(path.is_file() and path.resolve()==path and path.stat().st_uid==os.getuid()
            and not path.stat().st_mode & 0o077,'Missing private validation receipts')
    raw=path.read_bytes()
    checked(hashlib.sha256(raw).hexdigest()=='743d78406b2032b483c7b194d068f93bed560502cb52ccaa43f91a29cf25b858','Unexpected historical ledger')
    row['profiles']['retired-validation']=json.loads(raw)

def collect(i):
    filename=dest/f'{i}.json'
    prior=json.loads(filename.read_text()) if filename.is_file() else {}
    meta=config['remote'][i-1] if i else desktop
    # Numeric stages may be reused. A previous provider, root or host must
    # never lend quota observations to a newly registered project.
    scope=hashlib.sha256(json.dumps([meta.get(k) for k in
        ('label','hostId','catalog_id','path','state','data_dir','providers','ssh','projects')],sort_keys=True).encode()).hexdigest()
    if prior.get('scope')!=scope and not (config.get('version',1)==1 and 'scope' not in prior
            and prior.get('name')==('Mac' if not i else names[i])):
        prior={}
    quotas='--quotas' in sys.argv
    opts=['--quotas'] if quotas else []
    try:
        if not i:
            p=subprocess.run([sys.executable,'-B',str(here/'source.py'),'0',*opts],cwd=repo,capture_output=True,check=True,timeout=85)
        else:
            remote=Remote(i)
            command='cd "$base"\npython3 -B - '+str(i)+' '+' '.join(opts)+'\n'
            p=remote.run(command,input=collector_payload(),capture_output=True,timeout=85)
        obj=json.loads(p.stdout)
        checked(obj['stage']==i and isinstance(obj['profiles'],dict),'Wrong host')
        include_history(obj)
        obj['name']='Mac' if not i else remote.name
        obj['scope']=scope
        obj['registry']=report_scope(config)
        if quotas:obj['quotaAt']=obj['checkedAt']
        else:
            for key in ['quotaAt','quotas','unavailable']:obj[key]=prior.get(key,obj.get(key))
    except Exception as e:
        print(i,'unavailable',type(e).__name__,flush=True)
        return False
    with tempfile.NamedTemporaryFile(mode='w',dir=dest,delete=False) as f:
        json.dump(obj,f,ensure_ascii=False)
    os.replace(f.name,filename)
    print(i,obj['name'],sum(len(x['events']) for x in obj['profiles'].values()),'observations',len(obj['quotas']),'windows',obj['unavailable'],flush=True)
    return True
if __name__=='__main__':
    dest.mkdir(mode=0o700,parents=True,exist_ok=True)
    os.environ['TMPDIR']=str(root/'tmp')
    (root/'tmp').mkdir(mode=0o700,exist_ok=True)
    with (dest/'sync.lock').open('a') as f:
        fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(8,len(names))) as pool:
            states=list(pool.map(collect,range(len(names))))
        if not all(states):raise SystemExit('Some hosts unavailable. Keeping previous combined report.')
        if (here/'report.mjs').exists():
            subprocess.run(['node',str(here/'report.mjs')],check=True,cwd=repo)

