import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalSkillStore, validateSupportFilePath } from '../src/skill-store.ts'

const tempDirs: string[] = []

function makeStore(): LocalSkillStore {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-self-evolution-'))
  tempDirs.push(dir)
  return new LocalSkillStore(join(dir, 'skills'), join(dir, 'skills-evolution'))
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('LocalSkillStore', () => {
  it('validates support file paths strictly against traversal', () => {
    expect(validateSupportFilePath('scripts/check.py')).toBe('scripts/check.py')
    expect(validateSupportFilePath('references/rules.md')).toBe('references/rules.md')
    expect(validateSupportFilePath('templates/report.md')).toBe('templates/report.md')
    expect(validateSupportFilePath('../evil.sh')).toBeUndefined()
    expect(validateSupportFilePath('scripts/../../evil.sh')).toBeUndefined()
    expect(validateSupportFilePath('/etc/passwd')).toBeUndefined()
    expect(validateSupportFilePath('C:\\Windows\\System32\\cmd.exe')).toBeUndefined()
    expect(validateSupportFilePath('other/file.txt')).toBeUndefined()
    expect(validateSupportFilePath('scripts')).toBeUndefined()
    expect(validateSupportFilePath('scripts/a\0b.py')).toBeUndefined()
  })

  it('creates, reads, lists, patches, and writes support files for agent skills', () => {
    const store = makeStore()
    expect(store.createSkill('Bad_Name', 'desc', 'body').success).toBe(false)
    expect(store.createSkill('deploy-check', 'Run deployment verification', '# Deploy Check\n\nStep 1: run pnpm build.').success).toBe(true)
    expect(store.createSkill('deploy-check', 'dup', 'body').success).toBe(false)

    const listed = store.listSkills()
    expect(listed).toHaveLength(1)
    expect(listed[0]?.name).toBe('deploy-check')
    expect(listed[0]?.createdBy).toBe('agent')
    expect(listed[0]?.state).toBe('active')

    expect(store.patchSkill('deploy-check', 'Step 1: run pnpm build.', 'Step 1: run pnpm run build.').success).toBe(true)
    expect(store.readSkill('deploy-check')).toContain('Step 1: run pnpm run build.')

    expect(store.writeSupportFile('deploy-check', 'scripts/verify.sh', '#!/bin/sh\necho ok\n').success).toBe(true)
    expect(existsSync(join(store.skillsDir, 'deploy-check', 'scripts', 'verify.sh'))).toBe(true)
    expect(store.writeSupportFile('deploy-check', '../escape.sh', 'bad').success).toBe(false)
  })

  it('stages create proposals without touching skillsDir until user approves', () => {
    const store = makeStore()
    const proposal = store.createProposal({
      sessionId: 'sess-1',
      turn: 3,
      summary: '将报表校验与汇总步骤沉淀为新技能',
      actions: [
        {
          action: 'create',
          name: 'report-audit',
          description: '校验寿险周报数据一致性',
          body: '# Report Audit\n\n1. Check totals.\n2. Export summary.',
        },
        {
          action: 'write_file',
          name: 'report-audit',
          file_path: 'scripts/check.py',
          content: 'print("ok")\n',
        },
      ],
    })

    expect(proposal).toBeDefined()
    expect(proposal?.kind).toBe('create')
    expect(proposal?.status).toBe('pending')
    expect(proposal?.skillNames).toEqual(['report-audit'])
    // Crucial: zero silent writes to skillsDir while pending!
    expect(store.listSkills()).toEqual([])
    expect(existsSync(join(store.skillsDir, 'report-audit'))).toBe(false)

    const resolved = store.resolveProposal(proposal!.id, 'approve')
    expect(resolved.success).toBe(true)
    expect(resolved.proposal?.status).toBe('applied')
    expect(resolved.proposal?.appliedCount).toBe(2)
    expect(store.readSkill('report-audit')).toContain('1. Check totals.')
    expect(existsSync(join(store.skillsDir, 'report-audit', 'scripts', 'check.py'))).toBe(true)
  })

  it('stages optimize proposals for existing skills and respects dismiss / stale conflict checks', () => {
    const store = makeStore()
    store.createSkill('reinsurance-calc', '再保分保账单计算规范', '# Reinsurance Calc\n\nUse rate = 0.05.')

    // Invalid patch old_text is filtered out by dry-run validation -> returns undefined
    const invalid = store.createProposal({
      sessionId: 'sess-2',
      turn: 1,
      actions: [{ action: 'patch', name: 'reinsurance-calc', old_text: 'non-existent span', new_text: 'x' }],
    })
    expect(invalid).toBeUndefined()

    // Dismissed proposal never modifies existing skill
    const toDismiss = store.createProposal({
      sessionId: 'sess-2',
      turn: 2,
      summary: '修正默认税率口径',
      actions: [{ action: 'patch', name: 'reinsurance-calc', old_text: 'Use rate = 0.05.', new_text: 'Use rate = 0.06.' }],
    })
    expect(toDismiss?.kind).toBe('optimize')
    const dismissed = store.resolveProposal(toDismiss!.id, 'dismiss')
    expect(dismissed.success).toBe(true)
    expect(dismissed.proposal?.status).toBe('dismissed')
    expect(store.readSkill('reinsurance-calc')).toContain('Use rate = 0.05.')

    // Approved optimize proposal updates the skill
    const toApprove = store.createProposal({
      sessionId: 'sess-2',
      turn: 3,
      summary: '修正默认税率口径为 0.06',
      actions: [{ action: 'patch', name: 'reinsurance-calc', old_text: 'Use rate = 0.05.', new_text: 'Use rate = 0.06.' }],
    })
    expect(toApprove?.kind).toBe('optimize')
    expect(store.readSkill('reinsurance-calc')).toContain('Use rate = 0.05.')
    const approved = store.resolveProposal(toApprove!.id, 'approve')
    expect(approved.success).toBe(true)
    expect(approved.proposal?.status).toBe('applied')
    expect(store.readSkill('reinsurance-calc')).toContain('Use rate = 0.06.')

    // External modification conflict before approval is caught cleanly
    const staleProposal = store.createProposal({
      sessionId: 'sess-2',
      turn: 4,
      actions: [{ action: 'patch', name: 'reinsurance-calc', old_text: 'Use rate = 0.06.', new_text: 'Use rate = 0.07.' }],
    })
    store.patchSkill('reinsurance-calc', 'Use rate = 0.06.', 'Use rate = 0.08.')
    const conflicted = store.resolveProposal(staleProposal!.id, 'approve')
    expect(conflicted.success).toBe(false)
    expect(conflicted.error).toBeTruthy()
    expect(store.readSkill('reinsurance-calc')).toContain('Use rate = 0.08.')
  })

  it('refuses modifying pinned skills', () => {
    const store = makeStore()
    store.createSkill('core-ops', 'Core operations', '# Core Ops\n\nInitial rule.')
    const usage = store.loadUsage()
    usage['core-ops'] = { ...usage['core-ops']!, pinned: true }
    writeFileSync(store.usageFilePath(), JSON.stringify(usage, null, 2), 'utf8')

    expect(store.patchSkill('core-ops', 'Initial rule.', 'New rule.').success).toBe(false)
    expect(store.writeSupportFile('core-ops', 'references/extra.md', 'extra').success).toBe(false)
    expect(store.createProposal({
      sessionId: 'sess-pin',
      turn: 1,
      actions: [{ action: 'patch', name: 'core-ops', old_text: 'Initial rule.', new_text: 'New rule.' }],
    })).toBeUndefined()
  })

  it('tracks usage and transitions inactive agent skills through stale -> archived without deleting', () => {
    const store = makeStore()
    const day0 = new Date('2026-01-01T00:00:00.000Z')
    const day15 = new Date('2026-01-16T00:00:00.000Z')
    const day32 = new Date('2026-02-02T00:00:00.000Z')

    store.createSkill('auto-skill', 'Auto skill', '# Auto', day0)
    // User-authored skill (not in usage ledger as createdBy: 'agent') must never be archived.
    const userSkillDir = join(store.skillsDir, 'user-skill')
    store.createSkill('user-skill', 'User skill', '# User', day0)
    const usage = store.loadUsage()
    usage['user-skill'] = { ...usage['user-skill']!, createdBy: 'user' }
    writeFileSync(store.usageFilePath(), JSON.stringify(usage, null, 2), 'utf8')

    const firstPass = store.runCurator({ intervalHours: 24, staleAfterDays: 14, archiveAfterDays: 30, now: day15 })
    expect(firstPass.transitionedToStale).toEqual(['auto-skill'])
    expect(firstPass.transitionedToArchived).toEqual([])

    // Repeated run within intervalHours is skipped.
    const skippedPass = store.runCurator({ intervalHours: 24, staleAfterDays: 14, archiveAfterDays: 30, now: day15 })
    expect(skippedPass.skipped).toBe(true)

    const secondPass = store.runCurator({ intervalHours: 24, staleAfterDays: 14, archiveAfterDays: 30, now: day32 })
    expect(secondPass.transitionedToArchived).toEqual(['auto-skill'])
    expect(existsSync(join(store.skillsDir, 'auto-skill'))).toBe(false)
    expect(existsSync(userSkillDir)).toBe(true)

    // Archived folder still exists under stateDir/archive/ (recoverable, never deleted, outside skillsDir).
    const archivedEntries = readFileSync(store.usageFilePath(), 'utf8')
    expect(archivedEntries).toContain('"archived"')
    expect(existsSync(join(store.skillsDir, 'usage.json'))).toBe(false)
    expect(existsSync(join(store.stateDir, 'archive'))).toBe(true)
  })
})
