/** Event-loop fairness and cancellation of synchronous Session-list summaries. */

import { prepareStoredSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context, Service } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { buildSessionHeader, type SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { filterSessionResults, type SessionRecord, type SessionResultFilter } from '@deepseek-ai/dsh-session-query'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'

import SessionController from '../src/index.ts'
import { createSessionTestController, TEST_IMAGE_LIMITS } from './test-remote.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiSessionList } from '../src/list.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

type Phase = 'live' | 'cold'
interface Row {
  id: string
  phase: Phase
  cwd?: false
}

const contexts = new Set<Context>()
const pagePolicy = { listPageSize: 2, listInitialPerWorkspace: 1, listSnapshotLimit: 2, listSnapshotTtlMs: 1000, listDiscoveryCacheMs: 0 }
const immediates = new Set<ReturnType<typeof setImmediate>>()

afterEach(async () => {
  for (const handle of immediates) clearImmediate(handle)
  immediates.clear()
  vi.restoreAllMocks()
  try {
    await Promise.all([...contexts].map(ctx => ctx.fiber.dispose()))
  } finally {
    contexts.clear()
  }
})

function betweenRows(action: () => void): void {
  const handle = setImmediate(() => {
    immediates.delete(handle)
    action()
  })
  immediates.add(handle)
}

async function harness(rows: readonly Row[], summaryMs = 8, workSliceMs = 8) {
  const ctx = new Context()
  contexts.add(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(RemoteAccessService)
  ctx.provide('attachments', { imageLimits: TEST_IMAGE_LIMITS } as never)
  const list = new ApiSessionList(ctx, workSliceMs, pagePolicy.listPageSize)
  await list.initialize()
  const clock = { now: 0 }
  const prepared = new Map<string, Session>()
  const agents = new Map<string, { status: Agent['status'] }>()
  const detach = new Map<string, () => void>()
  const trace: string[] = []
  const observer: { summary: (phase: Phase, id: string) => void } = { summary: () => {} }
  const recordSummary = (phase: Phase, id: string): void => {
    clock.now += summaryMs
    trace.push(`${phase}:${id}`)
    observer.summary(phase, id)
  }
  const attach = (id: string): void => {
    const session = prepared.get(id)
    if (session === undefined) throw new Error(`missing prepared Session ${id}`)
    const detachSession = ctx.sessions.enter(session)
    ctx.effect(() => detachSession, 'list-scheduling.session')
    ctx.sessions.announce(session)
    const agent = { id: session.id, session, ctx, status: 'idle' as Agent['status'] }
    // Only registry lookup and status are consumed; no Agent execution occurs in this fixture.
    const detachAgent = ctx.agents.enter(agent as Agent)
    ctx.effect(() => detachAgent, 'list-scheduling.agent')
    agents.set(id, agent)
    detach.set(id, () => { detachAgent(); detachSession() })
  }
  const records: SessionRecord[] = []
  for (const row of rows) {
    const data = await ctx.sessionData.create(buildSessionHeader(brandString<SessionId>(row.id), {
      createdAt: 100, ...(row.cwd === false ? {} : { cwd: resolve('list-scheduling-fixture') }),
    }))
    let session: Session
    try {
      session = prepareStoredSession(ctx, data, { mode: 'create' })
      await data.flush()
    } catch (error: unknown) {
      await data.close().catch((_closeError: unknown) => {
        // The preparation or flush failure stays primary when releasing the unreleased data also fails.
      })
      throw error
    }
    prepared.set(row.id, session)
    if (row.phase === 'live') attach(row.id)
    records.push({ header: session.header, live: row.phase === 'live', persisted: true })
  }
  const listSessions = vi.fn(async (_signal?: AbortSignal) => records)
  const readListIndex = vi.fn(async (): Promise<SessionRecord[] | undefined> => undefined)
  class ListingSource extends Service {
    readonly listSessions = listSessions
    readonly readListIndex = readListIndex
    readonly getListMetadata = () => ({ blank: true, lastPromptAt: null })
    async filterSessions(filters: readonly SessionResultFilter[], signal?: AbortSignal): Promise<SessionRecord[]> {
      signal?.throwIfAborted()
      return filterSessionResults(records, filters)
    }
    constructor(sourceCtx: Context) { super(sourceCtx, 'sessionQuery') }
  }
  let source = await ctx.plugin(ListingSource)
  ctx.provide('sessionProjectionCache', {
    cachedSnapshot: (header: SessionRecord['header']) => {
      recordSummary('cold', header.id)
      return { asOfSeq: -1, values: { sessionListMetadata: { blank: false, lastPromptAt: null } } }
    },
    cachedPredecessorTitle: () => undefined,
  } as never)
  const summaryFor = list.summaryFor.bind(list)
  vi.spyOn(list, 'summaryFor').mockImplementation((session) => {
    const summary = summaryFor(session)
    recordSummary('live', session.id)
    return summary
  })
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now)
  const replaceSource = async (): Promise<void> => {
    await source.dispose()
    source = await ctx.plugin(ListingSource)
  }
  return { ctx, list, listSessions, trace, observer, attach, agents, detach, clock, replaceSource }
}

describe('Session-list pages', () => {
  it.each<Phase>(['live', 'cold'])('reads a %s target without waiting for or repeating the initial catalog scan', async (phase) => {
    const h = await harness([{ id: 'current', phase }, { id: 'older', phase: 'cold' }], 0)
    const records = await h.listSessions()
    h.listSessions.mockClear()
    const gate = Promise.withResolvers<undefined>()
    h.listSessions.mockImplementationOnce(async () => { await gate.promise; return records })
    const page = h.list.page({ paged: true }, pagePolicy)
    try {
      const selected = await h.list.selected([brandString<SessionId>('current')])
      expect(h.listSessions).toHaveBeenCalledTimes(1)
      expect(selected.map(row => row.sessionId)).toEqual(['current'])
      expect(h.ctx.sessions.list()).toHaveLength(phase === 'live' ? 1 : 0)
    } finally {
      gate.resolve(undefined)
      await page
    }
  })

  it('discards discovery and continuations when the query service is replaced', async () => {
    const h = await harness(['a', 'b'].map(id => ({ id, phase: 'cold' as const })), 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100 }
    const first = await h.list.page({ paged: true }, policy)
    await h.replaceSource()
    await expect(h.list.page({ cursor: first.nextCursor! }, policy)).rejects.toThrow('cursor expired or invalid')
    await h.list.page({ paged: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(2)
  })
  it('discards discovery and continuations on persistence binding and withdrawal', async () => {
    const h = await harness(['a', 'b'].map(id => ({ id, phase: 'cold' as const })), 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100 }
    const before = await h.list.page({ paged: true }, policy)
    class Persistence extends Service {
      constructor(ctx: Context) { super(ctx, 'sessionPersistence') }
    }
    const binding = await h.ctx.plugin(Persistence)
    await expect(h.list.page({ cursor: before.nextCursor! }, policy)).rejects.toThrow('cursor expired or invalid')
    const during = await h.list.page({ paged: true }, policy)
    await binding.dispose()
    await expect(h.list.page({ cursor: during.nextCursor! }, policy)).rejects.toThrow('cursor expired or invalid')
    await h.list.page({ paged: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(3)
  })

  it('uses the current metadata reader after a ranking yield', async () => {
    const h = await harness([{ id: 'a', phase: 'cold' }, { id: 'b', phase: 'cold' }], 20)
    let replaced = false
    h.observer.summary = (_phase, id) => {
      if (id !== 'a' || replaced) return
      replaced = true
      betweenRows(() => {
        vi.spyOn(h.ctx.sessionProjectionCache, 'cachedSnapshot').mockImplementation(header => ({
          asOfSeq: -1, values: { sessionListMetadata: { blank: false, lastPromptAt: header.id === 'b' ? 200 : null } },
        }))
      })
    }
    const first = await h.list.page({ paged: true }, { ...pagePolicy, listInitialPerWorkspace: 1 })
    expect(first.items.map(row => row.sessionId)).toEqual(['b'])
  })

  it('reuses header discovery through Cordis service accessors until expiry, refresh, or a catalog change', async () => {
    const h = await harness(['a', 'b'].map(id => ({ id, phase: 'cold' as const })), 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100, listSnapshotLimit: 8 }
    await h.list.page({ paged: true }, policy)
    await h.list.page({ paged: true }, policy)
    await h.list.selected([brandString<SessionId>('b')])
    expect(h.listSessions).toHaveBeenCalledTimes(1)
    h.clock.now += 101
    await h.list.page({ paged: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(2)
    await h.list.page({ paged: true, fresh: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(3)
    const filter = vi.spyOn(h.ctx.sessionQuery, 'filterSessions')
    h.attach('a')
    await h.list.page({ paged: true }, policy)
    h.detach.get('a')!()
    await h.list.page({ paged: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(3)
    expect(filter.mock.calls).toEqual(Array.from({ length: 2 }, () => [[{ kind: 'id', values: ['a'] }], undefined]))
  })

  it('preserves the original discovery expiry and repairs multiple changed identities together', async () => {
    const h = await harness(['a', 'b'].map(id => ({ id, phase: 'cold' as const })), 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100 }
    await h.list.page({ paged: true }, policy)
    h.clock.now = 90
    h.attach('a')
    await h.list.page({ paged: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(1)
    h.clock.now = 101
    await h.list.page({ paged: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(2)
    const exact = vi.spyOn(h.ctx.sessionQuery, 'filterSessions')
    h.attach('b')
    h.detach.get('a')!()
    await h.list.page({ paged: true }, policy)
    expect(exact.mock.calls).toEqual(['b', 'a'].map(id => [[{ kind: 'id', values: [id] }], undefined]))
    expect(h.listSessions).toHaveBeenCalledTimes(2)
  })

  it('retains a persisted row after disposal and removes an ephemeral row from paged and named reads', async () => {
    const h = await harness(['a', 'b'].map(id => ({ id, phase: 'live' as const })), 0)
    const records = await h.listSessions()
    h.listSessions.mockClear()
    h.listSessions.mockImplementation(async () => records.slice())
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100, listInitialPerWorkspace: 10 }
    await h.list.page({ paged: true }, policy)
    h.detach.get('a')!()
    expect((await h.list.page({ paged: true }, policy)).items.map(row => row.sessionId)).toEqual(['a', 'b'])
    h.detach.get('b')!()
    const exact = vi.spyOn(h.ctx.sessionQuery, 'filterSessions')
    expect((await h.list.selected([brandString<SessionId>('a')])).map(row => row.sessionId)).toEqual(['a'])
    expect(exact).not.toHaveBeenCalled()
    records.splice(records.findIndex(row => row.header.id === 'b'), 1)
    expect(await h.list.selected([brandString<SessionId>('b')])).toEqual([])
    expect((await h.list.page({ paged: true }, policy)).items.map(row => row.sessionId)).toEqual(['a'])
    expect(h.listSessions).toHaveBeenCalledTimes(1)
  })

  it('uses discovery when a caller cannot read the changed identity', async () => {
    const h = await harness(['a', 'b'].map(id => ({ id, phase: 'cold' as const })), 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100 }
    await h.list.page({ paged: true }, policy)
    const exact = vi.spyOn(h.ctx.sessionQuery, 'filterSessions')
    vi.spyOn(h.ctx.remoteAccess, 'allows').mockImplementation(resource => resource.kind !== 'session' || resource.id !== 'a')
    h.attach('a')
    expect((await h.list.page({ paged: true }, policy)).items.map(row => row.sessionId)).toEqual(['b'])
    expect(exact).not.toHaveBeenCalled()
    expect(h.listSessions).toHaveBeenCalledTimes(2)
  })

  it('keeps fresh discovery when an older targeted repair completes after it', async () => {
    const h = await harness(['a', 'b'].map(id => ({ id, phase: 'cold' as const })), 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100, listInitialPerWorkspace: 10 }
    await h.list.page({ paged: true }, policy)
    h.attach('a')
    const gate = Promise.withResolvers<SessionRecord[]>()
    vi.spyOn(h.ctx.sessionQuery, 'filterSessions').mockImplementationOnce(() => gate.promise)
    const older = h.list.page({ paged: true }, policy)
    const fresh = await h.list.page({ paged: true, fresh: true }, policy)
    gate.resolve([])
    await older
    expect((await h.list.page({ paged: true }, policy)).items).toEqual(fresh.items)
    expect(h.listSessions).toHaveBeenCalledTimes(2)
  })

  it('discards a targeted repair crossed by another identity and retries a cancelled repair', async () => {
    const h = await harness(['a', 'b'].map(id => ({ id, phase: 'cold' as const })), 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100 }
    await h.list.page({ paged: true }, policy)
    const exact = vi.spyOn(h.ctx.sessionQuery, 'filterSessions')
    const controller = new AbortController()
    const reason = new Error('cancel exact metadata repair')
    exact.mockImplementationOnce(async () => { controller.abort(reason); return [] })
    h.attach('a')
    await expect(h.list.page({ paged: true }, policy, controller.signal)).rejects.toBe(reason)
    const gate = Promise.withResolvers<SessionRecord[]>()
    exact.mockImplementationOnce(() => gate.promise)
    const read = h.list.page({ paged: true }, policy)
    h.attach('b')
    gate.resolve([])
    await read
    await h.list.page({ paged: true }, policy)
    expect(exact).toHaveBeenCalledTimes(4)
    expect(exact.mock.calls.slice(-2)).toEqual(['a', 'b'].map(id => [[{ kind: 'id', values: [id] }], undefined]))
    expect(h.listSessions).toHaveBeenCalledTimes(1)
  })

  it('joins a startup metadata read while letting one browser cancel independently', async () => {
    const h = await harness([{ id: 'a', phase: 'cold' }], 0)
    const records = await h.listSessions()
    const gate = Promise.withResolvers<SessionRecord[]>()
    h.listSessions.mockClear()
    h.listSessions.mockImplementationOnce(() => gate.promise)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 2000 }
    h.list.warmDiscovery(0)
    expect(h.listSessions).not.toHaveBeenCalled()
    h.list.warmDiscovery(2000)
    const first = new AbortController()
    const abandoned = h.list.page({ paged: true }, policy, first.signal)
    const kept = h.list.page({ paged: true }, policy)
    first.abort()
    await expect(abandoned).rejects.toThrow()
    expect(h.listSessions.mock.calls[0]?.[0]?.aborted).toBe(false)
    gate.resolve(records)
    expect((await kept).items.map(row => row.sessionId)).toEqual(['a'])
    await h.list.page({ paged: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(1)
  })

  it('keeps the startup scan through multiple attachments and repairs only the distinct identities', async () => {
    const h = await harness(['a', 'b'].map(id => ({ id, phase: 'cold' as const })), 0)
    const records = await h.listSessions()
    h.listSessions.mockClear()
    const gate = Promise.withResolvers<SessionRecord[]>()
    h.listSessions.mockImplementationOnce(() => gate.promise)
    const exact = vi.spyOn(h.ctx.sessionQuery, 'filterSessions')
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 2000, listInitialPerWorkspace: 10 }
    h.list.warmDiscovery(2000)
    const first = h.list.page({ paged: true }, policy)
    h.attach('a')
    h.attach('b')
    h.detach.get('a')!()
    expect(h.listSessions.mock.calls[0]?.[0]?.aborted).toBe(false)
    gate.resolve(records)
    expect((await first).items.map(row => row.sessionId)).toEqual(['a', 'b'])
    await h.list.page({ paged: true }, policy)
    expect(exact.mock.calls).toEqual(['a', 'b'].map(id => [[{ kind: 'id', values: [id] }], undefined]))
    expect(h.listSessions).toHaveBeenCalledTimes(1)
  })

  it.each(['pending', 'completed'] as const)('rescans after more than one page of distinct changes to a %s discovery', async (state) => {
    const h = await harness(['a', 'b', 'c'].map(id => ({ id, phase: 'cold' as const })), 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 2000 }
    const gate = Promise.withResolvers<SessionRecord[]>()
    if (state === 'pending') {
      h.listSessions.mockImplementationOnce(() => gate.promise)
      h.list.warmDiscovery(2000)
    } else {
      await h.list.page({ paged: true }, policy)
    }
    const exact = vi.spyOn(h.ctx.sessionQuery, 'filterSessions')
    h.attach('a')
    h.attach('b')
    h.detach.get('a')!()
    h.attach('c')
    const page = await h.list.page({ paged: true }, policy)
    if (state === 'pending') {
      expect(h.listSessions.mock.calls[0]?.[0]?.aborted).toBe(true)
      gate.resolve([])
    }
    expect((await h.list.page({ paged: true }, policy)).items).toEqual(page.items)
    expect(h.listSessions).toHaveBeenCalledTimes(2)
    expect(exact).not.toHaveBeenCalled()
  })

  it('drops an in-flight warmup on query replacement', async () => {
    const h = await harness([{ id: 'a', phase: 'cold' }], 0)
    const gate = Promise.withResolvers<SessionRecord[]>()
    h.listSessions.mockImplementationOnce(() => gate.promise)
    h.list.warmDiscovery(2000)
    const oldSignal = h.listSessions.mock.calls[0]?.[0]
    await h.replaceSource()
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 2000 }
    expect((await h.list.page({ paged: true }, policy)).items.map(row => row.sessionId)).toEqual(['a'])
    expect(oldSignal?.aborted).toBe(true)
    gate.resolve([])
    await Promise.resolve()
    expect((await h.list.page({ paged: true }, policy)).items.map(row => row.sessionId)).toEqual(['a'])
    expect(h.listSessions).toHaveBeenCalledTimes(2)
  })

  it('serves indexed rows before the restart scan completes and reconciles a missing row', async () => {
    const h = await harness([{ id: 'a', phase: 'cold' }], 0)
    const indexed = await h.listSessions()
    const gate = Promise.withResolvers<SessionRecord[]>()
    h.listSessions.mockImplementationOnce(() => gate.promise)
    vi.spyOn(h.ctx.sessionQuery, 'readListIndex').mockResolvedValueOnce(indexed)
    h.list.warmDiscovery(2000)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 2000 }
    expect((await h.list.page({ paged: true }, policy)).items.map(row => row.sessionId)).toEqual(['a'])
    const fresh = h.list.page({ paged: true, fresh: true }, policy)
    gate.resolve([])
    expect((await fresh).items).toEqual([])
  })

  it('serves stale pages during one shared reconciliation and lets explicit refresh join it', async () => {
    const h = await harness([{ id: 'a', phase: 'cold' }], 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100 }
    await h.list.page({ paged: true }, policy)
    h.clock.now += 101
    const removed = vi.fn()
    h.ctx.on('api-session/removed', removed)
    const gate = Promise.withResolvers<SessionRecord[]>()
    h.listSessions.mockImplementationOnce(() => gate.promise)
    const pages = await Promise.all(Array.from({ length: 3 }, () => h.list.page({ paged: true }, policy)))
    expect(pages.map(page => page.items.length)).toEqual([1, 1, 1])
    const fresh = h.list.page({ paged: true, fresh: true }, policy)
    gate.resolve([])
    expect((await fresh).items).toEqual([])
    expect(removed).toHaveBeenCalledWith('a', true)
    expect(h.listSessions).toHaveBeenCalledTimes(2)
  })

  it('filters revoked access immediately while an expired discovery is being checked', async () => {
    const h = await harness(['a', 'b'].map(id => ({ id, phase: 'cold' as const })), 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100, listInitialPerWorkspace: 10 }
    expect((await h.list.page({ paged: true }, policy)).items).toHaveLength(2)
    const gate = Promise.withResolvers<SessionRecord[]>()
    h.listSessions.mockImplementationOnce(() => gate.promise)
    h.clock.now += 101
    vi.spyOn(h.ctx.remoteAccess, 'allows').mockImplementation(resource => resource.kind !== 'session' || resource.id !== 'a')
    try {
      expect((await h.list.page({ paged: true }, policy)).items.map(item => item.sessionId)).toEqual(['b'])
    } finally {
      gate.resolve([])
    }
  })

  it('retains discovery when a live summary changes during simultaneous first-page requests', async () => {
    const h = await harness([{ id: 'a', phase: 'live' }], 0)
    const records = await h.listSessions()
    const gate = Promise.withResolvers<undefined>()
    h.listSessions.mockClear()
    h.listSessions.mockImplementation(async () => { await gate.promise; return records })
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100 }
    const pages = [h.list.page({ paged: true }, policy), h.list.page({ paged: true }, policy)]
    const reads = h.listSessions.mock.calls.length
    h.ctx.emit('api-session/added', h.list.summaryFor(h.ctx.sessions.list()[0]!))
    gate.resolve(undefined)
    await Promise.all(pages)
    await h.list.page({ paged: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(reads)
  })

  it('retains an in-flight header scan and repairs intervening Session changes', async () => {
    const h = await harness([{ id: 'a', phase: 'cold' }], 0)
    const records = await h.listSessions()
    h.listSessions.mockClear()
    const gate = Promise.withResolvers<undefined>()
    h.listSessions.mockImplementationOnce(async () => { await gate.promise; return records })
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100 }
    const read = h.list.page({ paged: true }, policy)
    const exact = vi.spyOn(h.ctx.sessionQuery, 'filterSessions')
    h.attach('a')
    gate.resolve(undefined)
    await read
    await h.list.page({ paged: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(1)
    expect(exact).toHaveBeenCalledWith([{ kind: 'id', values: ['a'] }], undefined)
  })

  it('retains the last usable discovery when an explicit fresh read fails', async () => {
    const h = await harness([{ id: 'a', phase: 'cold' }], 0)
    const policy = { ...pagePolicy, listDiscoveryCacheMs: 100 }
    await h.list.page({ paged: true }, policy)
    h.listSessions.mockRejectedValueOnce(new Error('disk offline'))
    await expect(h.list.page({ paged: true, fresh: true }, policy)).rejects.toThrow('disk offline')
    await h.list.page({ paged: true }, policy)
    expect(h.listSessions).toHaveBeenCalledTimes(2)
  })

  it('pages one workspace independently and rejects another workspace cursor', async () => {
    const h = await harness(Array.from({ length: 6 }, (_, i) => ({ id: `row-${i}`, phase: 'cold' as const })), 0)
    const records = await h.listSessions()
    records.forEach((record, i) => {
      record.header = { ...record.header, createdAt: i, cwd: i % 2 === 0 ? '/a' : '/b' }
    })
    const first = await h.list.page({ paged: true }, { ...pagePolicy, listSnapshotLimit: 4 })
    expect(first.workspaceHasMore).toEqual(['/b', '/a'])
    const a = await h.list.page({ paged: true, cwd: '/a' }, { ...pagePolicy, listSnapshotLimit: 4 })
    expect(a.items.map(row => row.sessionId)).toEqual(['row-4', 'row-2'])
    await expect(h.list.page({ cwd: '/b', cursor: a.nextCursor! }, pagePolicy)).rejects.toThrow('another workspace')
    const last = await h.list.page({ cwd: '/a', cursor: a.nextCursor! }, pagePolicy)
    expect(last.items.map(row => row.sessionId)).toEqual(['row-0'])
    expect(last.nextCursor).toBeUndefined()
    expect(h.ctx.sessions.list()).toEqual([])
  })

  it.each<Phase>(['live', 'cold'])('keeps old %s blank rows within the workspace limit', async (phase) => {
    const h = await harness(['a', 'b', 'c', 'd'].map(id => ({ id, phase })), 0)
    const cache = phase === 'cold' ? h.ctx.sessionProjectionCache : h.ctx.sessionProjections
    vi.spyOn(cache, 'cachedSnapshot').mockReturnValue({
      asOfSeq: -1, values: { sessionListMetadata: { blank: true, lastPromptAt: null } },
    })
    const first = await h.list.page({ paged: true }, pagePolicy)
    expect(first.items.map(row => row.sessionId)).toEqual(['a'])
    expect(first.nextCursor).toBeDefined()
    if (phase === 'cold') expect(h.ctx.sessions.list()).toEqual([])
  })

  it('reads only explicit visible metadata targets without activating cold Sessions', async () => {
    const h = await harness(['a', 'b', 'c'].map(id => ({ id, phase: 'cold' as const })), 0)
    vi.spyOn(h.ctx.remoteAccess, 'allows').mockImplementation(resource => resource.kind !== 'session' || resource.id !== 'a')
    const selected = await h.list.selected([brandString<SessionId>('a'), brandString<SessionId>('b'), brandString<SessionId>('missing')])
    expect(selected.map(row => row.sessionId)).toEqual(['b'])
    expect(h.ctx.sessions.list()).toEqual([])
  })

  it('rejects cancelled selected metadata before checking visibility or querying storage', async () => {
    const h = await harness([{ id: 'hidden', phase: 'cold' }], 0)
    const allows = vi.spyOn(h.ctx.remoteAccess, 'allows').mockReturnValue(false)
    const query = vi.spyOn(h.ctx.sessionQuery, 'filterSessions')
    const controller = new AbortController()
    const reason = new Error('cancel selected metadata')
    controller.abort(reason)
    await expect(h.list.selected([brandString<SessionId>('hidden')], controller.signal)).rejects.toBe(reason)
    expect(allows).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    expect(h.listSessions).not.toHaveBeenCalled()
  })
  it('filters restricted Sessions before paging and rechecks retained pages', async () => {
    const h = await harness(['a', 'b', 'c'].map(id => ({ id, phase: 'cold' as const })), 0)
    const allows = vi.spyOn(h.ctx.remoteAccess, 'allows').mockImplementation(resource => resource.kind !== 'session' || resource.id !== 'a')
    const first = await h.list.page({ paged: true }, pagePolicy)
    expect(first.items.map(row => row.sessionId)).toEqual(['b'])
    expect(first.nextCursor).toBeDefined()
    allows.mockReturnValue(false)
    const last = await h.list.page({ cursor: first.nextCursor! }, pagePolicy)
    expect(last.items).toEqual([])
    expect(last.nextCursor).toBeUndefined()
  })

  it('keeps running rows first without moving every attached idle Session into the first page', async () => {
    const h = await harness(['a', 'b', 'c', 'd'].map(id => ({ id, phase: 'live' as const })), 0)
    vi.spyOn(h.ctx.sessionProjections, 'cachedSnapshot').mockReturnValue({
      asOfSeq: -1, values: { sessionListMetadata: { blank: false, lastPromptAt: null } },
    })
    h.agents.get('d')!.status = 'running'
    const first = await h.list.page({ paged: true }, pagePolicy)
    expect(first.items.map(row => row.sessionId)).toEqual(['a', 'd'])
    expect(first.nextCursor).toBeDefined()
  })
  it('serves each workspace newest first and reuses one scan for every continuation', async () => {
    const h = await harness(Array.from({ length: 6 }, (_, i) => ({ id: `row-${i}`, phase: 'cold' as const })), 0)
    const records = await h.listSessions()
    h.listSessions.mockClear()
    records.forEach((record, i) => {
      record.header = { ...record.header, createdAt: i, cwd: i % 2 === 0 ? '/a' : '/b' }
    })
    const cache = vi.spyOn(h.ctx.sessionProjectionCache, 'cachedSnapshot')
    const first = await h.list.page({ paged: true }, pagePolicy)
    expect(first.items.map(row => row.sessionId)).toEqual(['row-5', 'row-4'])
    expect(cache).toHaveBeenCalledTimes(8)
    expect(cache.mock.calls.slice(-2).map(([header]) => header.id)).toEqual(['row-5', 'row-4'])
    expect(cache.mock.calls.filter(([, keys]) => keys === h.ctx.sessionProjections.summaryKeys())).toHaveLength(2)
    const second = await h.list.page({ cursor: first.nextCursor! }, pagePolicy)
    const last = await h.list.page({ cursor: second.nextCursor! }, pagePolicy)
    expect([...first.items, ...second.items, ...last.items].map(row => row.sessionId))
      .toEqual(['row-5', 'row-4', 'row-3', 'row-2', 'row-1', 'row-0'])
    expect(last.nextCursor).toBeUndefined()
    expect(h.listSessions).toHaveBeenCalledTimes(1)
    expect(h.ctx.sessions.list()).toEqual([])
  })

  it('rejects malformed, expired, and evicted cursors', async () => {
    const h = await harness([{ id: 'one', phase: 'cold' }, { id: 'two', phase: 'cold' }], 0)
    await expect(h.list.page({ cursor: 'bad' }, pagePolicy)).rejects.toThrow('cursor expired or invalid')
    const first = await h.list.page({ paged: true }, pagePolicy)
    h.clock.now = 1001
    await expect(h.list.page({ cursor: first.nextCursor! }, pagePolicy)).rejects.toThrow('cursor expired or invalid')
    h.clock.now = 0
    const old = await h.list.page({ paged: true }, { ...pagePolicy, listSnapshotLimit: 1 })
    await h.list.page({ paged: true }, { ...pagePolicy, listSnapshotLimit: 1 })
    await expect(h.list.page({ cursor: old.nextCursor! }, pagePolicy)).rejects.toThrow('cursor expired or invalid')
  })

  it('keeps the full-list request complete and aborts page reads', async () => {
    const h = await harness([{ id: 'one', phase: 'cold' }, { id: 'two', phase: 'cold' }], 0)
    expect(await h.list.list()).toHaveLength(2)
    const controller = new AbortController()
    controller.abort(new Error('cancel listing'))
    await expect(h.list.page({ paged: true }, pagePolicy, controller.signal)).rejects.toThrow('cancel listing')
  })
})

describe('Session-list work slices', () => {
  it.each<Phase>(['live', 'cold'])('keeps cheap %s summaries in one synchronous slice', async (phase) => {
    const h = await harness([{ id: 'first', phase }, { id: 'middle', phase }, { id: 'last', phase }], 2)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    h.observer.summary = (_phase, id) => {
      if (id !== 'first') return
      queueMicrotask(() => { h.trace.push('microtask') })
      betweenRows(() => { h.trace.push('immediate') })
    }

    await h.list.list()
    expect(yieldWork).not.toHaveBeenCalled()
    expect(h.trace).toEqual([`${phase}:first`, `${phase}:middle`, `${phase}:last`, 'microtask'])
    await new Promise<void>((resolve) => { betweenRows(resolve) })
    expect(h.trace.at(-1)).toBe('immediate')
  })

  it('accumulates work across both phases and resets the deadline after waiting', async () => {
    const h = await harness([{ id: 'first', phase: 'live' }, { id: 'second', phase: 'cold' }, { id: 'last', phase: 'cold' }], 4)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    h.observer.summary = (_phase, id) => {
      if (id !== 'first') return
      betweenRows(() => {
        h.clock.now += 1_000
        h.trace.push('other-work')
      })
    }

    await h.list.list()
    expect(h.trace).toEqual(['live:first', 'cold:second', 'other-work', 'cold:last'])
    expect(yieldWork).toHaveBeenCalledTimes(1)
  })

  it('honors an overridden budget without yielding early', async () => {
    const h = await harness([{ id: 'first', phase: 'cold' }, { id: 'last', phase: 'cold' }], 10, 16)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    h.observer.summary = (_phase, id) => {
      if (id === 'first') betweenRows(() => { h.trace.push('other-work') })
    }
    await h.list.list()
    expect(h.trace).toEqual(['cold:first', 'cold:last', 'other-work'])
    expect(yieldWork).toHaveBeenCalledTimes(1)
  })

  it('includes skipped-record classification in the work budget', async () => {
    const h = await harness([
      { id: 'first', phase: 'cold', cwd: false },
      { id: 'second', phase: 'cold', cwd: false },
      { id: 'last', phase: 'cold', cwd: false },
    ], 0)
    const controller = new AbortController()
    const reason = new Error('stop classification')
    const get = h.ctx.sessions.get.bind(h.ctx.sessions)
    const lookup = vi.spyOn(h.ctx.sessions, 'get').mockImplementation((id) => {
      h.clock.now += 4
      if (id === brandString<SessionId>('first')) betweenRows(() => { controller.abort(reason) })
      return get(id)
    })
    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(h.trace).toEqual([])
  })

  it.each(['first', 'last'])('honors synchronous cancellation in the %s cheap row without yielding', async (abortAt) => {
    const h = await harness([{ id: 'first', phase: 'cold' }, { id: 'last', phase: 'cold' }], 0)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    const controller = new AbortController()
    const reason = new Error('stop without waiting')
    h.observer.summary = (_phase, id) => { if (id === abortAt) controller.abort(reason) }
    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(yieldWork).not.toHaveBeenCalled()
    expect(h.trace).toEqual(abortAt === 'first' ? ['cold:first'] : ['cold:first', 'cold:last'])
  })

  it('resolves default and overridden budgets', () => {
    expect(SessionController.Config({}).listWorkSliceMs).toBe(16)
    expect(SessionController.Config({ listWorkSliceMs: 32 })).toMatchObject({ listWorkSliceMs: 32 })
  })

  it('rejects the nativeOpen field that moved to workspace-files', () => {
    // @ts-expect-error -- a profile written for an earlier release can still carry the moved field.
    expect(() => SessionController.Config({ nativeOpen: false })).toThrow('expected nullable')
  })

  it('routes an overridden budget through the public Session Controller', async () => {
    const h = await harness([{ id: 'first', phase: 'cold' }, { id: 'middle', phase: 'cold' }, { id: 'last', phase: 'cold' }], 4)
    const dispose = (): void => {}
    h.ctx.provide('typert', {
      lookups: { configure: () => dispose },
      contexts: { configureHost: () => dispose },
      resources: { register: () => dispose },
    } as never)
    h.ctx.provide('fileUploads', { registerAgentResolver: () => dispose } as never)
    h.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) } as never)
    h.ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
    const controller = await createSessionTestController(h.ctx, {
      listWorkSliceMs: 4,
      defaultModelSelection: () => ({ provider: 'test', model: 'test' }), cwd: '/tmp',
    })
    const yieldWork = vi.spyOn(scheduler, 'yield')
    const result = await controller.list({}, new AbortController().signal)
    expect(result.items).toHaveLength(3)
    expect(yieldWork).toHaveBeenCalledTimes(3)
  })

  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid work-slice budget %s', (listWorkSliceMs) => {
    expect(() => SessionController.Config({ listWorkSliceMs })).toThrow()
  })

  it.each<Phase>(['live', 'cold'])('yields between %s summaries that each exhaust the work slice', async (phase) => {
    const h = await harness([{ id: 'first', phase }, { id: 'middle', phase }, { id: 'last', phase }])
    h.observer.summary = (_phase, id) => { betweenRows(() => { h.trace.push(`immediate:${id}`) }) }

    const items = await h.list.list()
    h.trace.push('resolved')

    expect(h.trace).toEqual([
      `${phase}:first`, 'immediate:first', `${phase}:middle`, 'immediate:middle',
      `${phase}:last`, 'immediate:last', 'resolved',
    ])
    expect(items.map(item => item.sessionId)).toEqual(['first', 'middle', 'last'])
  })

  it.each([
    { phase: 'live', abortAt: 'first' },
    { phase: 'live', abortAt: 'last' },
    { phase: 'cold', abortAt: 'first' },
    { phase: 'cold', abortAt: 'last' },
  ] as const)('preserves cancellation after the $abortAt $phase row', async ({ phase, abortAt }) => {
    const h = await harness([{ id: 'first', phase }, { id: 'middle', phase }, { id: 'last', phase }])
    const lookup = vi.spyOn(h.ctx.sessions, 'get')
    const controller = new AbortController()
    const reason = { cancellation: `${phase}-${abortAt}` }
    h.observer.summary = (_phase, id) => {
      if (id === abortAt) betweenRows(() => { controller.abort(reason) })
    }

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.trace).toEqual(abortAt === 'first'
      ? [`${phase}:first`]
      : [`${phase}:first`, `${phase}:middle`, `${phase}:last`])
    expect(h.listSessions).toHaveBeenCalledExactlyOnceWith(controller.signal)
    if (phase === 'live' && abortAt === 'first') {
      expect(lookup).toHaveBeenCalledExactlyOnceWith(brandString<SessionId>('first'))
    }
  })

  it('does not start cold summaries after cancellation during the last live row', async () => {
    const h = await harness([{ id: 'cold', phase: 'cold' }, { id: 'live', phase: 'live' }])
    const controller = new AbortController()
    const reason = new Error('cancel before cold phase')
    h.observer.summary = (phase) => {
      if (phase === 'live') betweenRows(() => { controller.abort(reason) })
    }

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.trace).toEqual(['live:live'])
  })

  it('rejects a pre-aborted request before querying headers', async () => {
    const h = await harness([{ id: 'live', phase: 'live' }])
    const controller = new AbortController()
    const reason = new Error('already cancelled')
    controller.abort(reason)

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.listSessions).not.toHaveBeenCalled()
    expect(h.trace).toEqual([])
  })

  it('checks cancellation after the header query before summarizing any row', async () => {
    const h = await harness([{ id: 'cold', phase: 'cold' }])
    const controller = new AbortController()
    const reason = new Error('query cancelled')
    h.listSessions.mockImplementation(async () => {
      controller.abort(reason)
      return []
    })

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.trace).toEqual([])
  })

  it('returns an empty list without invoking a summary', async () => {
    const h = await harness([])
    await expect(h.list.list()).resolves.toEqual([])
    expect(h.trace).toEqual([])
  })

  it('omits cwd-less cold rows but retains cwd-less attached Sessions', async () => {
    const h = await harness([
      { id: 'omitted-first', phase: 'cold', cwd: false },
      { id: 'visible-cold', phase: 'cold' },
      { id: 'visible-live', phase: 'live', cwd: false },
      { id: 'omitted-last', phase: 'cold', cwd: false },
    ])

    const items = await h.list.list()

    expect(h.trace).toEqual(['live:visible-live', 'cold:visible-cold'])
    expect(items.map(item => item.sessionId)).toEqual(['visible-live', 'visible-cold'])
    expect(items[0]).not.toHaveProperty('cwd')
  })

  it('keeps live-before-cold stable ties despite interleaved query order', async () => {
    const h = await harness([
      { id: 'cold-a', phase: 'cold' }, { id: 'live-a', phase: 'live' },
      { id: 'cold-b', phase: 'cold' }, { id: 'live-b', phase: 'live' },
    ])

    const items = await h.list.list()

    expect(h.trace).toEqual(['live:live-a', 'live:live-b', 'cold:cold-a', 'cold:cold-b'])
    expect(items.map(item => item.sessionId)).toEqual(['live-a', 'live-b', 'cold-a', 'cold-b'])
    expect(items.map(item => item.updatedAt)).toEqual([100, 100, 100, 100])
  })

  it('observes later attachment and status changes without reclassifying queued cold rows', async () => {
    const h = await harness([
      { id: 'queued', phase: 'cold' }, { id: 'first', phase: 'live' },
      { id: 'removed', phase: 'live' }, { id: 'promoted', phase: 'cold' },
      { id: 'status', phase: 'live' },
    ])
    h.observer.summary = (_phase, id) => {
      if (id !== 'first') return
      betweenRows(() => {
        h.detach.get('removed')!()
        h.attach('queued')
        h.attach('promoted')
        h.agents.get('first')!.status = 'running'
        h.agents.get('promoted')!.status = 'running'
        h.agents.get('status')!.status = 'running'
      })
    }

    const items = await h.list.list()

    expect(h.trace).toEqual(['live:first', 'live:promoted', 'live:status', 'cold:queued', 'cold:removed'])
    expect(items.map(({ sessionId, agentAvailable, running }) => ({ sessionId, agentAvailable, running }))).toEqual([
      { sessionId: 'first', agentAvailable: true, running: false },
      { sessionId: 'promoted', agentAvailable: true, running: true },
      { sessionId: 'status', agentAvailable: true, running: true },
      { sessionId: 'queued', agentAvailable: false, running: false },
      { sessionId: 'removed', agentAvailable: false, running: false },
    ])
    expect(h.ctx.agents.get(brandString<SessionId>('queued'))).toBeDefined()
    expect(h.ctx.sessions.get(brandString<SessionId>('removed'))).toBeUndefined()
  })
})
