// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { BootPage } from '../src/boot-page.ts'

afterEach(() => { document.body.innerHTML = '' })

function mount() {
  const el = document.createElement('div')
  document.body.append(el)
  return { el, page: new BootPage(el) }
}

describe('BootPage', () => {
  it('draws the opening animation and welcome copy before any plugin state arrives', () => {
    const { el } = mount()
    expect(el.firstElementChild?.getAttribute('data-dsh-boot')).toBe('')
    const animation = el.querySelector<HTMLVideoElement>('[data-dsh-boot-animation]')
    const audio = el.querySelector<HTMLAudioElement>('[data-dsh-boot-audio]')
    expect(animation).not.toBeNull()
    expect(animation?.getAttribute('src')).toBe('./opening.webm')
    expect(animation?.autoplay).toBe(true)
    expect(animation?.loop).toBe(false)
    expect(audio).not.toBeNull()
    expect(audio?.getAttribute('src')).toBe('./opening-audio.m4a')
    expect(el.textContent).toContain('欢迎使用寿再办公')
    expect(el.textContent).toContain('Welcome to RE LIFE WORK')
    expect(el.textContent).not.toContain('HARNESS')
    expect(el.textContent).not.toContain('Loading plugins')
  })

  it('hides the animation if media loading fails', async () => {
    const { el, page } = mount()
    const animation = el.querySelector<HTMLVideoElement>('[data-dsh-boot-animation]')
    expect(animation?.hidden).toBe(false)
    animation?.dispatchEvent(new Event('error'))
    expect(animation?.hidden).toBe(true)
    await expect(page.waitForAnimation()).resolves.toBeUndefined()
  })

  it('keeps the welcome view while entries are active or loading', () => {
    const { el, page } = mount()
    page.setTotal(2)
    page.setState('a', 'active')
    page.setState('b', 'loading')
    page.setState('b', 'active')
    expect(el.textContent).toContain('欢迎使用寿再办公')
    expect(el.textContent).toContain('Welcome to RE LIFE WORK')
    expect(el.textContent).not.toContain('Failed to load plugins')
  })

  it('lists failed entries', () => {
    const { el, page } = mount()
    page.setState('@deepseek-ai/dsh-client-ui-layout', 'failed')
    page.setState('ok', 'active')
    page.setState('@deepseek-ai/dsh-client-ui-tool', 'failed')
    expect(el.textContent).toContain('@deepseek-ai/dsh-client-ui-layout')
    expect(el.textContent).toContain('@deepseek-ai/dsh-client-ui-tool')
    expect(el.textContent).not.toContain('ok')
    expect(el.textContent).not.toContain('欢迎使用寿再办公')
  })

  it('shows the complete sweep report', () => {
    const { el, page } = mount()
    const report = 'web boot: 1 entry did not activate\nx: pending (waiting for service: y)'
    page.fail(report)
    page.setState('a', 'active')
    expect(el.textContent).toContain(report)
    expect(el.textContent).not.toContain('欢迎使用寿再办公')
  })

  it('detaches on disposal', async () => {
    const { el, page } = mount()
    page.dispose()
    expect(el.childNodes).toHaveLength(0)
    await expect(page.waitForAnimation()).resolves.toBeUndefined()
  })
})
