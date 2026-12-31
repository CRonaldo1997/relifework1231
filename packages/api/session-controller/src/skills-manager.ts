/**
 * Authenticated HTTP routes for managing user-uploaded skills under `<dshHome>/skills`
 * and `<dshHome>/skills-disabled`.
 *
 * Supported operations:
 * - `GET  /api/skills-manager/list`        list enabled (all sources) and disabled (user-managed) skills
 * - `GET  /api/skills-manager/detail`      inspect a skill's SKILL.md content and resource file list
 * - `GET  /api/skills-manager/file`        read a relative resource file inside a skill directory
 * - `POST /api/skills-manager/upload-zip`  upload and extract a .zip skill archive
 * - `POST /api/skills-manager/upload-files` upload a skill folder (relative paths + base64 payloads)
 * - `POST /api/skills-manager/toggle`      enable or disable a user-managed skill
 * - `POST /api/skills-manager/delete`      delete a user-managed skill
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { inflateRawSync } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { isSkillName, type SkillSummary } from '@deepseek-ai/dsh-skill'

const BASE_PATH = '/api/skills-manager'
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024
const MAX_FILES = 20000
const MAX_LISTED_FILES = 300
const MAX_PREVIEW_BYTES = 512 * 1024
const DISABLED_DIR_NAME = 'skills-disabled'
const SKILLS_DIR_NAME = 'skills'

/** Public summary returned by `/api/skills-manager/list`. */
export interface ManagedSkillItem {
  readonly name: string
  readonly displayName?: string
  readonly description: string
  readonly enabled: boolean
  readonly source: string
  readonly manageable: boolean
  readonly entryName?: string
  readonly path?: string
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
  readonly files: readonly string[]
}

interface ParsedFrontmatter {
  readonly name?: string | undefined
  readonly description?: string | undefined
  readonly displayName?: string | undefined
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
  readonly raw: Record<string, string>
}

interface UploadEntry {
  readonly relativePath: string
  readonly data: Uint8Array
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ ok: false, error: message }, status)
}

function parseBoolToken(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'true' || normalized === 'yes' || normalized === 'on' || normalized === '1') return true
  if (normalized === 'false' || normalized === 'no' || normalized === 'off' || normalized === '0') return false
  return undefined
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** Parse basic YAML frontmatter from SKILL.md without adding an external YAML dependency. */
function parseFrontmatter(content: string): ParsedFrontmatter | undefined {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return undefined
  const block = match[1] ?? ''
  const raw: Record<string, string> = {}
  const lines = block.split(/\r?\n/)
  let inMetadata = false
  let metadataDisplayName: string | undefined
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    if (inMetadata) {
      if (/^\s+/.test(line)) {
        const sub = line.trim().match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
        if (sub && (sub[1] === 'displayName' || sub[1] === 'display_name' || sub[1] === 'title')) {
          metadataDisplayName = unquoteYaml(sub[2] ?? '')
        }
        continue
      }
      inMetadata = false
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
    if (!kv) continue
    const key = kv[1] ?? ''
    let value = (kv[2] ?? '').trim()
    if (key === 'metadata' && value === '') {
      inMetadata = true
      continue
    }
    if (value === '|' || value === '>') {
      const folded: string[] = []
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1] ?? '')) {
        i++
        folded.push((lines[i] ?? '').trim())
      }
      value = folded.join(value === '>' ? ' ' : '\n')
    } else {
      value = unquoteYaml(value)
    }
    raw[key] = value
  }
  const disableModel = raw['disable-model-invocation'] !== undefined
    ? parseBoolToken(raw['disable-model-invocation'])
    : undefined
  const userInvocable = raw['user-invocable'] !== undefined
    ? parseBoolToken(raw['user-invocable'])
    : undefined
  const displayName = raw['displayName'] ?? raw['display_name'] ?? metadataDisplayName
  return {
    name: raw['name'] || undefined,
    description: raw['description'] || undefined,
    ...(displayName ? { displayName } : {}),
    modelInvocable: disableModel === undefined ? true : !disableModel,
    userInvocable: userInvocable ?? true,
    raw,
  }
}

