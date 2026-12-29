import { memo, useCallback, useEffect, useId, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InjectFace, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { UserTextFacts } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  DisclosureRow, IconBranchOutlineRegular, IconChevronDownOutlineRegular, IconWarningOutlineRegular,
  IconWifiOffOutlineRegular, IconWifiOutlineRegular, InspectButton, JsonBlock, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  ChatNodeViewProps, ChatViewSlotProps, UserContentAttachment, UserContentData, UserContentInput, UserRowOrigin,
} from '../contract/slots.ts'
import type { ModelRetryNode, TurnErrorNode, UserMessageNode } from '../contract/snapshot.ts'
import { CommandStatusRow } from './CommandStatusRow.tsx'
import { CompactionItem, type CompactionRowInjected } from './CompactionItem.tsx'
import { ContextInjectionRow } from './ContextInjectionRow.tsx'
import { failureCopy } from './failure-copy.ts'
import a11yCss from './accessibility.module.css'
import css from './MessageItem.module.css'

const EMPTY_TEXT_FACTS: Readonly<Partial<UserTextFacts>> = {}

type UserImage = Extract<UserMessageNode['content'][number], { type: 'image' }>
type UserFile = Extract<UserMessageNode['content'][number], { type: 'file' }>
function contentParts(content: readonly unknown[]): {
  text: string
  attachments: UserContentAttachment[]
  rest: unknown[]
} {
  const texts: string[] = []
  const attachments: UserContentAttachment[] = []
  const rest: unknown[] = []
  for (const block of content) {
    const b = block as { type?: string; text?: string; attachment?: unknown }
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
    else if (b.type === 'image' && b.attachment !== undefined) {
      attachments.push({ type: 'image', image: { attachment: (b as UserImage).attachment } })
    }
    else if (b.type === 'file' && b.attachment !== undefined) {
      attachments.push({ type: 'file', file: (b as UserFile).attachment })
    }
    else rest.push(block)
  }
  return { text: texts.join(''), attachments, rest }
}

function retrySeconds(milliseconds: number): number {
  return Math.max(1, Math.ceil(milliseconds / 1_000))
}

interface RetryCountdown {
  deadline: number
  seconds: number
}

/** The retry glyph: an empty model answer is a warning; other failures read as connection trouble. */
function retryIcon(node: ModelRetryNode, failed: boolean): ReactNode {
  if (node.failure.code === 'EMPTY_RESPONSE') return <IconWarningOutlineRegular />
  return failed ? <IconWifiOffOutlineRegular /> : <IconWifiOutlineRegular />
}

