import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, readdirSync, renameSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
const {createGitService} = await import(join(process.env.DSH_GUARD_SOURCE,'history-mac/src/git-service.mjs'))
const git=(cwd,...args)=>execFileSync('/usr/bin/git',args,{cwd,encoding:'utf8',env:{
  PATH:'/bin:/usr/bin',TMPDIR:process.env.TMPDIR,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',
}}).trim()
const path='src/a b.txt'
const before=Array.from({length:32},(_,i)=>'line '+String(i+1)).join('\n')+'\n'
const changed=before.replace('line 2\n','two\n').replace('line 30\n','thirty\n')
const read=(root,file=path)=>readFileSync(join(root,file),'utf8')
const write=(root,text,file=path)=>writeFileSync(join(root,file),text)
const error=code=>e=>e.code==='git-'+code
function fixture(t) {
  const dir=mkdtempSync(join(process.env.TMPDIR,'dsh-isolated-git-'))
  const root=join(dir,'project'), directory=join(dir,'state'), remote=join(dir,'remote.git')
  git(dir,'init','-q','--bare',remote)
  git(dir,'init','-q','-b','main',root)
  mkdirSync(join(root,'src'))
  git(root,'config','user.name','Isolated Test')
  git(root,'config','user.email','isolated@example.invalid')
  git(root,'remote','add','origin',remote)
  write(root,before)
  write(root,'original\n','one.txt')
  git(root,'add','--','src','one.txt')
  git(root,'commit','-qm','isolated baseline')
  const baseCommit=git(root,'rev-parse','HEAD')
  const scope={root,projectId:'proj',workspaceId:'ws',sessionId:'task-a',baseCommit}
  const options={directory,localRemotes:[remote]}
  let service=createGitService(options)
  t.after(()=>{service.close();rmSync(dir,{recursive:true,force:true})})
  const query=(op,body={},s=scope)=>service.run(s,{op,...body})
  const state=(s=scope)=>query('status',{},s)
  const act=async(op,body={},s=scope)=>query(op,{version:(await state(s)).version,...body},s)
  return {dir,root,scope,query,state,act,remote,baseCommit,
    restart(){service.close();service=createGitService(options)},
    get service(){return service}}
}

test('status, history and persistent before/after views use private objects only', async t=>{
  const f=fixture(t),{root,query,state,scope}=f
  const original=readFileSync(join(root,'.git/index'))
  const dirs=readdirSync(join(root,'.git/objects'))
  await f.service.capture(scope,{turn:1,phase:'before'})
  write(root,changed)
  write(root,'new\n','two.txt')
  const st=await state()
  assert.equal(st.dirty,true)
  assert.equal(st.branchTips.main,f.baseCommit)
  assert.equal(st.files.length,2)
  await f.service.capture(scope,{turn:1,phase:'after'})
  write(root,'other\n')
  f.restart()
  const turn=await query('diff',{view:'turn',turn:1,path})
  assert.equal(turn.hunks.length,2)
  assert.equal(turn.hunks[0].lines.find(row=>row.kind==='add').newLine,2)
  assert.equal(turn.hunks[0].lines.find(row=>row.kind==='add').text,'two')
  assert.equal((await query('diff',{view:'task'})).files.length,2)
  const first=(await query('log')).items[0]
  assert.equal(first.subject,'isolated baseline')
  assert.equal((await query('diff',{view:'commit',commit:first.commit,path})).files.length,2)
  assert.deepEqual(readFileSync(join(root,'.git/index')),original)
  assert.deepEqual(readdirSync(join(root,'.git/objects')),dirs)
})

test('stale operations fail. block stage, unstage, revert and restore retain unrelated edits', async t=>{
  const {root,query,state,act}=fixture(t)
  const stale=await state()
  write(root,changed)
  await assert.rejects(query('stage',{version:stale.version,path}),error('stale'))
  const diff=await query('diff',{view:'worktree',path})
  assert.equal(diff.hunks.length,2)
  await query('stage',{version:diff.version,path,hunk:diff.hunks[0].id})
  assert.equal(git(root,'show',':'+path),before.replace('line 2\n','two\n').trim())
  const stage=await query('diff',{view:'staged',path})
  await query('unstage',{version:stage.version,path,hunk:stage.hunks[0].id})
  assert.equal(git(root,'diff','--cached'),'')
  const part=await query('diff',{view:'worktree',path})
  const {recoveryId}=await query('revert',{version:part.version,path,hunk:part.hunks[1].id})
  assert.equal(read(root),before.replace('line 2\n','two\n'))
  await act('restore',{id:recoveryId})
  assert.equal(read(root),changed)
  const all=await act('revert',{path})
  assert.equal(read(root),before)
  write(root,'another editor\n')
  await assert.rejects(act('restore',{id:all.recoveryId}),error('stale'))
  assert.equal(read(root),'another editor\n')
})

