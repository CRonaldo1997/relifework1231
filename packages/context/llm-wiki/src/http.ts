/**
 * Owner-authenticated HTTP routes serving the LLM Wiki browser panel.
 *
 * @module @deepseek-ai/dsh-llm-wiki/http
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-workspace'
import type { LlmWikiEngine } from './engine.ts'
import type { WikiUploadFileInput, WikiWorkspaceSummary } from './types.ts'

/** Base HTTP path for all LLM Wiki panel routes. */
export const LLM_WIKI_API_PREFIX = '/api/llm-wiki'

const MAX_BODY_BYTES = 50 * 1024 * 1024
const MAX_PDF_BYTES = 100 * 1024 * 1024

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buffer.length
    if (total > MAX_BODY_BYTES) {
      throw new Error('请求体超过 50 MiB 上限')
    }
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text.length === 0) return {}
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('需要 JSON 对象请求体')
  }
  return parsed as Record<string, unknown>
}

const RAW_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** Reject any `root` that is not the configured shared knowledge base, so routes never expose arbitrary folders. */
function rejectUnknownRoot(engine: LlmWikiEngine, res: ServerResponse, root: string): boolean {
  if (engine.isKnownRoot(root)) return false
  sendJson(res, 403, { error: '路径不属于当前共享知识库目录，请先在「知识库目录」中选择并切换' })
  return true
}

function listWorkspaces(_ctx: Context, engine: LlmWikiEngine): WikiWorkspaceSummary[] {
  const globalRoot = engine.getGlobalRoot() ?? engine.getActiveRoot()
  if (globalRoot === null || globalRoot.trim().length === 0) return []
  const initialized = engine.isInitialized(globalRoot)
  const visibleRoot = engine.hasCustomGlobalRoot() || initialized ? globalRoot : ''
  return [{
    id: '__global__',
    name: '共享知识库',
    cwd: visibleRoot,
    wikiRoot: visibleRoot,
    initialized,
    isGlobal: true,
  }]
}

/**
 * Register `/api/llm-wiki/*` HTTP routes on `ctx.webServer` when available.
 * @param ctx - plugin context.
 * @param engine - local LLM Wiki engine instance.
 */
