/** Real WebSocket loss without replacing Client plugins or navigating the page. */
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { chromium, type WebSocketRoute } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type {} from '@deepseek-ai/dsh-session-title'
import { launchWebScaffold, readPersistedEvents, seedSession, watchConsole } from './scaffold.ts'
import { newEnglishPage, saveFailureShot, writeComposerDraft } from './support.ts'

it.each([false, true])('retains the mounted application across WebSocket recovery with an active Session: %s', async (activeSession) => {
  const scaffold = await launchWebScaffold({
    extraOverlayPath: fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url)),
  })
  onTestFinished(() => scaffold.close())
  const title = 'Connection recovery session'
  const draft = 'Unsent draft retained across connection recovery'
  if (activeSession) {
    const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    const seed = fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url))
    const sessionId = await seedSession(scaffold, await readFile(seed, 'utf8'), 'connection-recovery-session')
    await workspace.attachSession(sessionId)
    await scaffold.ctx.sessionController.rename({ sessionId, title })
  }
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const console = watchConsole(page)
  onTestFailed(() => saveFailureShot(page, 'web-e2e-connection-recovery'))
  const sockets: { client: WebSocketRoute; server: WebSocketRoute }[] = []
  let readyFrames = 0
  let sessionBaselines = 0
  await page.routeWebSocket('**/api/remote.mux', (client) => {
    const server = client.connectToServer()
    sockets.push({ client, server })
    const endpoints = new Map<string, string>()
    client.onMessage((message) => {
      if (typeof message === 'string') {
        const frame = JSON.parse(message) as { type?: string; streamId: string; endpoint: string }
        if (frame.type === 'open') endpoints.set(frame.streamId, frame.endpoint)
      }
      server.send(message)
    })
    server.onMessage((message) => {
      if (typeof message === 'string') {
        const frame = JSON.parse(message) as { type?: string; streamId: string; value?: { type?: string } }
        if (frame.type === 'item' && frame.value?.type === 'ready') readyFrames++
        if (frame.type === 'item' && endpoints.get(frame.streamId) === 'session/follow'
          && frame.value?.type === 'snapshot') sessionBaselines++
      }
      client.send(message)
    })
  })
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  if (activeSession) {
    await page.getByRole('treeitem').filter({ has: page.getByText(title, { exact: true }) }).click({ timeout: 20_000 })
    await writeComposerDraft(page, composer, draft)
    await expect.poll(() => sessionBaselines).toBeGreaterThan(0)
  } else {
    await page.getByText('Into the Unknown', { exact: true }).waitFor({ timeout: 20_000 })
  }
  await expect.poll(() => readyFrames).toBeGreaterThan(0)
  const root = await page.locator('[data-slot="root"]').elementHandle()
  expect(root).not.toBeNull()
  let navigations = 0
  page.on('framenavigated', () => { navigations++ })

  for (let attempt = 0; attempt < 3; attempt++) {
    const previousReady = readyFrames
    const previousBaseline = sessionBaselines
    const active = sockets.at(-1)!
    await Promise.all([
      active.client.close({ code: 1012, reason: 'test connection loss' }),
      active.server.close({ code: 1012, reason: 'test connection loss' }),
    ])
    await expect.poll(() => readyFrames, { timeout: 20_000 }).toBeGreaterThan(previousReady)
    if (activeSession) {
      await expect.poll(() => sessionBaselines, { timeout: 20_000 }).toBeGreaterThan(previousBaseline)
    }
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) })
    }))
    expect(await root!.evaluate(element => element.isConnected)).toBe(true)
    expect(console.pageErrors).toEqual([])
    if (activeSession) expect(await composer.textContent()).toBe(draft)
  }

  expect(navigations).toBe(0)
  if (!activeSession) expect(await page.getByText('Into the Unknown', { exact: true }).isVisible()).toBe(true)
})

