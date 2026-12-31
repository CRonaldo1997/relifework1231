/**
 * User-configurable Tavily and Firecrawl (v2) search and fetch providers registered into `ctx.web`.
 * API keys are resolved at call time from `ctx.credentials` (or `process.env`) by reference name,
 * keeping plaintext secrets out of settings YAML.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  WebError,
  type WebFetchProvider,
  type WebFetchRequest,
  type WebFetchResult,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
  type WebSearchSource,
} from '@deepseek-ai/dsh-web'

/** Supported third-party search/fetch protocols. */
export type CustomWebProviderType = 'tavily' | 'firecrawl'

/** One user-configured Tavily or Firecrawl provider entry. */
export interface CustomWebProviderConfig {
  /** Stable unique id used in `web.searchProvider` / `web.fetchProvider`. */
  id: string
  /** Display name shown in the provider dropdown menus. */
  name: string
  /** Wire protocol adapter to use. */
  type: CustomWebProviderType
  /** Service base URL, e.g. `https://api.tavily.com` or an intranet Firecrawl endpoint. */
  baseUrl: string
  /** Optional credential reference stored through `ctx.credentials` / `process.env`. */
  apiKeyRef?: string
  /** Whether to register this provider for web search (defaults to `true`). */
  enableSearch?: boolean
  /** Whether to register this provider for web fetch (defaults to `true`). */
  enableFetch?: boolean
}

interface ResolvedCredential {
  value: string
}

interface CredentialsLookup {
  resolve(ref: string): Promise<ResolvedCredential | undefined>
}

interface RuntimeLimits {
  readonly maxBodyChars: number
  readonly timeoutMs: number
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

function truncateText(text: string, maxChars: number): { content: string; truncated: boolean } {
  if (text.length <= maxChars) return { content: text, truncated: false }
  return { content: text.slice(0, maxChars), truncated: true }
}

function combineSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timer : AbortSignal.any([signal, timer])
}

async function resolveApiKey(ctx: Context, ref: string | undefined): Promise<string | undefined> {
  if (ref === undefined || ref.trim() === '') return undefined
  const keyName = ref.trim()
  const credentials = (ctx as { get(name: string): unknown }).get('credentials') as CredentialsLookup | undefined
  if (credentials !== undefined) {
    try {
      const resolved = await credentials.resolve(keyName)
      if (resolved?.value) return resolved.value
    } catch (_err) {
      // Fall through to process.env if the credentials service cannot resolve this ref.
    }
  }
  const envValue = process.env[keyName]
  return envValue && envValue.trim() !== '' ? envValue.trim() : undefined
}

async function postJson(
  url: string,
  body: Record<string, unknown>,
  apiKey: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
  providerName?: string,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'accept': 'application/json',
  }
  if (apiKey !== undefined) headers['authorization'] = `Bearer ${apiKey}`
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: combineSignal(timeoutMs, signal),
    })
  } catch (error) {
    const label = providerName ?? url
    throw new WebError(`${label} request failed: ${error instanceof Error ? error.message : String(error)}`, 'WEB_PROVIDER_FAILED', { cause: error })
  }
  const text = await response.text()
  let parsed: Record<string, unknown> = {}
  if (text.trim() !== '') {
    try {
      const json: unknown = JSON.parse(text)
      if (json !== null && typeof json === 'object' && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>
      }
    } catch (_parseErr) {
      if (!response.ok) {
        throw new WebError(`${providerName ?? url} returned HTTP ${response.status}: ${text.slice(0, 300)}`, 'WEB_PROVIDER_FAILED')
      }
    }
  }
  return { status: response.status, data: parsed }
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function toSource(item: unknown): WebSearchSource | undefined {
  if (item === null || typeof item !== 'object') return undefined
  const record = item as Record<string, unknown>
  const url = asString(record['url'])
  if (url === undefined) return undefined
  const title = asString(record['title'])
  const snippet = asString(record['content']) ?? asString(record['description']) ?? asString(record['snippet'])
  const publishedAt = asString(record['published_date']) ?? asString(record['publishedAt']) ?? asString(record['date'])
  return {
    url,
    ...title === undefined ? {} : { title },
    ...snippet === undefined ? {} : { snippet },
    ...publishedAt === undefined ? {} : { publishedAt },
  }
}

