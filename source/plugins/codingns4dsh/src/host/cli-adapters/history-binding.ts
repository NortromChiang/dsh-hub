import { isAbsolute, normalize } from 'node:path'
import type { DispatchContext, NativeReceipt, CodingNsAgentEvent, CodingNsCliTurnInput, CodingNsHistoryBinding } from '../../shared/contracts/cli-adapter.js'
import { isRecord } from './rpc-driver-utils.js'

const bindingKeys = [
  'sessionId', 'projectId', 'workspaceId', 'cwd', 'adapterId', 'nativeSessionId', 'accountScope', 'hostId', 'storeId', 'sourceId', 'entryKey',
] as const

const validText = (value: unknown, max = 256): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value)

export function normalizeHistoryBinding(value: unknown): CodingNsHistoryBinding | undefined {
  if (!isRecord(value) || (value.adapterId !== 'codex' && value.adapterId !== 'antigravity')) return undefined
  if (bindingKeys.some(key => !validText(value[key], key === 'cwd' ? 4096 : 256)) || !isAbsolute(value.cwd)) return undefined
  const { sessionId, projectId, workspaceId, cwd, adapterId, nativeSessionId, accountScope, hostId, storeId, sourceId, entryKey, model } = value
  return {
    sessionId, projectId, workspaceId, cwd: normalize(cwd).replace(/\/$/, '') || '/', adapterId,
    nativeSessionId, accountScope, hostId, storeId, sourceId, entryKey,
    ...(validText(model) ? { model } : {}),
  }
}

export function sameHistoryBinding(left: CodingNsHistoryBinding, right: CodingNsHistoryBinding): boolean {
  return bindingKeys.every(key => left[key] === right[key])
}

export interface CodingNsHistoryImportGuard {
  protectsSession(sessionId: string): boolean
  verifyContinuation(link: CodingNsHistoryBinding): Promise<boolean>
  crossProvider?: {
    canCompact?(sessionId: string): boolean
    transitioning?(sessionId: string): boolean
    route(sessionId: string): SubscriptionRoute | NativeRoute | null
    supports(sessionId: string): boolean
    streamNative(input: { sessionId: string; options: Record<string, unknown>; events: unknown[]; plan: boolean }): AsyncIterable<unknown>
    ordinary?(input: CodingNsCliTurnInput & { adapterId: string }): ExecutionReceipt | undefined | Promise<ExecutionReceipt>
    begin(input: { dispatchContext?: DispatchContext; plan?: boolean; sessionId: string; epoch: number; adapterId: string; cwd?: string; signal?: AbortSignal }): Promise<SubscriptionTurn>
  }
}

export type SubscriptionRoute = NonNullable<CodingNsCliTurnInput['subscriptionTarget']> & {
  epoch: number
  hostId: string
  model: string
  effortId?: string
  nativeSessionId?: string
}

export interface NativeRoute {
  adapterId: 'deepseek'
  provider: 'deepseek-account' | 'deepseek-official'
  model: string
  epoch: number
  cwd: string
}

export interface ExecutionReceipt {
  native?(receipt: NativeReceipt): void
  observe(event: CodingNsAgentEvent): void
  close(): void
}

export interface SubscriptionTurn extends ExecutionReceipt {
  target: SubscriptionRoute
  snapshot?: string
  accepted(nativeSessionId: string, nativeTurnId?: string): void
  observe(event: CodingNsAgentEvent): void
  close(): void
}
