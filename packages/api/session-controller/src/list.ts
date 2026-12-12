/** Cold-safe Session list and search projection. */

import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { scheduler } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import type { Session, SessionHeader, SessionId, SessionOrigin } from '@deepseek-ai/dsh-session'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import { compareSessionRecords, SessionQueryError, type SessionRecord, type SessionSearchCursor } from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from './types.ts'
import type {
  SessionListMetadata, SessionProjectionHints, SessionSearchItem,
  SessionSearchValue, SessionSummary,
  SessionListRequest, SessionListValue,
} from './types.ts'

/** Resolved deployment limits for process-local list continuations. */
interface ListPagePolicy {
  readonly listPageSize: number
  readonly listInitialPerWorkspace: number
  readonly listSnapshotLimit: number
  readonly listSnapshotTtlMs: number
  readonly listDiscoveryCacheMs: number
}

interface ListCatalog {
  readonly records: readonly SessionRecord[]
  readonly expiresAt: number
  readonly cwd?: string
}

const SEARCH_PROVIDER_CALL_LIMIT = 100
const SESSION_SEARCH_QUERY_MAX_CHARS = 500
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

const imageLimitsSchema = z.object({
  maxImageBytes: z.number().int().positive(),
  maxImagesPerMessage: z.number().int().positive(),
  maxMessageImageBytes: z.number().int().positive(),
  maxImagePixels: z.number().int().positive(),
  maxImageDimension: z.number().int().positive(),
  mediaTypes: z.array(z.string()),
}) as unknown as z.ZodType<ImageAttachmentLimits>

/**
 * Return the longest prefix containing at most `maximum` Unicode code points.
 * @param value - source text.
 * @param maximum - maximum number of Unicode code points.
 * @returns the source text or its longest allowed prefix.
 */
export function truncateUnicodeCodePoints(value: string, maximum: number): string {
  let count = 0
  let end = 0
  for (const codePoint of value) {
    if (count === maximum) return value.slice(0, end)
    count++
    end += codePoint.length
  }
  return value
}

/** Owns list projection registration, bounded cold summaries, and authorized search. */
export class ApiSessionList {
  private readonly catalogs = new Map<string, ListCatalog>()
  private discovery: {
    readonly records: readonly SessionRecord[]
    readonly expiresAt: number
    readonly changedIds: Set<SessionId>
  } | undefined
  private pendingChanges: Set<SessionId> | undefined
  private changeSequence = 0
  private scan: { controller: AbortController; done: Promise<readonly SessionRecord[]> } | undefined
  private seed: Promise<void> | undefined

  /**
   * @param ctx - Host context carrying Session, query, persistence, and projection services.
   * @param workSliceMs - Resolved positive integral list-work budget in milliseconds.
   * @param pageSize - Maximum changed identities to retain for individual header reads.
   */
  constructor(private readonly ctx: Context, private readonly workSliceMs: number, private readonly pageSize: number) {
    const reset = (): void => {
      this.cancelScan()
      this.catalogs.clear()
      this.discovery = undefined
      this.pendingChanges = undefined
    }
    ctx.effect(() => reset, 'api-session.listCatalogs')
    const changed = (session: Session): void => {
      this.changeSequence++
      if (this.pendingChanges && !this.markChanged(this.pendingChanges, session.id)) {
        this.pendingChanges = undefined
        this.cancelScan()
      }
      const cached = this.discovery
      if (cached && !this.markChanged(cached.changedIds, session.id)) {
        this.discovery = undefined
      }
    }
    ctx.on('session/created', changed)
    ctx.on('session/disposed', changed)
    const bind = (sourceCtx: Context): void => {
      reset()
      sourceCtx.effect(() => reset, 'api-session.listDiscoverySource')
    }
    ctx.inject(['sessionQuery'], bind)
    ctx.inject(['sessionPersistence'], bind)
  }

