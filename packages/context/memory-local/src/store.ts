/**
 * Local file-backed curated memory store (`USER.md` global + workspace-isolated `MEMORY.md`).
 * Entries are joined by `\n§\n`, written atomically, and guarded against silent overwrite
 * when an external editor introduces drift.
 *
 * @module @deepseek-ai/dsh-memory-local/store
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** Memory scope target: global user profile (`USER.md`) or workspace project memory (`MEMORY.md`). */
export type MemoryTarget = 'user' | 'memory'

/** Supported mutating operations on a memory store file. */
export type MemoryAction = 'add' | 'patch' | 'remove'

/** One mutation item in a batch operation. */
export interface MemoryOperation {
  readonly action: MemoryAction
  readonly content?: string
  readonly old_text?: string
}

/** Structured result returned by store operations. */
export interface MemoryMutationResult {
  readonly success: boolean
  readonly target: MemoryTarget
  readonly action?: MemoryAction | 'batch'
  readonly duplicate?: boolean
  readonly error?: string
  readonly driftBackup?: string
  readonly usage: {
    readonly chars: number
    readonly limit: number
    readonly entries: number
  }
}

/** Delimiter separating entries inside `USER.md` and `MEMORY.md`. */
export const ENTRY_DELIMITER = '\n§\n'

/** Human-readable section headers rendered inside the frozen prompt snapshot. */
export const MEMORY_BLOCK_HEADERS: Readonly<Record<MemoryTarget, string>> = {
  user: 'USER MEMORY (global user profile & preferences)',
  memory: 'PROJECT MEMORY (workspace-scoped facts & decisions)',
}

const CHAR_MAP: Readonly<Record<string, string>> = {
  '"': "'",
  '`': "'",
  '\u2018': "'",
  '\u2019': "'",
  '\u201a': "'",
  '\u201b': "'",
  '\u201c': "'",
  '\u201d': "'",
  '\u201e': "'",
  '\u201f': "'",
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2212': '-',
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function normalizeForMatch(text: string): string {
  const folded = text
    .replace(/\\n/g, ' ')
    .split('')
    .map(ch => CHAR_MAP[ch] ?? ch)
    .join('')
  return folded.split(/\s+/).filter(Boolean).join(' ')
}

function parseEntries(raw: string): string[] {
  const normalized = normalizeNewlines(raw)
  if (normalized.trim().length === 0) return []
  return normalized
    .split(ENTRY_DELIMITER)
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
}

function hasStandaloneDelimiterLine(entries: readonly string[]): boolean {
  const trimmed = entries.map(entry => entry.trim())
  if (trimmed.length === 0) return false
  return trimmed.join(ENTRY_DELIMITER).split(ENTRY_DELIMITER).length !== trimmed.length
}

function atomicWriteText(filePath: string, text: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tempPath, text, 'utf8')
  renameSync(tempPath, filePath)
}

function findUniqueMatch(entries: readonly string[], oldText: string): { index: number | undefined; ambiguous: boolean } {
  const exact: number[] = []
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i] === oldText) exact.push(i)
  }
  if (exact.length > 0) {
    return { index: exact[0], ambiguous: false }
  }

  const substr: number[] = []
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (entry !== undefined && entry.includes(oldText)) substr.push(i)
  }
  if (substr.length > 0) {
    const distinct = new Set(substr.map(i => entries[i]))
    if (distinct.size > 1) return { index: undefined, ambiguous: true }
    return { index: substr[0], ambiguous: false }
  }

  const needle = normalizeForMatch(oldText)
  if (!/[a-zA-Z0-9\u4e00-\u9fff]/.test(needle)) {
    return { index: undefined, ambiguous: false }
  }

  const foldedMatches: number[] = []
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (entry !== undefined && normalizeForMatch(entry).includes(needle)) foldedMatches.push(i)
  }
  const distinct = new Set(foldedMatches.map(i => entries[i]))
  if (distinct.size > 1) return { index: undefined, ambiguous: true }
  return { index: foldedMatches[0], ambiguous: false }
}

function countOccurrences(text: string, span: string): number {
  if (span.length === 0) return 0
  let count = 0
  for (let i = 0; i <= text.length - span.length; i += 1) {
    if (text.startsWith(span, i)) count += 1
  }
  return count
}