function normalizeRelativeEntryPath(input: string): string | undefined {
  const replaced = input.replace(/\\/g, '/').replace(/^\.\//, '')
  if (replaced === '' || replaced.includes('\0')) return undefined
  if (replaced.startsWith('/') || /^[A-Za-z]:/.test(replaced)) return undefined
  const parts = replaced.split('/').filter(Boolean)
  if (parts.length === 0) return undefined
  if (parts.some(p => p === '..' || p === '.')) return undefined
  // Skip macOS metadata files
  if (parts[0] === '__MACOSX' || parts[parts.length - 1] === '.DS_Store') return undefined
  return parts.join('/')
}

/** Extract files from a ZIP archive using Node's built-in zlib (STORE and DEFLATE). */
function extractZipEntries(buffer: Uint8Array): UploadEntry[] {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  // Find End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1
  const minOffset = Math.max(0, buffer.byteLength - 65557)
  for (let i = buffer.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset === -1) {
    throw new Error('无效的 ZIP 文件：未找到中央目录结束标记')
  }
  const cdCount = view.getUint16(eocdOffset + 10, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)
  const entries: UploadEntry[] = []
  const decoder = new TextDecoder('utf-8')
  let cursor = cdOffset
  let totalBytes = 0

  for (let i = 0; i < cdCount; i++) {
    if (cursor + 46 > buffer.byteLength || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('无效的 ZIP 文件：中央目录结构损坏')
    }
    const method = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const fileNameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localHeaderOffset = view.getUint32(cursor + 42, true)
    const nameBytes = buffer.subarray(cursor + 46, cursor + 46 + fileNameLen)
    const rawName = decoder.decode(nameBytes)
    cursor += 46 + fileNameLen + extraLen + commentLen

    if (rawName.endsWith('/')) continue
    const rel = normalizeRelativeEntryPath(rawName)
    if (rel === undefined) {
      if (rawName.includes('..') || rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
        throw new Error(`ZIP 文件包含不安全路径：${rawName}`)
      }
      continue
    }
    if (entries.length >= MAX_FILES) {
      throw new Error(`技能包文件数量超过上限（最多 ${MAX_FILES} 个文件）`)
    }
    if (localHeaderOffset + 30 > buffer.byteLength || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(`无效的 ZIP 条目头：${rel}`)
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true)
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize)
    let data: Uint8Array
    if (method === 0) {
      data = compressed
    } else if (method === 8) {
      data = new Uint8Array(inflateRawSync(compressed))
    } else {
      throw new Error(`不支持的 ZIP 压缩方式 (${method})：${rel}`)
    }
    totalBytes += data.byteLength
    if (totalBytes > MAX_UPLOAD_BYTES) {
      throw new Error(`技能包解压后大小超过上限（最大 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB）`)
    }
    entries.push({ relativePath: rel, data })
  }
  return entries
}

function stripCommonTopDir(entries: UploadEntry[]): { entries: UploadEntry[]; wrapperName?: string } {
  let current = entries
  let wrapperName: string | undefined
  while (current.length > 0) {
    const firstSegments = new Set<string>()
    let canStrip = true
    for (const entry of current) {
      const slash = entry.relativePath.indexOf('/')
      if (slash === -1) {
        canStrip = false
        break
      }
      firstSegments.add(entry.relativePath.slice(0, slash))
      if (firstSegments.size > 1) {
        canStrip = false
        break
      }
    }
    if (!canStrip || firstSegments.size !== 1) break
    wrapperName = [...firstSegments][0]!
    const prefixLen = wrapperName.length + 1
    current = current.map(entry => ({
      relativePath: entry.relativePath.slice(prefixLen),
      data: entry.data,
    }))
  }
  return wrapperName === undefined ? { entries: current } : { entries: current, wrapperName }
}

