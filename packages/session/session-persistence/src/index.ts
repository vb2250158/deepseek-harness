/**
 * Durable session-persistence Service Definition (`ctx.sessionPersistence`). Backends store
 * {@link SessionEvent}s as the event-sourced log and carry non-replayable
 * {@link SessionHeader} metadata separately; callers address one stored
 * session through a {@link SessionHandle} obtained from `create`/`open`.
 * @module @deepseek-ai/dsh-session-persistence
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { Session, SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionAccess } from './handle.ts'
import type { SessionLocation } from './errors.ts'
import type { SessionPersistenceRevision } from './revision.ts'
import { SessionPersistenceNotFoundError } from './errors.ts'

// Re-export the metadata vocabulary so Consumers import it from the Service Definition.
export type { SessionHeader } from '@deepseek-ai/dsh-session'
export { SessionPersistenceRevision } from './revision.ts'
export type {
  SessionAccess,
  SessionHandle,
  SessionHandleAppendOptions,
  SessionHandleFlushOptions,
  SessionHandleReadOptions,
  SessionHandleReadResult,
} from './handle.ts'
export {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionReadOnlyError,
  sessionFormatVersionRefusal,
} from './errors.ts'
export type { SessionLocation } from './errors.ts'
export {
  SESSION_FORK_INHERITED_COUNT_MISMATCH,
  assertContiguous,
  assertStoredId,
  assertVersion,
  checkForkSource,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
} from './storage-contract.ts'

/**
 * Lightweight stored-session observation returned by {@link SessionPersistence.stat}
 * and {@link SessionPersistence.list} without reading the full event log.
 */
export interface SessionPersistenceSnapshot {
  /** Detached metadata for one stored session. */
  readonly header: SessionHeader
  /** Header-only format classification; absent without versioned artifact metadata. */
  readonly formatStatus?: 'current' | 'migration-required'
  /** Opaque change token; see {@link SessionPersistence.stat}. */
  readonly revision: SessionPersistenceRevision
  /**
   * Opaque identity for reusing a derived result across service instances. Equal keys for the
   * same Session identify the same read inputs and decoding semantics. Only publish a derived
   * result after a successful scoped read. An absent or changed key requires revalidation.
   */
  readonly replayCacheKey?: string
  /** Logical event count, when the backend can provide it cheaply from metadata; otherwise absent. */
  readonly eventCount?: number
  /** Physical artifact byte size, when the backend can provide it cheaply (JSONL); otherwise absent. */
  readonly sizeBytes?: number
  /**
   * Physical artifact modification time in Unix epoch milliseconds, when cheaply available;
   * absent for unmaterialized sessions. This is not an event timestamp or a freshness token.
   */
  readonly modifiedAt?: number
  /**
   * Backend-resolved location of the selected materialized per-Session
   * artifact, for diagnostics and export. Absent when the backend has no
   * materialized per-Session file, including an unmaterialized pending Session.
   */
  readonly location?: SessionLocation
}

/** Header-only observation without a log revision or physical artifact details. */
export type SessionPersistenceMetadata = Pick<SessionPersistenceSnapshot, 'header' | 'formatStatus'>

/** Options for {@link SessionPersistence.create}. */
export interface SessionPersistenceCreateOptions {
  /** Optional cancellation observed before backend work starts. */
  readonly signal?: AbortSignal
  /**
   * Exact fork-inherited prefix length. Required when `header.isSeeded` is
   * true and must be omitted (or `0`) otherwise; the backend refuses a
   * mismatch at create.
   */
  readonly inheritedEventCount?: SessionLogOffset
  /**
   * Fork history durably stored before creation resolves; omission creates an
   * empty stored session. The child's log is the parent's first `endSeq`
   * stored events followed by `continuation`. Every backend first waits for an
   * open writer of the parent to store its accepted events, then requires the
   * parent to exist with at least `endSeq` stored events; it shares that
   * prefix or copies it from the parent's stored log. When `header.isSeeded`
   * is true, `continuation` starts with the inherited `session/end-seed`
   * marker and `inheritedEventCount` equals `endSeq`.
   */
  readonly parentSource?: {
    /** Parent Session identity. */
    readonly sessionId: SessionId
    /** Number of leading stored parent events the child inherits. */
    readonly endSeq: SessionLogOffset
    /** The child's own first events, contiguous from seq `endSeq`; empty when the child adds none. */
    readonly continuation: readonly SessionEvent[]
  }
}

/**
 * Logical Session header paired with its exact inherited cut for body-bearing
 * storage operations. `isSeeded` marks fork lineage on the header; the
 * numeric cut travels beside it, never inside the replayable event log.
 */
