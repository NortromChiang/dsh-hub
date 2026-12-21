import { isAbsolute } from 'node:path'
import type { CodingNsHostServices } from './features/types.js'

interface Session { header?: { id?: string; cwd?: string } }
interface Bindings {
  hasWorktree?(id: string): boolean
  executionRoot(id: string, root: string): Promise<string>
}

// A session header always belongs to the original workspace. A client cwd,
// another task's selected workspace and CLI cache entries are not authority.
export async function boundExecutionRoot(services: CodingNsHostServices, id: string): Promise<string | undefined> {
  const context = services.dshContext
  if (!id || !context?.get) return undefined
  const bindings = context.get('historyImport') as Bindings | undefined
  if (!bindings?.hasWorktree?.(id)) return undefined
  const sessions = context.get('sessions') as { get(id: string): Session | undefined } | undefined
  const live = sessions?.get(id)
  const session = live ?? services.nativeSessions?.get(id) as Session | undefined
  const persistence = context.get('sessionPersistence') as { stat(id: string): Promise<Session | undefined> } | undefined
  const header = session?.header ?? (await persistence?.stat(id))?.header
  if (!header?.cwd || (header.id && header.id !== id) || !isAbsolute(header.cwd))
    throw new Error('无法核验任务所属的工作区。')
  const cwd = await bindings.executionRoot(id, header.cwd)
  if (!cwd || cwd === header.cwd || !isAbsolute(cwd) || !bindings.hasWorktree(id))
    throw new Error('工作树绑定已变化，请恢复后重试。')
  if (live) {
    const dir = context.get('workingDirectory') as { get(session: Session): string; host?(session: Session): unknown } | undefined
    if (!dir || dir.get(live) !== cwd || dir.host?.(live)) throw new Error('任务目录与工作树不一致，请先恢复。')
  }
  return cwd
}