test('commit contains only the reviewed index. push requires current preview and approved local bare', async t=>{
  const {root,act,state,query,remote}=fixture(t)
  write(root,changed)
  write(root,'not staged','one.txt')
  await act('stage',{path})
  const st=await state()
  await assert.rejects(act('commit',{message:'bad',tree:st.head}),error('stale'))
  const {commit}=await act('commit',{message:'specific staged change',tree:st.tree})
  assert.equal(git(root,'rev-parse','HEAD^{tree}'),st.tree)
  assert.equal(git(root,'show','HEAD:one.txt'),'original')
  const params={remote:'origin',branch:'review',head:commit}
  const preview=await query('push-preview',params)
  assert.equal(preview.count,2)
  await assert.rejects(act('push',{...params,range:'old'}),error('stale'))
  await act('push',{...params,range:preview.range})
  assert.equal(git(remote,'rev-parse','refs/heads/review'),commit)
  renameSync(remote,remote+'.moved')
  await assert.rejects(act('push',{...params,range:preview.range}),error('push'))
  assert.equal(git(root,'rev-parse','HEAD'),commit)
})

test('two simultaneous tasks isolate dirty main files, binding survives restart and fails closed on replacement',async t=>{
  const f=fixture(t),{scope,act,root,baseCommit}=f
  const b={...scope,sessionId:'task-b'}
  write(root,'my uncommitted edit\n')
  const [ta,tb]=await Promise.all([act('create',{branch:'task/one',baseCommit}),act('create',{branch:'task/two',baseCommit},b)])
  assert.notEqual(ta.cwd,tb.cwd)
  assert.equal(read(ta.cwd),before)
  assert.equal(read(tb.cwd),before)
  write(ta.cwd,'A')
  write(tb.cwd,'B')
  assert.equal(read(root),'my uncommitted edit\n')
  assert.equal(read(ta.cwd),'A')
  assert.equal(read(tb.cwd),'B')
  assert.equal(git(root,'status','--porcelain=v1'),'M "src/a b.txt"')
  assert.equal(f.service.hasBinding(scope.sessionId),true)
  f.restart()
  assert.equal((await f.service.validate(scope)).cwd,ta.cwd)
  await assert.rejects(f.service.validate({...scope,workspaceId:'other'}),error('binding'))
  await assert.rejects(act('archive'),error('dirty'))
  renameSync(ta.cwd,ta.cwd+'-old')
  await assert.rejects(f.service.validate(scope),error('binding'))
  mkdirSync(ta.cwd)
  write(ta.cwd,read(ta.cwd+'-old','.git'),'.git')
  await assert.rejects(f.service.validate(scope),error('binding'))
})

test('clean fast-forward, protected archive and recovery preserve the tree',async t=>{
  const f=fixture(t),{state,act,baseCommit,root,scope}=f
  const tree=await act('create',{branch:'topic',baseCommit})
  write(tree.cwd,changed)
  await act('stage',{path})
  await act('commit',{message:'task result',tree:(await state()).tree})
  await assert.rejects(act('archive'),error('unmerged'))
  const main=(await state()).main
  await act('integrate',{mode:'ff',mainVersion:main.version,targetBranch:'main'})
  assert.equal(read(root),changed)
  const parked=await act('archive')
  assert.equal(parked.archived,true)
  assert.equal((await f.service.getBinding(scope)).archived,true)
  await assert.rejects(f.service.validate(scope),error('archived'))
  await act('recover',{id:tree.id})
  assert.equal((await f.service.validate(scope)).cwd,tree.cwd)
  assert.equal(read(tree.cwd),changed)
})

