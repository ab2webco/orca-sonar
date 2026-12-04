import { statSync } from 'node:fs'
import { join } from 'node:path'
import { indexedFiles } from './index-files.ts'
import type { IndexStore } from './index-store.ts'
import { scanLines, scanSymbols, type Scan } from './live-scan.ts'
import { readIndexedAt } from './refresh-index.ts'
import { findLines, findSymbols, type LineMatch, type SymbolMatch } from './search.ts'
import {
  findTreeChanges,
  LIVE_SCAN_MAX_BYTES,
  LIVE_SCAN_MAX_FILES,
  type ChangeCheckOptions,
  type WorkspaceFile
} from './tree-changes.ts'
import type { Workspace } from './workspace.ts'

export interface Freshness {
  /** Every file of the workspace was either current in the index or searched directly. */
  readonly current: boolean
  /** Files that may hold matches this answer could not see. */
  readonly unchecked: number
  readonly reason?: 'no-index' | 'too-many-changes' | 'slow-disk'
}

export interface Lookup<T> {
  readonly results: T[]
  readonly freshness: Freshness
  /** The index is behind the files, so a background refresh should run. */
  readonly stale: boolean
}

/** Changed files a lookup reads itself, within its file and byte caps; the rest are left to the refresh. */
function withinCaps(files: readonly WorkspaceFile[]): WorkspaceFile[] {
  const picked: WorkspaceFile[] = []
  let bytes = 0
  for (const file of files) {
    if (picked.length >= LIVE_SCAN_MAX_FILES || bytes + file.size > LIVE_SCAN_MAX_BYTES) {
      break
    }
    picked.push(file)
    bytes += file.size
  }
  return picked
}

/** How long a lookup with no index yet spends reading files itself before it answers. */
export const DIRECT_SCAN_BUDGET_MS = 2000

interface Searcher<T extends { readonly path: string }> {
  readonly indexed: (exclude: readonly string[], limit: number) => T[]
  readonly direct: (files: readonly WorkspaceFile[], limit: number, deadline?: number) => Scan<T>
  /** How the direct and indexed results are put together, best first. */
  readonly merge: (direct: T[], indexed: T[]) => T[]
}

/**
 * Answers from the index as it is, without writing to it or waiting for a
 * refresh: files changed since the last refresh are left out of the index's
 * answer and searched directly, and a result whose file the change check did
 * not reach is checked on its own. With no index yet, the files are searched directly.
 */
async function lookUp<T extends { readonly path: string }>(
  index: IndexStore,
  workspace: Workspace,
  limit: number,
  searcher: Searcher<T>,
  options: ChangeCheckOptions
): Promise<Lookup<T>> {
  const now = options.now ?? Date.now
  // A build still under way has committed batches: they answer like any index, the rest is unchecked.
  const neverIndexed =
    readIndexedAt(index) === null && index.all('SELECT 1 FROM files LIMIT 1').length === 0
  const changes = await findTreeChanges(index, workspace, options)
  const direct = neverIndexed ? [...changes.changed] : withinCaps(changes.changed)
  const scanned = searcher.direct(
    direct,
    limit,
    neverIndexed ? now() + DIRECT_SCAN_BUDGET_MS : undefined
  )
  const exclude = [...changes.deleted, ...changes.changed.map((file) => file.path)]

  const known = indexedFiles(index)
  const indexed = searcher.indexed(exclude, limit).filter((match) => {
    if (changes.checked.has(match.path)) {
      return true
    }
    // Beyond the change check's budget: compare this one file before trusting its lines.
    const stats = statSync(join(workspace.root, ...match.path.split('/')), {
      throwIfNoEntry: false
    })
    const stamp = known.get(match.path)
    return stats?.mtimeMs === stamp?.mtimeMs && stats?.size === stamp?.size
  })

  const unchecked = changes.changed.length - direct.length + scanned.unread + changes.unchecked
  const reason: Freshness['reason'] = neverIndexed
    ? 'no-index'
    : changes.unchecked > 0
      ? 'slow-disk'
      : unchecked > 0
        ? 'too-many-changes'
        : undefined
  return {
    results: searcher.merge(scanned.matches, indexed).slice(0, limit),
    freshness: { current: unchecked === 0, unchecked, ...(reason ? { reason } : {}) },
    stale:
      neverIndexed ||
      changes.changed.length > 0 ||
      changes.deleted.length > 0 ||
      changes.unchecked > 0
  }
}

export function lookUpLines(
  index: IndexStore,
  workspace: Workspace,
  query: string,
  limit: number,
  options: ChangeCheckOptions = {}
): Promise<Lookup<LineMatch>> {
  return lookUp(
    index,
    workspace,
    limit,
    {
      indexed: (exclude, max) => findLines(index, query, max, exclude),
      direct: (files, max, deadline) => scanLines(files, query, max, { deadline }),
      // Ranking has no score for a line read directly; edited files are the likelier target.
      merge: (direct, indexed) => [...direct, ...indexed]
    },
    options
  )
}

export function lookUpSymbols(
  index: IndexStore,
  workspace: Workspace,
  name: string,
  limit: number,
  options: ChangeCheckOptions = {}
): Promise<Lookup<SymbolMatch>> {
  return lookUp(
    index,
    workspace,
    limit,
    {
      indexed: (exclude, max) => findSymbols(index, name, max, exclude),
      direct: (files, max, deadline) => scanSymbols(files, name, max, { deadline }),
      merge: (direct, indexed) =>
        [...direct, ...indexed].sort((a, b) =>
          a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1
        )
    },
    options
  )
}
