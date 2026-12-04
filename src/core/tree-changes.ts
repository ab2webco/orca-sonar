import { statSync } from 'node:fs'
import { join } from 'node:path'
import { listWorkspaceFiles } from './file-walk.ts'
import { indexedFiles, skippedFiles } from './index-files.ts'
import type { IndexStore } from './index-store.ts'
import type { Workspace } from './workspace.ts'

/** Most changed files a lookup reads itself; past this it leaves them to the background refresh. */
export const LIVE_SCAN_MAX_FILES = 200

/** Most bytes of changed files a lookup reads itself. */
export const LIVE_SCAN_MAX_BYTES = 16 * 1024 * 1024

/** How long a lookup spends comparing the tree with the index before it answers anyway. */
export const CHANGE_CHECK_BUDGET_MS = 1500

export interface WorkspaceFile {
  readonly path: string
  readonly absolute: string
  readonly mtimeMs: number
  readonly size: number
}

export interface TreeChanges {
  /** Files added or edited since the index last saw them, in listing order. */
  readonly changed: readonly WorkspaceFile[]
  /** Indexed paths that are no longer part of the workspace. */
  readonly deleted: readonly string[]
  /** Paths whose stamp was compared with the index. */
  readonly checked: ReadonlySet<string>
  /** Paths listed but not compared, because the budget ran out first. */
  readonly unchecked: number
}

export interface ChangeCheckOptions {
  readonly budgetMs?: number
  readonly now?: () => number
}

/**
 * Compares the workspace with the index without writing to it: the same
 * modification-time and size test a refresh uses. On a cold disk the stat walk
 * stops at the budget, and the files it did not reach are counted, never guessed.
 */
export async function findTreeChanges(
  index: IndexStore,
  workspace: Workspace,
  options: ChangeCheckOptions = {}
): Promise<TreeChanges> {
  const now = options.now ?? Date.now
  const deadline = now() + (options.budgetMs ?? CHANGE_CHECK_BUDGET_MS)
  const known = indexedFiles(index)
  const skipped = skippedFiles(index)
  const present = await listWorkspaceFiles(workspace)
  const listed = new Set(present)
  const changed: WorkspaceFile[] = []
  const checked = new Set<string>()
  const vanished = new Set<string>()

  for (const [position, path] of present.entries()) {
    // Reading the clock for every file would cost more than some of the stats.
    if (position % 256 === 0 && now() > deadline) {
      break
    }
    checked.add(path)
    const absolute = join(workspace.root, ...path.split('/'))
    const stats = statSync(absolute, { throwIfNoEntry: false })
    if (stats === undefined || !stats.isFile()) {
      vanished.add(path)
      continue
    }
    const stamp = known.get(path) ?? skipped.get(path)
    if (stamp?.mtimeMs !== stats.mtimeMs || stamp.size !== stats.size) {
      changed.push({ path, absolute, mtimeMs: stats.mtimeMs, size: stats.size })
    }
  }

  return {
    changed,
    deleted: [...known.keys()].filter((path) => !listed.has(path) || vanished.has(path)),
    checked,
    unchecked: present.length - checked.size
  }
}
