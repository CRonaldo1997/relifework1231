/* oxlint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-object-as-prop, typescript/no-non-null-assertion */
/**
 * Full-page Knowledge Base (LLM Wiki) panel mounted in the left sidebar (`main`).
 * Adapted from `DSH-LLM-wiki-plugin` to DSH 0.4.1-alpha.1 + React 19 with workspace
 * dropdown selection, upload confirmation, BM25-backed chat grounding, force-directed
 * wikilink graph, lint report, and Markdown/PDF reader.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, JSX, MouseEvent, ReactNode } from 'react'
import {
  Button,
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { WikiLocaleKey } from './locales.ts'
import css from './WikiPanel.module.css'

/** Props injected into {@link WikiPanel}. */
export interface WikiPanelProps {
  readonly t: (key: WikiLocaleKey) => string
  readonly onAskAgent?: (prompt: string) => void
}

interface WorkspaceSummary {
  readonly id: string
  readonly name: string
  readonly cwd: string
  readonly wikiRoot: string
  readonly initialized: boolean
}

interface TreeNode {
  readonly name: string
  readonly type: 'directory' | 'file'
  readonly path: string
  readonly size?: number
  readonly children?: readonly TreeNode[]
}

interface GraphNode {
  readonly id: string
  readonly path: string
  readonly category: string
  readonly base?: string
}

interface GraphEdge {
  readonly source: string
  readonly target: string
}

interface IngestStatusPayload {
  readonly jobId: string
  readonly status: 'running' | 'done' | 'error'
  readonly done: number
  readonly total: number
  readonly current: string
  readonly message: string
  readonly errors: readonly string[]
}

const API_BASE = '/api/llm-wiki'
const CAT_COLOR: Readonly<Record<string, string>> = {
  entities: 'var(--dsw-alias-state-success-primary, #16a34a)',
  concepts: 'var(--dsw-alias-brand-primary, #2563eb)',
  sources: 'var(--dsw-alias-state-warn-primary, #d97706)',
}

function base64FromBytes(buf: Uint8Array): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  for (let i = 0; i < buf.length; i += 3) {
    const b0 = buf[i] ?? 0
    const b1 = buf[i + 1] ?? 0
    const b2 = buf[i + 2] ?? 0
    const n = (b0 << 16) | (b1 << 8) | b2
    out += chars.charAt((n >> 18) & 63) + chars.charAt((n >> 12) & 63)
    out += i + 1 < buf.length ? chars.charAt((n >> 6) & 63) : '='
    out += i + 2 < buf.length ? chars.charAt(n & 63) : '='
  }
  return out
}

function forceLayout(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  width: number,
  height: number,
  iterations: number,
): Record<string, { x: number; y: number }> {
  const pos: Record<string, { x: number; y: number }> = {}
  nodes.forEach((node, idx) => {
    const angle = (idx / Math.max(1, nodes.length)) * Math.PI * 2
    pos[node.id] = { x: width / 2 + Math.cos(angle) * 55, y: height / 2 + Math.sin(angle) * 55 }
  })
  for (let it = 0; it < iterations; it += 1) {
    const disp: Record<string, { x: number; y: number }> = {}
    for (const node of nodes) disp[node.id] = { x: 0, y: 0 }
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const pa = pos[nodes[i]!.id]!
        const pb = pos[nodes[j]!.id]!
        let dx = pa.x - pb.x
        let dy = pa.y - pb.y
        let d2 = dx * dx + dy * dy
        if (d2 < 1) { dx = 0.5; dy = 0.5; d2 = 0.5 }
        const d = Math.sqrt(d2)
        const f = 1100 / d2
        const fx = (dx / d) * f
        const fy = (dy / d) * f
        disp[nodes[i]!.id]!.x += fx
        disp[nodes[i]!.id]!.y += fy
        disp[nodes[j]!.id]!.x -= fx
        disp[nodes[j]!.id]!.y -= fy
      }
    }
    for (const edge of edges) {
      const a = pos[edge.source]
      const b = pos[edge.target]
      if (!a || !b) continue
      const dx = b.x - a.x
      const dy = b.y - a.y
      const d = Math.sqrt(dx * dx + dy * dy) || 1
      const f = (d - 95) * 0.03
      disp[edge.source]!.x += (dx / d) * f
      disp[edge.source]!.y += (dy / d) * f
      disp[edge.target]!.x -= (dx / d) * f
      disp[edge.target]!.y -= (dy / d) * f
    }
    for (const node of nodes) {
      const p = pos[node.id]!
      disp[node.id]!.x += (width / 2 - p.x) * 0.012
      disp[node.id]!.y += (height / 2 - p.y) * 0.012
    }
    for (const node of nodes) {
      const p = pos[node.id]!
      p.x = Math.max(24, Math.min(width - 24, p.x + disp[node.id]!.x * 0.12))
      p.y = Math.max(24, Math.min(height - 24, p.y + disp[node.id]!.y * 0.12))
    }
  }
  return pos
}

