import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { MemorySettingsLocaleKey } from './locales.ts'
import styles from './MemorySection.module.css'

type ScopeTab = 'user' | 'memory'

interface WorkspaceSummary {
  readonly key: string
  readonly cwd: string
  readonly name?: string
  readonly entries: number
  readonly chars: number
  readonly path: string
}

function workspaceDisplayName(ws: WorkspaceSummary): string {
  const title = ws.name?.trim()
  if (title !== undefined && title.length > 0) return title
  const cleaned = ws.cwd.replace(/[\\/]+$/, '')
  const segments = cleaned.split(/[\\/]/).filter(Boolean)
  return segments.at(-1) ?? ws.cwd
}

interface MemoryStatePayload {
  readonly memoryDir: string
  readonly user: {
    readonly path: string
    readonly entries: readonly string[]
    readonly chars: number
    readonly limit: number
  }
  readonly project: {
    readonly cwd: string
    readonly path: string
    readonly entries: readonly string[]
    readonly chars: number
    readonly limit: number
  } | null
  readonly workspaces: readonly WorkspaceSummary[]
  readonly mutation?: {
    readonly success: boolean
    readonly error?: string
  }
  readonly error?: string
}

/** Props injected into {@link MemorySection}. */
export interface MemorySectionProps {
  readonly t: (key: MemorySettingsLocaleKey) => string
}

const MEMORY_API_PATH = '/api/memory'

function formatUsage(template: string, chars: number, limit: number, count: number): string {
  return template
    .replace('{chars}', String(chars))
    .replace('{limit}', String(limit))
    .replace('{count}', String(count))
}