function ModelRetryItem({ node, active, inFlight, failed, grouped, inspect, t }: {
  node: ModelRetryNode
  /** The retry is waiting out its delay; the countdown runs. */
  active: boolean
  /** The retried request is in flight; the row still reads as retrying, without a countdown. */
  inFlight: boolean
  failed: boolean
  /** Whether the row sits beside step-group headers and uses their type size. */
  grouped: boolean
  inspect: (() => void) | undefined
  t: ChatViewSlotProps['t']
}) {
  const [open, setOpen] = useState(false)
  const toggle = useCallback(() => { setOpen(value => !value) }, [])
  // Anchor the host-scheduled delay to this browser's first render of the
  // retry node. Host event time and Date.now() may belong to different clocks.
  const deadline = useMemo(() => Date.now() + node.delayMs, [node.delayMs, node.seq])
  const scheduledSeconds = retrySeconds(node.delayMs)
  const maximum = node.mode === 'normal' ? node.maxRetries : '∞'
  const [countdown, setCountdown] = useState<RetryCountdown>(() => ({
    deadline,
    seconds: retrySeconds(deadline - Date.now()),
  }))
  const remainingSeconds = countdown.deadline === deadline
    ? countdown.seconds
    : retrySeconds(deadline - Date.now())

  useEffect(() => {
    if (!active) return
    const updateCountdown = (): number => {
      const next = retrySeconds(deadline - Date.now())
      setCountdown(current => (
        current.deadline === deadline && current.seconds === next
          ? current
          : { deadline, seconds: next }
      ))
      return next
    }
    if (updateCountdown() === 1) return
    const timer = window.setInterval(() => {
      if (updateCountdown() === 1) window.clearInterval(timer)
    }, 250)
    return () => { window.clearInterval(timer) }
  }, [active, deadline])

  // The row keeps one retrying state from the delay through the in-flight request, so the label and
  // shimmer do not flip to the settled text for the frames between two attempts.
  const retrying = active || inFlight
  const label = retrying
    ? t('message.retry.active')
    : node.retryState === 'cancelled'
      ? t('message.retry.cancelled')
      : node.retryState === 'started'
        ? t('message.retry.started')
        : t('message.retry.scheduled')
  const seconds = active ? remainingSeconds : scheduledSeconds

  const status = t('message.retry.status', { label, retry: node.retry, maximum, seconds })
  const title = t('message.retry.title', { label, retry: node.retry, maximum })
  const remaining = t('message.retry.countdown', { seconds })
  // The chain may still recover on its own, so the row names the cause without a next step.
  const failure = failureCopy(node.failure.code, node.failure.message, t)
  return (
    <div className={grouped ? css.retryBesideGroups : undefined} data-retry-row data-inspect-scope
      data-active={retrying || undefined} data-failed={failed || undefined}>
      <span className={a11yCss.visuallyHidden} role="status" aria-atomic="true">{status}</span>
      <DisclosureRow icon={retryIcon(node, failed)} title={title}
        rowClassName={css.retryRow} leadingClassName={css.retryLeading} titleClassName={css.retryTitle}
        running={retrying} open={open} expandable expandOnRowClick keepContentWhenOpen onToggle={toggle}
        collapsedContent={<>
          <span className={css.retrySeparator} data-shimmer-decoration aria-hidden />
          <span className={css.retryProgress}>{remaining}</span>
        </>}>
        <div className={css.retryDetails}>
          <div>
            <span className={css.retryDetailLabel}>{t('message.retry.delay')}</span>
            {t('duration.milliseconds', { milliseconds: Math.round(node.delayMs) })}
          </div>
          <div>
            <span className={css.retryDetailLabel}>{t('message.retry.failure')}</span>
            {failure.cause}
          </div>
          {failure.diagnostic !== undefined && <div className={css.failureDiagnostic}>{failure.diagnostic}</div>}
        </div>
        {inspect !== undefined && <InspectButton label={t('message.retry.inspect')} onClick={inspect} />}
      </DisclosureRow>
    </div>
  )
}

/** Persistent, turn-positioned feedback for a terminal failure. */
function TurnErrorItem({ node, t }: {
  node: TurnErrorNode
  t: ChatViewSlotProps['t']
}) {
  const [open, setOpen] = useState(false)
  const diagnosticId = useId()
  const failure = failureCopy(node.code, node.message, t)
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="error" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.turnErrorTitle}>{node.code === 'ACCOUNT_SIGNED_OUT' || node.code === 'INTERRUPTED' ? t('message.taskStopped') : t('message.turnError')}</span>
        <span className={css.turnErrorMessage}>{failure.message}</span>
        {failure.diagnostic !== undefined && (
          <>
            <button type="button" className={css.failureToggle} aria-expanded={open} aria-controls={diagnosticId}
              onClick={() => { setOpen(value => !value) }}>
              {t('message.failureDetails')}<IconChevronDownOutlineRegular size={12} aria-hidden="true" />
            </button>
            <div id={diagnosticId} className={css.failureDiagnostic} hidden={!open}>
              {node.code !== undefined && <div>{node.code}</div>}
              {failure.diagnostic}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** Persistent, turn-positioned notice for a turn ended at the output-token cap. */
function TurnMaxTokensItem({ t }: {
  t: ChatViewSlotProps['t']
}) {
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="warning" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.maxTokensTitle}>{t('message.maxTokens')}</span>
        <span className={css.turnErrorMessage}>{t('message.maxTokens.hint')}</span>
      </div>
    </div>
  )
}

