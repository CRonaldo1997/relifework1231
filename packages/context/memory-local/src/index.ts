/**
 * Local file-backed curated memory plugin for DeepSeek Harness:
 * - Global user memory at `<memoryDir>/USER.md`
 * - Workspace-isolated project memory at `<memoryDir>/projects/<key>/MEMORY.md`
 * - Snapshot-frozen injection into the system prompt (preserving KV/prefix cache)
 * - Model-facing `memory` tool (`add`, `patch`, `remove`, batch `operations`)
 * - Asynchronous post-turn extraction writing directly without confirmation
 * - No sensitive-information blocking or redaction (for internal intranet deployments)
 *
 * @module @deepseek-ai/dsh-memory-local
 */

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defaultDshHome, DSH_HOME_ENV } from '@deepseek-ai/dsh-home-paths'
import type { Session } from '@deepseek-ai/dsh-session'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-working-directory'
import { extractAndApplyTurnMemories } from './extractor.ts'
import type { ExtractionRoute } from './extractor.ts'
import { registerMemoryHttpRoutes } from './http.ts'
import { MEMORY_GUIDANCE_PROMPT } from './prompts.ts'
import { LocalMemoryStore } from './store.ts'
import type { MemoryOperation, MemoryTarget } from './store.ts'

export { LocalMemoryStore, ENTRY_DELIMITER, MEMORY_BLOCK_HEADERS, workspaceMemoryKey } from './store.ts'
export type { LocalMemoryStoreOptions, MemoryAction, MemoryMutationResult, MemoryOperation, MemoryTarget, WorkspaceMemorySummary } from './store.ts'
export { MEMORY_API_PATH, registerMemoryHttpRoutes } from './http.ts'
export type { MemoryStatePayload } from './http.ts'
export { extractAndApplyTurnMemories, isTrivialPrompt, parseExtractionItems, readLatestTurn } from './extractor.ts'
export type { ExtractedMemoryItem, ExtractionRoute, ExtractTurnOptions } from './extractor.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'memory-local'

/** Capability services required by local memory. */
export const inject = ['agents', 'tools', 'systemPrompt', 'llm', 'workingDirectory']

/** Plugin configuration for local curated memory and background extraction. */
export interface Config {
  /** Root directory holding `USER.md` and `projects/<key>/MEMORY.md`. Defaults to `<DSH_HOME>/memories`. */
  memoryDir?: string
  /** Maximum characters stored in global `USER.md`. Defaults to 1500. */
  userCharLimit?: number
  /** Maximum characters stored in each workspace's `MEMORY.md`. Defaults to 2500. */
  memoryCharLimit?: number
  /** Whether to run background extraction after each completed turn. Defaults to true. */
  autoExtract?: boolean
  /** Maximum input characters sent to the background extractor. Defaults to 8000. */
  extractionMaxInputChars?: number
  /** Output token cap for the background extractor. Defaults to 1024. */
  extractionMaxOutputTokens?: number
  /** End-to-end deadline for one background extraction request in ms. Defaults to 30000. */
  extractionTimeoutMs?: number
  /** Optional explicit LLM provider for extraction (must be paired with `extractionModel`). */
  extractionProvider?: string
  /** Optional explicit LLM model for extraction (must be paired with `extractionProvider`). */
  extractionModel?: string
}

/** Schemastery config schema for Loader validation and defaults. */
export const Config: z<Config> = z.object({
  memoryDir: z.string(),
  userCharLimit: z.number().step(1).min(100).default(1500),
  memoryCharLimit: z.number().step(1).min(100).default(2500),
  autoExtract: z.boolean().default(true),
  extractionMaxInputChars: z.number().step(1).min(500).default(8000),
  extractionMaxOutputTokens: z.number().step(1).min(64).default(1024),
  extractionTimeoutMs: z.number().step(1).min(1000).max(MAX_TIMER_DELAY_MS).default(30_000),
  extractionProvider: z.string(),
  extractionModel: z.string(),
})

function resolveMemoryDir(configured?: string): string {
  if (configured !== undefined && configured.trim().length > 0) return configured.trim()
  const home = process.env[DSH_HOME_ENV]
  return join(home !== undefined && home.trim().length > 0 ? home.trim() : defaultDshHome(), 'memories')
}

function resolveExtractionRoute(config: Config): ExtractionRoute | undefined {
  const provider = config.extractionProvider?.trim()
  const model = config.extractionModel?.trim()
  if ((provider === undefined || provider.length === 0) && (model === undefined || model.length === 0)) {
    return undefined
  }
  if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0) {
    throw new Error('memory-local: extractionProvider and extractionModel must be configured together')
  }
  return { provider, model }
}

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

