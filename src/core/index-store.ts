import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'

export const SCHEMA_VERSION = 6

/** The last schema of one index file per worktree, which lookups still read until the store has the worktree. */
export const LEGACY_SCHEMA_VERSION = 5

/**
 * A line's FTS rowid is `blob id * LINE_SPAN + line number`, so each distinct content keeps its
 * lines once, with no path per line, and its lines are one rowid range. 2^21 is above the line
 * count of the largest indexed file (1 MB).
 */
export const LINE_SPAN = 2 ** 21

const TOKENIZER = `tokenize = "unicode61 tokenchars '_'"`

/** Root key of an index opened without one, as tests and single-workspace tools do. */
export const DEFAULT_ROOT_KEY = 'local'

// One store per repository. Content is kept once per git blob id in `blobs`, `lines_fts` and
// `symbols`; each worktree (root key) has only its path map, skipped files and meta.
// columnsize=0 drops the per-line token counts; bm25 recounts only the lines that match.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS blobs (
  id INTEGER PRIMARY KEY,
  hash TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS paths (
  root_key TEXT NOT NULL,
  path TEXT NOT NULL,
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL,
  blob_id INTEGER NOT NULL,
  PRIMARY KEY (root_key, path)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS paths_by_blob ON paths (blob_id);
CREATE VIRTUAL TABLE IF NOT EXISTS lines_fts USING fts5(text, ${TOKENIZER}, columnsize = 0);
CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  line INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS symbols_by_file ON symbols (file_id);
CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(name, ${TOKENIZER});
CREATE TABLE IF NOT EXISTS skipped (
  root_key TEXT NOT NULL,
  path TEXT NOT NULL,
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (root_key, path)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS root_meta (
  root_key TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (root_key, key)
) WITHOUT ROWID;
PRAGMA user_version = ${String(SCHEMA_VERSION)};
`

/** One worktree's view of the store, under the table names searches use; `files.id` is the blob id. */
function worktreeViews(rootKey: string): string {
  const key = `'${rootKey.replaceAll("'", "''")}'`
  return `
CREATE TEMP VIEW files AS
  SELECT b.id AS id, p.path AS path, p.mtime_ms AS mtime_ms, p.size AS size, b.hash AS hash
    FROM main.paths AS p JOIN main.blobs AS b ON b.id = p.blob_id WHERE p.root_key = ${key};
CREATE TEMP VIEW skipped_files AS
  SELECT path, mtime_ms, size FROM main.skipped WHERE root_key = ${key};
CREATE TEMP VIEW meta AS SELECT key, value FROM main.root_meta WHERE root_key = ${key};
`
}

function userVersion(db: DatabaseSync): number {
  const [row] = db.prepare('PRAGMA user_version').all()
  return Number(row?.user_version ?? 0)
}

function tableNames(db: DatabaseSync, virtual: boolean): string[] {
  return db
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
          AND (sql LIKE 'CREATE VIRTUAL%') = ?`
    )
    .all(virtual ? 1 : 0)
    .map((row) => String(row.name))
}

/**
 * Deletes an index another schema version built, which is far faster than
 * dropping its tables in place (25 s for an 830 MB index). When the files
 * cannot be removed, for example while another process holds them open on
 * Windows, `prepareSchema` replaces the schema in place instead.
 */
function discardOutdated(path: string): void {
  if (!existsSync(path)) {
    return
  }
  const probe = new DatabaseSync(path, { readOnly: true })
  let version: number
  try {
    probe.exec('PRAGMA busy_timeout = 2000')
    version = userVersion(probe)
  } finally {
    probe.close()
  }
  if (version === SCHEMA_VERSION || version === 0) {
    return
  }
  try {
    for (const suffix of ['-wal', '-shm', '']) {
      rmSync(path + suffix, { force: true })
    }
  } catch {
    // Kept for prepareSchema to replace in place.
  }
}

/**
 * Creates the schema, or replaces any other: its tables are dropped, so the next refresh rebuilds it,
 * and the file is compacted. Runs only when the version differs, so opening an
 * up-to-date index writes nothing.
 */
function prepareSchema(db: DatabaseSync): void {
  if (userVersion(db) === SCHEMA_VERSION) {
    return
  }
  db.exec('BEGIN IMMEDIATE')
  let replaced = false
  try {
    const version = userVersion(db)
    if (version !== SCHEMA_VERSION) {
      replaced = version !== 0
      // Virtual tables first: dropping one also drops its shadow tables.
      for (const name of [...tableNames(db, true), ...tableNames(db, false)]) {
        db.exec(`DROP TABLE IF EXISTS "${name}"`)
      }
      db.exec(SCHEMA)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  if (replaced) {
    db.exec('VACUUM')
  }
}

export type Row = Record<string, SQLInputValue>

export interface IndexStore {
  exec(sql: string): void
  all(sql: string, params?: readonly SQLInputValue[]): Row[]
  /** Runs one statement and returns the rowid of the last inserted row. */
  run(sql: string, params?: readonly SQLInputValue[]): number
  transaction(work: () => void): void
  schemaVersion(): number
  /** The worktree this connection reads and writes; content rows are shared by every root key. */
  readonly rootKey: string
  close(): void
}

/**
 * Opens (and creates, if needed) a repository's store as one worktree sees it. Throws when the
 * SQLite build has no FTS5, which is the first thing `install` checks.
 */
export function openIndex(path: string, rootKey = DEFAULT_ROOT_KEY): IndexStore {
  mkdirSync(dirname(path), { recursive: true })
  discardOutdated(path)
  const db = new DatabaseSync(path)
  // NORMAL under WAL can lose the last commits on power loss but never corrupts the file, and the
  // index is rebuilt from the files anyway; FULL waited for the disk on every commit.
  db.exec('PRAGMA busy_timeout = 2000; PRAGMA synchronous = NORMAL;')
  if (userVersion(db) === 0) {
    // Only a file not yet written takes it, and setting it on any other rewrites the header.
    db.exec('PRAGMA auto_vacuum = INCREMENTAL')
  }
  db.exec('PRAGMA journal_mode = WAL')
  prepareSchema(db)
  // Temporary views write nothing to the file, so opening an up-to-date store still writes nothing.
  db.exec(worktreeViews(rootKey))
  return wrap(db, rootKey)
}

/**
 * Opens an index file from before the store, read-only and only at its last schema, so a
 * lookup answers from it until the store has the worktree. Null when it cannot be read.
 */
export function openLegacyIndex(path: string): IndexStore | null {
  try {
    const db = new DatabaseSync(path, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 2000')
    if (userVersion(db) !== LEGACY_SCHEMA_VERSION) {
      db.close()
      return null
    }
    return wrap(db, DEFAULT_ROOT_KEY)
  } catch {
    return null
  }
}

function wrap(db: DatabaseSync, rootKey: string): IndexStore {
  const statements = new Map<string, StatementSync>()
  let inTransaction = false
  const statement = (sql: string): StatementSync => {
    const cached = statements.get(sql)
    if (cached) {
      return cached
    }
    const prepared = db.prepare(sql)
    statements.set(sql, prepared)
    return prepared
  }

  return {
    exec: (sql) => {
      db.exec(sql)
    },
    all: (sql, params = []) =>
      statement(sql)
        .all(...params)
        .map((row) => ({ ...row })),
    run: (sql, params = []) => Number(statement(sql).run(...params).lastInsertRowid),
    transaction: (work) => {
      if (inTransaction) {
        work()
        return
      }
      inTransaction = true
      db.exec('BEGIN IMMEDIATE')
      try {
        work()
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      } finally {
        inTransaction = false
      }
    },
    rootKey,
    schemaVersion: () => {
      const [row] = statement('PRAGMA user_version').all()
      return Number(row?.user_version ?? 0)
    },
    close: () => {
      statements.clear()
      db.close()
    }
  }
}
