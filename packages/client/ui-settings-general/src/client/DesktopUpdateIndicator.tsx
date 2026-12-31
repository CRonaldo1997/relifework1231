/** Optional Electron status presentation; suppressed while automatic updates are disabled. */
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DesktopUpdateView } from '../types.ts'
import type { SettingsRootInjected } from './shell-contract.ts'

type SettingsTranslate = PropsLocale<'settings'>['t']

/**
 * Render update status with connection-indicator geometry and brand-blue labels, including retries.
 * @param _props - Connection priority, sidebar width, and localized bridge-failure copy.
 * @returns Nothing while automatic updates are disabled.
 */
export function DesktopUpdateIndicator(_props: {
  wide: boolean
  hidden: boolean
  t: SettingsTranslate
  view: DesktopUpdateView
  onOpen: () => void
}) {
  return null
}

type BadgeProps = PropsRuntime<'sidebar.toggle.badge'> & PropsLocale<'settings'>
  & Pick<InjectFace<SettingsRootInjected>, 'useDesktopUpdate' | 'useConnectionState'>

/**
 * @param _props - Framework-bound carrier and connection state.
 * @returns Nothing while automatic updates are disabled.
 */
export function DesktopUpdateBadge(_props: BadgeProps) {
  return null
}
