/**
 * Asynchronous post-turn memory extraction that calls the configured (or session's active)
 * LLM route and writes extracted entries directly to `USER.md` or workspace `MEMORY.md`
 * without human confirmation.
 *
 * @module @deepseek-ai/dsh-memory-local/extractor
 */

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'memory-extract': true
  }
  interface MessageSourceMap {
    'dsh-memory-local': { kind: 'dsh-memory-local' }
  }
}

import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { BACKGROUND_EXTRACTION_SYSTEM_PROMPT } from './prompts.ts'
import type { LocalMemoryStore, MemoryAction, MemoryTarget } from './store.ts'

/** Timeout code attached to background memory extraction requests. */
export const MEMORY_EXTRACT_TIMEOUT_CODE = 'MEMORY_EXTRACT_TIMEOUT'

/** Model route used for background memory extraction. */
export interface ExtractionRoute {
  readonly provider: string
  readonly model: string
}

/** One parsed extraction item returned by the background LLM. */
export interface ExtractedMemoryItem {
  readonly target: MemoryTarget
  readonly action: MemoryAction
  readonly content?: string
  readonly old_text?: string
}

/** Options controlling one background extraction run. */
export interface ExtractTurnOptions {
  readonly session: Session
  readonly turn?: number | undefined
  readonly cwd?: string | undefined
  readonly route?: ExtractionRoute | undefined
  readonly timeoutMs: number
  readonly maxOutputTokens: number
  readonly maxInputChars: number
  readonly signal?: AbortSignal | undefined
}

const TRIVIAL_WORDS = [
  'yes', 'no', 'ok', 'okay', 'sure', 'thanks', 'thank you', 'y', 'n', 'yep', 'nope', 'yeah', 'nah',
  'hi', 'hey', 'hello', 'yo', 'sup', 'continue', 'go ahead', 'do it', 'proceed', 'got it', 'cool',
  'nice', 'great', 'done', 'next', 'lgtm', 'k', '好的', '好', '嗯', '谢谢', '感谢', '你好', '嗨',
  '继续', '可以', '收到', '行', '对', '是的', '不是',
].join('|')
const TRIVIAL_PROMPT_RE = new RegExp(`^(${TRIVIAL_WORDS})[\\s!?.:;,"'~！。？，、；：]*$`, 'i')

/**
 * Return whether a user prompt carries no durable signal worth extracting.
 * @param text - trimmed user message text.
 * @returns true for empty input, slash commands, and bare acknowledgements.
 */
export function isTrivialPrompt(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.startsWith('/')) return true
  return TRIVIAL_PROMPT_RE.test(trimmed)
}

function textFromBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Read the human user message(s), non-interrupted assistant reply, and request route
 * for a specific completed turn (or the latest turn when `turnNumber` is omitted).
 * Bounded strictly at the preceding `turn/end` so earlier turns never bleed into a
 * failed or empty turn.
 * @param session - session whose log is inspected.
 * @param turnNumber - optional exact turn number that just finished.
 * @returns extracted turn text and optional route.
 */
export async function readLatestTurn(
  session: Pick<Session, 'readEvents'>,
  turnNumber?: number,
): Promise<{
  readonly userText: string
  readonly assistantText: string
  readonly route?: ExtractionRoute | undefined
}> {
  const userParts: string[] = []
  const assistantParts: string[] = []
  let route: ExtractionRoute | undefined
  let pastPreviousTurnEnd = false

  const events = await session.readEvents()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event === undefined) continue
    if (route === undefined && event.type === 'request/header') {
      route = {
        provider: event.data.header.config.provider,
        model: event.data.header.config.model,
      }
    }
    if (event.type === 'turn/end') {
      if (turnNumber === undefined) {
        if (assistantParts.length > 0 || userParts.length > 0) {
          pastPreviousTurnEnd = true
        }
      } else if (event.data.turn < turnNumber) {
        pastPreviousTurnEnd = true
      }
    }
    if (!pastPreviousTurnEnd) {
      if (
        event.type === 'assistant/message'
        && event.data.interrupted !== true
        && (turnNumber === undefined || event.data.turn === turnNumber)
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
    route,
  }
}

/**
 * Parse strict JSON output from the background extraction model.
 * Tolerates optional fenced code blocks around the JSON payload.
 * @param raw - model text output.
 * @returns validated items capped at 3 per turn.
 */
