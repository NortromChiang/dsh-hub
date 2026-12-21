import type { DispatchContext, CodingNsHistoryBinding } from '../../shared/contracts/cli-adapter.js'
import type { CodingNsHostServices } from '../features/types.js'
import { readAutomaticTurn, type AutomaticTurnInput } from './automatic-turn.js'
import { isAbsolute } from 'node:path'

type Session = {
  sessionId: string; adapterId: string; cwd: string
  modelId?: string | undefined; effortId?: string | undefined; providerSessionId?: string | undefined
}
type Admission = Session & { automatic: AutomaticTurnInput; dispatchContext: DispatchContext }
type Target = Pick<CodingNsHistoryBinding, 'sessionId' | 'hostId' | 'accountScope' | 'storeId' | 'adapterId' | 'cwd' | 'nativeSessionId'>
type Context = CodingNsHostServices['dshContext']
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error('目标轮次或会话绑定已变化，未派发。请核对目标、工作区和订阅。')
}

// Do not infer authority from the serialized prompt, a human message or the
// inbox. Match the same message admitted to this live Host turn, even when
// runtime notices follow it. Repeat after async checks and before driver I/O.
export function verifyOrdinaryGoal(ctx: Context, input: Admission): void {
  const { sessionId, automatic, dispatchContext: cut } = input
  const agents = ctx?.get('agents') as { get(id: string): any } | undefined
  const agent = agents?.get(sessionId)
  const goals = ctx?.get('goals') as { get(agent: unknown): any } | undefined
  const goal = agent && goals?.get(agent)
  const [round] = automatic.events
  requireMatch(automatic.events.length === 1 && round?.kind === 'goal' && round.id && round.revision
    && goal && goal.phase === 'active' && goal.activation === 'armed' && goal.id === round.id
    && goal.revision === round.revision && Number.isSafeInteger(goal.roundsStarted)
    && goal.roundsStarted > 0 && String(goal.roundsStarted) === round.occurrence
    && Number.isSafeInteger(goal.maxGoalRounds) && goal.roundsStarted <= goal.maxGoalRounds
    && typeof goal.objective === 'string' && goal.objective.trim()
    && round.prompt.startsWith('<goal_round>\nObjective: ' + JSON.stringify(goal.objective)
      + '\nRound: ' + round.occurrence + '/' + goal.maxGoalRounds + '\n'))
  const events = agent.session?.snapshotEvents?.()
  requireMatch(Array.isArray(events) && Number.isSafeInteger(cut.dshTurn) && Number.isSafeInteger(cut.dshStartSeq)
    && cut.dshMessageId === automatic.messageId)
  let matched = false
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type === 'turn/start' || e.type === 'turn/end') {
      requireMatch(matched && e.type === 'turn/start' && e.seq === cut.dshStartSeq && e.data?.turn === cut.dshTurn)
      return
    }
    if (e.type !== 'user/message' || (e.data?.id !== automatic.messageId && e.data?.source?.kind !== 'goal')) continue
    const admitted = readAutomaticTurn(e.data)
    const event = admitted?.events[0]
    requireMatch(!matched && admitted?.messageId === automatic.messageId && event?.kind === 'goal'
      && event.id === round.id && event.revision === round.revision && event.occurrence === round.occurrence
      && event.prompt === round.prompt)
    matched = true
  }
  requireMatch(false)
}

export async function ordinaryGoalTarget(ctx: Context, input: Admission): Promise<Target> {
  const { sessionId, adapterId, cwd, modelId, effortId, providerSessionId } = input
  requireMatch(sessionId && isAbsolute(cwd) && modelId && (adapterId === 'antigravity' || adapterId === 'codex'))
  verifyOrdinaryGoal(ctx, input)
  const history = ctx?.get('historyImport') as {
    crossProvider?: {goalTarget?(scope: Session): Promise<Omit<Target, 'sessionId' | 'nativeSessionId'> & {
      model: string; effortId?: string; nativeSessionId?: string
    }>}
  } | undefined
  const target = await history?.crossProvider?.goalTarget?.({ sessionId, adapterId, cwd, modelId, effortId, providerSessionId })
  verifyOrdinaryGoal(ctx, input)
  requireMatch(target && target.adapterId === adapterId && target.cwd === cwd && target.model === modelId
    && target.effortId === effortId && target.nativeSessionId === providerSessionId
    && [target.hostId, target.storeId, target.accountScope].every(v => typeof v === 'string' && v.trim())
    && (providerSessionId === undefined || !!providerSessionId.trim()))
  return { sessionId, adapterId, cwd, hostId: target.hostId, accountScope: target.accountScope,
    storeId: target.storeId, nativeSessionId: providerSessionId ?? '' }
}
