import { createHash, randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { CodingNsCliModelCatalog } from '../../shared/contracts/cli-adapter.js'
import { ANTIGRAVITY_CATALOG, CODEX_CATALOG } from './model-catalog.js'

type SubscriptionAdapter = 'codex' | 'antigravity'
const maxSnapshotAgeMs = 24 * 60 * 60_000
const snapshotSchema = z.object({
  fingerprint: z.string(),
  capturedAt: z.number(),
  groups: z.array(z.object({
    id: z.string(),
    name: z.string(),
    models: z.array(z.object({
      id: z.string(),
      name: z.string(),
      efforts: z.array(z.string()),
      effortLabels: z.record(z.string(), z.string()).optional(),
    })),
  })),
  currentModel: z.string().nullable(),
  currentEffort: z.string().nullable(),
})

/** Inspect file identities only. Never read or retain credential contents. */
export function modelCatalogFileIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join(':')
  } catch {
    return undefined
  }
}

function profileCatalogDirectory(): string {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  // Desktop and Web hosts run in their respective profile directories. An isolated
  // host or another explicit profile must never inherit the daily host's list.
  const scope = createHash('sha256').update(JSON.stringify([
    process.cwd(),
    process.env.CODINGNS4DSH_PROFILE_NAME,
    process.env.DSH_PROFILE,
    process.env.DSH_PROFILE_NAME,
  ])).digest('hex').slice(0, 24)
  return join(home, 'codingns-model-catalog', scope)
}

export function subscriptionFallbackCatalog(id: SubscriptionAdapter): CodingNsCliModelCatalog {
  if (id === 'antigravity') return ANTIGRAVITY_CATALOG
  return {
    ...CODEX_CATALOG,
    groups: CODEX_CATALOG.groups.map(group => ({
      ...group, models: group.models.filter(model => model.id === 'provider-default'),
    })),
    fallback: true,
  }
}

