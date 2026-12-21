// A banner change triggers functional checks, never a bypass of the normal account
// and per-record ownership checks. Only the read-only transport is used here.
export function candidateVersion(platform, banner) {
  if (!['linux','darwin'].includes(platform)) return
  const match = /^codex-cli (0\.(\d{3})\.\d+(?:-(?:alpha|beta|rc)\.\d+(?:\.\d+)?)?)$/u.exec(banner)
  if (match && Number(match[2]) >= 178) return match[1]
}

export async function checkHistory(source, { samples = 1, requireRecord = false } = {}) {
  const identity = await source.identity()
  if (!identity?.accountScope || !identity.storeId || identity.vendor !== 'codex') throw Error('Codex identity contract')
  const result = { active: 0, archived: 0, inspected: 0, rejected: 0, resumable: 0 }
  for (const task of ['active', 'archived']) {
    const page = await source.listPage(task)
    if (!Array.isArray(page.records)) throw Error('Codex list contract')
    result[task] = page.records.length
    if (task === 'archived') continue
    for (const entry of page.records) {
      if (result.inspected === samples) break
      if (!entry.cwd || entry.accountScope !== identity.accountScope || entry.restriction || entry.kind === 'subAgent') continue
      const { items: turns } = await source.readPage(entry, { kind: 'turns', limit: 1 })
      if (!Array.isArray(turns)) throw Error('Codex turns contract')
      if (turns.length) {
        if (typeof turns[0].id !== 'string') throw Error('Codex turn identity')
        const page = await source.readPage(entry, { kind: 'items', turnId: turns[0].id, limit: 1 })
        if (!Array.isArray(page.items)) throw Error('Codex items contract')
      }
      const wrong = await source.verifyContinuation({ ...entry, accountScope: 'different-scope' })
      if (wrong?.mode !== 'unavailable') throw Error('Codex scope contract')
      result.rejected++
      const verified = await source.verifyContinuation(entry)
      if (!['readonly','continue'].includes(verified?.mode)) throw Error('Codex continuation contract')
      if (verified.mode === 'continue') result.resumable++
      result.inspected++
    }
  }
  const after = await source.identity()
  if ((requireRecord && !result.inspected) || after.accountScope !== identity.accountScope || after.storeId !== identity.storeId)
    throw Error('Codex identity changed or missing test record')
  return result
}
