/**
 * Local skill store, pending self-evolution proposal ledger (`proposals.json`),
 * sidecar usage telemetry (`usage.json`), and deterministic inactivity curator
 * (`active -> stale -> archived`) aligned with DSH's `~/.dsh/skills/` discovery layout.
 *
 * @module @deepseek-ai/dsh-self-evolution/skill-store
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'

/** Skill name rule matching `@deepseek-ai/dsh-skill` `isSkillName`. */
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Allowed subdirectories for support files written alongside `SKILL.md`. */
export const SUPPORT_SUBDIRS = ['references', 'templates', 'scripts'] as const

/** Lifecycle state managed by the deterministic curator. */
export type SkillLifecycleState = 'active' | 'stale' | 'archived'

/** Telemetry and usage record stored in `usage.json`. */
export interface SkillUsageRecord {
  readonly createdBy: 'agent' | 'user'
  readonly useCount: number
  readonly patchCount: number
  readonly state: SkillLifecycleState
  readonly pinned?: boolean | undefined
  readonly createdAt: string
  readonly lastUsedAt?: string | undefined
  readonly lastPatchedAt?: string | undefined
}

/** Summary of an existing skill directory in the local root. */
export interface LocalSkillSummary {
  readonly name: string
  readonly description: string
  readonly state: SkillLifecycleState
  readonly createdBy: 'agent' | 'user'
  readonly pinned: boolean
  readonly useCount: number
  readonly patchCount: number
}

/** Result returned by mutating skill operations. */
export interface SkillMutationResult {
  readonly success: boolean
  readonly name: string
  readonly error?: string | undefined
}

/** Result returned by a deterministic curator run. */
export interface CuratorRunResult {
  readonly transitionedToStale: readonly string[]
  readonly transitionedToArchived: readonly string[]
  readonly skipped: boolean
}

/** Options controlling curator thresholds. */
export interface CuratorOptions {
  readonly intervalHours: number
  readonly staleAfterDays: number
  readonly archiveAfterDays: number
  readonly now?: Date | undefined
}

/** Validated skill mutation proposed by the background reviewer and awaiting user confirmation. */
export type ProposedEvolutionAction =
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

/** Whether a proposal introduces a brand-new skill or optimizes an existing skill. */
export type SkillEvolutionProposalKind = 'create' | 'optimize'

/** User confirmation lifecycle state of a proposed skill evolution. */
export type SkillEvolutionProposalStatus = 'pending' | 'applied' | 'dismissed'

/** Persisted skill evolution proposal bound to a specific Session and completed Turn. */
export interface SkillEvolutionProposal {
  readonly id: string
  readonly sessionId: string
  readonly turn: number
  readonly kind: SkillEvolutionProposalKind
  readonly skillNames: readonly string[]
  readonly summary: string
  readonly actions: readonly ProposedEvolutionAction[]
  readonly status: SkillEvolutionProposalStatus
  readonly createdAt: string
  readonly resolvedAt?: string | undefined
  readonly appliedCount?: number | undefined
  readonly error?: string | undefined
}

/** Input used to stage a pending proposal after dry-run validation. */
export interface CreateProposalInput {
  readonly sessionId: string
  readonly turn: number
  readonly summary?: string | undefined
  readonly actions: readonly ProposedEvolutionAction[]
  readonly now?: Date | undefined
}

/** Outcome of approving or dismissing a staged skill evolution proposal. */
export interface ResolveProposalResult {
  readonly success: boolean
  readonly proposal?: SkillEvolutionProposal | undefined
  readonly error?: string | undefined
}

const USAGE_FILE = 'usage.json'
const PROPOSALS_FILE = 'proposals.json'
const CURATOR_STATE_FILE = 'curator-state.json'
const ARCHIVE_DIR = 'archive'
const MAX_STORED_PROPOSALS = 200

function atomicWriteText(filePath: string, text: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tempPath, text, 'utf8')
  renameSync(tempPath, filePath)
}

