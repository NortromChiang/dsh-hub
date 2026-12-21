// DSH 0.2.2-rc.5 routes all ordinary followup, steer, schedule and goal wakeups
// through Agent.send. Guard only the specific Agent while this Host owns a
// transfer. Stop, approval replies and non-waking tool context stay untouched.
export function transitionGuard(getService, pending, hasActivity) {
  const guards = new Map()
  const find = id => getService('agents')?.get(id)
  function release(id) {
    const guard = guards.get(id)
    if (guard) {
      guards.delete(id)
      if (guard.agent.send === guard.send) {
        if (guard.descriptor) Object.defineProperty(guard.agent, 'send', guard.descriptor)
        else delete guard.agent.send
      }
    }
  }
  function hold(id, agent = find(id)) {
    if (!agent || !pending(id)) return
    if (guards.get(id)?.agent === agent) return
    release(id)
    const descriptor = Object.getOwnPropertyDescriptor(agent, 'send')
    const original = agent.send
    if (typeof original !== 'function') throw new Error('Host submission gate unavailable')
    function send(message, target, wakeup) {
      if (wakeup && pending(id)) throw new Error('主任务等待交接，请撤销后再追加。')
      return original.call(this, message, target, wakeup)
    }
    Object.defineProperty(agent, 'send', {configurable: true, writable: true, value: send})
    guards.set(id, {agent, descriptor, send})
  }
  function busy(id) {
    const agent = find(id)
    if (!agent) return false
    if (agent.status !== 'idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) return true
    const goal = getService('goals')?.get(agent)
    return goal?.phase === 'active' && goal.activation === 'armed'
  }
  async function exclusive(id, action) {
    const agent = find(id)
    if (busy(id) || await hasActivity?.(id) || agent !== find(id)) return false
    if (!agent) return action(() => !find(id))
    // runMaintenance claims the true idle state including ongoing maintenance.
    // The last check and sqlite commit both execute in the same JS turn.
    return agent.runMaintenance(async signal => action(() =>
      !signal.aborted && find(id) === agent && !busy(id) && guards.get(id)?.send === agent.send))
  }
  return { hold, release, busy, exclusive, close() { for (const id of guards.keys()) release(id) } }
}
