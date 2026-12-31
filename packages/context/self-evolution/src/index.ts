/**
 * User-confirmed self-evolution plugin for DeepSeek Harness:
 * - Tracks per-session tool-call cadence and skill usage telemetry (`usage.json`)
 * - After multi-tool turns, asynchronously reviews whether to create a new skill or
 *   optimize an existing skill, staging a validated proposal in `proposals.json`
 * - Never writes to `~/.dsh/skills/` silently; applies proposals only after explicit
 *   user confirmation through `/api/self-evolution/proposals`
 * - Runs a deterministic zero-LLM inactivity curator (`active -> stale -> archived`)
 *   that never deletes files and never touches user-authored or pinned skills
 * - Exposes a live `.volatile()` `enabled` field editable from Settings -> General
 *
 * @module @deepseek-ai/dsh-self-evolution
 */

import { join } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import z from '@deepseek-ai/schemastery'
import { defaultDshHome, DSH_HOME_ENV } from '@deepseek-ai/dsh-home-paths'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type {} from '@deepseek-ai/dsh-agent'
import { registerSelfEvolutionHttpRoutes, SELF_EVOLUTION_PROPOSALS_PATH } from './http.ts'
import type { SelfEvolutionProposalsPayload } from './http.ts'
import { analyzeLatestTurn, parseEvolutionActions, parseEvolutionReview, proposeSkillEvolution, reviewAndEvolveSkills } from './reviewer.ts'
import type { EvolutionAction, ParsedEvolutionReview, ReviewRoute, ReviewTurnOptions, TurnAnalysis } from './reviewer.ts'
import { LocalSkillStore, SKILL_NAME_RE, SUPPORT_SUBDIRS, validateSupportFilePath } from './skill-store.ts'
import type {
  CreateProposalInput,
  CuratorOptions,
  CuratorRunResult,
  LocalSkillSummary,
  ProposedEvolutionAction,
  ResolveProposalResult,
  SkillEvolutionProposal,
  SkillEvolutionProposalKind,
  SkillEvolutionProposalStatus,
  SkillLifecycleState,
  SkillMutationResult,
  SkillUsageRecord,
} from './skill-store.ts'

export { LocalSkillStore, SKILL_NAME_RE, SUPPORT_SUBDIRS, validateSupportFilePath }
export type {
  CreateProposalInput,
  CuratorOptions,
  CuratorRunResult,
  LocalSkillSummary,
  ProposedEvolutionAction,
  ResolveProposalResult,
  SkillEvolutionProposal,
  SkillEvolutionProposalKind,
  SkillEvolutionProposalStatus,
  SkillLifecycleState,
  SkillMutationResult,
  SkillUsageRecord,
}
export { analyzeLatestTurn, parseEvolutionActions, parseEvolutionReview, proposeSkillEvolution, reviewAndEvolveSkills }
export type { EvolutionAction, ParsedEvolutionReview, ReviewRoute, ReviewTurnOptions, TurnAnalysis }
export { registerSelfEvolutionHttpRoutes, SELF_EVOLUTION_PROPOSALS_PATH }
export type { SelfEvolutionProposalsPayload }

/** Cordis plugin name used by Loader diagnostics and Settings namespace lookup. */
export const name = 'self-evolution'

/** Capability services required by background skill evolution. */
export const inject = ['agents', 'llm']

/** Plugin configuration for background skill evolution and curator lifecycle. */
export interface Config {
  /** Live user switch toggled from Settings -> General ("自我进化"). Defaults to `true`. */
  enabled: Volatile<boolean>
  /** Root directory for local skills (shared with DSH skill discovery). Defaults to `<DSH_HOME>/skills`. */
  skillsDir?: string
  /** Sibling directory holding `proposals.json`, `usage.json`, `curator-state.json`, and `archive/`. Defaults to `<DSH_HOME>/skills-evolution`. */
  stateDir?: string
  /** Accumulated tool calls required before triggering a background skill review. Defaults to 3. */
  skillNudgeThreshold?: number
  /** Maximum input characters sent to the reviewer model. Defaults to 10000. */
  reviewMaxInputChars?: number
  /** Output token cap for one skill review call. Defaults to 2048. */
  reviewMaxOutputTokens?: number
  /** End-to-end deadline for one skill review call in ms. Defaults to 45000. */
  reviewTimeoutMs?: number
  /** Optional explicit LLM provider for skill review (paired with `reviewModel`). */
  reviewProvider?: string
  /** Optional explicit LLM model for skill review (paired with `reviewProvider`). */
  reviewModel?: string
  /** Enable deterministic inactivity curator (`active -> stale -> archived`). Defaults to true. */
  curatorEnabled?: boolean
  /** Minimum hours between automatic curator passes. Defaults to 24. */
  curatorIntervalHours?: number
  /** Days without activity before an agent-created skill becomes `stale`. Defaults to 14. */
  staleAfterDays?: number
  /** Days without activity before a `stale` agent-created skill is archived. Defaults to 30. */
  archiveAfterDays?: number
}

/** Schemastery config schema for Loader validation, defaults, and Settings form generation. */
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  skillsDir: z.string(),
  stateDir: z.string(),
  skillNudgeThreshold: z.number().step(1).min(1).default(3),
  reviewMaxInputChars: z.number().step(1).min(500).default(10_000),
  reviewMaxOutputTokens: z.number().step(1).min(256).default(2048),
  reviewTimeoutMs: z.number().step(1).min(1000).max(MAX_TIMER_DELAY_MS).default(45_000),
  reviewProvider: z.string(),
  reviewModel: z.string(),
  curatorEnabled: z.boolean().default(true),
  curatorIntervalHours: z.number().step(1).min(1).default(24),
  staleAfterDays: z.number().step(1).min(1).default(14),
  archiveAfterDays: z.number().step(1).min(2).default(30),
})

