import { readFileSync } from 'node:fs'
import { MAX_LINE_LENGTH } from './index-files.ts'
import { BINARY_PROBE_BYTES, MAX_FILE_BYTES } from './refresh-index.ts'
import type { LineMatch, SymbolMatch } from './search.ts'
import { extractSymbols } from './symbols.ts'
import type { WorkspaceFile } from './tree-changes.ts'

const QUERY_WORD = /[\p{L}\p{N}_$]+/gu
const SEPARATOR = /[^\p{L}\p{N}_]+/u
const MARKS = /\p{M}/gu

/**
 * The words the index's FTS5 tokenizer (unicode61, `_` kept inside words) would
 * store for this text: case folded and with accents removed.
 */
export function wordTokens(text: string): string[] {
  return fold(text)
    .split(SEPARATOR)
    .filter((token) => token.length > 0)
}

function fold(text: string): string {
  return text.normalize('NFKD').replace(MARKS, '').toLowerCase()
}

export interface ScanOptions {
  /** Epoch milliseconds after which no further file is read. */
  readonly deadline?: number | undefined
  readonly now?: () => number
}

export interface Scan<T> {
  readonly matches: T[]
  /** Files left unread because the deadline passed. */
  readonly unread: number
}

/** Each query word becomes the token run FTS5 would look for, as `matchExpression` quotes it. */
function queryPhrases(query: string): string[][] {
  return (query.match(QUERY_WORD) ?? [])
    .map((word) => wordTokens(word))
    .filter((phrase) => phrase.length > 0)
}

function holdsPhrase(tokens: readonly string[], phrase: readonly string[]): boolean {
  for (let start = 0; start + phrase.length <= tokens.length; start++) {
    if (phrase.every((token, offset) => tokens[start + offset] === token)) {
      return true
    }
  }
  return false
}

/** The file's lines as the index would hold them, or null for what the index skips or cannot read. */
function readLines(file: WorkspaceFile): string[] | null {
  if (file.size > MAX_FILE_BYTES) {
    return null
  }
  let content: Buffer
  try {
    content = readFileSync(file.absolute)
  } catch {
    // Removed or made unreadable since it was listed: nothing in it is current.
    return null
  }
  if (content.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
    return null
  }
  return content.toString('utf8').split(/\r?\n/)
}

/** Lines holding every word of `query`, read from the files themselves. */
export function scanLines(
  files: readonly WorkspaceFile[],
  query: string,
  limit: number,
  options: ScanOptions = {}
): Scan<LineMatch> {
  const phrases = queryPhrases(query)
  const matches: LineMatch[] = []
  if (phrases.length === 0) {
    return { matches, unread: 0 }
  }
  const words = phrases.flat()
  const now = options.now ?? Date.now
  for (const [position, file] of files.entries()) {
    if (options.deadline !== undefined && now() > options.deadline) {
      return { matches, unread: files.length - position }
    }
    const lines = readLines(file)
    // Folding the whole file once is far cheaper than tokenizing lines that cannot match.
    const folded = lines === null ? '' : fold(lines.join('\n'))
    if (lines === null || !words.every((word) => folded.includes(word))) {
      continue
    }
    for (const [offset, line] of lines.entries()) {
      const text = line.slice(0, MAX_LINE_LENGTH)
      const tokens = wordTokens(text)
      if (phrases.every((phrase) => holdsPhrase(tokens, phrase))) {
        matches.push({ path: file.path, line: offset + 1, text })
        if (matches.length >= limit) {
          return { matches, unread: 0 }
        }
      }
    }
  }
  return { matches, unread: 0 }
}

/** Declarations named `name` (ASCII case ignored, as `findSymbols` does), read from the files themselves. */
export function scanSymbols(
  files: readonly WorkspaceFile[],
  name: string,
  limit: number,
  options: ScanOptions = {}
): Scan<SymbolMatch> {
  const wanted = name.trim().toLowerCase()
  const matches: SymbolMatch[] = []
  const now = options.now ?? Date.now
  let unread = 0
  for (const [position, file] of files.entries()) {
    if (options.deadline !== undefined && now() > options.deadline) {
      unread = files.length - position
      break
    }
    const lines = readLines(file)
    if (lines === null || !lines.join('\n').toLowerCase().includes(wanted)) {
      continue
    }
    for (const symbol of extractSymbols(file.path, lines)) {
      if (symbol.name.toLowerCase() === wanted) {
        matches.push({ path: file.path, line: symbol.line, name: symbol.name, kind: symbol.kind })
      }
    }
  }
  return {
    matches: matches
      .sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1))
      .slice(0, limit),
    unread
  }
}