it('keeps a persisted title visible while a reconnected Web Client refreshes its catalog', async () => {
  const browser = await chromium.launch()
  const scaffold = await launchWebScaffold({}).catch(async (error: unknown) => {
    await browser.close()
    throw error
  })
  onTestFinished(async () => {
    try {
      await browser.close()
    } finally {
      await scaffold.close()
    }
  })
  const fixture = await readFile(fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url)), 'utf8')
  const id = await seedSession(scaffold, fixture, 'isolated-reconnect-title')
  const events = await readPersistedEvents(scaffold, id)
  const title = events.findLast(event => event.type === 'session/title')
  if (title?.type !== 'session/title') throw new Error('The canonical fixture needs a recorded title')
  const handle = await scaffold.ctx.sessionPersistence.open(id, 'read')
  const { header, inheritedEventCount } = handle
  await handle.close()
  const cache = scaffold.ctx.sessionProjectionCache
  expect(cache.coldSnapshot(header, inheritedEventCount, events).values.title).toBe(title.data.title)
  await expect.poll(() => cache.cachedSnapshot(header, ['title'])?.values.title).toBe(title.data.title)
  const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
  await workspace.attachSession(id)

  const page = await newEnglishPage(browser)
  const sockets: { client: WebSocketRoute; server: WebSocketRoute }[] = []
  let readyFrames = 0
  let deferRefresh = false
  let refreshSeen = false
  const allowRefresh = Promise.withResolvers<undefined>()
  await page.addInitScript(({ workspaceId }) => {
    localStorage.setItem('dsh.workspace.view.v5', JSON.stringify({
      groupBy: 'workspace', orderBy: 'updated', groupExpansion: { [workspaceId]: true }, sessionOrderByAccount: {},
    }))
  }, { workspaceId: workspace.id })
  await page.routeWebSocket('**/api/remote.mux', (client) => {
    const server = client.connectToServer()
    sockets.push({ client, server })
    client.onMessage((message) => { server.send(message) })
    server.onMessage((message) => {
      if (typeof message === 'string') {
        const frame = JSON.parse(message) as { type?: string; value?: { type?: string } }
        if (frame.type === 'item' && frame.value?.type === 'ready') readyFrames++
      }
      client.send(message)
    })
  })
  await page.route('**/api/session/list', async (route) => {
    if (deferRefresh) {
      refreshSeen = true
      await allowRefresh.promise
    }
    await route.continue()
  })
  const isList = (response: { url(): string; ok(): boolean }) => response.url().endsWith('/api/session/list') && response.ok()
  const initialList = page.waitForResponse(isList)
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  const listPage = await (await initialList).text()
  expect(listPage).toContain(JSON.stringify(title.data.title))
  const expand = page.getByRole('button', { name: 'Open sidebar', exact: true })
  if (await expand.count() !== 0) await expand.click()
  const row = page.locator('[data-row-key="session:isolated-reconnect-title"]')
  const titled = row.getByText(title.data.title, { exact: true })
  await expect.poll(() => titled.count(), { timeout: 15_000 }).toBe(1)
  await expect.poll(() => readyFrames, { timeout: 15_000 }).toBeGreaterThan(0)
  const ready = readyFrames
  const refreshedList = page.waitForResponse(isList)
  deferRefresh = true
  try {
    const socket = sockets.at(-1)
    if (socket === undefined) throw new Error('No auth WebSocket was opened')
    await Promise.all([
      socket.client.close({ code: 1012, reason: 'test connection loss' }),
      socket.server.close({ code: 1012, reason: 'test connection loss' }),
    ])
    await expect.poll(() => readyFrames, { timeout: 15_000 }).toBeGreaterThan(ready)
    await expect.poll(() => refreshSeen, { timeout: 15_000 }).toBe(true)
    await page.evaluate(async () => {
      await new Promise<undefined>((resolve) => {
        requestAnimationFrame(() => { requestAnimationFrame(() => { resolve(undefined) }) })
      })
    })
    expect(await titled.count()).toBe(1)
  } finally {
    deferRefresh = false
    allowRefresh.resolve(undefined)
  }
  expect(await (await refreshedList).text()).toContain(JSON.stringify(title.data.title))
  await expect.poll(() => titled.count(), { timeout: 15_000 }).toBe(1)
})