function rebaseToSkillRoot(entries: UploadEntry[]): { entries: UploadEntry[]; skillFileEntry?: UploadEntry } {
  const { entries: stripped } = stripCommonTopDir(entries)
  const candidates = stripped
    .filter((e) => {
      const base = e.relativePath.split('/').pop() ?? ''
      return base.toLowerCase() === 'skill.md'
    })
    .map((entry) => {
      const slash = entry.relativePath.lastIndexOf('/')
      const dir = slash === -1 ? '' : entry.relativePath.slice(0, slash)
      const depth = dir === '' ? 0 : dir.split('/').length
      return { entry, dir, depth }
    })
    .sort((a, b) => a.depth - b.depth)

  const best = candidates[0]
  if (best === undefined) return { entries: stripped }
  if (best.depth === 0) return { entries: stripped, skillFileEntry: best.entry }

  const shallowestSameDepth = candidates.filter(c => c.depth === best.depth)
  if (shallowestSameDepth.length > 1) {
    const names = shallowestSameDepth.map(c => c.dir).join('、')
    throw new Error(`检测到多个技能目录（${names}），请直接选择单个技能文件夹上传`)
  }

  const prefix = `${best.dir}/`
  const rebased = stripped
    .filter(e => e.relativePath.startsWith(prefix))
    .map(e => ({
      relativePath: e.relativePath.slice(prefix.length),
      data: e.data,
    }))
  const skillFileEntry = rebased.find(e => e.relativePath.toLowerCase() === 'skill.md')
  return skillFileEntry === undefined ? { entries: stripped } : { entries: rebased, skillFileEntry }
}

async function listRelativeFiles(dir: string, prefix = '', budget = { count: 0 }): Promise<string[]> {
  const results: string[] = []
  if (budget.count >= MAX_LISTED_FILES) return results
  let items
  try {
    items = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return results
  }
  items.sort((a, b) => {
    if (prefix === '') {
      const aIsSkill = a.name.toLowerCase() === 'skill.md'
      const bIsSkill = b.name.toLowerCase() === 'skill.md'
      if (aIsSkill !== bIsSkill) return aIsSkill ? -1 : 1
    }
    return a.name.localeCompare(b.name)
  })
  for (const item of items) {
    if (budget.count >= MAX_LISTED_FILES) break
    if (item.name === '.DS_Store') continue
    const rel = prefix === '' ? item.name : `${prefix}/${item.name}`
    const full = path.join(dir, item.name)
    if (item.isDirectory()) {
      results.push(...await listRelativeFiles(full, rel, budget))
    } else if (item.isFile()) {
      budget.count++
      results.push(rel)
    }
  }
  return results
}

function isInsideRoot(target: string, root: string): boolean {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep)
}

async function findSkillEntryFile(dir: string): Promise<string | undefined> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    const match = entries.find(e => e.isFile() && e.name.toLowerCase() === 'skill.md')
    return match ? path.join(dir, match.name) : undefined
  } catch {
    return undefined
  }
}

async function readManagedEntries(rootDir: string, enabled: boolean): Promise<ManagedSkillItem[]> {
  let dirents
  try {
    dirents = await fs.readdir(rootDir, { withFileTypes: true })
  } catch {
    return []
  }
  const items: ManagedSkillItem[] = []
  for (const dirent of dirents) {
    if (dirent.name === '.system' || dirent.name.startsWith('.')) continue
    const fullPath = path.join(rootDir, dirent.name)
    if (dirent.isDirectory()) {
      const skillFile = await findSkillEntryFile(fullPath)
      if (skillFile === undefined) continue
      const content = await fs.readFile(skillFile, 'utf8').catch(() => undefined)
      if (content === undefined) continue
      const fm = parseFrontmatter(content)
      if (!fm?.name || !fm.description || !isSkillName(fm.name)) continue
      const files = await listRelativeFiles(fullPath)
      items.push({
        name: fm.name,
        ...(fm.displayName ? { displayName: fm.displayName } : {}),
        description: fm.description,
        enabled,
        source: 'user-dsh',
        manageable: true,
        entryName: dirent.name,
        path: skillFile,
        modelInvocable: fm.modelInvocable,
        userInvocable: fm.userInvocable,
        files,
      })
    } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.md')) {
      const content = await fs.readFile(fullPath, 'utf8').catch(() => undefined)
      if (content === undefined) continue
      const fm = parseFrontmatter(content)
      if (!fm?.name || !fm.description || !isSkillName(fm.name)) continue
      items.push({
        name: fm.name,
        ...(fm.displayName ? { displayName: fm.displayName } : {}),
        description: fm.description,
        enabled,
        source: 'user-dsh',
        manageable: true,
        entryName: dirent.name,
        path: fullPath,
        modelInvocable: fm.modelInvocable,
        userInvocable: fm.userInvocable,
        files: [dirent.name],
      })
    }
  }
  return items
}

