/** Host catalog, durable projection caches, and explicitly retained Client instances. */

import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import { SessionSeq, type SessionId, type SessionSeqCursor } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap, SessionProjectionViewValues } from '@deepseek-ai/dsh-session-projection/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {
  SessionControlBaseline,
  SessionControlFrame,
  SessionProjectionHints,
  SessionRenameValue,
  SessionSummary,
} from '../../types.ts'
import { mergeOrderedBaseline } from '../ordered-baseline.ts'
import { isRemoteFailure } from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/types'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { RemoteError, type RemoteFailure, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionListEntry, TitledSessionSummary } from './lineage.ts'
import { flattenLineage } from './lineage.ts'
// Type-only merge edge: the title domain's client-namespace outlet declares
// the 'title' projection key this manager projects into list rows (and any
// useProjection('title') consumer reads). Zero value imports by construction.
import type {} from '@deepseek-ai/dsh-session-title/client'
import { Notifier } from './notifier.ts'
import { ProjectionValueStore } from './projection-store.ts'
import { Session } from './session.ts'
import type { SessionRemotes } from './remotes.ts'
import type { SessionTarget } from '../contract/sessions.ts'

function sessionSeqCursor(value: number): SessionSeqCursor {
  return value === -1 ? -1 : SessionSeq(value)
}

/**
 * List arrival lifecycle, orthogonal to the pull-activity `state` axis:
 * `pending` (no successful pull yet — an empty items array means "nothing
 * arrived", not "nothing exists") → `ready` (at least one pull landed).
 * Monotone: `ready` never steps back — later pull failures and reconnect
 * re-pulls ride the `state`/`error` axis, which is where failure is modeled
 * (no `error` phase here; that would duplicate `state`).
 */
export type SessionListPhase = 'pending' | 'ready'

/** Request-local content hit returned to sidebar search consumers. */
export interface SessionSearchResultItem {
  sessionId: SessionId
  snippet: string
}

/** Immutable session-list snapshot for useSessionList. */
export interface SessionListSnapshot {
  items: readonly SessionListEntry[]
  state: 'idle' | 'loading' | 'error'
  /** Arrival lifecycle (see {@link SessionListPhase}); `state` stays the pull-activity axis. */
  phase: SessionListPhase
  /** False while older catalog pages have not arrived. */
  complete: boolean
  /** Independent historical page availability and activity, keyed by workspace directory. */
  workspacePages: Readonly<Record<string, WorkspaceSessionPage>>
  error: RemoteFailure | null
  projectionsBySession: Readonly<Record<SessionId, SessionProjectionSnapshot>>

}

/** Historical paging state for one workspace directory. */
export interface WorkspaceSessionPage {
  readonly complete: boolean
  readonly state: 'idle' | 'loading' | 'error'
}

/** Shared projection values and the lifecycle of their explicit baseline read. */
/**
 * Every projection value the store currently holds, with the summary mark
 * stripped, and the lifecycle of its explicit baseline read. On-demand keys appear
 * after a keyed subscription loads their values. This differs from a list row's summary (see
 * `SessionListEntry.projectionValues`).
 */
export interface SessionProjectionSnapshot {
  readonly values: Readonly<Partial<SessionProjectionViewValues>>
  readonly state: 'idle' | 'loading' | 'ready' | 'migration-required' | 'error'
  readonly error: RemoteFailure | null
}

interface ProjectionInflight {
  readonly promise: Promise<void>
  readonly controller: AbortController
}

type ProjectionLoad = Omit<SessionProjectionSnapshot, 'values'>

type SessionListMutation =
  | { kind: 'upsert' | 'placeholder'; summary: SessionSummary }
  | { kind: 'remove'; sessionId: SessionId }
  | { kind: 'status'; sessionId: SessionId; running: boolean; agentAvailable: boolean }
  | { kind: 'activity'; sessionId: SessionId; updatedAt: number }
  /** Local first-send flip: the sender clears blank without waiting for a host frame. */
  | { kind: 'engaged'; sessionId: SessionId }

interface ListContinuation {
  cursor: string
  readonly established: SessionSummary[]
  readonly received: Map<SessionId, SessionSummary>
  readonly seenCursors: Set<string>
  readonly mutations: SessionListMutation[]
}

/** Instance cluster + frame entry + the session list. */
export class SessionManager {
  private readonly sessions = new Map<SessionId, Session>()
  /** In-flight Session disposals remain here after instances leave `sessions`, so manager disposal can await quiescence. */
  private readonly sessionDisposals = new Set<Promise<void>>()
  /**
   * Accepted/running presentation must survive a later empty-history list
   * response. Host-asserted running is recorded even before a row, instance, or
   * address holds the identity — the listing that would hold it may not have
   * landed yet — while the client-local acceptance callback requires a current
   * holder, because it can arrive from a replaced or already-dropped Session.
   */
  private readonly engagedSessions = new Set<SessionId>()
  private disposed = false
  /** Per-session projection value stores, retained independently of instance arrival (the
   *  title-snapshot precedent, generalized): push frames land here whether or not the Session
   *  is instantiated (list rows read the 'title' key), and an instantiated Session adopts the
   *  same store so history-baseline seeding and frames converge on one row set. */
  private readonly projectionStores = new Map<SessionId, ProjectionValueStore>()
  /** Previously displayed titles awaiting this generation's observation of each row. */
  private reconnectingTitles = new Map<SessionId, string>()
  private summaries: SessionSummary[] = []
  private listState: 'idle' | 'loading' | 'error' = 'idle'
  /** Arrival phase; the pending → ready edge fires on the first successful pull (see SessionListPhase). */
  private listPhase: SessionListPhase = 'pending'
  private listComplete = false
  private listError: RemoteFailure | null = null
  private listInflight: Promise<void> | null = null
  private listInflightFresh = false
  private listContinuation: ListContinuation | null = null
  private workspacePages: Record<string, WorkspaceSessionPage> = {}
  private readonly workspaceCursors = new Map<string, string>()
  private readonly workspaceReads = new Map<string, {
    readonly promise: Promise<void>
    readonly controller: AbortController
    readonly mutations: SessionListMutation[]
  }>()
  private readonly catalogLookups = new Map<SessionId, {
    readonly promise: Promise<boolean>
    readonly controller: AbortController
  }>()
  /** Active list request's mutation log; its identity also fences completion after reconnect. */
  private listMutations: SessionListMutation[] | null = null
  private readonly addresses = new Map<SessionId, SubagentAddress>()
  private readonly projectionLoads = new Map<SessionId, ProjectionLoad>()
  private readonly projectionInflight = new Map<SessionId, ProjectionInflight>()


