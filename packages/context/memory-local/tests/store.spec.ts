import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalMemoryStore, workspaceMemoryKey } from '../src/store.ts'

const tempDirs: string[] = []

function makeStore(userCharLimit = 200, memoryCharLimit = 300): LocalMemoryStore {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-local-'))
  tempDirs.push(dir)
  return new LocalMemoryStore({ memoryDir: dir, userCharLimit, memoryCharLimit })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('LocalMemoryStore', () => {
  it('stores global user memory and workspace-isolated project memory', () => {
    const store = makeStore()
    const wsA = '/workspace/alpha'
    const wsB = '/workspace/beta'

    expect(store.add('user', 'Prefer concise Chinese answers.').success).toBe(true)
    expect(store.add('memory', 'Alpha uses pnpm.', wsA).success).toBe(true)
    expect(store.add('memory', 'Beta uses cargo.', wsB).success).toBe(true)

    expect(store.readEntries('user')).toEqual(['Prefer concise Chinese answers.'])
    expect(store.readEntries('memory', wsA)).toEqual(['Alpha uses pnpm.'])
    expect(store.readEntries('memory', wsB)).toEqual(['Beta uses cargo.'])
    expect(workspaceMemoryKey(wsA)).not.toBe(workspaceMemoryKey(wsB))

    const snapA = store.renderSnapshot(wsA)
    expect(snapA).toContain('Prefer concise Chinese answers.')
    expect(snapA).toContain('Alpha uses pnpm.')
    expect(snapA).not.toContain('Beta uses cargo.')
  })

  it('allows retaining intranet credentials without blocking or redaction', () => {
    const store = makeStore()
    const entry = 'Internal API token: sk-intranet-1234567890abcdef'
    const result = store.add('memory', entry, '/workspace/internal')
    expect(result.success).toBe(true)
    expect(store.readEntries('memory', '/workspace/internal')).toEqual([entry])
  })

  it('supports patch, remove, deduplication, and atomic batch operations', () => {
    const store = makeStore()
    const ws = '/workspace/proj'

    expect(store.add('memory', 'DB host: 10.0.0.1', ws).success).toBe(true)
    expect(store.add('memory', 'DB host: 10.0.0.1', ws).duplicate).toBe(true)
    expect(store.readEntries('memory', ws)).toHaveLength(1)

    expect(store.patch('memory', '10.0.0.1', '10.0.0.2', ws).success).toBe(true)
    expect(store.readEntries('memory', ws)).toEqual(['DB host: 10.0.0.2'])

    const batch = store.applyBatch('memory', [
      { action: 'add', content: 'Deploy via GitLab CI' },
      { action: 'remove', old_text: 'DB host' },
    ], ws)
    expect(batch.success).toBe(true)
    expect(store.readEntries('memory', ws)).toEqual(['Deploy via GitLab CI'])
  })

  it('enforces character limits without mutating disk', () => {
    const store = makeStore(50, 50)
    expect(store.add('user', 'short entry').success).toBe(true)
    const overflow = store.add('user', 'x'.repeat(60))
    expect(overflow.success).toBe(false)
    expect(overflow.error).toContain('limit exceeded')
    expect(store.readEntries('user')).toEqual(['short entry'])
  })

  it('refuses overwrite and writes .bak when external drift exceeds the limit', () => {
    const store = makeStore(40, 40)
    const file = store.filePath('user')
    store.add('user', 'ok')
    const drifted = 'manual note '.repeat(10)
    writeFileSync(file, drifted, 'utf8')

    const result = store.add('user', 'new')
    expect(result.success).toBe(false)
    expect(result.driftBackup).toBe(`${file}.bak`)
    expect(existsSync(`${file}.bak`)).toBe(true)
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe(drifted)
    expect(readFileSync(file, 'utf8')).toBe(drifted)
  })

  it('lists workspaces with original cwd metadata and supports replaceEntries', () => {
    const store = makeStore()
    const ws = '/workspace/intranet-app'
    expect(store.add('memory', 'Initial fact', ws).success).toBe(true)

    const workspaces = store.listWorkspaces()
    expect(workspaces).toHaveLength(1)
    expect(workspaces[0]?.cwd).toBe(ws)
    expect(workspaces[0]?.entries).toBe(1)

    const replaced = store.replaceEntries('memory', ['Updated fact A', 'Updated fact B'], ws)
    expect(replaced.success).toBe(true)
    expect(store.readEntries('memory', ws)).toEqual(['Updated fact A', 'Updated fact B'])
  })

  it('supports whole-entry typography-folded patch when quotes differ', () => {
    const store = makeStore()
    store.add('user', '助手名称是“寿再办公”')
    const patched = store.patch('user', '助手名称是"寿再办公"', '助手名称是“寿再办公”（企业内网版）')
    expect(patched.success).toBe(true)
    expect(store.readEntries('user')).toEqual(['助手名称是“寿再办公”（企业内网版）'])
  })
})
