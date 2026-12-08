// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ChatNavigation, type ChatNavigationInput } from '../src/client/chat/use-chat-navigation.ts'
import { ChatReading } from '../src/client/chat/use-chat-reading.ts'
import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'
import { ScrollFollow } from '../src/client/chat/use-scroll-follow.ts'

function fixture(followingTail = false) {
  const viewport = new ChatViewport()
  vi.spyOn(viewport, 'confirmHistoryStart').mockReturnValue(true)
  const mode = vi.spyOn(viewport, 'historyConsumption').mockReturnValue('native')
  const reading = new ChatReading(viewport, { read: () => null, save: () => {} }, {
    initialized: true, followingTail, activeTurn: 1,
  }, () => {}, new ScrollFollow(followingTail, 24))
  const loadOlder = vi.fn()
  const consumeOlder = vi.fn(() => true)
  const onIntent = vi.fn()
  let input: ChatNavigationInput = {
    isOpen: true, firstSeq: SessionSeq(20), hasMore: true, loadingOlder: false,
    historyLoadStatus: 'idle', loadOlder, consumeOlder, loadThrough: async () => {},
  }
  const navigation = new ChatNavigation(viewport, reading, input, () => {}, onIntent)
  const check = () => {
    navigation.requestHistoryCheck()
    vi.advanceTimersByTime(20)
  }
  const ready = () => {
    input = { ...input, historyLoadStatus: 'pendingConsumption' }
    navigation.setInput(input)
  }
  return { viewport, navigation, reading, mode, loadOlder, consumeOlder, onIntent, check, ready }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('history consumption intent', () => {
  it.each(['motion', 'pointer', 'unavailable', 'touch', 'inner-scroll'] as const)('continues automatic consumption after %s clears', (blocker) => {
    const h = fixture()
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.ready()
    h.mode.mockReturnValue(blocker)
    h.check()
    expect(h.onIntent).toHaveBeenLastCalledWith('auto')
    expect(h.consumeOlder).not.toHaveBeenCalled()
    h.mode.mockReturnValue('native')
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    expect(h.onIntent).toHaveBeenLastCalledWith('none')
    h.navigation.dispose()
  })

  it('loads after an upward gesture on a short opening already at the top', () => {
    const h = fixture(true)
    h.check()
    expect(h.loadOlder).not.toHaveBeenCalled()
    h.navigation.requestHistoryFromTop()
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.ready()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it.each(['motion', 'touch', 'pointer', 'inner-scroll', 'unavailable'] as const)(
    'uses baseline manual paging for a cached page without consulting the automatic %s gate', (blocker) => {
      const h = fixture()
      h.ready()
      h.mode.mockReturnValue(blocker)
      const begin = vi.spyOn(h.viewport, 'beginManualPaging')
      h.navigation.loadEarlier()
      h.check()
      expect(h.mode).not.toHaveBeenCalled()
      expect(begin).toHaveBeenCalledOnce()
      expect(h.loadOlder).not.toHaveBeenCalled()
      expect(h.consumeOlder).toHaveBeenCalledOnce()
      expect(h.onIntent).toHaveBeenLastCalledWith('none')
      h.navigation.dispose()
    },
  )

  it('joins a pending automatic request when clicked and consumes once after it returns', () => {
    const h = fixture()
    h.check()
    h.navigation.loadEarlier()
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.ready()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(h.onIntent).toHaveBeenLastCalledWith('none')
    h.navigation.dispose()
  })

  it.each(['touch', 'inner-scroll'] as const)('keeps %s ahead of an active motion blocker', (input) => {
    const viewport = new ChatViewport()
    const root = document.createElement('div')
    const inner = document.createElement('div')
    inner.dataset.stepProcessBody = ''
    root.append(inner)
    document.body.append(root)
    viewport.attach(root, root)
    vi.spyOn(viewport.motion, 'active').mockReturnValue(true)
    if (input === 'touch') root.dispatchEvent(new Event('touchstart', { bubbles: true }))
    else inner.dispatchEvent(new Event('scroll'))
    expect(viewport.historyConsumption()).toBe(input)
    viewport.detach()
    root.remove()
  })

  it('keeps a cached page on a fresh view until an upward gesture or click', () => {
    const h = fixture()
    h.ready()
    h.check()
    expect(h.consumeOlder).not.toHaveBeenCalled()
    h.navigation.requestHistoryFromTop()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it('retains the old row at the same height when a short opening gains a scroll range', () => {
    const viewport = new ChatViewport()
    const scroller = document.createElement('div')
    const row = document.createElement('div')
    const spacer = document.createElement('div')
    row.dataset.chatAnchorKey = 'old'
    row.dataset.chatPagingAnchor = ''
    row.textContent = 'Old message'
    spacer.dataset.chatTurnSpacer = ''
    scroller.append(row, spacer)
    let contentHeight = 400
    let rowTop = 50
    Object.defineProperties(scroller, {
      clientHeight: { value: 400 },
      scrollHeight: { get: () => contentHeight + (Number.parseFloat(spacer.style.height) || 0) },
    })
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, rowTop - scroller.scrollTop, 100, 50))
    viewport.attach(scroller, scroller)
    try {
      expect(viewport.beginHistoryPrepend()).toBe(true)
      contentHeight = 700
      rowTop = 500
      expect(viewport.finishHistoryPrepend()?.position?.anchorTop).toBe(50)
      expect(scroller.scrollTop).toBe(450)
      expect(spacer.style.height).toBe('150px')
    } finally {
      viewport.detach()
    }
  })
})