/** Present the last usable list immediately, then replace it using the registry's normal lookup. */
export function createSubscriptionModelCatalog(options: {
  readonly load: (id: SubscriptionAdapter) => Promise<CodingNsCliModelCatalog>
  readonly fingerprint: (id: SubscriptionAdapter) => string | undefined
  readonly directory?: string
  readonly signal?: AbortSignal
}) {
  const directory = options.directory ?? profileCatalogDirectory()
  // A short-lived otherwise-fallback result bridges the base and follow-up RPCs
  // if a probe finishes before the second request gets to the Host.
  const saved = new Map<SubscriptionAdapter, CodingNsCliModelCatalog>()
  const generations = new Map<SubscriptionAdapter, number>()
  const probes = new Map<SubscriptionAdapter, {
    fingerprint: string | undefined
    result: Promise<CodingNsCliModelCatalog>
    retryAt: number
  }>()

  async function readSnapshot(id: SubscriptionAdapter, fingerprint: string): Promise<CodingNsCliModelCatalog | undefined> {
    try {
      const snapshot = snapshotSchema.safeParse(JSON.parse(await readFile(join(directory, id + '.json'), 'utf8')))
      if (!snapshot.success || snapshot.data.fingerprint !== fingerprint) return undefined
      const { capturedAt, groups, currentModel, currentEffort } = snapshot.data
      if (capturedAt > Date.now() || Date.now() - capturedAt > maxSnapshotAgeMs || !groups.some(group => group.models.length > 0)) return undefined
      return {
        groups: groups.map(group => ({
          ...group,
          models: group.models.map(({ effortLabels, ...model }) => ({
            ...model, ...(effortLabels === undefined ? {} : { effortLabels }),
          })),
        })),
        currentModel,
        currentEffort,
      }
    } catch {
      return undefined
    }
  }

  async function writeSnapshot(id: SubscriptionAdapter, fingerprint: string, catalog: CodingNsCliModelCatalog, generation: number) {
    const serialized = snapshotSchema.safeParse({ ...catalog, fingerprint, capturedAt: Date.now() })
    if (!serialized.success) return
    const path = join(directory, id + '.json')
    const temporary = path + '.' + randomUUID()
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeFile(temporary, JSON.stringify(serialized.data), { mode: 0o600, flag: 'wx' })
      if (!options.signal?.aborted && options.fingerprint(id) === fingerprint && (generations.get(id) ?? 0) === generation) {
        await rename(temporary, path)
      }
    } catch {
      // A cache write failure must never turn a live model result into an error.
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined)
    }
  }

  function refresh(id: SubscriptionAdapter, fingerprint: string | undefined): Promise<CodingNsCliModelCatalog> {
    const existing = probes.get(id)
    if (existing !== undefined && existing.fingerprint === fingerprint && Date.now() < existing.retryAt) return existing.result
    const generation = generations.get(id) ?? 0
    const pending = { fingerprint, retryAt: Infinity, result: options.load(id) }
    probes.set(id, pending)
    pending.result = pending.result.then(async catalog => {
      const current = options.fingerprint(id)
      if (current !== fingerprint) return refresh(id, current)
      if (probes.get(id) !== pending) return refresh(id, current)
      if (!catalog.fallback && catalog.groups.some(group => group.models.length > 0)) {
        if (fingerprint !== undefined && saved.get(id) !== catalog) {
          saved.set(id, catalog)
          await writeSnapshot(id, fingerprint, catalog, generation)
          if (probes.get(id) !== pending || options.fingerprint(id) !== fingerprint) return refresh(id, options.fingerprint(id))
        }
        probes.delete(id)
      } else {
        // Never treat a rejected login, missing CLI or explicit logout as a transport failure.
        // The preview has no account/entitlement flags. Re-read it here to check age and
        // ownership again after a potentially long CLI timeout. Do not extend its lifetime.
        if (catalog.fallback && catalog.nativeCatalogState === 'timeout' && fingerprint !== undefined) {
          const snapshot = await readSnapshot(id, fingerprint)
          if (options.signal?.aborted) return subscriptionFallbackCatalog(id)
          if (probes.get(id) !== pending || options.fingerprint(id) !== fingerprint ||
              (generations.get(id) ?? 0) !== generation) return refresh(id, options.fingerprint(id))
          if (snapshot !== undefined) {
            pending.retryAt = Date.now() + 5_000
            return { ...snapshot, fallback: true, nativeCatalogState: 'cached' as const }
          }
        }
        pending.retryAt = Date.now() + 5_000
      }
      return catalog
    }, error => {
      pending.retryAt = Date.now() + 5_000
      throw error
    })
    return pending.result
  }

  return {
    async read(id: SubscriptionAdapter, preview: boolean): Promise<CodingNsCliModelCatalog> {
      const fingerprint = options.fingerprint(id)
      const live = refresh(id, fingerprint)
      if (!preview) return live
      return Promise.race([
        live.catch(() => ({ ...subscriptionFallbackCatalog(id), nativeRefreshPending: true })),
        (fingerprint === undefined ? Promise.resolve(undefined) : readSnapshot(id, fingerprint)).then(snapshot => {
          if (options.fingerprint(id) !== fingerprint) return this.read(id, preview)
          return { ...(snapshot ?? subscriptionFallbackCatalog(id)), nativeRefreshPending: true }
        }),
      ])
    },
    invalidate(id?: string) {
      // A manual redetection must not offer a list from the previous binary.
      const adapters: SubscriptionAdapter[] = id === undefined ? ['antigravity', 'codex'] : id === 'antigravity' || id === 'codex' ? [id] : []
      return Promise.all(adapters.map(id => {
        probes.delete(id)
        saved.delete(id)
        generations.set(id, (generations.get(id) ?? 0) + 1)
        return rm(join(directory, id + '.json'), { force: true }).catch(() => undefined)
      }))
    },
  }
}
