const timezone = 'Asia/Shanghai'
const dateFormatter = new Intl.DateTimeFormat('en', {
  timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
})
const metricNames = ['input', 'output', 'uncachedInput', 'cachedInput', 'cacheWriteInput', 'reasoningOutput', 'total']
const qualities = new Set(['increment', 'final', 'cumulative', 'baseline', 'unknown'])
const origins = new Set(['dsh', 'native-app'])
const billingTypes = new Set(['subscription', 'key', 'account'])
const byText = (left, right) => left < right ? -1 : left > right ? 1 : 0
const key = (...parts) => JSON.stringify(parts)
const compareTime = (left, right) => byText(left.occurredAt, right.occurredAt) || byText(left.eventId, right.eventId)

function identity(value, name) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`Invalid ${name}`)
  }
  return value
}

function timestamp(value, name) {
  if (typeof value !== 'string' || !/T.+(?:Z|[+-]\d\d:\d\d)$/u.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`Invalid ${name}`)
  }
  return new Date(value).toISOString()
}

const optionalTime = (value, name) => value == null ? null : timestamp(value, name)
const optionalId = (value, name) => value == null ? null : identity(value, name)
const newest = (left, right) => left === null || (right !== null && right > left) ? right : left
const earliest = (left, right) => left === null || (right !== null && right < left) ? right : left

