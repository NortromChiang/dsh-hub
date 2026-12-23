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
