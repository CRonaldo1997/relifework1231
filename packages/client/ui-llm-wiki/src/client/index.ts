/**
 * Registers the Knowledge Base (LLM Wiki) panel in the left sidebar (`sidebar.panellist` + `main`).
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { WikiIcon } from './WikiIcon.tsx'
import { WikiPanel, type WikiPanelProps } from './WikiPanel.tsx'
import { WikiToggle, type WikiToggleInjected } from './WikiToggle.tsx'
import { en, zh, type WikiLocaleKey } from './locales.ts'

export type { WikiPanelProps } from './WikiPanel.tsx'
export type { WikiLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Knowledge base (LLM Wiki) panel copy. */
    'ui.llmWiki': WikiLocaleKey
  }
}

/** Dictionary namespace owned by this plugin. */
export const NS = 'ui.llmWiki'

/** Main panel identifier for the left-sidebar Knowledge Base page. */
export const WIKI_PANEL_ID = 'llm-wiki' as MainPanelId

/** Required browser services. */
export const inject = ['slots', 'locale']

/**
 * Mount the left-sidebar Knowledge Base (LLM Wiki) panel.
 * @param ctx - browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  const injectProps = (): WikiPanelProps => ({
    t,
    onAskAgent: (prompt: string) => {
      const uiWorkspace = ctx.get('uiWorkspace')
      uiWorkspace?.startSession(undefined, { prompt, whenDraftExists: 'replace' })
    },
  })
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-llm-wiki: dictionaries')

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: WIKI_PANEL_ID,
    locale: NS,
    inject: injectProps,
  }, WikiPanel))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: WIKI_PANEL_ID,
    order: 11,
    locale: NS,
    label: () => t('nav'),
  }, WikiIcon))

  const injectToggle = (): WikiToggleInjected => ({ t })
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: 'llm-wiki-toggle',
    order: 10,
    inject: injectToggle,
  }, WikiToggle))
}