function renderInline(text: string, pageMap: Readonly<Record<string, string>>, onOpen: (n: TreeNode) => void): ReactNode[] {
  const parts: ReactNode[] = []
  const re = /(\[\[[^\]]+\]\]|\[[^\]\n]*\]\([^)\n]+\)|\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/g
  let last = 0
  let key = 0
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0
    if (idx > last) parts.push(text.slice(last, idx))
    const tok = m[0]
    if (tok.startsWith('[[')) {
      const rawTitle = tok.slice(2, -2).trim()
      const [target, alias] = rawTitle.split('|')
      const title = (target ?? '').trim()
      const label = (alias ?? title).trim()
      const path = pageMap[title] ?? pageMap[title.toLowerCase()]
      if (path !== undefined) {
        parts.push(<span key={key++} className={css.wikiLink} onClick={() => onOpen({ name: label, path, type: 'file' })}>{label}</span>)
      } else {
        parts.push(tok)
      }
    } else if (tok.startsWith('[')) {
      const mm = /^\[([^\]]*)\]\(([^)]+)\)$/.exec(tok)
      const target = mm?.[2] ?? ''
      const base = target.split('/').pop()?.replace(/\.md$/i, '').toLowerCase() ?? ''
      const resolved = pageMap[base]
      if (mm && resolved !== undefined) {
        const label = mm[1] || base
        parts.push(<span key={key++} className={css.wikiLink} onClick={() => onOpen({ name: label, path: resolved, type: 'file' })}>{label}</span>)
      } else {
        parts.push(tok)
      }
    } else if (tok.startsWith('**')) {
      parts.push(<strong key={key++}>{tok.slice(2, -2)}</strong>)
    } else if (tok.startsWith('`')) {
      parts.push(<code key={key++}>{tok.slice(1, -1)}</code>)
    } else {
      parts.push(<em key={key++}>{tok.slice(1, -1)}</em>)
    }
    last = idx + tok.length
  }
  if (last < text.length) parts.push(text.slice(last))
  return parts
}

function renderWikiMarkdown(text: string, pageMap: Readonly<Record<string, string>>, onOpen: (n: TreeNode) => void): JSX.Element {
  const lines = text.split('\n')
  const out: ReactNode[] = []
  let i = 0
  let key = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (line.trim() === '') { i += 1; continue }
    if (/^#{1,6}\s/.test(line)) {
      const level = line.match(/^#+/)![0].length
      const content = line.replace(/^#+\s*/, '')
      if (level === 1) out.push(<h1 key={key++}>{renderInline(content, pageMap, onOpen)}</h1>)
      else if (level === 2) out.push(<h2 key={key++}>{renderInline(content, pageMap, onOpen)}</h2>)
      else out.push(<h3 key={key++}>{renderInline(content, pageMap, onOpen)}</h3>)
      i += 1
      continue
    }
    if (/^[-*]\s+/.test(line)) {
      const items: ReactNode[] = []
      while (i < lines.length && /^[-*]\s+/.test(lines[i]!)) {
        items.push(<li key={key++}>{renderInline(lines[i]!.replace(/^[-*]\s+/, ''), pageMap, onOpen)}</li>)
        i += 1
      }
      out.push(<ul key={key++}>{items}</ul>)
      continue
    }
    if (/^```/.test(line)) {
      i += 1
      const codeLines: string[] = []
      while (i < lines.length && !/^```/.test(lines[i]!)) {
        codeLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1
      out.push(<pre key={key++}><code>{codeLines.join('\n')}</code></pre>)
      continue
    }
    out.push(<p key={key++}>{renderInline(line, pageMap, onOpen)}</p>)
    i += 1
  }
  return <>{out}</>
}

function TreeDir({ node, depth, activePath, onOpen, onContext }: {
  node: TreeNode
  depth: number
  activePath: string | undefined
  onOpen: (n: TreeNode) => void
  onContext: (n: TreeNode, e: MouseEvent) => void
}): JSX.Element {
  const [open, setOpen] = useState(depth < 2)
  return (
    <div>
      <div
        className={css.row}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => setOpen(v => !v)}
        onContextMenu={e => onContext(node, e)}
      >
        <span className={`${css.chevron} ${open ? css.chevronOpen : ''}`}>
          <IconChevronRightOutlineRegular size={12} />
        </span>
        <span className={css.nodeIcon}>
          {open ? <IconFolderOpenOutlineRegular size={14} /> : <IconFolderCloseRegular size={14} />}
        </span>
        <span className={css.label}>{node.name}</span>
      </div>
      {open && (node.children ?? []).map(child => (
        child.type === 'directory'
          ? <TreeDir key={child.path} node={child} depth={depth + 1} activePath={activePath} onOpen={onOpen} onContext={onContext} />
          : (
            <div
              key={child.path}
              className={`${css.row} ${activePath === child.path ? css.rowActive : ''}`}
              style={{ paddingLeft: 8 + (depth + 1) * 14 + 18 }}
              onClick={() => onOpen(child)}
              onContextMenu={e => onContext(child, e)}
            >
              <span className={css.label}>{child.name}</span>
            </div>
          )
      ))}
    </div>
  )
}