  /**
   * Acquire projection readers before exposing dependent operations.
   * @returns when all required registrations are ready.
   */
  async initialize(): Promise<void> {
    await this.ctx.sessionProjections.register<'imageLimits', null>({
      key: 'imageLimits',
      stateSchema: z.null(),
      init: () => null,
      apply: state => state,
      wire: {
        viewSchema: imageLimitsSchema,
        view: () => this.ctx.attachments.imageLimits,
        summary: false,
      },
      stateVersion: 1,
    })
  }

  private markChanged(ids: Set<SessionId>, id: SessionId): boolean {
    if (ids.size >= this.pageSize && !ids.has(id)) return false
    ids.add(id)
    return true
  }

  private cancelScan(): void {
    this.scan?.controller.abort()
    this.scan = undefined
    this.seed = undefined
  }

  private sharedScan(cacheMs: number): NonNullable<ApiSessionList['scan']> {
    if (this.scan) return this.scan
    const controller = new AbortController()
    const done = this.readDiscovery(cacheMs, controller.signal).finally(() => {
      if (this.scan?.controller === controller) this.scan = undefined
    })
    this.scan = { controller, done }
    // Background refreshes may have no waiting caller.
    void done.catch((error: unknown) => {
      if (!controller.signal.aborted) this.ctx.logger.warn('Session catalog reconciliation failed', error)
    })
    return this.scan
  }

  private async waitFor<T>(read: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return read
    signal.throwIfAborted()
    const aborted = Promise.withResolvers<never>()
    const cancel = (): void => { aborted.reject(signal.reason) }
    signal.addEventListener('abort', cancel, { once: true })
    try { return await Promise.race([read, aborted.promise]) }
    finally { signal.removeEventListener('abort', cancel) }
  }

  /**
   * Restore indexed headers for first paint while one authoritative scan checks the source.
   * @param cacheMs - completed discovery lifetime, zero disables the startup read.
   */
  warmDiscovery(cacheMs: number): void {
    if (!cacheMs || this.scan) return
    const scan = this.sharedScan(cacheMs)
    const source = this.ctx.sessionQuery
    const changes = this.pendingChanges
    if (!changes) return
    const seed = source.readListIndex(scan.controller.signal).then((records) => {
      if (records && !this.discovery && this.scan === scan && this.pendingChanges === changes) {
        this.discovery = { records, expiresAt: -Infinity, changedIds: new Set(changes) }
      }
    }).catch((error: unknown) => {
      if (!scan.controller.signal.aborted) this.ctx.logger.warn('Session catalog index restore failed', error)
    }).finally(() => {
      if (this.seed === seed) this.seed = undefined
    })
    this.seed = seed
  }

