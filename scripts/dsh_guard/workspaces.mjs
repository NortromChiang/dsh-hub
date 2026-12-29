import {storedDirectory} from '../../source/common/workspace.mjs'
import {execFileSync} from 'node:child_process'
// Open a consistent snapshot, never write to the live desktop catalogue.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const modes = process.argv[2] ? JSON.parse(process.argv[2]) : {codex:'proxy',agy:'proxy'}
const home = join(homedir(), '.dsh')
const source = join(home, 'desktop-projects/catalog')
const parse = async file => JSON.parse(await readFile(file,'utf8'))
const { createConfiguredCatalog } = await import(pathToFileURL(join(home,
  'profiles/desktop/node_modules/@local/dsh-history-catalog/src/pilot.mjs')))
const tmp = await mkdtemp(join(resolve(import.meta.dirname, '../../../_tmp'), 'dsh-catalog-'))
try {
  const tables = (await parse(join(home,'storages/workspace.json'))).tables
  const config = await parse(join(source,'config.json'))
  config.useHistoricalUsageEvidence = false
  const file = join(tmp,'config.json')
  await writeFile(file,JSON.stringify(config),{mode:0o600})
  // SQLite uses the process umask for newly created backup files.
  const snapshot = join(tmp,'catalog.sqlite')
  await writeFile(snapshot, '', {mode:0o600,flag:'wx'})
  const db = new DatabaseSync(join(source,'catalog.sqlite'), {readOnly:true})
  try { await backup(db, snapshot) }
  finally { db.close() }
  const active = await createConfiguredCatalog(file)
  try {
    for (const projectId of JSON.parse(execFileSync('python3',['-B',join(import.meta.dirname,'../hub_config.py'),'local-ids'],{encoding:'utf8'}))) {
      const project = active.projects.find(p=>p.projectId===projectId)
      assert.ok(project && !project.disabled && storedDirectory(tables,project.workspaceId)===project.roots[0],projectId)
      const { entries,sources } = await active.catalog.projectPage({projectId,limit:50})
      const status = Object.fromEntries(sources.map(item=>[item.origin,item.status]))
      console.log(JSON.stringify({projectId,entries:entries.length,status}))
      for (const [kind,origin] of [['codex','codex-local'],['agy','cli']]) {
        if (modes[kind] !== 'disabled') assert.equal(status[origin], 'complete',projectId+' '+origin)
      }
    }
  } finally { await active.close() }
} finally { await rm(tmp,{recursive:true,force:true}) }