/** Settings page allowing users to view, add, edit, and delete local user & project memory. */
export function MemorySection({ t }: MemorySectionProps): JSX.Element {
  const [tab, setTab] = useState<ScopeTab>('user')
  const [data, setData] = useState<MemoryStatePayload | null>(null)
  const [selectedCwd, setSelectedCwd] = useState<string>('')
  const [customCwd, setCustomCwd] = useState<string>('')
  const [loading, setLoading] = useState<boolean>(true)
  const [saving, setSaving] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [newText, setNewText] = useState<string>('')
  const [editingIndex, setEditingIndex] = useState<number | null>(null)
  const [editingText, setEditingText] = useState<string>('')
  const loadSeqRef = useRef<number>(0)

  const loadState = useCallback(async (cwd?: string) => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const url = cwd !== undefined && cwd.trim().length > 0
        ? `${MEMORY_API_PATH}?cwd=${encodeURIComponent(cwd.trim())}`
        : MEMORY_API_PATH
      const response = await fetch(url, { credentials: 'same-origin' })
      const payload = (await response.json()) as MemoryStatePayload
      if (seq !== loadSeqRef.current) return
      if (!response.ok) {
        setError(payload.error ?? t('loadFailed'))
        return
      }
      setData(payload)
      if (payload.project !== null) {
        setSelectedCwd(payload.project.cwd)
      }
    } catch (err: unknown) {
      if (seq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : t('loadFailed'))
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false)
      }
    }
  }, [t])

  useEffect(() => {
    void loadState()
  }, [loadState])

  const mutate = useCallback(async (body: Record<string, unknown>, onSuccess?: () => void) => {
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const response = await fetch(MEMORY_API_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = (await response.json()) as MemoryStatePayload
      if (!response.ok || payload.mutation?.success === false) {
        setError(payload.mutation?.error ?? payload.error ?? t('saveFailed'))
        return
      }
      setData(payload)
      if (payload.project !== null) {
        setSelectedCwd(payload.project.cwd)
      }
      setNotice(t('savedNotice'))
      onSuccess?.()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('saveFailed'))
    } finally {
      setSaving(false)
    }
  }, [t])

  const activeScope = tab === 'user' ? data?.user : data?.project
  const entries = activeScope?.entries ?? []
  const chars = activeScope?.chars ?? 0
  const limit = activeScope?.limit ?? (tab === 'user' ? 1500 : 2500)
  const percent = limit > 0 ? Math.min(100, Math.round((chars / limit) * 100)) : 0
  const activeCwd = tab === 'memory' ? (selectedCwd || customCwd).trim() : undefined

  const handleAdd = (): void => {
    const trimmed = newText.trim()
    if (trimmed.length === 0) return
    if (tab === 'memory' && (activeCwd === undefined || activeCwd.length === 0)) {
      setError(t('workspaceEmpty'))
      return
    }
    void mutate(
      { target: tab, action: 'add', content: trimmed, ...(activeCwd === undefined ? {} : { cwd: activeCwd }) },
      () => { setNewText('') },
    )
  }

  const handleSaveEdit = (index: number): void => {
    const trimmed = editingText.trim()
    if (trimmed.length === 0) return
    const updated = entries.map((item, i) => (i === index ? trimmed : item))
    void mutate(
      { target: tab, action: 'replace-all', entries: updated, ...(activeCwd === undefined ? {} : { cwd: activeCwd }) },
      () => {
        setEditingIndex(null)
        setEditingText('')
      },
    )
  }

  const handleDelete = (entry: string): void => {
    void mutate({
      target: tab,
      action: 'remove',
      old_text: entry,
      ...(activeCwd === undefined ? {} : { cwd: activeCwd }),
    })
  }

  const handleLoadWorkspace = (): void => {
    const trimmed = customCwd.trim()
    if (trimmed.length === 0) return
    setEditingIndex(null)
    void loadState(trimmed)
  }

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <div>
          <h2 className={styles.title}>{t('title')}</h2>
          <p className={styles.subtitle}>{t('subtitle')}</p>
        </div>
        <button
          type="button"
          className={styles.button}
          disabled={loading || saving}
          onClick={() => { void loadState(tab === 'memory' ? activeCwd : selectedCwd || undefined) }}
        >
          {t('refreshButton')}
        </button>
      </div>

      <div className={styles.tabs}>
        <button
          type="button"
          className={`${styles.tab} ${tab === 'user' ? styles.tabActive : ''}`}
          onClick={() => {
            setTab('user')
            setEditingIndex(null)
            setError(null)
            setNotice(null)
          }}
        >
          {t('tabUser')}
        </button>
        <button
          type="button"
          className={`${styles.tab} ${tab === 'memory' ? styles.tabActive : ''}`}
          onClick={() => {
            setTab('memory')
            setEditingIndex(null)
            setError(null)
            setNotice(null)
          }}
        >
          {t('tabProject')}
        </button>
      </div>

      {tab === 'memory' && (
        <div className={styles.workspaceBar}>
          {data !== null && data.workspaces.length > 0 && (
            <select
              className={styles.select}
              value={selectedCwd}
              onChange={(event) => {
                const value = event.target.value
                setSelectedCwd(value)
                setCustomCwd('')
                setEditingIndex(null)
                setError(null)
                setNotice(null)
                void loadState(value)
              }}
              aria-label={t('workspaceLabel')}
            >
              {data.workspaces.map(ws => (
                <option key={ws.key} value={ws.cwd}>
                  {workspaceDisplayName(ws)} ({ws.entries})
                </option>
              ))}
            </select>
          )}
          <input
            type="text"
            className={styles.input}
            value={customCwd}
            onChange={(event) => { setCustomCwd(event.target.value) }}
            placeholder={t('workspacePlaceholder')}
          />
          <button
            type="button"
            className={styles.button}
            disabled={loading || customCwd.trim().length === 0}
            onClick={handleLoadWorkspace}
          >
            {t('workspaceLoad')}
          </button>
        </div>
      )}

      <div className={styles.metaBar}>
        <span>{formatUsage(t('usageFormat'), chars, limit, entries.length)}</span>
      </div>

      <div className={styles.progressTrack}>
        <div
          className={`${styles.progressFill} ${percent >= 85 ? styles.progressWarn : ''}`}
          style={{ width: `${percent}%` }}
        />
      </div>

      {error !== null && <div className={styles.statusError}>{error}</div>}
      {notice !== null && <div className={styles.statusOk}>{notice}</div>}

      {loading ? (
        <div className={styles.empty}>{t('loading')}</div>
      ) : tab === 'memory' && (activeCwd === undefined || activeCwd.length === 0) ? (
        <div className={styles.empty}>{t('workspaceEmpty')}</div>
      ) : entries.length === 0 ? (
        <div className={styles.empty}>{t('entriesEmpty')}</div>
      ) : (
        <div className={styles.list}>
          {entries.map((entry, index) => (
            <div key={`${index}-${entry.slice(0, 16)}`} className={styles.card}>
              {editingIndex === index ? (
                <>
                  <textarea
                    className={styles.textarea}
                    value={editingText}
                    onChange={(event) => { setEditingText(event.target.value) }}
                  />
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={styles.button}
                      disabled={saving}
                      onClick={() => {
                        setEditingIndex(null)
                        setEditingText('')
                      }}
                    >
                      {t('cancelButton')}
                    </button>
                    <button
                      type="button"
                      className={`${styles.button} ${styles.buttonPrimary}`}
                      disabled={saving || editingText.trim().length === 0}
                      onClick={() => { handleSaveEdit(index) }}
                    >
                      {t('saveButton')}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p className={styles.entryText}>{entry}</p>
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={styles.button}
                      disabled={saving}
                      onClick={() => {
                        setEditingIndex(index)
                        setEditingText(entry)
                        setError(null)
                        setNotice(null)
                      }}
                    >
                      {t('editButton')}
                    </button>
                    <button
                      type="button"
                      className={`${styles.button} ${styles.buttonDanger}`}
                      disabled={saving}
                      onClick={() => { handleDelete(entry) }}
                    >
                      {t('deleteButton')}
                    </button>
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {(tab === 'user' || (activeCwd !== undefined && activeCwd.length > 0)) && (
        <div className={styles.addBox}>
          <textarea
            className={styles.textarea}
            value={newText}
            onChange={(event) => { setNewText(event.target.value) }}
            placeholder={t('addPlaceholder')}
          />
          <div className={styles.actions}>
            <span className={styles.hint}>{t('frozenHint')}</span>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonPrimary}`}
              disabled={saving || newText.trim().length === 0}
              onClick={handleAdd}
            >
              {t('addButton')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
