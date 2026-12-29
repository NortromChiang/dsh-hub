#!/usr/bin/env python3
"""Project-bound DSH launcher. No global server or changes to existing reverse proxies."""
import json, os, sys, subprocess, shlex, hashlib, time, re, signal
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from contextlib import contextmanager

hub=Path(__file__).resolve().parents[1]
repo=hub.parent
eval_root=repo/'_tmp/dsh-runtime'
scripts=hub/'scripts'
from hub_config import load, guest_slot
config=load()
desktop=config['desktop']
names=['']+[v['label'] for v in config['remote']]
def checked(condition, message):
    if not condition: raise RuntimeError(message)

class Remote:
    def __init__(self,n):
        self.stage=n
        checked(type(n) is int and 1<=n<len(names),'Unknown stage')
        self.name=names[n]
        meta=config['remote'][n-1]
        self.legacy=config.get('version',1)==1
        self.providers={'codex':'proxy','agy':'proxy'} if self.legacy else meta['providers']
        self.projects=[] if self.legacy else meta['projects']
        if self.legacy:
            registry=json.loads(Path(desktop['registry']).read_text())
            ps=registry.get('projects',registry)
            p=next(j for j in ps if j['name']==self.name) if isinstance(ps,list) else ps[self.name]
            a=next(j for j in json.loads(Path(desktop['routes']).read_text())['projects'] if j['name']==self.name)
            checked(p['project_dir']==a['project_dir']==meta['path'] and p['ssh_user']==a['ssh_user']
                and p['ssh_port']==a['ssh_port'] and p['server_ip']==a['ssh_host'],'Review SSH registration changes')
            self.agy=a['remote_proxy_port']
            self.codex=p['proxy_port']
            checked(all(type(v) is int and 1024<=v<=65535 for v in (self.codex,self.agy)),
                    'Invalid routing ports')
        else:
            ssh=meta['ssh']
            p=dict(ssh_user=ssh['user'],server_ip=ssh['address'],identity_path=ssh['identity_file'],
                   ssh_port=ssh['port'],project_dir=meta['path'])
            self.agy=meta['proxy_ports'].get('agy',0)
            self.codex=meta['proxy_ports'].get('codex',0)
        self.host=meta['hostId']
        self.port=meta['port']
        self.dest=p['ssh_user']+'@'+p['server_ip']
        self.ssh=['ssh','-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=9',
          '-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3','-o','ControlMaster=no','-o','ControlPath=none',
          '-i',str(Path(p['identity_path']).expanduser()),'-p',str(p['ssh_port'])]
        self.label=meta['state']
        self.cwd=p['project_dir']
        self.check_binding()
        if not self.legacy:
            self.ssh.extend(['-o','IdentitiesOnly=yes','-o','ForwardAgent=no'])
        self.local=eval_root/guest_slot(config,n)
        self.local.mkdir(mode=0o700,parents=True,exist_ok=True)
        bindings=json.dumps(self.projects,ensure_ascii=True,separators=(',',':'))
        self.preamble=f"""set -eu
umask 077
test "$(id -un)" = {shlex.quote(p['ssh_user'])}
export DSH_PROJECT_SCHEMA={1 if self.legacy else 2}
export DSH_CODEX_MODE={self.providers['codex']} DSH_AGY_MODE={self.providers['agy']}
export DSH_PROJECT_BINDINGS={shlex.quote(bindings)}
export DSH_CATALOG_ID={shlex.quote(meta['catalog_id'])} DSH_EXPECT_LONG_STREAM={int(meta['long_stream'])}
export worktree={shlex.quote(self.cwd)} stage=r{n} name={self.name} hostId={shlex.quote(self.host)}
test "$(realpath "$worktree")" = "$worktree"
test -d "$worktree"
export base="$HOME/.local/state/{self.label}" port={self.port} codexPort={self.codex} agyPort={self.agy}
if test "$DSH_PROJECT_SCHEMA" = 2 || test -e "$base/stage-id"; then
    test -O "$base" && test "$(stat -c %a "$base")" = 700 || exit 1
    test "$(cat "$base/stage-id")" = "$hostId"
fi
export codexExe="$HOME/.local/bin/codex"
if test ! -x "$codexExe"; then
    candidates=("$HOME"/.nvm/versions/node/v*/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex)
    if test "${{#candidates[@]}}" -eq 1 && test -x "${{candidates[0]}}" && test -O "${{candidates[0]}}"; then
        export codexExe="${{candidates[0]}}"
    fi
fi
export TMPDIR="$base/tmp" DSH_HOME="$base/dsh-home" AGY_CLI_DISABLE_AUTO_UPDATE=true
export PATH="$base/agy/bin:$base/runtime/node-v24.22.3-linux-x64/bin:$base/runtime/app/node_modules/.bin:$(dirname "$codexExe"):$HOME/.local/bin:$PATH"
"""
    def check_binding(self):
        """Reject an edited registry or reordered stages until the private map is regenerated."""
        if self.legacy:
            return
        from project_runtime import private_json
        file=Path(desktop['data_dir'])/'desktop-projects/hub-runtime.json'
        runtime=private_json(file,file)
        row, = (p for p in runtime['remote'] if p['profile']=='r'+str(self.stage))
        checked(runtime.get('version')==2 and row['hostId']==self.host and row['host']==self.name
                and row['state']==self.label and row['projects']==self.projects,
                'Remote registration differs from installed mapping')

    def ssh_cmd(self,script):
        return [*self.ssh,'-o','ClearAllForwardings=yes',self.dest,'bash -c '+shlex.quote(self.preamble+script)]
    def run(self,code,**kwargs):
        return subprocess.run(self.ssh_cmd(code),check=True,**kwargs)
    def read(self,code):
        return self.run(code,stdout=subprocess.PIPE).stdout.decode().strip()
    def upload(self,path,target):
        checked(re.fullmatch('[a-zA-Z0-9_./-]+',target) and '..' not in target and not target.startswith('/'),'Invalid relative path')
        sha=hashlib.sha256(path.read_bytes()).hexdigest()
        with path.open('rb') as stream:
            self.run(f"""cd "$base"
test -O . && test "$(stat -c %a .)" = 700
dst={shlex.quote(target)}
if ! (echo "{sha}  $dst" | sha256sum -c --status 2>/dev/null); then
    part="$dst.new.$$"
    set -C
    cat > "$part"
    echo "{sha}  $part" | sha256sum -c --status
    mv -f "$part" "$dst"
else
    cat >/dev/null
fi""",stdin=stream)
    def tunnel(self):
        return [*self.ssh,'-N','-o','ExitOnForwardFailure=yes','-L',f'127.0.0.1:{self.port}:127.0.0.1:{self.port}',self.dest]
if __name__=='__main__':
    r=Remote(int(sys.argv[1]))
    op=sys.argv[2]
    if op=='shell':r.run(sys.stdin.read())
    elif op=='forward':os.execvp('ssh',r.tunnel())
    elif op=='put': r.upload(Path(sys.argv[3]),sys.argv[4])
    else:raise SystemExit('Use shell, put or forward')

