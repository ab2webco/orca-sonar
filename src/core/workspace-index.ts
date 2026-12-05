import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { indexFilePath, pluginDataDir } from './index-location.ts'
import { openIndex, openLegacyIndex, type IndexStore } from './index-store.ts'
import { INDEXED_AT_KEY } from './refresh-index.ts'
import { tryRefreshLock } from './refresh-lock.ts'
import type { Workspace } from './workspace.ts'

export interface IndexPaths {
  /** The repository's store, shared by its worktrees; its refresh lock is the repository's. */
  readonly store: string
  /** The worktree's own index file from before the store, read until the store has the worktree. */
  readonly legacy: string
  readonly rootKey: string
}

export function indexPaths(userDataDir: string, workspace: Workspace): IndexPaths {
  return {
    store: join(pluginDataDir(userDataDir), 'index', workspace.repoId, 'store.sqlite'),
    legacy: indexFilePath({ userDataDir, repoId: workspace.repoId, rootKey: workspace.rootKey }),
    rootKey: workspace.rootKey
  }
}

/** The worktree is in the store once its first build finished: "indexed at" is written last. */
export function storeHasRoot(paths: IndexPaths): boolean {
  if (!existsSync(paths.store)) {
    return false
  }
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(paths.store, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 2000')
    return (
      db
        .prepare('SELECT 1 FROM root_meta WHERE root_key = ? AND key = ?')
        .all(paths.rootKey, INDEXED_AT_KEY).length > 0
    )
  } catch {
    return false
  } finally {
    db?.close()
  }
}

/**
 * What a lookup reads, never creating anything: the store once it has this worktree, else the
 * worktree's old index file, else an empty index in memory, so the files are searched directly.
 */
export function openForLookup(paths: IndexPaths): IndexStore {
  if (storeHasRoot(paths)) {
    return openIndex(paths.store, paths.rootKey)
  }
  return (existsSync(paths.legacy) ? openLegacyIndex(paths.legacy) : null) ?? openIndex(':memory:')
}

/**
 * Deletes the worktree's old index file once the store has the worktree, under that file's own
 * refresh lock. A file another process is updating, or holds open on Windows, is left for a
 * later refresh to retry; this never fails.
 */
export function retireLegacy(paths: IndexPaths): void {
  if (!existsSync(paths.legacy) || !storeHasRoot(paths)) {
    return
  }
  const lock = tryRefreshLock(paths.legacy)
  if (lock === null) {
    return
  }
  try {
    // The main file first: where Windows refuses it, its WAL stays with it.
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(paths.legacy + suffix, { force: true })
    }
  } catch {
    // Held open: the next refresh tries again.
  } finally {
    lock.release()
  }
}
