/**
 * Background skill reviewer: analyzes completed multi-tool turns, asks the active
 * LLM route whether a reusable skill should be created or an existing skill should
 * be optimized (`patch` / `references/` / `templates/` / `scripts/`), and stages a
 * validated proposal in `LocalSkillStore` awaiting explicit user confirmation.
 *
 * @module @deepseek-ai/dsh-self-evolution/reviewer
 */

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'skill-review': true
  }
  interface MessageSourceMap {
    'dsh-self-evolution': { kind: 'dsh-self-evolution' }
  }
}

import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { SKILL_NAME_RE, validateSupportFilePath } from './skill-store.ts'
import type { LocalSkillStore, ProposedEvolutionAction, SkillEvolutionProposal } from './skill-store.ts'

/** Timeout code attached to background skill review requests. */
export const SKILL_REVIEW_TIMEOUT_CODE = 'SKILL_REVIEW_TIMEOUT'

/** Model route used for background skill review. */
export interface ReviewRoute {
  readonly provider: string
  readonly model: string
}

/** Structured summary of the latest completed turn used for cadence & review. */
export interface TurnAnalysis {
  readonly userText: string
  readonly assistantText: string
  readonly toolCallCount: number
  readonly toolNames: readonly string[]
  readonly skillsUsed: readonly string[]
  readonly route?: ReviewRoute | undefined
}

/** Validated skill evolution action returned by the reviewer model. */
export type EvolutionAction = ProposedEvolutionAction

/** Parsed reviewer payload containing a user-facing summary and validated actions. */
export interface ParsedEvolutionReview {
  readonly summary: string
  readonly actions: EvolutionAction[]
}

/** Options controlling one background skill review pass. */
export interface ReviewTurnOptions {
  readonly session: Session
  readonly turn?: number | undefined
  readonly analysis: TurnAnalysis
  readonly route?: ReviewRoute | undefined
  readonly timeoutMs: number
  readonly maxOutputTokens: number
  readonly maxInputChars: number
  readonly signal?: AbortSignal | undefined
}

const MAX_ACTIONS_PER_REVIEW = 2
const MAX_EXISTING_SKILL_EXCERPT = 1500
const MAX_CANDIDATE_EXCERPTS = 4

const SKILL_REVIEW_SYSTEM_PROMPT = [
  'You are a background skill evolution reviewer for an internal corporate AI assistant.',
  'Your job is to propose high-value reusable skill updates that the user will review and confirm before saving.',
  '',
  '### Decision rules (follow strictly)',
  '1. If an existing skill was used in this turn OR already covers this task class:',
  '   - Propose `patch` on that existing skill when a pitfall, edge case, better command, or domain rule was discovered.',
  '   - Or propose `write_file` (`references/<topic>.md`, `templates/<name>.<ext>`, or `scripts/<name>.<ext>`) under that existing skill.',
  '   - NEVER create a duplicate skill when an existing skill already covers the domain.',
  '2. If NO existing skill covers this workflow and the turn solved a genuinely reusable multi-step procedure:',
  '   - Propose `create` for one class-level skill (`^[a-z0-9]+(?:-[a-z0-9]+)*$`).',
  '3. Return `{"summary":"","actions":[]}` if this turn was trivial, one-off, exploratory Q&A, or taught no reusable procedure.',
  '',
  '### Formatting rules',
  '- Because the user will read `summary` on a confirmation card, write `summary` in concise Chinese (1-2 sentences, <= 90 chars) clearly stating what new skill will be created or how the existing skill will be improved.',
  '- At most 2 actions per review. Never touch pinned skills.',
  '- For `patch`, copy `old_text` VERBATIM (exact unique substring) from the existing skill excerpt provided below.',
  '- Output STRICT JSON only (no prose outside the JSON):',
  '{"summary":"简明中文说明创建或优化的要点与价值","actions":[',
  '  {"action":"create","name":"kebab-name","description":"一句话触发场景与用途","body":"# 技能标题\\n\\n完整可复用步骤与注意事项"},',
  '  {"action":"patch","name":"existing-name","old_text":"原文精确片段","new_text":"优化后片段"},',
  '  {"action":"write_file","name":"existing-name","file_path":"scripts/check.py","content":"..."}',
  ']}',
].join('\n')

function textFromBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function parseSkillNameFromArgs(rawArgs: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArgs)
  } catch (_malformedArgs) {
    // Malformed tool arguments: skip telemetry attribution.
    return undefined
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const name = (parsed as { name?: unknown }).name
    if (typeof name === 'string' && SKILL_NAME_RE.test(name)) {
      return name
    }
  }
  return undefined
}

/**
 * Inspect the latest completed turn in a session log: human prompt, final assistant reply,
 * tool calls executed during that turn, any `skill` invocations, and the active request route.
 * @param session - session to inspect.
 * @param turnNumber - turn number that just reached its stop boundary.
 * @returns structured analysis of the turn.
 */
