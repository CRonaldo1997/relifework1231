import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent } from 'react'
function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ')
}
import css from './SkillsManagerPanel.module.css'

/** Public shape returned by `/api/skills-manager/list`. */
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

/** Props injected into the Skills Manager main panel. */
export interface SkillsManagerPanelProps {
  readonly onSkillsChanged: () => void
}

type FilterMode = 'all' | 'enabled' | 'disabled' | 'builtin'

function sourceLabel(source: string): string {
  if (source === 'user-dsh') return '已上传'
  if (source === 'bundled') return '内置'
  if (source === 'project-dsh' || source === 'project-agents') return '项目'
  if (source === 'user-agents') return '用户目录'
  return source
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

/** Full-page panel for uploading, enabling/disabling, inspecting, and deleting skills. */
export function SkillsManagerPanel({ onSkillsChanged }: SkillsManagerPanelProps) {
  const [skills, setSkills] = useState<readonly ManagedSkillItem[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FilterMode>('all')
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | undefined>()

  const [uploadOpen, setUploadOpen] = useState(false)
  const [overwrite, setOverwrite] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | undefined>()

  const [detailSkill, setDetailSkill] = useState<ManagedSkillItem | undefined>()
  const [detailFiles, setDetailFiles] = useState<readonly string[]>([])
  const [activeFile, setActiveFile] = useState('')
  const [activeContent, setActiveContent] = useState('')
  const [detailLoading, setDetailLoading] = useState(false)

  const zipInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)

  const loadSkills = useCallback(async () => {
    setLoading(true)
    try {
      const response = await fetch('/api/skills-manager/list', { credentials: 'same-origin' })
      const data = await response.json() as { ok: boolean; skills?: ManagedSkillItem[]; error?: string }
      if (!response.ok || !data.ok) {
        setNotice({ kind: 'error', text: data.error ?? '加载技能列表失败' })
        return
      }
      setSkills(data.skills ?? [])
    } catch (error) {
      setNotice({ kind: 'error', text: `加载技能列表失败：${error instanceof Error ? error.message : String(error)}` })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSkills()
  }, [loadSkills])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return skills.filter((item) => {
      if (filter === 'enabled' && !item.enabled) return false
      if (filter === 'disabled' && item.enabled) return false
      if (filter === 'builtin' && item.manageable) return false
      if (q === '') return true
      return item.name.toLowerCase().includes(q)
        || (item.displayName?.toLowerCase().includes(q) ?? false)
        || item.description.toLowerCase().includes(q)
    })
  }, [skills, query, filter])

  const handleUploadZip = useCallback(async (file: File) => {
    setUploading(true)
    setUploadError(undefined)
    setNotice(undefined)
    try {
      const body = await file.arrayBuffer()
      const url = `/api/skills-manager/upload-zip?overwrite=${overwrite ? '1' : '0'}`
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/zip' },
        body,
      })
      const data = await response.json() as { ok: boolean; name?: string; fileCount?: number; error?: string }
      if (!response.ok || !data.ok) {
        setUploadError(data.error ?? '上传 ZIP 技能包失败')
        return
      }
      setNotice({ kind: 'success', text: `已导入技能「${data.name}」（共 ${data.fileCount ?? 1} 个文件），可在对话框中输入 /${data.name} 调用` })
      setUploadOpen(false)
      onSkillsChanged()
      await loadSkills()
    } catch (error) {
      setUploadError(`上传失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setUploading(false)
    }
  }, [overwrite, loadSkills, onSkillsChanged])

  const handleUploadFolder = useCallback(async (selectedFiles: readonly File[]) => {
    setUploading(true)
    setUploadError(undefined)
    setNotice(undefined)
    try {
      const files: Array<{ path: string; contentBase64: string }> = []
      const ignoredSegments = new Set(['.git', 'node_modules', '__pycache__', '.venv', '.DS_Store'])
      for (const file of selectedFiles) {
        const rel = (file.webkitRelativePath || file.name).replace(/\\/g, '/')
        const parts = rel.split('/').filter(Boolean)
        if (parts.some(p => ignoredSegments.has(p))) continue
        const buf = await file.arrayBuffer()
        files.push({ path: rel, contentBase64: arrayBufferToBase64(buf) })
      }
      const response = await fetch('/api/skills-manager/upload-files', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ overwrite, files }),
      })
      const data = await response.json() as { ok: boolean; name?: string; fileCount?: number; error?: string }
      if (!response.ok || !data.ok) {
        setUploadError(data.error ?? '上传技能文件夹失败')
        return
      }
      setNotice({ kind: 'success', text: `已导入技能「${data.name}」（共 ${data.fileCount ?? 1} 个文件），可在对话框中输入 /${data.name} 调用` })
      setUploadOpen(false)
      onSkillsChanged()
      await loadSkills()
    } catch (error) {
      setUploadError(`上传失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setUploading(false)
    }
  }, [overwrite, loadSkills, onSkillsChanged])

  const handleZipChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) void handleUploadZip(file)
  }

  const handleFolderChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = event.target.files
    const selected = files && files.length > 0 ? Array.from(files) : []
    event.target.value = ''
    if (selected.length > 0) void handleUploadFolder(selected)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const file = event.dataTransfer.files?.[0]
    if (file && file.name.toLowerCase().endsWith('.zip')) {
      void handleUploadZip(file)
    } else if (file) {
      setUploadError('拖拽上传仅支持 .zip 格式技能包，文件夹请点击“选择文件夹”按钮')
    }
  }

  const handleToggle = async (item: ManagedSkillItem, nextEnabled: boolean): Promise<void> => {
    setNotice(undefined)
    try {
      const response = await fetch('/api/skills-manager/toggle', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: item.name, enabled: nextEnabled }),
      })
      const data = await response.json() as { ok: boolean; error?: string }
      if (!response.ok || !data.ok) {
        setNotice({ kind: 'error', text: data.error ?? '操作失败' })
        return
      }
      setNotice({ kind: 'success', text: `已${nextEnabled ? '激活' : '禁用'}技能「${item.name}」` })
      onSkillsChanged()
      await loadSkills()
    } catch (error) {
      setNotice({ kind: 'error', text: `操作失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }

  const handleDelete = async (item: ManagedSkillItem): Promise<void> => {
    if (!window.confirm(`确定要删除技能「${item.displayName ?? item.name}」吗？此操作不可撤销。`)) return
    setNotice(undefined)
    try {
      const response = await fetch('/api/skills-manager/delete', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: item.name }),
      })
      const data = await response.json() as { ok: boolean; error?: string }
      if (!response.ok || !data.ok) {
        setNotice({ kind: 'error', text: data.error ?? '删除失败' })
        return
      }
      setNotice({ kind: 'success', text: `已删除技能「${item.name}」` })
      if (detailSkill?.name === item.name) setDetailSkill(undefined)
      onSkillsChanged()
      await loadSkills()
    } catch (error) {
      setNotice({ kind: 'error', text: `删除失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }

  const openDetail = async (item: ManagedSkillItem): Promise<void> => {
    setDetailSkill(item)
    setDetailFiles(item.files)
    setActiveFile('SKILL.md')
    setActiveContent('')
    setDetailLoading(true)
    try {
      const response = await fetch(`/api/skills-manager/detail?name=${encodeURIComponent(item.name)}`, {
        credentials: 'same-origin',
      })
      const data = await response.json() as { ok: boolean; skill?: ManagedSkillItem; content?: string; error?: string }
      if (!response.ok || !data.ok) {
        setActiveContent(data.error ?? '无法加载技能内容')
        return
      }
      setDetailFiles(data.skill?.files ?? item.files)
      const mainFile = (data.skill?.files ?? item.files).find(f => f.toLowerCase() === 'skill.md') ?? item.files[0] ?? 'SKILL.md'
      setActiveFile(mainFile)
      setActiveContent(data.content ?? '')
    } catch (error) {
      setActiveContent(`加载失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setDetailLoading(false)
    }
  }

  const selectDetailFile = async (file: string): Promise<void> => {
    if (!detailSkill) return
    setActiveFile(file)
    setDetailLoading(true)
    try {
      const response = await fetch(
        `/api/skills-manager/file?name=${encodeURIComponent(detailSkill.name)}&file=${encodeURIComponent(file)}`,
        { credentials: 'same-origin' },
      )
      const data = await response.json() as { ok: boolean; content?: string; error?: string }
      setActiveContent(data.ok ? (data.content ?? '') : (data.error ?? '读取文件失败'))
    } catch (error) {
      setActiveContent(`读取失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setDetailLoading(false)
    }
  }

  return (
    <div className={css.page}>
      <div className={css.header}>
        <div className={css.titleGroup}>
          <h1 className={css.title}>技能管理</h1>
          <p className={css.subtitle}>上传、激活/禁用、查看与删除技能；在对话输入框中输入 /技能名 即可直接调用。</p>
        </div>
        <div className={css.actions}>
          <button type="button" className={css.secondaryBtn} onClick={() => { void loadSkills() }}>
            刷新
          </button>
          <button type="button" className={css.primaryBtn} onClick={() => { setUploadError(undefined); setUploadOpen(true) }}>
            上传技能
          </button>
        </div>
      </div>

      {notice && (
        <div className={cx(css.notice, notice.kind === 'success' ? css.noticeSuccess : css.noticeError)}>
          <span>{notice.text}</span>
          <button type="button" className={css.smallBtn} onClick={() => { setNotice(undefined) }}>关闭</button>
        </div>
      )}

      <div className={css.toolbar}>
        <input
          type="search"
          className={css.searchInput}
          placeholder="搜索技能名称或描述..."
          value={query}
          onChange={(event) => { setQuery(event.target.value) }}
        />
        <div className={css.filters}>
          {([
            ['all', '全部'],
            ['enabled', '已激活'],
            ['disabled', '已禁用'],
            ['builtin', '内置 / 只读'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={cx(css.filterBtn, filter === key && css.filterBtnActive)}
              onClick={() => { setFilter(key) }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className={css.empty}>正在加载技能列表...</div>
      ) : filtered.length === 0 ? (
        <div className={css.empty}>暂无匹配的技能。点击右上角“上传技能”导入 ZIP 包或技能文件夹。</div>
      ) : (
        <div className={css.grid}>
          {filtered.map(item => (
            <div key={`${item.source}:${item.name}`} className={cx(css.card, !item.enabled && css.cardDisabled)}>
              <div className={css.cardHeader}>
                <div className={css.cardTitleWrap}>
                  <span className={css.cardName}>{item.displayName ?? item.name}</span>
                  <span className={css.cardCommand}>/{item.name}</span>
                </div>
                <div className={css.badges}>
                  <span className={cx(css.badge, item.enabled ? css.badgeEnabled : css.badgeDisabled)}>
                    {item.enabled ? '已激活' : '已禁用'}
                  </span>
                </div>
              </div>
              <p className={css.cardDesc}>{item.description}</p>
              <div className={css.badges}>
                <span className={css.badge}>{sourceLabel(item.source)}</span>
                {item.files.length > 0 && <span className={css.badge}>{item.files.length} 个文件</span>}
                {item.userInvocable && <span className={css.badge}>支持 / 调用</span>}
              </div>
              <div className={css.cardFooter}>
                <label className={css.switch} title={item.manageable ? '切换激活状态' : '内置或项目技能不支持直接启停'}>
                  <input
                    type="checkbox"
                    checked={item.enabled}
                    disabled={!item.manageable}
                    onChange={(event) => { void handleToggle(item, event.target.checked) }}
                  />
                  <span>{item.enabled ? '启用' : '禁用'}</span>
                </label>
                <div className={css.cardButtons}>
                  <button type="button" className={css.smallBtn} onClick={() => { void openDetail(item) }}>
                    查看
                  </button>
                  {item.manageable && (
                    <button type="button" className={css.dangerBtn} onClick={() => { void handleDelete(item) }}>
                      删除
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {uploadOpen && (
        <div className={css.overlay} onClick={() => { if (!uploading) setUploadOpen(false) }}>
          <div className={cx(css.modal, css.modalSmall)} onClick={(event) => { event.stopPropagation() }}>
            <div className={css.modalHeader}>
              <h2 className={css.modalTitle}>上传技能</h2>
              <button type="button" className={css.smallBtn} disabled={uploading} onClick={() => { setUploadOpen(false) }}>
                关闭
              </button>
            </div>
            <div className={css.modalBody}>
              <div
                className={css.dropZone}
                onDragOver={(event) => { event.preventDefault() }}
                onDrop={handleDrop}
              >
                <p style={{ margin: 0, fontWeight: 500 }}>拖拽 .zip 技能包到此处，或点击下方按钮选择</p>
                <p className={css.dropZoneHint}>
                  支持标准技能结构：SKILL.md（或 skill.md）+ 可选的 references / scripts / assets 等子文件夹。
                  文件顶部需包含 YAML frontmatter（name 为 kebab-case，description 必填）。
                </p>
                <div className={css.uploadButtons}>
                  <button
                    type="button"
                    className={css.primaryBtn}
                    disabled={uploading}
                    onClick={() => { zipInputRef.current?.click() }}
                  >
                    {uploading ? '正在导入...' : '选择 ZIP 包'}
                  </button>
                  <button
                    type="button"
                    className={css.secondaryBtn}
                    disabled={uploading}
                    onClick={() => { folderInputRef.current?.click() }}
                  >
                    选择文件夹
                  </button>
                </div>
                <input
                  ref={zipInputRef}
                  type="file"
                  accept=".zip,application/zip"
                  style={{ display: 'none' }}
                  onChange={handleZipChange}
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  multiple
                  // @ts-expect-error webkitdirectory is supported by Chromium/Electron
                  webkitdirectory=""
                  style={{ display: 'none' }}
                  onChange={handleFolderChange}
                />
              </div>
              {uploadError && (
                <div className={cx(css.notice, css.noticeError)}>
                  <span>{uploadError}</span>
                </div>
              )}
              <label className={css.checkboxRow}>
                <input
                  type="checkbox"
                  checked={overwrite}
                  onChange={(event) => { setOverwrite(event.target.checked) }}
                />
                <span>如果已存在同名技能，自动覆盖更新</span>
              </label>
            </div>
          </div>
        </div>
      )}

      {detailSkill && (
        <div className={css.overlay} onClick={() => { setDetailSkill(undefined) }}>
          <div className={css.modal} onClick={(event) => { event.stopPropagation() }}>
            <div className={css.modalHeader}>
              <div>
                <h2 className={css.modalTitle}>{detailSkill.displayName ?? detailSkill.name}</h2>
                <span className={css.cardCommand}>/{detailSkill.name}</span>
              </div>
              <div className={css.actions}>
                <button type="button" className={css.smallBtn} onClick={() => { setDetailSkill(undefined) }}>
                  关闭
                </button>
              </div>
            </div>
            <div className={css.modalBody}>
              <div className={css.detailLayout}>
                <div className={css.fileList}>
                  {detailFiles.map(file => (
                    <button
                      key={file}
                      type="button"
                      className={cx(css.fileItem, activeFile === file && css.fileItemActive)}
                      onClick={() => { void selectDetailFile(file) }}
                    >
                      {file}
                    </button>
                  ))}
                </div>
                <pre className={css.codeView}>{detailLoading ? '正在读取...' : activeContent}</pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