function dedupeEntries(entries: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of entries) {
    const normalized = normalizeNewlines(entry).trim()
    if (normalized.length === 0 || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function renderedLength(entries: readonly string[]): number {
  return entries.join(ENTRY_DELIMITER).length
}

/**
 * Derive a deterministic workspace key from a filesystem working directory path.
 * @param cwd - absolute or relative workspace path.
 * @returns 16-character lowercase hex digest.
 */
export function workspaceMemoryKey(cwd: string): string {
  const normalized = resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)
}

/** Summary metadata for one workspace that has persisted project memory. */
export interface WorkspaceMemorySummary {
  readonly key: string
  readonly cwd: string
  readonly entries: number
  readonly chars: number
  readonly path: string
}

/** Configuration bounds for {@link LocalMemoryStore}. */
export interface LocalMemoryStoreOptions {
  /** Root directory holding `USER.md` and `projects/<key>/MEMORY.md`. */
  readonly memoryDir: string
  /** Character cap for `USER.md`. */
  readonly userCharLimit: number
  /** Character cap for each workspace's `MEMORY.md`. */
  readonly memoryCharLimit: number
}

/**
 * Disk-backed store for global `USER.md` and per-workspace `MEMORY.md`.
 * Does not apply any sensitive-content blocking or redaction.
 */
export class LocalMemoryStore {
  readonly memoryDir: string
  readonly userCharLimit: number
  readonly memoryCharLimit: number

  constructor(options: LocalMemoryStoreOptions) {
    this.memoryDir = resolve(options.memoryDir)
    this.userCharLimit = options.userCharLimit
    this.memoryCharLimit = options.memoryCharLimit
  }

  /**
   * Resolve the backing file path for a target scope.
   * @param target - `user` for global memory, `memory` for workspace memory.
   * @param cwd - workspace path required when `target === 'memory'`.
   * @returns absolute markdown file path.
   */
  filePath(target: MemoryTarget, cwd?: string): string {
    if (target === 'user') {
      return join(this.memoryDir, 'USER.md')
    }
    if (cwd === undefined || cwd.trim().length === 0) {
      throw new Error('memory-local: workspace cwd is required for project memory')
    }
    return join(this.memoryDir, 'projects', workspaceMemoryKey(cwd), 'MEMORY.md')
  }

  /** Return the configured character limit for a target scope. */
  limitFor(target: MemoryTarget): number {
    return target === 'user' ? this.userCharLimit : this.memoryCharLimit
  }

  /**
   * List all workspaces that have a `MEMORY.md` file on disk.
   * @returns workspace summaries sorted by path/key.
   */
  listWorkspaces(): WorkspaceMemorySummary[] {
    const projectsDir = join(this.memoryDir, 'projects')
    if (!existsSync(projectsDir)) return []
    const summaries: WorkspaceMemorySummary[] = []
    for (const dirent of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue
      const key = dirent.name
      const dir = join(projectsDir, key)
      const memPath = join(dir, 'MEMORY.md')
      if (!existsSync(memPath)) continue
      let cwd = key
      const metaPath = join(dir, 'meta.json')
      if (existsSync(metaPath)) {
        let parsed: unknown
        try {
          parsed = JSON.parse(readFileSync(metaPath, 'utf8'))
        } catch (_unreadableMeta) {
          // Fall back to directory key when meta.json is unreadable or malformed.
        }
        if (typeof parsed === 'object' && parsed !== null) {
          const metaCwd = (parsed as { cwd?: unknown }).cwd
          if (typeof metaCwd === 'string' && metaCwd.trim().length > 0) {
            cwd = metaCwd.trim()
          }
        }
      }
      const entries = parseEntries(readFileSync(memPath, 'utf8'))
      summaries.push({
        key,
        cwd,
        entries: entries.length,
        chars: renderedLength(entries),
        path: memPath,
      })
    }
    return summaries.sort((a, b) => a.cwd.localeCompare(b.cwd))
  }

  /**
   * Read parsed entries for a target scope. Missing files return an empty list.
   * @param target - `user` or `memory`.
   * @param cwd - workspace path when `target === 'memory'`.
   * @returns ordered trimmed entries.
   */
  readEntries(target: MemoryTarget, cwd?: string): string[] {
    const path = this.filePath(target, cwd)
    if (!existsSync(path)) return []
    const raw = readFileSync(path, 'utf8')
    return parseEntries(raw)
  }

  /**
   * Build the frozen system-prompt snapshot combining `USER.md` and workspace `MEMORY.md`.
   * @param cwd - optional workspace path for project memory.
   * @returns formatted prompt text, or empty string when both stores are empty.
   */
  renderSnapshot(cwd?: string): string {
    const blocks: string[] = []
    const userEntries = this.readEntries('user')
    if (userEntries.length > 0) {
      const text = userEntries.join(ENTRY_DELIMITER)
      blocks.push(`### ${MEMORY_BLOCK_HEADERS.user} (${text.length}/${this.userCharLimit} chars)\n${text}`)
    }
    if (cwd !== undefined && cwd.trim().length > 0) {
      const projectEntries = this.readEntries('memory', cwd)
      if (projectEntries.length > 0) {
        const text = projectEntries.join(ENTRY_DELIMITER)
        blocks.push(`### ${MEMORY_BLOCK_HEADERS.memory} (${text.length}/${this.memoryCharLimit} chars)\n${text}`)
      }
    }
    return blocks.join('\n\n')
  }

  /**
   * Add one entry to the target scope.
   * @param target - `user` or `memory`.
   * @param content - entry text to append.
   * @param cwd - workspace path when `target === 'memory'`.
   * @returns mutation outcome with updated usage.
   */
  add(target: MemoryTarget, content: string, cwd?: string): MemoryMutationResult {
    return this.applyBatch(target, [{ action: 'add', content }], cwd, 'add')
  }

  /**
   * Replace one exact unique span inside a matched entry.
   * @param target - `user` or `memory`.
   * @param oldText - unique substring locating the entry and span to replace.
   * @param content - replacement span text.
   * @param cwd - workspace path when `target === 'memory'`.
   * @returns mutation outcome with updated usage.
   */
  patch(target: MemoryTarget, oldText: string, content: string, cwd?: string): MemoryMutationResult {
    return this.applyBatch(target, [{ action: 'patch', old_text: oldText, content }], cwd, 'patch')
  }

  /**
   * Remove one matched entry from the target scope.
   * @param target - `user` or `memory`.
   * @param oldText - unique substring locating the entry to remove.
   * @param cwd - workspace path when `target === 'memory'`.
   * @returns mutation outcome with updated usage.
   */
  remove(target: MemoryTarget, oldText: string, cwd?: string): MemoryMutationResult {
    return this.applyBatch(target, [{ action: 'remove', old_text: oldText }], cwd, 'remove')
  }

  /**
   * Atomically apply a list of operations against the target scope's character budget.
   * @param target - `user` or `memory`.
   * @param operations - ordered operations to apply.
   * @param cwd - workspace path when `target === 'memory'`.
   * @param label - optional action label reported in the result.
   * @returns mutation outcome with updated usage.
   */
  applyBatch(
    target: MemoryTarget,
    operations: readonly MemoryOperation[],
    cwd?: string,
    label: MemoryAction | 'batch' = 'batch',
  ): MemoryMutationResult {
    const limit = this.limitFor(target)
    const path = this.filePath(target, cwd)
    const usageOf = (entries: readonly string[]) => ({
      chars: renderedLength(entries),
      limit,
      entries: entries.length,
    })

    let current: string[] = []
    if (existsSync(path)) {
      let raw: string
      try {
        raw = readFileSync(path, 'utf8')
      } catch (error) {
        return {
          success: false,
          target,
          action: label,
          error: `Refusing to write ${path}: file exists but could not be read (${error instanceof Error ? error.message : String(error)}).`,
          usage: usageOf(current),
        }
      }
      current = parseEntries(raw)
      if (current.some(entry => entry.length > limit)) {
        const bakPath = `${path}.bak`
        try {
          writeFileSync(bakPath, raw, 'utf8')
        } catch (_backupFailed) {
          // Best-effort backup; still refuse to overwrite drifted content.
        }
        return {
          success: false,
          target,
          action: label,
          driftBackup: bakPath,
          error: `Refusing to write ${path}: an entry exceeds the ${limit}-char limit (possible external drift without § delimiters). Saved backup to ${bakPath}.`,
          usage: usageOf(current),
        }
      }
    }

    const next = [...current]
    let allDuplicate = operations.length > 0

    for (const op of operations) {
      if (op.action === 'add') {
        const content = normalizeNewlines(op.content ?? '').trim()
        if (content.length === 0) {
          return { success: false, target, action: label, error: "Content is required for 'add'.", usage: usageOf(current) }
        }
        if (next.includes(content)) continue
        allDuplicate = false
        next.push(content)
      } else if (op.action === 'remove') {
        allDuplicate = false
        const oldText = normalizeNewlines(op.old_text ?? '').trim()
        if (oldText.length === 0) {
          return { success: false, target, action: label, error: "old_text is required for 'remove'.", usage: usageOf(current) }
        }
        const match = findUniqueMatch(next, oldText)
        if (match.ambiguous) {
          return { success: false, target, action: label, error: `Multiple entries matched '${oldText}'. Provide more text.`, usage: usageOf(current) }
        }
        if (match.index === undefined) {
          return { success: false, target, action: label, error: `No entry matched '${oldText}'.`, usage: usageOf(current) }
        }
        next.splice(match.index, 1)
      } else {
        allDuplicate = false
        const oldText = normalizeNewlines(op.old_text ?? '')
        const content = normalizeNewlines(op.content ?? '')
        if (oldText.trim().length === 0) {
          return { success: false, target, action: label, error: "old_text is required for 'patch'.", usage: usageOf(current) }
        }
        if (content.length === 0) {
          return { success: false, target, action: label, error: "content is required for 'patch'. To delete an entry, use 'remove'.", usage: usageOf(current) }
        }
        const match = findUniqueMatch(next, oldText)
        if (match.ambiguous) {
          return { success: false, target, action: label, error: `Multiple entries matched '${oldText}'. Provide more text.`, usage: usageOf(current) }
        }
        if (match.index === undefined) {
          return { success: false, target, action: label, error: `No entry matched '${oldText}'.`, usage: usageOf(current) }
        }
        const entry = next[match.index]
        if (entry === undefined) {
          return { success: false, target, action: label, error: `No entry matched '${oldText}'.`, usage: usageOf(current) }
        }
        const occurrences = countOccurrences(entry, oldText)
        if (occurrences > 1) {
          return { success: false, target, action: label, error: `'${oldText}' appears ${occurrences} times in the matched entry. Include more surrounding text.`, usage: usageOf(current) }
        }
        let patched: string
        if (occurrences === 1) {
          patched = entry.replace(oldText, content).trim()
        } else if (normalizeForMatch(entry) === normalizeForMatch(oldText)) {
          // Whole-entry typography-folded match (e.g. straight vs curly quotes).
          patched = content.trim()
        } else {
          return { success: false, target, action: label, error: 'No exact span match for old_text inside the selected entry.', usage: usageOf(current) }
        }
        if (patched.length === 0) {
          return { success: false, target, action: label, error: "Patched entry cannot be empty. Use 'remove' to delete an entry.", usage: usageOf(current) }
        }
        if (patched === entry) {
          return { success: false, target, action: label, error: 'Patch produced no change.', usage: usageOf(current) }
        }
        next[match.index] = patched
      }
    }

    const finalEntries = dedupeEntries(next)
    if (hasStandaloneDelimiterLine(finalEntries)) {
      return {
        success: false,
        target,
        action: label,
        error: 'A line containing only § is reserved as the memory entry separator.',
        usage: usageOf(current),
      }
    }

    const finalLength = renderedLength(finalEntries)
    if (finalLength > limit) {
      return {
        success: false,
        target,
        action: label,
        error: `Memory limit exceeded: ${finalLength}/${limit} chars. Free at least ${finalLength - limit} chars (remove or condense existing entries).`,
        usage: usageOf(current),
      }
    }

    if (allDuplicate) {
      return { success: true, target, action: label, duplicate: true, usage: usageOf(finalEntries) }
    }

    atomicWriteText(path, finalEntries.join(ENTRY_DELIMITER))
    if (target === 'memory' && cwd !== undefined && cwd.trim().length > 0) {
      atomicWriteText(join(dirname(path), 'meta.json'), JSON.stringify({ cwd: cwd.trim() }, null, 2))
    }
    return { success: true, target, action: label, usage: usageOf(finalEntries) }
  }

  /**
   * Replace the full entry list for a target scope atomically.
   * Used by the Settings UI editor when saving edited entries.
   * @param target - `user` or `memory`.
   * @param entries - desired non-empty entry texts.
   * @param cwd - workspace path when `target === 'memory'`.
   * @returns mutation outcome with updated usage.
   */
  replaceEntries(target: MemoryTarget, entries: readonly string[], cwd?: string): MemoryMutationResult {
    const limit = this.limitFor(target)
    const path = this.filePath(target, cwd)
    const finalEntries = dedupeEntries(entries)
    const usageOf = (rows: readonly string[]) => ({
      chars: renderedLength(rows),
      limit,
      entries: rows.length,
    })
    if (hasStandaloneDelimiterLine(finalEntries)) {
      return {
        success: false,
        target,
        action: 'batch',
        error: 'A line containing only § is reserved as the memory entry separator.',
        usage: usageOf(this.readEntries(target, cwd)),
      }
    }
    const finalLength = renderedLength(finalEntries)
    if (finalLength > limit) {
      return {
        success: false,
        target,
        action: 'batch',
        error: `Memory limit exceeded: ${finalLength}/${limit} chars. Free at least ${finalLength - limit} chars.`,
        usage: usageOf(this.readEntries(target, cwd)),
      }
    }
    atomicWriteText(path, finalEntries.join(ENTRY_DELIMITER))
    if (target === 'memory' && cwd !== undefined && cwd.trim().length > 0) {
      atomicWriteText(join(dirname(path), 'meta.json'), JSON.stringify({ cwd: cwd.trim() }, null, 2))
    }
    return { success: true, target, action: 'batch', usage: usageOf(finalEntries) }
  }
}
