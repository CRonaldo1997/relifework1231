import { describe, expect, it } from 'vitest'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isTrivialPrompt, parseExtractionItems, readLatestTurn } from '../src/extractor.ts'

describe('memory-local extractor helpers', () => {
  it('filters trivial prompts and slash commands', () => {
    expect(isTrivialPrompt('')).toBe(true)
    expect(isTrivialPrompt('/help')).toBe(true)
    expect(isTrivialPrompt('thanks!')).toBe(true)
    expect(isTrivialPrompt('好的。')).toBe(true)
    expect(isTrivialPrompt('以后所有报表默认保留两位小数')).toBe(false)
  })

  it('parses strict JSON and fenced JSON extraction output capped at 3 items', () => {
    const raw = [
      '```json',
      JSON.stringify({
        items: [
          { target: 'user', action: 'add', content: 'Prefer concise Chinese replies.' },
          { target: 'memory', action: 'add', content: 'Test env DB: 10.1.2.3' },
          { target: 'memory', action: 'patch', old_text: 'old', content: 'new' },
          { target: 'memory', action: 'add', content: 'fourth item ignored' },
          { target: 'invalid', action: 'add', content: 'bad target' },
          { target: 'memory', action: 'remove' },
        ],
      }),
      '```',
    ].join('\n')

    const items = parseExtractionItems(raw)
    expect(items).toHaveLength(3)
    expect(items[0]).toEqual({ target: 'user', action: 'add', content: 'Prefer concise Chinese replies.' })
    expect(items[1]).toEqual({ target: 'memory', action: 'add', content: 'Test env DB: 10.1.2.3' })
    expect(items[2]).toEqual({ target: 'memory', action: 'patch', old_text: 'old', content: 'new' })
  })

  it('returns empty array for malformed output', () => {
    expect(parseExtractionItems('not json at all')).toEqual([])
    expect(parseExtractionItems('{"items": "nope"}')).toEqual([])
  })

  it('isolates readLatestTurn strictly to the target turn and ignores interrupted assistant messages', async () => {
    const fakeEvents = [
      {
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 1 question' }] },
      },
      {
        type: 'request/header',
        data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } } },
      },
      {
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Turn 1 answer' }] } },
      },
      {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'completed' } },
      },
      {
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 2 question' }] },
      },
      {
        type: 'assistant/message',
        data: { turn: 2, step: 1, interrupted: true, message: { content: [{ type: 'text', text: 'Partial interrupted' }] } },
      },
    ]
    const typedEvents = JSON.parse(JSON.stringify(fakeEvents)) as readonly SessionEvent[]
    const fakeSession: Pick<Session, 'readEvents'> = {
      readEvents: () => Promise.resolve(typedEvents),
    }
    const turn2 = await readLatestTurn(fakeSession, 2)
    expect(turn2.userText).toBe('Turn 2 question')
    // Must NOT fall back to Turn 1's answer or Turn 2's interrupted partial text!
    expect(turn2.assistantText).toBe('')
    expect(turn2.route).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
  })
})
