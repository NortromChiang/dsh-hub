import {existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {binding,identity} from './team-plan.mjs'
import {check} from './plan.mjs'

// Optional profile-local defaults are useful for managed teams and disposable
// test profiles. They never write to native user preferences. An allowlist
// rejects a mismatching explicit choice, it cannot silently replace it.
export function modelPolicy(home){
  const path=join(home,'workflow-models.json')
  if(!existsSync(path))return {}
  const info=lstatSync(path)
  check(info.uid===process.getuid()&&info.isFile()&&realpathSync(path)===path&&info.nlink===1&&
    info.size<=32768&&!(info.mode&0o077),'工作流订阅配置须为私有文件')
  const policy=JSON.parse(readFileSync(path,'utf8'))
  check(policy.version===1&&Array.isArray(policy.allowed)&&policy.allowed.length&&policy.allowed.length<=64,
    '请明确列出允许使用的订阅和档位')
  const allowed=policy.allowed.map(binding)
  const roles=Object.fromEntries(Object.entries(policy.roles||{}).map(([k,v])=>[identity(k),binding(v)]))
  const normalize=b=>[b.provider,b.model.toLowerCase().replace(/[ _-]/gu,''),b.effort].join('/')
  const allows=b=>allowed.some(v=>normalize(v)===normalize(b))
  check(Object.values(roles).every(allows),'预设与可用订阅范围不符')
  return {roles,allows}
}
