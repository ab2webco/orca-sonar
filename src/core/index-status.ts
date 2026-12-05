import { existsSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { INDEXED_AT_KEY } from './refresh-index.ts'
import { storeHasRoot, type IndexPaths } from './workspace-index.ts'

export interface IndexStatus {
  readonly exists: boolean
  readonly indexPath: string
  readonly files: number
  readonly symbols: number
  /** ISO time of the last refresh, or null for a missing index or one older than the `meta` table. */
  readonly lastIndexedAt: string | null
  /** The SQLite file plus its WAL and shared-memory files; in a shared store, this worktree's share. */
  readonly sizeBytes: number
  /** In a shared store, the whole store, which the repository's worktrees share. */
  readonly storeBytes?: number
}

const COMPANION_SUFFIXES = ['', '-wal', '-shm'] as const

function fileSize(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").all(name).length > 0
  )
}

function count(db: DatabaseSync, table: 'files' | 'symbols'): number {
  if (!hasTable(db, table)) {
    return 0
  }
  const [row] = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).all()
  return Number(row?.total ?? 0)
}

function indexedAt(db: DatabaseSync): string | null {
  if (!hasTable(db, 'meta')) {
    return null
  }
  const [row] = db.prepare('SELECT value FROM meta WHERE key = ?').all(INDEXED_AT_KEY)
  return typeof row?.value === 'string' ? row.value : null
}

/**
 * What one workspace's index holds. Read-only: a missing index is reported as
 * missing and never created, so checking the status leaves no trace on disk.
 */
export function readIndexStatus(indexPath: string): IndexStatus {
  if (!existsSync(indexPath)) {
    return { exists: false, indexPath, files: 0, symbols: 0, lastIndexedAt: null, sizeBytes: 0 }
  }
  const db = new DatabaseSync(indexPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    return {
      exists: true,
      indexPath,
      files: count(db, 'files'),
      symbols: count(db, 'symbols'),
      lastIndexedAt: indexedAt(db),
      sizeBytes: COMPANION_SUFFIXES.reduce(
        (total, suffix) => total + fileSize(indexPath + suffix),
        0
      )
    }
  } finally {
    db.close()
  }
}

/**
 * One worktree's status: from the store once it has the worktree, counting only its own paths,
 * else from its old index file. The size is the whole store's, which every worktree shares.
 */
export function readWorkspaceStatus(paths: IndexPaths): IndexStatus {
  if (!storeHasRoot(paths)) {
    return readIndexStatus(paths.legacy)
  }
  const db = new DatabaseSync(paths.store, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    const [row] = db
      .prepare(
        // Each content's bytes are split evenly between the worktrees holding it.
        `WITH shared AS (SELECT blob_id, COUNT(DISTINCT root_key) AS roots, MAX(size) AS size
                          FROM paths GROUP BY blob_id)
         SELECT (SELECT COUNT(*) FROM paths WHERE root_key = ?1) AS files,
                (SELECT COUNT(*) FROM paths JOIN symbols ON symbols.file_id = paths.blob_id
                  WHERE root_key = ?1) AS symbols,
                (SELECT value FROM root_meta WHERE root_key = ?1 AND key = ?2) AS indexed_at,
                (SELECT SUM(size * 1.0 / roots) FROM shared
                  WHERE blob_id IN (SELECT blob_id FROM paths WHERE root_key = ?1)) AS mine,
                (SELECT SUM(size) FROM shared) AS total`
      )
      .all(paths.rootKey, INDEXED_AT_KEY)
    const storeBytes = COMPANION_SUFFIXES.reduce(
      (total, suffix) => total + fileSize(paths.store + suffix),
      0
    )
    const total = Number(row?.total ?? 0)
    return {
      exists: true,
      indexPath: paths.store,
      files: Number(row?.files ?? 0),
      symbols: Number(row?.symbols ?? 0),
      lastIndexedAt: typeof row?.indexed_at === 'string' ? row.indexed_at : null,
      sizeBytes: total > 0 ? Math.round((storeBytes * Number(row?.mine ?? 0)) / total) : storeBytes,
      storeBytes
    }
  } finally {
    db.close()
  }
}
