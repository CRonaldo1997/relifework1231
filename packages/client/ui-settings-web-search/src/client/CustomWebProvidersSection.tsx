/**
 * Editor section for user-configured Tavily and Firecrawl (v2) web search/fetch providers.
 * Non-secret settings persist on `web-fetch-http.customProviders`; API keys are stored through
 * `ctx.remote.credentials` under generated reference names.
 */

import { useEffect, useState, useSyncExternalStore } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SettingsFormScope } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './CustomWebProvidersSection.module.css'

/** Supported custom provider protocol types. */
export type CustomWebProviderType = 'tavily' | 'firecrawl'

/** One stored custom web provider entry matching `web-fetch-http`'s schema. */
export interface CustomWebProviderEntry {
  id: string
  name: string
  type: CustomWebProviderType
  baseUrl: string
  apiKeyRef?: string
  enableSearch?: boolean
  enableFetch?: boolean
}

/** Shape of the `web-fetch-http` settings section consumed by this UI. */
export interface WebFetchHttpSettings {
  customProviders?: CustomWebProviderEntry[]
}

/** Minimal credentials bridge needed to check and save custom provider API keys. */
export interface CustomProviderCredentialsBridge {
  describe(refs: readonly string[]): Promise<{ ok: boolean; value?: Readonly<Record<string, { configured: boolean; writable: boolean } | undefined>> }>
  set(ref: string, value: string): Promise<unknown>
}

/** Injected face for managing custom Tavily / Firecrawl providers. */
export interface CustomWebProvidersFace {
  readonly scope: SettingsFormScope<WebFetchHttpSettings>
  readonly credentials: CustomProviderCredentialsBridge
  readonly onChanged: () => void
}

interface DraftState {
  editingId: string | undefined
  type: CustomWebProviderType
  name: string
  baseUrl: string
  apiKey: string
  enableSearch: boolean
  enableFetch: boolean
}

const DEFAULT_BASE_URLS: Record<CustomWebProviderType, string> = {
  tavily: 'https://api.tavily.com',
  firecrawl: 'https://api.firecrawl.dev',
}

function makeProviderId(type: CustomWebProviderType, name: string, existing: readonly CustomWebProviderEntry[]): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const base = slug === '' ? `${type}-custom` : `${type}-${slug}`
  const taken = new Set(existing.map(item => item.id))
  if (!taken.has(base)) return base
  let index = 2
  while (taken.has(`${base}-${index}`)) index++
  return `${base}-${index}`
}

function makeApiKeyRef(id: string): string {
  const upper = id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  return `WEB_CUSTOM_${upper}_API_KEY`
}

function emptyDraft(type: CustomWebProviderType = 'firecrawl'): DraftState {
  return {
    editingId: undefined,
    type,
    name: '',
    baseUrl: DEFAULT_BASE_URLS[type],
    apiKey: '',
    enableSearch: true,
    enableFetch: true,
  }
}

/**
 * Render the custom Tavily / Firecrawl provider list and inline add/edit form.
 * @param props - settings scope, credentials bridge, and change callback to refresh provider pickers.
 * @returns the custom providers section.
 */