function GraphView({ graph, onOpen, emptyText, hintText }: {
  graph: { nodes: readonly GraphNode[]; edges: readonly GraphEdge[] } | null
  onOpen: (n: TreeNode) => void
  emptyText: string
  hintText: string
}): JSX.Element {
  const [pos, setPos] = useState<Record<string, { x: number; y: number }> | null>(null)
  const [tf, setTf] = useState({ scale: 1, tx: 0, ty: 0 })
  const [hover, setHover] = useState<string | null>(null)
  const dragRef = useRef<{ sx: number; sy: number; tx: number; ty: number } | null>(null)

  useEffect(() => {
    if (graph && graph.nodes.length > 0) {
      setPos(forceLayout(graph.nodes, graph.edges, 420, 380, 220))
    } else {
      setPos(null)
    }
  }, [graph])

  if (!graph || graph.nodes.length === 0) {
    return <div className={css.empty}>{emptyText}</div>
  }
  if (!pos) {
    return <div className={css.empty}>...</div>
  }

  const zoomTo = (next: number): void => {
    setTf(prev => ({ ...prev, scale: Math.max(0.3, Math.min(5, next)) }))
  }
  const onMove = (e: MouseEvent<SVGSVGElement>): void => {
    const d = dragRef.current
    if (!d) return
    setTf(prev => ({ ...prev, tx: d.tx + (e.clientX - d.sx), ty: d.ty + (e.clientY - d.sy) }))
  }

  const svgStyle: CSSProperties = { cursor: dragRef.current ? 'grabbing' : 'grab' }

  return (
    <div className={css.graphWrap}>
      <div className={css.graphTools}>
        <Button variant="ghost" size="sm" onClick={() => zoomTo(tf.scale * 1.25)}><IconPlusOutlineRegular size={14} /></Button>
        <Button variant="ghost" size="sm" onClick={() => setTf({ scale: 1, tx: 0, ty: 0 })}><IconRefreshOutlineRegular size={14} /></Button>
      </div>
      <svg
        className={css.graph}
        viewBox="0 0 420 380"
        style={svgStyle}
        onWheel={(e) => { e.preventDefault(); zoomTo(tf.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15)) }}
        onMouseMove={onMove}
        onMouseUp={() => { dragRef.current = null }}
        onMouseLeave={() => { dragRef.current = null }}
      >
        <rect
          width={420}
          height={380}
          fill="transparent"
          onMouseDown={(e) => { dragRef.current = { sx: e.clientX, sy: e.clientY, tx: tf.tx, ty: tf.ty } }}
        />
        <g transform={`translate(${String(tf.tx)},${String(tf.ty)}) scale(${String(tf.scale)})`}>
          {graph.edges.map((edge, idx) => {
            const a = pos[edge.source]
            const b = pos[edge.target]
            if (!a || !b) return null
            const active = hover === edge.source || hover === edge.target
            return (
              <line
                key={idx}
                x1={a.x}
                y1={a.y}
                x2={b.x}
                y2={b.y}
                stroke={active ? 'var(--dsw-alias-brand-primary, #2563eb)' : 'var(--dsw-alias-border-l2, rgba(127,127,127,0.35))'}
                strokeWidth={active ? 1.8 : 1}
              />
            )
          })}
          {graph.nodes.map((node) => {
            const p = pos[node.id]
            if (!p) return null
            const deg = graph.edges.filter(e => e.source === node.id || e.target === node.id).length
            const radius = 5 + Math.min(8, deg)
            return (
              <g
                key={node.id}
                style={{ cursor: 'pointer' }}
                onMouseEnter={() => setHover(node.id)}
                onMouseLeave={() => setHover(null)}
                onClick={() => onOpen({ name: node.id, path: node.path, type: 'file' })}
              >
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={radius}
                  fill={CAT_COLOR[node.category] ?? 'var(--dsw-alias-label-tertiary, #6b7280)'}
                  opacity={hover !== null && hover !== node.id ? 0.25 : 0.92}
                />
                <text
                  x={p.x}
                  y={p.y + radius + 12}
                  textAnchor="middle"
                  fontSize={10}
                  fill="currentColor"
                >
                  {node.id.length > 10 ? `${node.id.slice(0, 10)}…` : node.id}
                </text>
              </g>
            )
          })}
        </g>
      </svg>
      <div className={css.graphHint}>{hintText}</div>
    </div>
  )
}

function rawRelativePath(wikiRoot: string, filePath: string): string | null {
  const normRoot = wikiRoot.replace(/\\/g, '/').replace(/\/+$/, '')
  const normFile = filePath.replace(/\\/g, '/')
  const prefix = `${normRoot}/raw/`
  if (normFile.startsWith(prefix) || normFile.toLowerCase().startsWith(prefix.toLowerCase())) {
    return normFile.slice(normRoot.length + 1)
  }
  return null
}

/**
 * Render the left-sidebar Knowledge Base (LLM Wiki) page.
 * @param props - localized dictionary binding.
 * @returns full-height knowledge base panel element.
 */
