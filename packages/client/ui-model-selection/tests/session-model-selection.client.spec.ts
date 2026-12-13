import { describe, expect, it } from 'vitest'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { BRAND_PATHS } from '../src/client/brand-artwork.ts'
import { providerBrand, providerLabel } from '../src/client/provider-brand.ts'
import { selectSessionModel } from '../src/client/session-model-selection.ts'

const SESSION = 'model-row' as SessionId
const OTHER = 'other-row' as SessionId

function list(
  projections: SessionListState['projectionsBySession'] = {},
  byId: SessionListState['byId'] = {},
): SessionListState {
  return { ids: [], byId, phase: 'ready', projectionsBySession: projections }
}

describe('provider brand routes', () => {
  it('maps each vendor route to its artwork and display name', () => {
    expect(providerBrand('deepseek-official')).toEqual({ brand: 'deepseek', label: 'DeepSeek' })
    expect(providerBrand('openai-codex')).toEqual({ brand: 'openai', label: 'OpenAI' })
    expect(providerBrand('codex')).toEqual({ brand: 'openai', label: 'OpenAI' })
    expect(providerBrand('claude')).toEqual({ brand: 'anthropic', label: 'Claude' })
    expect(providerBrand('gemini')).toEqual({ brand: 'google', label: 'Google' })
    expect(providerBrand('grok')).toEqual({ brand: 'xai', label: 'xAI' })
    expect(providerBrand('moonshotai-cn')).toEqual({ brand: 'moonshot', label: 'Moonshot AI' })
    expect(providerBrand('kimi-coding')).toEqual({ brand: 'kimi', label: 'Kimi' })
    expect(providerBrand('copilot')).toEqual({ brand: 'copilot', label: 'GitHub Copilot' })
    expect(providerBrand('qwen-token-plan-individual-cn')).toEqual({ brand: 'qwen', label: 'Qwen' })
    expect(providerBrand('xiaomi-token-plan-ams')).toEqual({ brand: 'xiaomi', label: 'Xiaomi' })
  })

  it('draws every mapped brand from artwork the module carries', () => {
    const routes = [
      'deepseek-official', 'openai', 'anthropic', 'google', 'xai', 'moonshotai', 'kimi-coding', 'mistral',
      'github-copilot', 'qwen-token-plan', 'minimax', 'openrouter', 'nvidia', 'vercel-ai-gateway', 'meta',
      'cloudflare-workers-ai', 'xiaomi',
    ]
    for (const route of routes) {
      const brand = providerBrand(route)
      expect(brand).toBeDefined()
      expect(BRAND_PATHS[brand!.brand].length).toBeGreaterThan(10)
    }
  })

  it('leaves an unrecognized route unbranded and named by its own id', () => {
    expect(providerBrand('typesafe')).toBeUndefined()
    expect(providerLabel('typesafe')).toBe('typesafe')
    expect(providerLabel('openai')).toBe('OpenAI')
  })
})

describe('Session row model selection', () => {
  it('prefers the pending choice over the last recorded one', () => {
    const state = list({
      [SESSION]: {
        values: { modelSelection: { lastUsed: { provider: 'openai', model: 'gpt-5.6-sol' }, next: { provider: 'claude', model: 'claude-opus-5' } } },
        state: 'ready',
        error: null,
      },
    })
    expect(selectSessionModel(state, SESSION)).toEqual({ provider: 'claude', model: 'claude-opus-5' })
  })

  it('falls back to the last recorded choice while no next one is pending', () => {
    const state = list({
      [SESSION]: {
        values: { modelSelection: { lastUsed: { provider: 'openai', model: 'gpt-5.6-luna' }, next: null } },
        state: 'ready',
        error: null,
      },
    })
    expect(selectSessionModel(state, SESSION)).toEqual({ provider: 'openai', model: 'gpt-5.6-luna' })
  })

  it('reads the listed summary when the control value has not arrived', () => {
    const state = list({}, {
      [SESSION]: {
        id: SESSION, title: SESSION, displayTitle: SESSION, running: false, blank: false, updatedAt: 1, retainedBy: {},
        projectionValues: { modelSelection: { lastUsed: { provider: 'deepseek', model: 'deepseek-v4' }, next: null } },
      },
    })
    expect(selectSessionModel(state, SESSION)).toEqual({ provider: 'deepseek', model: 'deepseek-v4' })
  })

  it('reports no model for a Session that records none, or is absent from the list', () => {
    expect(selectSessionModel(list(), SESSION)).toBeUndefined()
    expect(selectSessionModel(list({
      [SESSION]: {
        values: { modelSelection: { lastUsed: null, next: null } },
        state: 'ready',
        error: null,
      },
    }), SESSION)).toBeUndefined()
    expect(selectSessionModel(list({}, {
      [SESSION]: {
        id: SESSION, title: SESSION, displayTitle: SESSION, running: false, blank: false, updatedAt: 1, retainedBy: {},
      },
    }), OTHER)).toBeUndefined()
  })
})