export interface SessionStorageMetadata {
  /** Validated immutable Session header. */
  readonly meta: SessionHeader
  /** Number of leading events inherited from the Session's fork parent. */
  readonly inheritedEventCount: SessionLogOffset
}

/** Immutable logical session read: storage metadata plus the complete validated event log. */
export interface SessionInspection extends SessionStorageMetadata {
  /** Contiguous validated events from seq 0. */
  readonly events: readonly SessionEvent[]
}

/** One bounded read pass; selected sources are not a cross-file atomic snapshot. */
export interface SessionPersistenceReadScope {
  /** Live reads, or a backend-captured set of selected physical sources. */
  readonly consistency: 'live' | 'selected-sources'
  /** Wall-clock time at which this pass finished discovering its source set. */
  readonly observedAt: number
  /** Detached observations for this pass, with revision tokens interpreted as in {@link SessionPersistence.stat}. */
  readonly snapshots: readonly SessionPersistenceSnapshot[]
  /** Known sources omitted because their headers were unreadable; absence then cannot prove deletion. */
  readonly omittedSourceCount: number
  /**
   * Read the complete logical log without taking write ownership. Changed sources reject.
   * @param id - Session listed in this scope.
   * @param options - optional cancellation, combined with scope cancellation.
   * @returns validated storage metadata and events, including the inherited prefix.
   */
  read(id: SessionId, options?: SessionPersistenceOpenOptions): Promise<SessionInspection>
}

/** A scoped source changed before its read completed; retry in a new pass. */
export class SessionPersistenceReadScopeChangedError extends Error {
  constructor(readonly id: SessionId) {
    super(`session "${id}": read scope source changed; start a new read pass`)
    this.name = 'SessionPersistenceReadScopeChangedError'
  }
}

/** Backend discovery and reader, retained only until the owning read pass ends. */
interface ReadScopeSource {
  readonly consistency: SessionPersistenceReadScope['consistency']
  readonly snapshots: readonly SessionPersistenceSnapshot[]
  readonly omittedSourceCount: number
  read(id: SessionId, signal: AbortSignal): Promise<SessionInspection>
}

/** Options for {@link SessionPersistence.open}. */
export interface SessionPersistenceOpenOptions {
  /** Optional cancellation observed before backend work starts. */
  readonly signal?: AbortSignal
}

/** Options for {@link SessionPersistence.stat}. */
export interface SessionPersistenceStatOptions {
  /** Optional cancellation for backend metadata reads. */
  readonly signal?: AbortSignal
}

/** Options for {@link SessionPersistence.list}. */
export interface SessionPersistenceListOptions {
  /** Save this successful full listing as a rebuildable startup hint when supported. */
  readonly saveListIndex?: boolean
  /** Optional cancellation for backend listing work. */
  readonly signal?: AbortSignal
}

/** Optional operations a backend supports, reported by {@link SessionPersistence.capabilities}. */
export interface SessionPersistenceCapabilities {
  /** Whether {@link SessionPersistence.reserveDeletion} can reserve and delete a stored session. */
  readonly delete: boolean
}

/** Options for {@link SessionPersistence.reserveDeletion}. */
export interface SessionPersistenceReserveDeletionOptions {
  /** Optional cancellation observed before the write lock is taken. */
  readonly signal?: AbortSignal
}

/**
 * Write ownership of one session held for deletion, returned by
 * {@link SessionPersistence.reserveDeletion}.
 *
 * While the reservation is held, a stored session's write open and `create`
 * are refused in every process; a session with no stored history is refused
 * only within the holding process, because it takes no cross-process lock.
 * `open(id, 'read')`, `stat`, and `list` keep working. The reservation lasts
 * only while the holding process lives. Disposal releases it like
 * {@link release}; disposing after {@link delete} does nothing.
 */
export interface SessionDeletionReservation extends AsyncDisposable {
  /**
   * Delete the session's stored history while holding its write lock, then
   * release the reservation. Afterwards `stat` returns `undefined`, `list`
   * omits the session, and `open` throws {@link SessionPersistenceNotFoundError}.
   * Sessions created from it with a copied `parentSource` prefix stay intact.
   * @throws {Error} when called after {@link release} or a previous `delete`.
   */
  delete(): Promise<void>
  /**
   * Release the reservation without deleting anything; the session stays
   * intact and can be opened for write again. Idempotent; does nothing after
   * {@link delete}.
   * @returns resolution once the write lock is released.
   */
  release(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionPersistence: SessionPersistence
  }