export function WikiPanel({ t, onAskAgent }: WikiPanelProps): JSX.Element {
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceSummary[]>([])
  const [selectedId, setSelectedId] = useState<string>('')
  const [tree, setTree] = useState<readonly TreeNode[]>([])
  const [graph, setGraph] = useState<{ nodes: readonly GraphNode[]; edges: readonly GraphEdge[] } | null>(null)
  const [pageMap, setPageMap] = useState<Record<string, string>>({})
  const [mode, setMode] = useState<'tree' | 'graph'>('tree')
  const [view, setView] = useState<{ name: string; kind?: 'text' | 'pdf' | 'image' | 'lint'; path?: string; text?: string; loading?: boolean; error?: string } | null>(null)
  const [models, setModels] = useState<readonly { provider: string; model: string; label: string }[]>([])
  const [selectedModelKey, setSelectedModelKey] = useState<string>('')
  const [defaultModelLabel, setDefaultModelLabel] = useState<string>('')
  const [pathDraft, setPathDraft] = useState<string>('')
  const [pendingFiles, setPendingFiles] = useState<File[]>([])
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [existsOpen, setExistsOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [ingesting, setIngesting] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number; current: string } | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; node: TreeNode } | null>(null)
  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const unmountedRef = useRef(false)
  const viewRequestId = useRef(0)

  const selectedWorkspace = workspaces.find(ws => ws.id === selectedId) ?? workspaces[0]

  const loadGraphAndMap = useCallback(async (wikiRoot: string) => {
    const res = await fetch(`${API_BASE}/graph?root=${encodeURIComponent(wikiRoot)}`, { credentials: 'same-origin' })
      .catch((_fetchErr: unknown) => null)
    if (!res || !res.ok || unmountedRef.current) return
    const payload = (await res.json().catch((_jsonErr: unknown) => null)) as { nodes?: GraphNode[]; edges?: GraphEdge[] } | null
    if (!payload || unmountedRef.current) return
    const nodes = Array.isArray(payload.nodes) ? payload.nodes : []
    const edges = Array.isArray(payload.edges) ? payload.edges : []
    setGraph({ nodes, edges })
    const map: Record<string, string> = {}
    for (const n of nodes) {
      if (map[n.id] === undefined) map[n.id] = n.path
      const lower = n.id.toLowerCase()
      if (map[lower] === undefined) map[lower] = n.path
      if (n.base && map[n.base] === undefined) map[n.base] = n.path
    }
    setPageMap(map)
  }, [])

  const loadTree = useCallback(async (wikiRoot: string) => {
    try {
      const res = await fetch(`${API_BASE}/tree?root=${encodeURIComponent(wikiRoot)}`, { credentials: 'same-origin' })
      const payload = (await res.json()) as { tree?: TreeNode[]; error?: string }
      if (!res.ok) {
        setError(payload.error ?? '读取目录失败')
        return
      }
      setTree(Array.isArray(payload.tree) ? payload.tree : [])
      setError(null)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
    void loadGraphAndMap(wikiRoot)
  }, [loadGraphAndMap])

  const loadWorkspaces = useCallback(async (preferId?: string) => {
    try {
      const res = await fetch(`${API_BASE}/workspaces`, { credentials: 'same-origin' })
      const payload = (await res.json()) as { workspaces?: WorkspaceSummary[]; error?: string }
      if (!res.ok) {
        setError(payload.error ?? '加载工作区失败')
        return
      }
      const list = Array.isArray(payload.workspaces) ? payload.workspaces : []
      setWorkspaces(list)
      const target = list.find(ws => ws.id === (preferId ?? selectedId)) ?? list[0]
      if (target !== undefined) {
        setSelectedId(target.id)
        setPathDraft(target.wikiRoot)
        if (target.initialized && target.wikiRoot.trim().length > 0) {
          void loadTree(target.wikiRoot)
        } else {
          setTree([])
          setGraph(null)
          setPageMap({})
        }
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [loadTree, selectedId])

  const loadModels = useCallback(async () => {
    const res = await fetch(`${API_BASE}/models`, { credentials: 'same-origin' })
      .catch((_fetchErr: unknown) => null)
    if (!res || !res.ok) return
    const payload = (await res.json().catch((_jsonErr: unknown) => null)) as {
      models?: Array<{ provider: string; model: string; label: string }>
      selected?: { provider: string; model: string } | null
      defaultModel?: { provider: string; model: string } | null
    } | null
    if (!payload) return
    setModels(Array.isArray(payload.models) ? payload.models : [])
    setSelectedModelKey(
      payload.selected ? `${payload.selected.provider}::${payload.selected.model}` : '',
    )
    setDefaultModelLabel(
      payload.defaultModel ? payload.defaultModel.model : '',
    )
  }, [])

  const handleSelectModel = (key: string): void => {
    setSelectedModelKey(key)
    const sep = key.indexOf('::')
    const provider = sep >= 0 ? key.slice(0, sep) : ''
    const model = sep >= 0 ? key.slice(sep + 2) : ''
    void fetch(`${API_BASE}/model`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, model }),
    })
  }

  useEffect(() => {
    unmountedRef.current = false
    void loadWorkspaces()
    void loadModels()
    return () => {
      unmountedRef.current = true
      if (pollTimer.current !== undefined) clearTimeout(pollTimer.current)
    }
  }, [])

  const stopIngestPolling = (): void => {
    if (pollTimer.current !== undefined) {
      clearTimeout(pollTimer.current)
      pollTimer.current = undefined
    }
    setIngesting(false)
    setProgress(null)
  }

  const handlePickFolder = async (): Promise<void> => {
    setError(null)
    setStatus(null)
    try {
      const res = await fetch(`${API_BASE}/pick-root`, {
        method: 'POST',
        credentials: 'same-origin',
      })
      const payload = (await res.json()) as { path?: string | null; error?: string }
      if (!res.ok) {
        setError(payload.error ?? '选择目录失败')
        return
      }
      if (payload.path) {
        stopIngestPolling()
        setPathDraft(payload.path)
        setView(null)
        await loadWorkspaces('__global__')
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleApplyPath = async (): Promise<void> => {
    const trimmed = pathDraft.trim()
    if (trimmed.length === 0) return
    setError(null)
    setStatus(null)
    try {
      const res = await fetch(`${API_BASE}/root`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: trimmed }),
      })
      const payload = (await res.json()) as { root?: string; error?: string }
      if (!res.ok) {
        setError(payload.error ?? '切换目录失败')
        return
      }
      stopIngestPolling()
      setView(null)
      await loadWorkspaces('__global__')
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCreateWiki = async (): Promise<void> => {
    if (!selectedWorkspace) return
    const draftRoot = pathDraft.trim()
    let targetRoot = draftRoot.length > 0 ? draftRoot : selectedWorkspace.wikiRoot.trim()
    if (targetRoot.length === 0) return
    setError(null)
    setStatus(null)
    try {
      if (draftRoot.length > 0 && draftRoot !== selectedWorkspace.wikiRoot) {
        const rootRes = await fetch(`${API_BASE}/root`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ root: draftRoot }),
        })
        const rootPayload = (await rootRes.json()) as { root?: string; error?: string }
        if (!rootRes.ok) {
          setError(rootPayload.error ?? '切换目录失败')
          return
        }
        if (rootPayload.root) targetRoot = rootPayload.root
      }
      const res = await fetch(`${API_BASE}/create`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          wikiRoot: targetRoot,
        }),
      })
      const payload = (await res.json()) as { exists?: boolean; root?: string; error?: string }
      if (!res.ok) {
        setError(payload.error ?? '建库失败')
        return
      }
      if (payload.exists) setExistsOpen(true)
      else setStatus(t('statusReady'))
      await loadWorkspaces(selectedWorkspace.id)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const runIngest = async (wikiRoot: string): Promise<void> => {
    setIngesting(true)
    setError(null)
    setStatus(null)
    try {
      const res = await fetch(`${API_BASE}/ingest/start`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: wikiRoot }),
      })
      const payload = (await res.json()) as { jobId?: string | null; total?: number; message?: string; error?: string }
      if (!res.ok) {
        setIngesting(false)
        setError(payload.error ?? '启动摄取失败')
        return
      }
      if (!payload.jobId) {
        setIngesting(false)
        setStatus(payload.message ?? '没有待摄取的新文件')
        return
      }
      const jobId = payload.jobId
      setProgress({ done: 0, total: payload.total ?? 0, current: t('loading') })

      const poll = async (): Promise<void> => {
        if (unmountedRef.current) return
        try {
          const stRes = await fetch(`${API_BASE}/ingest/status?jobId=${encodeURIComponent(jobId)}`, { credentials: 'same-origin' })
          if (unmountedRef.current) return
          const st = (await stRes.json()) as IngestStatusPayload & { error?: string }
          if (unmountedRef.current) return
          if (!stRes.ok) {
            setIngesting(false)
            setError(st.error ?? '查询进度失败')
            return
          }
          setProgress({ done: st.done, total: st.total, current: st.current })
          if (st.status === 'done' || st.status === 'error') {
            setIngesting(false)
            if (st.status === 'done') {
              setStatus(st.message)
              if (st.errors.length > 0) setError(`失败项：${st.errors.join('；')}`)
              void loadTree(wikiRoot)
            } else {
              setError(st.message)
            }
            return
          }
          pollTimer.current = setTimeout(() => { void poll() }, 800)
        } catch (err: unknown) {
          if (unmountedRef.current) return
          setIngesting(false)
          setError(err instanceof Error ? err.message : String(err))
        }
      }
      void poll()
    } catch (err: unknown) {
      setIngesting(false)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleConfirmUpload = async (): Promise<void> => {
    if (!selectedWorkspace || !selectedWorkspace.initialized || pendingFiles.length === 0) return
    setUploading(true)
    setError(null)
    try {
      const files = await Promise.all(pendingFiles.map(async (file) => {
        // Always upload raw bytes; the Host decodes text (UTF-8 or GB18030) so Chinese CSV/TXT never garble.
        const bytes = new Uint8Array(await file.arrayBuffer())
        return { name: file.name, kind: 'binary', base64: base64FromBytes(bytes) }
      }))
      const res = await fetch(`${API_BASE}/upload`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: selectedWorkspace.wikiRoot, files }),
      })
      const payload = (await res.json()) as { error?: string }
      if (!res.ok) {
        setUploading(false)
        setError(payload.error ?? '上传失败')
        return
      }
      setConfirmOpen(false)
      setPendingFiles([])
      setUploading(false)
      await loadTree(selectedWorkspace.wikiRoot)
      await runIngest(selectedWorkspace.wikiRoot)
    } catch (err: unknown) {
      setUploading(false)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleOpenFile = async (node: TreeNode): Promise<void> => {
    if (!selectedWorkspace) return
    const reqId = ++viewRequestId.current
    setView({ name: node.name, path: node.path, loading: true })
    try {
      const url = `${API_BASE}/file?root=${encodeURIComponent(selectedWorkspace.wikiRoot)}&path=${encodeURIComponent(node.path)}`
      const res = await fetch(url, { credentials: 'same-origin' })
      const payload = (await res.json()) as { kind?: 'pdf' | 'image' | 'text'; text?: string; error?: string }
      if (reqId !== viewRequestId.current || unmountedRef.current) return
      if (!res.ok) {
        setView({ name: node.name, path: node.path, error: payload.error ?? '读取失败' })
        return
      }
      setView({
        name: node.name,
        path: node.path,
        ...(payload.kind === undefined ? {} : { kind: payload.kind }),
        ...(payload.text === undefined ? {} : { text: payload.text }),
      })
    } catch (err: unknown) {
      if (reqId !== viewRequestId.current || unmountedRef.current) return
      setView({ name: node.name, path: node.path, error: err instanceof Error ? err.message : String(err) })
    }
  }

  const handleLint = async (): Promise<void> => {
    if (!selectedWorkspace || !selectedWorkspace.initialized) return
    const reqId = ++viewRequestId.current
    setView({ name: t('lintTitle'), loading: true })
    try {
      const res = await fetch(`${API_BASE}/lint?root=${encodeURIComponent(selectedWorkspace.wikiRoot)}`, { credentials: 'same-origin' })
      const payload = (await res.json()) as { report?: string; error?: string }
      if (reqId !== viewRequestId.current || unmountedRef.current) return
      if (!res.ok) {
        setView({ name: t('lintTitle'), error: payload.error ?? '自检失败' })
        return
      }
      setView({ name: t('lintTitle'), kind: 'lint', text: payload.report ?? '' })
    } catch (err: unknown) {
      if (reqId !== viewRequestId.current || unmountedRef.current) return
      setView({ name: t('lintTitle'), error: err instanceof Error ? err.message : String(err) })
    }
  }

  const handleOsAction = async (node: TreeNode, action: 'default' | 'reveal'): Promise<void> => {
    setCtxMenu(null)
    if (!selectedWorkspace) return
    try {
      const res = await fetch(`${API_BASE}/open`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: selectedWorkspace.wikiRoot, path: node.path, action }),
      })
      if (!res.ok) {
        const payload = (await res.json()) as { error?: string }
        setError(payload.error ?? '打开失败')
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDeleteViaAgent = (node: TreeNode): void => {
    setCtxMenu(null)
    if (!selectedWorkspace || !onAskAgent) return
    const relPath = rawRelativePath(selectedWorkspace.wikiRoot, node.path)
    if (relPath === null) return
    const prompt = [
      `请从共享知识库（目录：${selectedWorkspace.wikiRoot}）中删除 \`${relPath}\`，并同步清理相关知识：`,
      `1. 删除源文件 \`${relPath}\`；`,
      '2. 移除 `raw/.ingested.json` 中对应的记录；',
      '3. 删除 `wiki/sources/` 中仅来源于该文档的摘要页，清理 `wiki/entities/` 与 `wiki/concepts/` 中源自该文档的段落；',
      '4. 重建 `index.md`，在 `log.md` 追加一条 delete 记录，并检查是否还有失效的 `[[双链]]`。',
    ].join('\n')
    onAskAgent(prompt)
  }

  const isMd = view?.path !== undefined && /\.(md|markdown)$/i.test(view.path)

  return (
    <div className={css.root}>
      <div className={css.header}>
        <div>
          <h2 className={css.title}>{t('title')}</h2>
          <p className={css.subtitle}>{t('subtitle')}</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => { void loadWorkspaces(selectedId); void loadModels() }}>
          <IconRefreshOutlineRegular size={14} />
          {t('refresh')}
        </Button>
      </div>

      <div className={css.pathBar}>
        <span className={css.pathLabel}>{t('pathLabel')}</span>
        <input
          className={css.pathInput}
          type="text"
          value={pathDraft}
          placeholder={t('pathPlaceholder')}
          onChange={e => setPathDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleApplyPath()
          }}
        />
        <Button variant="outline" size="sm" onClick={() => { void handlePickFolder() }}>
          {t('pickFolder')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={pathDraft.trim().length === 0 || pathDraft.trim() === selectedWorkspace?.wikiRoot}
          onClick={() => { void handleApplyPath() }}
        >
          {t('applyPath')}
        </Button>
        <span className={css.accessBadge}>{t('fullAccessBadge')}</span>
      </div>

      <div className={css.toolbar}>
        <Button
          variant={selectedWorkspace?.initialized ? 'outline' : 'primary'}
          size="sm"
          disabled={!selectedWorkspace || (pathDraft.trim().length === 0 && selectedWorkspace.wikiRoot.trim().length === 0)}
          onClick={() => { void handleCreateWiki() }}
        >
          <IconPlusOutlineRegular size={14} />
          {t('createWiki')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={!selectedWorkspace?.initialized || ingesting}
          onClick={() => { if (selectedWorkspace) void runIngest(selectedWorkspace.wikiRoot) }}
        >
          <IconRefreshOutlineRegular size={14} />
          {ingesting ? t('ingesting') : t('ingest')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={!selectedWorkspace?.initialized}
          onClick={() => { void handleLint() }}
        >
          <IconCheckOutlineRegular size={14} />
          {t('lint')}
        </Button>
        <div className={css.modelRow}>
          <select
            className={css.select}
            aria-label={t('modelLabel')}
            value={selectedModelKey}
            onChange={e => handleSelectModel(e.target.value)}
          >
            <option value="">
              {defaultModelLabel ? `${t('modelDefault')} (${defaultModelLabel})` : t('modelDefault')}
            </option>
            {models.map((m) => {
              const key = `${m.provider}::${m.model}`
              return <option key={key} value={key}>{m.label}</option>
            })}
          </select>
          <span className={css.modelHint}>{t('modelMultimodalHint')}</span>
        </div>
      </div>

      {selectedWorkspace?.initialized && (
        <div className={css.uploadBar}>
          <label
            className={css.drop}
            onDragOver={e => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              const dropped = Array.from(e.dataTransfer.files)
              if (dropped.length > 0) setPendingFiles(prev => [...prev, ...dropped])
            }}
          >
            <input
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => {
                const picked = e.target.files ? Array.from(e.target.files) : []
                if (picked.length > 0) setPendingFiles(prev => [...prev, ...picked])
                e.target.value = ''
              }}
            />
            {pendingFiles.length > 0
              ? t('selectedFormat').replace('{count}', String(pendingFiles.length))
              : t('dropHint')}
          </label>
          <Button
            variant="primary"
            size="sm"
            disabled={pendingFiles.length === 0 || ingesting}
            onClick={() => setConfirmOpen(true)}
          >
            {t('upload')}{pendingFiles.length > 0 ? ` (${String(pendingFiles.length)})` : ''}
          </Button>
        </div>
      )}

      {selectedWorkspace?.initialized && pendingFiles.length > 0 && (
        <div className={css.pendingList}>
          {pendingFiles.map((file, i) => (
            <span key={`${file.name}-${String(file.size)}-${String(i)}`} className={css.pendingChip}>
              <span>{file.name} · {(file.size / 1024).toFixed(1)} KB</span>
              <button
                type="button"
                className={css.pendingRemove}
                aria-label={`${t('cancel')} ${file.name}`}
                onClick={() => setPendingFiles(prev => prev.filter((_, idx) => idx !== i))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {ingesting && progress && (
        <div className={css.progress}>
          <div className={css.progressBar}>
            <div
              className={css.progressFill}
              style={{ width: `${String(progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0)}%` }}
            />
          </div>
          <span className={css.progressText}>
            {`${String(progress.done)}/${String(progress.total)}${progress.current ? ` · ${progress.current}` : ''}`}
          </span>
        </div>
      )}

      {status !== null && <div className={css.statusOk}>{status}</div>}
      {error !== null && <div className={css.statusError} role="alert">{error}</div>}

      {workspaces.length === 0 ? (
        <div className={css.emptyBox}>{t('workspaceEmpty')}</div>
      ) : !selectedWorkspace?.initialized ? (
        <div className={css.emptyBox}>{t('notInitialized')}</div>
      ) : (
        <div className={css.body}>
          <div className={css.leftPane}>
            <div className={css.tabs}>
              <button
                type="button"
                className={`${css.tab} ${mode === 'tree' ? css.tabActive : ''}`}
                onClick={() => setMode('tree')}
              >
                {t('tabTree')}
              </button>
              <button
                type="button"
                className={`${css.tab} ${mode === 'graph' ? css.tabActive : ''}`}
                onClick={() => {
                  setMode('graph')
                  void loadGraphAndMap(selectedWorkspace.wikiRoot)
                }}
              >
                {t('tabGraph')}
              </button>
            </div>
            {mode === 'tree' ? (
              <div className={css.tree}>
                {tree.map(node => (
                  node.type === 'directory'
                    ? (
                      <TreeDir
                        key={node.path}
                        node={node}
                        depth={0}
                        activePath={view?.path}
                        onOpen={(n) => { void handleOpenFile(n) }}
                        onContext={(n, e) => { e.preventDefault(); setCtxMenu({ x: e.clientX, y: e.clientY, node: n }) }}
                      />
                    )
                    : (
                      <div
                        key={node.path}
                        className={`${css.row} ${view?.path === node.path ? css.rowActive : ''}`}
                        style={{ paddingLeft: 26 }}
                        onClick={() => { void handleOpenFile(node) }}
                        onContextMenu={(e) => { e.preventDefault(); setCtxMenu({ x: e.clientX, y: e.clientY, node }) }}
                      >
                        <span className={css.label}>{node.name}</span>
                      </div>
                    )
                ))}
              </div>
            ) : (
              <GraphView
                graph={graph}
                onOpen={(n) => { void handleOpenFile(n) }}
                emptyText={t('graphEmpty')}
                hintText={t('graphHint')}
              />
            )}
          </div>

          <div className={css.rightPane}>
            {view === null ? (
              <div className={css.empty}>{t('viewerEmpty')}</div>
            ) : view.loading ? (
              <div className={css.empty}>{t('loading')}</div>
            ) : view.error !== undefined ? (
              <div className={css.empty}><span className={css.statusError}>{view.error}</span></div>
            ) : view.kind === 'pdf' && view.path !== undefined ? (
              <iframe
                title={view.name}
                className={css.pdfFrame}
                src={`${API_BASE}/file?root=${encodeURIComponent(selectedWorkspace.wikiRoot)}&path=${encodeURIComponent(view.path)}&raw=1`}
              />
            ) : view.kind === 'image' && view.path !== undefined ? (
              <>
                <div className={css.viewerHeader}>{view.name}</div>
                <img
                  alt={view.name}
                  className={css.imageViewer}
                  src={`${API_BASE}/file?root=${encodeURIComponent(selectedWorkspace.wikiRoot)}&path=${encodeURIComponent(view.path)}&raw=1`}
                />
              </>
            ) : view.kind === 'lint' ? (
              <>
                <div className={css.viewerHeader}>{view.name}</div>
                <div className={css.viewerBody} style={{ whiteSpace: 'pre-wrap' }}>{view.text}</div>
              </>
            ) : (
              <>
                <div className={css.viewerHeader}>{view.name}</div>
                <div className={css.viewerBody}>
                  {isMd
                    ? renderWikiMarkdown(view.text ?? '', pageMap, (n) => { void handleOpenFile(n) })
                    : <pre>{view.text}</pre>}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <Modal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        closeLabel={t('close')}
        title={t('confirmUploadTitle').replace('{count}', String(pendingFiles.length))}
        footer={(
          <>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>{t('cancel')}</Button>
            <Button variant="primary" disabled={uploading || pendingFiles.length === 0} onClick={() => { void handleConfirmUpload() }}>
              {uploading ? t('uploading') : t('confirmUploadSubmit')}
            </Button>
          </>
        )}
      >
        <ul className={css.modalList}>
          {pendingFiles.map((file, i) => (
            <li key={`${file.name}-${String(file.size)}-${String(i)}`} className={css.modalListRow}>
              <span>{file.name} · {(file.size / 1024).toFixed(1)} KB</span>
              <button
                type="button"
                className={css.pendingRemove}
                aria-label={`${t('cancel')} ${file.name}`}
                onClick={() => {
                  setPendingFiles((prev) => {
                    const next = prev.filter((_, idx) => idx !== i)
                    if (next.length === 0) setConfirmOpen(false)
                    return next
                  })
                }}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      </Modal>

      <Modal
        open={existsOpen}
        onClose={() => setExistsOpen(false)}
        closeLabel={t('close')}
        title={t('existsTitle')}
        footer={<Button variant="primary" onClick={() => setExistsOpen(false)}>{t('confirm')}</Button>}
      >
        <div>{t('existsBody')}</div>
      </Modal>

      {ctxMenu !== null && (
        <div>
          <div className={css.ctxBackdrop} onMouseDown={() => setCtxMenu(null)} />
          <div
            className={css.ctxMenu}
            style={{
              left: typeof window !== 'undefined' ? Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 180)) : ctxMenu.x,
              top: typeof window !== 'undefined' ? Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 130)) : ctxMenu.y,
            }}
          >
            {ctxMenu.node.type === 'file' && (
              <div className={css.row} onClick={() => { void handleOsAction(ctxMenu.node, 'default') }}>
                {t('openDefault')}
              </div>
            )}
            <div className={css.row} onClick={() => { void handleOsAction(ctxMenu.node, 'reveal') }}>
              {t('revealFolder')}
            </div>
            {ctxMenu.node.type === 'file'
              && selectedWorkspace !== undefined
              && rawRelativePath(selectedWorkspace.wikiRoot, ctxMenu.node.path) !== null && (
              <div
                className={css.row}
                style={{ color: 'var(--dsw-alias-state-error-primary, #dc2626)' }}
                onClick={() => { handleDeleteViaAgent(ctxMenu.node) }}
              >
                {t('deleteRaw')}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