  /**
   * Read recent workspace rows first, then bounded historical pages from the same ordering.
   * @param request - opt-in first page or process-local continuation cursor.
   * @param policy - resolved page size and snapshot retention limits.
   * @param signal - cancellation of catalog reads and page projection.
   * @returns one page and an optional continuation; cold Agents remain inactive.
   */
  async page(request: SessionListRequest, policy: ListPagePolicy, signal?: AbortSignal): Promise<SessionListValue> {
    signal?.throwIfAborted()
    const now = performance.now()
    for (const [key, catalog] of this.catalogs) {
      if (catalog.expiresAt <= now) this.catalogs.delete(key)
    }
    let token: string
    let catalog: ListCatalog
    let offset: number
    if (request.cursor !== undefined) {
      const parts = request.cursor.split(':')
      token = parts[0] ?? ''
      offset = Number(parts[1])
      const existing = this.catalogs.get(token)
      if (parts.length !== 2 || !/^[0-9]+$/.test(parts[1] ?? '')
        || !Number.isSafeInteger(offset) || offset < 0 || existing === undefined
        || offset >= existing.records.length) {
        throw new RemoteError('gateway/bad-request', 'session list cursor expired or invalid', {})
      }
      catalog = existing
      if (catalog.cwd !== request.cwd) {
        throw new RemoteError('gateway/bad-request', 'session list cursor belongs to another workspace', {})
      }
    } else {
      const records = await this.discover(policy.listDiscoveryCacheMs, request.fresh === true, signal)
      const ranked: Array<{ record: SessionRecord; updatedAt: number; priority: boolean }> = []
      let rank = this.rankingReader(request.cwd)
      let deadline = performance.now() + this.workSliceMs
      for (const record of records) {
        signal?.throwIfAborted()
        const row = rank(record)
        if (row === undefined) continue
        ranked.push(row)
        if (performance.now() >= deadline) {
          await scheduler.yield()
          rank = this.rankingReader(request.cwd)
          deadline = performance.now() + this.workSliceMs
        }
      }
      ranked.sort((left, right) => right.updatedAt - left.updatedAt
        || (left.record.header.id < right.record.header.id ? -1 : left.record.header.id > right.record.header.id ? 1 : 0))
      const initial: SessionRecord[] = []
      const older: SessionRecord[] = []
      const workspaceCounts = new Map<string | undefined, number>()
      for (const row of ranked) {
        const count = workspaceCounts.get(row.record.header.cwd) ?? 0
        if (row.priority || (row.record.header.origin !== 'subagent' && count < policy.listInitialPerWorkspace)) {
          initial.push(row.record)
          if (!row.priority) workspaceCounts.set(row.record.header.cwd, count + 1)
        } else older.push(row.record)
      }
      signal?.throwIfAborted()
      token = randomUUID()
      catalog = {
        records: [...initial, ...older], expiresAt: performance.now() + policy.listSnapshotTtlMs,
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      }
      offset = 0
      while (this.catalogs.size >= policy.listSnapshotLimit) {
        const first = this.catalogs.keys().next().value
        if (first === undefined) break
        this.catalogs.delete(first)
      }
      if (older.length > 0) this.catalogs.set(token, catalog)
      const page = await this.projectPage(catalog, token, offset,
        request.cwd === undefined ? initial.length : policy.listPageSize, signal)
      return request.cwd === undefined
        ? { ...page, workspaceHasMore: [...new Set(older.flatMap(row => row.header.cwd === undefined ? [] : [row.header.cwd]))] }
        : page
    }
    return this.projectPage(catalog, token, offset, policy.listPageSize, signal)
  }

  /** Bind lookups for one synchronous ranking slice; a yield may replace a service. */
  private rankingReader(cwd: string | undefined): (record: SessionRecord) =>
    { record: SessionRecord; updatedAt: number; priority: boolean } | undefined {
    const { remoteAccess, sessions, agents, sessionQuery } = this.ctx
    const projections = this.ctx.sessionProjections
    const allows = remoteAccess.allows.bind(remoteAccess)
    const getLive = sessions.get.bind(sessions)
    const getAgent = agents.get.bind(agents)
    const readLive = sessionQuery.getListMetadata.bind(sessionQuery)
    const readCold = projections.getProjectionsFromCache.bind(projections)
    return (record) => {
      const { header } = record
      if (cwd !== undefined && header.cwd !== cwd) return undefined
      if (!allows({ kind: 'session', id: header.id })) return undefined
      const live = getLive(header.id)
      if (live === undefined && header.cwd === undefined) return undefined
      const metadata = live === undefined
        ? readCold(header, ['sessionListMetadata'])?.values.sessionListMetadata
        : readLive(live)
      return {
        record, updatedAt: updatedAt(header, metadata),
        priority: getAgent(header.id)?.status === 'running',
      }
    }
  }

