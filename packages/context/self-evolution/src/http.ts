/**
 * Owner-authenticated HTTP routes for inspecting, approving, and dismissing
 * staged self-evolution proposals from the conversation UI.
 *
 * @module @deepseek-ai/dsh-self-evolution/http
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { LocalSkillStore, SkillEvolutionProposal } from './skill-store.ts'

/** HTTP endpoint path serving proposal reads (`GET`) and user decisions (`POST`). */
export const SELF_EVOLUTION_PROPOSALS_PATH = '/api/self-evolution/proposals'

/** Payload returned by `GET /api/self-evolution/proposals` and `POST /api/self-evolution/proposals`. */
export interface SelfEvolutionProposalsPayload {
  readonly reviewing: boolean
  readonly proposals: readonly SkillEvolutionProposal[]
  readonly proposal?: SkillEvolutionProposal | undefined
  readonly error?: string | undefined
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  const maxBytes = 128 * 1024
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buffer.length
    if (total > maxBytes) {
      throw new Error('Request body exceeds 128 KiB limit.')
    }
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text.length === 0) return {}
  return JSON.parse(text) as unknown
}

/** Options wiring `registerSelfEvolutionHttpRoutes` to the host store and review state. */
export interface SelfEvolutionHttpOptions {
  readonly store: LocalSkillStore
  readonly isReviewing: (sessionId?: string) => boolean
  readonly onApproved?: () => void
}

/**
 * Register `GET /api/self-evolution/proposals` and `POST /api/self-evolution/proposals`
 * on `ctx.webServer` when present.
 * @param ctx - plugin context.
 * @param options - skill store, review-in-progress query, and post-approval hook.
 */
export function registerSelfEvolutionHttpRoutes(ctx: Context, options: SelfEvolutionHttpOptions): void {
  const { store, isReviewing, onApproved } = options
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      auth: 'required',
      path: SELF_EVOLUTION_PROPOSALS_PATH,
      handler: async (req, res, peer) => {
        if (peer?.principal.kind !== 'owner') {
          sendJson(res, 403, { error: 'owner access required' })
          return
        }

        const url = new URL(String(req.url), 'http://localhost')
        const querySessionId = url.searchParams.get('sessionId')?.trim() || undefined

        if (req.method === 'GET') {
          const payload: SelfEvolutionProposalsPayload = {
            reviewing: isReviewing(querySessionId),
            proposals: store.listProposals(querySessionId),
          }
          sendJson(res, 200, payload)
          return
        }

        if (req.method === 'POST') {
          let body: Record<string, unknown>
          try {
            const parsed = await readJsonBody(req)
            if (typeof parsed !== 'object' || parsed === null) {
              sendJson(res, 400, { error: 'JSON object body required.' })
              return
            }
            body = parsed as Record<string, unknown>
          } catch (error: unknown) {
            sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }

          const id = typeof body['id'] === 'string' ? body['id'].trim() : ''
          const decision = body['decision']
          const bodySessionId = typeof body['sessionId'] === 'string' && body['sessionId'].trim().length > 0
            ? body['sessionId'].trim()
            : querySessionId

          if (id.length === 0 || (decision !== 'approve' && decision !== 'dismiss')) {
            sendJson(res, 400, { error: "id and decision ('approve' | 'dismiss') are required." })
            return
          }

          const result = store.resolveProposal(id, decision)
          if (result.success && decision === 'approve') {
            onApproved?.()
          }

          const sessionId = result.proposal?.sessionId ?? bodySessionId
          const payload: SelfEvolutionProposalsPayload = {
            reviewing: isReviewing(sessionId),
            proposals: store.listProposals(sessionId),
            ...(result.proposal === undefined ? {} : { proposal: result.proposal }),
            ...(result.error === undefined ? {} : { error: result.error }),
          }
          sendJson(res, result.success ? 200 : 409, payload)
          return
        }

        res.setHeader('Allow', 'GET, POST')
        sendJson(res, 405, { error: 'method not allowed' })
      },
    }), `self-evolution: ${SELF_EVOLUTION_PROPOSALS_PATH}`)
  })
}
