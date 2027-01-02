/**
 * Local zero-embedding LLM Wiki knowledge base plugin (adapted from
 * `DSH-LLM-wiki-plugin` + BM25 ranking from `dsh-plugin-wiki-tools`).
 *
 * Exposes:
 * - Owner-authenticated `/api/llm-wiki/*` HTTP routes for the browser panel
 * - Model-facing `wiki_query` tool backed by CJK-aware BM25 search
 * - System prompt guidance instructing the agent to consult the wiki when relevant
 *
 * @module @deepseek-ai/dsh-llm-wiki
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import { LlmWikiEngine } from './engine.ts'
import type { WikiEngineConfig } from './engine.ts'
import { registerLlmWikiHttpRoutes } from './http.ts'

export type { Bm25Index } from './bm25.ts'
export type { WikiEngineConfig } from './engine.ts'
export type {
  WikiGraphEdge,
  WikiGraphNode,
  WikiGraphPayload,
  WikiIngestStatus,
  WikiModelOption,
  WikiModelSelection,
  WikiReadFileResult,
  WikiTreeNode,
  WikiUploadFileInput,
  WikiWorkspaceSummary,
} from './types.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'llm-wiki'

/** Required host capability services. */
export const inject = ['llm', 'systemPrompt', 'tools']

/** Plugin configuration for local LLM Wiki engine. */
export interface Config {
  /** Sub-directory name created under each workspace root. Defaults to `'llm-wiki'`. */
  dirName?: string
  /** Optional global shared knowledge base directory. Defaults to `dshHomePath('llm-wiki')`. */
  globalRoot?: string
  /** Maximum characters read from one source file during ingest. Defaults to 60000. */
  maxSourceChars?: number
  /** Maximum output tokens for one ingest call. Defaults to 8192. */
  ingestMaxTokens?: number
  /** Timeout per ingest LLM call in milliseconds. Defaults to 120000. */
  ingestTimeoutMs?: number
  /** Number of concurrent ingest workers. Defaults to 2. */
  concurrency?: number
  /** Maximum wiki pages returned by `wiki_query`. Defaults to 5. */
  maxQueryResults?: number
}

/** Schemastery config schema. */
export const Config = z.object({
  dirName: z.string().default('llm-wiki'),
  globalRoot: z.string().default(''),
  maxSourceChars: z.number().step(1).min(1000).default(60_000),
  ingestMaxTokens: z.number().step(1).min(512).default(8192),
  ingestTimeoutMs: z.number().step(1).min(5000).max(MAX_TIMER_DELAY_MS).default(120_000),
  concurrency: z.number().step(1).min(1).max(8).default(2),
  maxQueryResults: z.number().step(1).min(1).max(20).default(5),
})

function resolveSharedWikiRoot(engine: LlmWikiEngine): string | null {
  const globalRoot = engine.getGlobalRoot()
  if (globalRoot !== undefined && globalRoot !== null && globalRoot.trim().length > 0 && engine.isInitialized(globalRoot)) {
    return globalRoot
  }
  return null
}

/**
 * Mount the LLM Wiki HTTP API, prompt guidance, and `wiki_query` tool.
 * @param ctx - plugin context.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const resolvedGlobalRoot = config.globalRoot && config.globalRoot.trim().length > 0
    ? config.globalRoot.trim()
    : dshHomePath('llm-wiki')
  const engineConfig: WikiEngineConfig = {
    dirName: config.dirName ?? 'llm-wiki',
    globalRoot: resolvedGlobalRoot,
    settingsFile: dshHomePath('llm-wiki-settings.json'),
    maxSourceChars: config.maxSourceChars ?? 60_000,
    ingestMaxTokens: config.ingestMaxTokens ?? 8192,
    ingestTimeoutMs: config.ingestTimeoutMs ?? 120_000,
    concurrency: config.concurrency ?? 2,
    maxQueryResults: config.maxQueryResults ?? 5,
  }
  const engine = new LlmWikiEngine(ctx, engineConfig)
  registerLlmWikiHttpRoutes(ctx, engine)

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'llm-wiki-query',
    order: 150,
    interpolate: false,
    retirement: '共享知识库指导已停用。',
    text: (context) => {
      if (!engine.isQueryEnabled(context.session?.id)) return ''
      const wikiRoot = engine.getGlobalRoot() ?? resolvedGlobalRoot
      return (
        `系统内置全局共享「知识库（LLM Wiki）」，目录路径：${wikiRoot}（默认赋予完全访问权限，所有工作区共用）。`
        + '当用户的问题涉及业务资料、内部口径、文档规范或已上传资料时，'
        + '请先调用 `wiki_query` 工具检索知识库，基于返回内容作答并注明引用页面路径；'
        + '若用户要求删除或更新某篇知识库文档，请直接操作上述目录：'
        + '删除 raw/ 下源文件与 raw/.ingested.json 对应条目，同步清理 wiki/ 中相关页面或段落，重建 index.md 并在 log.md 追加记录。'
      )
    },
  }), 'llm-wiki: system prompt section')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'wiki_query',
    host: 'independent',
    description:
      '在全局共享「知识库（LLM Wiki）」中通过 BM25 全文检索相关知识页面（无需 Embedding）。'
      + '回答业务规则、内部文档或已入库资料相关问题前优先调用。',
    parameters: {
      query: { type: 'string', required: true, description: '要检索的问题或关键词' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, exec) {
      if (!engine.isQueryEnabled(exec.agent?.session?.id)) {
        return '当前对话已关闭「知识库」开关，请勿参考知识库，直接基于对话与通用知识回答。'
      }
      const root = resolveSharedWikiRoot(engine)
      if (root === null) {
        return '共享知识库尚未初始化：请在左侧栏「知识库」面板点击「一键建库」，上传资料后即可在所有工作区检索。'
      }
      try {
        return await engine.searchWiki(root, args.query)
      } catch (error: unknown) {
        return `知识库检索失败：${error instanceof Error ? error.message : String(error)}`
      }
    },
  })), 'llm-wiki: wiki_query tool')
}
