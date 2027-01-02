import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import type { Context } from '@deepseek-ai/cordis'
import { buildBm25Index, rankBm25, tokenize } from '../src/bm25.ts'
import { LlmWikiEngine } from '../src/engine.ts'

const tempDirs: string[] = []

function makeEngine(): { workspaceDir: string; engine: LlmWikiEngine } {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'dsh-llm-wiki-'))
  tempDirs.push(workspaceDir)
  const fakeCtx = {} as Context
  const engine = new LlmWikiEngine(fakeCtx, {
    dirName: 'llm-wiki',
    maxSourceChars: 60_000,
    ingestMaxTokens: 4096,
    ingestTimeoutMs: 30_000,
    concurrency: 2,
    maxQueryResults: 5,
  })
  return { workspaceDir, engine }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('LLM Wiki BM25', () => {
  it('tokenizes latin words and CJK unigrams/bigrams', () => {
    const tokens = tokenize('再保险 Pricing 规则')
    expect(tokens).toContain('再')
    expect(tokens).toContain('再保')
    expect(tokens).toContain('保险')
    expect(tokens).toContain('pricing')
    expect(tokens).toContain('规则')
  })

  it('ranks relevant Chinese and English wiki pages highest', () => {
    const docs = new Map<string, string>([
      ['pricing.md', '# 分保定价口径\n\n再保险分保账单计算规范与最低费率要求。'],
      ['hr.md', '# 休假制度\n\n年假申请与审批流程说明。'],
      ['claim.md', '# 理赔审核\n\n重大疾病理赔材料清单与核查标准。'],
    ])
    const scores = rankBm25(buildBm25Index(docs), '再保险定价规范')
    const ordered = [...scores.entries()].sort((a, b) => b[1] - a[1])
    expect(ordered[0]?.[0]).toBe('pricing.md')
  })
})

