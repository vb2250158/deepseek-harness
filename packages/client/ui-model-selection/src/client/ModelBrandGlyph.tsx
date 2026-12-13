/**
 * One provider's brand mark for the model a Session row shows.
 *
 * The mark is the vendor outline in `currentColor` — the set records a brand
 * fill, which would out-shout the row's own state dot — inset like
 * `ui-primitives`' site marks so it sits optically inside the same 16px cell.
 * A route without artwork renders the shared model glyph instead of a guessed
 * brand.
 */
import { IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { BRAND_PATHS } from './brand-artwork.ts'
import { providerBrand } from './provider-brand.ts'

/** Props for {@link ModelBrandGlyph}. */
export interface ModelBrandGlyphProps {
  /** Host provider route from the Session's model selection. */
  readonly provider: string
  /** Square edge in px. */
  readonly size: number
  /** Extra class for the caller's placement. */
  readonly className?: string | undefined
}

/**
 * Render the brand mark of the provider a model selection routes through.
 * @param props.provider - Host provider route from the Session's model selection.
 * @param props.size - Square edge in px.
 * @param props.className - Extra class for the caller's placement.
 * @returns The vendor outline, or the generic model glyph for an unknown route.
 */
export function ModelBrandGlyph({ provider, size, className }: ModelBrandGlyphProps) {
  const brand = providerBrand(provider)
  if (brand === undefined) return <IconDataOutlineRegular size={size} className={className} />
  return (
    // Simple Icons fill their 24-unit box edge to edge; the -2 inset leaves the
    // same ~8% margin ui-primitives' own glyphs draw inside their box.
    <svg width={size} height={size} className={className} viewBox="-2 -2 28 28" fill="none" aria-hidden="true">
      <path d={BRAND_PATHS[brand.brand]} fill="currentColor" />
    </svg>
  )
}