export function parseExtractionItems(raw: string): ExtractedMemoryItem[] {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return []

  let jsonText = trimmed
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenceMatch?.[1] !== undefined) {
    jsonText = fenceMatch[1].trim()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (_malformedJson) {
    // Non-JSON extractor output yields zero items without failing the background job.
    return []
  }

  if (typeof parsed !== 'object' || parsed === null) return []
  const itemsRaw = (parsed as { items?: unknown }).items
  if (!Array.isArray(itemsRaw)) return []

  const items: ExtractedMemoryItem[] = []
  for (const entry of itemsRaw) {
    if (typeof entry !== 'object' || entry === null) continue
    const candidate = entry as Record<string, unknown>
    const target = candidate['target']
    const action = candidate['action']
    if (target !== 'user' && target !== 'memory') continue
    if (action !== 'add' && action !== 'patch' && action !== 'remove') continue

    const content = typeof candidate['content'] === 'string' ? candidate['content'].trim() : undefined
    const oldText = typeof candidate['old_text'] === 'string' ? candidate['old_text'].trim() : undefined
    if (action === 'add' && (content === undefined || content.length === 0)) continue
    if (action === 'remove' && (oldText === undefined || oldText.length === 0)) continue
    if (action === 'patch' && (oldText === undefined || oldText.length === 0 || content === undefined || content.length === 0)) continue

    items.push({
      target,
      action,
      ...(content === undefined ? {} : { content }),
      ...(oldText === undefined ? {} : { old_text: oldText }),
    })
    if (items.length >= 3) break
  }

  return items
}

function buildExtractionInput(
  userText: string,
  assistantText: string,
  store: LocalMemoryStore,
  cwd: string | undefined,
  maxInputChars: number,
): string {
  const userEntries = store.readEntries('user')
  const projectEntries = cwd !== undefined && cwd.trim().length > 0 ? store.readEntries('memory', cwd) : []
  const lines = [
    `Existing user memory (USER.md):\n${userEntries.length > 0 ? userEntries.join('\n§\n') : '(empty)'}`,
    '',
    `Existing project memory (MEMORY.md):\n${projectEntries.length > 0 ? projectEntries.join('\n§\n') : '(empty)'}`,
    '',
    `User:\n${userText}`,
    '',
    `Assistant:\n${assistantText}`,
  ]
  const combined = lines.join('\n')
  return combined.length > maxInputChars ? combined.slice(0, maxInputChars) : combined
}

/**
 * Extract durable facts from the latest completed turn and write them directly
 * to `USER.md` or workspace `MEMORY.md`. Errors are caught and logged so the
 * foreground conversation is never affected.
 * @param ctx - Cordis context providing `ctx.llm`.
 * @param store - target local memory store.
 * @param options - session, workspace, route, and execution bounds.
 * @returns number of successfully applied memory mutations.
 */
export async function extractAndApplyTurnMemories(
  ctx: Context,
  store: LocalMemoryStore,
  options: ExtractTurnOptions,
): Promise<number> {
  const latest = await readLatestTurn(options.session, options.turn)
  if (isTrivialPrompt(latest.userText) || latest.assistantText.length === 0) {
    return 0
  }

  const route = options.route ?? latest.route
  if (route === undefined) return 0

  const input = buildExtractionInput(
    latest.userText,
    latest.assistantText,
    store,
    options.cwd,
    options.maxInputChars,
  )

  const baseSignal = options.signal ?? new AbortController().signal
  using callDeadline = deadline(baseSignal, options.timeoutMs, MEMORY_EXTRACT_TIMEOUT_CODE)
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
      source: { kind: 'dsh-memory-local' },
    })],
    system: BACKGROUND_EXTRACTION_SYSTEM_PROMPT,
    sessionId: options.session.id,
    purpose: 'memory-extract',
    signal: callDeadline.signal,
  })

  const assembler = new BlockAssembler()
  for await (const chunk of call.stream(generateOptions)) {
    callDeadline.signal.throwIfAborted()
    assembler.push(chunk)
  }
  callDeadline.signal.throwIfAborted()

  if (assembler.finish.kind === 'error' || assembler.finish.kind === 'aborted') {
    return 0
  }

  const items = parseExtractionItems(textFromBlocks(assembler.blocks()))
  let applied = 0
  for (const item of items) {
    if (item.target === 'memory' && (options.cwd === undefined || options.cwd.trim().length === 0)) {
      continue
    }
    const result = store.applyBatch(
      item.target,
      [{
        action: item.action,
        ...(item.content === undefined ? {} : { content: item.content }),
        ...(item.old_text === undefined ? {} : { old_text: item.old_text }),
      }],
      options.cwd,
      item.action,
    )
    if (result.success && result.duplicate !== true) {
      applied += 1
    }
  }
  return applied
}
