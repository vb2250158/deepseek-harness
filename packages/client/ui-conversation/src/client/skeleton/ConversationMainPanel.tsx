import { useLayoutEffect } from 'react'
import { recordStartupPhase } from '@deepseek-ai/dsh-client-store'
import type { ConversationSlotProps } from '../contract/slots.ts'
import { conversationPhase } from '../contract/snapshot.ts'
import { ConversationWidthControls } from './ConversationWidthControls.tsx'
import css from './ConversationRoot.module.css'

const CONTENT_SLOTS = { widthControls: ConversationWidthControls }

function FirstSessionContentCommit(props: {
  readonly useInitialSelection: NonNullable<ConversationSlotProps['useInitialSelection']>
  readonly contentReady: boolean
}) {
  const selection = props.useInitialSelection(state => state)
  // The observer mounts only with its provider, keeping the parent's hook order stable.
  useLayoutEffect(() => {
    if (selection === 'ready' && props.contentReady) recordStartupPhase('session-content')
  }, [selection, props.contentReady])
  return null
}

/**
 * Render the existing main Conversation frame around the extracted content.
 * @param props - the original `main.conversation` Slot props.
 * @returns the unchanged root, Header, content, and width-control subtree.
 */
export function ConversationMainPanel(props: ConversationSlotProps) {
  const { sessionId, useSession, useSessions, useConversation, renderSlot, renderFactorySlot, openWorkspace } = props
  const session = useSession(s => s)
  const conversation = useConversation(s => s)
  const shellPhase = session === undefined || conversation === undefined
    ? 'blank'
    : conversationPhase(session, conversation)
  const openState = session?.openState
  const summaryBlank = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.blank)

  // Hide the composer while replay could still switch between hero and docked layouts. A summary that
  // already establishes a blank Session can show the hero even before opening or after an open
  // failure.
  const settling = sessionId !== undefined && shellPhase === 'blank' && openState === 'loading' && summaryBlank !== true
  const hero = sessionId === undefined
    || (shellPhase === 'blank' && (openState === 'open' || summaryBlank === true))
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'

  return (
    <div className={css.root} data-phase={phase}>
      {renderSlot('conversation.header', {})}
      {renderFactorySlot('conversation.content', {
        variant: 'main',
        phase,
        hero,
        onWorkspaceSelected: openWorkspace,
      }, {
        slots: CONTENT_SLOTS,
      })}
      {props.useInitialSelection === undefined ? null : <FirstSessionContentCommit
        useInitialSelection={props.useInitialSelection}
        contentReady={sessionId === undefined || (openState === 'open' && conversation !== undefined)}
      />}
    </div>
  )
}
