const providers = ['agy', 'deepseek', 'codex']
export const cutover = '2026-12-16'

const day = (date) => date.toISOString().slice(0, 10)
const utc = (date) => new Date(`${date}T00:00:00Z`)
function addDays(date, count) {
  const next = utc(date)
  next.setUTCDate(next.getUTCDate() + count)
  return day(next)
}

export function count(value) {
  if (typeof value === 'bigint' && value >= 0n) return value
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  return typeof value === 'string' && /^\d{1,40}$/.test(value) ? BigInt(value) : null
}

function dateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false
  const candidate = utc(value)
  return Number.isFinite(+candidate) && day(candidate) === value
}

function startOfWindow(today) {
  const start = utc(today)
  const month = start.getUTCMonth()
  start.setUTCFullYear(start.getUTCFullYear() - 1)
  if (start.getUTCMonth() !== month) start.setUTCDate(0)
  return addDays(day(start), 1)
}

function sum(left, right) {
  return right === null ? left : (left ?? 0n) + right
}

function tally(rows) {
  const partial = rows.some((row) => row.partial)
  const provisional = rows.some((row) => row.provisional)
  const tokens = rows.reduce((value, row) => sum(value, count(row.tokens)), null)
  return row(tokens, tokens === null
    ? (partial ? 'missing' : 'no-record')
    : (provisional ? 'provisional' : (partial ? 'partial' : 'known')), partial, provisional)
}

function row(value, status, partial = false, provisional = false) {
  return { tokens: value?.toString() ?? null, status, provisional, partial }
}

const unknown = () => row(null, 'missing', true)

/** Build AGY/DeepSeek UTC buckets from the units already settled by the existing ledger. */
export function ledgerActivity(units, checkedAt) {
  const totals = { agy: new Map(), deepseek: new Map() }
  for (const unit of units) {
    const provider = { google: 'agy', deepseek: 'deepseek' }[unit.vendor]
    if (!provider) continue
    const date = day(new Date(unit.occurredAt))
    const days = totals[provider]
    const bucket = days.get(date) ?? { date, value: null, partial: false }
    bucket.value = sum(bucket.value, count(unit.metrics.total ?? unit.lowerBounds.total))
    bucket.partial ||= unit.metrics.total == null
    days.set(date, bucket)
  }
  return {
    observedAt: checkedAt,
    series: Object.fromEntries(Object.entries(totals).map(([provider, buckets]) => {
      const daily = Array.from(buckets.values(), ({ date, value, partial }) => ({
        date, ...row(value, value === null ? 'missing' : (partial ? 'partial' : 'known'), partial),
      })).sort((left, right) => left.date.localeCompare(right.date))
      return [provider, { daily, lifetime: tally(daily) }]
    })),
  }
}

function buckets(entries) {
  return new Map((entries ?? []).flatMap(({ date, tokens }) => {
    const value = count(tokens)
    return dateKey(date) && value !== null ? [[date, value]] : []
  }))
}

export function updateProfile(previous, current) {
  if (previous?.account !== current.account) previous = null
  if (previous?.observedAt > current.observedAt || current.status === 'unavailable') return previous
  const reads = buckets(previous?.daily)
  for (const [date, value] of buckets(current.daily)) reads.set(date, value)
  return {
    account: current.account,
    observedAt: current.observedAt,
    lifetimeTokens: (count(current.lifetimeTokens) ?? count(previous?.lifetimeTokens))?.toString() ?? null,
    daily: Array.from(reads, ([date, value]) => ({ date, tokens: value.toString() }))
      .sort((left, right) => left.date.localeCompare(right.date)),
  }
}

function range(start, today) {
  const dates = []
  for (let date = start; date <= today; date = addDays(date, 1)) dates.push(date)
  return dates
}

function weeksFor(days) {
  const groups = []
  for (const value of days) {
    if (!groups.length || utc(value.date).getUTCDay() === 1) groups.push([])
    groups.at(-1).push(value)
  }
  return groups.map((rows) => ({ startDate: rows[0].date, endDate: rows.at(-1).date, ...tally(rows) }))
}

export function activityView({ ledger, profile, account = profile?.account, provisional, profileStale = false, provisionalStale = false } = {}, now = new Date()) {
  const asOf = day(now)
  const startDate = startOfWindow(asOf)
  if (!account || profile?.account !== account) profile = undefined
  const profileDays = buckets(profile?.daily)
  const sources = provisional?.account && provisional.account === account ? provisional.sources : []
  const provisionalDays = new Map()
  for (const source of sources) {
    for (const [date, value] of buckets(source.daily)) {
      provisionalDays.set(date, sum(provisionalDays.get(date) ?? null, value))
    }
  }
  const provisionalPartial = provisionalStale || sources.length !== 7 || sources.some((source) => source.status !== 'available')
  const ledgerDay = ledger?.observedAt?.slice(0, 10)
  const series = {}
  const dates = range(startDate, asOf)

  for (const provider of providers.slice(0, 2)) {
    const data = ledger?.series?.[provider]
    const seen = new Map(data?.daily?.map(({ date, ...value }) => [date, value]))
    const days = dates.map((date) => {
      const value = seen.get(date)
      if (value && date >= ledgerDay) return { date, ...value, status: 'partial', partial: true }
      return { date, ...(value ?? (ledgerDay && date < ledgerDay ? row(null, 'no-record') : unknown())) }
    })
    series[provider] = { days, weeks: weeksFor(days), lifetime: {
      tokens: data?.lifetime?.tokens ?? null,
      partial: data?.lifetime?.partial !== false, provisionalTokens: null,
    } }
  }

  function codexDay(date) {
    const official = profileDays.get(date)
    if (official !== undefined && (date < cutover || date < asOf)) return row(official, 'profile')
    const estimate = provisionalDays.get(date)
    if (date >= cutover && (estimate !== undefined || sources.length)) {
      return row(estimate ?? null, estimate === undefined ? 'no-record' : 'provisional', provisionalPartial, true)
    }
    return unknown()
  }

  const days = dates.map((date) => ({ date, ...codexDay(date) }))
  // Active estimates are listed beside lifetime. Profile's lifetime may already include them.
  const pending = Array.from(provisionalDays.keys()).filter((date) => date <= asOf)
    .map(codexDay).filter((value) => value.provisional)
  const lifetime = count(profile?.lifetimeTokens)
  series.codex = { days, weeks: weeksFor(days), lifetime: {
    tokens: lifetime?.toString() ?? null,
    partial: lifetime === null || profileStale,
    provisionalTokens: tally(pending).tokens,
  } }
  const allDays = dates.map((date, index) => ({
    date, ...tally(providers.map((provider) => series[provider].days[index])),
  }))
  const allLifetime = tally(providers.map((provider) => series[provider].lifetime))
  series.all = {
    days: allDays, weeks: weeksFor(allDays), lifetime: {
      tokens: allLifetime.tokens, partial: allLifetime.partial,
      provisionalTokens: series.codex.lifetime.provisionalTokens,
    },
  }
  const officialDates = Array.from(profileDays.keys()).sort()
  return { timezone: 'UTC', cutover, asOf, startDate, series, coverage: {
    ledgerObservedAt: ledger?.observedAt ?? null,
    profileObservedAt: profile?.observedAt ?? null,
    profileStale,
    profileFirstDate: officialDates[0] ?? null,
    profileLastDate: officialDates.at(-1) ?? null,
    provisionalSources: sources.map(({ host, observedAt, status }) => ({
      host, observedAt, status: provisionalStale ? 'stale' : status,
    })),
  } }
}
