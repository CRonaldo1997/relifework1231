/**
 * Framework-free boot page and failure report. It remains available when a
 * client plugin fails because React arrives only with the UI renderer.
 * @module @deepseek-ai/dsh-client-web/src/boot-page
 */
import type { LoaderEntryState } from './loader-status.ts'
import css from './boot-page.module.css'

/** Upper bound on waiting for the boot animation before handing off to the app. */
const ANIMATION_MAX_WAIT_MS = 7500

/** Create a div with one module class and optional text. */
function div(className: string | undefined, text?: string): HTMLDivElement {
  const el = document.createElement('div')
  el.className = className ?? ''
  if (text !== undefined) el.textContent = text
  return el
}

/** Check whether the host prefers reduced motion. */
function prefersReducedMotion(): boolean {
  return typeof globalThis.matchMedia === 'function'
    && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Kernel-owned page mounted below the application's root element. */
export class BootPage {
  private readonly root: HTMLDivElement
  private readonly card: HTMLDivElement
  private readonly animation: HTMLVideoElement
  private readonly audio: HTMLAudioElement
  private readonly greeting: HTMLDivElement
  private readonly greetingEn: HTMLDivElement
  private readonly states = new Map<string, LoaderEntryState>()
  private readonly animationDone: Promise<void>
  private readonly resolveAnimation: () => void
  private failure: string | undefined
  private disposed = false
  private animationSettled = false
  private audioStarted = false
  private total = 0

  /**
   * Build and attach the boot page.
   * @param container - Application mount point.
   */
  constructor(container: HTMLElement) {
    let settle!: () => void
    this.animationDone = new Promise<void>((resolve) => {
      settle = resolve
    })
    this.resolveAnimation = () => {
      if (this.animationSettled) return
      this.animationSettled = true
      settle()
    }

    this.root = div(css.boot)
    this.root.dataset.dshBoot = ''
    this.card = div(css.card)

    this.animation = document.createElement('video')
    this.animation.className = css.animation ?? ''
    this.animation.dataset.dshBootAnimation = ''
    this.animation.src = './opening.webm'
    this.animation.autoplay = true
    this.animation.loop = false
    this.animation.muted = true
    this.animation.defaultMuted = true
    this.animation.playsInline = true
    this.animation.preload = 'auto'
    this.animation.disablePictureInPicture = true
    this.animation.setAttribute('aria-hidden', 'true')

    this.audio = document.createElement('audio')
    this.audio.dataset.dshBootAudio = ''
    this.audio.src = './opening-audio.m4a'
    this.audio.loop = false
    this.audio.preload = 'auto'
    this.audio.setAttribute('aria-hidden', 'true')

    this.greeting = div(css.greeting, '欢迎使用寿再办公')
    this.greetingEn = div(css.greetingEn, 'Welcome to RE LIFE WORK')

    this.animation.addEventListener('error', () => {
      this.animation.hidden = true
      this.resolveAnimation()
    }, { once: true })

    this.animation.addEventListener('ended', () => {
      this.stopAudio()
      this.resolveAnimation()
    }, { once: true })

    this.animation.addEventListener('playing', () => {
      this.startAudio()
    })

    this.card.append(this.animation, this.greeting, this.greetingEn)
    this.root.append(this.card, this.audio)
    container.append(this.root)

    if (prefersReducedMotion()) {
      this.animation.hidden = true
      this.resolveAnimation()
    } else {
      this.startPlayback()
    }
  }

  /**
   * Record the loader entry count. Kept for kernel callers.
   * @param total - Complete boot roster size.
   */
  setTotal(total: number): void {
    this.total = total
  }

  /**
   * Project one loader entry's fiber state.
   * @param id - Loader entry name.
   * @param state - Projected fiber state.
   */
  setState(id: string, state: LoaderEntryState): void {
    this.states.set(id, state)
    this.render()
  }

  /**
   * Display the boot failure report.
   * @param message - Failure report text.
   */
  fail(message: string): void {
    this.failure = message
    this.stopAudio()
    this.resolveAnimation()
    this.render()
  }

  /**
   * Wait until the opening animation finishes playing once, fails, or hits the
   * safety timeout so plugin handoff does not cut the greeting short.
   * @returns Resolves when it is safe to mount the application UI.
   */
  async waitForAnimation(): Promise<void> {
    if (this.disposed || this.animationSettled || this.animation.hidden || this.animation.ended) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      this.animationDone,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ANIMATION_MAX_WAIT_MS)
      }),
    ])
    if (timer !== undefined) clearTimeout(timer)
  }

  /** Detach the page before or after the UI renderer takes the mount point. */
  dispose(): void {
    this.disposed = true
    this.stopAudio()
    this.animation.pause()
    this.resolveAnimation()
    this.root.remove()
  }

  /** Kick off video playback and settle immediately in non-media environments such as jsdom. */
  private startPlayback(): void {
    const result: unknown = this.animation.play()
    if (result === null || typeof result !== 'object' || !('then' in result) || typeof result.then !== 'function') {
      // Non-media DOM implementations (jsdom) do not return a Promise or emit ended events.
      this.resolveAnimation()
      return
    }
    void (result as Promise<void>).then(() => {
      this.startAudio()
    }).catch((_playError: unknown) => {
      // Autoplay failure or decode rejection must never stall application startup.
      this.resolveAnimation()
    })
  }

  /** Start the accompanying greeting audio once if permitted by the host autoplay policy. */
  private startAudio(): void {
    if (this.disposed || this.audioStarted || this.animation.ended) return
    this.audioStarted = true
    try {
      this.audio.currentTime = this.animation.currentTime
    } catch (_seekError: unknown) {
      // Ignore seek errors before audio metadata finishes loading.
    }
    const result: unknown = this.audio.play()
    if (result !== null && typeof result === 'object' && 'catch' in result && typeof result.catch === 'function') {
      void (result as Promise<void>).catch((_audioError: unknown) => {
        // Browsers without unmuted autoplay permission still display the animation silently.
      })
    }
  }

  /** Stop and rewind the accompanying audio track. */
  private stopAudio(): void {
    this.audio.pause()
    try {
      this.audio.currentTime = 0
    } catch (_seekError: unknown) {
      // Ignore seek errors when audio never loaded.
    }
  }

  /** Redraw the state-dependent content. */
  private render(): void {
    const failed = [...this.states].filter(([, state]) => state === 'failed').map(([id]) => id)
    if (this.failure === undefined && failed.length === 0) {
      if (this.greeting.parentElement !== this.card) {
        this.card.replaceChildren(this.animation, this.greeting, this.greetingEn)
      }
      return
    }
    void this.total
    const report = div(css.failed)
    report.append(div(css.failedTitle, 'Failed to load plugins'))
    for (const id of failed) report.append(div(css.failedItem, id))
    if (this.failure !== undefined) report.append(div(css.failedItem, this.failure))
    this.stopAudio()
    this.resolveAnimation()
    this.card.replaceChildren(report)
  }
}