function createTavilySearchProvider(ctx: Context, cfg: CustomWebProviderConfig, limits: RuntimeLimits): WebSearchProvider {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl)
  return {
    id: cfg.id,
    title: cfg.name,
    description: {
      en: `Tavily search (${baseUrl})`,
      zh: `Tavily 搜索（${baseUrl}）`,
    },
    available: () => baseUrl !== '',
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const apiKey = await resolveApiKey(ctx, cfg.apiKeyRef)
      const { status, data } = await postJson(
        `${baseUrl}/search`,
        {
          query: request.query,
          max_results: request.maxResults ?? 10,
          include_answer: true,
        },
        apiKey,
        limits.timeoutMs,
        signal,
        cfg.name,
      )
      if (status < 200 || status >= 300) {
        const msg = asString(data['error']) ?? asString(data['detail']) ?? `HTTP ${status}`
        throw new WebError(`${cfg.name} search failed: ${msg}`, 'WEB_PROVIDER_FAILED')
      }
      const sources = asArray(data['results']).map(toSource).filter((s): s is WebSearchSource => s !== undefined)
      const answer = asString(data['answer'])
      return {
        ...answer === undefined ? {} : { content: answer },
        sources,
        truncated: false,
      }
    },
  }
}

function createTavilyFetchProvider(ctx: Context, cfg: CustomWebProviderConfig, limits: RuntimeLimits): WebFetchProvider {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl)
  return {
    id: cfg.id,
    title: cfg.name,
    description: {
      en: `Tavily extract (${baseUrl})`,
      zh: `Tavily 网页提取（${baseUrl}）`,
    },
    available: () => baseUrl !== '',
    async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
      const apiKey = await resolveApiKey(ctx, cfg.apiKeyRef)
      const { status, data } = await postJson(
        `${baseUrl}/extract`,
        { urls: [request.url] },
        apiKey,
        limits.timeoutMs,
        signal,
        cfg.name,
      )
      if (status < 200 || status >= 300) {
        const msg = asString(data['error']) ?? asString(data['detail']) ?? `HTTP ${status}`
        throw new WebError(`${cfg.name} fetch failed: ${msg}`, 'WEB_PROVIDER_FAILED')
      }
      const first = asArray(data['results'])[0] as Record<string, unknown> | undefined
      const raw = asString(first?.['raw_content']) ?? asString(first?.['content']) ?? ''
      const finalUrl = asString(first?.['url']) ?? request.url
      const { content, truncated } = truncateText(raw, limits.maxBodyChars)
      return {
        url: finalUrl,
        statusCode: 200,
        body: { kind: 'text', content },
        truncated,
      }
    },
  }
}

function createFirecrawlSearchProvider(ctx: Context, cfg: CustomWebProviderConfig, limits: RuntimeLimits): WebSearchProvider {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl)
  return {
    id: cfg.id,
    title: cfg.name,
    description: {
      en: `Firecrawl v2 search (${baseUrl})`,
      zh: `Firecrawl v2 搜索（${baseUrl}）`,
    },
    available: () => baseUrl !== '',
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const apiKey = await resolveApiKey(ctx, cfg.apiKeyRef)
      const { status, data } = await postJson(
        `${baseUrl}/v2/search`,
        {
          query: request.query,
          sources: ['web', 'news'],
          limit: request.maxResults ?? 10,
        },
        apiKey,
        limits.timeoutMs,
        signal,
        cfg.name,
      )
      if (status < 200 || status >= 300) {
        const msg = asString(data['error']) ?? asString(data['message']) ?? `HTTP ${status}`
        throw new WebError(`${cfg.name} search failed: ${msg}`, 'WEB_PROVIDER_FAILED')
      }
      const payload = data['data']
      const rawItems: unknown[] = []
      if (Array.isArray(payload)) {
        rawItems.push(...payload)
      } else if (payload !== null && typeof payload === 'object') {
        const grouped = payload as Record<string, unknown>
        rawItems.push(...asArray(grouped['web']), ...asArray(grouped['news']))
      }
      const sources = rawItems.map(toSource).filter((s): s is WebSearchSource => s !== undefined)
      return { sources, truncated: false }
    },
  }
}