async function saveUploadedSkill(
  skillsRoot: string,
  disabledRoot: string,
  rawEntries: UploadEntry[],
  overwrite: boolean,
): Promise<{ name: string; entryName: string; fileCount: number }> {
  if (rawEntries.length === 0) {
    throw new Error('技能包为空，请确认包含 SKILL.md（或 skill.md）文件')
  }
  const { entries, skillFileEntry } = rebaseToSkillRoot(rawEntries)
  if (skillFileEntry === undefined) {
    const sample = entries.slice(0, 5).map(e => e.relativePath).join('、')
    throw new Error(`未在技能包中找到 SKILL.md 或 skill.md 文件（共收到 ${entries.length} 个文件${sample ? `：${sample}` : ''}）`)
  }
  const skillContent = new TextDecoder('utf-8').decode(skillFileEntry.data)
  const fm = parseFrontmatter(skillContent)
  if (!fm) {
    throw new Error('SKILL.md 缺少合法的 YAML frontmatter（需以 --- 包裹并包含 name 和 description）')
  }
  if (!fm.name || !isSkillName(fm.name)) {
    throw new Error(`SKILL.md 中的 name "${fm.name ?? ''}" 不合法，需为小写字母、数字和连字符（kebab-case）`)
  }
  if (!fm.description) {
    throw new Error('SKILL.md 中的 description 不能为空')
  }

  const targetDir = path.join(skillsRoot, fm.name)
  const disabledTarget = path.join(disabledRoot, fm.name)
  if (!isInsideRoot(targetDir, skillsRoot) || !isInsideRoot(disabledTarget, disabledRoot)) {
    throw new Error('非法的技能目录名称')
  }

  const existsEnabled = await fs.access(targetDir).then(() => true, () => false)
  const existsDisabled = await fs.access(disabledTarget).then(() => true, () => false)
  if ((existsEnabled || existsDisabled) && !overwrite) {
    throw new Error(`技能 "${fm.name}" 已存在，如需替换请勾选“覆盖同名技能”`)
  }

  await fs.mkdir(skillsRoot, { recursive: true })
  if (existsEnabled) await fs.rm(targetDir, { recursive: true, force: true })
  if (existsDisabled) await fs.rm(disabledTarget, { recursive: true, force: true })
  await fs.mkdir(targetDir, { recursive: true })

  const createdDirs = new Set<string>([path.resolve(targetDir)])
  for (const entry of entries) {
    const targetRel = entry.relativePath.toLowerCase() === 'skill.md' ? 'SKILL.md' : entry.relativePath
    const destPath = path.join(targetDir, targetRel)
    if (!isInsideRoot(destPath, targetDir)) {
      throw new Error(`拒绝写入越界路径：${entry.relativePath}`)
    }
    const parentDir = path.dirname(destPath)
    if (!createdDirs.has(parentDir)) {
      await fs.mkdir(parentDir, { recursive: true })
      createdDirs.add(parentDir)
    }
    await fs.writeFile(destPath, entry.data)
  }

  return { name: fm.name, entryName: fm.name, fileCount: entries.length }
}

/**
 * Register authenticated `/api/skills-manager/*` HTTP routes on `ctx.connection`.
 * @param ctx - Host context carrying `connection` and optional `skills`.
 */
