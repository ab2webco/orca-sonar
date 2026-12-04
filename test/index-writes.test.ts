import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { removeFile, replaceFile } from '../src/core/index-files.ts'
import { openIndex, type IndexStore } from '../src/core/index-store.ts'
import { REFRESH_BATCH_FILES, refreshIndex } from '../src/core/refresh-index.ts'
import { findLines, findSymbols } from '../src/core/search.ts'
import { resolveWorkspace } from '../src/core/workspace.ts'

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-sonar-writes-'))
  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/** Counts the transactions that reach SQLite; nested ones join their parent and are not counted. */
function countingCommits(index: IndexStore): { store: IndexStore; commits: () => number } {
  let depth = 0
  let commits = 0
  const store: IndexStore = {
    ...index,
    transaction: (work) => {
      depth++
      try {
        index.transaction(work)
      } finally {
        depth--
      }
      if (depth === 0) {
        commits++
      }
    }
  }
  return { store, commits: () => commits }
}

test('an index syncs its WAL at checkpoints, not on every commit', () => {
  const index = openIndex(join(tempDir(), 'index.sqlite'))
  try {
    assert.deepEqual(index.all('PRAGMA journal_mode'), [{ journal_mode: 'wal' }])
    // 1 = NORMAL: a commit no longer waits for the disk, and WAL keeps the index consistent.
    assert.deepEqual(index.all('PRAGMA synchronous'), [{ synchronous: 1 }])
  } finally {
    index.close()
  }
})

test('a refresh commits its files in batches, not one transaction per file', async () => {
  const base = tempDir()
  const root = join(base, 'project')
  mkdirSync(root)
  const files = REFRESH_BATCH_FILES * 2 + 1
  for (let n = 0; n < files; n++) {
    writeFileSync(join(root, `f${String(n)}.ts`), `export function fn${String(n)}() {}\n`)
  }
  const index = openIndex(join(base, 'index.sqlite'))
  try {
    const { store, commits } = countingCommits(index)

    const summary = await refreshIndex(store, await resolveWorkspace(root))

    assert.equal(summary.indexed, files)
    // Three batches of files, then the metadata.
    assert.ok(commits() <= 4, `expected at most 4 commits, saw ${String(commits())}`)
    assert.equal(findSymbols(index, `fn${String(files - 1)}`, 5).length, 1)
  } finally {
    index.close()
  }
})

test('a build stopped partway keeps its committed batches, and the next refresh reads only the rest', async () => {
  const base = tempDir()
  const root = join(base, 'project')
  mkdirSync(root)
  const files = REFRESH_BATCH_FILES * 2 + 7
  for (let n = 0; n < files; n++) {
    writeFileSync(join(root, `f${String(n)}.ts`), `export function fn${String(n)}() {}\n`)
  }
  const indexPath = join(base, 'index.sqlite')
  const workspace = await resolveWorkspace(root)
  const first = openIndex(indexPath)
  let inserted = 0
  // Stands in for the warm-up being killed: the build dies inside its second batch.
  const dying: IndexStore = {
    ...first,
    run: (sql, params) => {
      if (sql.startsWith('INSERT INTO files') && ++inserted > REFRESH_BATCH_FILES + 3) {
        throw new Error('killed')
      }
      return first.run(sql, params)
    }
  }
  await assert.rejects(refreshIndex(dying, workspace), /killed/)
  first.close()

  const index = openIndex(indexPath)
  try {
    const summary = await refreshIndex(index, workspace)

    assert.deepEqual(summary, {
      indexed: files - REFRESH_BATCH_FILES,
      unchanged: REFRESH_BATCH_FILES,
      removed: 0
    })
  } finally {
    index.close()
  }
})

test('forgetting a file binds its line range as integers, so FTS5 seeks to it instead of scanning every line', () => {
  const index = openIndex(join(tempDir(), 'index.sqlite'))
  try {
    replaceFile(index, { path: 'a.ts', mtimeMs: 1, size: 1 }, ['const a = 1'], [])
    const bound: unknown[][] = []
    const watching: IndexStore = {
      ...index,
      run: (sql, params = []) => {
        if (sql.startsWith('DELETE FROM lines_fts')) {
          bound.push([...params])
        }
        return index.run(sql, params)
      }
    }

    removeFile(watching, 'a.ts')

    assert.equal(bound.length, 1)
    // A JS number binds as REAL, and FTS5 answers a REAL rowid range with a full scan.
    assert.deepEqual(
      bound[0]?.map((value) => typeof value),
      ['bigint', 'bigint']
    )
    assert.equal(findLines(index, 'const', 5).length, 0)
  } finally {
    index.close()
  }
})

test('reopening an index writes nothing, so a lookup never waits for the disk to open it', async () => {
  const path = join(tempDir(), 'index.sqlite')
  openIndex(path).close()
  const before = statSync(path)
  await sleep(20)

  openIndex(path).close()

  const after = statSync(path)
  assert.equal(after.mtimeMs, before.mtimeMs)
  assert.equal(after.size, before.size)
})

test('a refresh of an unchanged tree opens no transaction', async () => {
  const base = tempDir()
  const root = join(base, 'project')
  mkdirSync(root)
  for (let n = 0; n < 3; n++) {
    writeFileSync(join(root, `f${String(n)}.ts`), `export function fn${String(n)}() {}\n`)
  }
  const index = openIndex(join(base, 'index.sqlite'))
  try {
    const workspace = await resolveWorkspace(root)
    await refreshIndex(index, workspace)
    const { store, commits } = countingCommits(index)

    const summary = await refreshIndex(store, workspace)

    assert.deepEqual(summary, { indexed: 0, unchanged: 3, removed: 0 })
    assert.equal(commits(), 0)
  } finally {
    index.close()
  }
})