export async function analyzeLatestTurn(
  session: Pick<Session, 'readEvents'>,
  turnNumber: number,
): Promise<TurnAnalysis> {
  const events = await session.readEvents()
  const userParts: string[] = []
  const assistantParts: string[] = []
  let route: ReviewRoute | undefined
  let toolCallCount = 0
  const toolNames: string[] = []
  const skillsUsed = new Set<string>()
  let pastPreviousTurnEnd = false

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event === undefined) continue
    if (route === undefined && event.type === 'request/header') {
      route = {
        provider: event.data.header.config.provider,
        model: event.data.header.config.model,
      }
    }
    if (event.type === 'turn/end' && event.data.turn < turnNumber) {
      pastPreviousTurnEnd = true
    }
    if (!pastPreviousTurnEnd) {
      if (event.type === 'tool/call' && event.data.turn === turnNumber) {
        toolCallCount += 1
        if (!toolNames.includes(event.data.name)) toolNames.push(event.data.name)
        if (event.data.name === 'skill') {
          const skillName = parseSkillNameFromArgs(event.data.arguments)
          if (skillName !== undefined) skillsUsed.add(skillName)
        }
      }
      if (
        event.type === 'assistant/message'
        && event.data.turn === turnNumber
        && event.data.interrupted !== true
      ) {
        const text = textFromBlocks(event.data.message.content)
        if (text.length > 0) assistantParts.push(text)
      }
      if (event.type === 'user/message' && event.data.source.kind === 'user') {
        const text = textFromBlocks(event.data.content)
        if (text.length > 0) userParts.push(text)
      }
    }
    if (pastPreviousTurnEnd && route !== undefined) break
  }

  userParts.reverse()
  assistantParts.reverse()
  return {
    userText: userParts.join('\n').trim(),
    assistantText: assistantParts.join('\n\n').trim(),
    toolCallCount,
    toolNames,
    skillsUsed: [...skillsUsed],
    route,
  }
}

/**
 * Parse and strictly validate the reviewer JSON output (`summary` + `actions`).
 * Tolerates optional markdown code fences around the JSON payload.
 * @param raw - raw model text output.
 * @returns user-facing summary and validated actions capped at {@link MAX_ACTIONS_PER_REVIEW}.
 */
export function parseEvolutionReview(raw: string): ParsedEvolutionReview {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { summary: '', actions: [] }

  let jsonText = trimmed
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenceMatch?.[1] !== undefined) {
    jsonText = fenceMatch[1].trim()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (_malformedJson) {
    // Non-JSON reviewer output yields zero actions without failing the background job.
    return { summary: '', actions: [] }
  }

  if (typeof parsed !== 'object' || parsed === null) return { summary: '', actions: [] }
  const summaryRaw = (parsed as { summary?: unknown }).summary
  const summary = typeof summaryRaw === 'string' ? summaryRaw.trim() : ''
  const rawActions = (parsed as { actions?: unknown }).actions
  if (!Array.isArray(rawActions)) return { summary, actions: [] }

  const actions: EvolutionAction[] = []
  for (const item of rawActions) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const action = rec['action']
    const name = rec['name']
    if (typeof name !== 'string' || !SKILL_NAME_RE.test(name)) continue

    if (action === 'create') {
      const description = typeof rec['description'] === 'string' ? rec['description'].trim() : ''
      const body = typeof rec['body'] === 'string' ? rec['body'].trim() : ''
      if (description.length === 0 || body.length === 0) continue
      actions.push({ action: 'create', name, description, body })
    } else if (action === 'patch') {
      const oldText = typeof rec['old_text'] === 'string' ? rec['old_text'] : ''
      const newText = typeof rec['new_text'] === 'string' ? rec['new_text'] : ''
      if (oldText.length === 0 || newText.length === 0) continue
      actions.push({ action: 'patch', name, old_text: oldText, new_text: newText })
    } else if (action === 'write_file') {
      const filePath = typeof rec['file_path'] === 'string' ? rec['file_path'].trim() : ''
      const content = typeof rec['content'] === 'string' ? rec['content'] : ''
      if (validateSupportFilePath(filePath) === undefined || content.length === 0) continue
      actions.push({ action: 'write_file', name, file_path: filePath, content })
    } else {
      continue
    }

    if (actions.length >= MAX_ACTIONS_PER_REVIEW) break
  }

  return { summary, actions }
}

/**
 * Parse and strictly validate evolution actions returned by the reviewer LLM.
 * @param raw - raw model text output.
 * @returns validated actions capped at {@link MAX_ACTIONS_PER_REVIEW}.
 */
export function parseEvolutionActions(raw: string): EvolutionAction[] {
  return parseEvolutionReview(raw).actions
}