/** Register frozen memory prompt snapshots, the `memory` tool, and background turn extraction. */
export function apply(ctx: Context, config: Config): void {
  const userCharLimit = config.userCharLimit ?? 1500
  const memoryCharLimit = config.memoryCharLimit ?? 2500
  const autoExtract = config.autoExtract ?? true
  const extractionMaxInputChars = config.extractionMaxInputChars ?? 8000
  const extractionMaxOutputTokens = config.extractionMaxOutputTokens ?? 1024
  const extractionTimeoutMs = config.extractionTimeoutMs ?? 30_000
  const explicitRoute = resolveExtractionRoute(config)

  const store = new LocalMemoryStore({
    memoryDir: resolveMemoryDir(config.memoryDir),
    userCharLimit,
    memoryCharLimit,
  })

  // Expose owner-authenticated HTTP API for the Settings UI when webServer is loaded.
  registerMemoryHttpRoutes(ctx, store)

  // Frozen prompt snapshots keyed by Session reference so mid-session writes never break
  // prefix cache and disposed/ephemeral sessions never leak memory.
  const frozenSnapshots = new WeakMap<Session, string>()

  const getFrozenSnapshot = (session: Session, cwd?: string): string => {
    const existing = frozenSnapshots.get(session)
    if (existing !== undefined) return existing
    const rendered = store.renderSnapshot(cwd)
    frozenSnapshots.set(session, rendered)
    return rendered
  }

  const lifecycle = new AbortController()
  ctx.effect(() => () => { lifecycle.abort() }, 'memory-local: background extraction lifecycle')

  // Freeze lazily on the first prompt assembly rather than `agent/created`, so a
  // workspace attached or changed before the first request is reflected accurately.
  // New/unassigned workspaces have no MEMORY.md yet and therefore inject only USER.md.
  ctx.systemPrompt.section({
    name: 'tool:memory-local',
    // Placed right after TOOL_SESSION_QUERY (2300) and before TOOL_GOAL (2400).
    order: 2350,
    text: (context) => {
      if (context.session === undefined) return MEMORY_GUIDANCE_PROMPT
      const cwd = ctx.workingDirectory.get(context.session)
      const snapshot = getFrozenSnapshot(context.session, cwd)
      if (snapshot.length === 0) return MEMORY_GUIDANCE_PROMPT
      return `${MEMORY_GUIDANCE_PROMPT}\n\n${snapshot}`
    },
    retirement: 'The local memory tool is no longer available.',
  })

  ctx.tools.register(defineTool({
    name: 'memory',
    host: 'independent',
    description:
      'Manage persistent local memory (`user` = global USER.md, `memory` = workspace-isolated MEMORY.md). '
      + 'Supports `add`, `patch`, `remove`, or atomic batch `operations`. '
      + 'Writes save immediately to disk and appear in new sessions (current session prompt stays frozen).',
    parameters: {
      target: {
        type: 'string',
        enum: ['user', 'memory'],
        description: 'Target scope: `user` for global USER.md, `memory` for current workspace MEMORY.md. Defaults to `memory`.',
      },
      action: {
        type: 'string',
        enum: ['add', 'patch', 'remove'],
        description: 'Single operation action when `operations` is omitted.',
      },
      content: {
        type: 'string',
        description: 'Text to add (for `add`) or replacement span text (for `patch`).',
      },
      old_text: {
        type: 'string',
        description: 'Exact unique substring identifying the entry/span to `patch` or `remove`.',
      },
      operations: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['add', 'patch', 'remove'], required: true },
            content: { type: 'string' },
            old_text: { type: 'string' },
          },
          additionalProperties: false,
        },
        description: 'Optional atomic batch of operations applied against the final character limit.',
      },
    },
    output: TEXT_OUTPUT,
    execute: (args, exec) => {
      const target: MemoryTarget = args.target === 'user' ? 'user' : 'memory'
      const cwd = exec.agent === undefined ? undefined : ctx.workingDirectory.get(exec.agent.session)
      if (target === 'memory' && (cwd === undefined || cwd.trim().length === 0)) {
        return Promise.resolve(JSON.stringify({
          success: false,
          target,
          error: 'No workspace cwd is active for this session; use target="user" instead.',
        }))
      }

      if (args.operations !== undefined && args.operations.length > 0) {
        const ops: MemoryOperation[] = args.operations.map(op => ({
          action: op.action,
          ...(op.content === undefined ? {} : { content: op.content }),
          ...(op.old_text === undefined ? {} : { old_text: op.old_text }),
        }))
        return Promise.resolve(JSON.stringify(store.applyBatch(target, ops, cwd, 'batch')))
      }

      if (args.action === undefined) {
        return Promise.resolve(JSON.stringify({
          success: false,
          target,
          error: "Provide either 'action' (add/patch/remove) or a non-empty 'operations' array.",
        }))
      }

      const action = args.action
      const result = store.applyBatch(
        target,
        [{
          action,
          ...(args.content === undefined ? {} : { content: args.content }),
          ...(args.old_text === undefined ? {} : { old_text: args.old_text }),
        }],
        cwd,
        action,
      )
      return Promise.resolve(JSON.stringify(result))
    },
  }))

  // Serialized queue so overlapping background extractions never race on file writes.
  let queue: Promise<void> = Promise.resolve()
  const logger = ctx.logger('memory-local')

  if (autoExtract) {
    ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
      if (signal.aborted || lifecycle.signal.aborted) return
      const session = agent.session
      // Subagent worker sessions must not mutate the user's global or project memory.
      if (session.header.origin === 'subagent') return
      const cwd = ctx.workingDirectory.get(session)
      queue = queue
        .then(async () => {
          if (lifecycle.signal.aborted) return
          const applied = await extractAndApplyTurnMemories(ctx, store, {
            session,
            turn,
            cwd,
            route: explicitRoute,
            timeoutMs: extractionTimeoutMs,
            maxOutputTokens: extractionMaxOutputTokens,
            maxInputChars: extractionMaxInputChars,
            signal: lifecycle.signal,
          })
          if (applied > 0) {
            logger.info('Applied %d background memory update(s) for session %s', applied, session.id)
          }
        })
        .catch((error: unknown) => {
          logger.debug('Background memory extraction skipped/failed: %s', error instanceof Error ? error.message : String(error))
        })
    })
  }
}
