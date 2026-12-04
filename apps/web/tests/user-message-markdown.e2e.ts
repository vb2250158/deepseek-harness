/** A recorded user message renders as Markdown in the assembled Web chat. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('../../../snapshots/web/user-message-markdown', import.meta.url))
const MODE = webSnapshotMode()
const SESSION_ID = 'user-message-markdown'

it.skipIf(MODE === 'record')('renders headings and a list in a recorded user message', async () => {
  const scaffold = await launchWebScaffold({})
  try {
    const recording = await readFile(join(SNAPSHOT_DIR, 'session.v4.jsonl'), 'utf8')
    await seedSession(scaffold, recording, SESSION_ID)
    const browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    try {
      const tripwire = watchConsole(page)
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      const workspace = page.locator('[data-row-key^="workspace:"]').first()
      if (await workspace.getAttribute('aria-expanded') === 'false') await workspace.click()
      await page.locator(`[data-row-key="session:${SESSION_ID}"]`).click()

      const bubble = page.locator('[data-message-bubble]')
      await bubble.getByRole('heading', { name: '消息源', level: 2 }).waitFor()
      expect(await bubble.getByRole('heading').allTextContents()).toEqual(['消息源', '消息内容'])
      expect(await bubble.getByRole('listitem').count()).toBe(2)
      expect(await bubble.locator('strong').textContent()).toBe('消息端')
      expect(await bubble.locator('code').textContent()).toBe('sample-session-rabilink-phone-0123456789abcdef0123456789abcdef')
      await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'ui.expected.md'), await bubble.ariaSnapshot(), MODE)
      await page.setViewportSize({ width: 390, height: 844 })
      expect(await bubble.evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(
        await bubble.evaluate(element => element.clientWidth),
      )
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
      await assertFixtureInventory(SNAPSHOT_DIR, ['session.v4.jsonl', 'ui.expected.md'])
    } catch (error: unknown) {
      await saveFailureShot(page, 'web-e2e-user-message-markdown')
      throw error
    } finally {
      await browser.close()
    }
  } finally {
    await scaffold.close()
  }
}, 120_000)
