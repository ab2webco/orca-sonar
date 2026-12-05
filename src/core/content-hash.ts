import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const GIT_OUTPUT_LIMIT = 256 * 1024 * 1024

/** Regular and executable files; a symlink's blob holds its target path, not the content read. */
const CONTENT_MODES = new Set(['100644', '100755'])

/**
 * Git's blob id for this content with CRLF line ends as LF, as git stores a text file a
 * Windows checkout writes with CRLF, so the hash Sonar computes and git's blob id compare equal.
 * Lines are split on CRLF or LF, so content that differs only there indexes the same.
 */
export function blobHash(content: Buffer): string {
  const normalized = content.includes('\r\n')
    ? Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
    : content
  return createHash('sha1')
    .update(`blob ${String(normalized.length)}\0`)
    .update(normalized)
    .digest('hex')
}

/**
 * Blob ids of the tracked files whose working copy git sees as unmodified, without reading them.
 * `diff-files` never writes git's index, unlike `status`. Empty when git fails.
 */
export async function cleanBlobIds(root: string): Promise<Map<string, string>> {
  const options = {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: GIT_OUTPUT_LIMIT
  } as const
  try {
    const [staged, modified] = await Promise.all([
      execFileAsync('git', ['ls-files', '-s', '-z'], options),
      execFileAsync('git', ['diff-files', '--name-only', '-z'], options)
    ])
    const dirty = new Set(modified.stdout.split('\0'))
    const ids = new Map<string, string>()
    for (const entry of staged.stdout.split('\0')) {
      // `<mode> <blob> <stage>\t<path>`
      const tab = entry.indexOf('\t')
      const [mode, blob, stage] = entry.slice(0, tab).split(' ')
      const path = entry.slice(tab + 1)
      if (tab > 0 && stage === '0' && CONTENT_MODES.has(mode ?? '') && blob && !dirty.has(path)) {
        ids.set(path, blob)
      }
    }
    return ids
  } catch {
    return new Map()
  }
}