describe('LlmWikiEngine', () => {
  it('initializes skeleton idempotently, uploads safely, and guards path traversal', async () => {
    const { workspaceDir, engine } = makeEngine()
    const created = await engine.createWiki(workspaceDir)
    expect(created.exists).toBe(false)
    expect(existsSync(join(created.root, 'index.md'))).toBe(true)
    expect(existsSync(join(created.root, 'raw', 'assets'))).toBe(true)
    expect(existsSync(join(created.root, 'wiki', 'entities'))).toBe(true)
    expect(existsSync(join(created.root, 'wiki', 'concepts'))).toBe(true)
    expect(existsSync(join(created.root, 'wiki', 'sources'))).toBe(true)

    const again = await engine.createWiki(workspaceDir)
    expect(again.exists).toBe(true)

    const uploaded = await engine.uploadFiles(created.root, [
      { name: '../evil.md', kind: 'text', content: 'safe inside raw' },
    ])
    expect(uploaded.results[0]?.dest.startsWith(join(created.root, 'raw'))).toBe(true)
    expect(() => engine.assertInside(created.root, join(workspaceDir, 'secret.txt'))).toThrow()

    const tree = await engine.listTree(created.root)
    expect(tree.missing).toBe(false)
    expect(tree.tree.length).toBeGreaterThanOrEqual(4)
  })

  it('builds wikilink graph, detects orphans/dead links, and serves BM25 wiki_query', async () => {
    const { workspaceDir, engine } = makeEngine()
    const { root } = await engine.createWiki(workspaceDir)
    writeFileSync(
      join(root, 'wiki', 'concepts', 'reinsurance.md'),
      '# 再保险口径\n\n参考 [[理赔规范]] 和 [[不存在的页面]]。\n',
      'utf8',
    )
    writeFileSync(
      join(root, 'wiki', 'sources', 'claim-guide.md'),
      '# 理赔规范\n\n重大疾病理赔需要三级甲等医院诊断证明。\n',
      'utf8',
    )
    await engine.rebuildIndex(root)

    const graph = await engine.buildGraph(root)
    expect(graph.nodes).toHaveLength(2)
    expect(graph.edges).toEqual([{ source: '再保险口径', target: '理赔规范' }])

    const report = await engine.lintWiki(root)
    expect(report).toContain('页面总数：2')
    expect(report).toContain('链接总数：1')
    expect(report).toContain('[[不存在的页面]]')

    const answer = await engine.searchWiki(root, '三级甲等医院')
    expect(answer).toContain('claim-guide.md')
    expect(answer).toContain('理赔规范')
  })

  it('extracts readable text from .docx and blocks raw binary garbled text', async () => {
    const { workspaceDir, engine } = makeEngine()
    const { root } = await engine.createWiki(workspaceDir)

    const xml = '<?xml version="1.0" encoding="UTF-8"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + '<w:body>'
      + '<w:p><w:r><w:t>二十届五中全会精神要点</w:t></w:r></w:p>'
      + '<w:p><w:r><w:t>寿再办公 &amp; LLM Wiki 预览测试</w:t></w:r></w:p>'
      + '</w:body></w:document>'
    const docxBytes = zipSync({ 'word/document.xml': strToU8(xml) })
    const docxPath = join(root, 'raw', 'sample.docx')
    writeFileSync(docxPath, docxBytes)

    const docxResult = await engine.readWikiFile(root, docxPath)
    expect(docxResult.kind).toBe('text')
    if (docxResult.kind === 'text') {
      expect(docxResult.text).toContain('二十届五中全会精神要点')
      expect(docxResult.text).toContain('寿再办公 & LLM Wiki 预览测试')
      expect(docxResult.text).not.toContain('PK')
    }

    const binPath = join(root, 'raw', 'legacy.bin')
    writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0x03]))
    const binResult = await engine.readWikiFile(root, binPath)
    expect(binResult.kind).toBe('text')
    if (binResult.kind === 'text') {
      expect(binResult.text).toContain('二进制格式')
    }
  })

  it('merges global and workspace wiki search and respects per-session enable toggle', async () => {
    const { workspaceDir, engine } = makeEngine()
    const globalDir = mkdtempSync(join(tmpdir(), 'dsh-llm-wiki-global-'))
    tempDirs.push(globalDir)

    const globalCreated = await engine.createWikiAtRoot(globalDir)
    writeFileSync(
      join(globalCreated.root, 'wiki', 'concepts', 'compliance.md'),
      '# 合规总则\n\n内部数据严禁外传至公网模型。\n',
      'utf8',
    )
    const wsCreated = await engine.createWiki(workspaceDir)
    writeFileSync(
      join(wsCreated.root, 'wiki', 'sources', 'project-pricing.md'),
      '# 项目定价\n\n再保险定价须满足合规总则与精算签字要求。\n',
      'utf8',
    )

    const merged = await engine.searchMultipleWikis(
      [
        { label: '全局共享知识库', root: globalCreated.root },
        { label: '当前工作区知识库', root: wsCreated.root },
      ],
      '合规总则 定价',
    )
    expect(merged).toContain('[全局共享知识库]')
    expect(merged).toContain('[当前工作区知识库]')
    expect(merged).toContain('compliance.md')
    expect(merged).toContain('project-pricing.md')

    expect(engine.isQueryEnabled('sess-1')).toBe(true)
    engine.setQueryEnabled('sess-1', false)
    expect(engine.isQueryEnabled('sess-1')).toBe(false)
    expect(engine.isQueryEnabled('sess-2')).toBe(true)

    expect(engine.getSelectedModel()).toBeNull()
    engine.setSelectedModel({ provider: 'vllm', model: 'qwen-vl' })
    expect(engine.getSelectedModel()).toEqual({ provider: 'vllm', model: 'qwen-vl' })
    expect(engine.getEffectiveModel()).toEqual({ provider: 'vllm', model: 'qwen-vl' })
    engine.setSelectedModel(null)
    expect(engine.getSelectedModel()).toBeNull()

    const imgPath = join(wsCreated.root, 'raw', 'scan.png')
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const imgRes = await engine.readWikiFile(wsCreated.root, imgPath)
    expect(imgRes).toEqual({ kind: 'image', path: imgPath, mediaType: 'image/png' })
  })

  it('persists custom shared wiki root and selected model in settingsFile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-llm-wiki-settings-'))
    const customRoot = join(dir, 'my-custom-kb')
    const settingsFile = join(dir, 'llm-wiki-settings.json')
    tempDirs.push(dir)

    const fakeCtx = {} as Context
    const baseConfig = {
      dirName: 'llm-wiki',
      globalRoot: join(dir, 'default-kb'),
      settingsFile,
      maxSourceChars: 60_000,
      ingestMaxTokens: 4096,
      ingestTimeoutMs: 30_000,
      concurrency: 2,
      maxQueryResults: 5,
    }
    const engine1 = new LlmWikiEngine(fakeCtx, baseConfig)
    await engine1.setGlobalRoot(customRoot)
    engine1.setSelectedModel({ provider: 'vllm', model: 'qwen-vl' })
    await new Promise(r => setTimeout(r, 30))

    const engine2 = new LlmWikiEngine(fakeCtx, baseConfig)
    expect(engine2.getGlobalRoot()).toBe(customRoot)
    expect(engine2.getSelectedModel()).toEqual({ provider: 'vllm', model: 'qwen-vl' })
  })
})

