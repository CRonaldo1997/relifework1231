/**
 * Pure Node.js local LLM Wiki engine:
 * - Creates and manages `<workspace>/llm-wiki/` (`raw/`, `wiki/entities`, `wiki/concepts`,
 *   `wiki/sources`, `index.md`, `log.md`, `schema.md`)
 * - Tracks SHA-256 content hashes in `raw/.ingested.json` to skip unchanged sources
 * - Extracts PDF text via local Python `pypdf` when present (falls back cleanly with error message)
 * - Generates interlinked wiki pages via `ctx.llm.prepareCall` + `BlockAssembler`
 * - Answers `wiki_query` with CJK-aware BM25 ranking + `index.md` overview
 * - Computes `[[wikilink]]` knowledge graph and lint health report (orphans, isolated, dead links)
 *
 * @module @deepseek-ai/dsh-llm-wiki/engine
 */

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'llm-wiki-ingest': true
  }
  interface MessageSourceMap {
    'dsh-llm-wiki': { kind: 'dsh-llm-wiki' }
  }
}

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { unzipSync } from 'fflate'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment/types'
import type {} from '@deepseek-ai/dsh-attachment'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { buildBm25Index, rankBm25 } from './bm25.ts'
import type {
  WikiGraphEdge,
  WikiGraphNode,
  WikiGraphPayload,
  WikiIngestStatus,
  WikiModelOption,
  WikiModelSelection,
  WikiReadFileResult,
  WikiTreeNode,
  WikiUploadFileInput,
} from './types.ts'

const execFileAsync = promisify(execFile)

/** Timeout error code for LLM Wiki ingest requests. */
export const WIKI_INGEST_TIMEOUT_CODE = 'LLM_WIKI_INGEST_TIMEOUT'

/** Engine configuration bounds. */
export interface WikiEngineConfig {
  readonly dirName: string
  readonly globalRoot?: string
  readonly settingsFile?: string
  readonly maxSourceChars: number
  readonly ingestMaxTokens: number
  readonly ingestTimeoutMs: number
  readonly concurrency: number
  readonly maxQueryResults: number
}

interface IngestRecord {
  readonly hash: string
  readonly date: string
}

interface MutableIngestJob {
  readonly jobId: string
  readonly root: string
  status: 'running' | 'done' | 'error'
  done: number
  total: number
  current: string
  message: string
  errors: string[]
  logEntries: string[]
}

interface CollectedMdFile {
  readonly path: string
  readonly name: string
  readonly category: string
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}

function textFromBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function parseJsonObject(raw: string): Record<string, unknown> {
  let s = raw.trim()
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start >= 0 && end > start) s = s.slice(start, end + 1)
  const parsed: unknown = JSON.parse(s)
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('模型返回的不是合法 JSON 对象')
  }
  return parsed as Record<string, unknown>
}

function extractTitle(markdown: string, fileName: string): string {
  const match = /^#\s+(.+)$/m.exec(markdown)
  return match?.[1]?.trim() || fileName.replace(/\.md$/i, '')
}

function normalizeComparePath(p: string): string {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(normalizeComparePath(root), normalizeComparePath(candidate))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function resolvePythonCandidates(): string[] {
  const relParts = process.platform === 'win32'
    ? ['dependencies', 'python', 'python.exe']
    : ['dependencies', 'python', 'bin', 'python3']
  const candidates: string[] = []
  const envRuntime = process.env['DSH_PRIMARY_RUNTIME']?.trim()
  if (envRuntime) {
    const bundled = join(envRuntime, ...relParts)
    if (existsSync(bundled)) candidates.push(bundled)
  }
  const installedBundled = join(dshHomePath('dsh-runtimes', 'dsh-primary-runtime'), ...relParts)
  if (existsSync(installedBundled) && !candidates.includes(installedBundled)) {
    candidates.push(installedBundled)
  }
  const sysPython = process.platform === 'win32' ? 'python' : 'python3'
  if (!candidates.includes(sysPython)) candidates.push(sysPython)
  return candidates
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
}

function extractTextFromDocxXml(xml: string): string {
  const paragraphs: string[] = []
  const normalized = xml
    .replace(/<w:tab(?:\s[^>]*)?\/>/g, '\t')
    .replace(/<w:br(?:\s[^>]*)?\/>/g, '\n')
    .replace(/<w:cr(?:\s[^>]*)?\/>/g, '\n')
  const pMatches = normalized.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g) ?? [normalized]
  for (const p of pMatches) {
    const runs: string[] = []
    for (const match of p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
      runs.push(decodeXmlEntities(match[1] ?? ''))
    }
    const line = runs.join('').trimEnd()
    if (line.trim().length > 0) paragraphs.push(line)
  }
  return paragraphs.join('\n\n')
}

function extractTextFromPptxFiles(files: Readonly<Record<string, Uint8Array>>): string {
  const slideEntries: Array<{ num: number; xml: string }> = []
  for (const [name, bytes] of Object.entries(files)) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name)
    if (!m || m[1] === undefined) continue
    slideEntries.push({
      num: Number.parseInt(m[1], 10),
      xml: Buffer.from(bytes).toString('utf8'),
    })
  }
  slideEntries.sort((a, b) => a.num - b.num)
  const slides: string[] = []
  for (const slide of slideEntries) {
    const lines: string[] = []
    const normalized = slide.xml.replace(/<a:br(?:\s[^>]*)?\/>/g, '\n')
    const pMatches = normalized.match(/<a:p(?:\s[^>]*)?>[\s\S]*?<\/a:p>/g) ?? [normalized]
    for (const p of pMatches) {
      const runs: string[] = []
      for (const match of p.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
        runs.push(decodeXmlEntities(match[1] ?? ''))
      }
      const line = runs.join('').trim()
      if (line.length > 0) lines.push(line)
    }
    if (lines.length > 0) {
      slides.push(`### 第 ${String(slide.num)} 页\n\n${lines.join('\n')}`)
    }
  }
  return slides.join('\n\n')
}

function extractTextFromXlsxFiles(files: Readonly<Record<string, Uint8Array>>): string {
  const sharedStrings: string[] = []
  const sharedBytes = files['xl/sharedStrings.xml']
  if (sharedBytes !== undefined) {
    const sharedXml = Buffer.from(sharedBytes).toString('utf8')
    for (const si of sharedXml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)) {
      const parts: string[] = []
      for (const t of (si[1] ?? '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
        parts.push(decodeXmlEntities(t[1] ?? ''))
      }
      sharedStrings.push(parts.join(''))
    }
  }

  const sheetNames: string[] = []
  const wbBytes = files['xl/workbook.xml']
  if (wbBytes !== undefined) {
    const wbXml = Buffer.from(wbBytes).toString('utf8')
    for (const sh of wbXml.matchAll(/<sheet\b[^>]*?\bname="([^"]*)"/g)) {
      sheetNames.push(decodeXmlEntities(sh[1] ?? ''))
    }
  }

  const sheetEntries: Array<{ num: number; xml: string }> = []
  for (const [name, bytes] of Object.entries(files)) {
    const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(name)
    if (!m || m[1] === undefined) continue
    sheetEntries.push({
      num: Number.parseInt(m[1], 10),
      xml: Buffer.from(bytes).toString('utf8'),
    })
  }
  sheetEntries.sort((a, b) => a.num - b.num)

  const sections: string[] = []
  for (const [idx, sheet] of sheetEntries.entries()) {
    const title = sheetNames[idx] || `Sheet${String(sheet.num)}`
    const rows: string[] = []
    for (const rowMatch of sheet.xml.matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = []
      for (const cellMatch of (rowMatch[1] ?? '').matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cellMatch[1] ?? ''
        const body = cellMatch[2] ?? ''
        const typeMatch = /\bt="([^"]*)"/.exec(attrs)
        const cellType = typeMatch?.[1] ?? ''
        let val = ''
        if (cellType === 'inlineStr') {
          const inlineParts: string[] = []
          for (const t of body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
            inlineParts.push(decodeXmlEntities(t[1] ?? ''))
          }
          val = inlineParts.join('')
        } else {
          const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)
          const rawVal = vMatch ? decodeXmlEntities(vMatch[1] ?? '') : ''
          if (cellType === 's') {
            const sIdx = Number.parseInt(rawVal, 10)
            val = Number.isFinite(sIdx) ? (sharedStrings[sIdx] ?? rawVal) : rawVal
          } else {
            val = rawVal
          }
        }
        const cleaned = val.replace(/\s+/g, ' ').trim()
        if (cleaned.length > 0) cells.push(cleaned)
      }
      if (cells.length > 0) rows.push(cells.join('\t'))
    }
    if (rows.length > 0) {
      sections.push(`### 工作表：${title}\n\n${rows.join('\n')}`)
    }
  }
  return sections.join('\n\n')
}