export function CustomWebProvidersSection({ face }: { face: CustomWebProvidersFace }) {
  const snapshot = useSyncExternalStore(
    listener => face.scope.subscribe(listener),
    () => face.scope.getSnapshot(),
  )
  const items = snapshot.value?.customProviders ?? []
  const [configuredKeys, setConfiguredKeys] = useState<Readonly<Record<string, boolean>>>({})
  const [draft, setDraft] = useState<DraftState | undefined>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>()

  const refsKey = items.map(i => i.apiKeyRef ?? '').filter(Boolean).join('|')
  useEffect(() => {
    const refs = refsKey === '' ? [] : refsKey.split('|')
    if (refs.length === 0) {
      setConfiguredKeys({})
      return
    }
    let cancelled = false
    void face.credentials.describe(refs).then((res) => {
      if (cancelled || !res.ok || !res.value) return
      const next: Record<string, boolean> = {}
      for (const ref of refs) next[ref] = res.value[ref]?.configured ?? false
      setConfiguredKeys(next)
    })
    return () => { cancelled = true }
  }, [face.credentials, refsKey])

  const openAdd = (type: CustomWebProviderType = 'firecrawl'): void => {
    setError(undefined)
    setDraft(emptyDraft(type))
  }

  const openEdit = (entry: CustomWebProviderEntry): void => {
    setError(undefined)
    setDraft({
      editingId: entry.id,
      type: entry.type,
      name: entry.name,
      baseUrl: entry.baseUrl,
      apiKey: '',
      enableSearch: entry.enableSearch !== false,
      enableFetch: entry.enableFetch !== false,
    })
  }

  const saveDraft = async (): Promise<void> => {
    if (!draft) return
    const name = draft.name.trim()
    const baseUrl = draft.baseUrl.trim().replace(/\/+$/, '')
    if (name === '') { setError('请填写显示名称'); return }
    if (baseUrl === '' || !/^https?:\/\/\S+$/i.test(baseUrl)) { setError('请填写有效的服务地址（以 http:// 或 https:// 开头）'); return }
    if (!draft.enableSearch && !draft.enableFetch) { setError('请至少勾选「搜索」或「获取」中的一项'); return }

    setSaving(true)
    setError(undefined)
    try {
      const existing = draft.editingId === undefined ? undefined : items.find(i => i.id === draft.editingId)
      const id = existing?.id ?? makeProviderId(draft.type, name, items)
      const apiKeyRef = existing?.apiKeyRef ?? makeApiKeyRef(id)
      const trimmedKey = draft.apiKey.trim()
      if (trimmedKey !== '') {
        await face.credentials.set(apiKeyRef, trimmedKey)
      }
      const nextEntry: CustomWebProviderEntry = {
        id,
        name,
        type: draft.type,
        baseUrl,
        apiKeyRef,
        enableSearch: draft.enableSearch,
        enableFetch: draft.enableFetch,
      }
      const nextList = existing === undefined
        ? [...items, nextEntry]
        : items.map(item => item.id === existing.id ? nextEntry : item)
      const ok = await face.scope.mutate(
        [{ op: 'set', path: ['customProviders'], value: nextList }],
        snapshot.revision,
      )
      if (!ok) {
        setError('保存失败，请重试（确认配置项可写）')
        return
      }
      if (trimmedKey !== '') {
        setConfiguredKeys(prev => ({ ...prev, [apiKeyRef]: true }))
      }
      setDraft(undefined)
      face.onChanged()
    } catch (err) {
      setError(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSaving(false)
    }
  }

  const removeEntry = async (entry: CustomWebProviderEntry): Promise<void> => {
    setSaving(true)
    setError(undefined)
    try {
      const nextList = items.filter(item => item.id !== entry.id)
      const ok = await face.scope.mutate(
        [{ op: 'set', path: ['customProviders'], value: nextList }],
        snapshot.revision,
      )
      if (!ok) {
        setError('删除失败，请重试')
        return
      }
      if (draft?.editingId === entry.id) setDraft(undefined)
      face.onChanged()
    } catch (err) {
      setError(`删除失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSaving(false)
    }
  }

  if (snapshot.status === 'unavailable') {
    return (
      <section className={css.section} aria-labelledby="plugin-config-web-custom-section">
        <h4 id="plugin-config-web-custom-section" className={css.title}>自定义搜索与获取服务（Tavily / Firecrawl）</h4>
        <p className={css.hint}>当前配置表单尚未就绪（web-fetch-http 未对客户端开放配置），请重启应用后重试。</p>
      </section>
    )
  }
  const writable = snapshot.writable && !saving

  return (
    <section className={css.section} aria-labelledby="plugin-config-web-custom-section">
      <div className={css.headerRow}>
        <div>
          <h4 id="plugin-config-web-custom-section" className={css.title}>自定义搜索与获取服务（Tavily / Firecrawl）</h4>
          <p className={css.hint}>添加后将自动出现在上方「网页搜索提供方」和「网页获取提供方」下拉菜单中。API Key 安全保存在凭据存储中。</p>
        </div>
        {!draft && (
          <Button variant="outline" size="sm" disabled={!writable} onClick={() => { openAdd('firecrawl') }}>
            添加服务
          </Button>
        )}
      </div>

      {items.length > 0 && (
        <div className={css.list}>
          {items.map((item) => {
            const hasKey = item.apiKeyRef !== undefined && configuredKeys[item.apiKeyRef] === true
            return (
              <div key={item.id} className={css.item}>
                <div className={css.itemMeta}>
                  <div className={css.itemTitleRow}>
                    <span className={css.itemName}>{item.name}</span>
                    <Tag tone="neutral">{item.type === 'firecrawl' ? 'Firecrawl v2' : 'Tavily'}</Tag>
                    {item.enableSearch !== false && <Tag tone="neutral">搜索</Tag>}
                    {item.enableFetch !== false && <Tag tone="neutral">获取</Tag>}
                    <Tag tone="neutral">{hasKey ? '已配置 Key' : '未配置 Key'}</Tag>
                  </div>
                  <span className={css.itemUrl}>{item.baseUrl}</span>
                </div>
                <div className={css.itemActions}>
                  <Button variant="outline" size="sm" disabled={!writable} onClick={() => { openEdit(item) }}>编辑</Button>
                  <Button variant="outline" size="sm" disabled={!writable} onClick={() => { void removeEntry(item) }}>删除</Button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {draft && (
        <div className={css.editor}>
          <div className={css.field}>
            <label className={css.label} htmlFor="custom-web-type">协议类型</label>
            <select
              id="custom-web-type"
              className={css.input}
              value={draft.type}
              disabled={!writable || draft.editingId !== undefined}
              onChange={(event) => {
                const nextType = event.target.value === 'tavily' ? 'tavily' : 'firecrawl'
                setDraft(prev => prev === undefined ? prev : {
                  ...prev,
                  type: nextType,
                  baseUrl: prev.baseUrl === '' || prev.baseUrl === DEFAULT_BASE_URLS[prev.type]
                    ? DEFAULT_BASE_URLS[nextType]
                    : prev.baseUrl,
                })
              }}
            >
              <option value="firecrawl">Firecrawl (v2 API)</option>
              <option value="tavily">Tavily</option>
            </select>
          </div>
          <div className={css.field}>
            <label className={css.label} htmlFor="custom-web-name">名称</label>
            <input
              id="custom-web-name"
              type="text"
              className={css.input}
              placeholder={draft.type === 'firecrawl' ? '例如：公司 Firecrawl' : '例如：Tavily 搜索'}
              value={draft.name}
              disabled={!writable}
              onChange={(event) => { setDraft(prev => prev === undefined ? prev : { ...prev, name: event.target.value }) }}
            />
          </div>
          <div className={css.field}>
            <label className={css.label} htmlFor="custom-web-url">服务地址 (Base URL)</label>
            <input
              id="custom-web-url"
              type="url"
              className={css.input}
              placeholder={DEFAULT_BASE_URLS[draft.type]}
              value={draft.baseUrl}
              disabled={!writable}
              onChange={(event) => { setDraft(prev => prev === undefined ? prev : { ...prev, baseUrl: event.target.value }) }}
            />
          </div>
          <div className={css.field}>
            <label className={css.label} htmlFor="custom-web-key">
              API Key（选填，留空则{draft.editingId !== undefined ? '保持原值' : '不携带鉴权头'}）
            </label>
            <input
              id="custom-web-key"
              type="password"
              className={css.input}
              placeholder={draft.editingId !== undefined ? '留空不修改已有 Key' : '例如：fc-... 或 tvly-...'}
              value={draft.apiKey}
              disabled={!writable}
              onChange={(event) => { setDraft(prev => prev === undefined ? prev : { ...prev, apiKey: event.target.value }) }}
            />
          </div>
          <div className={css.checkboxes}>
            <label className={css.checkboxLabel}>
              <input
                type="checkbox"
                checked={draft.enableSearch}
                disabled={!writable}
                onChange={(event) => { setDraft(prev => prev === undefined ? prev : { ...prev, enableSearch: event.target.checked }) }}
              />
              <span>用于网页搜索 (Search)</span>
            </label>
            <label className={css.checkboxLabel}>
              <input
                type="checkbox"
                checked={draft.enableFetch}
                disabled={!writable}
                onChange={(event) => { setDraft(prev => prev === undefined ? prev : { ...prev, enableFetch: event.target.checked }) }}
              />
              <span>用于网页获取 (Fetch)</span>
            </label>
          </div>
          {error && <p className={css.error}>{error}</p>}
          <div className={css.editorActions}>
            <Button variant="primary" size="sm" disabled={!writable} onClick={() => { void saveDraft() }}>
              {saving ? '保存中...' : '保存'}
            </Button>
            <Button variant="outline" size="sm" disabled={saving} onClick={() => { setError(undefined); setDraft(undefined) }}>
              取消
            </Button>
          </div>
        </div>
      )}
      {!draft && error && <p className={css.error}>{error}</p>}
    </section>
  )
}
