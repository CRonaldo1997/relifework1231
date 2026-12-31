/** General settings -> Session preferences ("会话偏好") row for the self-evolution switch. */
import { useCallback, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './SelfEvolutionRow.module.css'

/** Host `self-evolution` volatile field edited by this row. */
export interface SelfEvolutionSettings {
  enabled: boolean
}

/** Accepted settings snapshot and writer supplied by the browser plugin. */
export interface SelfEvolutionRowInjected {
  hooks: { selfEvolution: HostObservable<ConfigFormSnapshot<SelfEvolutionSettings>> }
  /**
   * Persist the switch value through the Host settings service.
   * @param enabled - requested boolean state.
   * @returns whether the Host accepted the change.
   */
  setEnabled(enabled: boolean): Promise<boolean>
}

/**
 * Render the "自我进化" switch inside Settings -> General -> Session preferences ("会话偏好").
 * @param props - settings snapshot hook, writer, and localized copy.
 * @returns preference row element.
 */
export function SelfEvolutionRow({ useSelfEvolution, setEnabled, t }:
  PropsRuntime<'settings.general.group.display.item'>
  & PropsLocale<'settings.memory'>
  & InjectFace<SelfEvolutionRowInjected>) {
  const { value, status, writable } = useSelfEvolution(snapshot => snapshot)
  const [write, setWrite] = useState<'idle' | 'pending' | 'failed'>('idle')

  const handleChange = useCallback((enabled: boolean): void => {
    setWrite('pending')
    void setEnabled(enabled)
      .then(accepted => (accepted ? 'idle' as const : 'failed' as const), () => 'failed' as const)
      .then(setWrite)
  }, [setEnabled])

  return (
    <div className={css.row}>
      <div>
        <div className={css.title}>{t('selfEvolutionTitle')}</div>
        <div className={css.description}>{t('selfEvolutionDescription')}</div>
        {write === 'failed' && <div className={css.error} role="alert">{t('selfEvolutionError')}</div>}
      </div>
      <Switch
        label={t('selfEvolutionTitle')}
        checked={value?.enabled !== false}
        disabled={write === 'pending' || status !== 'ready' || !writable}
        onChange={handleChange}
      />
    </div>
  )
}
