/**
 * Session-row hover-card model line: the vendor mark and the exact model id
 * this Session routes through.
 *
 * The row's badge can only draw a brand; the hover card is where the row
 * spells the model out. It sits with the card's caption lines, above the live
 * status lines, and reads the same list projection as the badge — mounting a
 * card never retains or opens its Session.
 */
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { ModelBrandGlyph } from './ModelBrandGlyph.tsx'
import { providerLabel } from './provider-brand.ts'
import { selectSessionModel } from './session-model-selection.ts'
import css from './SessionModelBadge.module.css'

/** Mark edge in px inside the card's caption line. */
const MARK_SIZE = 12

/** Props of the Session-row hover-card model line. */
export type SessionModelHoverProps = PropsRuntime<'sidebar.session.row.hover'>

/**
 * Render the model line for one row's hover card.
 * @param props.sessionId - Session this row shows.
 * @param props.useSessions - Session list selector hook; the line reads this Session's selection through it.
 * @returns The line, or nothing while the Session records no model.
 */
export function SessionModelHover({ sessionId, useSessions }: SessionModelHoverProps) {
  const selection = useSessions(state => selectSessionModel(state, sessionId))
  if (selection === undefined) return null
  return (
    <div className={css.hoverLine}>
      <span className={css.hoverMark}>
        <ModelBrandGlyph provider={selection.provider} size={MARK_SIZE} />
      </span>
      <span>{providerLabel(selection.provider)} · {selection.model}</span>
    </div>
  )
}
