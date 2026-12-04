import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { replaceFile } from '../src/core/index-files.ts'
import { openIndex } from '../src/core/index-store.ts'
import { scanLines, scanSymbols, wordTokens } from '../src/core/live-scan.ts'
import { MAX_FILE_BYTES } from '../src/core/refresh-index.ts'
import { findLines } from '../src/core/search.ts'
import type { WorkspaceFile } from '../src/core/tree-changes.ts'

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-sonar-scan-'))
  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function file(root: string, path: string, content: string | Buffer): WorkspaceFile {
  const absolute = join(root, path)
  writeFileSync(absolute, content)
  const stats = statSync(absolute)
  return { path, absolute, mtimeMs: stats.mtimeMs, size: stats.size }
}

const LINES = [
  'const Café_Total = 1',
  'const cafe = invoiceTotal',
  'const café = 2 // total',
  'price.$total CAFE'
]

test('the direct search finds exactly the lines the index finds for the same words', () => {
  const root = folder()
  const scanned = file(root, 'a.ts', LINES.join('\n'))
  const index = openIndex(join(folder(), 'index.sqlite'))
  try {
    replaceFile(index, { path: 'a.ts', mtimeMs: 1, size: 1 }, LINES, [])
    for (const query of ['cafe total', 'CAFÉ', 'Café_Total', 'total', '$total', 'invoice']) {
      const direct = scanLines([scanned], query, 20).matches.map((match) => match.line)
      const indexed = findLines(index, query, 20).map((match) => match.line)

      assert.deepEqual(direct, indexed.sort(), `query "${query}"`)
    }
  } finally {
    index.close()
  }
})

test('words are folded the way the index folds them: case, accents and underscores', () => {
  assert.deepEqual(wordTokens('Café_Total, ÑANDÚ-x.y'), ['cafe_total', 'nandu', 'x', 'y'])
})

test('the direct search skips binary and oversized files and files gone since they were listed', () => {
  const root = folder()
  const binary = file(root, 'logo.bin', Buffer.from([0x6f, 0x6e, 0x65, 0x00]))
  const big = file(root, 'big.ts', `one\n${'x'.repeat(MAX_FILE_BYTES)}`)
  const gone: WorkspaceFile = {
    path: 'gone.ts',
    absolute: join(root, 'gone.ts'),
    mtimeMs: 1,
    size: 3
  }
  const kept = file(root, 'kept.ts', 'export function one() {}\n')

  assert.deepEqual(scanLines([binary, big, gone, kept], 'one', 10).matches, [
    { path: 'kept.ts', line: 1, text: 'export function one() {}' }
  ])
  assert.deepEqual(scanSymbols([binary, big, gone, kept], 'ONE', 10).matches, [
    { path: 'kept.ts', line: 1, name: 'one', kind: 'function' }
  ])
})

test('a direct search past its deadline reads no more files and counts the ones it left', () => {
  const root = folder()
  const files = [file(root, 'a.ts', 'export function one() {}\n'), file(root, 'b.ts', 'one\n')]
  let clock = 0
  const now = (): number => clock++

  const lines = scanLines(files, 'one', 10, { deadline: 0, now })
  const symbols = scanSymbols(files, 'one', 10, { deadline: -1, now })

  assert.deepEqual(lines, {
    matches: [{ path: 'a.ts', line: 1, text: 'export function one() {}' }],
    unread: 1
  })
  assert.deepEqual(symbols, { matches: [], unread: 2 })
})
