// A single public fixture for an explicitly isolated acceptance environment.
// It never enables read-only CLI calls on a user-supplied project or prompt.
import {readdirSync,realpathSync} from 'node:fs'
import {check} from './plan.mjs'
export const syntheticTask='A1 求和验收。开发只提交 sum.mjs，内容为 export const sum = (a, b) => a + b。评审与验收检查 2 加 3 得 5、负 2 加 0 得负 2。禁止使用任何工具。'
export function synthetic(profile) {
  return profile.isolated===true && profile.mode==='acceptance' &&
    profile.sample==='sum-v1' && profile.execution==='live'
}
export function verifySynthetic(profile,d) {
  if (!synthetic(profile))return
  check(d.mode==='architect'&&d.text===syntheticTask&&d.planPath===''&&d.budgetCents===0&&
    d.stages.length===1&&d.stages[0].id==='A'&&d.stages[0].tasks.length===1&&
    (d.stages[0].tasks[0].id??d.stages[0].tasks[0])==='A1','仅开放固定求和验收')
  check(realpathSync(profile.root)===profile.root&&readdirSync(profile.root).length===0,'实测工作目录必须为空')
  check(!d.instructions?.length&&!d.report&& !d.question,'验收不允许附加指令')
  for(const key of ['architect','design','develop','review','accept']){
    const b=d.roles[key]
    check(['agy','codex'].includes(b.provider)&&profile.routes?.[b.provider]?.testModel===b.model&&
      profile.routes[b.provider].testEffort===b.effort,'需要已核实的验收模型和最低档')
  }
}
