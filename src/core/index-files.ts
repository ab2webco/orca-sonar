import type { CodeSymbol } from './symbols.ts'
import { LINE_SPAN, type IndexStore } from './index-store.ts'

/** Longer lines are cut before they reach the index; minified bundles stay small. */
export const MAX_LINE_LENGTH = 500

export interface FileRecord {
  readonly path: string
  readonly mtimeMs: number
  readonly size: number
  /** Git's blob id of the content; null when unknown. */
  readonly hash?: string | null
}

type FileStamps = Map<string, { mtimeMs: number; size: number; hash: string | null }>

function stamps(index: IndexStore, table: 'files' | 'skipped_files'): FileStamps {
  const records: FileStamps = new Map()
  const hash = table === 'files' ? 'hash' : 'NULL AS hash'
  for (const row of index.all(`SELECT path, mtime_ms, size, ${hash} FROM ${table}`)) {
    if (typeof row.path === 'string') {
      records.set(row.path, {
        mtimeMs: Number(row.mtime_ms),
        size: Number(row.size),
        hash: typeof row.hash === 'string' ? row.hash : null
      })
    }
  }
  return records
}

/** Records a new stamp for an indexed file whose content is unchanged. */
export function restampFile(index: IndexStore, file: FileRecord): void {
  index.run('UPDATE paths SET mtime_ms = ?, size = ? WHERE root_key = ? AND path = ?', [
    file.mtimeMs,
    file.size,
    index.rootKey,
    file.path
  ])
}

export function indexedFiles(index: IndexStore): FileStamps {
  return stamps(index, 'files')
}

/** Binary and oversized files, with the modification time and size they were skipped at. */
export function skippedFiles(index: IndexStore): FileStamps {
  return stamps(index, 'skipped_files')
}

/** Forgets the file's content and records it as skipped, so it is not read again until it changes. */
export function skipFile(index: IndexStore, file: FileRecord): void {
  index.transaction(() => {
    removeFile(index, file.path)
    index.run('INSERT INTO skipped (root_key, path, mtime_ms, size) VALUES (?, ?, ?, ?)', [
      index.rootKey,
      file.path,
      file.mtimeMs,
      file.size
    ])
  })
}

function blobOf(index: IndexStore, path: string): number | undefined {
  const [row] = index.all('SELECT blob_id FROM paths WHERE root_key = ? AND path = ?', [
    index.rootKey,
    path
  ])
  return row === undefined ? undefined : Number(row.blob_id)
}

/** Points the path at its content, then drops the content it pointed at if no worktree still does. */
function pointPath(index: IndexStore, file: FileRecord, blobId: number): void {
  const previous = blobOf(index, file.path)
  index.run('DELETE FROM skipped WHERE root_key = ? AND path = ?', [index.rootKey, file.path])
  index.run(
    `INSERT OR REPLACE INTO paths (root_key, path, mtime_ms, size, blob_id) VALUES (?, ?, ?, ?, ?)`,
    [index.rootKey, file.path, file.mtimeMs, file.size, blobId]
  )
  if (previous !== undefined && previous !== blobId) {
    dropUnusedBlob(index, previous)
  }
}

/**
 * Points the file at content the store already holds under `file.hash`, from any worktree,
 * without reading it. Returns false when the store has no such content.
 */
export function linkFile(index: IndexStore, file: FileRecord): boolean {
  if (!file.hash) {
    return false
  }
  const [row] = index.all('SELECT id FROM blobs WHERE hash = ?', [file.hash])
  if (row === undefined) {
    return false
  }
  index.transaction(() => {
    pointPath(index, file, Number(row.id))
  })
  return true
}

/**
 * Replaces what this worktree's path holds, in one transaction: content another worktree
 * already stored under the same hash is shared, anything else is written once.
 * Blank lines are skipped: no word ever matches them.
 */
export function replaceFile(
  index: IndexStore,
  file: FileRecord,
  lines: readonly string[],
  symbols: readonly CodeSymbol[]
): void {
  if (linkFile(index, file)) {
    return
  }
  index.transaction(() => {
    const blobId = index.run('INSERT INTO blobs (hash) VALUES (?)', [file.hash ?? null])
    lines.forEach((text, offset) => {
      const lineNo = offset + 1
      if (lineNo >= LINE_SPAN || text.trim() === '') {
        return
      }
      index.run('INSERT INTO lines_fts (rowid, text) VALUES (?, ?)', [
        blobId * LINE_SPAN + lineNo,
        text.slice(0, MAX_LINE_LENGTH)
      ])
    })
    for (const symbol of symbols) {
      const rowid = index.run(
        'INSERT INTO symbols (file_id, name, kind, line) VALUES (?, ?, ?, ?)',
        [blobId, symbol.name, symbol.kind, symbol.line]
      )
      index.run('INSERT INTO symbols_fts (rowid, name) VALUES (?, ?)', [rowid, symbol.name])
    }
    pointPath(index, file, blobId)
  })
}

/** Forgets one file in this worktree, indexed or skipped. Removing a file the index does not know is a no-op. */
export function removeFile(index: IndexStore, path: string): void {
  index.transaction(() => {
    index.run('DELETE FROM skipped WHERE root_key = ? AND path = ?', [index.rootKey, path])
    const blobId = blobOf(index, path)
    if (blobId === undefined) {
      return
    }
    index.run('DELETE FROM paths WHERE root_key = ? AND path = ?', [index.rootKey, path])
    dropUnusedBlob(index, blobId)
  })
}

/** Deletes content no path of any worktree points at. */
export function dropUnusedBlob(index: IndexStore, blobId: number): void {
  if (index.all('SELECT 1 FROM paths WHERE blob_id = ? LIMIT 1', [blobId]).length > 0) {
    return
  }
  // BigInt binds as INTEGER; a REAL range made FTS5 scan every line (~0.5 s per file on 20k files).
  index.run('DELETE FROM lines_fts WHERE rowid >= ? AND rowid < ?', [
    BigInt(blobId * LINE_SPAN),
    BigInt((blobId + 1) * LINE_SPAN)
  ])
  index.run('DELETE FROM symbols_fts WHERE rowid IN (SELECT id FROM symbols WHERE file_id = ?)', [
    blobId
  ])
  index.run('DELETE FROM symbols WHERE file_id = ?', [blobId])
  index.run('DELETE FROM blobs WHERE id = ?', [blobId])
}
