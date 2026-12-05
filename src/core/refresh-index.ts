import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { blobHash, cleanBlobIds } from './content-hash.ts'
import {
  indexedFiles,
  removeFile,
  linkFile,
  replaceFile,
  restampFile,
  skipFile,
  skippedFiles,
  type FileRecord
} from './index-files.ts'
import type { IndexStore } from './index-store.ts'
import { extractSymbols, symbolRulesId } from './symbols.ts'
import { listWorkspaceFiles } from './file-walk.ts'
import type { Workspace } from './workspace.ts'

/** Files above this size are not indexed: they are rarely code worth searching. */
export const MAX_FILE_BYTES = 1024 * 1024

/**
 * Files written per transaction. One commit per file made a first build of a large repository
 * take over an hour on a spinning disk; a batch that a killed build leaves behind is kept.
 */
export const REFRESH_BATCH_FILES = 500

/** Bytes checked for a NUL, the usual sign of binary content. */
export const BINARY_PROBE_BYTES = 8000

/** The `meta` key holding when the index was last brought up to date, as an ISO time. */
export const INDEXED_AT_KEY = 'indexed_at'

/** The `meta` key holding the workspace root the index belongs to; its file name is only a hash. */
export const ROOT_KEY = 'root'

/**
 * Past this many files to read (a checkout, or a new worktree), git's blob ids are asked for
 * first, so files whose content the store already holds are linked without being read.
 */
export const GIT_HASH_MIN_FILES = 64

export interface RefreshOptions {
  readonly now?: () => Date
}

export interface RefreshSummary {
  readonly indexed: number
  readonly unchanged: number
  readonly removed: number
}

/**
 * Brings the index up to date with the files on disk. A file is read only when
 * its modification time or size changed, so a refresh on an unchanged tree
 * reads nothing but metadata. Files are written in batches of `REFRESH_BATCH_FILES`.
 */
export async function refreshIndex(
  index: IndexStore,
  workspace: Workspace,
  options: RefreshOptions = {}
): Promise<RefreshSummary> {
  // Recorded first, so prune finds a worktree whose first build was stopped; lookups key on "indexed at".
  index.run('INSERT OR REPLACE INTO root_meta (root_key, key, value) VALUES (?, ?, ?)', [
    index.rootKey,
    ROOT_KEY,
    workspace.root
  ])
  const known = indexedFiles(index)
  const skipped = skippedFiles(index)
  const present = await listWorkspaceFiles(workspace)
  const seen = new Set<string>()
  let indexed = 0
  let unchanged = 0

  const stats = present.flatMap((path) => {
    const absolute = join(workspace.root, ...path.split('/'))
    const stat = statSync(absolute, { throwIfNoEntry: false })
    return stat?.isFile() ? [{ path, absolute, mtimeMs: stat.mtimeMs, size: stat.size }] : []
  })
  const changed: { readonly absolute: string; readonly file: FileRecord }[] = []
  for (const { path, absolute, mtimeMs, size } of stats) {
    seen.add(path)
    const record = known.get(path)
    const skip = skipped.get(path)
    if (record?.mtimeMs === mtimeMs && record.size === size) {
      unchanged++
    } else if (skip?.mtimeMs !== mtimeMs || skip.size !== size) {
      changed.push({ absolute, file: { path, mtimeMs, size } })
    }
  }
  const blobs =
    workspace.kind === 'git' && changed.length > GIT_HASH_MIN_FILES
      ? await cleanBlobIds(workspace.root)
      : new Map<string, string>()

  /** Content this path or another worktree already stored under `hash` is kept, not read again. */
  const sameContent = (file: FileRecord, blobId: string): boolean => {
    const hash = `${blobId}:${symbolRulesId(file.path)}`
    if (known.get(file.path)?.hash === hash) {
      restampFile(index, file)
    } else if (!linkFile(index, { ...file, hash })) {
      return false
    }
    unchanged++
    return true
  }
  const write = ({ absolute, file }: (typeof changed)[number]): void => {
    const blob = blobs.get(file.path)
    if (blob !== undefined && sameContent(file, blob)) {
      return
    }
    if (file.size > MAX_FILE_BYTES) {
      skipFile(index, file)
      return
    }
    const content = readFileSync(absolute)
    if (content.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
      skipFile(index, file)
      return
    }
    const blobId = blobHash(content)
    if (sameContent(file, blobId)) {
      return
    }
    const hash = `${blobId}:${symbolRulesId(file.path)}`
    const lines = content.toString('utf8').split(/\r?\n/)
    replaceFile(index, { ...file, hash }, lines, extractSymbols(file.path, lines))
    indexed++
  }
  // Only files that changed are written, so an unchanged tree opens no transaction at all.
  for (let start = 0; start < changed.length; start += REFRESH_BATCH_FILES) {
    const batch = changed.slice(start, start + REFRESH_BATCH_FILES)
    index.transaction(() => {
      batch.forEach(write)
    })
  }

  let removed = 0
  for (const path of known.keys()) {
    if (!seen.has(path)) {
      removeFile(index, path)
      removed++
    }
  }
  for (const path of skipped.keys()) {
    if (!seen.has(path)) {
      removeFile(index, path)
    }
  }

  const now = options.now ?? (() => new Date())
  // Written last: until this worktree has an "indexed at", lookups do not read its paths.
  index.run('INSERT OR REPLACE INTO root_meta (root_key, key, value) VALUES (?, ?, ?)', [
    index.rootKey,
    INDEXED_AT_KEY,
    now().toISOString()
  ])
  if (changed.length > 0 || removed > 0) {
    // A batch's last segment merge frees pages nothing reuses; a no-op without auto_vacuum.
    index.exec('PRAGMA incremental_vacuum')
  }

  return { indexed, unchanged, removed }
}

function readMeta(index: IndexStore, key: string): string | null {
  const [row] = index.all('SELECT value FROM meta WHERE key = ?', [key])
  return typeof row?.value === 'string' ? row.value : null
}

/** When the index was last brought up to date, or null if it never was. */
export function readIndexedAt(index: IndexStore): string | null {
  return readMeta(index, INDEXED_AT_KEY)
}

/** The workspace root recorded by the last refresh, or null for an index built before roots were kept. */
export function readIndexedRoot(index: IndexStore): string | null {
  return readMeta(index, ROOT_KEY)
}
