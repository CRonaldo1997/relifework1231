/**
 * Host HTTP API routes for viewing and editing local `USER.md` and workspace `MEMORY.md`
 * from the Web/Desktop Settings UI.
 *
 * @module @deepseek-ai/dsh-memory-local/http
 */

import { basename } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-workspace'
import { workspaceMemoryKey } from './store.ts'
import type { LocalMemoryStore, MemoryMutationResult, MemoryTarget, WorkspaceMemorySummary } from './store.ts'

/** HTTP endpoint path serving memory reads (`GET`) and mutations (`POST`). */
export const MEMORY_API_PATH = '/api/memory'

/** Workspace summary enriched with its user-facing display name from `workspaceRegistry`. */
export interface NamedWorkspaceMemorySummary extends WorkspaceMemorySummary {
  readonly name: string
}

/** Payload returned by `GET /api/memory` and after `POST /api/memory`. */
export interface MemoryStatePayload {
  readonly memoryDir: string
  readonly user: {
    readonly path: string
    readonly entries: readonly string[]
    readonly chars: number
    readonly limit: number
  }
  readonly project: {
    readonly cwd: string
    readonly path: string
    readonly entries: readonly string[]
    readonly chars: number
    readonly limit: number
  } | null
  readonly workspaces: readonly NamedWorkspaceMemorySummary[]
  readonly mutation?: MemoryMutationResult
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
  const maxBytes = 256 * 1024
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buffer.length
    if (total > maxBytes) {
      throw new Error('Request body exceeds 256 KiB limit.')
    }
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text.length === 0) return {}
  const parsed: unknown = JSON.parse(text)
  return parsed
}

function listNamedWorkspaces(ctx: Context, store: LocalMemoryStore): NamedWorkspaceMemorySummary[] {
  const storedByKey = new Map<string, WorkspaceMemorySummary>()
  for (const item of store.listWorkspaces()) {
    storedByKey.set(item.key, item)
  }

  const seenKeys = new Set<string>()
  const merged: NamedWorkspaceMemorySummary[] = []
  const registry = ctx.get('workspaceRegistry')
  if (registry !== undefined) {
    for (const ws of registry.list()) {
      let cwd: string
      try {
        cwd = registry.environments.mainDirectory(ws.defaultEnvironmentId)
      } catch (_missingEnv) {
        // Skip workspaces whose default environment cannot be resolved.
        continue
      }
      const key = workspaceMemoryKey(cwd)
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      const existing = storedByKey.get(key)
      const name = ws.title.trim().length > 0 ? ws.title.trim() : (basename(cwd) || cwd)
      merged.push({
        key,
        cwd,
        name,
        entries: existing?.entries ?? 0,
        chars: existing?.chars ?? 0,
        path: existing?.path ?? store.filePath('memory', cwd),
      })
    }
  }

  for (const item of storedByKey.values()) {
    if (seenKeys.has(item.key)) continue
    seenKeys.add(item.key)
    const label = basename(item.cwd.replace(/[\\/]+$/, '')) || item.cwd
    merged.push({
      ...item,
      name: label,
    })
  }

  return merged
}

function buildState(
  ctx: Context,
  store: LocalMemoryStore,
  requestedCwd?: string,
  mutation?: MemoryMutationResult,
): MemoryStatePayload {
  const userEntries = store.readEntries('user')
  const userChars = userEntries.join('\n§\n').length
  const workspaces = listNamedWorkspaces(ctx, store)
  const activeCwd = requestedCwd !== undefined && requestedCwd.trim().length > 0
    ? requestedCwd.trim()
    : workspaces[0]?.cwd

  let project: MemoryStatePayload['project'] = null
  if (activeCwd !== undefined && activeCwd.length > 0) {
    const entries = store.readEntries('memory', activeCwd)
    project = {
      cwd: activeCwd,
      path: store.filePath('memory', activeCwd),
      entries,
      chars: entries.join('\n§\n').length,
      limit: store.memoryCharLimit,
    }
  }

  return {
    memoryDir: store.memoryDir,
    user: {
      path: store.filePath('user'),
      entries: userEntries,
      chars: userChars,
      limit: store.userCharLimit,
    },
    project,
    workspaces,
    ...(mutation === undefined ? {} : { mutation }),
  }
}

/**
 * Register `GET /api/memory` and `POST /api/memory` on `ctx.webServer` when present.
 * @param ctx - plugin context.
 * @param store - local memory store instance.
 */
export function registerMemoryHttpRoutes(ctx: Context, store: LocalMemoryStore): void {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      auth: 'required',
      path: MEMORY_API_PATH,
      handler: async (req, res, peer) => {
        if (peer?.principal.kind !== 'owner') {
          sendJson(res, 403, { error: 'owner access required' })
          return
        }

        const url = new URL(String(req.url), 'http://localhost')
        const queryCwd = url.searchParams.get('cwd') ?? undefined

        if (req.method === 'GET') {
          sendJson(res, 200, buildState(ctx, store, queryCwd))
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

          const target: MemoryTarget = body['target'] === 'user' ? 'user' : 'memory'
          const action = body['action']
          const bodyCwd = typeof body['cwd'] === 'string' && body['cwd'].trim().length > 0
            ? body['cwd'].trim()
            : queryCwd

          if (target === 'memory' && (bodyCwd === undefined || bodyCwd.length === 0)) {
            sendJson(res, 400, { error: 'workspace cwd is required for project memory.' })
            return
          }

          let mutation: MemoryMutationResult
          if (action === 'add') {
            const content = typeof body['content'] === 'string' ? body['content'] : ''
            mutation = store.add(target, content, bodyCwd)
          } else if (action === 'patch') {
            const oldText = typeof body['old_text'] === 'string' ? body['old_text'] : ''
            const content = typeof body['content'] === 'string' ? body['content'] : ''
            mutation = store.patch(target, oldText, content, bodyCwd)
          } else if (action === 'remove') {
            const oldText = typeof body['old_text'] === 'string' ? body['old_text'] : ''
            mutation = store.remove(target, oldText, bodyCwd)
          } else if (action === 'replace-all') {
            const rawEntries = body['entries']
            if (!Array.isArray(rawEntries) || !rawEntries.every(item => typeof item === 'string')) {
              sendJson(res, 400, { error: 'entries must be an array of strings.' })
              return
            }
            mutation = store.replaceEntries(target, rawEntries, bodyCwd)
          } else {
            sendJson(res, 400, { error: "action must be 'add', 'patch', 'remove', or 'replace-all'." })
            return
          }

          sendJson(res, mutation.success ? 200 : 400, buildState(ctx, store, bodyCwd, mutation))
          return
        }

        res.setHeader('Allow', 'GET, POST')
        sendJson(res, 405, { error: 'method not allowed' })
      },
    }), `memory-local: ${MEMORY_API_PATH}`)
  })
}
