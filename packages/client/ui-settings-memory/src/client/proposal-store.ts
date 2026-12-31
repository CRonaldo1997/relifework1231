/**
 * Session-keyed browser store synchronizing staged self-evolution proposals
 * with `/api/self-evolution/proposals`.
 */

import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Proposed skill mutation item mirrored from the Host HTTP response. */
export type ClientEvolutionAction =
  | {
    readonly action: 'create'
    readonly name: string
    readonly description: string
    readonly body: string
  }
  | {
    readonly action: 'patch'
    readonly name: string
    readonly old_text: string
    readonly new_text: string
  }
  | {
    readonly action: 'write_file'
    readonly name: string
    readonly file_path: string
    readonly content: string
  }

/** Staged or resolved self-evolution proposal for one conversation turn. */
export interface ClientEvolutionProposal {
  readonly id: string
  readonly sessionId: string
  readonly turn: number
  readonly kind: 'create' | 'optimize'
  readonly skillNames: readonly string[]
  readonly summary: string
  readonly actions: readonly ClientEvolutionAction[]
  readonly status: 'pending' | 'applied' | 'dismissed'
  readonly createdAt: string
  readonly resolvedAt?: string | undefined
  readonly appliedCount?: number | undefined
  readonly error?: string | undefined
}

/** Snapshot exposed to `SelfEvolutionCard` instances in one Session. */
export interface SessionProposalsState {
  readonly byTurn: Readonly<Record<number, ClientEvolutionProposal>>
  readonly reviewing: boolean
}

/** Outcome returned by {@link SessionProposalChannel.decide}. */
export interface ProposalDecisionOutcome {
  readonly ok: boolean
  readonly error?: string | undefined
}

/** Per-session proposal store and Host action bridge. */
export interface SessionProposalChannel {
  readonly store: HostObservable<SessionProposalsState>
  readonly observeTurnEnded: (turnNumber: number) => void
  readonly decide: (proposalId: string, decision: 'approve' | 'dismiss') => Promise<ProposalDecisionOutcome>
  readonly dispose: () => void
}

interface ProposalsApiResponse {
  readonly reviewing?: boolean
  readonly proposals?: readonly ClientEvolutionProposal[]
  readonly error?: string
}

const API_PATH = '/api/self-evolution/proposals'
const POLL_INTERVAL_MS = 1500
const MAX_REVIEW_POLLS = 32

function indexByTurn(list: readonly ClientEvolutionProposal[]): Readonly<Record<number, ClientEvolutionProposal>> {
  const map: Record<number, ClientEvolutionProposal> = {}
  for (const item of list) {
    map[item.turn] = item
  }
  return map
}

function createSessionChannel(sessionId: SessionId): SessionProposalChannel {
  let state: SessionProposalsState = { byTurn: {}, reviewing: false }
  const listeners = new Set<() => void>()
  let highestObservedTurn = 0
  let initialized = false
  let disposed = false
  let inFlight = false
  let pendingRefresh = false
  let pollCount = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const emit = (next: SessionProposalsState): void => {
    state = next
    for (const listener of listeners) {
      listener()
    }
  }

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const schedulePoll = (): void => {
    if (disposed || timer !== undefined || pollCount >= MAX_REVIEW_POLLS) return
    pollCount += 1
    timer = setTimeout(() => {
      timer = undefined
      void refresh()
    }, POLL_INTERVAL_MS)
  }

  const refresh = async (): Promise<void> => {
    if (disposed) return
    if (inFlight) {
      pendingRefresh = true
      return
    }
    inFlight = true
    try {
      const response = await fetch(`${API_PATH}?sessionId=${encodeURIComponent(sessionId)}`, {
        method: 'GET',
        credentials: 'same-origin',
      })
      if (disposed || !response.ok) return
      const payload = (await response.json()) as ProposalsApiResponse
      if (disposed) return
      const proposals = Array.isArray(payload.proposals) ? payload.proposals : []
      const reviewing = payload.reviewing === true
      emit({
        byTurn: indexByTurn(proposals),
        reviewing,
      })
      if (reviewing) {
        schedulePoll()
      } else {
        pollCount = 0
        clearTimer()
      }
    } catch (_networkError) {
      // Transient local disconnect: leave current proposals intact.
    } finally {
      inFlight = false
      if (!disposed && pendingRefresh) {
        pendingRefresh = false
        void refresh()
      }
    }
  }

  const ensureInitialized = (): void => {
    if (initialized || disposed) return
    initialized = true
    void refresh()
  }

  const store: HostObservable<SessionProposalsState> = {
    getSnapshot: () => state,
    subscribe: (listener) => {
      ensureInitialized()
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    store,
    observeTurnEnded(turnNumber: number): void {
      ensureInitialized()
      if (turnNumber <= highestObservedTurn) return
      highestObservedTurn = turnNumber
      pollCount = 0
      clearTimer()
      void refresh()
    },
    async decide(proposalId: string, decision: 'approve' | 'dismiss'): Promise<ProposalDecisionOutcome> {
      try {
        const response = await fetch(API_PATH, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: proposalId, sessionId, decision }),
        })
        const payload = (await response.json().catch(() => ({}))) as ProposalsApiResponse
        if (!disposed && Array.isArray(payload.proposals)) {
          emit({
            byTurn: indexByTurn(payload.proposals),
            reviewing: payload.reviewing === true,
          })
        }
        if (!response.ok) {
          return { ok: false, error: payload.error }
        }
        return { ok: true }
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
    dispose(): void {
      disposed = true
      clearTimer()
      listeners.clear()
    },
  }
}

/** Registry managing per-session proposal channels across the browser plugin lifetime. */
export class ProposalChannelRegistry {
  private readonly channels = new Map<SessionId, SessionProposalChannel>()

  /**
   * Obtain or lazily create the proposal channel for a Session.
   * @param sessionId - target Session identifier.
   * @returns shared channel for `sessionId`.
   */
  get(sessionId: SessionId): SessionProposalChannel {
    const existing = this.channels.get(sessionId)
    if (existing !== undefined) return existing
    const created = createSessionChannel(sessionId)
    this.channels.set(sessionId, created)
    return created
  }

  /** Dispose all active session channels and cancel pending timers. */
  dispose(): void {
    for (const channel of this.channels.values()) {
      channel.dispose()
    }
    this.channels.clear()
  }
}
