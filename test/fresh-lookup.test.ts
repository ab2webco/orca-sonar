import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { lookUpSymbols } from '../src/core/fresh-lookup.ts'
import { replaceFile } from '../src/core/index-files.ts'
import { openIndex } from '../src/core/index-store.ts'
import { resolveWorkspace } from '../src/core/workspace.ts'

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-sonar-lookup-'))
  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('a build still under way answers from its committed batches and searches the files it has not reached directly', async () => {
  const root = folder()
  writeFileSync(join(root, 'done.ts'), 'export function finished() {}\n')
  writeFileSync(join(root, 'later.ts'), 'export function finished() {}\n')
  const done = statSync(join(root, 'done.ts'))
  const index = openIndex(join(folder(), 'index.sqlite'))
  try {
    // One committed batch and no "indexed at" yet: the build has not finished.
    replaceFile(
      index,
      { path: 'done.ts', mtimeMs: done.mtimeMs, size: done.size },
      ['export function finished() {}'],
      [{ path: 'done.ts', name: 'finished', kind: 'function', line: 1 }]
    )

    const found = await lookUpSymbols(index, await resolveWorkspace(root), 'finished', 10)

    assert.deepEqual(
      found.results.map((match) => match.path),
      ['done.ts', 'later.ts']
    )
    assert.equal(found.freshness.reason, undefined)
    assert.equal(found.freshness.current, true)
    assert.equal(found.stale, true)
  } finally {
    index.close()
  }
})