  interface Events {
    /**
     * Coalesced notification that one or more Sessions' durable representations changed
     * in the mounted persistence backend (materialization, batch append, format or store
     * migration, cold-archive restoration, history replacement, or deletion). Emissions are batched over a
     * coalescing window (at most 5 Hz) and drained immediately on `drainFlushed()`
     * or service teardown. Derived indexes reconcile the reported Sessions by
     * point `stat` without full-store listings.
     * @param sessionIds - deduplicated stored Session identities flushed in the window.
     * @mode emit
     */
    'session-persistence/flush'(sessionIds: readonly SessionId[]): void
  }
}

/**
 * Stable, provider-qualified identity of a logical persistence store across
 * service instances and process restarts.
 */
export type SessionPersistenceId = Branded<'SessionPersistenceId'>

/** Coalescing window (200 ms = 5 Hz max) for `session-persistence/flush` emissions. */
const SESSION_PERSISTENCE_FLUSH_INTERVAL_MS = 200

/**
 * Durable append-only session storage addressed through per-session handles.
 *
 * Storage semantics shared by every backend: events are contiguous from seq 0
 * and never rewritten; a torn physical tail is never returned to a reader and
 * is truncated by the write path before its first append; reads validate
 * current-format records only and refuse unknown vocabulary fail-closed.
 * `append` persists best-effort; `flush` — per handle or service-wide — is
 * the durability barrier.
 *
 * Visibility: a created session is observable through `stat`/`list`/`open`
 * in this process from the moment `create` resolves, even while a backend
 * defers physical materialization (a pure optimization); other processes see
 * the session only once it materializes, and a session that never
 * materialized before a crash never existed. `SessionHandle.flush` forces
 * materialization.
 *
 * Freshness: once an `append` or `flush` resolves, reads started afterwards
 * on this backend instance observe at least that prefix.
 */
export abstract class SessionPersistence extends Service {
  /** Process-local instance identity, stable through Context proxies and distinct after service replacement. */
  readonly identity: symbol = Symbol('sessionPersistence')
  /** Stable, provider-qualified identity of the logical store when known; equal values allow sharing derived caches. */
  readonly persistenceId: SessionPersistenceId | undefined
  private readonly flushedIds = new Set<SessionId>()
  private flushTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * @param ctx - plugin context.
   * @param store - backend kind and absolute root of the logical store, when known.
   */
  constructor(ctx: Context, store?: { readonly kind: string; readonly root: string }) {
    super(ctx, 'sessionPersistence')
    // Backends pass an absolute root, so equal stores yield equal identities.
    this.persistenceId = store === undefined ? undefined : JSON.stringify([store.kind, store.root]) as SessionPersistenceId
    ctx.effect(() => () => { this.drainFlushed() }, 'sessionPersistence.flushNotifications')
  }

  /**
   * Record that a Session's durable representation changed in this backend,
   * coalescing emissions across the `SESSION_PERSISTENCE_FLUSH_INTERVAL_MS` window.
   * Does nothing while no `session-persistence/flush` listener is registered.
   * @param sessionId - stored Session identity.
   */
  protected notifyFlushed(sessionId: SessionId): void {
    // Without a listener, nothing is recorded and no window opens, so an idle backend keeps no timer; a later
    // listener reconciles from its own scan.
    if (!this.ctx.events._hooks['session-persistence/flush']?.length) return
    this.flushedIds.add(sessionId)
    if (this.flushTimer !== undefined) return
    const timer = setTimeout(() => {
      this.flushTimer = undefined
      this.drainFlushed()
    }, SESSION_PERSISTENCE_FLUSH_INTERVAL_MS)
    timer.unref()
    this.flushTimer = timer
  }

  /**
   * Immediately emit any coalesced `session-persistence/flush` notifications
   * with per-listener containment and clear the pending window timer. A derived
   * index calls it before it trusts its view of the store.
   */
  drainFlushed(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    if (this.flushedIds.size === 0) return
    const batch = [...this.flushedIds]
    this.flushedIds.clear()
    for (const callback of this.ctx.events.dispatch('emit', ['session-persistence/flush', batch])) {
      try {
        const returned: unknown = callback(batch)
        void Promise.resolve(returned).catch((error: unknown) => {
          this.ctx.logger.warn(`session-persistence/flush listener rejected: ${String(error)}`)
        })
      } catch (error: unknown) {
        this.ctx.logger.warn(`session-persistence/flush listener threw: ${String(error)}`)
      }
    }
  }

