// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-ui-renderer/src/client/bind.ts'
import { SessionModelBadge, type SessionModelBadgeProps } from '../src/client/SessionModelBadge.tsx'
import { SessionModelHover, type SessionModelHoverProps } from '../src/client/SessionModelHover.tsx'
import { en } from '../src/client/locales.ts'

const SESSION = 'model-row' as SessionId

afterEach(cleanup)

function store(state: SessionListState) {
  return createSnapshotStore<SessionListState>(state)
}

function withSelection(provider: string, model: string, next = true): SessionListState {
  const selection = { provider, model }
  return {
    ids: [SESSION],
    byId: {},
    phase: 'ready',
    projectionsBySession: {
      [SESSION]: {
        values: { modelSelection: next ? { lastUsed: null, next: selection } : { lastUsed: selection, next: null } },
        state: 'ready',
        error: null,
      },
    },
  }
}

function renderBadge(state: SessionListState): HTMLElement {
  const props = {
    sessionId: SESSION,
    useSessions: bindSnapshotSelector(store(state)),
    t: makeTranslate(en),
  } as SessionModelBadgeProps
  return render(<SessionModelBadge {...props} />).container
}

function renderHover(state: SessionListState): HTMLElement {
  const props = {
    sessionId: SESSION,
    useSessions: bindSnapshotSelector(store(state)),
  } as SessionModelHoverProps
  return render(<SessionModelHover {...props} />).container
}

describe('Session row model badge', () => {
  it('marks the row with the vendor artwork and names the exact model', () => {
    const badge = renderBadge(withSelection('codex', 'gpt-5.6-sol'))
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Current model OpenAI · gpt-5.6-sol')
    expect(badge.querySelector('[data-session-model-brand="codex"]')).not.toBeNull()
    expect(badge.querySelector('svg path')).not.toBeNull()
  })

  it('draws the generic model glyph for a provider without artwork', () => {
    const badge = renderBadge(withSelection('typesafe', 'jev-1.13'))
    expect(badge.querySelector('svg[data-icon]')).not.toBeNull()
    expect(badge.querySelector('svg path')).toBeNull()
  })

  it('marks the last recorded model while no switch is pending', () => {
    renderBadge(withSelection('claude', 'claude-opus-5', false))
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Current model Claude · claude-opus-5')
  })

  it('marks nothing for a row whose Session records no model yet', () => {
    expect(renderBadge({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }).childElementCount).toBe(0)
  })
})

describe('Session row model hover line', () => {
  it('spells out the vendor and model beside a smaller mark', () => {
    const card = renderHover(withSelection('codex', 'gpt-5.6-sol'))
    expect(card.textContent).toContain('OpenAI · gpt-5.6-sol')
    expect(card.querySelector('svg path')).not.toBeNull()
  })

  it('renders no line for a row whose Session records no model yet', () => {
    expect(renderHover({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }).childElementCount).toBe(0)
  })
})