export function registerSkillsManagerRoutes(ctx: Context): void {
  ctx.inject(['connection'], (scope) => {
    const dshHome = resolveDshHome()
    const skillsRoot = path.join(dshHome, SKILLS_DIR_NAME)
    const disabledRoot = path.join(dshHome, DISABLED_DIR_NAME)

    const buildList = async (): Promise<ManagedSkillItem[]> => {
      const enabledManaged = await readManagedEntries(skillsRoot, true)
      const disabledManaged = await readManagedEntries(disabledRoot, false)
      const managedByName = new Map<string, ManagedSkillItem>()
      for (const item of enabledManaged) managedByName.set(item.name, item)

      const registry = scope.get('skills')
      let registrySkills: readonly SkillSummary[] = []
      if (registry !== undefined) {
        try {
          registrySkills = await registry.list({})
        } catch {
          registrySkills = []
        }
      }

      const byName = new Map<string, ManagedSkillItem>()
      for (const skill of registrySkills) {
        const managed = managedByName.get(skill.name)
        if (managed !== undefined) {
          byName.set(skill.name, managed)
        } else {
          const dir = skill.path ? path.dirname(skill.path) : undefined
          const files = dir && skill.path && path.basename(skill.path).toLowerCase() === 'skill.md'
            ? await listRelativeFiles(dir)
            : skill.path ? [path.basename(skill.path)] : []
          byName.set(skill.name, {
            name: skill.name,
            description: skill.description,
            enabled: true,
            source: skill.source,
            manageable: false,
            ...(skill.path ? { path: skill.path } : {}),
            modelInvocable: skill.invocation.modelInvocable,
            userInvocable: skill.invocation.userInvocable,
            files,
          })
        }
      }
      for (const item of enabledManaged) {
        if (!byName.has(item.name)) byName.set(item.name, item)
      }
      for (const item of disabledManaged) {
        if (!byName.has(item.name)) byName.set(item.name, item)
      }
      return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
    }

    const resolveSkillLocation = async (name: string): Promise<{ item: ManagedSkillItem; filePath: string; baseDir: string } | undefined> => {
      const list = await buildList()
      const item = list.find(s => s.name === name)
      if (item === undefined || item.path === undefined) return undefined
      const baseDir = path.basename(item.path).toLowerCase() === 'skill.md'
        ? path.dirname(item.path)
        : path.dirname(item.path)
      return { item, filePath: item.path, baseDir }
    }

    scope.effect(() => scope.connection.fetch.register({
      path: `${BASE_PATH}/list`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const skills = await buildList()
          return jsonResponse({ ok: true, skills })
        } catch (error) {
          return errorResponse(error instanceof Error ? error.message : String(error), 500)
        }
      },
    }), 'skills-manager: list route')

    scope.effect(() => scope.connection.fetch.register({
      path: `${BASE_PATH}/detail`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url)
        const name = url.searchParams.get('name') ?? ''
        if (!isSkillName(name)) return errorResponse('无效的技能名称', 400)
        const located = await resolveSkillLocation(name)
        if (!located) return errorResponse(`未找到技能 "${name}"`, 404)
        const content = await fs.readFile(located.filePath, 'utf8').catch(() => undefined)
        if (content === undefined) return errorResponse(`无法读取技能 "${name}" 的主文件`, 500)
        return jsonResponse({ ok: true, skill: located.item, content })
      },
    }), 'skills-manager: detail route')

    scope.effect(() => scope.connection.fetch.register({
      path: `${BASE_PATH}/file`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url)
        const name = url.searchParams.get('name') ?? ''
        const file = url.searchParams.get('file') ?? ''
        if (!isSkillName(name)) return errorResponse('无效的技能名称', 400)
        const safeRel = normalizeRelativeEntryPath(file)
        if (!safeRel) return errorResponse('非法的文件路径', 400)
        const located = await resolveSkillLocation(name)
        if (!located) return errorResponse(`未找到技能 "${name}"`, 404)
        const full = path.join(located.baseDir, safeRel)
        if (!isInsideRoot(full, located.baseDir)) return errorResponse('拒绝访问技能目录外的文件', 403)
        const stat = await fs.stat(full).catch(() => undefined)
        if (!stat || !stat.isFile()) return errorResponse('文件不存在', 404)
        if (stat.size > MAX_PREVIEW_BYTES) {
          return jsonResponse({ ok: true, file: safeRel, truncated: true, content: '（文件超过 512KB，暂不支持直接预览）' })
        }
        const content = await fs.readFile(full, 'utf8').catch(() => undefined)
        if (content === undefined) return errorResponse('无法读取文件内容', 500)
        return jsonResponse({ ok: true, file: safeRel, truncated: false, content })
      },
    }), 'skills-manager: file route')

    scope.effect(() => scope.connection.fetch.register({
      path: `${BASE_PATH}/upload-zip`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const overwrite = new URL(request.url).searchParams.get('overwrite') === '1'
          const arrayBuf = await request.arrayBuffer()
          if (arrayBuf.byteLength > MAX_UPLOAD_BYTES) {
            return errorResponse(`ZIP 文件超过大小上限（最大 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB）`, 413)
          }
          const entries = extractZipEntries(new Uint8Array(arrayBuf))
          const saved = await saveUploadedSkill(skillsRoot, disabledRoot, entries, overwrite)
          return jsonResponse({ ok: true, ...saved })
        } catch (error) {
          return errorResponse(error instanceof Error ? error.message : String(error), 400)
        }
      },
    }), 'skills-manager: upload-zip route')

    scope.effect(() => scope.connection.fetch.register({
      path: `${BASE_PATH}/upload-files`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const payload = await request.json() as {
            overwrite?: boolean
            files?: Array<{ path: string; contentBase64: string }>
          }
          const rawFiles = Array.isArray(payload.files) ? payload.files : []
          if (rawFiles.length > MAX_FILES) {
            return errorResponse(`文件数量超过上限（最多 ${MAX_FILES} 个文件）`, 400)
          }
          const entries: UploadEntry[] = []
          let totalBytes = 0
          for (const f of rawFiles) {
            const rel = normalizeRelativeEntryPath(f.path)
            if (rel === undefined) {
              if (f.path.includes('..') || f.path.startsWith('/') || /^[A-Za-z]:/.test(f.path)) {
                return errorResponse(`包含不安全路径：${f.path}`, 400)
              }
              continue
            }
            const buf = Buffer.from(f.contentBase64, 'base64')
            totalBytes += buf.byteLength
            if (totalBytes > MAX_UPLOAD_BYTES) {
              return errorResponse(`文件夹总大小超过上限（最大 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB）`, 413)
            }
            entries.push({ relativePath: rel, data: new Uint8Array(buf) })
          }
          const saved = await saveUploadedSkill(skillsRoot, disabledRoot, entries, payload.overwrite === true)
          return jsonResponse({ ok: true, ...saved })
        } catch (error) {
          return errorResponse(error instanceof Error ? error.message : String(error), 400)
        }
      },
    }), 'skills-manager: upload-files route')

    scope.effect(() => scope.connection.fetch.register({
      path: `${BASE_PATH}/toggle`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json() as { name?: string; enabled?: boolean }
          const name = body.name ?? ''
          if (!isSkillName(name) || typeof body.enabled !== 'boolean') {
            return errorResponse('参数不合法', 400)
          }
          const enabledItems = await readManagedEntries(skillsRoot, true)
          const disabledItems = await readManagedEntries(disabledRoot, false)
          const existing = enabledItems.find(i => i.name === name) ?? disabledItems.find(i => i.name === name)
          if (!existing || !existing.entryName) {
            return errorResponse('仅支持启停用户上传的自定义技能（内置或项目技能受只读保护）', 404)
          }
          if (existing.enabled === body.enabled) {
            return jsonResponse({ ok: true, name, enabled: body.enabled })
          }
          const fromDir = body.enabled ? disabledRoot : skillsRoot
          const toDir = body.enabled ? skillsRoot : disabledRoot
          const src = path.join(fromDir, existing.entryName)
          const dst = path.join(toDir, existing.entryName)
          if (!isInsideRoot(src, fromDir) || !isInsideRoot(dst, toDir)) {
            return errorResponse('非法的技能路径', 400)
          }
          await fs.mkdir(toDir, { recursive: true })
          await fs.rm(dst, { recursive: true, force: true })
          await fs.rename(src, dst)
          return jsonResponse({ ok: true, name, enabled: body.enabled })
        } catch (error) {
          return errorResponse(error instanceof Error ? error.message : String(error), 500)
        }
      },
    }), 'skills-manager: toggle route')

    scope.effect(() => scope.connection.fetch.register({
      path: `${BASE_PATH}/delete`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json() as { name?: string }
          const name = body.name ?? ''
          if (!isSkillName(name)) return errorResponse('无效的技能名称', 400)
          const enabledItems = await readManagedEntries(skillsRoot, true)
          const disabledItems = await readManagedEntries(disabledRoot, false)
          const target = enabledItems.find(i => i.name === name) ?? disabledItems.find(i => i.name === name)
          if (!target || !target.entryName) {
            return errorResponse('仅支持删除用户上传的自定义技能（内置或项目技能受只读保护）', 404)
          }
          const root = target.enabled ? skillsRoot : disabledRoot
          const full = path.join(root, target.entryName)
          if (!isInsideRoot(full, root)) return errorResponse('非法的技能路径', 400)
          await fs.rm(full, { recursive: true, force: true })
          return jsonResponse({ ok: true, name })
        } catch (error) {
          return errorResponse(error instanceof Error ? error.message : String(error), 500)
        }
      },
    }), 'skills-manager: delete route')
  })
}