  private async projectPage(
    catalog: ListCatalog, token: string, offset: number, limit: number, signal?: AbortSignal,
  ): Promise<SessionListValue> {
    const selected = catalog.records.slice(offset, offset + limit)
    const items: SessionSummary[] = []
    let deadline = performance.now() + this.workSliceMs
    for (const record of selected) {
      const { header } = record
      signal?.throwIfAborted()
      if (!this.ctx.remoteAccess.allows({ kind: 'session', id: header.id })) continue
      const live = this.ctx.sessions.get(header.id)
      items.push(live === undefined ? this.summarizeCold(record) : this.summaryFor(live))
      if (performance.now() >= deadline) {
        await scheduler.yield()
        deadline = performance.now() + this.workSliceMs
      }
    }
    signal?.throwIfAborted()
    const next = offset + selected.length
    return { items, ...(next < catalog.records.length ? { nextCursor: `${token}:${String(next)}` } : {}) }
  }

  private async discover(cacheMs: number, fresh: boolean, signal?: AbortSignal): Promise<readonly SessionRecord[]> {
    signal?.throwIfAborted()
    if (cacheMs === 0) return this.readDiscovery(cacheMs, signal)
    if (!fresh && !this.discovery && this.seed) await this.waitFor(this.seed, signal)
    const source = this.ctx.sessionQuery
    const cached = this.discovery
    if (!fresh && cached !== undefined) {
      if (cached.expiresAt <= performance.now()) this.sharedScan(cacheMs)
      if (cached.changedIds.size === 0) return cached.records
      const ids = [...cached.changedIds]
      const sequence = this.changeSequence
      const changes: SessionRecord[] = []
      for (const id of ids) {
        if (!this.ctx.remoteAccess.allows({ kind: 'session', id })) return this.waitFor(this.sharedScan(cacheMs).done, signal)
        // A singleton filter reads one header; multi-id filters enumerate the query corpus.
        const [record] = await source.filterSessions([{ kind: 'id', values: [id] }], signal)
        signal?.throwIfAborted()
        if (record !== undefined) changes.push(record)
      }
      const replaced = new Set(ids)
      const records = cached.records.filter(record => !replaced.has(record.header.id)).concat(changes).sort(compareSessionRecords)
      if (cached === this.discovery && sequence === this.changeSequence) {
        this.discovery = { records, expiresAt: cached.expiresAt, changedIds: new Set() }
      }
      return records
    }
    return this.waitFor(this.sharedScan(cacheMs).done, signal)
  }

  private async readDiscovery(cacheMs: number, signal?: AbortSignal): Promise<readonly SessionRecord[]> {
    const changedIds = new Set<SessionId>()
    this.pendingChanges = changedIds
    try {
      const records = await this.ctx.sessionQuery.listSessions(signal, { saveListIndex: cacheMs > 0 })
      signal?.throwIfAborted()
      if (this.pendingChanges === changedIds) {
        const previous = this.discovery
        this.discovery = cacheMs === 0 ? undefined
          : { records, expiresAt: performance.now() + cacheMs, changedIds }
        if (previous) this.publishChanges(previous.records, records, changedIds)
      }
      return records
    } finally {
      if (this.pendingChanges === changedIds) this.pendingChanges = undefined
    }
  }

  private publishChanges(previous: readonly SessionRecord[], current: readonly SessionRecord[], changed: Set<SessionId>): void {
    const before = new Map(previous.map(record => [record.header.id, record]))
    for (const record of current) {
      const id = record.header.id
      const old = before.get(id)
      before.delete(id)
      if (changed.has(id) || (old && isDeepStrictEqual(old, record))) continue
      const live = this.ctx.sessions.get(id)
      if (!live && record.header.cwd === undefined) continue
      this.ctx.emit('api-session/added', live ? this.summaryFor(live) : this.summarizeCold(record))
    }
    for (const id of before.keys()) {
      if (!changed.has(id)) this.ctx.emit('api-session/removed', id, true)
    }
  }