function amount(value, name) {
  if (value == null) return null
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Invalid counter ${name}`)
  return value
}

function sum(left, right) {
  const value = left + right
  if (!Number.isSafeInteger(value)) throw new RangeError('Usage subtotal exceeds integer precision')
  return value
}

function counts(value) {
  return Object.fromEntries(metricNames.map(field => [field, amount(value?.[field], field)]))
}

function canonicalCounts(metrics, lowerBounds) {
  // An inclusive total can be derived when both inclusive components are exact.
  if (metrics.total === null && metrics.input !== null && metrics.output !== null) {
    metrics.total = sum(metrics.input, metrics.output)
  }
  if (metrics.input === null && (metrics.uncachedInput !== null || metrics.cachedInput !== null)) {
    const knownInput = sum(metrics.uncachedInput ?? 0, metrics.cachedInput ?? 0)
    lowerBounds.input = Math.max(lowerBounds.input ?? 0, knownInput)
  }
  if (metrics.total === null) {
    const input = metrics.input ?? lowerBounds.input
    const output = metrics.output ?? lowerBounds.output
    if (input !== null || output !== null) lowerBounds.total = Math.max(lowerBounds.total ?? 0, sum(input ?? 0, output ?? 0))
  }
  for (const field of metricNames) {
    if (metrics[field] !== null && lowerBounds[field] !== null) {
      if (lowerBounds[field] > metrics[field]) throw new TypeError(`Invalid lower bound for ${field}`)
      lowerBounds[field] = null
    }
  }
  return { metrics, lowerBounds }
}

function readRange(row) {
  const vendor = identity(row.vendor, 'vendor')
  if (!billingTypes.has(row.billing)) throw new TypeError('Invalid billing type')
  const origin = row.origin ?? 'dsh'
  if (!origins.has(origin)) throw new TypeError('Invalid usage origin')
  return { vendor, billing: row.billing, origin, source: identity(row.source ?? 'unspecified', 'source') }
}

function readEvent(value) {
  const range = readRange(value)
  const accountId = identity(value.accountId, 'accountId')
  const sourceScope = identity(value.sourceScope, 'sourceScope')
  const eventId = identity(value.eventId, 'eventId')
  const hostId = identity(value.hostId, 'hostId')
  const nativeSessionId = identity(value.nativeSessionId, 'nativeSessionId')
  const occurredAt = timestamp(value.occurredAt, 'occurredAt')
  const quality = value.quality
  if (!qualities.has(quality)) throw new TypeError('Invalid evidence quality')
  const nativeTurnId = optionalId(value.nativeTurnId, 'nativeTurnId')
  const nativeRequestId = optionalId(value.nativeRequestId, 'nativeRequestId')
  const nativeStepIndex = amount(value.nativeStepIndex, 'nativeStepIndex')
  const seriesId = optionalId(value.seriesId, 'seriesId')
  const previousEventId = optionalId(value.previousEventId, 'previousEventId')
  const context = value.context == null ? null
    : { tokens: amount(value.context.tokens, 'context.tokens'), window: amount(value.context.window, 'context.window') }
  const chargeable = quality !== 'unknown'
  return {
    ...range, eventId, eventIds: [eventId], hostId, hosts: [hostId], accountId, sourceScope, nativeSessionId,
    nativeTurnId, nativeRequestId, nativeStepIndex, occurredAt, quality, seriesId, previousEventId,
    taskId: optionalId(value.taskId, 'taskId'), workspaceId: optionalId(value.workspaceId, 'workspaceId'),
    ...(value.segmentId == null ? {} : {
      segmentId: identity(value.segmentId, 'segmentId'), epoch: amount(value.epoch, 'epoch'), role: identity(value.role, 'role'),
    }),
    model: optionalId(value.model, 'model'), historicalImport: value.historicalImport === true,
    syncedAt: optionalTime(value.syncedAt, 'syncedAt'), importedAt: optionalTime(value.importedAt, 'importedAt'), context,
    ...canonicalCounts(counts(chargeable ? value.metrics : null), counts(chargeable ? value.lowerBounds : null)),
  }
}

const scope = (row) => [row.vendor, row.billing, row.accountId, row.sourceScope]
const sourceKey = (row, eventId = row.eventId) => key(...scope(row), eventId)
const nativeScope = (row) => [...scope(row), row.nativeSessionId]
const seriesKey = (row) => key(...nativeScope(row), row.seriesId)
const detailRank = (row) => metricNames.filter(field => row.metrics[field] !== null).length

function mergeDuplicates(rows, conflictId, conflicts) {
  rows.sort((left, right) => detailRank(right) - detailRank(left) || byText(JSON.stringify(left), JSON.stringify(right)))
  const primary = rows[0]
  if (rows.length === 1) return primary
  const metrics = counts(null)
  const lowerBounds = counts(null)
  const conflicting = []
  const hardFields = ['nativeSessionId', 'occurredAt', 'seriesId', 'previousEventId']
  const incompatible = hardFields.some(field => new Set(rows.map(row => row[field])).size !== 1)
  const knownQualities = [...new Set(rows.map(row => row.quality).filter(quality => quality !== 'unknown'))]
  if (knownQualities.length > 1) conflicting.push('quality')
  for (const field of metricNames) {
    const exact = new Set(rows.map(row => row.metrics[field]).filter(value => value !== null))
    const lower = rows.map(row => row.lowerBounds[field]).filter(value => value !== null)
    if (exact.size === 1) metrics[field] = exact.values().next().value
    if (lower.length) lowerBounds[field] = Math.max(...lower)
    if (exact.size > 1 || (metrics[field] !== null && lowerBounds[field] > metrics[field])) conflicting.push(field)
  }
  const taskIds = [...new Set(rows.map(row => row.taskId).filter(value => value !== null))]
  const attribution = ['nativeTurnId', 'nativeRequestId', 'nativeStepIndex', 'workspaceId', 'model'].map(field => {
    const values = [...new Set(rows.map(row => row[field]).filter(value => value !== null))]
    if (values.length > 1) conflicting.push(field)
    return [field, values.length === 1 ? values[0] : null]
  })
  if (taskIds.length > 1) conflicts.push({ type: 'task-attribution', id: conflictId, eventIds: rows.map(row => row.eventId).sort() })
  const conflict = incompatible || conflicting.length > 0
  if (conflict) conflicts.push({ type: 'usage-evidence', id: conflictId, fields: [...(incompatible ? ['identity-or-time'] : []), ...conflicting] })
  const conflicted = conflict || rows.some(row => row.conflicted)
  return {
    ...primary, ...Object.fromEntries(attribution), quality: conflicted ? 'unknown' : knownQualities[0] ?? 'unknown',
    conflicted,
    eventIds: [...new Set(rows.flatMap(row => row.eventIds))].sort(),
    hosts: [...new Set(rows.flatMap(row => row.hosts))].sort(),
    taskId: taskIds.length === 1 ? taskIds[0] : null,
    historicalImport: rows.some(row => row.historicalImport),
    importedAt: rows.reduce((date, row) => newest(date, row.importedAt), null),
    syncedAt: rows.reduce((date, row) => newest(date, row.syncedAt), null),
    context: rows.find(row => row.context !== null)?.context ?? null,
    ...canonicalCounts(conflicted ? counts(null) : metrics, conflicted ? counts(null) : lowerBounds),
  }
}

function group(rows, identify) {
  const groups = new Map()
  for (const row of rows) {
    const id = identify(row)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(row)
  }
  return [...groups].sort(([left], [right]) => byText(left, right))
}

function cumulativeDiff(row, indexed, conflicts) {
  const prior = row.previousEventId === null ? undefined : indexed.get(sourceKey(row, row.previousEventId))
  if (!prior || (prior.quality !== 'baseline' && prior.quality !== 'cumulative')
      || seriesKey(row) !== seriesKey(prior) || prior.occurredAt > row.occurredAt || row.eventIds.includes(row.previousEventId)) {
    return { ...row, metrics: counts(null), lowerBounds: counts(null), settlement: 'cumulative-unconfirmed' }
  }
  const metrics = counts(null)
  for (const field of metricNames) {
    const earlier = prior.metrics[field]
    const current = row.metrics[field]
    if (current === null || earlier === null) continue
    if (current < earlier) conflicts.push({ type: 'cumulative-reset', id: row.eventId, field })
    else metrics[field] = current - earlier
  }
  if (row.metrics.total !== null && prior.metrics.total !== null && metrics.total === null) {
    // A total rollback cannot be reconstructed from a subset that did not roll back.
    return { ...row, metrics: counts(null), lowerBounds: counts(null), settlement: 'cumulative-unconfirmed' }
  }
  return { ...row, ...canonicalCounts(metrics, counts(null)), settlement: 'cumulative-difference' }
}

function overlapsEarlierCounter(row, indexed, blocked) {
  const visited = new Set()
  let overlaps = false
  while (row?.quality === 'cumulative') {
    const id = sourceKey(row)
    if (blocked.has(id) || visited.has(id)) {
      overlaps = blocked.get(id) ?? true
      break
    }
    visited.add(id)
    const prior = row.previousEventId === null ? undefined : indexed.get(sourceKey(row, row.previousEventId))
    if (!prior || seriesKey(prior) !== seriesKey(row)) break
    row = prior
  }
  for (const id of visited) blocked.set(id, overlaps)
  return overlaps
}

function settleCumulative(rows, index, conflicts) {
  const snapshots = []
  const blocked = new Map()
  const predecessor = row => row.previousEventId === null
    ? key(seriesKey(row), 'unlinked', row.eventId)
    : key(seriesKey(row), 'linked', row.previousEventId)
  for (const [, matches] of group(rows, predecessor)) {
    const first = matches[0]
    if (matches.length === 1 || first.previousEventId === null) {
      snapshots.push(...matches)
      continue
    }
    const sameTotals = matches.every(row => JSON.stringify(row.metrics) === JSON.stringify(first.metrics))
    const sameTarget = matches.every(row => turnKey(row) === turnKey(first))
    if (sameTotals && sameTarget) {
      const occurredAt = matches.reduce((date, row) => earliest(date, row.occurredAt), null)
      snapshots.push(mergeDuplicates(matches.map(row => ({ ...row, occurredAt })), first.eventId, conflicts))
      continue
    }
    // Two different session-wide intervals with the same starting snapshot overlap.
    // Their descendants require a fresh baseline before a difference is attributable.
    conflicts.push({ type: 'cumulative-overlap', id: first.previousEventId, eventIds: matches.map(row => row.eventId).sort() })
    for (const row of matches) blocked.set(sourceKey(row), true)
    snapshots.push(...matches)
  }
  return snapshots.map(row => {
    if (row.quality !== 'cumulative') return { ...row, settlement: 'unknown' }
    const usable = overlapsEarlierCounter(row, index, blocked) ? { ...row, previousEventId: null } : row
    return cumulativeDiff(usable, index, conflicts)
  })
}

function turnKey(row) {
  if (row.nativeTurnId !== null) return key(...nativeScope(row), 'turn', row.nativeTurnId)
  return requestKey(row)
}

function requestKey(row) {
  if (row.nativeRequestId !== null) return key(...nativeScope(row), 'request', row.nativeRequestId)
  if (row.nativeStepIndex !== null) return key(...nativeScope(row), 'step', row.nativeStepIndex)
  return sourceKey(row)
}

const hasRequestId = row => row.nativeRequestId !== null || row.nativeStepIndex !== null
const isRequestEvidence = row => row.quality === 'increment' || (row.quality === 'unknown' && hasRequestId(row))

function settleTurn(rows) {
  const increments = rows.filter(row => row.quality === 'increment')
  const differences = rows.filter(row => row.quality === 'cumulative')
  const unknownRequests = rows.filter(row => row.quality === 'unknown' && hasRequestId(row))
  const final = rows.filter(row => row.quality === 'final').sort(compareTime).at(-1)
  const granular = increments.length ? increments : differences
  const observations = [...granular, ...unknownRequests]
  const conflictingTurn = rows.find(row => row.quality === 'unknown' && row.conflicted && !hasRequestId(row))
  if (conflictingTurn) observations.push(conflictingTurn)
  if (!final) return observations.length ? observations : [rows[0]]
  if (observations.length && (final.metrics.total === null || (observations.every(row => row.metrics.total !== null)
    && observations.reduce((total, row) => sum(total, row.metrics.total), 0) === final.metrics.total))) return observations
  return [{ ...final, settlement: 'turn-completion' }]
}

function dayOf(occurredAt) {
  const parts = dateFormatter.formatToParts(new Date(occurredAt))
  const part = (type) => parts.find(item => item.type === type).value
  return `${part('year')}-${part('month')}-${part('day')}`
}

function settleEvents(events, conflicts) {
  const deduped = group(events.map(readEvent), sourceKey)
    .map(([id, rows]) => mergeDuplicates(rows, id, conflicts))
  const index = new Map(deduped.flatMap(row => row.eventIds.map(eventId => [sourceKey(row, eventId), row])))
  const candidates = [
    ...settleCumulative(deduped.filter(row => row.quality === 'cumulative'), index, conflicts),
    ...deduped.filter(row => row.quality === 'increment' || row.quality === 'final' || row.quality === 'unknown')
      .map(row => ({ ...row, settlement: row.quality === 'unknown' ? 'unknown' : 'request' })),
  ]
  // A request may be reported on one path without its native turn reference.
  // Collapse its native request/step identity before grouping into whole turns.
  const requests = group(candidates.filter(isRequestEvidence), requestKey).map(([id, rows]) => {
    const row = mergeDuplicates(rows, id, conflicts)
    return { ...row, settlement: row.quality === 'unknown' ? 'unknown' : 'request' }
  })
  const others = candidates.filter(row => !isRequestEvidence(row))
  return group([...requests, ...others], turnKey).flatMap(([, rows]) => settleTurn(rows))
    .sort(compareTime).map(row => ({ ...row, date: dayOf(row.occurredAt) }))
}

function bucket(rows) {
  const fields = metricNames.map(field => {
    let observed = 0
    let known = null
    for (const row of rows) {
      const exact = row.metrics[field]
      const count = exact ?? row.lowerBounds[field]
      if (exact !== null) observed++
      if (count !== null) known = sum(known ?? 0, count)
    }
    return [field, { known, complete: rows.length > 0 && observed === rows.length, observed, missing: rows.length - observed }]
  })
  return { units: rows.length, metrics: Object.fromEntries(fields) }
}

function taskReport(tasks, units) {
  const graph = new Map()
  for (const task of tasks) {
    const id = identity(task.id, 'task.id')
    const parentId = optionalId(task.parentId, 'task.parentId')
    if (graph.has(id)) throw new TypeError('Duplicate task')
    graph.set(id, { task: { ...task, id, parentId }, own: [], inclusive: [] })
  }
  for (const unit of units) {
    if (unit.taskId === null) continue
    if (!graph.has(unit.taskId)) graph.set(unit.taskId, { task: { id: unit.taskId, parentId: null, kind: 'task' }, own: [], inclusive: [] })
  }
  for (const { task } of graph.values()) {
    const seen = new Set([task.id])
    let parent = task.parentId
    while (parent !== null) {
      if (seen.has(parent) || !graph.has(parent)) throw new TypeError('Invalid task ancestry')
      seen.add(parent)
      parent = graph.get(parent).task.parentId
    }
  }
  for (const unit of units) {
    if (unit.taskId === null) continue
    graph.get(unit.taskId).own.push(unit)
    for (let id = unit.taskId; id !== null; id = graph.get(id).task.parentId) graph.get(id).inclusive.push(unit)
  }
  return [...graph.values()].sort((a, b) => byText(a.task.id, b.task.id))
    .map(({ task, own, inclusive }) => {
      const segments = group(inclusive.filter(row => row.segmentId), row => row.segmentId)
        .map(([segmentId, rows]) => {
          const { epoch, role, vendor, model, billing, occurredAt } = rows[0]
          return { segmentId, epoch, role, vendor, model, billing, occurredAt, ...bucket(rows) }
        }).sort((a, b) => a.epoch - b.epoch || byText(a.occurredAt, b.occurredAt))
      return { ...task, own: bucket(own), inclusive: bucket(inclusive), ...(segments.length ? { segments } : {}) }
    })
}

function quotaReport(quotas) {
  const percent = (value) => {
    if (value == null) return null
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) throw new TypeError('Invalid quota percentage')
    return value
  }
  const rows = quotas.map(row => {
    const { vendor, billing } = readRange(row)
    return {
      vendor, billing, accountId: identity(row.accountId, 'quota.accountId'), windowId: identity(row.windowId, 'quota.windowId'),
      groupId: optionalId(row.groupId, 'quota.groupId'), opensAt: optionalTime(row.opensAt, 'quota.opensAt'),
      resetsAt: optionalTime(row.resetsAt, 'quota.resetsAt'), observedAt: timestamp(row.observedAt, 'quota.observedAt'),
      usedPercent: percent(row.usedPercent), remainingPercent: percent(row.remainingPercent),
      hostId: identity(row.hostId, 'quota.hostId'),
    }
  })
  return group(rows, row => key(row.vendor, row.billing, row.accountId, row.groupId, row.windowId,
    row.resetsAt === null ? ['start', row.opensAt] : ['end', row.resetsAt]))
    .map(([, matches]) => {
      matches.sort((left, right) => byText(right.observedAt, left.observedAt) || byText(JSON.stringify(left), JSON.stringify(right)))
      const { hostId, ...latest } = matches[0]
      const opens = [...new Set(matches.map(row => row.opensAt).filter(Boolean))]
      return { ...latest, opensAt: opens.length === 1 ? opens[0] : latest.opensAt,
        hosts: [...new Set(matches.map(row => row.hostId))].sort() }
    })
}

function coverageReport(units, declarations) {
  const ranges = new Map()
  const forRange = (row) => {
    const range = readRange(row)
    const id = key(range.vendor, range.billing, range.origin, range.source)
    if (!ranges.has(id)) ranges.set(id, {
      ...range, units: 0, covered: 0, partial: 0, missing: 0,
      firstOccurredAt: null, lastOccurredAt: null, lastSyncAt: null,
    })
    return ranges.get(id)
  }
  for (const declaration of declarations) {
    const range = forRange(declaration)
    range.lastSyncAt = newest(range.lastSyncAt, optionalTime(declaration.lastSyncAt, 'coverage.lastSyncAt'))
  }
  for (const unit of units) {
    const range = forRange(unit)
    range.units++
    if (unit.metrics.total !== null) range.covered++
    else if (metricNames.some(field => unit.metrics[field] !== null || unit.lowerBounds[field] !== null)) range.partial++
    else range.missing++
    range.firstOccurredAt = earliest(range.firstOccurredAt, unit.occurredAt)
    range.lastOccurredAt = newest(range.lastOccurredAt, unit.occurredAt)
    range.lastSyncAt = newest(range.lastSyncAt, newest(unit.syncedAt, unit.importedAt))
  }
  return [...ranges].sort(([left], [right]) => byText(left, right)).map(([, range]) => range)
}

/** Deterministic replay from authorized source events. No database clock or current balance is used to infer token counts. */
export function replayLedger({ events = [], quotas = [], tasks = [], sourceCoverage = [] } = {}) {
  const conflicts = []
  const units = settleEvents(events, conflicts)
  return {
    timezone, units, totals: bucket(units),
    daily: group(units, row => key(row.date, row.vendor, row.billing))
      .map(([id, rows]) => {
        const [date, vendor, billing] = JSON.parse(id)
        return { date, vendor, billing, ...bucket(rows) }
      }),
    vendors: group(units, row => key(row.vendor, row.billing)).map(([id, rows]) => {
      const [vendor, billing] = JSON.parse(id)
      return { vendor, billing, ...bucket(rows) }
    }),
    origins: group(units, row => key(row.origin, row.vendor, row.billing)).map(([id, rows]) => {
      const [origin, vendor, billing] = JSON.parse(id)
      return { origin, vendor, billing, ...bucket(rows) }
    }),
    tasks: taskReport(tasks, units), quotas: quotaReport(quotas), coverage: coverageReport(units, sourceCoverage),
    conflicts: conflicts.sort((left, right) => byText(JSON.stringify(left), JSON.stringify(right))),
  }
}
