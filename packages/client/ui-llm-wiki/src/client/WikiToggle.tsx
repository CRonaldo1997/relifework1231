/**
 * Compact composer toggle button (`conversation.input.left`) controlling whether
 * the current conversation references the Knowledge Base (LLM Wiki).
 */

import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { WikiIcon } from './WikiIcon.tsx'
import type { WikiLocaleKey } from './locales.ts'
import css from './WikiToggle.module.css'

const API_BASE = '/api/llm-wiki'

/** Injected locale share for {@link WikiToggle}. */
export interface WikiToggleInjected {
  readonly t: (key: WikiLocaleKey) => string
}

/** Full props for the composer Knowledge Base toggle seat. */
export type WikiToggleProps =
  PropsRuntime<'conversation.input.left'> & InjectFace<WikiToggleInjected>

/**
 * Toggle switch mounted next to the permission selector in the composer bar.
 * When ON, `wiki_query` searches both the global shared KB and the current workspace KB.
 * When OFF, the model is instructed not to consult the KB for this conversation.
 */
export function WikiToggle({ sessionId, t }: WikiToggleProps): JSX.Element {
  const [enabled, setEnabled] = useState(true)

  useEffect(() => {
    let active = true
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
    void fetch(`${API_BASE}/enabled${qs}`, { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) return
        const payload = (await res.json()) as { enabled?: boolean }
        if (active && typeof payload.enabled === 'boolean') {
          setEnabled(payload.enabled)
        }
      })
      .catch((_fetchError: unknown) => {
        // Keep current toggle state if host route is temporarily unreachable.
      })
    return () => { active = false }
  }, [sessionId])

  const handleToggle = (): void => {
    const next = !enabled
    setEnabled(next)
    void fetch(`${API_BASE}/enabled`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...(sessionId ? { sessionId } : {}),
        enabled: next,
      }),
    }).catch((_saveError: unknown) => {
      setEnabled(!next)
    })
  }

  return (
    <button
      type="button"
      className={enabled ? `${css.toggle} ${css.toggleOn}` : css.toggle}
      aria-pressed={enabled}
      title={enabled ? t('toggleOnTitle') : t('toggleOffTitle')}
      onClick={handleToggle}
    >
      <WikiIcon size={14} />
      <span>{t('toggleLabel')}</span>
      <span className={css.dot} aria-hidden="true" />
    </button>
  )
}