  /**
   * Read authorized metadata for explicit identities without opening history.
   * @param sessionIds - identities requested by navigation or search.
   * @param signal - cancellation for catalog reads.
   * @returns matching visible summaries, omitting missing or inaccessible identities.
   */
  async selected(sessionIds: readonly SessionId[], signal?: AbortSignal): Promise<SessionSummary[]> {
    signal?.throwIfAborted()
    const requested = new Set(sessionIds.filter(id => this.ctx.remoteAccess.allows({ kind: 'session', id })))
    if (requested.size === 0) return []
    const cached = this.discovery
    const records = cached !== undefined && cached.expiresAt > performance.now()
      && ![...requested].some(id => cached.changedIds.has(id))
      && sessionIds.every(id => cached.records.some(record => record.header.id === id))
      ? cached.records : await this.ctx.sessionQuery.filterSessions([{ kind: 'id', values: [...requested] }], signal)
    const items: SessionSummary[] = []
    for (const record of records) {
      signal?.throwIfAborted()
      if (!requested.has(record.header.id)
        || !this.ctx.remoteAccess.allows({ kind: 'session', id: record.header.id })) continue
      const live = this.ctx.sessions.get(record.header.id)
      items.push(live === undefined ? this.summarizeCold(record) : this.summaryFor(live))
    }
    return items
  }

  /**
   * Build one current attached-Session summary.
   * Blankness and recency come from `sessionQuery.getListMetadata`; projection
   * hints carry every summary key computed through `snapshot`. The first call
   * for a Session computes these projections over its whole in-memory log, and
   * later calls advance them incrementally. The metadata read and the hint with
   * the same key come from one cell; the metadata read does not depend on any
   * other unit's view.
   * @param session - attached Session to summarize.
   * @returns current list metadata and available projections.
   */
  summaryFor(session: Session): SessionSummary {
    const metadata = this.ctx.sessionQuery.getListMetadata(session)
    const projections = this.projectionsFor(session.header, session)
    return {
      sessionId: session.id,
      updatedAt: updatedAt(session.header, metadata),
      agentAvailable: this.ctx.agents.get(session.id)?.session === session,
      formatStatus: 'current',
      running: this.ctx.agents.get(session.id)?.status === 'running',
      blank: metadata.blank,
      ...listFields(session.header),
      ...(projections === undefined ? {} : { projections }),
    }
  }

  /**
   * Read every visible attached and persisted Session without activating an Agent.
   * @param signal - optional cancellation for persistence reads and summary generation.
   * @returns visible Session summaries ordered by activity.
   */
  async list(signal?: AbortSignal): Promise<SessionSummary[]> {
    signal?.throwIfAborted()
    const records = await this.ctx.sessionQuery.listSessions(signal)
    signal?.throwIfAborted()
    const items: SessionSummary[] = []
    const cold: SessionRecord[] = []
    let yieldDeadline = performance.now() + this.workSliceMs
    for (const record of records) {
      signal?.throwIfAborted()
      const live = this.ctx.sessions.get(record.header.id)
      if (live !== undefined) {
        items.push(this.summaryFor(live))
      } else if (record.header.cwd !== undefined) {
        cold.push(record)
      }
      if (performance.now() >= yieldDeadline) {
        await scheduler.yield()
        signal?.throwIfAborted()
        yieldDeadline = performance.now() + this.workSliceMs
      }
    }
    for (const record of cold) {
      signal?.throwIfAborted()
      items.push(this.summarizeCold(record))
      if (performance.now() >= yieldDeadline) {
        await scheduler.yield()
        signal?.throwIfAborted()
        yieldDeadline = performance.now() + this.workSliceMs
      }
    }
    signal?.throwIfAborted()
    items.sort((left, right) => right.updatedAt - left.updatedAt)
    return items
  }

