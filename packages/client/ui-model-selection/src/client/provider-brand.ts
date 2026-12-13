/**
 * Provider route → the brand mark a Session row shows for its model
 * selection, plus the display name that names it in text.
 *
 * Routes are Host-owned ids: the `pi-ai` provider ids, the subscription
 * routes beside them, and the DeepSeek account and API-key routes. Routes span
 * several ids per vendor (`openai`, `openai-codex`, and `codex` all reach
 * OpenAI; `xiaomi-token-plan-cn` reaches Xiaomi), so the table names each one.
 * A route this module does not know keeps its own id as its label and renders
 * the generic model glyph: an unrecognized vendor is still a model choice, and
 * guessing a brand for it would misreport what the Session routes through.
 */
import type { BrandId } from './brand-artwork.ts'

/** Brand mark and display name for one provider route. */
export interface ProviderBrand {
  /** Artwork to draw for this route. */
  readonly brand: BrandId
  /** Vendor name shown wherever the row names its provider in text. */
  readonly label: string
}

/** Every route mapped to its vendor; unmapped routes fall back to a generic glyph. */
const PROVIDER_BRANDS: Readonly<Record<string, ProviderBrand>> = {
  'deepseek': { brand: 'deepseek', label: 'DeepSeek' },
  'deepseek-official': { brand: 'deepseek', label: 'DeepSeek' },
  'deepseek-account': { brand: 'deepseek', label: 'DeepSeek' },
  'openai': { brand: 'openai', label: 'OpenAI' },
  'openai-codex': { brand: 'openai', label: 'OpenAI' },
  'codex': { brand: 'openai', label: 'OpenAI' },
  'anthropic': { brand: 'anthropic', label: 'Anthropic' },
  'claude': { brand: 'anthropic', label: 'Claude' },
  'google': { brand: 'google', label: 'Google' },
  'google-vertex': { brand: 'google', label: 'Google' },
  'gemini': { brand: 'google', label: 'Google' },
  'xai': { brand: 'xai', label: 'xAI' },
  'grok': { brand: 'xai', label: 'xAI' },
  'moonshotai': { brand: 'moonshot', label: 'Moonshot AI' },
  'moonshotai-cn': { brand: 'moonshot', label: 'Moonshot AI' },
  'kimi-coding': { brand: 'kimi', label: 'Kimi' },
  'mistral': { brand: 'mistral', label: 'Mistral AI' },
  'github-copilot': { brand: 'copilot', label: 'GitHub Copilot' },
  'copilot': { brand: 'copilot', label: 'GitHub Copilot' },
  'qwen-token-plan': { brand: 'qwen', label: 'Qwen' },
  'qwen-token-plan-cn': { brand: 'qwen', label: 'Qwen' },
  'qwen-token-plan-individual': { brand: 'qwen', label: 'Qwen' },
  'qwen-token-plan-individual-cn': { brand: 'qwen', label: 'Qwen' },
  'minimax': { brand: 'minimax', label: 'MiniMax' },
  'minimax-cn': { brand: 'minimax', label: 'MiniMax' },
  'openrouter': { brand: 'openrouter', label: 'OpenRouter' },
  'nvidia': { brand: 'nvidia', label: 'NVIDIA' },
  'vercel-ai-gateway': { brand: 'vercel', label: 'Vercel AI Gateway' },
  'meta': { brand: 'meta', label: 'Meta' },
  'cloudflare-ai-gateway': { brand: 'cloudflare', label: 'Cloudflare' },
  'cloudflare-workers-ai': { brand: 'cloudflare', label: 'Cloudflare' },
  'xiaomi': { brand: 'xiaomi', label: 'Xiaomi' },
  'xiaomi-token-plan-ams': { brand: 'xiaomi', label: 'Xiaomi' },
  'xiaomi-token-plan-cn': { brand: 'xiaomi', label: 'Xiaomi' },
}

/**
 * Look up one route's vendor brand.
 * @param provider - Host provider route from a model selection.
 * @returns The mapped brand, or undefined for a route this module does not know.
 */
export function providerBrand(provider: string): ProviderBrand | undefined {
  return PROVIDER_BRANDS[provider]
}

/**
 * Name the vendor of one route for display.
 * @param provider - Host provider route from a model selection.
 * @returns The vendor's display name, or the route id itself when it is unknown.
 */
export function providerLabel(provider: string): string {
  return PROVIDER_BRANDS[provider]?.label ?? provider
}