test('attach a verified independent checkout once. other task and outside checkout are ineligible',async t=>{
  const f=fixture(t), {root,scope,dir,query,act}=f
  const internal=join(root,'independent'), external=join(dir,'sibling')
  git(root,'worktree','add','-q','-b','existing',internal)
  git(root,'worktree','add','-q','-b','sibling',external)
  const {items}=await query('worktrees')
  assert.equal(items.filter(r=>r.attachable).length,1)
  assert.equal(items.find(r=>r.branch==='sibling').cwd,undefined)
  const selected=items.find(r=>r.attachable)
  await act('attach',{id:selected.id})
  assert.equal((await f.service.getBinding(scope)).cwd,internal)
  await assert.rejects(act('attach',{id:selected.id},{...scope,sessionId:'task-b'}),error('ownership'))
  await assert.rejects(act('archive'),error('ownership'))
})

test('a diverged clean task can apply by explicit patch only. conflicts leave main untouched',async t=>{
  const f=fixture(t),{state,act,baseCommit,root}=f
  const tree=await act('create',{branch:'diverged',baseCommit})
  write(tree.cwd,changed)
  await act('stage',{path})
  await act('commit',{message:'task edit',tree:(await state()).tree})
  write(root,'main has changed\n','one.txt')
  git(root,'commit','-qam','unrelated')
  const main=(await state()).main
  const args={targetBranch:'main',mainVersion:main.version}
  await assert.rejects(act('integrate',{mode:'ff',...args}),error('conflict'))
  await act('integrate',{mode:'patch',...args})
  assert.equal(read(root),changed)
  assert.equal(git(root,'show',':'+path),changed.trim())
  assert.equal(read(root,'one.txt'),'main has changed\n')
  write(root,'conflicting change')
  git(root,'commit','-qam','diverge same path')
  args.mainVersion=(await state()).main.version
  await assert.rejects(act('integrate',{mode:'patch',...args}),error('conflict'))
  assert.equal(read(root),'conflicting change')
  assert.equal(git(root,'status','--porcelain'),'')
})

test('untrusted hooks do not run, opaque paths and filter configurations fail closed',async t=>{
  const {root,act,baseCommit,state,query,dir}=fixture(t)
  const marker=join(dir,'ran')
  for(const hook of ['post-checkout','post-index-change','pre-commit','reference-transaction']){
    const file=join(root,'.git/hooks',hook)
    writeFileSync(file,'#!/bin/sh\ntouch "'+marker+'"\n')
    chmodSync(file,0o700)
  }
  await assert.rejects(act('create',{branch:'--bad',baseCommit}),error('branch'))
  await assert.rejects(act('stage',{path:'../private'}),error('path'))
  await assert.rejects(query('diff',{view:'commit',commit:'HEAD~1'}),error('invalid'))
  const tree=await act('create',{branch:'clean',baseCommit})
  assert.equal(existsSync(marker),false)
  symlinkSync(join(root,path),join(tree.cwd,'link'))
  await assert.rejects(state(),error('special'))
  rmSync(join(tree.cwd,'link'))
  git(root,'config','filter.bad.clean','touch '+marker)
  await assert.rejects(state(),error('binding'))
  assert.equal(existsSync(marker),false)
})

test('ordinary projects have no binding, including non-Git roots',async t=>{
  const f=fixture(t)
  const plain={...f.scope,root:f.dir}
  assert.equal(await f.service.getBinding(plain),null)
  assert.equal(await f.service.validate(plain),null)
  await assert.rejects(f.state(plain),error('repository'))
})

test('untracked binary and deleted files round-trip through file-level recovery',async t=>{
  const {root,act,query}=fixture(t)
  const binary=Buffer.from([0,255,127,0,37])
  write(root,binary,'asset.bin')
  const diff=await query('diff',{path:'asset.bin'})
  assert.equal(diff.binary,true)
  const remove=await act('revert',{path:'asset.bin'})
  assert.equal(existsSync(join(root,'asset.bin')),false)
  await act('restore',{id:remove.recoveryId})
  assert.deepEqual(readFileSync(join(root,'asset.bin')),binary)
  rmSync(join(root,path))
  const revive=await act('revert',{path})
  assert.equal(read(root),before)
  await act('restore',{id:revive.recoveryId})
  assert.equal(existsSync(join(root,path)),false)
})