  /**
   * Create a new stored session and take its write ownership.
   * With `parentSource`, store the complete fork history before resolving:
   * the parent's first `endSeq` stored events, shared or copied, then the
   * continuation. A failed creation releases acquired write ownership; a
   * failure before commit stores no child, while already committed history
   * remains stored.
   * @param header - the immutable header (id, version, cwd, lineage) to store.
   * @param options - cancellation, inherited-prefix count, and optional fork source.
   * @returns a `write` handle owned by the caller; close it to release ownership.
   * @throws {SessionAlreadyExistsError} when the id already exists.
   * @throws {SessionPersistenceNotFoundError} when the fork parent does not exist.
   * @throws {HarnessError} with `SESSION_FORK_PREFIX_NOT_PERSISTED` when the parent stores fewer than `endSeq` events.
   * @throws {HarnessError} with `SESSION_FORK_INHERITED_COUNT_MISMATCH`, before the parent is read, when a seeded
   *   header's inherited count differs from `endSeq`.
   */
  abstract create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle>

  /**
   * Open an existing stored session.
   *
   * Returned `read` handles retain no write ownership and work while another
   * handle (or process) holds write ownership. A first legacy read open may
   * acquire ownership temporarily to import history into the selected backend.
   * `write` atomically claims single-writer ownership;
   * an existing active owner rejects.
   * @param id - the stored session to open.
   * @param access - `read` or `write`.
   * @param options - optional cancellation.
   * @returns the open handle.
   * @throws {SessionPersistenceNotFoundError} when the session does not exist.
   * @throws {SessionAlreadyOwnedError} for `write` when ownership is taken.
   */
  abstract open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle>

  /**
   * Replace the current log under exclusive write ownership, when supported by the backend.
   * @param id - identity to keep.
   * @param replacement - builds a new detached lifecycle from the exclusively held snapshot.
   * @returns the replacement after its log is durably published.
   */
  clearHistory?(id: SessionId, replacement: (stored: SessionInspection) => Session): Promise<Session>

  /**
   * Flush every active write handle owned by this service instance in one
   * durability barrier: each handle's routed live events drain durably and
   * its session materializes, exactly as that handle's own
   * `SessionHandle.flush` would. Read handles buffer nothing and are
   * untouched. A handle closed concurrently counts as flushed — close itself
   * drains durably.
   * @returns resolution once every write handle active at the call has flushed.
   * @throws {AggregateError} naming each session whose flush failed; the
   *   remaining handles still flush.
   */
  abstract flush(): Promise<void>