function parseFrontmatterDescription(markdown: string): string {
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
  if (match?.[1] === undefined) return ''
  for (const line of match[1].split(/\r?\n/)) {
    const descMatch = /^description:\s*(.+)$/.exec(line.trim())
    if (descMatch?.[1] !== undefined) {
      return descMatch[1].trim().replace(/^["']|["']$/g, '')
    }
  }
  return ''
}

function formatSkillDocument(name: string, description: string, body: string): string {
  const cleanDesc = description.replace(/\r?\n/g, ' ').trim()
  const escapedDesc = JSON.stringify(cleanDesc)
  return `---\nname: ${name}\ndescription: ${escapedDesc}\n---\n\n${body.trim()}\n`
}

/**
 * Validate a relative support file path (`references/...`, `templates/...`, `scripts/...`).
 * Rejects absolute paths, traversal segments, drive prefixes, and null bytes.
 * @param relPath - proposed relative path inside a skill directory.
 * @returns normalized forward-slash relative path, or undefined when unsafe.
 */
export function validateSupportFilePath(relPath: string): string | undefined {
  if (relPath.length === 0 || relPath.includes('\0') || isAbsolute(relPath)) return undefined
  if (/^[a-zA-Z]:/.test(relPath)) return undefined
  const slashPath = relPath.replace(/\\/g, '/')
  const parts = slashPath.split('/')
  if (parts.length < 2) return undefined
  const topDir = parts[0]
  if (topDir !== 'references' && topDir !== 'templates' && topDir !== 'scripts') return undefined
  if (parts.some(part => part.length === 0 || part === '.' || part === '..')) return undefined
  return normalize(parts.join('/')).replace(/\\/g, '/')
}

function countOccurrences(text: string, span: string): number {
  if (span.length === 0) return 0
  let count = 0
  for (let i = 0; i <= text.length - span.length; i += 1) {
    if (text.startsWith(span, i)) count += 1
  }
  return count
}

function latestTimestampMs(record: SkillUsageRecord): number | undefined {
  const candidates = [record.lastUsedAt, record.lastPatchedAt, record.createdAt]
  let max: number | undefined
  for (const iso of candidates) {
    if (iso === undefined) continue
    const parsed = Date.parse(iso)
    if (!Number.isNaN(parsed) && (max === undefined || parsed > max)) {
      max = parsed
    }
  }
  return max
}

function defaultSummaryForActions(actions: readonly ProposedEvolutionAction[]): string {
  const firstCreate = actions.find((act): act is Extract<ProposedEvolutionAction, { action: 'create' }> => act.action === 'create')
  if (firstCreate !== undefined) {
    return firstCreate.description
  }
  const names = [...new Set(actions.map(act => act.name))].join('、')
  const supportFiles = actions
    .filter((act): act is Extract<ProposedEvolutionAction, { action: 'write_file' }> => act.action === 'write_file')
    .map(act => act.file_path)
  if (supportFiles.length > 0) {
    return `为技能 ${names} 补充配套文件（${supportFiles.join('、')}）并完善执行细节。`
  }
  return `根据本轮执行经验，优化技能 ${names} 的流程步骤与注意事项。`
}

/**
 * Manages local skills under `<skillsDir>/<name>/SKILL.md`, with staged proposals
 * (`proposals.json`), sidecar telemetry (`usage.json`), curator state, and archived
 * skills stored in a sibling `stateDir` (`<parent>/skills-evolution/`) so metadata
 * writes never trigger Chokidar reloads on `dsh-skill-filesystem`.
 */
export class LocalSkillStore {
  readonly skillsDir: string
  readonly stateDir: string

  constructor(skillsDir: string, stateDir?: string) {
    this.skillsDir = resolve(skillsDir)
    this.stateDir = stateDir !== undefined && stateDir.trim().length > 0
      ? resolve(stateDir)
      : join(dirname(this.skillsDir), 'skills-evolution')
  }

  /**
   * Path to the sidecar usage telemetry JSON file.
   * @returns absolute path to `usage.json`.
   */
  usageFilePath(): string {
    return join(this.stateDir, USAGE_FILE)
  }

  /**
   * Path to the staged skill evolution proposals JSON file.
   * @returns absolute path to `proposals.json`.
   */
  proposalsFilePath(): string {
    return join(this.stateDir, PROPOSALS_FILE)
  }

  private curatorStatePath(): string {
    return join(this.stateDir, CURATOR_STATE_FILE)
  }

  private skillDir(name: string): string {
    return join(this.skillsDir, name)
  }

  private skillFile(name: string): string {
    return join(this.skillDir(name), 'SKILL.md')
  }

  /**
   * Load the `usage.json` telemetry map. Missing or malformed files yield `{}`.
   * @returns usage records keyed by skill name.
   */
  loadUsage(): Record<string, SkillUsageRecord> {
    const path = this.usageFilePath()
    if (!existsSync(path)) return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch (_unreadableUsage) {
      // Missing or corrupt telemetry resets cleanly without failing skill reads.
      return {}
    }
    if (typeof parsed !== 'object' || parsed === null) return {}
    return parsed as Record<string, SkillUsageRecord>
  }

  private saveUsage(usage: Record<string, SkillUsageRecord>): void {
    atomicWriteText(this.usageFilePath(), JSON.stringify(usage, null, 2))
  }

  private loadAllProposals(): SkillEvolutionProposal[] {
    const path = this.proposalsFilePath()
    if (!existsSync(path)) return []
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch (_unreadableProposals) {
      // Corrupt proposal ledger degrades to empty rather than crashing background tasks.
      return []
    }
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is SkillEvolutionProposal => (
      typeof item === 'object'
      && item !== null
      && typeof (item as { id?: unknown }).id === 'string'
      && typeof (item as { sessionId?: unknown }).sessionId === 'string'
      && typeof (item as { turn?: unknown }).turn === 'number'
      && Array.isArray((item as { actions?: unknown }).actions)
    ))
  }

  private saveAllProposals(proposals: readonly SkillEvolutionProposal[]): void {
    const bounded = proposals.length > MAX_STORED_PROPOSALS
      ? proposals.slice(proposals.length - MAX_STORED_PROPOSALS)
      : proposals
    atomicWriteText(this.proposalsFilePath(), JSON.stringify(bounded, null, 2))
  }

  /**
   * List all valid active/stale skills currently under `skillsDir`.
   * @returns sorted skill summaries.
   */
  listSkills(): LocalSkillSummary[] {
    if (!existsSync(this.skillsDir)) return []
    const usage = this.loadUsage()
    const items: LocalSkillSummary[] = []
    for (const dirent of readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue
      if (!SKILL_NAME_RE.test(dirent.name)) continue
      const mdPath = this.skillFile(dirent.name)
      if (!existsSync(mdPath)) continue
      let markdown = ''
      try {
        markdown = readFileSync(mdPath, 'utf8')
      } catch (_unreadableSkill) {
        // Skip unreadable skill files during catalog enumeration.
        continue
      }
      const record = usage[dirent.name]
      items.push({
        name: dirent.name,
        description: parseFrontmatterDescription(markdown),
        state: record?.state ?? 'active',
        createdBy: record?.createdBy ?? 'user',
        pinned: record?.pinned === true,
        useCount: record?.useCount ?? 0,
        patchCount: record?.patchCount ?? 0,
      })
    }
    return items.sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * Read the current raw markdown of a skill's `SKILL.md`.
   * @param name - kebab-case skill name.
   * @returns raw `SKILL.md` contents, or undefined when absent/unreadable.
   */
  readSkill(name: string): string | undefined {
    if (!SKILL_NAME_RE.test(name)) return undefined
    const mdPath = this.skillFile(name)
    if (!existsSync(mdPath)) return undefined
    try {
      return readFileSync(mdPath, 'utf8')
    } catch (_unreadableSkill) {
      // Unreadable skill file behaves as absent so the reviewer skips quoting it.
      return undefined
    }
  }

  /**
   * Dry-run validate a sequence of proposed actions against the current skill directory
   * without writing any files. Filters out invalid names, duplicate creates, pinned targets,
   * missing patch spans, or path-escaping support files.
   * @param actions - candidate actions produced by the reviewer model.
   * @returns subset of actions that will cleanly apply in order.
   */
  validateActions(actions: readonly ProposedEvolutionAction[]): ProposedEvolutionAction[] {
    const usage = this.loadUsage()
    const virtualDocs = new Map<string, string>()
    const valid: ProposedEvolutionAction[] = []

    const currentDoc = (name: string): string | undefined => {
      if (virtualDocs.has(name)) return virtualDocs.get(name)
      const disk = this.readSkill(name)
      if (disk !== undefined) virtualDocs.set(name, disk)
      return disk
    }

    for (const act of actions) {
      if (!SKILL_NAME_RE.test(act.name)) continue
      if (act.action === 'create') {
        if (act.description.trim().length === 0 || act.body.trim().length === 0) continue
        if (currentDoc(act.name) !== undefined || existsSync(this.skillFile(act.name))) continue
        virtualDocs.set(act.name, formatSkillDocument(act.name, act.description, act.body))
        valid.push(act)
      } else if (act.action === 'patch') {
        if (usage[act.name]?.pinned === true) continue
        if (act.old_text.length === 0 || act.old_text === act.new_text) continue
        const doc = currentDoc(act.name)
        if (doc === undefined) continue
        if (countOccurrences(doc, act.old_text) !== 1) continue
        const nextDoc = doc.replace(act.old_text, act.new_text)
        if (nextDoc === doc) continue
        virtualDocs.set(act.name, nextDoc)
        valid.push(act)
      } else {
        if (usage[act.name]?.pinned === true) continue
        const safeRel = validateSupportFilePath(act.file_path)
        if (safeRel === undefined || act.content.length === 0) continue
        if (currentDoc(act.name) === undefined) continue
        const baseDir = resolve(this.skillDir(act.name))
        const targetPath = resolve(baseDir, safeRel)
        if (!targetPath.startsWith(`${baseDir}${sep}`)) continue
        valid.push({ ...act, file_path: safeRel })
      }
    }

    return valid
  }

  /**
   * Stage a pending self-evolution proposal in `proposals.json` without modifying `skillsDir`.
   * Returns `undefined` when no proposed action passes dry-run validation.
   * @param input - session, turn, summary, and candidate actions.
   * @returns staged proposal record, or undefined when empty/invalid.
   */
  createProposal(input: CreateProposalInput): SkillEvolutionProposal | undefined {
    const valid = this.validateActions(input.actions)
    if (valid.length === 0) return undefined

    const now = input.now ?? new Date()
    const id = `${input.sessionId}:${String(input.turn)}`
    const kind: SkillEvolutionProposalKind = valid.some(act => act.action === 'create') ? 'create' : 'optimize'
    const skillNames = [...new Set(valid.map(act => act.name))]
    const cleanSummary = input.summary?.trim()
    const summary = cleanSummary !== undefined && cleanSummary.length > 0
      ? cleanSummary
      : defaultSummaryForActions(valid)

    const proposal: SkillEvolutionProposal = {
      id,
      sessionId: input.sessionId,
      turn: input.turn,
      kind,
      skillNames,
      summary,
      actions: valid,
      status: 'pending',
      createdAt: now.toISOString(),
    }

    const all = this.loadAllProposals().filter(existing => existing.id !== id)
    all.push(proposal)
    this.saveAllProposals(all)
    return proposal
  }

  /**
   * List staged proposals, optionally filtered to one Session and ordered by turn.
   * @param sessionId - optional Session id filter.
   * @returns matching proposals ordered by turn ascending.
   */
  listProposals(sessionId?: string): SkillEvolutionProposal[] {
    const all = this.loadAllProposals()
    const filtered = sessionId !== undefined && sessionId.length > 0
      ? all.filter(item => item.sessionId === sessionId)
      : all
    return filtered.sort((a, b) => a.turn - b.turn)
  }

  /**
   * Resolve a pending proposal according to the user's explicit decision:
   * - `'dismiss'`: marks the proposal `'dismissed'` without touching `skillsDir`.
   * - `'approve'`: re-validates all actions against current disk state, applies them to `skillsDir`,
   *   and marks the proposal `'applied'`.
   * @param id - proposal identifier (`<sessionId>:<turn>`).
   * @param decision - `'approve'` or `'dismiss'`.
   * @param now - optional timestamp override for deterministic tests.
   * @returns resolution status and updated proposal record.
   */
  resolveProposal(id: string, decision: 'approve' | 'dismiss', now: Date = new Date()): ResolveProposalResult {
    const all = this.loadAllProposals()
    const index = all.findIndex(item => item.id === id)
    if (index < 0) {
      return { success: false, error: '未找到对应的自进化建议记录。' }
    }
    const target = all[index]!
    if (target.status !== 'pending') {
      return { success: true, proposal: target }
    }

    const iso = now.toISOString()
    if (decision === 'dismiss') {
      const dismissed: SkillEvolutionProposal = {
        ...target,
        status: 'dismissed',
        resolvedAt: iso,
      }
      all[index] = dismissed
      this.saveAllProposals(all)
      return { success: true, proposal: dismissed }
    }

    const revalidated = this.validateActions(target.actions)
    if (revalidated.length !== target.actions.length) {
      const message = '目标技能在确认前已发生变化（如已存在同名技能或原片段已变更），无法自动应用该草案。'
      return { success: false, proposal: target, error: message }
    }

    let appliedCount = 0
    for (const act of revalidated) {
      let result: SkillMutationResult
      if (act.action === 'create') {
        result = this.createSkill(act.name, act.description, act.body, now)
      } else if (act.action === 'patch') {
        result = this.patchSkill(act.name, act.old_text, act.new_text, now)
      } else {
        result = this.writeSupportFile(act.name, act.file_path, act.content, now)
      }
      if (!result.success) {
        return { success: false, proposal: target, error: result.error ?? '写入技能文件失败。' }
      }
      appliedCount += 1
    }

    const applied: SkillEvolutionProposal = {
      ...target,
      status: 'applied',
      resolvedAt: iso,
      appliedCount,
    }
    all[index] = applied
    this.saveAllProposals(all)
    return { success: true, proposal: applied }
  }

  /**
   * Create a new agent-managed skill with valid frontmatter and record usage metadata.
   * Refuses invalid names, empty descriptions, or overwriting an existing skill.
   * @param name - lowercase kebab-case skill name.
   * @param description - one-line skill trigger and purpose.
   * @param body - markdown instructions body.
   * @param now - creation timestamp.
   * @returns mutation result.
   */
  createSkill(name: string, description: string, body: string, now: Date = new Date()): SkillMutationResult {
    if (!SKILL_NAME_RE.test(name)) {
      return { success: false, name, error: `Invalid skill name '${name}'. Use lowercase kebab-case.` }
    }
    if (description.trim().length === 0) {
      return { success: false, name, error: 'Skill description is required.' }
    }
    if (body.trim().length === 0) {
      return { success: false, name, error: 'Skill body is required.' }
    }
    const mdPath = this.skillFile(name)
    if (existsSync(mdPath)) {
      return { success: false, name, error: `Skill '${name}' already exists; use patch instead.` }
    }

    atomicWriteText(mdPath, formatSkillDocument(name, description, body))
    const usage = this.loadUsage()
    const iso = now.toISOString()
    usage[name] = {
      createdBy: 'agent',
      useCount: 0,
      patchCount: 0,
      state: 'active',
      createdAt: iso,
    }
    this.saveUsage(usage)
    return { success: true, name }
  }

  /**
   * Patch an existing skill's `SKILL.md` with an exact unique substring replacement.
   * Refuses pinned skills, missing targets, or ambiguous spans.
   * @param name - target skill name.
   * @param oldText - unique verbatim substring to replace.
   * @param newText - replacement text.
   * @param now - patch timestamp.
   * @returns mutation result.
   */
  patchSkill(name: string, oldText: string, newText: string, now: Date = new Date()): SkillMutationResult {
    if (!SKILL_NAME_RE.test(name)) {
      return { success: false, name, error: `Invalid skill name '${name}'.` }
    }
    const usage = this.loadUsage()
    const record = usage[name]
    if (record?.pinned === true) {
      return { success: false, name, error: `Skill '${name}' is pinned and cannot be modified automatically.` }
    }
    const mdPath = this.skillFile(name)
    if (!existsSync(mdPath)) {
      return { success: false, name, error: `Skill '${name}' does not exist.` }
    }
    if (oldText.length === 0) {
      return { success: false, name, error: 'old_text is required for patch.' }
    }
    const current = readFileSync(mdPath, 'utf8')
    const count = countOccurrences(current, oldText)
    if (count === 0) {
      return { success: false, name, error: `old_text not found in skill '${name}'.` }
    }
    if (count > 1) {
      return { success: false, name, error: `old_text appears ${count} times in skill '${name}'. Include more context.` }
    }
    const updated = current.replace(oldText, newText)
    if (updated === current) {
      return { success: false, name, error: 'Patch produced no change.' }
    }
    atomicWriteText(mdPath, updated)
    const iso = now.toISOString()
    usage[name] = {
      createdBy: record?.createdBy ?? 'user',
      useCount: record?.useCount ?? 0,
      patchCount: (record?.patchCount ?? 0) + 1,
      state: 'active',
      pinned: record?.pinned,
      createdAt: record?.createdAt ?? iso,
      lastUsedAt: record?.lastUsedAt,
      lastPatchedAt: iso,
    }
    this.saveUsage(usage)
    return { success: true, name }
  }

  /**
   * Write a support file under `references/`, `templates/`, or `scripts/` for an existing skill.
   * Refuses traversal paths, pinned skills, and non-existent target skills.
   * @param name - target skill name.
   * @param relativePath - relative path under an allowed support subdirectory.
   * @param content - UTF-8 file content.
   * @param now - write timestamp.
   * @returns mutation result.
   */
  writeSupportFile(
    name: string,
    relativePath: string,
    content: string,
    now: Date = new Date(),
  ): SkillMutationResult {
    if (!SKILL_NAME_RE.test(name)) {
      return { success: false, name, error: `Invalid skill name '${name}'.` }
    }
    const safeRel = validateSupportFilePath(relativePath)
    if (safeRel === undefined) {
      return {
        success: false,
        name,
        error: `Invalid support file path '${relativePath}'. Must start with references/, templates/, or scripts/.`,
      }
    }
    const usage = this.loadUsage()
    const record = usage[name]
    if (record?.pinned === true) {
      return { success: false, name, error: `Skill '${name}' is pinned and cannot be modified automatically.` }
    }
    const baseDir = resolve(this.skillDir(name))
    if (!existsSync(join(baseDir, 'SKILL.md'))) {
      return { success: false, name, error: `Skill '${name}' does not exist.` }
    }
    const targetPath = resolve(baseDir, safeRel)
    if (!targetPath.startsWith(`${baseDir}${sep}`)) {
      return { success: false, name, error: 'Resolved path escapes skill directory.' }
    }
    atomicWriteText(targetPath, content)
    const iso = now.toISOString()
    usage[name] = {
      createdBy: record?.createdBy ?? 'user',
      useCount: record?.useCount ?? 0,
      patchCount: (record?.patchCount ?? 0) + 1,
      state: 'active',
      pinned: record?.pinned,
      createdAt: record?.createdAt ?? iso,
      lastUsedAt: record?.lastUsedAt,
      lastPatchedAt: iso,
    }
    this.saveUsage(usage)
    return { success: true, name }
  }

  /**
   * Record one usage event for a skill, bumping `useCount` and reviving `stale` back to `active`.
   * @param name - invoked skill name.
   * @param now - invocation timestamp.
   */
  recordSkillUse(name: string, now: Date = new Date()): void {
    if (!SKILL_NAME_RE.test(name)) return
    const usage = this.loadUsage()
    const existing = usage[name]
    const iso = now.toISOString()
    usage[name] = {
      createdBy: existing?.createdBy ?? 'user',
      useCount: (existing?.useCount ?? 0) + 1,
      patchCount: existing?.patchCount ?? 0,
      state: existing?.state === 'archived' ? 'archived' : 'active',
      pinned: existing?.pinned,
      createdAt: existing?.createdAt ?? iso,
      lastUsedAt: iso,
      lastPatchedAt: existing?.lastPatchedAt,
    }
    this.saveUsage(usage)
  }

  /**
   * Deterministic inactivity curator (zero LLM calls).
   * Only transitions `createdBy === 'agent'` and non-`pinned` skills.
   * Never deletes files — archiving moves the folder into `<stateDir>/archive/<name>-<ts>`.
   * @param options - curator timing and inactivity thresholds.
   * @returns transitioned skill lists and skip status.
   */
  runCurator(options: CuratorOptions): CuratorRunResult {
    const now = options.now ?? new Date()
    const nowMs = now.getTime()
    const statePath = this.curatorStatePath()
    if (existsSync(statePath)) {
      let prev: unknown
      try {
        prev = JSON.parse(readFileSync(statePath, 'utf8'))
      } catch (_malformedState) {
        // Malformed state file: proceed with a fresh curator run.
      }
      if (typeof prev === 'object' && prev !== null) {
        const lastRunAt = (prev as { lastRunAt?: unknown }).lastRunAt
        if (typeof lastRunAt === 'string') {
          const elapsedMs = nowMs - Date.parse(lastRunAt)
          if (!Number.isNaN(elapsedMs) && elapsedMs < options.intervalHours * 3_600_000) {
            return { transitionedToStale: [], transitionedToArchived: [], skipped: true }
          }
        }
      }
    }

    const usage = this.loadUsage()
    const staleCutoffMs = nowMs - options.staleAfterDays * 86_400_000
    const archiveCutoffMs = nowMs - options.archiveAfterDays * 86_400_000
    const toStale: string[] = []
    const toArchived: string[] = []
    let usageChanged = false

    for (const [name, record] of Object.entries(usage)) {
      if (record.createdBy !== 'agent' || record.pinned === true || record.state === 'archived') continue
      if (!SKILL_NAME_RE.test(name)) continue
      const dir = this.skillDir(name)
      if (!existsSync(dir)) continue

      const lastMs = latestTimestampMs(record)
      if (lastMs === undefined) continue

      if (record.state === 'stale' && lastMs < archiveCutoffMs) {
        const archiveRoot = join(this.stateDir, ARCHIVE_DIR)
        mkdirSync(archiveRoot, { recursive: true })
        const dest = join(archiveRoot, `${name}-${nowMs}`)
        renameSync(dir, dest)
        usage[name] = { ...record, state: 'archived' }
        toArchived.push(name)
        usageChanged = true
      } else if (record.state === 'active' && lastMs < staleCutoffMs) {
        usage[name] = { ...record, state: 'stale' }
        toStale.push(name)
        usageChanged = true
      }
    }

    if (usageChanged) {
      this.saveUsage(usage)
    }
    atomicWriteText(statePath, JSON.stringify({ lastRunAt: now.toISOString() }, null, 2))
    return { transitionedToStale: toStale, transitionedToArchived: toArchived, skipped: false }
  }
}
