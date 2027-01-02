/**
 * Shared types for the local zero-embedding LLM Wiki knowledge base engine.
 *
 * @module @deepseek-ai/dsh-llm-wiki/types
 */

/** One entry in the wiki file tree browser. */
export interface WikiTreeNode {
  readonly name: string
  readonly type: 'directory' | 'file'
  readonly path: string
  readonly size?: number
  readonly children?: WikiTreeNode[]
}

/** One node in the `[[wikilink]]` knowledge graph. */
export interface WikiGraphNode {
  readonly id: string
  readonly path: string
  readonly category: string
  readonly base?: string
}

/** Undirected edge connecting two wiki pages. */
export interface WikiGraphEdge {
  readonly source: string
  readonly target: string
}

/** Complete knowledge graph response. */
export interface WikiGraphPayload {
  readonly nodes: WikiGraphNode[]
  readonly edges: WikiGraphEdge[]
}

/** Summary of one registered workspace and whether its wiki skeleton exists. */
export interface WikiWorkspaceSummary {
  readonly id: string
  readonly name: string
  readonly cwd: string
  readonly wikiRoot: string
  readonly initialized: boolean
  readonly isGlobal?: boolean
}

/** Uploaded file payload accepted by `/api/llm-wiki/upload`. */
export interface WikiUploadFileInput {
  readonly name: string
  readonly kind: 'text' | 'binary'
  readonly content?: string
  readonly base64?: string
}

/** Live status of an asynchronous ingest job. */
export interface WikiIngestStatus {
  readonly jobId: string
  readonly status: 'running' | 'done' | 'error'
  readonly done: number
  readonly total: number
  readonly current: string
  readonly message: string
  readonly errors: readonly string[]
}

/** Selectable model option advertised by configured LLM providers. */
export interface WikiModelOption {
  readonly provider: string
  readonly model: string
  readonly label: string
}

/** Explicit provider + model selection used for Knowledge Base ingest/OCR. */
export interface WikiModelSelection {
  readonly provider: string
  readonly model: string
}

/** Read result returned by `/api/llm-wiki/file`. */
export type WikiReadFileResult =
  | { readonly kind: 'pdf'; readonly path: string }
  | { readonly kind: 'image'; readonly path: string; readonly mediaType: string }
  | { readonly kind: 'text'; readonly path: string; readonly text: string }
