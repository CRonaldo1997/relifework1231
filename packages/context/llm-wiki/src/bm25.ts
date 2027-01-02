/**
 * Zero-dependency BM25 ranking over markdown wiki pages (adapted from dsh-plugin-wiki-tools).
 * Latin text tokenizes on word boundaries; CJK runs tokenize into character unigrams
 * and bigrams so Chinese queries rank accurately without an external segmenter.
 *
 * @module @deepseek-ai/dsh-llm-wiki/bm25
 */

const K1 = 1.2
const B = 0.75

/** Built inverted index used by {@link rank}. */
export interface Bm25Index {
  readonly termFreqs: Map<string, Map<string, number>>
  readonly lengths: Map<string, number>
  readonly docFreq: Map<string, number>
  readonly avgLength: number
  readonly total: number
}

/**
 * Tokenize text into ranking terms: lowercased latin/digit tokens and CJK unigrams + bigrams.
 * @param text - raw document or query text.
 * @returns ordered array of tokens.
 */
export function tokenize(text: string): string[] {
  const terms: string[] = []
  let buffer = ''
  const flush = (): void => {
    if (buffer.length > 0) {
      terms.push(buffer.toLowerCase())
      buffer = ''
    }
  }
  for (let index = 0; index < text.length; index += 1) {
    const ch = text.charAt(index)
    const code = ch.charCodeAt(0)
    const isLatin = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39)
    const isCjk = code >= 0x4e00 && code <= 0x9fff
    if (isLatin) {
      buffer += ch
    } else if (isCjk) {
      flush()
      terms.push(ch)
      const prev = index > 0 ? text[index - 1] : undefined
      if (prev !== undefined) {
        const prevCode = prev.charCodeAt(0)
        if (prevCode >= 0x4e00 && prevCode <= 0x9fff) {
          terms.push(prev + ch)
        }
      }
    } else {
      flush()
    }
  }
  flush()
  return terms
}

/**
 * Build a BM25 index over a map of document keys to searchable text.
 * @param documents - map from document path/key to combined text.
 * @returns built BM25 index.
 */
export function buildBm25Index(documents: ReadonlyMap<string, string>): Bm25Index {
  const termFreqs = new Map<string, Map<string, number>>()
  const lengths = new Map<string, number>()
  const docFreq = new Map<string, number>()
  let totalLength = 0

  for (const [key, text] of documents) {
    const counts = new Map<string, number>()
    for (const term of tokenize(text)) {
      counts.set(term, (counts.get(term) ?? 0) + 1)
    }
    termFreqs.set(key, counts)
    let docLen = 0
    for (const [term, count] of counts) {
      docLen += count
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1)
    }
    lengths.set(key, docLen)
    totalLength += docLen
  }

  const avgLength = lengths.size === 0 ? 0 : totalLength / lengths.size
  return { termFreqs, lengths, docFreq, avgLength, total: lengths.size }
}

/**
 * Score every indexed document against a query using BM25.
 * @param index - index produced by {@link buildBm25Index}.
 * @param query - raw user query string.
 * @returns map of document key to positive BM25 score.
 */
export function rankBm25(index: Bm25Index, query: string): Map<string, number> {
  const terms = tokenize(query)
  const scores = new Map<string, number>()
  if (terms.length === 0 || index.total === 0) return scores
  const avg = index.avgLength || 1

  for (const [key, counts] of index.termFreqs) {
    let score = 0
    const length = index.lengths.get(key) ?? 0
    const normalizer = K1 * (1 - B + B * (length / avg))
    for (const term of terms) {
      const freq = counts.get(term)
      if (freq === undefined) continue
      const df = index.docFreq.get(term) ?? 0
      const idf = Math.log(1 + (index.total - df + 0.5) / (df + 0.5))
      score += idf * (freq * (K1 + 1)) / (freq + normalizer)
    }
    if (score > 0) scores.set(key, score)
  }
  return scores
}
