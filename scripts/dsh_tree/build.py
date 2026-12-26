"""Pack source fragments for the DSH module loader. No dynamic evaluation at runtime."""
import argparse, gzip, hashlib, io, json, os, subprocess, tarfile, tempfile, shutil
from pathlib import Path
def require(value, reason):
    if not value: raise ValueError(reason)
def filename(manifest):
    return manifest['name'].lstrip('@').replace('/', '-') + '-' + manifest['version'] + '.tgz'

here=Path(__file__).resolve().parent
hub=here.parents[1]
repo=hub.parent
scratch=Path(os.environ.get('TMPDIR',str(hub/'_tmp')))/'dsh-tree'
package=hub/'source/plugins/desktop-projects'
release=hub/'release/latest'
def pack(root,dest):
    pkg=json.loads((root/'package.json').read_text())
    def metadata(m):
        if '.DS_Store' in m.name or not (m.isfile() or m.isdir()):return None
        m.uid=m.gid=m.mtime=0
        m.uname=m.gname=''
        m.mode=0o755 if m.isdir() else 0o644
        return m
    f=io.BytesIO()
    with gzip.GzipFile(filename='',fileobj=f,mode='wb',mtime=0) as z, tarfile.open(fileobj=z,mode='w') as out:
        for entry in ['package.json',*pkg['files']]:
            out.add(root/entry,arcname='package/'+entry,filter=metadata)
    if dest.exists():
        require(not dest.is_symlink() and dest.read_bytes()==f.getvalue(),'Refusing to overwrite an existing archive. Bump plugin version.')
    else:
        with dest.open('xb') as out:out.write(f.getvalue())
    print(dest.name,hashlib.sha256(dest.read_bytes()).hexdigest())
def build(guest=False,output=None,source=package):
    require(output is not None, "Use a dedicated output directory")
    scratch.mkdir(mode=0o700,parents=True,exist_ok=True)
    dst=output or (scratch if guest else release)
    src=source/'ui'
    meta=json.loads((source/'package.json').read_text())
    name='@local/dsh-project-guest' if guest else meta['name']
    sections=['menu','common','guest'] if guest else ['menu','common','view','sidebar']
    body='\n'.join((src/(s+'.js')).read_text() for s in sections)
    client="""// Built by scripts/dsh_tree/build.py from ui/*.js
window.__ModuleLoader__.load({
  id: '%s',
  factory(require){
    const {createElement:h,useState,useRef}=require('react')
%s
    return {apply:%s,inject:['slots','layout','uiWorkspace','sessions','workspaces'],[Symbol.toStringTag]:'Module'}
  },
})
"""%(name,body,'guest' if guest else 'apply')
    with tempfile.TemporaryDirectory(dir=scratch) as tmp:
        root=Path(tmp) if guest or output else source
        if guest:
            meta['name']=name
            meta['version']=json.loads((hub/'requirements/guest.json').read_text())['version']
            meta['description']='Workspace-bound navigation for the DSH project tree'
            (root/'src').mkdir()
            (root/'package.json').write_text(json.dumps(meta,indent=2))
            (root/'cordis.patch.yml').write_text((source/'cordis.patch.yml').read_text().replace('@local/dsh-desktop-projects',name))
            for component in ('guest.mjs', 'workspace.mjs'):
                shutil.copy2(source/'src'/component,root/'src'/component)
            (root/'src/host.mjs').write_text("export const name='"+name+"'\nexport const inject=[]\nexport {applyGuest as apply} from './guest.mjs'\n")
        elif output:
            for file in ['package.json','cordis.patch.yml']:
                shutil.copy2(source/file,root/file)
            shutil.copytree(source/'src',root/'src',symlinks=True)
            require(not (root/'src/client.js').is_symlink(),'Invalid generated client')
        (root/'src/client.js').write_text(client)
        subprocess.run(['node','--check',str(root/'src/client.js')],check=True)
        dest=dst/filename(meta)
        pack(root,dest)
    return dest