test('stale independent checkout IDs and post-bind branch substitution are rejected',async t=>{
  const f=fixture(t),{scope,act,query,root}=f
  const cwd=join(root,'independent')
  git(root,'worktree','add','-q','-b','existing',cwd)
  const old=(await query('worktrees')).items.find(r=>r.attachable)
  git(cwd,'switch','-qc','replacement')
  await assert.rejects(act('attach',{id:old.id}),error('ownership'))
  assert.equal(f.service.hasBinding(scope.sessionId),false)
  const current=(await query('worktrees')).items.find(r=>r.attachable)
  await act('attach',{id:current.id})
  git(cwd,'switch','-q','existing')
  await assert.rejects(f.service.validate(scope),error('binding'))
  await assert.rejects(query('status'),error('binding'))
})

test('a pending record never falls back to main. only a verified checkout can finalize',async t=>{
  const { DatabaseSync }=await import('node:sqlite')
  const f=fixture(t),{dir,act,scope,baseCommit}=f
  const tree=await act('create',{branch:'recover-me',baseCommit})
  const record=await f.service.getBinding(scope)
  const db=new DatabaseSync(join(dir,'state/git-state.sqlite'))
  const pending=proof=>db.prepare('UPDATE bindings SET record=? WHERE session=?').run(
    JSON.stringify({pending:true,key:record.key,candidate:record,proof}),scope.sessionId)
  try {
    pending('mismatch')
    assert.equal(f.service.hasBinding(scope.sessionId),true)
    await assert.rejects(f.service.validate(scope),error('binding'))
    pending(record.fingerprint)
    assert.equal((await f.service.inspectPending(scope)).cwd,tree.cwd)
    assert.equal(await f.service.inspectPending(scope),null)
    assert.equal((await f.service.validate(scope)).cwd,tree.cwd)
  }finally {db.close()}
})

test('renames are explicit and the same version cannot be written twice by cooperating tasks', async t=>{
  const {root,query,scope,state}=fixture(t)
  renameSync(join(root,'one.txt'),join(root,'renamed.txt'))
  const diff=await query('diff')
  assert.equal(diff.files.find(file=>file.path==='one.txt').renamedTo,'renamed.txt')
  const other={...scope,sessionId:'peer'}
  const [a,b]=await Promise.all([state(),state(other)])
  const writes=await Promise.allSettled([query('stage',{path:'one.txt',version:a.version}),
    query('stage',{path:'renamed.txt',version:b.version},other)])
  assert.equal(writes.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(writes.find(r=>r.status==='rejected').reason.code,'git-stale')
})

test('search reads only persisted paths at the matching identity. no live files or Git required',async t=>{
  const f=fixture(t),{scope,root}=f
  assert.equal(f.service.hasEvidence(scope),false)
  assert.deepEqual(f.service.evidence(scope),[])
  assert.equal(f.service.worktreePath(scope.sessionId),null)
  await f.service.capture(scope,{turn:3,phase:'before'})
  write(root,'sensitive code\n','added.js')
  write(root,'pending\n')
  assert.deepEqual(f.service.evidence(scope),[])
  await f.service.capture(scope,{turn:3,phase:'after'})
  write(root,'other live contents','not-captured.js')
  const saved=f.service.evidence(scope)
  assert.equal(f.service.hasEvidence(scope),true)
  assert.deepEqual(saved.map(item=>item.path),['added.js',path])
  assert.equal(saved.every(item=>item.turn===3&&item.text===item.path&&item.reviewId.length===64),true)
  assert.equal(JSON.stringify(saved).includes('sensitive'),false)
  await f.service.capture(scope,{turn:4,phase:'before'})
  write(root,'pending later\n','active-only.js')
  f.restart()
  renameSync(join(root,'.git'),join(root,'missing-git'))
  assert.deepEqual(f.service.evidence(scope),saved)
  for(const field of ['hostId','sessionId','workspaceId','projectId']){
    const other={...scope,[field]:'another'}
    assert.deepEqual(f.service.evidence(other),[])
    assert.equal(f.service.hasEvidence(other),false)
  }
  assert.deepEqual(f.service.evidence({...scope,root:f.dir}),[])
})