const IMAGE_MEDIA_TYPE_BY_EXT: Readonly<Record<string, ImageMediaType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const SCANNED_PDF_MIN_CHARS = 80
const SCANNED_PDF_MAX_PAGES = 12
const OCR_BATCH_SIZE = 4

function imageMediaTypeFor(filePath: string): ImageMediaType | undefined {
  return IMAGE_MEDIA_TYPE_BY_EXT[extname(filePath).toLowerCase()]
}

function isLikelyBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 4096)
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

/**
 * Decode uploaded text bytes: UTF-8 (with or without BOM) first, then GB18030
 * for Chinese Windows exports (for example Excel CSV) that are not valid UTF-8.
 */
function decodeTextBuffer(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch (_notUtf8) {
    // Invalid UTF-8 sequences mean a legacy Chinese code page, decoded as GB18030.
    return new TextDecoder('gb18030').decode(buf)
  }
}

/** File extensions that the OS would execute or script on open; refused by the default-app action. */
const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.exe', '.bat', '.cmd', '.com', '.scr', '.msi', '.ps1', '.psm1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.lnk', '.hta', '.jar', '.reg', '.sh', '.app',
])

/**
 * Local LLM Wiki engine scoped to explicit wiki root directories (`<workspace>/llm-wiki`).
 */