  private summarizeCold({ header, formatStatus }: SessionRecord): SessionSummary {
    const projections = this.projectionsFor(header, undefined)
    const metadata = projections?.values.sessionListMetadata
    return {
      sessionId: header.id,
      updatedAt: updatedAt(header, metadata),
      agentAvailable: false,
      ...(formatStatus === undefined ? {} : { formatStatus }),
      running: false,
      // A large, metadata-less, or inaccessible cache miss remains unknown and visible.
      blank: metadata?.blank ?? false,
      ...listFields(header),
      ...(projections === undefined ? {} : { projections }),
    }
  }

  /**
   * Search current visible message content without activating any matching Session.
   * @param query - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  async search(query: string, signal: AbortSignal): Promise<SessionSearchValue> {
    const normalizedQuery = normalizeSearchQuery(query)
    signal.throwIfAborted()
    const provider = this.ctx.get('sessionQuery')
    if (provider === undefined) {
      throw new RemoteError(
        'gateway/internal',
        'session search is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
        {},
      )
    }
    try {
      const visible = await provider.listSessions(signal)
      signal.throwIfAborted()
      // Subagent children and side conversations are not sidebar rows, so they take no result slot; a rewind child is one.
      const visibleIds = new Set(visible
        .filter(record => record.header.cwd !== undefined && record.header.origin !== 'subagent' && record.header.origin !== 'side')
        .map(record => record.header.id))
      if (visibleIds.size === 0) return { items: [], hasMore: false }
      const authorized: SessionSearchItem[] = []
      const acceptedIds = new Set<SessionId>()
      const seenCursors = new Set<SessionSearchCursor>()
      let cursor: SessionSearchCursor | undefined
      let providerCalls = 0
      let pageLimit = SESSION_SEARCH_RESULT_LIMIT
      while (authorized.length <= SESSION_SEARCH_RESULT_LIMIT) {
        signal.throwIfAborted()
        if (providerCalls >= SEARCH_PROVIDER_CALL_LIMIT) {
          throw new Error(`session search provider exceeded the ${SEARCH_PROVIDER_CALL_LIMIT}-call work budget`)
        }
        providerCalls++
        const requestedCursor = cursor
        const requestedLimit = pageLimit
        let page
        try {
          page = await provider.searchSessions({
            query: normalizedQuery,
            eventFilters: [
              { kind: 'type', values: ['user/message', 'assistant/message'] },
              { kind: 'surface', values: ['current'] },
            ],
            limit: requestedLimit,
            ...(requestedCursor === undefined ? {} : { cursor: requestedCursor }),
          }, { signal })
          signal.throwIfAborted()
        } catch (error: unknown) {
          signal.throwIfAborted()
          if (requestedCursor === undefined
            && error instanceof SessionQueryError
            && error.code === 'SESSION_QUERY_INVALID_LIMIT'
            && requestedLimit > 1) {
            pageLimit = Math.max(1, Math.floor(requestedLimit / 2))
            continue
          }
          if (requestedCursor !== undefined
            && error instanceof SessionQueryError
            && error.code === 'SESSION_QUERY_STALE_CURSOR') {
            authorized.length = 0
            acceptedIds.clear()
            seenCursors.clear()
            cursor = undefined
            continue
          }
          throw error
        }
        if (page.items.length > requestedLimit) {
          throw new Error(`session search provider returned ${String(page.items.length)} items; maximum is ${String(requestedLimit)}`)
        }
        for (const hit of page.items) {
          if (authorized.length > SESSION_SEARCH_RESULT_LIMIT) continue
          if (!visibleIds.has(hit.header.id)
            || hit.bestMatch.sessionId !== hit.header.id
            || hit.bestMatch.surface !== 'current'
            || !MESSAGE_TYPES.has(hit.bestMatch.type)
            || acceptedIds.has(hit.header.id)) continue
          acceptedIds.add(hit.header.id)
          authorized.push({
            sessionId: hit.header.id,
            snippet: truncateUnicodeCodePoints(hit.bestMatch.snippet, SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS),
          })
        }
        if (page.nextCursor !== undefined) {
          if (seenCursors.has(page.nextCursor)) {
            throw new Error('session search provider repeated a continuation cursor')
          }
          seenCursors.add(page.nextCursor)
        }
        if (authorized.length > SESSION_SEARCH_RESULT_LIMIT || page.nextCursor === undefined) break
        cursor = page.nextCursor
      }
      return {
        items: authorized.slice(0, SESSION_SEARCH_RESULT_LIMIT),
        hasMore: authorized.length > SESSION_SEARCH_RESULT_LIMIT,
      }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED') {
        throw new RemoteError('gateway/cancelled', 'session search was aborted', {})
      }
      throw new RemoteError('gateway/internal', `session search failed: ${String(error)}`, {})
    }
  }

  private projectionsFor(
    header: SessionHeader,
    session: Session | undefined,
  ): SessionProjectionHints | undefined {
    try {
      // The registry derives the summary key set from its registrations and
      // hands back one stable set until the key table changes; both faces below
      // serve only those keys, so a list row cannot carry a unit that declares
      // itself summary-excluded.
      const keys = this.ctx.sessionProjections.summaryKeys()
      if (session !== undefined) {
        // The live registry computes the block for this Session: its watermark
        // shares the sequence space of the Session's baselines and frames.
        const snapshot = this.ctx.sessionProjections.getProjections(session, keys)
        // A unit stopped by a failed transition drops the column as its own fold did.
        if ('error' in snapshot) throw snapshot.error
        return hintsOf('sequenced', snapshot)
      }
      // A cold row reads the persisted states by header alone; they serve
      // seeded and unseeded lifecycles alike because a listing never seeds a
      // fold. The watermark is the stored record's own. A record written under
      // an earlier Session format still lends its title.
      const projections = this.ctx.sessionProjections
      return hintsOf('cached', projections.getProjectionsFromCache(header, keys)
        ?? projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true }))
    } catch (error) {
      this.ctx.logger.warn(
        `api-session.list: projection column for "${header.id}" failed; serving the row without it: ${String(error)}`,
      )
      return undefined
    }
  }
}

/**
 * Wrap one summary projection block as Session-list hints of the named sequence space.
 * The block is the summary key set's values, not every value the source holds.
 * @param kind - which sequence space the block's watermark belongs to.
 * @param block - the block, or `undefined` when no source served one.
 * @returns the hints, or `undefined` when the block is absent or carries no value.
 */
function hintsOf(
  kind: SessionProjectionHints['kind'],
  block: ProjectionSnapshot | undefined,
): SessionProjectionHints | undefined {
  if (block === undefined || Object.keys(block.values).length === 0) return undefined
  // Listing hints contain every summary wire value the source holds; cached
  // hints remain partial because missing cache rows are never folded here.
  return { kind, asOfSeq: block.asOfSeq, values: block.values }
}

function normalizeSearchQuery(query: string): string {
  const normalized = query.trim()
  if (normalized.length === 0) {
    throw new RemoteError('gateway/bad-request', 'session search query must not be empty', {})
  }
  if (normalized.length > SESSION_SEARCH_QUERY_MAX_CHARS) {
    throw new RemoteError(
      'gateway/bad-request',
      `session search query must contain at most ${SESSION_SEARCH_QUERY_MAX_CHARS} UTF-16 code units`,
      {},
    )
  }
  if (normalized.includes('\0')) {
    throw new RemoteError('gateway/bad-request', 'session search query must not contain NUL', {})
  }
  return normalized
}

function updatedAt(header: SessionHeader, metadata: SessionListMetadata | undefined): number {
  return Math.max(header.createdAt, metadata?.lastPromptAt ?? 0, metadata?.lastActivityAt ?? 0)
}

function listFields(header: SessionHeader): {
  readonly parentSessionId?: SessionId
  readonly origin?: SessionOrigin
  readonly cwd?: string
} {
  return {
    ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
  }
}
