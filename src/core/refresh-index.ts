import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  indexedFiles,
  removeFile,
  replaceFile,
  skipFile,
  skippedFiles,
  type FileRecord
} from './index-files.ts'
import type { IndexStore } from './index-store.ts'
import { extractSymbols } from './symbols.ts'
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
  const known = indexedFiles(index)
  const skipped = skippedFiles(index)
  const present = await listWorkspaceFiles(workspace)
  const seen = new Set<string>()
  let indexed = 0
  let unchanged = 0

  const changed: { readonly absolute: string; readonly file: FileRecord }[] = []
  for (const path of present) {
    const absolute = join(workspace.root, ...path.split('/'))
    const stats = statSync(absolute, { throwIfNoEntry: false })
    if (stats === undefined || !stats.isFile()) {
      continue
    }
    seen.add(path)
    const record = known.get(path)
    if (record?.mtimeMs === stats.mtimeMs && record.size === stats.size) {
      unchanged++
      continue
    }
    const skip = skipped.get(path)
    if (skip?.mtimeMs !== stats.mtimeMs || skip.size !== stats.size) {
      changed.push({ absolute, file: { path, mtimeMs: stats.mtimeMs, size: stats.size } })
    }
  }

  const write = ({ absolute, file }: (typeof changed)[number]): void => {
    if (file.size > MAX_FILE_BYTES) {
      skipFile(index, file)
      return
    }
    const content = readFileSync(absolute)
    if (content.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
      skipFile(index, file)
      return
    }
    const lines = content.toString('utf8').split(/\r?\n/)
    replaceFile(index, file, lines, extractSymbols(file.path, lines))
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
  index.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?), (?, ?)', [
    INDEXED_AT_KEY,
    now().toISOString(),
    ROOT_KEY,
    workspace.root
  ])
  if (changed.length > 0 || removed > 0) {
    // A batch's last segment merge frees pages nothing reuses; a no-op without auto_vacuum.
    index.exec('PRAGMA incremental_vacuum')
  }

  return { indexed, unchanged, removed }
}

/** When the index was last brought up to date, or null if it never was. */
export function readIndexedAt(index: IndexStore): string | null {
  const [row] = index.all('SELECT value FROM meta WHERE key = ?', [INDEXED_AT_KEY])
  return typeof row?.value === 'string' ? row.value : null
}

/** The workspace root recorded by the last refresh, or null for an index built before roots were kept. */
export function readIndexedRoot(index: IndexStore): string | null {
  const [row] = index.all('SELECT value FROM meta WHERE key = ?', [ROOT_KEY])
  return typeof row?.value === 'string' ? row.value : null
}
