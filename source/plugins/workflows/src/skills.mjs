import {closeSync,constants,existsSync,fstatSync,lstatSync,openSync,readFileSync,readdirSync,realpathSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {check,digest} from './plan.mjs'

const builtins=fileURLToPath(new URL('../skills',import.meta.url))
const id=/^[a-z][a-z0-9-]{0,47}$/u
const kinds=['coordinators','workers','workflows']
const reserved=new Set(['constructor','prototype','__proto__'])
const valid=name=>id.test(name)&&!reserved.has(name)
const plain=s=>typeof s==='string' && s.trim() && !/[\u0000-\u001f]/u.test(s)
const version=/^\d+\.\d+\.\d+$/u
function directory(path,source) {
  const st=lstatSync(path)
  check(st.isDirectory() && realpathSync(path)===path,'Skill 目录必须是普通目录，不能含符号链接')
  if(source!=='plugin') check(st.uid===process.getuid() && !(st.mode&0o022),'Skill 目录不允许其他用户写入')
}

// The supported front matter is deliberately small: plain one-line strings
// and a JSON list of optional gates. No executable YAML tags or templates.
function read(path,source,kind,name) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  let raw
  try {
    const st=fstatSync(fd)
    check(st.isFile()&&st.size<=32768 && (source==='plugin'||(st.uid===process.getuid()&&!(st.mode&0o022)&&st.nlink===1)),
      'Skill 文件不可用或超过 32 KiB')
    raw=readFileSync(fd,'utf8')
  } finally {closeSync(fd)}
  const match=/^---\n([\s\S]{1,4096}?)\n---\n([\s\S]+)$/u.exec(raw.replaceAll('\r\n','\n'))
  check(match&&match[2].trim()&&!raw.includes('\0'),'Skill 缺少说明或元数据')
  const fields=Object.create(null)
  for(const line of match[1].split('\n')){
    const part=/^([a-z]+):[ \t]+(.+)$/u.exec(line)
    check(part&&['name','title','version','access','description','preset','independent','checks'].includes(part[1])&&
      !Object.hasOwn(fields,part[1]),'Skill 元数据无效或重复')
    fields[part[1]]=part[2].trim()
  }
  check(fields.name===name&&valid(name)&&plain(fields.title)&&fields.title.length<=48&&
    plain(fields.description)&&fields.description.length<=240&&version.test(fields.version),'Skill 名称、版本或描述无效')
  const item={kind,name,title:fields.title,description:fields.description,version:fields.version,
    source,digest:digest(raw),text:match[2].trim()}
  if (kind==='workflows'){
    const checks=JSON.parse(fields.checks??'[]')
    check(Array.isArray(checks)&&checks.length<=12&&new Set(checks.map(r=>r.id)).size===checks.length &&
      checks.every(r=>valid(r.id)&&valid(r.worker)&&['group','task'].includes(r.level)&&
        Number.isInteger(r.repairs)&&r.repairs>=0&&r.repairs<=5),'流程检查条件无效')
    return {...item,checks}
  }
  check(['read','write'].includes(fields.access)&&!fields.checks,'角色需要明确的读写能力')
  check(!fields.independent||['true','false'].includes(fields.independent),'独立检查声明无效')
  check(!fields.preset||valid(fields.preset),'模型预设名无效')
  const independent=fields.independent==='true'||['reviewer','acceptor'].includes(name)
  check(!(fields.access==='write'&&(independent||name==='dispatcher')),'禁止放宽独立角色或调度权限')
  return {...item,access:fields.access,independent,preset:fields.preset||name}
}

export function snapshotSkills({user,project}={}) {
  const catalog={coordinators:{},workers:{},workflows:{}}
  let count=0,total=0
  for(const [source,dir] of [['plugin',builtins],['user',user],['project',project]]){
    if(!dir)continue
    const base=resolve(dir)
    if(!existsSync(base)&&source==='user')continue
    directory(base,source)
    for(const kind of kinds){
      const where=join(base,kind)
      if(!existsSync(where))continue
      directory(where,source)
      for(const name of readdirSync(where).sort()){
        if(name.startsWith('.'))continue
        check(valid(name)&&++count<=96,'Skill 名称无效或数量过多')
        const folder=join(where,name)
        directory(folder,source)
        const item=read(join(folder,'SKILL.md'),source,kind,name)
        check((total+=item.text.length)<=240000,'Skill 总量过大')
        const previous=catalog[kind][name]
        check(!previous||!((previous.access==='read'&&item.access!=='read')||
          (previous.independent&&!item.independent)),'覆盖 Skill 不得放宽权限')
        catalog[kind][name]=item
      }
    }
  }
  for(const flow of Object.values(catalog.workflows))for(const rule of flow.checks)
    check(catalog.workers[rule.worker]?.independent,'流程检查必须由独立只读协作者执行')
  return catalog
}

export function describeSkills(skills){
  return Object.fromEntries(kinds.map(kind=>[kind,Object.values(skills[kind]).map(({text,...metadata})=>metadata)]))
}

export function resolveSkill(skills,kind,name){
  check(kinds.includes(kind)&&valid(name)&&Object.hasOwn(skills[kind],name),'未安装所选 Skill')
  return skills[kind][name]
}