  private listSnapshotCache: SessionListSnapshot
  /** Entry-identity cache (reference stability): list rebuilds reuse the previous entry
   *  object when every field matches — wire refreshes mint all-new summary objects, so identity
   *  must be recovered by value or every SessionListItem memo misses on every refresh. */
  private entryCache = new Map<SessionId, SessionListEntry>()
  private itemsCache: readonly SessionListEntry[] = []
  private readonly notifier = new Notifier(() => {
    this.listSnapshotCache = this.buildListSnapshot()
  })

  /** @param remote - generated Remote namespaces used by catalog and history readers. */
  constructor(private readonly remote: SessionRemotes) {
    this.listSnapshotCache = this.buildListSnapshot()
  }

  /**
   * Resolve an acquisition target without materializing a Session.
   * @param target - known identity or durable direct-parent address.
   * @returns the resolved identity with its explicit or catalog-derived history route installed.
   */
  resolveTarget(target: SessionTarget): SessionId {
    const id = typeof target === 'string' ? target : target.childSessionId
    const address = typeof target === 'string' ? this.subagentAddress(id) : target
    if (typeof target === 'string'
      && !this.sessions.has(id)
      && !this.summaries.some(summary => summary.sessionId === id)
      && address === undefined) {
      throw new Error(`sessions.retain: unknown session ${id}`)
    }
    if (address !== undefined) this.addresses.set(id, address)
    this.sessions.get(id)?.configureSubagent(address)
    return id
  }

  /**
   * Resolve an address for breadcrumb navigation without retaining transport authority.
   * @param sessionId - possible child id in received Session metadata.
   * @returns A retained address, then a catalog address, then an unknown-mode address
   *   from a listed subagent header; undefined without that evidence.
   */
  subagentAddress(sessionId: SessionId): SubagentAddress | undefined {
    const retained = this.addresses.get(sessionId)
    if (retained !== undefined) return retained
    for (const parentSessionId of this.projectionStores.keys()) {
      const child = this.projectionStores.get(parentSessionId)?.values().subagentCatalog
        ?.find(entry => entry.id === sessionId)
      if (child !== undefined && child.mode !== 'external') {
        return {
          parentSessionId,
          childSessionId: sessionId,
          mode: child.mode,
        }
      }
    }
    const summary = this.summaries.find(summary => summary.sessionId === sessionId)
    if (summary?.origin !== 'subagent' || summary.parentSessionId === undefined) return undefined
    return {
      parentSessionId: summary.parentSessionId,
      childSessionId: sessionId,
      mode: 'unknown',
    }
  }

  // ---- Instance management ----

