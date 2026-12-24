import type { CodingNsCliTurnInput } from '../../shared/contracts/cli-adapter.js'

// Only a workflow grant tied to this exact turn can accompany native Plan.
// A missing declaration denotes the ordinary collaboration protocol.
export function assertWorkflowTurn(input: CodingNsCliTurnInput, subscriptionOnly: boolean): void {
  const grant = input.workflowServer
  if (!grant) return
  const mode = grant.plan
  if (!subscriptionOnly || !input.cwd || input.sideSnapshot || input.forkSession || input.externalTurnId
    || input.historyBinding || input.subscriptionTarget || (mode === undefined ? input.plan === true : mode !== input.plan))
    throw new Error('工作流工具与当前会话或原生模式不符。')
  if (mode === true && (input.permission?.nativeApprovalMode !== 'read-only'
    || input.permission.sandboxMode !== 'read-only' || input.permission.approvalPolicy !== 'never'))
    throw new Error('工作流设计需要只读权限。')
  if (mode === false && !input.providerSessionId?.trim())
    throw new Error('工作流实施缺少原生会话。')
}