function resolveDshSubdir(configured: string | undefined, leaf: string): string {
  if (configured !== undefined && configured.trim().length > 0) return configured.trim()
  const home = process.env[DSH_HOME_ENV]
  return join(home !== undefined && home.trim().length > 0 ? home.trim() : defaultDshHome(), leaf)
}

function resolveReviewRoute(config: Config): ReviewRoute | undefined {
  const provider = config.reviewProvider?.trim()
  const model = config.reviewModel?.trim()
  if ((provider === undefined || provider.length === 0) && (model === undefined || model.length === 0)) {
    return undefined
  }
  if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0) {
    throw new Error('self-evolution: reviewProvider and reviewModel must be configured together')
  }
  return { provider, model }
}

/**
 * Register user-confirmed skill evolution proposal generation, HTTP confirmation routes,
 * usage tracking, and deterministic inactivity curation.
 * @param ctx - plugin context.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const skillNudgeThreshold = config.skillNudgeThreshold ?? 3
  const reviewMaxInputChars = config.reviewMaxInputChars ?? 10_000
  const reviewMaxOutputTokens = config.reviewMaxOutputTokens ?? 2048
  const reviewTimeoutMs = config.reviewTimeoutMs ?? 45_000
  const explicitRoute = resolveReviewRoute(config)
  const curatorEnabled = config.curatorEnabled ?? true
  const curatorIntervalHours = config.curatorIntervalHours ?? 24
  const staleAfterDays = config.staleAfterDays ?? 14
  const archiveAfterDays = config.archiveAfterDays ?? 30

  const store = new LocalSkillStore(
    resolveDshSubdir(config.skillsDir, 'skills'),
    resolveDshSubdir(config.stateDir, 'skills-evolution'),
  )
  const toolCallsSinceReview = new Map<SessionId, number>()
  const pendingReviewCounts = new Map<string, number>()
  const logger = ctx.logger('self-evolution')
  const isEnabled = (): boolean => config.enabled.get()

  const runCuratorIfEnabled = (): void => {
    if (!curatorEnabled || !isEnabled()) return
    const curated = store.runCurator({
      intervalHours: curatorIntervalHours,
      staleAfterDays,
      archiveAfterDays,
    })
    if (curated.transitionedToStale.length > 0 || curated.transitionedToArchived.length > 0) {
      logger.info(
        'Curator updated skills: stale=%d archived=%d',
        curated.transitionedToStale.length,
        curated.transitionedToArchived.length,
      )
    }
  }

  registerSelfEvolutionHttpRoutes(ctx, {
    store,
    isReviewing: (sessionId) => {
      if (sessionId !== undefined && sessionId.length > 0) {
        return (pendingReviewCounts.get(sessionId) ?? 0) > 0
      }
      for (const count of pendingReviewCounts.values()) {
        if (count > 0) return true
      }
      return false
    },
    onApproved: runCuratorIfEnabled,
  })

  const lifecycle = new AbortController()
  ctx.effect(() => () => { lifecycle.abort() }, 'self-evolution: background review lifecycle')

  // Clear pending session counters immediately when the user switches self-evolution off.
  ctx.on('loader/volatile-update', () => {
    if (!isEnabled()) {
      toolCallsSinceReview.clear()
    }
  })

  // Serialized background queue prevents concurrent writes to proposals.json and usage.json.
  let queue: Promise<void> = Promise.resolve()

  ctx.on('agent/disposed', ({ agent }) => {
    toolCallsSinceReview.delete(agent.session.id)
  })

  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (signal.aborted || lifecycle.signal.aborted) return
    const session = agent.session
    // Subagent workers must not trigger top-level skill evolution or skew counters.
    if (session.header.origin === 'subagent') return
    if (!isEnabled()) {
      toolCallsSinceReview.delete(session.id)
      return
    }

    pendingReviewCounts.set(session.id, (pendingReviewCounts.get(session.id) ?? 0) + 1)

    queue = queue
      .then(async () => {
        if (lifecycle.signal.aborted || !isEnabled()) {
          toolCallsSinceReview.delete(session.id)
          return
        }

        const analysis = await analyzeLatestTurn(session, turn)
        for (const skillName of analysis.skillsUsed) {
          store.recordSkillUse(skillName)
        }

        const accumulated = (toolCallsSinceReview.get(session.id) ?? 0) + analysis.toolCallCount
        if (accumulated < skillNudgeThreshold) {
          toolCallsSinceReview.set(session.id, accumulated)
          return
        }

        const route = explicitRoute ?? analysis.route
        if (route === undefined) {
          toolCallsSinceReview.set(session.id, accumulated)
          return
        }

        if (!isEnabled()) {
          toolCallsSinceReview.delete(session.id)
          return
        }

        toolCallsSinceReview.set(session.id, 0)
        const proposal = await proposeSkillEvolution(ctx, store, {
          session,
          turn,
          analysis,
          route,
          timeoutMs: reviewTimeoutMs,
          maxOutputTokens: reviewMaxOutputTokens,
          maxInputChars: reviewMaxInputChars,
          signal: lifecycle.signal,
        })
        if (proposal !== undefined) {
          logger.info(
            'Staged %s skill evolution proposal %s (%s) awaiting user confirmation',
            proposal.kind,
            proposal.id,
            proposal.skillNames.join(', '),
          )
        }

        runCuratorIfEnabled()
      })
      .catch((error: unknown) => {
        logger.debug('Background skill evolution review skipped/failed: %s', error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        const remaining = (pendingReviewCounts.get(session.id) ?? 1) - 1
        if (remaining <= 0) pendingReviewCounts.delete(session.id)
        else pendingReviewCounts.set(session.id, remaining)
      })
  })
}