  /**
   * Withdraw an exact Client instance before running its teardown callbacks.
   * @param sessionId - identity to withdraw.
   * @param expected - instance being released; a replacement is left untouched.
   * @returns completion of the detached instance's stream teardown.
   */
  drop(sessionId: SessionId, expected: Session): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session !== expected) return Promise.resolve()
    this.sessions.delete(sessionId)
    if (session.getSnapshot().removed) this.discardRemovedProjections(sessionId)
    this.addresses.delete(sessionId)
    this.pruneEngagement(sessionId, this.retainedIds(this.summaries))
    return this.startSessionDisposal(session)
  }

  /**
   * Stop catalog requests and dispose every resident Session.
   * @returns once catalog requests and every Session stream have stopped.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.reconnectingTitles.clear()
    for (const store of this.projectionStores.values()) store.clear()
    const workspaceReads = this.resetWorkspacePages()
    this.listMutations = null
    this.listContinuation = null
    this.listInflight = null
    this.engagedSessions.clear()
    const lookups = [...this.catalogLookups.values()]
    for (const { controller } of lookups) controller.abort()
    this.catalogLookups.clear()
    await Promise.allSettled([...workspaceReads, ...lookups.map(read => read.promise)])
    const reads = [...this.projectionInflight.values()]
    for (const { controller } of reads) controller.abort()
    this.projectionInflight.clear()
    await Promise.all(reads.map(read => read.promise))
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.addresses.clear()
    for (const session of sessions) void this.startSessionDisposal(session)
    await this.drainSessionDisposals()
  }

  private startSessionDisposal(session: Session): Promise<void> {
    const disposal = session.dispose()
    this.sessionDisposals.add(disposal)
    void disposal.then(
      () => { this.sessionDisposals.delete(disposal) },
      () => { this.sessionDisposals.delete(disposal) },
    )
    return disposal
  }

  private async drainSessionDisposals(): Promise<void> {
    while (this.sessionDisposals.size > 0) {
      await Promise.allSettled([...this.sessionDisposals])
    }
  }

  /**
   * Lazy build: return the existing instance or construct one (no auto-open —
   * the reference allocator opens history after binding the scope).
   * New instances reconcile retained metadata before returning.
   * @param sessionId - the session to get.
   * @returns the resident instance.
   */
  get(sessionId: SessionId): Session {
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = this.createSession(sessionId)
      this.sessions.set(sessionId, session)
      // Sync the running and blank bits from the list snapshot into the new
      // instance (consistency when the list precedes open).
      const summary = this.summaries.find(s => s.sessionId === sessionId)
      if (summary !== undefined) {
        session.handleBlank(this.effectiveBlank(summary))
        session.handleRunning(summary.running)
      } else {
        const address = this.addresses.get(sessionId)
        const child = address === undefined ? undefined : this.projectionStores.get(address.parentSessionId)?.values().subagentCatalog
          ?.find(entry => entry.id === sessionId)
        if (child !== undefined && child.mode !== 'external') {
          // A catalogued child exists only after its delegated session has
          // durable history, even though child rows do not carry `blank`.
          session.handleBlank(false)
          session.handleRunning(false)
        } else {
          // Retained metadata may have notified before this Session existed.
          session.handleBlank(true)
        }
      }
    }
    return session
  }

  private createSession(sessionId: SessionId): Session {
    const address = this.addresses.get(sessionId)
    return new Session(sessionId, this.remote, {
      ...(address === undefined ? {} : { address }),
      // The sender's local first-send flip mirrors into the list row so the
      // session surfaces (lists filter on blank) before any host frame lands.
      onEngaged: (engaged) => {
        if (this.disposed || !this.retainedIds(this.summaries).has(engaged.sessionId)) return
        // An identity already on the ledger needs no second row mutation.
        if (!this.engagedSessions.has(engaged.sessionId)) {
          this.engagedSessions.add(engaged.sessionId)
          this.recordMutation({ kind: 'engaged', sessionId: engaged.sessionId })
        }
        this.sessions.get(engaged.sessionId)?.handleBlank(false)
      },
      projections: this.projectionStore(sessionId),
    })
  }

  private effectiveBlank(summary: SessionSummary): boolean {
    return summary.blank && !this.engagedSessions.has(summary.sessionId)
  }

  /**
   * Identities an engagement may still belong to: the given list rows, resident
   * Session instances, and retained child addresses.
   * @param summaries - list rows of the caller's snapshot.
   * @returns the retained identity set.
   */
  private retainedIds(summaries: readonly SessionSummary[]): Set<SessionId> {
    const retained = new Set(summaries.map(summary => summary.sessionId))
    for (const sessionId of this.sessions.keys()) retained.add(sessionId)
    for (const sessionId of this.addresses.keys()) retained.add(sessionId)
    return retained
  }

  /**
   * Forget one engagement that no retained identity holds.
   * @param sessionId - identity whose engagement may be dropped.
   * @param retained - identities from {@link retainedIds} for the caller's snapshot.
   */
  private pruneEngagement(sessionId: SessionId, retained: ReadonlySet<SessionId>): void {
    if (!retained.has(sessionId)) this.engagedSessions.delete(sessionId)
  }

  /** Resident per-session projection store (create-on-demand; outlives instantiation). */
  private projectionStore(sessionId: SessionId): ProjectionValueStore {
    let store = this.projectionStores.get(sessionId)
    if (store === undefined) {
      store = new ProjectionValueStore(async (key, signal) => {
        const result = await this.remote.session.projections({ sessionId, keys: [key] }, signal)
        if (!result.ok) throw result.error
        return result.value
      })
      const projections = store
      store.subscribeAny(() => {
        if (projections.get('title') !== undefined) this.reconnectingTitles.delete(sessionId)
        // Newer history or control metadata corrects a resident Session's stale list hint.
        if (projections.values().sessionListMetadata?.blank === false) {
          this.sessions.get(sessionId)?.handleBlank(false)
        }
        this.notifier.markDirty()
      })
      this.projectionStores.set(sessionId, store)
    }
    return store
  }

  /**
   * Read projections without starting migration; retry failed or migration-deferred reads.
   * @param sessionId - Session to inspect without opening its conversation.
   * @returns completion of the current or newly started read.
   */
  refreshProjections(sessionId: SessionId): Promise<void> {
    const existing = this.projectionInflight.get(sessionId)
    if (existing !== undefined) return existing.promise
    if (this.projectionLoads.get(sessionId)?.state === 'ready') return Promise.resolve()
    const controller = new AbortController()
    const store = this.projectionStore(sessionId)
    const initialValues = store.values()
    this.projectionLoads.set(sessionId, { state: 'loading', error: null })
    this.notifier.markDirty()
    const operation = (async () => {
      try {
        const result = await this.remote.session.projections({ sessionId, compactProjections: true }, controller.signal)
        if (controller.signal.aborted) return
        if (result.ok) {
          const value = result.value
          if (value !== null) {
            switch (value.kind) {
              case 'sequenced':
                store.seed({ ...value, asOfSeq: sessionSeqCursor(value.asOfSeq) })
                break
              case 'migration-required':
                store.defer(value.deferredKeys ?? [], null)
                store.applyCached(value.values)
                break
              default:
                assertNever(value, 'session projections result')
            }
          } else if (store.values() === initialValues) {
            // A later frame proves existence independently of an earlier missing read.
            store.clear()
          }
          this.projectionLoads.set(sessionId, {
            state: value?.kind === 'migration-required' ? 'migration-required' : 'ready',
            error: null,
          })
        } else {
          this.projectionLoads.set(sessionId, { state: 'error', error: result.error })
        }
      } catch (error: unknown) {
        if (controller.signal.aborted) return
        if (!isRemoteFailure(error)) throw error
        this.projectionLoads.set(sessionId, { state: 'error', error })
      } finally {
        if (!controller.signal.aborted) {
          this.projectionInflight.delete(sessionId)
          this.notifier.markDirty()
        }
      }
    })()
    this.projectionInflight.set(sessionId, { promise: operation, controller })
    return operation
  }

  // ---- List API ----

  /**
   * Refresh recent rows without requesting historical continuations.
   * @param fresh - bypass Host header discovery reuse for an explicit refresh.
   * @returns completion of the shared first-page read.
   */
  refreshList(fresh = false): Promise<void> {
    if (this.listInflight !== null) {
      if (fresh && !this.listInflightFresh) {
        return this.listInflight.then(() => this.disposed ? undefined : this.refreshList(true))
      }
      return this.listInflight
    }
    void this.resetWorkspacePages()
    this.listContinuation = null
    return this.readListPage(undefined, fresh)
  }

  /**
   * Read one historical page, optionally restricted to one workspace.
   * @param cwd - exact workspace directory; omitted for complete-catalog consumers.
   * @returns completion of the shared page read.
   */
  loadMore(cwd?: string): Promise<void> {
    if (cwd !== undefined) return this.readWorkspacePage(cwd)
    if (this.listInflight !== null) return this.listInflight
    if (this.listContinuation === null) return this.listError === null ? Promise.resolve() : this.refreshList()
    if (this.listError?.code === 'gateway/bad-request') {
      return this.refreshList().then(() => this.loadMore())
    }
    return this.readListPage(this.listContinuation)
  }

  private resetWorkspacePages(): Promise<void>[] {
    const reads = [...this.workspaceReads.values()]
    for (const read of reads) read.controller.abort()
    this.workspaceReads.clear()
    this.workspaceCursors.clear()
    this.workspacePages = {}
    return reads.map(read => read.promise)
  }

  private readWorkspacePage(cwd: string): Promise<void> {
    const existing = this.workspaceReads.get(cwd)
    if (existing !== undefined) return existing.promise
    if (this.disposed || this.workspacePages[cwd]?.complete !== false) return Promise.resolve()
    const controller = new AbortController()
    const mutations: SessionListMutation[] = []
    this.workspacePages = { ...this.workspacePages, [cwd]: { complete: false, state: 'loading' } }
    this.notifier.markDirty()
    const promise = (async () => {
      try {
        let cursor = this.workspaceCursors.get(cwd)
        let result = await this.remote.session.list({ paged: true, cwd, ...(cursor === undefined ? {} : { cursor }) }, controller.signal)
        if (!result.ok && result.error.code === 'gateway/bad-request' && cursor !== undefined && !controller.signal.aborted) {
          cursor = undefined
          result = await this.remote.session.list({ paged: true, cwd }, controller.signal)
        }
        if (controller.signal.aborted || this.disposed) return
        if (!result.ok) throw result.error
        if (result.value.nextCursor !== undefined && result.value.nextCursor === cursor) {
          throw new RemoteError('gateway/internal', 'workspace session cursor did not advance', {})
        }
        this.workspaceReads.delete(cwd)
        const rows = mutations.reduce(applyMutation, [...result.value.items])
        for (const summary of rows) {
          this.mergeSummary(summary)
          this.acceptCatalogProjections(summary)
        }
        if (result.value.nextCursor === undefined) this.workspaceCursors.delete(cwd)
        else this.workspaceCursors.set(cwd, result.value.nextCursor)
        this.workspacePages = {
          ...this.workspacePages,
          [cwd]: { complete: result.value.nextCursor === undefined, state: 'idle' },
        }
      } catch (error) {
        if (controller.signal.aborted || this.disposed) return
        this.workspacePages = { ...this.workspacePages, [cwd]: { complete: false, state: 'error' } }
        throw error
      } finally {
        if (this.workspaceReads.get(cwd)?.controller === controller) this.workspaceReads.delete(cwd)
        this.notifier.markDirty()
      }
    })()
    this.workspaceReads.set(cwd, { promise, controller, mutations })
    return promise
  }

  /**
   * Fetch one missing row without following historical continuation cursors.
   * @param sessionId - explicit navigation target.
   * @returns whether the authorized Host catalog contains the identity.
   */
  ensureListed(sessionId: SessionId): Promise<boolean> {
    if (this.summaries.some(row => row.sessionId === sessionId)) return Promise.resolve(true)
    if (this.disposed) return Promise.resolve(false)
    const existing = this.catalogLookups.get(sessionId)
    if (existing !== undefined) return existing.promise
    const controller = new AbortController()
    const promise = (async () => {
      try {
        const result = await this.remote.session.list({ sessionIds: [sessionId] }, controller.signal)
        if (controller.signal.aborted || this.disposed) return false
        if (!result.ok) throw result.error
        const summary = result.value.items.find(row => row.sessionId === sessionId)
        if (summary === undefined) return false
        this.mergeSummary(summary)
        this.acceptCatalogProjections(summary)
        return true
      } finally {
        if (this.catalogLookups.get(sessionId)?.controller === controller) this.catalogLookups.delete(sessionId)
      }
    })()
    this.catalogLookups.set(sessionId, { promise, controller })
    return promise
  }

  private readListPage(continuation?: ListContinuation, fresh = false): Promise<void> {
    if (this.listInflight !== null) return this.listInflight
    this.listState = 'loading'
    this.listError = null
    this.listComplete = false
    const established = continuation?.established ?? this.summaries
    const mutations: SessionListMutation[] = continuation?.mutations ?? []
    this.listMutations = mutations
    this.notifier.markDirty()
    this.listInflightFresh = fresh
    this.listInflight = (async () => {
      try {
        const received = continuation?.received ?? new Map<SessionId, SessionSummary>()
        const seenCursors = continuation?.seenCursors ?? new Set<string>()
        let cursor = continuation?.cursor
        const result = await this.remote.session.list({
          paged: true, ...(fresh ? { fresh: true } : {}), ...(cursor === undefined ? {} : { cursor }),
        })
        if (this.listMutations !== mutations) return
        if (result.ok) {
          if (continuation === undefined) {
            this.workspacePages = Object.fromEntries((result.value.workspaceHasMore ?? []).map(cwd => [cwd, { complete: false, state: 'idle' }]))
          }
          for (const item of result.value.items) received.set(item.sessionId, item)
          cursor = result.value.nextCursor
          if (cursor !== undefined && seenCursors.has(cursor)) {
            this.listState = 'error'
            this.listError = new RemoteError('gateway/internal', 'session list cursor did not advance', {})
            return
          }
          if (cursor !== undefined) seenCursors.add(cursor)
          this.listComplete = cursor === undefined
          if (this.listComplete) void this.resetWorkspacePages()
          this.listContinuation = cursor === undefined ? null
            : { cursor, established, received, seenCursors, mutations }
          const fetched = [...received.values()]
          const pendingIds = new Set(received.keys())
          const available = this.listComplete ? fetched
            : [...fetched, ...established.filter(summary => !pendingIds.has(summary.sessionId))]
          const baseline: SessionSummary[] = this.listPhase === 'pending'
            ? available
            : mergeOrderedBaseline(established, available, summary => summary.sessionId)
          // A removal supersedes running observed in the pull, including after re-addition.
          const removedSincePull = new Set<SessionId>()
          for (const mutation of mutations) {
            if (mutation.kind === 'remove') removedSincePull.add(mutation.sessionId)
          }
          for (const s of baseline) {
            if (s.running && !removedSincePull.has(s.sessionId)) this.engagedSessions.add(s.sessionId)
          }
          const summaries = mutations.reduce(applyMutation, baseline)
          this.summaries = summaries
          // A full list can remove identities without a removal frame.
          if (this.listComplete) {
            const retained = this.retainedIds(summaries)
            for (const sessionId of this.engagedSessions) this.pruneEngagement(sessionId, retained)
          }
          this.listState = 'idle'
          this.listPhase = 'ready'

          // Resident Sessions and list rows share one display blank, reconciled with the metadata projection.
          for (const s of this.summaries) {
            const session = this.sessions.get(s.sessionId)
            if (session === undefined) continue
            session.handleRemoved(false)
            session.handleBlank(this.effectiveBlank(s))
            session.handleRunning(s.running)
          }
          // Land each row's projection block in the per-session value store
          // (cold titles surface without opening the session). A list block is
          // partial — only the keys its source holds — so an absent key never
          // clears; how the present keys merge depends on the block's kind.
          for (const row of result.value.items) this.acceptCatalogProjections(row)
          if (this.listComplete) this.reconnectingTitles.clear()
          this.notifier.markDirty()
        } else {
          this.recordListFailure(result.error)
          return
        }
      } catch (error) {
        if (!isRemoteFailure(error)) throw error
        if (this.listMutations !== mutations) return
        this.recordListFailure(error)
      } finally {
        if (this.listMutations === mutations) {
          if (this.listContinuation === null) this.listMutations = null
          this.listInflight = null
          this.notifier.markDirty()
        }
      }
    })()
    return this.listInflight
  }

  private recordListFailure(error: RemoteFailure): void {
    if (error.code === 'remote-access/denied') this.reconnectingTitles.clear()
    this.listState = 'error'
    this.listError = error
  }

  /**
   * Search visible session message content without adding transient query
   * state to the list snapshot.
   * @param query - non-blank literal phrase.
   * @param signal - cancellation for superseded UI queries.
   * @returns the Host result or a folded transport error.
   */
  async search(
    query: string,
    signal: AbortSignal,
  ): Promise<RemoteResult<{ items: SessionSearchResultItem[]; hasMore: boolean }>> {
    const result = await this.remote.session.search({ query }, signal)
    if (!result.ok) return result
    return {
      ok: true,
      value: {
        items: [...result.value.items],
        hasMore: result.value.hasMore,
      },
    }
  }

  /**
   * Contract session.create; on success merge into summaries immediately (no
   * wait for the next refresh). A created session is blank by definition
   * (entity birth precedes the first message).
   * @param opts - target workspace or working directory, an optional blank Session to reuse, and an optional Agent preset.
   * @returns the create result, naming the Session the Host created or reused.
  */
  async create(
    opts: {
      workspaceId?: WorkspaceId
      cwd?: string
      sessionId?: SessionId
      agentPreset?: string
    } = {},
  ): Promise<RemoteResult<{ sessionId: SessionId }>> {
    const shared = {
      ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }),
      ...(opts.agentPreset === undefined ? {} : { agentPreset: opts.agentPreset }),
    }
    const payload = opts.workspaceId !== undefined
      ? { workspaceId: opts.workspaceId, ...shared }
      : { ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), ...shared }
    const result = await this.remote.session.create(payload)
    if (result.ok) {
      this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
        sessionId: result.value.sessionId, updatedAt: Date.now(), running: false, blank: true,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      } })
    } else {
      const publishedSessionId = workspaceAttachSessionId(result.error)
      // Publication precedes attachment. The error's id is a real Session,
      // so expose it immediately as Ungrouped while the caller keeps the
      // prompt buffer and decides whether to retry attachment.
      if (publishedSessionId !== undefined) {
        this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
          sessionId: publishedSessionId,
          updatedAt: Date.now(),
          running: false,
          blank: true,
        } })
      }
    }
    return result
  }

  /**
   * Contract session.fork; on success merge the child into summaries
   * immediately (same synchronous-addressability guarantee as create).
   * Blankness starts provisionally true so the authoritative Host summary can
   * preserve it or lower it after an exact cut before the first `turn/start`.
   * The child records no source. A child published before Workspace
   * attachment fails is also reconciled into the list.
   * @param opts - source session, optional exact inclusive boundary seq, and permission to start migration.
   * @returns the fork result (the child session id).
   */
  async fork(
    opts: { sessionId: SessionId; atSeq?: SessionSeq; allowMigration?: boolean },
  ): Promise<RemoteResult<{ sessionId: SessionId }>> {
    const source = this.summaries.find(s => s.sessionId === opts.sessionId)
    const result = await this.remote.session.fork({
      sessionId: opts.sessionId,
      ...opts.atSeq === undefined ? {} : { atSeq: opts.atSeq },
      ...opts.allowMigration === undefined ? {} : { allowMigration: opts.allowMigration },
    })
    const childId = result.ok
      ? result.value.sessionId
      : workspaceAttachSessionId(result.error)
    if (childId !== undefined) {
      this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
        sessionId: childId, updatedAt: Date.now(), running: false, blank: true,
        ...(source?.cwd !== undefined ? { cwd: source.cwd } : {}),
      } })
    }
    return result
  }

  /**
   * Rename a Session and update its title projection without opening its history.
   * @param sessionId - Session to rename.
   * @param title - raw title text for Host normalization.
   * @returns the accepted title and event position, or the Remote failure.
   */
  async rename(sessionId: SessionId, title: string): Promise<RemoteResult<SessionRenameValue>> {
    const result = await this.remote.session.rename({ sessionId, title })
    if (result.ok) {
      this.projectionStore(sessionId).apply('title', result.value.title, SessionSeq(result.value.seq))
    }
    return result
  }

  /**
   * Merge a Host summary, replacing live state and filling missing metadata.
   * Local create/fork placeholders only fill metadata on an existing row.
   */
  private mergeSummary(summary: SessionSummary): void {
    this.recordMutation({ kind: 'upsert', summary })
  }

  /** Apply immediately and retain for replay when a list response is in flight. */
  private recordMutation(mutation: SessionListMutation): void {
    if (this.disposed) return
    this.summaries = applyMutation(this.summaries, mutation)
    for (const read of this.workspaceReads.values()) read.mutations.push(mutation)
    if (this.listMutations !== null) {
      if (this.listInflight === null && this.listContinuation !== null) {
        const id = 'summary' in mutation ? mutation.summary.sessionId : mutation.sessionId
        const summary = this.summaries.find(row => row.sessionId === id)
        let retained = 0
        for (const previous of this.listMutations) {
          const sameId = ('summary' in previous ? previous.summary.sessionId : previous.sessionId) === id
          const superseded = mutation.kind === 'remove'
            || (summary !== undefined ? previous.kind !== 'remove' : previous.kind === mutation.kind)
          if (!sameId || !superseded) this.listMutations[retained++] = previous
        }
        this.listMutations.length = retained
        this.listMutations.push(summary === undefined ? mutation : { kind: 'upsert', summary })
      } else this.listMutations.push(mutation)
    }
    this.notifier.markDirty()
  }

  // ---- Subscription API (for useSessionList) ----

  /**
   * uSES subscription entry for useSessionList.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener)
  }

  /**
   * Cached list snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getListSnapshot(): SessionListSnapshot {
    this.notifier.ensureFresh()
    return this.listSnapshotCache
  }

  /**
   * Read cached projection values for a Session that may exist only in a loaded subagent catalog.
   * @param sessionId - Session whose control or history baseline supplied projections.
   * @returns current values, or undefined before any projection store exists.
   */
  projectionValues(sessionId: SessionId): Readonly<Partial<SessionProjectionMap>> | undefined {
    return this.projectionStores.get(sessionId)?.values()
  }

  // ---- Live control and Host-event sinks ----

  /**
   * Apply a complete control baseline or one later per-event projection frame.
   * @param frame - baseline or live per-event projection change from Session Controller.
   */
  handleControlFrame(frame: SessionControlFrame): void {
    if (frame.type === 'baseline') {
      this.replaceControlBaseline(frame.value)
      return
    }
    const store = this.projectionStore(frame.sessionId)
    const seq = SessionSeq(frame.seq)
    store.defer(frame.deferredKeys ?? [], seq)
    for (const change of frame.changes) store.apply(change.key, change.val, seq)
    this.notifier.markDirty()
  }

  private replaceControlBaseline(baseline: SessionControlBaseline): void {

    for (const [id, block] of Object.entries(baseline.projections)) {
      const sessionId = id as SessionId
      this.reconnectingTitles.delete(sessionId)
      const store = this.projectionStore(sessionId)
      const asOfSeq = sessionSeqCursor(block.asOfSeq)
      store.seed({ ...block, asOfSeq })
    }
    this.notifier.markDirty()
  }

  /**
   * Apply one Session-list addition forwarded through `ctx.remote.$on`.
   * @param summary - current Host summary for the added Session.
   */
  handleSessionAdded(summary: SessionSummary): void {
    if (summary.historyCleared === true) {
      const id = summary.sessionId
      this.projectionInflight.get(id)?.controller.abort()
      this.projectionInflight.delete(id)
      this.projectionLoads.delete(id)
      this.projectionStores.get(id)?.clear()
      void this.sessions.get(id)?.resetHistory().catch((error: unknown) => {
        console.error('[session-controller] reopening cleared history failed:', error)
      })
    }
    this.mergeSummary(summary)
    if (!this.disposed && summary.running) this.engagedSessions.add(summary.sessionId)
    const session = this.sessions.get(summary.sessionId)
    session?.handleRemoved(false)
    session?.handleBlank(this.effectiveBlank(summary))
    this.acceptCatalogProjections(summary)
  }

  private acceptCatalogProjections(summary: SessionSummary): void {
    this.reconnectingTitles.delete(summary.sessionId)
    if (summary.projections !== undefined) this.applyListBlock(summary.sessionId, summary.projections)
  }

  /**
   * Merge one list-surface projection block by the sequence space it declares.
   * A `sequenced` block came from the Host's live registry for an attached
   * Session, so each key lands under higher-seq-wins against that Session's
   * baselines and frames. A `cached` block was viewed from the persisted
   * checkpoint by a header-only listing: its watermark is not comparable with
   * this connection's seqs, so it only fills keys no sequenced row holds.
   */
  private applyListBlock(sessionId: SessionId, block: SessionProjectionHints): void {
    const store = this.projectionStore(sessionId)
    switch (block.kind) {
      case 'sequenced': {
        const seq = sessionSeqCursor(block.asOfSeq)
        for (const [key, value] of Object.entries(block.values)) store.apply(key, value, seq)
        return
      }
      case 'cached':
        store.applyCached(block.values)
        return
      default:
        assertNever(block.kind, 'session list projection block kind')
    }
  }

  /**
   * Apply one Session removal forwarded through `ctx.remote.$on`.
   * @param sessionId - removed Session identity.
   * @param deleted - whether the persisted record also disappeared.
   */
  handleSessionRemoved(sessionId: SessionId, deleted = false): void {
    this.reconnectingTitles.delete(sessionId)
    const durableSubagent = !deleted && (this.subagentAddress(sessionId) !== undefined
      || this.summaries.some(summary => summary.sessionId === sessionId && summary.origin === 'subagent'))
    this.recordMutation(durableSubagent
      ? { kind: 'status', sessionId, running: false, agentAvailable: false }
      : { kind: 'remove', sessionId })
    if (durableSubagent) this.sessions.get(sessionId)?.handleRunning(false)
    else this.sessions.get(sessionId)?.handleRemoved(true)
    if (!durableSubagent) this.discardRemovedProjections(sessionId)
    this.pruneEngagement(sessionId, this.retainedIds(this.summaries))
    this.projectionInflight.get(sessionId)?.controller.abort()
    this.projectionInflight.delete(sessionId)
    this.projectionLoads.delete(sessionId)
  }

  /**
   * Discard the projections of a removed Session unless they hold a subagent catalog, which keeps its children addressable.
   * A resident Session and its subscribers hold the store, so it is emptied in place and deleted when
   * {@link drop} releases that Session.
   */
  private discardRemovedProjections(sessionId: SessionId): void {
    const store = this.projectionStores.get(sessionId)
    const catalog = store?.values().subagentCatalog
    if (catalog !== undefined && catalog.length > 0) return
    if (this.sessions.has(sessionId)) store?.clear()
    else this.projectionStores.delete(sessionId)
    this.notifier.markDirty()
  }

  /**
   * Apply one live Agent running-state change.
   * @param sessionId - Session whose Agent state changed.
   * @param running - current Agent running state.
   */
  handleSessionStatus(sessionId: SessionId, running: boolean): void {
    if (!this.disposed && running) this.engagedSessions.add(sessionId)
    this.recordMutation({ kind: 'status', sessionId, running, agentAvailable: true })
    this.sessions.get(sessionId)?.handleRunning(running)
  }

  /**
   * Advance Session-list activity from one user-authored durable message.
   * @param sessionId - Session whose activity changed.
   * @param updatedAt - durable message timestamp.
   */
  handleSessionActivity(sessionId: SessionId, updatedAt: number): void {
    this.recordMutation({ kind: 'activity', sessionId, updatedAt })
  }

  /**
   * Surface one live Agent failure on an already-materialized Session.
   * @param sessionId - Session whose Agent failed.
   * @param message - caller-visible failure description.
   */
  handleSessionError(sessionId: SessionId, message: string): void {
    this.sessions.get(sessionId)?.handleAgentError(message)
  }

  /**
   * Repair one re-established Host-event generation with queryable baselines.
   * Discard old projection cuts before new queries. Previously displayed
   * titles remain list-only until the new generation observes their rows.
   * Opened Session follow streams resume independently through API Gateway.
   */
  handleConnected(): void {
    for (const { controller } of this.catalogLookups.values()) controller.abort()
    this.catalogLookups.clear()
    const titles = new Map<SessionId, string>()
    for (const row of this.getListSnapshot().items) {
      if (row.title !== undefined) titles.set(row.sessionId, row.title)
    }
    this.reconnectingTitles = titles
    for (const store of this.projectionStores.values()) store.clear()
    this.listMutations = null
    this.listContinuation = null
    this.listInflight = null
    void this.refreshList()
    const parents = new Set(this.projectionLoads.keys())
    for (const id of this.sessions.keys()) {
      const address = this.addresses.get(id)
      if (address !== undefined) parents.add(address.parentSessionId)
    }
    for (const { controller } of this.projectionInflight.values()) controller.abort()
    this.projectionInflight.clear()
    this.projectionLoads.clear()
    for (const parentSessionId of parents) void this.refreshProjections(parentSessionId)
  }

  private buildListSnapshot(): SessionListSnapshot {
    const merged: TitledSessionSummary[] = this.summaries.map((summary) => {
      // List rows read the generic 'title' projection key (host-computed unit
      // value; there is no dedicated title frame).
      const projectionStore = this.projectionStores.get(summary.sessionId)
      const projectedTitle = projectionStore?.get('title')
      const title = projectedTitle === undefined ? this.reconnectingTitles.get(summary.sessionId) : projectedTitle
      const projectionValues = projectionStore?.values()
      const metadata = projectionValues?.sessionListMetadata
      return {
        ...summary,
        // Cached list hints can precede a history opening or control update.
        blank: this.effectiveBlank(summary) && metadata?.blank !== false,
        updatedAt: Math.max(summary.updatedAt, metadata?.lastPromptAt ?? 0, metadata?.lastActivityAt ?? 0),
        ...(typeof title === 'string' && title !== '' ? { title } : {}),
        ...(projectionValues === undefined ? {} : { projectionValues }),
      }
    })
    const fresh = flattenLineage(merged)
    const items = fresh.map((entry) => {
      const prev = this.entryCache.get(entry.sessionId)
      if (
        prev !== undefined && prev.updatedAt === entry.updatedAt && prev.running === entry.running
        && prev.blank === entry.blank
        && prev.parentSessionId === entry.parentSessionId && prev.cwd === entry.cwd
        && prev.origin === entry.origin && prev.title === entry.title && prev.depth === entry.depth
        && prev.formatStatus === entry.formatStatus
        && prev.projectionValues === entry.projectionValues
      ) return prev
      this.entryCache.set(entry.sessionId, entry)
      return entry
    })
    const itemIds = new Set(items.map(entry => entry.sessionId))
    for (const id of this.entryCache.keys()) {
      if (!itemIds.has(id)) this.entryCache.delete(id)
    }
    const sameOrder = items.length === this.itemsCache.length && items.every((e, i) => e === this.itemsCache[i])
    if (!sameOrder) this.itemsCache = items
    return {
      items: this.itemsCache,
      state: this.listState,
      phase: this.listPhase,
      complete: this.listComplete,
      workspacePages: this.workspacePages,
      error: this.listError,
      projectionsBySession: Object.fromEntries([...this.projectionStores].map(([sessionId, store]) => [
        sessionId,
        { values: store.values(), state: 'idle', error: null, ...this.projectionLoads.get(sessionId) },
      ])),
    }
  }
}

