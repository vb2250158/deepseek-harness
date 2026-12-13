/**
 * Session-row model badge: the brand mark of the model this Session routes
 * through, seated in the row's persistent badge strip before its title.
 *
 * A row that has run, or that has chosen a model already, shows the mark of the
 * provider its next request will use; the accessible name carries the vendor
 * and the exact model id, because the mark alone cannot name a variant. A new
 * Session with no recorded selection shows nothing — the row's own status and
 * title are still the only facts about it. Nothing here retains, opens, or
 * activates the Session: the projection read is a pure list-snapshot selector.
 */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { ModelBrandGlyph } from './ModelBrandGlyph.tsx'
import { providerLabel } from './provider-brand.ts'
import { selectSessionModel } from './session-model-selection.ts'
import { NS } from './locales.ts'
import css from './SessionModelBadge.module.css'

/** Mark edge in px: smaller than the 16 cell so the outline keeps an optical margin. */
const MARK_SIZE = 13

/** Full props of the Session-row model badge. */
export type SessionModelBadgeProps = PropsRuntime<'sidebar.session.row.badges'> & PropsLocale<typeof NS>

/**
 * Render one row's model brand mark.
 * @param props.sessionId - Session this row shows.
 * @param props.useSessions - Session list selector hook; the badge reads this Session's selection through it.
 * @param props.t - Model selection locale seat.
 * @returns The mark, or nothing while the Session records no model.
 */
export function SessionModelBadge({ sessionId, useSessions, t }: SessionModelBadgeProps) {
  const selection = useSessions(state => selectSessionModel(state, sessionId))
  if (selection === undefined) return null
  const label = t('row.modelAria', { provider: providerLabel(selection.provider), model: selection.model })
  return (
    <span className={css.badge} role="img" aria-label={label} data-session-model-brand={selection.provider}>
      <ModelBrandGlyph provider={selection.provider} size={MARK_SIZE} />
    </span>
  )
}