/** Prepare input contents once before entering the shared user-row presentation. */
function PreparedUserRow({ origin, content, loadImage, renderFactorySlot,
  referenceLabels, skillNames, previewAttachments, facts: inputFacts = EMPTY_TEXT_FACTS, interactive = false,
}: {
  origin: UserRowOrigin
  content: readonly unknown[]
  referenceLabels?: readonly string[]
  skillNames?: readonly string[]
  previewAttachments?: readonly UserContentAttachment[]
  facts?: Readonly<Partial<UserTextFacts>>
} & Pick<UserContentInput, 'loadImage' | 'interactive'> & PropsRenderFactories): ReactNode {
  const parts = useMemo(() => contentParts(content), [content])
  const prepared = useMemo<UserContentData>(() => ({
    text: parts.text,
    attachments: previewAttachments ?? parts.attachments,
    extraBlocks: parts.rest,
    ...(referenceLabels === undefined ? {} : { referenceLabels }),
  }), [parts, previewAttachments, referenceLabels])
  const facts = useMemo<Readonly<Partial<UserTextFacts>>>(() => ({
    ...inputFacts,
    ...(referenceLabels === undefined ? {} : { sessionLabels: referenceLabels }),
    ...(skillNames === undefined ? {} : { skillNames }),
  }), [inputFacts, referenceLabels, skillNames])
  return renderFactorySlot('conversation.chat.user.row', {
    origin, content: prepared, loadImage, facts, interactive,
  })
}

type InboxRowProps = Pick<UserContentInput, 'loadImage'> & PropsRenderFactories & Pick<ChatViewSlotProps, 't'> & {
  /** The live Inbox position can change while a local echo retains its original prompt mode. */
  pending: boolean
  batchStart?: boolean
}

/**
 * Render a Host-projected Inbox item through the shared user row.
 * @param props - projected content, Inbox position, authorized image loader, and Factory seat.
 * @returns the pending or admitting row.
 */
export function PendingSteeringBubble({ content, loadImage, renderFactorySlot, pending, batchStart = false }: {
  content: readonly unknown[]
} & InboxRowProps): ReactNode {
  const origin: UserRowOrigin = pending ? { kind: 'pending-steering' } : { kind: 'admitting', batchStart }
  return <PreparedUserRow origin={origin} content={content}
    renderFactorySlot={renderFactorySlot} loadImage={loadImage} />
}

/**
 * Render a local submission with object-URL previews through the shared user row.
 * @param props - pending submission, authorized image loader, and Factory seat.
 * @returns the local echo until its durable occurrence renders.
 */
export function PendingSubmissionBubble({ submission, loadImage, renderFactorySlot, pending, batchStart = false }: {
  submission: PendingSubmission
} & InboxRowProps): ReactNode {
  const content = useMemo(
    () => (submission.text === '' ? [] : [{ type: 'text', text: submission.text }]),
    [submission.text],
  )
  const previewAttachments = useMemo<readonly UserContentAttachment[]>(
    () => submission.attachments.map(attachment => attachment.type === 'image'
      ? {
        type: 'image',
        image: {
          preview: {
            url: attachment.value.previewUrl,
            ...(attachment.value.name === undefined ? {} : { name: attachment.value.name }),
            ...(attachment.value.width === undefined ? {} : { width: attachment.value.width }),
            ...(attachment.value.height === undefined ? {} : { height: attachment.value.height }),
          },
        },
      }
      : { type: 'file', file: attachment.value }),
    [submission.attachments],
  )
  return <PreparedUserRow origin={{ kind: 'submission', submission, pending, batchStart }} content={content}
    previewAttachments={previewAttachments} renderFactorySlot={renderFactorySlot} loadImage={loadImage} />
}

/** Official user and steering nodes enter the same row presentation as pending input. */
export const UserMessageNodeView = memo(function UserMessageNodeView({
  node, renderFactorySlot, loadImage,
}: ChatNodeViewProps<'user' | 'steering'>) {
  const data = node.data
  return <PreparedUserRow origin={{ kind: 'durable', node }} content={data.content}
    interactive renderFactorySlot={renderFactorySlot} loadImage={loadImage}
    {...data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }}
    {...data.skillNames === undefined ? {} : { skillNames: data.skillNames }} />
})