/** Apply one list mutation without deriving display order. */
function applyMutation(summaries: readonly SessionSummary[], mutation: SessionListMutation): SessionSummary[] {
  switch (mutation.kind) {
    case 'upsert':
    case 'placeholder': {
      const existing = summaries.find(summary => summary.sessionId === mutation.summary.sessionId)
      if (existing === undefined) return [mutation.summary, ...summaries]
      const filled: SessionSummary = {
        ...existing,
        // Blank only lowers: a stale true (session-added racing the local
        // first send) never re-hides an already-surfaced session.
        blank: existing.blank && mutation.summary.blank,
        ...(mutation.kind === 'upsert' ? {
          agentAvailable: mutation.summary.agentAvailable,
          running: mutation.summary.running,
          ...(mutation.summary.formatStatus === undefined ? {} : { formatStatus: mutation.summary.formatStatus }),
        } : {}),
        ...(existing.cwd === undefined && mutation.summary.cwd !== undefined ? { cwd: mutation.summary.cwd } : {}),
        ...(existing.parentSessionId === undefined && mutation.summary.parentSessionId !== undefined
          ? { parentSessionId: mutation.summary.parentSessionId } : {}),
        ...(existing.origin === undefined && mutation.summary.origin !== undefined
          ? { origin: mutation.summary.origin } : {}),
      }
      if (filled.cwd === existing.cwd && filled.parentSessionId === existing.parentSessionId
        && filled.origin === existing.origin && filled.blank === existing.blank
        && filled.agentAvailable === existing.agentAvailable && filled.running === existing.running
        && filled.formatStatus === existing.formatStatus
      ) return [...summaries]
      return summaries.map(summary => summary.sessionId === mutation.summary.sessionId ? filled : summary)
    }
    case 'remove':
      return summaries.filter(summary => summary.sessionId !== mutation.sessionId)
    case 'status':
      // Running converts display state; it does not establish durable history.
      return summaries.map(summary => summary.sessionId === mutation.sessionId
        && (summary.running !== mutation.running
          || summary.agentAvailable !== mutation.agentAvailable || (mutation.running && summary.blank))
        ? { ...summary, running: mutation.running, agentAvailable: mutation.agentAvailable, blank: summary.blank && !mutation.running }
        : summary)
    case 'activity':
      return summaries.map(summary => summary.sessionId === mutation.sessionId
        && mutation.updatedAt > summary.updatedAt
        ? { ...summary, updatedAt: mutation.updatedAt }
        : summary)
    case 'engaged':
      return summaries.map(summary => summary.sessionId === mutation.sessionId && summary.blank
        ? { ...summary, blank: false }
        : summary)
  }
}

/** Temporary source-plane bridge while the Host contract and client project build independently. */
function workspaceAttachSessionId(error: RemoteFailure): SessionId | undefined {
  return error.code === 'session/workspace-attach-failed' ? error.details.sessionId : undefined
}
