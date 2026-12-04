import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { openIndex, type IndexStore } from '../src/core/index-store.ts'
import { refreshIndex } from '../src/core/refresh-index.ts'
import { findTreeChanges } from '../src/core/tree-changes.ts'
import { resolveWorkspace, type Workspace } from '../src/core/workspace.ts'

interface Indexed {
  readonly root: string
  readonly index: IndexStore
  readonly workspace: Workspace
  readonly touch: (path: string, text: string) => void
}

/** A plain folder (no git) with these files, indexed. */
async function indexedFolder(files: Readonly<Record<string, string | Buffer>>): Promise<Indexed> {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'orca-sonar-changes-')))
  const root = join(base, 'project')
  mkdirSync(root)
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(root, path), content)
  }
  const index = openIndex(join(base, 'index.sqlite'))
  after(() => {
    index.close()
    rmSync(base, { recursive: true, force: true })
  })
  const workspace = await resolveWorkspace(root)
  await refreshIndex(index, workspace)
  let tick = Date.now() + 10_000
  const touch = (path: string, text: string): void => {
    writeFileSync(join(root, path), text)
    tick += 1000
    utimesSync(join(root, path), new Date(tick), new Date(tick))
  }
  return { root, index, workspace, touch }
}

test('an unchanged tree has no changes and every file was checked', async () => {
  const { index, workspace } = await indexedFolder({
    'a.ts': 'const a = 1\n',
    'logo.bin': Buffer.from([0, 1, 2])
  })

  const changes = await findTreeChanges(index, workspace)

  assert.deepEqual(changes.changed, [])
  assert.deepEqual(changes.deleted, [])
  assert.deepEqual([...changes.checked].sort(), ['a.ts', 'logo.bin'])
  assert.equal(changes.unchecked, 0)
})

test('added and edited files are changed, removed ones are deleted, and nothing is written', async () => {
  const { root, index, workspace, touch } = await indexedFolder({
    'a.ts': 'const a = 1\n',
    'b.ts': 'const b = 1\n',
    'c.ts': 'const c = 1\n'
  })
  touch('a.ts', 'const a = 2\n')
  touch('new.ts', 'const n = 1\n')
  unlinkSync(join(root, 'c.ts'))
  const before = index.all('SELECT path, mtime_ms FROM files ORDER BY path')

  const changes = await findTreeChanges(index, workspace)

  assert.deepEqual(changes.changed.map((file) => file.path).sort(), ['a.ts', 'new.ts'])
  assert.deepEqual(changes.deleted, ['c.ts'])
  const added = changes.changed.find((file) => file.path === 'new.ts')
  assert.ok(added)
  assert.equal(added.absolute, join(root, 'new.ts'))
  assert.equal(added.size, 12)
  assert.deepEqual(index.all('SELECT path, mtime_ms FROM files ORDER BY path'), before)
})

test('past its budget the check stops and counts the files it did not reach instead of guessing', async () => {
  const { index, workspace, touch } = await indexedFolder({ 'a.ts': '1\n', 'b.ts': '2\n' })
  touch('a.ts', 'edited\n')
  let clock = 0

  const changes = await findTreeChanges(index, workspace, { budgetMs: -1, now: () => clock++ })

  assert.deepEqual(changes.changed, [])
  assert.equal(changes.checked.size, 0)
  assert.equal(changes.unchecked, 2)
})
