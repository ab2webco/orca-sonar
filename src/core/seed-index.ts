import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SCHEMA_VERSION } from './index-store.ts'
import { INDEXED_AT_KEY } from './refresh-index.ts'

const INDEX_FILE = /^[0-9a-f]{16}\.sqlite$/

/** Last write to an index: commits land in its WAL file until a checkpoint. */
function lastWrite(path: string): number {
  return Math.max(
    ...['', '-wal'].map(
      (suffix) => statSync(path + suffix, { throwIfNoEntry: false })?.mtimeMs ?? 0
    )
  )
}

/** Opens an index read-only and runs `work` on it; null when it cannot be read. */
function readIndex<T>(path: string, work: (db: DatabaseSync) => T): T | null {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 2000')
    return work(db)
  } catch {
    return null
  } finally {
    db?.close()
  }
}

/** A build that finished, at this schema version: a half-built index would hide files. */
function isFinished(db: DatabaseSync): boolean {
  const [version] = db.prepare('PRAGMA user_version').all()
  if (Number(version?.user_version) !== SCHEMA_VERSION) {
    return false
  }
  return db.prepare('SELECT 1 FROM meta WHERE key = ?').all(INDEXED_AT_KEY).length > 0
}

/**
 * Starts a worktree's missing index as a copy of the most recently updated finished index of
 * another worktree of the same repository (indexes share a folder per repository). The refresh
 * that follows keeps every file whose content hash matches and rereads the rest. Call it only
 * while holding the refresh lock. Returns whether a copy was made.
 */
export function seedFromSibling(indexPath: string): boolean {
  if (existsSync(indexPath)) {
    return false
  }
  const folder = dirname(indexPath)
  let names: string[]
  try {
    names = readdirSync(folder)
  } catch {
    return false
  }
  const siblings = names
    .filter((name) => INDEX_FILE.test(name) && name !== basename(indexPath))
    .map((name) => join(folder, name))
    .sort((a, b) => lastWrite(b) - lastWrite(a))
  const source = siblings.find((path) => readIndex(path, isFinished) === true)
  if (source === undefined) {
    return false
  }
  // Built aside and renamed into place, so no process ever opens a half-written copy.
  const partial = `${indexPath}.seed`
  rmSync(partial, { force: true })
  const copied = readIndex(source, (db) => {
    db.prepare('VACUUM INTO ?').run(partial)
    return true
  })
  if (copied !== true) {
    rmSync(partial, { force: true })
    return false
  }
  renameSync(partial, indexPath)
  return true
}
