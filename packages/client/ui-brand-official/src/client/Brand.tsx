import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import logoLight from './assets/logo-plan-a-light.svg'
import logoDark from './assets/logo-plan-a-dark.svg'
import relifeWorkLion from './assets/relifework-lion.png'
import styles from './Brand.module.css'

/**
 * Render the RE LIFE WORK lion mascot icon (used in collapsed sidebar rail and center hero).
 * @param props - Host-supplied mark presentation.
 * @returns the lion mascot brand mark image.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return (
    <img
      src={relifeWorkLion}
      width={Math.round(size * 1.15)}
      height={Math.round(size * 1.15)}
      alt="RE LIFE WORK"
      draggable={false}
      style={{
        display: 'block',
        objectFit: 'contain',
      }}
    />
  )
}

/**
 * Render the RE LIFE WORK horizontal SVG logo with automatic light/dark switching.
 * @returns the expanded sidebar brand logo pair.
 */
export function OfficialBrandName() {
  return (
    <>
      <img
        src={logoLight}
        alt="寿再办公 RE LIFE WORK"
        draggable={false}
        className={styles.logoLight}
      />
      <img
        src={logoDark}
        alt="寿再办公 RE LIFE WORK"
        draggable={false}
        className={styles.logoDark}
      />
    </>
  )
}