function createFirecrawlFetchProvider(ctx: Context, cfg: CustomWebProviderConfig, limits: RuntimeLimits): WebFetchProvider {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl)
  return {
    id: cfg.id,
    title: cfg.name,
    description: {
      en: `Firecrawl v2 scrape (${baseUrl})`,
      zh: `Firecrawl v2 网页抓取（${baseUrl}）`,
    },
    available: () => baseUrl !== '',
    async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
      const apiKey = await resolveApiKey(ctx, cfg.apiKeyRef)
      const { status, data } = await postJson(
        `${baseUrl}/v2/scrape`,
        {
          url: request.url,
          formats: ['markdown'],
          onlyMainContent: true,
        },
        apiKey,
        limits.timeoutMs,
        signal,
        cfg.name,
      )
      if (status < 200 || status >= 300) {
        const msg = asString(data['error']) ?? asString(data['message']) ?? `HTTP ${status}`
        throw new WebError(`${cfg.name} fetch failed: ${msg}`, 'WEB_PROVIDER_FAILED')
      }
      const payload = (data['data'] !== null && typeof data['data'] === 'object')
        ? data['data'] as Record<string, unknown>
        : data
      const markdown = asString(payload['markdown'])
      const html = asString(payload['html'])
      const metadata = (payload['metadata'] !== null && typeof payload['metadata'] === 'object')
        ? payload['metadata'] as Record<string, unknown>
        : undefined
      const statusCode = typeof metadata?.['statusCode'] === 'number' ? metadata['statusCode'] : 200
      const finalUrl = asString(metadata?.['sourceURL']) ?? asString(metadata?.['url']) ?? request.url
      if (markdown !== undefined) {
        const { content, truncated } = truncateText(markdown, limits.maxBodyChars)
        return { url: finalUrl, statusCode, body: { kind: 'text', content }, truncated }
      }
      const { content, truncated } = truncateText(html ?? '', limits.maxBodyChars)
      return { url: finalUrl, statusCode, body: { kind: 'html', content }, truncated }
    },
  }
}

/**
 * Register all configured Tavily and Firecrawl providers into `ctx.web`.
 * Registrations are scoped to the calling fiber via `ctx.effect()`.
 * @param ctx - plugin context carrying `web`.
 * @param providers - configured provider definitions.
 * @param limits - shared timeout and body size limits.
 */
export function registerCustomWebProviders(
  ctx: Context,
  providers: readonly CustomWebProviderConfig[],
  limits: RuntimeLimits,
): () => void {
  const disposers: Array<() => void> = []
  const seen = new Set<string>()
  for (const cfg of providers) {
    const id = cfg.id.trim()
    const baseUrl = normalizeBaseUrl(cfg.baseUrl)
    if (id === '' || baseUrl === '' || seen.has(id)) continue
    seen.add(id)
    const normalized: CustomWebProviderConfig = { ...cfg, id, baseUrl, name: cfg.name.trim() || id }
    if (normalized.enableSearch !== false) {
      const searchProvider = normalized.type === 'tavily'
        ? createTavilySearchProvider(ctx, normalized, limits)
        : createFirecrawlSearchProvider(ctx, normalized, limits)
      try {
        disposers.push(ctx.web.registerSearchProvider(searchProvider))
      } catch (error) {
        ctx.logger.warn(`web-fetch-http: skipped duplicate search provider "${id}": ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (normalized.enableFetch !== false) {
      const fetchProvider = normalized.type === 'tavily'
        ? createTavilyFetchProvider(ctx, normalized, limits)
        : createFirecrawlFetchProvider(ctx, normalized, limits)
      try {
        disposers.push(ctx.web.registerFetchProvider(fetchProvider))
      } catch (error) {
        ctx.logger.warn(`web-fetch-http: skipped duplicate fetch provider "${id}": ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return () => {
    for (const dispose of disposers) dispose()
  }
}