async function waitForIngest(engine: LlmWikiEngine, jobId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = engine.getIngestStatus(jobId)
    if (status !== undefined && status.status !== 'running') return
    await new Promise(resolveTimer => setTimeout(resolveTimer, 20))
  }
  throw new Error('ingest did not finish in time')
}

describe('LlmWikiEngine incremental maintenance and safety', () => {
  const mergeMarker = '页面合并助手'
  const ingestJson = JSON.stringify({
    pages: [
      { path: 'wiki/sources/new.md', content: '# 新来源\n\n摘要内容。' },
      { path: 'wiki/concepts/reinsurance.md', content: '# 再保险\n\n新事实B。' },
    ],
    logEntry: '## [2027-01-02] ingest | 新来源',
  })

  async function prepare(): Promise<{ engine: LlmWikiEngine; root: string; conceptPath: string }> {
    const { workspaceDir, engine } = makeEngine()
    const { root } = await engine.createWikiAtRoot(join(workspaceDir, 'kb'))
    const conceptPath = join(root, 'wiki', 'concepts', 'reinsurance.md')
    writeFileSync(conceptPath, '# 再保险\n\n旧事实A。\n', 'utf8')
    writeFileSync(join(root, 'raw', 'new.md'), '# 新资料\n\n新事实B的来源。', 'utf8')
    return { engine, root, conceptPath }
  }

  it('merges new knowledge into an existing concept page instead of overwriting it', async () => {
    const { engine, root, conceptPath } = await prepare()
    const prompts: string[] = []
    Object.assign(engine, {
      llmComplete: async (system: string, input: string): Promise<string> => {
        prompts.push(input)
        if (system.includes(mergeMarker)) return '# 再保险\n\n旧事实A。\n\n新事实B。'
        return ingestJson
      },
    })
    const started = await engine.startIngest(root)
    expect(started.jobId).not.toBeNull()
    await waitForIngest(engine, started.jobId!)

    const merged = readFileSync(conceptPath, 'utf8')
    expect(merged).toContain('旧事实A')
    expect(merged).toContain('新事实B')
    expect(prompts[0]).toContain('wiki/concepts/reinsurance.md')
    expect(existsSync(join(root, 'wiki', 'sources', 'new.md'))).toBe(true)
  })

  it('keeps old knowledge by appending when the model merge fails', async () => {
    const { engine, root, conceptPath } = await prepare()
    Object.assign(engine, {
      llmComplete: async (system: string): Promise<string> => {
        if (system.includes(mergeMarker)) throw new Error('model unavailable')
        return ingestJson
      },
    })
    const started = await engine.startIngest(root)
    await waitForIngest(engine, started.jobId!)

    const content = readFileSync(conceptPath, 'utf8')
    expect(content).toContain('旧事实A')
    expect(content).toContain('新事实B')
    expect(content).toContain('补充')
  })

  it('reuses the running ingest job for the same root', async () => {
    const { engine, root } = await prepare()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolveGate) => { release = resolveGate })
    Object.assign(engine, {
      llmComplete: async (system: string): Promise<string> => {
        await gate
        return system.includes(mergeMarker) ? '# 再保险\n\n合并' : ingestJson
      },
    })
    const first = await engine.startIngest(root)
    const second = await engine.startIngest(root)
    expect(second.jobId).toBe(first.jobId)
    release()
    await waitForIngest(engine, first.jobId!)
  })

  it('decodes GB18030 text and only accepts the configured shared root', async () => {
    const { engine, root } = await prepare()
    const csvPath = join(root, 'raw', 'excel.csv')
    writeFileSync(csvPath, Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))
    const result = await engine.readWikiFile(root, csvPath)
    expect(result.kind === 'text' ? result.text : '').toBe('中文')

    expect(engine.isKnownRoot(root)).toBe(true)
    expect(engine.isKnownRoot(join(root, '..'))).toBe(false)
  })

  it('refuses to open executable or script files with the default application', async () => {
    const { engine, root } = await prepare()
    await expect(engine.openWithDefaultApp(root, join(root, 'raw', 'payload.bat'))).rejects.toThrow('安全')
  })

  it('extracts readable text from .pptx and .xlsx archives without external runtimes', async () => {
    const { engine, root } = await prepare()

    const pptxBytes = zipSync({
      'ppt/slides/slide2.xml': strToU8('<p:sld><a:p><a:r><a:t>第二页：2026重点工作</a:t></a:r></a:p></p:sld>'),
      'ppt/slides/slide1.xml': strToU8('<p:sld><a:p><a:r><a:t>第一页：年度述职汇报</a:t></a:r></a:p></p:sld>'),
    })
    const pptxPath = join(root, 'raw', 'report.pptx')
    writeFileSync(pptxPath, pptxBytes)
    const pptxRes = await engine.readWikiFile(root, pptxPath)
    expect(pptxRes.kind).toBe('text')
    if (pptxRes.kind === 'text') {
      expect(pptxRes.text).toContain('### 第 1 页')
      expect(pptxRes.text).toContain('第一页：年度述职汇报')
      expect(pptxRes.text).toContain('### 第 2 页')
      expect(pptxRes.text.indexOf('第一页')).toBeLessThan(pptxRes.text.indexOf('第二页'))
    }

    const xlsxBytes = zipSync({
      'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="定价参数" sheetId="1"/></sheets></workbook>'),
      'xl/sharedStrings.xml': strToU8('<sst><si><t>险种</t></si><si><t>重疾再保</t></si></sst>'),
      'xl/worksheets/sheet1.xml': strToU8(
        '<worksheet><sheetData>'
        + '<row><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>费率</t></is></c></row>'
        + '<row><c r="A2" t="s"><v>1</v></c><c r="B2"><v>0.0185</v></c></row>'
        + '</sheetData></worksheet>',
      ),
    })
    const xlsxPath = join(root, 'raw', 'rates.xlsx')
    writeFileSync(xlsxPath, xlsxBytes)
    const xlsxRes = await engine.readWikiFile(root, xlsxPath)
    expect(xlsxRes.kind).toBe('text')
    if (xlsxRes.kind === 'text') {
      expect(xlsxRes.text).toContain('### 工作表：定价参数')
      expect(xlsxRes.text).toContain('险种\t费率')
      expect(xlsxRes.text).toContain('重疾再保\t0.0185')
    }

    if (process.platform === 'win32') {
      expect(engine.isKnownRoot(root.toUpperCase())).toBe(true)
      expect(() => engine.assertInside(root.toLowerCase(), pptxPath.toUpperCase())).not.toThrow()
    }
  })

  it('sanitizes dotfile uploads, resolves stem/case-insensitive wikilinks, and checkpoints partial ingest', async () => {
    const { engine, root } = await prepare()

    const uploaded = await engine.uploadFiles(root, [
      { name: '.notes.md', kind: 'text', content: 'dotfile content' },
      { name: '..', kind: 'text', content: 'dotdot fallback' },
    ])
    expect(uploaded.results[0]?.name).toBe('notes.md')
    expect(uploaded.results[1]?.name).toBe('file')
    const tree = await engine.listTree(root)
    const rawNode = tree.tree.find(n => n.name === 'raw')
    expect(rawNode?.children?.some(c => c.name === 'notes.md')).toBe(true)

    writeFileSync(
      join(root, 'wiki', 'entities', 'china-re.md'),
      '# China Reinsurance\n\n中再寿险核心业务。\n',
      'utf8',
    )
    writeFileSync(
      join(root, 'wiki', 'concepts', 'reinsurance.md'),
      '# 再保险\n\n关联实体：[[china reinsurance]] 与 [[china-re]]。\n',
      'utf8',
    )
    const graph = await engine.buildGraph(root)
    expect(graph.edges).toEqual([{ source: '再保险', target: 'China Reinsurance' }])
    const lint = await engine.lintWiki(root)
    expect(lint).toContain('失效双链：0')

    // Partial batch ingest: one file succeeds, one fails -> succeeded file is still checkpointed in .ingested.json
    writeFileSync(join(root, 'raw', 'bad.bin'), Buffer.from([0x00, 0x01, 0x02]))
    Object.assign(engine, {
      llmComplete: async (): Promise<string> => JSON.stringify({
        pages: [{ path: 'wiki/sources/notes.md', content: '# 笔记\n\n内容。' }],
        logEntry: '## [2027-01-02] ingest | 笔记',
      }),
    })
    const started = await engine.startIngest(root)
    expect(started.jobId).not.toBeNull()
    await waitForIngest(engine, started.jobId!)
    const ledger = JSON.parse(readFileSync(join(root, 'raw', '.ingested.json'), 'utf8')) as Record<string, unknown>
    expect(ledger['notes.md']).toBeDefined()
    expect(ledger['bad.bin']).toBeUndefined()
  })
})
