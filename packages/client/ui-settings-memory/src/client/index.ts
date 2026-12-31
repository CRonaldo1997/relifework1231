/**
 * Registers:
 * 1. The local Memory editor as a top-level left-sidebar panel (`sidebar.panellist` + `main`).
 * 2. The "自我进化" switch inside Settings -> General -> Session preferences (`settings.general.group.display.item`).
 * 3. The post-turn self-evolution confirmation card (`conversation.chat.turnTail`).
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { MemoryIcon } from './MemoryIcon.tsx'
import { MemorySection, type MemorySectionProps } from './MemorySection.tsx'
import { ProposalChannelRegistry } from './proposal-store.ts'
import type {
  ClientEvolutionAction,
  ClientEvolutionProposal,
  ProposalDecisionOutcome,
  SessionProposalsState,
} from './proposal-store.ts'
import { SelfEvolutionTurnTail, type SelfEvolutionTailInjected } from './SelfEvolutionCard.tsx'
import { SelfEvolutionRow, type SelfEvolutionRowInjected, type SelfEvolutionSettings } from './SelfEvolutionRow.tsx'
import { en, zh, type MemorySettingsLocaleKey } from './locales.ts'

export type { MemorySectionProps } from './MemorySection.tsx'
export type { SelfEvolutionRowInjected, SelfEvolutionSettings } from './SelfEvolutionRow.tsx'
export type { SelfEvolutionTailInjected } from './SelfEvolutionCard.tsx'
export type {
  ClientEvolutionAction,
  ClientEvolutionProposal,
  ProposalDecisionOutcome,
  SessionProposalsState,
}
export type { MemorySettingsLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Local memory panel & self-evolution preference/proposal copy. */
    'settings.memory': MemorySettingsLocaleKey
  }
}

/** Dictionary namespace owned by this plugin. */
export const NS = 'settings.memory'

/** Main panel identifier for the left-sidebar Memory page. */
export const MEMORY_PANEL_ID = 'memory' as MainPanelId

/** Host plugin entry id whose volatile `enabled` field backs the "自我进化" switch. */
export const SELF_EVOLUTION_NAMESPACE = 'self-evolution'

/** Required browser services. */
export const inject = ['slots', 'locale', 'configForms']

/**
 * Mount the left-sidebar Memory panel, General Settings "自我进化" toggle,
 * and conversation post-turn confirmation card.
 * @param ctx - browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  const injectProps = (): MemorySectionProps => ({ t })
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-settings-memory: dictionaries')

  const proposalRegistry = new ProposalChannelRegistry()
  ctx.effect(() => () => { proposalRegistry.dispose() }, 'ui-settings-memory: proposal channels')

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: MEMORY_PANEL_ID,
    locale: NS,
    inject: injectProps,
  }, MemorySection))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: MEMORY_PANEL_ID,
    order: 12,
    locale: NS,
    label: () => t('nav'),
  }, MemoryIcon))

  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail',
    id: '@deepseek-ai/dsh-client-ui-settings-memory/self-evolution',
    locale: NS,
    inject: (sessionId: SessionId): SelfEvolutionTailInjected => {
      const channel = proposalRegistry.get(sessionId)
      return {
        sessionId,
        hooks: { proposals: channel.store },
        observeTurnEnded: turnNumber => { channel.observeTurnEnded(turnNumber) },
        decide: (proposalId, decision) => channel.decide(proposalId, decision),
      }
    },
  }, SelfEvolutionTurnTail))

  const form = ctx.configForms.get<SelfEvolutionSettings>(SELF_EVOLUTION_NAMESPACE)
  ctx.effect(
    () => ctx.configForms.whileServed([SELF_EVOLUTION_NAMESPACE], () =>
      ctx.slots.inject('settings.general.group.display.item', () =>
        ctx.slots.register({
          name: 'settings.general.group.display.item',
          id: SELF_EVOLUTION_NAMESPACE,
          order: 14,
          locale: NS,
          inject: (): SelfEvolutionRowInjected => ({
            hooks: { selfEvolution: form },
            setEnabled: enabled => form.set('enabled', enabled),
          }),
        }, SelfEvolutionRow))),
    'ui-settings-memory: self-evolution setting',
  )
}