export class LlmWikiEngine {
  /** Resolved engine configuration bounds and directories. */
  readonly config: WikiEngineConfig
  private activeRoot: string | null = null
  private customGlobalRoot: string | null = null
  private selectedModel: WikiModelSelection | null = null
  private defaultEnabled = true
  private readonly enabledBySession = new Map<string, boolean>()
  private readonly jobs = new Map<string, MutableIngestJob>()
  /** Serializes wiki page writes so concurrent ingest workers never merge over each other. */
  private pageWriteChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly ctx: Context,
    config: WikiEngineConfig,
  ) {
    this.config = config
    this.loadSettings()
  }

  /** Load persisted custom knowledge base root directory and model selection if present. */
  loadSettings(): void {
    const file = this.config.settingsFile
    if (!file || !existsSync(file)) return
    let raw: { rootDir?: unknown; selectedModel?: { provider?: unknown; model?: unknown } | null }
    try {
      raw = JSON.parse(readFileSync(file, 'utf8')) as {
        rootDir?: unknown
        selectedModel?: { provider?: unknown; model?: unknown } | null
      }
    } catch (_corruptSettings) {
      // Ignore corrupt settings file and fall back to defaults.
      return
    }
    if (typeof raw.rootDir === 'string' && raw.rootDir.trim().length > 0) {
      this.customGlobalRoot = resolve(raw.rootDir.trim())
      this.activeRoot = this.customGlobalRoot
    }
    if (
      raw.selectedModel
      && typeof raw.selectedModel.provider === 'string'
      && typeof raw.selectedModel.model === 'string'
      && raw.selectedModel.provider.trim().length > 0
      && raw.selectedModel.model.trim().length > 0
    ) {
      this.selectedModel = {
        provider: raw.selectedModel.provider.trim(),
        model: raw.selectedModel.model.trim(),
      }
    }
  }

  private async saveSettings(): Promise<void> {
    const file = this.config.settingsFile
    if (!file) return
    await mkdir(dirname(file), { recursive: true })
    await writeFile(
      file,
      JSON.stringify({
        rootDir: this.customGlobalRoot,
        selectedModel: this.selectedModel,
      }, null, 2),
      'utf8',
    )
  }

  /**
   * Return whether the user explicitly chose a custom shared knowledge base directory.
   * @returns true when a custom folder path was configured.
   */
  hasCustomGlobalRoot(): boolean {
    return this.customGlobalRoot !== null
  }

  /**
   * Return the effective shared knowledge base root directory (custom path if set, else default).
   * @returns resolved directory path or null.
   */
  getGlobalRoot(): string | null {
    return this.customGlobalRoot ?? this.config.globalRoot ?? null
  }

  /**
   * Set and persist a custom directory path for the shared knowledge base.
   * @param dirPath - user-selected directory path.
   * @returns resolved absolute path.
   */
  async setGlobalRoot(dirPath: string): Promise<string> {
    const trimmed = dirPath.trim()
    if (trimmed.length === 0) {
      throw new Error('知识库路径不能为空')
    }
    const resolved = resolve(trimmed)
    await mkdir(resolved, { recursive: true })
    this.customGlobalRoot = resolved
    this.activeRoot = resolved
    await this.saveSettings()
    return resolved
  }

  /**
   * Open the OS native folder selection dialog and return the chosen path, or null if canceled.
   * @returns selected absolute folder path or null.
   */
  async pickDirectory(): Promise<string | null> {
    if (process.platform === 'win32') {
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$dlg.Description = "请选择共享知识库目录"',
        '$dlg.ShowNewFolderButton = $true',
        'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
      ].join('; ')
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-STA', '-Command', script],
        { maxBuffer: 1024 * 1024 },
      )
      const picked = stdout.trim()
      return picked.length > 0 ? resolve(picked) : null
    }
    if (process.platform === 'darwin') {
      try {
        const { stdout } = await execFileAsync('osascript', [
          '-e', 'POSIX path of (choose folder with prompt "请选择共享知识库目录")',
        ])
        const picked = stdout.trim()
        return picked.length > 0 ? resolve(picked) : null
      } catch (_canceled) {
        return null
      }
    }
    try {
      const { stdout } = await execFileAsync('zenity', ['--file-selection', '--directory', '--title=请选择共享知识库目录'])
      const picked = stdout.trim()
      return picked.length > 0 ? resolve(picked) : null
    } catch (_canceled) {
      return null
    }
  }

  /**
   * Return the explicit model selected for Knowledge Base ingest/OCR, or null to follow default.
   * @returns explicit model selection or null.
   */
  getSelectedModel(): WikiModelSelection | null {
    return this.selectedModel
  }

  /**
   * Set the explicit model selected for Knowledge Base ingest/OCR.
   * @param selection - provider and model id, or null to follow default.
   */
  setSelectedModel(selection: WikiModelSelection | null): void {
    if (selection && selection.provider.trim().length > 0 && selection.model.trim().length > 0) {
      this.selectedModel = {
        provider: selection.provider.trim(),
        model: selection.model.trim(),
      }
    } else {
      this.selectedModel = null
    }
    void this.saveSettings().catch((_saveFailure: unknown) => {
      // Settings persistence is best effort; the in-memory selection stays active.
    })
  }

  /**
   * List models currently advertised by all registered LLM providers.
   * @returns selectable provider/model options.
   */
  async listAvailableModels(): Promise<WikiModelOption[]> {
    const out: WikiModelOption[] = []
    const providers = this.ctx.llm.listProviders()
    for (const provider of providers) {
      let models: Awaited<ReturnType<typeof this.ctx.llm.listModels>>
      try {
        models = await this.ctx.llm.listModels(provider.id)
      } catch (_providerError) {
        // Skip providers whose model catalog is temporarily unavailable.
        continue
      }
      for (const model of models) {
        out.push({
          provider: provider.id,
          model: model.id,
          label: `${model.name || model.id} (${provider.name || provider.id})`,
        })
      }
    }
    return out
  }

  /**
   * Resolve the active ingest/OCR model selection, preferring explicit choice over agent default.
   * @returns effective provider and model selection, or null if none is configured.
   */
  getEffectiveModel(): WikiModelSelection | null {
    if (this.selectedModel !== null) return this.selectedModel
    const defaultModel = this.ctx.get('agentDefaultModel')?.currentSelection()
    if (defaultModel && defaultModel.provider && defaultModel.model) {
      return { provider: defaultModel.provider, model: defaultModel.model }
    }
    return null
  }

  /**
   * Return whether knowledge base grounding is enabled for a session (falls back to default).
   * @param sessionId - optional session identifier.
   * @returns true when wiki grounding is active.
   */
  isQueryEnabled(sessionId?: string): boolean {
    if (sessionId !== undefined && sessionId.length > 0) {
      const explicit = this.enabledBySession.get(sessionId)
      if (explicit !== undefined) return explicit
    }
    return this.defaultEnabled
  }

  /**
   * Set whether knowledge base grounding is enabled for a session (and/or default).
   * @param sessionId - session identifier, or undefined to change the default.
   * @param enabled - target enabled flag.
   */
  setQueryEnabled(sessionId: string | undefined, enabled: boolean): void {
    if (sessionId !== undefined && sessionId.length > 0) {
      if (this.enabledBySession.has(sessionId)) {
        this.enabledBySession.delete(sessionId)
      } else if (this.enabledBySession.size >= 500) {
        const oldest = this.enabledBySession.keys().next().value
        if (oldest !== undefined) this.enabledBySession.delete(oldest)
      }
      this.enabledBySession.set(sessionId, enabled)
    } else {
      this.defaultEnabled = enabled
    }
  }

  /**
   * Return the currently selected wiki root path, if any.
   * @returns active wiki root directory or null.
   */
  getActiveRoot(): string | null {
    return this.activeRoot
  }

  /**
   * Return whether `root` is the configured shared knowledge base directory (or the active one).
   * @param root - candidate directory path.
   * @returns true when `root` matches the configured or active root.
   */
  isKnownRoot(root: string): boolean {
    const target = normalizeComparePath(root)
    return [this.getGlobalRoot(), this.activeRoot]
      .filter((candidate): candidate is string => candidate !== null && candidate.length > 0)
      .some(candidate => normalizeComparePath(candidate) === target)
  }

  /**
   * Set the active wiki root path used by the `wiki_query` tool.
   * @param root - directory path to activate.
   */
  setActiveRoot(root: string): void {
    const trimmed = root.trim()
    this.activeRoot = trimmed.length > 0 ? resolve(trimmed) : null
  }

  /**
   * Derive the wiki directory path for a workspace directory.
   * @param workspaceDir - workspace root path.
   * @returns derived wiki sub-directory path.
   */
  wikiRootFor(workspaceDir: string): string {
    return join(resolve(workspaceDir), this.config.dirName)
  }

  /**
   * Return whether `wikiRoot` already contains an initialized `index.md`.
   * @param wikiRoot - wiki root directory.
   * @returns true when `index.md` exists.
   */
  isInitialized(wikiRoot: string): boolean {
    return existsSync(join(resolve(wikiRoot), 'index.md'))
  }

  /**
   * Ensure a file stays strictly inside `wikiRoot`.
   * @param wikiRoot - allowed root directory.
   * @param targetPath - candidate path inside `wikiRoot`.
   * @returns resolved safe path.
   */
  assertInside(wikiRoot: string, targetPath: string): string {
    const resolvedRoot = resolve(wikiRoot)
    const resolvedTarget = resolve(targetPath)
    if (!isInsideRoot(resolvedRoot, resolvedTarget)) {
      throw new Error('路径超出当前知识库目录范围')
    }
    return resolvedTarget
  }

  /**
   * Initialize the wiki skeleton under `<workspaceDir>/<dirName>`.
   * Idempotent: returns `exists: true` when already initialized.
   * @param workspaceDir - workspace root path.
   * @returns creation status and wiki root directory.
   */
  async createWiki(workspaceDir: string): Promise<{ exists: boolean; root: string }> {
    const trimmed = workspaceDir.trim()
    if (trimmed.length === 0) throw new Error('未提供工作区路径')
    return await this.createWikiAtRoot(this.wikiRootFor(trimmed))
  }

  /**
   * Initialize the wiki skeleton directly at `wikiRoot` (used for global shared KB and workspaces).
   * Idempotent: returns `exists: true` when already initialized.
   * @param wikiRoot - target knowledge base directory.
   * @returns creation status and resolved root directory.
   */
  async createWikiAtRoot(wikiRoot: string): Promise<{ exists: boolean; root: string }> {
    const trimmed = wikiRoot.trim()
    if (trimmed.length === 0) throw new Error('未提供知识库路径')
    const root = resolve(trimmed)
    this.activeRoot = root

    if (existsSync(join(root, 'index.md'))) {
      return { exists: true, root }
    }

    const subdirs = ['raw/assets', 'wiki/entities', 'wiki/concepts', 'wiki/sources']
    for (const sub of subdirs) {
      await mkdir(join(root, sub), { recursive: true })
    }

    const today = new Date().toISOString().slice(0, 10)
    await this.writeIfMissing(
      join(root, 'index.md'),
      '# LLM Wiki 索引\n\n> 由寿再办公 LLM Wiki 自动生成，摄取资料后自动更新。\n\n## 实体\n\n（暂无）\n\n## 概念\n\n（暂无）\n\n## 来源\n\n（暂无）\n',
    )
    await this.writeIfMissing(
      join(root, 'log.md'),
      `## [${today}] init | 知识库创建\n\n`,
    )
    await this.writeIfMissing(
      join(root, 'schema.md'),
      '# LLM Wiki 约定 (schema)\n\n- 目录：`raw/` 原始来源（只读）、`wiki/` 知识页面\n- 链接：优先 `[[页面名]]`，兼容 `[文本](相对路径.md)`\n- 摄取：读 raw → 生成/更新 wiki 页面 → 重建 index.md → 追加 log.md\n',
    )
    return { exists: false, root }
  }

  /**
   * Build the recursive file tree for a wiki root.
   * @param wikiRoot - wiki root directory.
   * @returns recursive tree nodes and whether the root directory was missing.
   */
  async listTree(wikiRoot: string): Promise<{ tree: WikiTreeNode[]; missing: boolean }> {
    const root = resolve(wikiRoot)
    if (!existsSync(root)) return { tree: [], missing: true }
    const info = await stat(root)
    if (!info.isDirectory()) throw new Error('知识库路径不是目录')
    return { tree: await this.walkTree(root, 0), missing: false }
  }

  private async walkTree(dir: string, depth: number): Promise<WikiTreeNode[]> {
    if (depth > 8) return []
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    const nodes: WikiTreeNode[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        nodes.push({
          name: entry.name,
          type: 'directory',
          path: fullPath,
          children: await this.walkTree(fullPath, depth + 1),
        })
      } else if (entry.isFile()) {
        const st = await stat(fullPath).catch(() => undefined)
        nodes.push({
          name: entry.name,
          type: 'file',
          path: fullPath,
          ...(st === undefined ? {} : { size: st.size }),
        })
      }
    }
    return nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
  }

  /**
   * Read a text file, extract `.docx`/`.pptx`/`.xlsx` text, or signal PDF/image preview for a path inside `wikiRoot`.
   * @param wikiRoot - wiki root directory.
   * @param targetPath - file path inside `wikiRoot`.
   * @returns structured preview result.
   */
  async readWikiFile(wikiRoot: string, targetPath: string): Promise<WikiReadFileResult> {
    const safePath = this.assertInside(wikiRoot, targetPath)
    const info = await stat(safePath)
    if (!info.isFile()) throw new Error('目标不是普通文件')
    if (/\.pdf$/i.test(safePath)) {
      return { kind: 'pdf', path: safePath }
    }
    const imageType = imageMediaTypeFor(safePath)
    if (imageType !== undefined) {
      return { kind: 'image', path: safePath, mediaType: imageType }
    }
    if (/\.docx$/i.test(safePath)) {
      const text = await this.extractDocxText(safePath)
      return {
        kind: 'text',
        path: safePath,
        text: text.length > 0 ? text : '（该 Word 文档未提取到可显示的文本内容，可右键「用默认应用打开」。）',
      }
    }
    if (/\.pptx$/i.test(safePath)) {
      const text = await this.extractPptxText(safePath)
      return {
        kind: 'text',
        path: safePath,
        text: text.length > 0 ? text : '（该 PPT 演示文稿未提取到可显示的文本内容，可右键「用默认应用打开」。）',
      }
    }
    if (/\.xlsx$/i.test(safePath)) {
      const text = await this.extractXlsxText(safePath)
      return {
        kind: 'text',
        path: safePath,
        text: text.length > 0 ? text : '（该 Excel 表格未提取到可显示的文本内容，可右键「用默认应用打开」。）',
      }
    }
    const buf = await readFile(safePath)
    if (isLikelyBinary(buf)) {
      return {
        kind: 'text',
        path: safePath,
        text: '（该文件为二进制格式，暂不支持直接文本预览，可右键「用默认应用打开」。）',
      }
    }
    return { kind: 'text', path: safePath, text: decodeTextBuffer(buf) }
  }

  /**
   * Write uploaded text/binary files safely into `<wikiRoot>/raw/`.
   * @param wikiRoot - wiki root directory.
   * @param files - uploaded file descriptors.
   * @returns saved file names and destination paths.
   */
  async uploadFiles(
    wikiRoot: string,
    files: readonly WikiUploadFileInput[],
  ): Promise<{ results: { name: string; dest: string }[] }> {
    const root = resolve(wikiRoot)
    const rawDir = join(root, 'raw')
    await mkdir(rawDir, { recursive: true })
    this.activeRoot = root

    const results: { name: string; dest: string }[] = []
    for (const file of files) {
      const cleaned = basename(String(file.name || 'file').replace(/[/\\]/g, '_')).replace(/^\.+/, '').trim()
      const safeName = cleaned.length > 0 ? cleaned : 'file'
      const dest = this.uniquePath(join(rawDir, safeName))
      if (file.kind === 'text') {
        await writeFile(dest, String(file.content ?? ''), 'utf8')
      } else {
        await writeFile(dest, Buffer.from(String(file.base64 ?? ''), 'base64'))
      }
      results.push({ name: basename(dest), dest })
    }
    return { results }
  }

  /**
   * Build the `[[wikilink]]` knowledge graph over `<wikiRoot>/wiki/`.
   * @param wikiRoot - wiki root directory.
   * @returns nodes and undirected edges.
   */
  async buildGraph(wikiRoot: string): Promise<WikiGraphPayload> {
    const files = await this.collectWikiMarkdown(resolve(wikiRoot))
    const nodes: WikiGraphNode[] = []
    const byTitle = new Map<string, WikiGraphNode>()
    const byTitleLower = new Map<string, WikiGraphNode>()
    const byBase = new Map<string, WikiGraphNode>()
    const usedIds = new Set<string>()
    const fileDocs: Array<{ id: string; text: string }> = []

    for (const file of files) {
      const text = await readFile(file.path, 'utf8').catch(() => '')
      const title = extractTitle(text, file.name)
      const base = file.name.replace(/\.md$/i, '').toLowerCase()
      let id = title
      if (usedIds.has(id)) {
        let n = 2
        while (usedIds.has(`${title} (${String(n)})`)) n += 1
        id = `${title} (${String(n)})`
      }
      usedIds.add(id)
      const node: WikiGraphNode = { id, path: file.path, category: file.category, base }
      nodes.push(node)
      if (!byTitle.has(title)) byTitle.set(title, node)
      if (!byTitleLower.has(title.toLowerCase())) byTitleLower.set(title.toLowerCase(), node)
      if (!byBase.has(base)) byBase.set(base, node)
      fileDocs.push({ id, text })
    }

    const edges: WikiGraphEdge[] = []
    const seen = new Set<string>()
    const addEdge = (a: string, b: string): void => {
      if (a === b) return
      const key = [a, b].sort().join('||')
      if (seen.has(key)) return
      seen.add(key)
      edges.push({ source: a, target: b })
    }

    for (const doc of fileDocs) {
      for (const match of doc.text.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
        const targetTitle = (match[1] ?? '').trim()
        const stem = targetTitle.replace(/\.md$/i, '').toLowerCase()
        const targetNode = byTitle.get(targetTitle) ?? byTitleLower.get(targetTitle.toLowerCase()) ?? byBase.get(stem)
        if (targetNode !== undefined) addEdge(doc.id, targetNode.id)
      }
      for (const match of doc.text.matchAll(/\[[^\]]*\]\(([^)]+\.md)\)/g)) {
        const rel = match[1] ?? ''
        const base = basename(rel).replace(/\.md$/i, '').toLowerCase()
        const targetNode = byBase.get(base)
        if (targetNode !== undefined) addEdge(doc.id, targetNode.id)
      }
    }

    return { nodes, edges }
  }

  /**
   * Produce a health report covering orphan pages, isolated pages, and dead wikilinks.
   * @param wikiRoot - wiki root directory.
   * @returns formatted Chinese lint report.
   */
  async lintWiki(wikiRoot: string): Promise<string> {
    const root = resolve(wikiRoot)
    const graph = await this.buildGraph(root)
    const inbound = new Map<string, number>()
    const outbound = new Map<string, number>()
    const knownTitles = new Set<string>()
    const knownTitlesLower = new Set<string>()
    const knownBases = new Set<string>()

    for (const node of graph.nodes) {
      inbound.set(node.id, 0)
      outbound.set(node.id, 0)
      knownTitles.add(node.id)
      knownTitlesLower.add(node.id.toLowerCase())
      if (node.base !== undefined) knownBases.add(node.base)
    }
    for (const edge of graph.edges) {
      inbound.set(edge.target, (inbound.get(edge.target) ?? 0) + 1)
      outbound.set(edge.source, (outbound.get(edge.source) ?? 0) + 1)
    }

    const orphans = graph.nodes.filter(n => (inbound.get(n.id) ?? 0) === 0).map(n => n.id)
    const isolated = graph.nodes
      .filter(n => (inbound.get(n.id) ?? 0) === 0 && (outbound.get(n.id) ?? 0) === 0)
      .map(n => n.id)

    const deadLinks = new Set<string>()
    for (const node of graph.nodes) {
      const text = await readFile(node.path, 'utf8').catch(() => '')
      for (const match of text.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
        const target = (match[1] ?? '').trim()
        const stem = target.replace(/\.md$/i, '').toLowerCase()
        if (
          target.length > 0
          && !knownTitles.has(target)
          && !knownTitlesLower.has(target.toLowerCase())
          && !knownBases.has(stem)
        ) {
          deadLinks.add(`${node.id} → [[${target}]]`)
        }
      }
    }

    const lines = [
      '【LLM Wiki 自检报告】',
      '',
      `页面总数：${String(graph.nodes.length)}　链接总数：${String(graph.edges.length)}`,
      '',
      `● 孤儿页（无入链）：${String(orphans.length)}`,
      ...orphans.map(id => `  - [[${id}]]`),
      '',
      `● 孤立页（无入链且无出链）：${String(isolated.length)}`,
      ...isolated.map(id => `  - [[${id}]]`),
      '',
      `● 失效双链：${String(deadLinks.size)}`,
      ...[...deadLinks].map(item => `  - ${item}`),
    ]
    if (orphans.length === 0 && deadLinks.size === 0) {
      lines.push('', '✓ 知识库结构健康，无孤儿页与失效双链。')
    }
    return lines.join('\n')
  }

  /**
   * Search the wiki using CJK-aware BM25 ranking (zero embedding) and prepend `index.md`.
   * @param wikiRoot - wiki root directory.
   * @param query - user question or keywords.
   * @returns formatted grounding text with page citations.
   */
  async searchWiki(wikiRoot: string, query: string): Promise<string> {
    return await this.searchMultipleWikis([{ label: '知识库', root: wikiRoot }], query)
  }

  /**
   * Search one or more wiki roots (e.g., global shared KB + current workspace KB)
   * using merged CJK-aware BM25 ranking (zero embedding).
   * @param targets - ordered list of labeled wiki root directories.
   * @param query - user question or keywords.
   * @returns formatted grounding text with source labels and page citations.
   */
  async searchMultipleWikis(
    targets: ReadonlyArray<{ label: string; root: string }>,
    query: string,
  ): Promise<string> {
    const seenRoots = new Set<string>()
    const documents = new Map<string, string>()
    const metaByPath = new Map<string, { label: string; root: string; name: string; text: string }>()
    const indexBlocks: string[] = []

    for (const target of targets) {
      const root = resolve(target.root)
      if (seenRoots.has(root)) continue
      seenRoots.add(root)
      const indexText = await readFile(join(root, 'index.md'), 'utf8').catch(() => '')
      if (indexText.length > 0) {
        indexBlocks.push(`【${target.label} 索引】\n${indexText.slice(0, 1000)}`)
      }
      const files = await this.collectWikiMarkdown(root)
      for (const file of files) {
        const text = await readFile(file.path, 'utf8').catch(() => '')
        const title = extractTitle(text, file.name)
        // Boost title/filename terms by repeating them in the indexed text.
        documents.set(file.path, `${title}\n${title}\n${file.name}\n${text}`)
        metaByPath.set(file.path, { label: target.label, root, name: file.name, text })
      }
    }

    const index = buildBm25Index(documents)
    const scores = rankBm25(index, query)
    const ranked = [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, this.config.maxQueryResults)

    const parts: string[] = ['【LLM Wiki 检索结果（BM25）】', '']
    for (const block of indexBlocks) {
      parts.push(block, '')
    }
    if (ranked.length === 0) {
      parts.push(`未在知识库中找到与「${query}」直接匹配的页面，可参考上方索引或补充资料。`)
    } else {
      parts.push('相关页面（按 BM25 相关度排序）：')
      for (const [filePath, score] of ranked) {
        const meta = metaByPath.get(filePath)
        if (meta === undefined) continue
        const rel = relative(meta.root, filePath).replace(/\\/g, '/')
        parts.push(
          '',
          `===== [${meta.label}] ${meta.name}（相关度 ${score.toFixed(2)}）=====`,
          `路径：${rel}`,
          meta.text.slice(0, 1400),
        )
      }
    }
    parts.push('', '请基于上述内容作答，并明确引用相关页面路径与来源知识库。')
    return parts.join('\n')
  }

  /**
   * Start an asynchronous ingest job over new or hash-changed files under `<wikiRoot>/raw/`.
   * @param wikiRoot - wiki root directory.
   * @returns job identifier (or null when up-to-date) and file count.
   */
  async startIngest(wikiRoot: string): Promise<{ jobId: string | null; total: number; message?: string }> {
    const root = resolve(wikiRoot)
    this.activeRoot = root
    const rawDir = join(root, 'raw')
    if (!existsSync(rawDir)) {
      throw new Error('raw/ 目录不存在，请先点击「建库」')
    }

    for (const running of this.jobs.values()) {
      if (running.root === root && running.status === 'running') {
        return { jobId: running.jobId, total: running.total, message: '该知识库已有摄取任务正在进行' }
      }
    }

    const ledger = await this.loadIngestLedger(rawDir)
    const entries = await readdir(rawDir, { withFileTypes: true })
    const todo: Array<{ name: string; hash: string }> = []

    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue
      const buf = await readFile(join(rawDir, entry.name))
      const hash = sha256Hex(buf)
      if (ledger[entry.name]?.hash === hash) continue
      todo.push({ name: entry.name, hash })
    }

    if (todo.length === 0) {
      return { jobId: null, total: 0, message: '没有新增或变更的待摄取文件' }
    }

    const jobId = `ingest-${String(Date.now())}-${String(Math.floor(Math.random() * 100000))}`
    const job: MutableIngestJob = {
      jobId,
      root,
      status: 'running',
      done: 0,
      total: todo.length,
      current: '准备中…',
      message: '',
      errors: [],
      logEntries: [],
    }
    this.pruneCompletedJobs()
    this.jobs.set(jobId, job)

    void this.runIngestJob(root, rawDir, todo, ledger, job).catch((error: unknown) => {
      job.status = 'error'
      job.message = error instanceof Error ? error.message : String(error)
    })

    return { jobId, total: todo.length }
  }

  /**
   * Retrieve the current status of an ingest job.
   * @param jobId - ingest job identifier.
   * @returns job progress snapshot or undefined.
   */
  getIngestStatus(jobId: string): WikiIngestStatus | undefined {
    const job = this.jobs.get(jobId)
    if (job === undefined) return undefined
    return {
      jobId: job.jobId,
      status: job.status,
      done: job.done,
      total: job.total,
      current: job.current,
      message: job.message,
      errors: [...job.errors],
    }
  }

  /**
   * Rebuild `index.md` from all markdown pages under `<wikiRoot>/wiki/`.
   * @param wikiRoot - wiki root directory.
   */
  async rebuildIndex(wikiRoot: string): Promise<void> {
    const root = resolve(wikiRoot)
    const files = await this.collectWikiMarkdown(root)
    const sections: Record<'entities' | 'concepts' | 'sources', Array<{ title: string; summary: string }>> = {
      entities: [],
      concepts: [],
      sources: [],
    }

    for (const file of files) {
      const text = await readFile(file.path, 'utf8').catch(() => '')
      const title = extractTitle(text, file.name)
      const body = text.replace(/^#\s+.+$/m, '').replace(/```[\s\S]*?```/g, '')
      const summaryLine = body.split('\n').map(line => line.trim()).find(line => line.length > 0 && !/^[#>*-]/.test(line)) ?? ''
      const summary = summaryLine.replace(/[*_`[\]()]/g, '').slice(0, 80)
      const key = file.category === 'entities' || file.category === 'concepts' ? file.category : 'sources'
      sections[key].push({ title, summary })
    }

    const labels = { entities: '实体', concepts: '概念', sources: '来源' } as const
    const lines = ['# LLM Wiki 索引', '', '> 由寿再办公 LLM Wiki 自动生成，摄取资料后自动更新。', '']
    for (const key of ['entities', 'concepts', 'sources'] as const) {
      lines.push(`## ${labels[key]}`, '')
      const items = sections[key]
      if (items.length === 0) {
        lines.push('（暂无）', '')
      } else {
        for (const item of items) {
          lines.push(`- [[${item.title}]]${item.summary.length > 0 ? ` — ${item.summary}` : ''}`)
        }
        lines.push('')
      }
    }
    await writeFile(join(root, 'index.md'), lines.join('\n'), 'utf8')
  }

  /**
   * Open a file inside `wikiRoot` with the OS default application.
   * @param wikiRoot - wiki root directory.
   * @param targetPath - file path inside `wikiRoot`.
   */
  async openWithDefaultApp(wikiRoot: string, targetPath: string): Promise<void> {
    const safePath = this.assertInside(wikiRoot, targetPath)
    if (EXECUTABLE_EXTENSIONS.has(extname(safePath).toLowerCase())) {
      throw new Error('出于安全考虑，不支持用默认应用直接打开可执行或脚本类文件，请使用「在文件夹中显示」')
    }
    if (process.platform === 'win32') {
      const escaped = `'${safePath.replace(/'/g, "''")}'`
      await execFileAsync('powershell.exe', ['-NoProfile', '-Command', `Invoke-Item -LiteralPath ${escaped}`])
    } else if (process.platform === 'darwin') {
      await execFileAsync('open', [safePath])
    } else {
      await execFileAsync('xdg-open', [safePath])
    }
  }

  /**
   * Reveal a file or directory inside `wikiRoot` in the OS file manager.
   * @param wikiRoot - wiki root directory.
   * @param targetPath - file or directory path inside `wikiRoot`.
   */
  async revealInFileManager(wikiRoot: string, targetPath: string): Promise<void> {
    const safePath = this.assertInside(wikiRoot, targetPath)
    if (process.platform === 'win32') {
      await execFileAsync('explorer.exe', [`/select,${safePath}`])
    } else if (process.platform === 'darwin') {
      await execFileAsync('open', ['-R', safePath])
    } else {
      await execFileAsync('xdg-open', [dirname(safePath)])
    }
  }

  private pruneCompletedJobs(): void {
    if (this.jobs.size < 50) return
    for (const [id, entry] of this.jobs) {
      if (entry.status !== 'running') {
        this.jobs.delete(id)
        if (this.jobs.size < 50) break
      }
    }
  }

  private async runIngestJob(
    root: string,
    rawDir: string,
    todo: ReadonlyArray<{ name: string; hash: string }>,
    ledger: Record<string, IngestRecord>,
    job: MutableIngestJob,
  ): Promise<void> {
    const queue = [...todo]
    const today = new Date().toISOString().slice(0, 10)
    const ledgerPath = join(rawDir, '.ingested.json')
    let ledgerChain: Promise<void> = Promise.resolve()
    const checkpointLedger = (): Promise<void> => {
      const snapshot = JSON.stringify(ledger, null, 2)
      const write = (): Promise<void> => writeFile(ledgerPath, snapshot, 'utf8')
      const next = ledgerChain.then(write, write)
      ledgerChain = next.then(() => undefined, () => undefined)
      return next
    }
    const worker = async (): Promise<void> => {
      while (queue.length > 0) {
        const item = queue.shift()
        if (item === undefined) break
        job.current = item.name
        try {
          const logEntry = await this.ingestOneSource(root, item.name, today)
          if (logEntry !== null) job.logEntries.push(logEntry)
          ledger[item.name] = { hash: item.hash, date: today }
          await checkpointLedger()
        } catch (error: unknown) {
          job.errors.push(`${item.name}: ${error instanceof Error ? error.message : String(error)}`)
        }
        job.done += 1
      }
    }

    const workers = Math.max(1, Math.min(this.config.concurrency, todo.length))
    await Promise.all(Array.from({ length: workers }, () => worker()))

    if (job.logEntries.length > 0) {
      const logPath = join(root, 'log.md')
      const prev = await readFile(logPath, 'utf8').catch(() => '')
      await writeFile(logPath, `${prev}${job.logEntries.map(entry => `\n${entry}`).join('')}\n`, 'utf8')
    }
    await this.rebuildIndex(root)
    await checkpointLedger()

    job.status = 'done'
    job.current = ''
    job.message = `摄取完成：成功 ${String(todo.length - job.errors.length)} 个，失败 ${String(job.errors.length)} 个`
  }

  private async ingestOneSource(root: string, fileName: string, today: string): Promise<string | null> {
    const fullPath = join(root, 'raw', fileName)
    let content: string
    const imageType = imageMediaTypeFor(fileName)
    if (imageType !== undefined) {
      const bytes = await readFile(fullPath)
      content = await this.extractTextFromImages(
        fileName,
        [{ data: new Uint8Array(bytes), mediaType: imageType, name: fileName }],
      )
    } else if (/\.pdf$/i.test(fileName)) {
      const pdfText = await this.extractPdfText(fullPath).catch((_pypdfFailure: unknown) => '')
      if (pdfText.trim().length >= SCANNED_PDF_MIN_CHARS) {
        content = pdfText
      } else {
        const { pages: pageImages, totalPages } = await this.renderPdfPagesToPngs(fullPath, SCANNED_PDF_MAX_PAGES)
        const ocrParts: string[] = []
        for (let i = 0; i < pageImages.length; i += OCR_BATCH_SIZE) {
          const batch = pageImages.slice(i, i + OCR_BATCH_SIZE).map((buf, offset) => ({
            data: new Uint8Array(buf),
            mediaType: 'image/png' as const,
            name: `${fileName}-p${String(i + offset + 1)}.png`,
          }))
          const rangeLabel = `${fileName}（第 ${String(i + 1)}–${String(i + batch.length)} 页）`
          const text = await this.extractTextFromImages(rangeLabel, batch)
          if (text.trim().length > 0) ocrParts.push(text.trim())
        }
        if (totalPages > pageImages.length) {
          ocrParts.push(`[注：扫描版 PDF 共 ${String(totalPages)} 页，仅识别前 ${String(pageImages.length)} 页]`)
        }
        content = ocrParts.join('\n\n')
      }
    } else if (/\.docx$/i.test(fileName)) {
      content = await this.extractDocxText(fullPath)
    } else if (/\.pptx$/i.test(fileName)) {
      content = await this.extractPptxText(fullPath)
    } else if (/\.xlsx$/i.test(fileName)) {
      content = await this.extractXlsxText(fullPath)
    } else {
      const buf = await readFile(fullPath)
      if (isLikelyBinary(buf)) {
        throw new Error('暂不支持直接摄取该二进制文件格式（目前支持 MD、TXT、CSV、JSON、DOCX、PPTX、XLSX、PDF、扫描版 PDF 及 PNG/JPG/WEBP/GIF 图片）')
      }
      content = decodeTextBuffer(buf)
    }
    content = content.trim()
    if (content.length === 0) throw new Error('未能提取有效文本内容')
    if (content.length > this.config.maxSourceChars) {
      content = `${content.slice(0, this.config.maxSourceChars)}\n\n[注：源文件过长，已截断]`
    }

    const schema = await readFile(join(root, 'schema.md'), 'utf8').catch((_missingSchema: unknown) => '')
    const existingPages = await this.describeExistingPages(root)
    const system = [
      '你是企业内网「寿再办公 LLM Wiki」的知识库维护助手。',
      '知识库约定：',
      schema,
      '',
      '摄取任务：把原始来源整合进 wiki/ 目录。',
      '输出：只输出一个 JSON 对象，不要解释、不要 markdown 代码围栏。结构：',
      '{"pages":[{"path":"wiki/sources/xxx.md","content":"# 标题\\n\\n..."}],"logEntry":"## [日期] ingest | 标题"}',
      '规则：',
      '1. 生成恰好 1 个来源摘要页（wiki/sources/），内容 ≤ 500 字。',
      '2. 最多生成 3 个实体/概念页（wiki/entities/ 或 wiki/concepts/），每页 ≤ 400 字。',
      '3. 页面间使用 [[页面名]] 互链，且每个页面首行必须是 `# 页面名`。',
      '4. 不要输出 index.md（索引由系统自动重建）。',
      `5. 内容精炼准确，logEntry 日期使用 ${today}。`,
      '6. 下方「已有页面」列表中若已存在同一实体/概念，请复用完全相同的 path，系统会自动把新内容与旧内容合并，不要为同一实体创建重复页面。',
    ].join('\n')

    const rawResponse = await this.llmComplete(
      system,
      `已有页面：\n${existingPages}\n\n源文件名：${fileName}\n\n源文件内容：\n\n${content}`,
    )
    const parsed = parseJsonObject(rawResponse)
    const pages = Array.isArray(parsed['pages']) ? parsed['pages'] : []

    for (const rawPage of pages) {
      if (typeof rawPage !== 'object' || rawPage === null) continue
      const pageRec = rawPage as Record<string, unknown>
      const rel = String(pageRec['path'] ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
      const pageContent = String(pageRec['content'] ?? '')
      if (rel.length === 0 || pageContent.length === 0) continue
      if (!rel.startsWith('wiki/') || !rel.endsWith('.md')) continue
      if (rel.split('/').some(seg => seg === '' || seg === '.' || seg === '..')) continue
      await this.writeWikiPage(root, rel, pageContent)
    }

    const logEntry = parsed['logEntry']
    return typeof logEntry === 'string' && logEntry.trim().length > 0 ? logEntry.trim() : null
  }

  /** List existing wiki pages (path and title) so the model reuses paths instead of duplicating entities. */
  private async describeExistingPages(root: string): Promise<string> {
    const files = await this.collectWikiMarkdown(root)
    if (files.length === 0) return '（暂无）'
    const lines: string[] = []
    for (const file of files.slice(0, 300)) {
      const text = await readFile(file.path, 'utf8').catch((_unreadable: unknown) => '')
      const rel = relative(root, file.path).replace(/\\/g, '/')
      lines.push(`- ${rel}（${extractTitle(text, file.name)}）`)
    }
    return lines.join('\n')
  }

  /**
   * Write one generated page. Entity and concept pages that already exist are merged with the
   * new content so earlier sources' knowledge is never overwritten; writes are serialized.
   */
  private async writeWikiPage(root: string, rel: string, content: string): Promise<void> {
    const run = async (): Promise<void> => {
      const dest = this.assertInside(root, join(root, rel))
      await mkdir(dirname(dest), { recursive: true })
      let finalContent = content
      const mergeable = rel.startsWith('wiki/entities/') || rel.startsWith('wiki/concepts/')
      if (mergeable && existsSync(dest)) {
        const existing = await readFile(dest, 'utf8').catch((_unreadable: unknown) => '')
        if (existing.trim().length > 0 && existing.trim() !== content.trim()) {
          finalContent = await this.mergePageContent(existing, content)
        }
      }
      await writeFile(dest, finalContent, 'utf8')
    }
    const next = this.pageWriteChain.then(run, run)
    this.pageWriteChain = next.then(() => undefined, () => undefined)
    await next
  }

  /** Merge old and new page content with the model; on any failure append the new body so nothing is lost. */
  private async mergePageContent(existing: string, incoming: string): Promise<string> {
    let rawMerged: string | null = null
    try {
      rawMerged = await this.llmComplete(
        [
          '你是知识库页面合并助手。把「新增内容」合并进「已有页面」，输出合并后的完整 Markdown 页面。',
          '规则：保留已有页面中所有仍然正确的事实；去重；若新旧冲突则以新增内容为准并简要标注；',
          '首行必须保持 `# 页面名`；保留 [[双链]]；只输出 Markdown 正文，不要解释、不要代码围栏。',
        ].join('\n'),
        `已有页面：\n${existing}\n\n新增内容：\n${incoming}`,
      )
    } catch (_mergeFailure: unknown) {
      // Model merge failure falls through to the lossless append below.
    }
    if (rawMerged !== null) {
      const merged = rawMerged.replace(/^```(?:markdown|md)?\s*/i, '').replace(/\s*```$/, '').trim()
      if (merged.startsWith('#') && merged.length > 0) return merged
    }
    const body = incoming.replace(/^#\s+.+\n?/, '').trim()
    return `${existing.trimEnd()}\n\n## 补充（新来源）\n\n${body}\n`
  }

  private async extractDocxText(docxPath: string): Promise<string> {
    const bytes = await readFile(docxPath)
    let files: Record<string, Uint8Array>
    try {
      files = unzipSync(new Uint8Array(bytes))
    } catch (error: unknown) {
      throw new Error(`Word (.docx) 解压失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const docXml = files['word/document.xml']
    if (docXml === undefined) {
      throw new Error('Word (.docx) 缺少 word/document.xml 内容')
    }
    return extractTextFromDocxXml(Buffer.from(docXml).toString('utf8'))
  }

  private async extractPptxText(pptxPath: string): Promise<string> {
    const bytes = await readFile(pptxPath)
    let files: Record<string, Uint8Array>
    try {
      files = unzipSync(new Uint8Array(bytes))
    } catch (error: unknown) {
      throw new Error(`PowerPoint (.pptx) 解压失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return extractTextFromPptxFiles(files)
  }

  private async extractXlsxText(xlsxPath: string): Promise<string> {
    const bytes = await readFile(xlsxPath)
    let files: Record<string, Uint8Array>
    try {
      files = unzipSync(new Uint8Array(bytes))
    } catch (error: unknown) {
      throw new Error(`Excel (.xlsx) 解压失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return extractTextFromXlsxFiles(files)
  }

  private async extractPdfText(pdfPath: string): Promise<string> {
    const py = [
      'import sys, pypdf',
      'sys.stdout.reconfigure(encoding="utf-8")',
      'r = pypdf.PdfReader(sys.argv[1])',
      'for p in r.pages:',
      '    t = p.extract_text()',
      '    if t:',
      '        sys.stdout.write(t)',
      '        sys.stdout.write(chr(10))',
    ].join('\n')
    let lastError: unknown
    for (const pythonBin of resolvePythonCandidates()) {
      try {
        const { stdout } = await execFileAsync(pythonBin, ['-c', py, pdfPath], {
          maxBuffer: 20 * 1024 * 1024,
        })
        return stdout
      } catch (error: unknown) {
        lastError = error
      }
    }
    throw new Error(`PDF 文本提取失败：${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }

  private async extractTextFromImages(
    label: string,
    images: ReadonlyArray<{ data: Uint8Array; mediaType: ImageMediaType; name: string }>,
  ): Promise<string> {
    const attachments = this.ctx.get('attachments')
    if (attachments === undefined) {
      throw new Error('图片附件服务不可用，无法通过多模态模型识别影像数据')
    }
    const contentBlocks: ContentBlock[] = [
      {
        type: 'text',
        text: `请识别并完整提取以下影像资料「${label}」中的全部可读文字、标题层级、表格与关键信息，输出为清晰的 Markdown 文本。不要编造影像中不存在的内容。`,
      },
    ]
    for (const img of images) {
      const ref = await attachments.saveImage({
        data: img.data,
        mediaType: img.mediaType,
        name: img.name,
      })
      contentBlocks.push({ type: 'image', attachment: ref })
    }
    return await this.llmComplete(
      '你是企业内网「寿再办公 LLM Wiki」的多模态文档 OCR 与信息提取助手。请严格按原文准确提取文字、条款与表格，不要省略重要信息。',
      contentBlocks,
      { truncation: 'mark' },
    )
  }

  private async renderPdfPagesToPngs(
    pdfPath: string,
    maxPages: number,
  ): Promise<{ pages: Buffer[]; totalPages: number }> {
    const py = [
      'import sys, os, io',
      'pdf_path, out_dir, max_pages = sys.argv[1], sys.argv[2], int(sys.argv[3])',
      'try:',
      '    import fitz',
      '    doc = fitz.open(pdf_path)',
      '    total = len(doc)',
      '    for i in range(min(total, max_pages)):',
      '        pix = doc[i].get_pixmap(dpi=150)',
      '        pix.save(os.path.join(out_dir, f"page_{i+1:03d}.png"))',
      '    print(total)',
      'except ImportError:',
      '    import pypdf',
      '    from PIL import Image',
      '    reader = pypdf.PdfReader(pdf_path)',
      '    total = len(reader.pages)',
      '    saved = 0',
      '    for i in range(min(total, max_pages)):',
      '        for img_file in reader.pages[i].images:',
      '            im = Image.open(io.BytesIO(img_file.data))',
      '            if im.mode not in ("RGB", "RGBA", "L"):',
      '                im = im.convert("RGB")',
      '            saved += 1',
      '            im.save(os.path.join(out_dir, f"page_{saved:03d}.png"), format="PNG")',
      '            if saved >= max_pages:',
      '                break',
      '        if saved >= max_pages:',
      '            break',
      '    print(total)',
    ].join('\n')

    let lastError: unknown
    for (const pythonBin of resolvePythonCandidates()) {
      const outDir = await mkdtemp(join(tmpdir(), 'dsh-wiki-pdf-'))
      try {
        const { stdout } = await execFileAsync(pythonBin, ['-c', py, pdfPath, outDir, String(maxPages)], {
          maxBuffer: 10 * 1024 * 1024,
        })
        const names = (await readdir(outDir)).filter(n => /^page_\d+\.png$/i.test(n)).sort()
        if (names.length === 0) {
          lastError = new Error('未在扫描版 PDF 中提取到页面图像')
          continue
        }
        const buffers: Buffer[] = []
        for (const name of names) {
          buffers.push(await readFile(join(outDir, name)))
        }
        const reportedTotal = Number.parseInt(stdout.trim().split(/\s+/).pop() ?? '', 10)
        return { pages: buffers, totalPages: Number.isFinite(reportedTotal) ? reportedTotal : buffers.length }
      } catch (error: unknown) {
        lastError = error
      } finally {
        await rm(outDir, { recursive: true, force: true }).catch((_cleanupFailure: unknown) => {
          // Temporary render directory cleanup is best effort.
        })
      }
    }
    throw new Error(
      `扫描版 PDF 识别失败（请确认选择了多模态模型）：${lastError instanceof Error ? lastError.message : String(lastError)}`,
    )
  }

  private async llmComplete(
    system: string,
    userInput: string | readonly ContentBlock[],
    options: { truncation?: 'error' | 'mark' } = {},
  ): Promise<string> {
    const selection = this.getEffectiveModel()
    if (!selection || !selection.provider || !selection.model) {
      throw new Error('未选择模型，请在知识库页面顶部选择模型（为保证处理影像数据，请使用多模态模型）')
    }

    using callDeadline = deadline(new AbortController().signal, this.config.ingestTimeoutMs, WIKI_INGEST_TIMEOUT_CODE)
    const call = await this.ctx.llm.prepareCall(
      {
        provider: selection.provider,
        model: selection.model,
        maxTokens: this.config.ingestMaxTokens,
      },
      callDeadline.signal,
    )

    const content: ContentBlock[] = typeof userInput === 'string'
      ? [{ type: 'text', text: userInput }]
      : [...userInput]

    const generateOptions: GenerateOptions = deepFreeze({
      ...call.config,
      messages: [createUserMessage({
        content,
        source: { kind: 'dsh-llm-wiki' },
      })],
      system,
      purpose: 'llm-wiki-ingest',
      signal: callDeadline.signal,
    })

    const assembler = new BlockAssembler()
    for await (const chunk of call.stream(generateOptions)) {
      callDeadline.signal.throwIfAborted()
      assembler.push(chunk)
    }
    callDeadline.signal.throwIfAborted()

    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      throw new Error(`模型调用失败：${finish.failure.message}`)
    }
    let text = textFromBlocks(assembler.blocks())
    if (finish.kind === 'max-tokens') {
      if (options.truncation === 'mark') {
        text = `${text}\n\n[注：模型输出达到长度上限，以上内容可能不完整]`
      } else {
        throw new Error('模型输出达到长度上限被截断，请提高 ingestMaxTokens 或拆分源文件')
      }
    }
    return text
  }

  private async collectWikiMarkdown(root: string): Promise<CollectedMdFile[]> {
    const wikiDir = join(root, 'wiki')
    if (!existsSync(wikiDir)) return []
    const acc: CollectedMdFile[] = []
    const walk = async (dir: string, category: string | null): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full, category ?? entry.name)
        } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          acc.push({ path: full, name: entry.name, category: category ?? 'sources' })
        }
      }
    }
    await walk(wikiDir, null)
    return acc
  }

  private async loadIngestLedger(rawDir: string): Promise<Record<string, IngestRecord>> {
    const ledgerPath = join(rawDir, '.ingested.json')
    if (!existsSync(ledgerPath)) return {}
    try {
      const parsed: unknown = JSON.parse(await readFile(ledgerPath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return {}
      const out: Record<string, IngestRecord> = {}
      for (const [name, value] of Object.entries(parsed)) {
        if (typeof value === 'string') {
          // Backwards-compatible with date-only records.
          out[name] = { hash: '', date: value }
        } else if (typeof value === 'object' && value !== null) {
          const rec = value as { hash?: unknown; date?: unknown }
          out[name] = {
            hash: typeof rec.hash === 'string' ? rec.hash : '',
            date: typeof rec.date === 'string' ? rec.date : '',
          }
        }
      }
      return out
    } catch (_malformedLedger) {
      // Corrupt ledger resets cleanly so files can be re-ingested.
      return {}
    }
  }

  private async writeIfMissing(filePath: string, content: string): Promise<void> {
    if (!existsSync(filePath)) {
      await writeFile(filePath, content, 'utf8')
    }
  }

  private uniquePath(candidate: string): string {
    if (!existsSync(candidate)) return candidate
    const dot = candidate.lastIndexOf('.')
    const stem = dot > 0 ? candidate.slice(0, dot) : candidate
    const ext = dot > 0 ? candidate.slice(dot) : ''
    let index = 1
    while (existsSync(`${stem}-${String(index)}${ext}`)) index += 1
    return `${stem}-${String(index)}${ext}`
  }
}
