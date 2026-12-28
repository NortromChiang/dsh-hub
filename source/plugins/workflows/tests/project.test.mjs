import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,writeFileSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {baseline,candidate,readProject,submitPatch,verifyPatch} from '../src/project.mjs'

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'workflow-git-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:root,encoding:'utf8'}).trim()
  git('init','-b','develop','-q')
  git('config','user.name','Fixture')
  git('config','user.email','fixture@example.invalid')
  git('config','commit.gpgsign','false')
  const put=(path,body='fixture')=>writeFileSync(join(root,path),body)
  put('old')
  git('add','old')
  git('commit','-m','Start','-q')
  return {root,git,put,d:baseline(root,'develop')}
}
test('five ordered local patches preserve author messages and retry without duplicate commits',t=>{
  const {root,git,put,d}=fixture(t)
  for(let i=0;i<5;i++){
    const files=['中文 file '+i]
    put(files[0],String(i))
    if(i===0){rmSync(join(root,'old'));files.push('old')}
    const msg='Part '+i+'\n\nVerified by fixture '+i
    const c=candidate(root,d,files,msg)
    const proof=submitPatch(root,c)
    assert.equal(proof.message,msg)
    assert.deepEqual(submitPatch(root,c),proof)
    assert.deepEqual(verifyPatch(root,c,proof.commit),proof)
    d.head=proof.commit
  }
  assert.equal(git('rev-list','--count',d.base+'..HEAD'),'5')
  assert.equal(git('status','--porcelain'),'')
  assert.equal(git('branch','--show-current'),'develop')
})
test('a versioned branch is checked literally even when its prefix is the current branch',t=>{
  const {root,git,put,d}=fixture(t)
  const branch='develop+v1.2'
  assert.throws(()=>baseline(root,branch),/当前分支/u)
  git('switch','-q','-c',branch)
  const start=baseline(root,branch)
  put('part')
  const patch=submitPatch(root,candidate(root,start,['part'],'Deliver one part'))
  assert.equal(patch.branch,branch)
  assert.equal(git('rev-parse',branch),patch.commit)
  assert.equal(git('rev-parse','develop'),d.head)
})
test('reject foreign paths, index drift, changed bytes and wrong branches before creating a patch',t=>{
  const {root,git,put,d}=fixture(t)
  put('own')
  const c=candidate(root,d,['own'],'New work')
  put('other')
  assert.throws(()=>submitPatch(root,c),/候选路径/u)
  rmSync(join(root,'other'))
  put('own','altered')
  assert.throws(()=>submitPatch(root,c),/候选内容/u)
  git('add','own')
  assert.throws(()=>submitPatch(root,c),/暂存/u)
  assert.throws(()=>baseline(root,'other'),/分支/u)
  assert.equal(git('rev-parse','HEAD'),d.head)
})
test('read-only project queries are bounded and never execute caller commands',t=>{
  const {root,put}=fixture(t)
  put('file','text')
  assert.equal(readProject(root,{path:'file',offset:1,limit:2}).text,'ex')
  assert.ok(readProject(root,{git:'status'}).text.includes('file'))
  assert.throws(()=>readProject(root,{git:'clean'}))
  assert.throws(()=>readProject(root,{path:'../file'}))
  assert.throws(()=>readProject(root,{path:'.git/config'}))
  symlinkSync('old',join(root,'link'))
  assert.throws(()=>readProject(root,{path:'link'}))
})
test('one Gerrit hook trailer is verified separately and other edits to the message fail',t=>{
  const {root,put,d}=fixture(t)
  const trailer='Change-Id: I'+'a'.repeat(40)
  const hook=extra=>writeFileSync(join(root,'.git/hooks/commit-msg'),
    '#!/bin/sh\nprintf "\\n'+extra+'\\n" >> "$1"\n',{mode:0o700})
  hook(trailer)
  put('a')
  const msg='Part one\n\nTested with fixtures.'
  const c=candidate(root,d,['a'],msg)
  const proof=submitPatch(root,c)
  assert.equal(proof.message,msg)
  assert.equal(proof.changeId,'I'+'a'.repeat(40))
  assert.equal(proof.actualMessage,msg+'\n\n'+trailer)
  assert.deepEqual(submitPatch(root,c),proof)
  d.head=proof.commit
  hook('Changed author text\\n'+trailer)
  put('b')
  assert.throws(()=>submitPatch(root,candidate(root,d,['b'],'Part two')),/提交信息不匹配/u)
})

test('UTF-8 pages stay aligned in plans, directories, and Git paths',t=>{
  const {root,put}=fixture(t)
  const path='计划📘.md'
  const text='木'.repeat(5333)+'🎨模型文件\n'
  put(path,text)
  const first=readProject(root,{path})
  assert.equal(first.next,15999)
  assert.equal(first.more,true)
  const rest=readProject(root,{path,offset:first.next})
  assert.equal(first.text+rest.text,text)
  assert.equal(rest.more,false)
  assert.equal(readProject(root,{path,offset:first.next,limit:1}).text,'🎨')
  assert.throws(()=>readProject(root,{path,offset:16000}),/UTF-8/u)
  assert.equal(readProject(root,{limit:1}).next,1)
  const status=readProject(root,{git:'status',path}).text
  assert.ok(status.includes(path))
  let buf='',offset=0
  for(let n=0;n<100;n++){
    const x=readProject(root,{git:'status',path,offset,limit:3})
    buf+=x.text
    if(!x.more)break
    assert.ok(x.next>offset)
    offset=x.next
  }
  assert.equal(buf,status)
})

test('only verified commits from this run can supply scoped patch evidence',t=>{
  const {root,d,put}=fixture(t)
  put('a','first\n')
  put('b','second\n')
  const proof=submitPatch(root,candidate(root,d,['a','b'],'Candidate'))
  const show={git:'show',commit:proof.commit,path:'a'}
  assert.throws(()=>readProject(root,show),/完整提交号/u)
  for(const commit of [d.head,'HEAD','--all',proof.commit.slice(0,12)]){
    assert.throws(()=>readProject(root,{...show,commit},[proof]),/完整提交号/u)
  }
  assert.throws(()=>readProject(root,{...show,path:'..'},[proof]))
  const patch=readProject(root,show,[proof]).text
  assert.ok(patch.includes(proof.commit)&&patch.includes(d.head)&&patch.includes('+first')&&!patch.includes('+second'))
  assert.ok(!readProject(root,{...show,stat:true},[proof]).text.includes('+first'))
})

test('reconciliation only inspects the bound candidate, branch, parent and existing commit',async t=>{
  const {checkFiles}=await import('../src/team-recovery.mjs')
  const {root,git,put,d:delivery}=fixture(t)
  put('old','edited')
  const c=candidate(root,delivery,['old'],'Original')
  const review={candidate:c,readOnly:true,check:'review'}
  const verify=d=>checkFiles(root,{delivery},d)
  verify(review)
  put('old','unapproved')
  assert.throws(()=>verify(review),/候选内容/u)
  assert.throws(()=>verify({...review,candidate:null}),/缺少/u)
  put('old','edited')
  verify({commit:c})
  assert.equal(git('rev-parse','HEAD'),delivery.head)
  const proof=submitPatch(root,c)
  assert.throws(()=>verify(review),/父提交/u)
  verify({commit:c,proof})
  assert.throws(()=>verify({commit:c,proof,proposed:{patch:{commit:delivery.head}}}),/提交回执/u)
  assert.equal(git('rev-list','--count',delivery.base+'..HEAD'),'1')
})