function selectRelevantSkillExcerpts(store: LocalSkillStore, analysis: TurnAnalysis): string[] {
  const existing = store.listSkills()
  const chosen = new Set<string>(analysis.skillsUsed)

  if (chosen.size < MAX_CANDIDATE_EXCERPTS) {
    const turnHaystack = `${analysis.userText}\n${analysis.assistantText}`.toLowerCase()
    const scored = existing
      .filter(skill => !skill.pinned && !chosen.has(skill.name))
      .map((skill) => {
        const tokens = [
          ...skill.name.split('-').filter(tok => tok.length >= 2),
          ...skill.description.toLowerCase().split(/[\s,.;:!?，。；：、/()[\]]+/).filter(tok => tok.length >= 2),
        ]
        let score = 0
        for (const token of tokens) {
          if (turnHaystack.includes(token)) score += 1
        }
        return { name: skill.name, score }
      })
      .filter(entry => entry.score > 0 || existing.length <= MAX_CANDIDATE_EXCERPTS)
      .sort((a, b) => b.score - a.score)

    for (const candidate of scored) {
      if (chosen.size >= MAX_CANDIDATE_EXCERPTS) break
      chosen.add(candidate.name)
    }
  }

  const excerpts: string[] = []
  for (const name of chosen) {
    const content = store.readSkill(name)
    if (content === undefined) continue
    const excerpt = content.length > MAX_EXISTING_SKILL_EXCERPT
      ? `${content.slice(0, MAX_EXISTING_SKILL_EXCERPT)}\n...`
      : content
    excerpts.push(`--- SKILL: ${name} ---\n${excerpt}`)
  }
  return excerpts
}

function buildReviewInput(store: LocalSkillStore, analysis: TurnAnalysis, maxInputChars: number): string {
  const existing = store.listSkills()
  const catalogLines = existing.length === 0
    ? ['(no local skills yet)']
    : existing.map(skill => `- ${skill.name} [${skill.state}${skill.pinned ? ', pinned' : ''}]: ${skill.description}`)

  const loadedExcerpts = selectRelevantSkillExcerpts(store, analysis)

  const parts = [
    `Existing local skills:\n${catalogLines.join('\n')}`,
    ...(loadedExcerpts.length > 0 ? ['', `Existing skill contents (copy old_text verbatim when patching):\n${loadedExcerpts.join('\n\n')}`] : []),
    ...(analysis.skillsUsed.length > 0 ? ['', `Skills explicitly invoked in this turn: ${analysis.skillsUsed.join(', ')}`] : []),
    '',
    `Tools called (${String(analysis.toolCallCount)}): ${analysis.toolNames.join(', ') || '(none)'}`,
    '',
    `User request:\n${analysis.userText}`,
    '',
    `Assistant outcome:\n${analysis.assistantText}`,
  ]
  const combined = parts.join('\n')
  return combined.length > maxInputChars ? combined.slice(0, maxInputChars) : combined
}

/**
 * Run one background skill review pass and stage a validated pending proposal
 * in `store` (`proposals.json`) without mutating `skillsDir`.
 * @param ctx - Cordis context providing `ctx.llm`.
 * @param store - local skill store targeting `~/.dsh/skills/`.
 * @param options - turn analysis, route, and execution bounds.
 * @returns staged pending proposal, or `undefined` when nothing actionable was proposed.
 */
export async function proposeSkillEvolution(
  ctx: Context,
  store: LocalSkillStore,
  options: ReviewTurnOptions,
): Promise<SkillEvolutionProposal | undefined> {
  const route = options.route ?? options.analysis.route
  if (route === undefined || options.analysis.assistantText.length === 0) return undefined

  const input = buildReviewInput(store, options.analysis, options.maxInputChars)
  const baseSignal = options.signal ?? new AbortController().signal
  using callDeadline = deadline(baseSignal, options.timeoutMs, SKILL_REVIEW_TIMEOUT_CODE)
  const call = await ctx.llm.prepareCall(
    {
      ...route,
      maxTokens: options.maxOutputTokens,
    },
    callDeadline.signal,
  )

  const generateOptions: GenerateOptions = deepFreeze({
    ...call.config,
    messages: [createUserMessage({
      content: [{ type: 'text', text: input }],
      source: { kind: 'dsh-self-evolution' },
    })],
    system: SKILL_REVIEW_SYSTEM_PROMPT,
    sessionId: options.session.id,
    purpose: 'skill-review',
    signal: callDeadline.signal,
  })

  const assembler = new BlockAssembler()
  for await (const chunk of call.stream(generateOptions)) {
    callDeadline.signal.throwIfAborted()
    assembler.push(chunk)
  }
  callDeadline.signal.throwIfAborted()

  if (assembler.finish.kind === 'error' || assembler.finish.kind === 'aborted') {
    return undefined
  }

  const review = parseEvolutionReview(textFromBlocks(assembler.blocks()))
  if (review.actions.length === 0) return undefined

  return store.createProposal({
    sessionId: options.session.id,
    turn: options.turn ?? 1,
    summary: review.summary,
    actions: review.actions,
  })
}

/**
 * Backwards-compatible wrapper that stages a proposal instead of silently writing to `skillsDir`.
 * @param ctx - Cordis context providing `ctx.llm`.
 * @param store - local skill store targeting `~/.dsh/skills/`.
 * @param options - turn analysis, route, and execution bounds.
 * @returns count of staged actions awaiting user confirmation (0 when none).
 */
export async function reviewAndEvolveSkills(
  ctx: Context,
  store: LocalSkillStore,
  options: ReviewTurnOptions,
): Promise<number> {
  const proposal = await proposeSkillEvolution(ctx, store, options)
  return proposal ? proposal.actions.length : 0
}