export function registerLlmWikiHttpRoutes(ctx: Context, engine: LlmWikiEngine): void {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      auth: 'required',
      path: LLM_WIKI_API_PREFIX,
      handler: async (req, res, peer) => {
        if (peer?.principal.kind !== 'owner') {
          sendJson(res, 403, { error: 'owner access required' })
          return
        }

        const url = new URL(String(req.url), 'http://localhost')
        const subPath = url.pathname.slice(LLM_WIKI_API_PREFIX.length)

        try {
          if (req.method === 'GET' && subPath === '/models') {
            const models = await engine.listAvailableModels()
            const defaultModel = ctx.get('agentDefaultModel')?.currentSelection()
            sendJson(res, 200, {
              models,
              selected: engine.getSelectedModel(),
              defaultModel: defaultModel && defaultModel.provider && defaultModel.model
                ? { provider: defaultModel.provider, model: defaultModel.model }
                : null,
            })
            return
          }

          if (req.method === 'GET' && subPath === '/enabled') {
            const sessionId = url.searchParams.get('sessionId')?.trim() || undefined
            sendJson(res, 200, { enabled: engine.isQueryEnabled(sessionId) })
            return
          }

          if (req.method === 'GET' && subPath === '/workspaces') {
            sendJson(res, 200, { workspaces: listWorkspaces(ctx, engine) })
            return
          }

          if (req.method === 'GET' && subPath === '/tree') {
            const root = url.searchParams.get('root')?.trim() ?? ''
            if (root.length === 0) {
              sendJson(res, 400, { error: '缺少 root 参数' })
              return
            }
            if (rejectUnknownRoot(engine, res, root)) return
            sendJson(res, 200, await engine.listTree(root))
            return
          }

          if (req.method === 'GET' && subPath === '/graph') {
            const root = url.searchParams.get('root')?.trim() ?? ''
            if (root.length === 0) {
              sendJson(res, 400, { error: '缺少 root 参数' })
              return
            }
            if (rejectUnknownRoot(engine, res, root)) return
            sendJson(res, 200, await engine.buildGraph(root))
            return
          }

          if (req.method === 'GET' && subPath === '/lint') {
            const root = url.searchParams.get('root')?.trim() ?? ''
            if (root.length === 0) {
              sendJson(res, 400, { error: '缺少 root 参数' })
              return
            }
            if (rejectUnknownRoot(engine, res, root)) return
            sendJson(res, 200, { report: await engine.lintWiki(root) })
            return
          }

          if (req.method === 'GET' && subPath === '/ingest/status') {
            const jobId = url.searchParams.get('jobId')?.trim() ?? ''
            const status = engine.getIngestStatus(jobId)
            if (status === undefined) {
              sendJson(res, 404, { error: '摄取任务不存在' })
              return
            }
            sendJson(res, 200, status)
            return
          }

          if (req.method === 'GET' && subPath === '/file') {
            const root = url.searchParams.get('root')?.trim() || engine.getActiveRoot() || ''
            const targetPath = url.searchParams.get('path')?.trim() ?? ''
            const raw = url.searchParams.get('raw') === '1'
            if (root.length === 0 || targetPath.length === 0) {
              sendJson(res, 400, { error: '缺少 root 或 path 参数' })
              return
            }
            if (rejectUnknownRoot(engine, res, root)) return
            if (raw) {
              const safePath = engine.assertInside(root, targetPath)
              const contentType = RAW_CONTENT_TYPES[extname(safePath).toLowerCase()]
              if (contentType === undefined) {
                sendJson(res, 400, { error: '仅支持 PDF 或常见图片原始流预览' })
                return
              }
              const info = await stat(safePath)
              if (!info.isFile() || info.size > MAX_PDF_BYTES) {
                sendJson(res, 404, { error: '文件不存在或超过 100 MiB 上限' })
                return
              }
              const bytes = await readFile(safePath)
              res.writeHead(200, {
                'content-type': contentType,
                'content-length': bytes.byteLength,
                'cache-control': 'no-store',
              })
              res.end(bytes)
              return
            }
            sendJson(res, 200, await engine.readWikiFile(root, targetPath))
            return
          }

          if (req.method === 'POST' && subPath === '/model') {
            const body = await readJsonBody(req)
            const provider = typeof body['provider'] === 'string' ? body['provider'].trim() : ''
            const model = typeof body['model'] === 'string' ? body['model'].trim() : ''
            if (provider.length > 0 && model.length > 0) {
              engine.setSelectedModel({ provider, model })
            } else {
              engine.setSelectedModel(null)
            }
            sendJson(res, 200, { selected: engine.getSelectedModel() })
            return
          }

          if (req.method === 'POST' && subPath === '/enabled') {
            const body = await readJsonBody(req)
            const sessionId = typeof body['sessionId'] === 'string' && body['sessionId'].trim().length > 0
              ? body['sessionId'].trim()
              : undefined
            const enabled = body['enabled'] === true
            engine.setQueryEnabled(sessionId, enabled)
            sendJson(res, 200, { enabled: engine.isQueryEnabled(sessionId) })
            return
          }

          if (req.method === 'POST' && subPath === '/pick-root') {
            const picked = await engine.pickDirectory()
            if (picked === null) {
              sendJson(res, 200, { path: null })
              return
            }
            const root = await engine.setGlobalRoot(picked)
            sendJson(res, 200, { path: root, initialized: engine.isInitialized(root) })
            return
          }

          if (req.method === 'POST' && subPath === '/root') {
            const body = await readJsonBody(req)
            const root = typeof body['root'] === 'string' ? body['root'].trim() : ''
            if (root.length > 0) {
              const saved = await engine.setGlobalRoot(root)
              sendJson(res, 200, { root: saved, initialized: engine.isInitialized(saved) })
              return
            }
            sendJson(res, 200, { root: engine.getGlobalRoot() })
            return
          }

          if (req.method === 'POST' && subPath === '/create') {
            const body = await readJsonBody(req)
            const wikiRoot = typeof body['wikiRoot'] === 'string' ? body['wikiRoot'].trim() : ''
            if (wikiRoot.length === 0) {
              sendJson(res, 400, { error: '请先在「知识库目录」中选择或输入文件夹路径' })
              return
            }
            if (rejectUnknownRoot(engine, res, wikiRoot)) return
            sendJson(res, 200, await engine.createWikiAtRoot(wikiRoot))
            return
          }

          if (req.method === 'POST' && subPath === '/upload') {
            const body = await readJsonBody(req)
            const root = typeof body['root'] === 'string' ? body['root'] : ''
            const rawFiles = Array.isArray(body['files']) ? body['files'] : []
            if (root.length === 0) {
              sendJson(res, 400, { error: '缺少 root 参数' })
              return
            }
            if (rejectUnknownRoot(engine, res, root)) return
            const files: WikiUploadFileInput[] = rawFiles.flatMap((entry) => {
              if (typeof entry !== 'object' || entry === null) return []
              const rec = entry as Record<string, unknown>
              const name = typeof rec['name'] === 'string' ? rec['name'] : ''
              const kind = rec['kind'] === 'binary' ? 'binary' : 'text'
              if (name.length === 0) return []
              return [{
                name,
                kind,
                ...(typeof rec['content'] === 'string' ? { content: rec['content'] } : {}),
                ...(typeof rec['base64'] === 'string' ? { base64: rec['base64'] } : {}),
              }]
            })
            sendJson(res, 200, await engine.uploadFiles(root, files))
            return
          }

          if (req.method === 'POST' && subPath === '/ingest/start') {
            const body = await readJsonBody(req)
            const root = typeof body['root'] === 'string' ? body['root'] : ''
            if (root.length === 0) {
              sendJson(res, 400, { error: '缺少 root 参数' })
              return
            }
            if (rejectUnknownRoot(engine, res, root)) return
            sendJson(res, 200, await engine.startIngest(root))
            return
          }

          if (req.method === 'POST' && subPath === '/open') {
            const body = await readJsonBody(req)
            const root = typeof body['root'] === 'string' ? body['root'] : ''
            const targetPath = typeof body['path'] === 'string' ? body['path'] : ''
            const action = body['action'] === 'reveal' ? 'reveal' : 'default'
            if (root.length === 0 || targetPath.length === 0) {
              sendJson(res, 400, { error: '缺少 root 或 path 参数' })
              return
            }
            if (rejectUnknownRoot(engine, res, root)) return
            if (action === 'reveal') {
              await engine.revealInFileManager(root, targetPath)
            } else {
              await engine.openWithDefaultApp(root, targetPath)
            }
            sendJson(res, 200, { ok: true })
            return
          }

          sendJson(res, 404, { error: `未知接口: ${subPath}` })
        } catch (error: unknown) {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }), `llm-wiki: ${LLM_WIKI_API_PREFIX}`)
  })
}
