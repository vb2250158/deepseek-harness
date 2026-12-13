/**
 * The model one Session row reflects, read from the Client's Session list.
 *
 * The Host publishes the durable `modelSelection` projection for every listed
 * Session, so the sidebar needs no per-Session directory (and no catalog load)
 * to say which model a row uses. `next` is the choice the next step will route
 * through, and `lastUsed` is what the latest request recorded; a Session that
 * has neither — a new Session before its first send — has no model to show yet.
 *
 * Reads are pure projections of the list snapshot, so a row subscribes through
 * its own selector instead of retaining or opening the Session.
 */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * The projection a row renders from.
 * @param state - Session list snapshot.
 * @param sessionId - Session the row shows.
 * @returns The live control value, else the listed summary's, else undefined.
 */
function projectedSelection(state: SessionListState, sessionId: SessionId): ModelSelectionProjection | undefined {
  const live = state.projectionsBySession[sessionId]?.values.modelSelection
  if (live !== undefined) return live
  return state.byId[sessionId]?.projectionValues?.modelSelection
}

/**
 * Select the model a Session row reflects, for `useSessions` selectors.
 * @param state - Session list snapshot.
 * @param sessionId - Session the row shows.
 * @returns The selection the Session will use next, or undefined while it has none.
 */
export function selectSessionModel(state: SessionListState, sessionId: SessionId): ModelSelection | undefined {
  const projected = projectedSelection(state, sessionId)
  return projected?.next ?? projected?.lastUsed ?? undefined
}
