import { describe, expect, it } from 'vitest'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { analyzeLatestTurn, parseEvolutionActions, parseEvolutionReview } from '../src/reviewer.ts'

describe('self-evolution reviewer helpers', () => {
  it('parses fenced JSON review summary + actions, validates strictly, and caps at 2 actions', () => {
    const raw = [
      '```json',
      JSON.stringify({
        summary: '补充构建检查注意事项并沉淀周报生成技能',
        actions: [
          { action: 'patch', name: 'deploy-check', old_text: 'old', new_text: 'new' },
          { action: 'write_file', name: 'deploy-check', file_path: '../evil.sh', content: 'bad' },
          { action: 'create', name: 'BadName', description: 'bad', body: 'bad' },
          { action: 'create', name: 'report-builder', description: 'Build weekly reports', body: '# Report Builder\n\nSteps.' },
          { action: 'create', name: 'third-skill', description: 'Should be capped', body: '# Third' },
        ],
      }),
      '```',
    ].join('\n')

    const review = parseEvolutionReview(raw)
    expect(review.summary).toBe('补充构建检查注意事项并沉淀周报生成技能')
    expect(review.actions).toHaveLength(2)
    expect(review.actions[0]).toEqual({ action: 'patch', name: 'deploy-check', old_text: 'old', new_text: 'new' })
    expect(review.actions[1]).toEqual({ action: 'create', name: 'report-builder', description: 'Build weekly reports', body: '# Report Builder\n\nSteps.' })
    expect(parseEvolutionActions(raw)).toEqual(review.actions)
  })

  it('returns empty array on malformed output', () => {
    expect(parseEvolutionActions('not json')).toEqual([])
    expect(parseEvolutionActions('{"actions":"bad"}')).toEqual([])
    expect(parseEvolutionReview('not json')).toEqual({ summary: '', actions: [] })
  })

  it('analyzes multi-step turn events strictly within the target turn boundary', async () => {
    const fakeEvents = [
      {
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 1 prompt' }] },
      },
      {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'completed' } },
      },
      {
        type: 'user/message',
        data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: '2026-12-27' }] },
      },
      {
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Automate the weekly build' }] },
      },
      {
        type: 'request/header',
        data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } } },
      },
      {
        type: 'assistant/message',
        data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'Checking skill...' }] } },
      },
      {
        type: 'tool/call',
        data: { turn: 2, step: 1, callId: 'c1', name: 'skill', arguments: JSON.stringify({ name: 'deploy-check' }) },
      },
      {
        type: 'tool/call',
        data: { turn: 2, step: 2, callId: 'c2', name: 'bash', arguments: '{}' },
      },
      {
        type: 'assistant/message',
        data: { turn: 2, step: 2, message: { content: [{ type: 'text', text: 'Build verified.' }] } },
      },
    ]
    const typedEvents = JSON.parse(JSON.stringify(fakeEvents)) as readonly SessionEvent[]
    const fakeSession: Pick<Session, 'readEvents'> = {
      readEvents: () => Promise.resolve(typedEvents),
    }
    const analysis = await analyzeLatestTurn(fakeSession, 2)
    expect(analysis.userText).toBe('Automate the weekly build')
    expect(analysis.assistantText).toBe('Checking skill...\n\nBuild verified.')
    expect(analysis.toolCallCount).toBe(2)
    expect(analysis.skillsUsed).toEqual(['deploy-check'])
    expect(analysis.route).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
  })
})
