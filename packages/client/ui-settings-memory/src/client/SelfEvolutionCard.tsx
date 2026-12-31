/**
 * Post-turn self-evolution confirmation card mounted in `conversation.chat.turnTail`.
 * Asks the user before creating a new skill or optimizing an existing skill, with an
 * inline preview of the proposed `SKILL.md` / diff / support files.
 */

import { useCallback, useEffect, useState } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  ClientEvolutionAction,
  ClientEvolutionProposal,
  ProposalDecisionOutcome,
  SessionProposalsState,
} from './proposal-store.ts'
import css from './SelfEvolutionCard.module.css'

/** Session-bound proposal state and action callbacks injected by `ui-settings-memory`. */
export interface SelfEvolutionTailInjected {
  readonly sessionId: SessionId
  readonly hooks: {
    readonly proposals: HostObservable<SessionProposalsState>
  }
  readonly observeTurnEnded: (turnNumber: number) => void
  readonly decide: (proposalId: string, decision: 'approve' | 'dismiss') => Promise<ProposalDecisionOutcome>
}

type TailProps = Pick<PropsRuntime<'conversation.chat.turnTail'>, 'turn'>
  & PropsLocale<'settings.memory'>
  & InjectFace<SelfEvolutionTailInjected>

function prefixLines(text: string, prefix: string): string {
  return text
    .split('\n')
    .map(line => `${prefix}${line}`)
    .join('\n')
}

function ActionPreview({ action, t }: {
  action: ClientEvolutionAction
  t: PropsLocale<'settings.memory'>['t']
}) {
  if (action.action === 'create') {
    return (
      <div className={css.previewItem}>
        <div className={css.previewHeader}>
          <span>{t('proposalActionCreateLabel')}</span>
          <code className={css.codeName}>{action.name}/SKILL.md</code>
        </div>
        <pre className={css.codeBlock}>{`description: ${action.description}\n\n${action.body}`}</pre>
      </div>
    )
  }

  if (action.action === 'patch') {
    return (
      <div className={css.previewItem}>
        <div className={css.previewHeader}>
          <span>{t('proposalActionPatchLabel')}</span>
          <code className={css.codeName}>{action.name}/SKILL.md</code>
        </div>
        <div className={css.diffWrap}>
          <pre className={css.diffRemoved}>{prefixLines(action.old_text, '- ')}</pre>
          <pre className={css.diffAdded}>{prefixLines(action.new_text, '+ ')}</pre>
        </div>
      </div>
    )
  }

  return (
    <div className={css.previewItem}>
      <div className={css.previewHeader}>
        <span>{t('proposalActionFileLabel')}</span>
        <code className={css.codeName}>{`${action.name}/${action.file_path}`}</code>
      </div>
      <pre className={css.codeBlock}>{action.content}</pre>
    </div>
  )
}

function ProposalCardBody({ proposal, decide, t }: {
  proposal: ClientEvolutionProposal
  decide: SelfEvolutionTailInjected['decide']
  t: PropsLocale<'settings.memory'>['t']
}) {
  const [expanded, setExpanded] = useState(false)
  const [pendingDecision, setPendingDecision] = useState<'approve' | 'dismiss' | null>(null)
  const [error, setError] = useState<string | undefined>()

  const skillsText = proposal.skillNames.map(name => `「${name}」`).join('、')
  const isCreate = proposal.kind === 'create'

  const togglePreview = useCallback((): void => {
    setExpanded(prev => !prev)
  }, [])

  const submitDecision = useCallback(async (decision: 'approve' | 'dismiss'): Promise<void> => {
    setPendingDecision(decision)
    setError(undefined)
    try {
      const outcome = await decide(proposal.id, decision)
      if (!outcome.ok) {
        setError(outcome.error ?? t('proposalApplyFailed'))
      }
    } finally {
      setPendingDecision(null)
    }
  }, [decide, proposal.id, t])

  const handleApprove = useCallback((): void => {
    void submitDecision('approve')
  }, [submitDecision])

  const handleDismiss = useCallback((): void => {
    void submitDecision('dismiss')
  }, [submitDecision])

  if (proposal.status === 'applied') {
    const template = isCreate ? t('proposalAppliedCreate') : t('proposalAppliedOptimize')
    return (
      <div className={css.resolvedCard} role="status" data-self-evolution-proposal={proposal.id} data-status="applied">
        <Tag>{t('proposalBadge')}</Tag>
        <span>{template.replace('{skills}', skillsText)}</span>
      </div>
    )
  }

  if (proposal.status === 'dismissed') {
    return (
      <div className={css.resolvedCard} role="status" data-self-evolution-proposal={proposal.id} data-status="dismissed">
        <Tag>{t('proposalBadge')}</Tag>
        <span>{t('proposalDismissed')}</span>
      </div>
    )
  }

  const titleTemplate = isCreate ? t('proposalCreateTitle') : t('proposalOptimizeTitle')
  const title = titleTemplate.replace('{skills}', skillsText)
  const approveLabel = pendingDecision === 'approve'
    ? t('proposalApproving')
    : isCreate
      ? t('proposalApproveCreate')
      : t('proposalApproveOptimize')

  return (
    <section className={css.card} aria-label={title} data-self-evolution-proposal={proposal.id} data-status="pending">
      <div className={css.body}>
        <div className={css.header}>
          <Tag>{t('proposalBadge')}</Tag>
          <strong className={css.title}>{title}</strong>
        </div>
        <p className={css.summary}>{proposal.summary}</p>
        <div className={css.previewToggleRow}>
          <Button
            variant="ghost"
            size="sm"
            className={css.previewToggle}
            aria-expanded={expanded}
            onClick={togglePreview}
          >
            {expanded ? t('proposalPreviewHide') : t('proposalPreviewShow')}
          </Button>
        </div>
        {expanded && (
          <div className={css.previewList}>
            {proposal.actions.map((act, index) => (
              <ActionPreview key={`${act.action}-${act.name}-${String(index)}`} action={act} t={t} />
            ))}
          </div>
        )}
        {error !== undefined && <p className={css.error} role="alert">{error}</p>}
        <footer className={css.footer}>
          <Button
            variant="ghost"
            size="sm"
            disabled={pendingDecision !== null}
            onClick={handleDismiss}
          >
            {t('proposalDismiss')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={pendingDecision !== null}
            onClick={handleApprove}
          >
            {approveLabel}
          </Button>
        </footer>
      </div>
    </section>
  )
}

/**
 * Render the self-evolution confirmation card beneath a completed turn whenever
 * the background reviewer stages a proposal for that turn.
 * @param props - turn location, session proposal subscription, and localized copy.
 * @returns confirmation card element, or `null` when the turn is open or has no proposal.
 */
export function SelfEvolutionTurnTail({ turn, useProposals, observeTurnEnded, decide, t }: TailProps) {
  const ended = turn.end !== undefined
  useEffect(() => {
    if (ended) {
      observeTurnEnded(turn.turn)
    }
  }, [ended, observeTurnEnded, turn.turn])

  const proposal = useProposals(state => state.byTurn[turn.turn])
  if (!ended || proposal === undefined) return null
  return <ProposalCardBody proposal={proposal} decide={decide} t={t} />
}