/** Injected-context keyed Chat renderer. */
export const ContextMessageNodeView = memo(function ContextMessageNodeView({ node, t }: ChatNodeViewProps<'context'>) {
  const data = node.data
  return (
    <ContextInjectionRow
      content={data.content}
      source={data.source}
      producer={data.producer}
      form={data.form}
      t={t}
    />
  )
})

/** Automatic compaction keyed Chat renderer. */
export const CompactionNodeView = memo(function CompactionNodeView({
  node, openCompaction, useCompactionPreview, t,
}: ChatNodeViewProps<'compaction'> & InjectFace<CompactionRowInjected>) {
  const available = useCompactionPreview(value => value)
  const data = node.data
  if (data.kind === 'compaction-progress') {
    const title = t('message.compaction.commandTitle')
    if (data.status === 'running') return <CommandStatusRow title={title} state="running" summary={t('message.compaction.running')} body={null} t={t} />
    const error = data.status === 'interrupted' ? t('message.taskStopped') : data.error
    return <CommandStatusRow title={title} state={error === undefined ? 'ok' : 'error'} summary={error ?? t('command.done')}
      body={error?.includes('\n') ? error : null} t={t} />
  }
  return <CompactionItem node={data} openCompaction={available ? openCompaction : undefined} t={t} />
})

/**
 * Divider between a forked Session's inherited history and its own messages. A rewind child draws none: it
 * takes its source's place, so the inherited history is this conversation's own.
 */
export const InheritedHistoryNodeView = memo(function InheritedHistoryNodeView({ sessionId, useSessions, t }: ChatNodeViewProps<'inherited-history'>) {
  const origin = useSessions(s => s.byId[sessionId]?.origin)
  if (origin === 'rewind') return null
  return (
    <div className={css.inheritedHistoryRow} role="separator" aria-label={t('message.inheritedHistory')}>
      <span className={css.inheritedHistoryLine} aria-hidden />
      <span className={css.inheritedHistoryCaption} aria-hidden>
        <IconBranchOutlineRegular className={css.inheritedHistoryIcon} />
        <span className={css.inheritedHistoryLabel}>{t('message.inheritedHistory')}</span>
      </span>
      <span className={css.inheritedHistoryLine} aria-hidden />
    </div>
  )
})

/** Correlated retry-chain keyed Chat renderer. */
export const RetryNodeView = memo(function RetryNodeView({ node, inspectRequest, stepRunsGrouped, t }: ChatNodeViewProps<'model-retry'>) {
  const { current, failed, inFlight } = node.data
  const inspect = useMemo(() => inspectRequest === undefined
    ? undefined
    : () => { inspectRequest(current.turn, current.step) }, [inspectRequest, current.turn, current.step])
  return <ModelRetryItem node={current} active={current.retryState === 'scheduled'} inFlight={inFlight} failed={failed} grouped={stepRunsGrouped === true} inspect={inspect} t={t} />
})

/** Terminal turn-error keyed Chat renderer. */
export const TurnErrorNodeView = memo(function TurnErrorNodeView({ node, t }: ChatNodeViewProps<'turn-error'>) {
  return <TurnErrorItem node={node.data} t={t} />
})

/** Max-tokens turn-end notice keyed Chat renderer. */
export const TurnMaxTokensNodeView = memo(function TurnMaxTokensNodeView({ t }: ChatNodeViewProps<'turn-max-tokens'>) {
  return <TurnMaxTokensItem t={t} />
})

/** Explicit unknown-surface keyed Chat renderer. */
export const UnknownNodeView = memo(function UnknownNodeView({ node, t }: ChatNodeViewProps<'unknown'>) {
  const data = node.data
  const truncatedLabel = useCallback((total: number) => t('json.truncated', { total }), [t])
  return (
    <div className={css.contextRow}>
      <JsonBlock
        label={t('message.unknownSurface', { type: data.type })}
        payload={data.data}
        truncatedLabel={truncatedLabel}
      />
    </div>
  )
})