  /**
   * Read one stored header without opening its event log or taking ownership.
   * Backends may override this snapshot projection to avoid revision work.
   * @param id - the stored session to observe.
   * @param options - optional cancellation forwarded to the backend.
   * @returns detached metadata, or undefined when the session does not exist.
   */
  async readMetadata(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceMetadata | undefined> {
    const snapshot = await this.stat(id, options)
    return snapshot === undefined ? undefined : {
      header: snapshot.header,
      ...(snapshot.formatStatus === undefined ? {} : { formatStatus: snapshot.formatStatus }),
    }
  }

  /**
   * Read the last complete disk listing as a potentially stale startup hint.
   * @param signal - optional cancellation for the index read.
   * @returns detached disk metadata, or undefined when no usable index exists.
   */
  readListIndex?(signal?: AbortSignal): Promise<readonly SessionPersistenceMetadata[] | undefined>

  /**
   * List stored headers without opening event logs or taking ownership.
   * Backends may override this snapshot projection to avoid revision work.
   * @param options - optional cancellation forwarded to the backend.
   * @returns one detached metadata value per stored session, in no promised order.
   */
  async listMetadata(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceMetadata[]> {
    return (await this.list(options)).map(({ header, formatStatus }) => ({
      header,
      ...(formatStatus === undefined ? {} : { formatStatus }),
    }))
  }

  /**
   * Observe one stored session without reading its event log or taking
   * ownership.
   *
   * The snapshot's `revision` is an opaque change token for one session id:
   * equal revisions may be treated as an unchanged log; unequal revisions
   * promise nothing. Revisions compare across service instances and process
   * restarts of the store that {@link SessionPersistence.persistenceId} names;
   * a backend without a `persistenceId` compares them only within one service
   * instance. Replacing the store's files, such as restoring a backup, can
   * repeat an earlier revision for a different log. Write-ownership churn does
   * not change a revision. It exists for derived read-model caches keyed off
   * `stat`/`list`; it plays no part in open, read, or resume.
   * @param id - the stored session to observe.
   * @param options - optional cancellation.
   * @returns the snapshot, or `undefined` when the session does not exist.
   */
  abstract stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined>

  /**
   * List every stored session visible to this process, in no promised order.
   * @param options - optional cancellation.
   * @returns one snapshot per stored session.
   */
  abstract list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]>

  /**
   * Run a bounded read pass and cancel outstanding reads when its callback ends.
   * The default implementation uses live handles, validating each listed revision
   * before and after its read; it promises no cross-Session atomic snapshot.
   * Backends may capture selected sources instead, deferring later additions to the next pass.
   * @param callback - consumer of the pass; await every read it needs.
   * @param options - cancellation for discovery, the callback, and its reads.
   * @returns the callback result after outstanding reads have settled.
   */
  async withReadScope<T>(
    callback: (scope: SessionPersistenceReadScope) => Promise<T>,
    options?: SessionPersistenceListOptions,
  ): Promise<T> {
    return this.runReadScope(async (discoverySignal) => {
      const snapshots = await this.list({ signal: discoverySignal })
      const revisions = new Map(snapshots.map(snapshot => [snapshot.header.id, snapshot.revision]))
      return { consistency: 'live', snapshots, omittedSourceCount: 0,
        read: async (id, signal) => {
          const revision = revisions.get(id)
          if (revision === undefined) throw new SessionPersistenceNotFoundError(id)
          if ((await this.stat(id, { signal }))?.revision !== revision) throw new SessionPersistenceReadScopeChangedError(id)
          const handle = await this.open(id, 'read', { signal })
          try {
            const { events } = await handle.read(0, undefined, { signal })
            if ((await this.stat(id, { signal }))?.revision !== revision) throw new SessionPersistenceReadScopeChangedError(id)
            return { meta: handle.header, inheritedEventCount: handle.inheritedEventCount, events }
          } finally {
            await handle.close()
          }
        },
      }
    }, callback, options?.signal)
  }

  /**
   * Own discovery and read cancellation without retaining decoded logs between reads.
   * @param discover - backend discovery and reader using the combined scope/caller signal.
   * @param callback - scope consumer.
   * @param signal - optional caller cancellation.
   * @returns the callback's result after cleanup.
   */
  protected async runReadScope<T>(
    discover: (signal: AbortSignal) => Promise<ReadScopeSource>,
    callback: (scope: SessionPersistenceReadScope) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController()
    const scopeSignal = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
    const pending = new Set<Promise<SessionInspection>>()
    let discovery: Promise<ReadScopeSource> | undefined
    const release = this.ctx.effect(() => async () => {
      controller.abort()
      await Promise.allSettled(discovery === undefined ? [...pending] : [discovery, ...pending])
    })
    try {
      scopeSignal.throwIfAborted()
      discovery = Promise.resolve().then(() => discover(scopeSignal))
      const source = await discovery
      scopeSignal.throwIfAborted()
      const scope: SessionPersistenceReadScope = {
        consistency: source.consistency, observedAt: Date.now(), snapshots: source.snapshots,
        omittedSourceCount: source.omittedSourceCount,
        read(id, options) {
          const readSignal = options?.signal === undefined ? scopeSignal : AbortSignal.any([scopeSignal, options.signal])
          const operation = (async () => {
            readSignal.throwIfAborted()
            try {
              const result = await source.read(id, readSignal)
              readSignal.throwIfAborted()
              return result
            } catch (error: unknown) {
              readSignal.throwIfAborted()
              throw error
            }
          })()
          pending.add(operation)
          void operation.then(() => pending.delete(operation), () => pending.delete(operation))
          return operation
        },
      }
      const result = await callback(scope)
      scopeSignal.throwIfAborted()
      return result
    } catch (error: unknown) {
      scopeSignal.throwIfAborted()
      throw error
    } finally {
      await release()
    }
  }

  /**
   * Report the optional operations this backend supports.
   * @returns the backend's fixed capability set.
   */
  abstract capabilities(): SessionPersistenceCapabilities

  /**
   * Take and keep the session's cross-process write lock for deletion,
   * without waiting. A session that does not exist still yields a
   * reservation, which holds only this process's write claim.
   * @param id - the session to reserve.
   * @param options - optional cancellation.
   * @returns the held reservation; the caller must delete or release it.
   * @throws {SessionAlreadyOwnedError} when this process has an active writer
   *   for the session or another process holds its write lock.
   * @throws {HarnessError} with `SESSION_DELETE_UNSUPPORTED` when
   *   {@link capabilities} reports `delete: false`.
   */
  abstract reserveDeletion(
    id: SessionId,
    options?: SessionPersistenceReserveDeletionOptions,
  ): Promise<SessionDeletionReservation>
}

export default SessionPersistence
