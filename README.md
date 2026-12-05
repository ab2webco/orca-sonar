# Sonar for Orca Lab

Sonar lets your agents find where something lives in a repository without
grep. It keeps a search index of each worktree and answers a lookup with only
`path:line` and the matching line, so agents spend far fewer tokens looking
around. It saves tokens, not time: a lookup is no quicker than grep.

- `orca sonar find invoice total`: lines that contain every word.
- `orca sonar symbol parseInvoice`: where a function, class, interface, type or
  enum with that exact name is declared.

The indexes live in Orca's data folder, never inside your repository. Sonar
never touches `.gitignore`, `.claude/`, `CLAUDE.md`, `AGENTS.md` or your git
configuration, so `git status` stays the same.

## What you get when you enable it

- **Settings → Plugins → Sonar**: two switches and every local workspace's
  index.
  - _Agents can use Sonar_: when on, Claude Code and Codex learn about Sonar
    (see below). When off, that is taken out again, `orca sonar find` and
    `symbol` refuse and tell the agent to use `rg` or `grep`. Indexes and panels
    keep working.
  - _Build the index in the background_: lets Orca index a new worktree as soon
    as it is created, so the first search does not wait. It never runs while
    agents are switched off.
  - For each workspace: files, symbols, its share of the repository's shared
    index (shown once per repository), when it was last indexed, and a
    **Rebuild** (or **Build index**) button that starts right away on Orca
    builds that let a panel run its plugin's commands, and is queued on older
    ones.
- **A Sonar page in the left sidebar** with usage over the last 30 days:
  queries per day (`find` and `symbol`), average query time, results returned,
  workspaces indexed, and an **estimated** saving in tokens and bytes versus
  grep, with the formula it uses.
- **One palette command**, _Sonar: Refresh_, which updates both panels and runs
  any rebuild you queued.
- **The `orca-sonar` skill**, which tells agents when to use `orca sonar`
  instead of grep, and what to do when it is switched off or missing.

### How agents learn about Sonar

Orca gives a plugin's skill only to an agent that asks for it by name, so on
its own an agent never finds out Sonar exists. While _Agents can use Sonar_ is
on, the plugin therefore puts itself where agents look, on macOS, Linux and
Windows alike:

- **Claude Code**: in `~/.claude` (or `CLAUDE_CONFIG_DIR`) and in every Claude
  account Orca manages, it copies the skill to `skills/orca-sonar/` and adds one
  `PreToolUse` hook to `settings.json`. When an agent is about to search for a
  plain name or plain words with Grep, `rg`, `grep` or `git grep`, the hook
  tells it the matching `orca sonar` command, once per session. It never blocks
  a search, and stays silent for regular expressions, for a grep that filters
  another command's output, and once Sonar is switched off or uninstalled.
- **Codex**: it copies the skill to `skills/orca-sonar/` in `~/.codex` (or
  `CODEX_HOME`) and in every Codex account Orca manages.

This happens when the plugin's worker starts, which is on the first agent
activity after Orca starts or after an update, so the copies follow the
installed version. Only what Sonar wrote is ever changed: other hooks and
settings are kept as they are, and a `skills/orca-sonar` folder Sonar did not
create is left alone. Switching _Agents can use Sonar_ off takes both out
again, as does `node bin/orca-sonar.ts agents remove`. Orca runs no code when
a plugin is uninstalled, so switch agents off first if you want the copies
gone; otherwise the hook stays silent and the skill tells agents to use grep.

Both panels follow Orca's language (Spanish or English) and theme. Because the
plugin ships a skill, Orca asks for your consent again on every update.

## Requirements

- Orca Lab 1.4.160 or newer.
- Node.js 24 or newer on `PATH` (Sonar runs TypeScript directly and uses
  Node's built-in SQLite).
- Git on `PATH`, for repositories and worktrees.
- Orca's `orca` command on `PATH`; Sonar uses it to list your workspaces.
- For agents: an Orca build that includes the `orca sonar` command. Until yours
  does, the panels say so and agents keep using grep; the switches are saved
  and apply as soon as it does.

## Check that it works

1. Enable Sonar in **Settings → Plugins** and accept the permissions.
2. Run _Sonar: Refresh_ from the command palette (or wait for the next agent
   activity). The Sonar card in Settings lists your local workspaces.
3. Press **Build index** on one of them (on an older Orca, then run
   _Sonar: Refresh_). The first build of a large repository can take from
   seconds to a few minutes; later updates only re-read files that changed, and a binary or
   oversized file is read again only after it changes. Files are written 500 at a time, so a
   build that is stopped keeps what it finished and the next one goes on from there.
4. From a terminal in that worktree, run `orca sonar symbol <a function you
know>`. You should get its `path:line` back, and the lookup shows up on the
   Sonar page in the sidebar.

### Why the panels wait for activity

Orca starts a plugin's background worker for a palette command or an event,
such as an agent changing state. So the panels refresh on the next agent
activity, and _Sonar: Refresh_ refreshes them at once. **Rebuild** runs
_Sonar: Refresh_ itself on Orca builds that let a panel run its plugin's
commands; on older ones it is queued until the next activity. The switches take
effect on the very next `orca sonar` command.

### How a search stays fast and current

A `find` or `symbol` never updates the index and never waits for an update.
It compares the files with the index (modification time and size, the same
test an update uses), leaves out what the index holds for files changed or
deleted since, and reads up to 200 changed files (16 MB) itself. So an edit
you just made is found, and a deleted file is never returned. When there is
more to read than that, or the comparison runs past 1.5 s on a slow disk, the
answer says how many files it could not check and may miss matches in. In
`--json` output the `freshness` field says the same: `current`, `unchecked`
and, when it applies, a `reason`.

When the index is behind, the search starts `orca-sonar index --background`
and does not wait for it. With no index at all yet, the search reads the files
itself for up to 2 s and says so. The background update stops at once while
another process is updating the index, and does nothing while _Agents can use
Sonar_ is off. It is not the warm-up, so the _Build the index in the
background_ switch does not stop it.

Only one Sonar process updates a repository's index at a time, and searches
only read it, so searches and an update can run at once. `orca sonar index`
waits its turn.

## How the saving is estimated

For each lookup Sonar compares what it printed with what an agent would have
read with grep and then opening the files that hold the results:

```text
baseline = grep output (path:line:text per matching line, up to 2,000 lines)
         + size of the files holding Sonar's results
saving   = baseline − Sonar's output, never below 0
tokens   ≈ saving ÷ 4 bytes
```

It is an estimate, not a measurement. Sonar records the command, the time
taken, the number of results and these byte counts for each lookup, never the
words searched for, and keeps 90 days.

## Command line

The plugin is also a plain command line, which is what `orca sonar` runs:

```sh
node bin/orca-sonar.ts status            # what the index holds, without changing it
node bin/orca-sonar.ts index             # bring the index up to date
node bin/orca-sonar.ts find <words...>   # lines that contain every word
node bin/orca-sonar.ts symbol <name>     # declarations with this exact name
node bin/orca-sonar.ts usage             # how agents used Sonar in the last 30 days
node bin/orca-sonar.ts prune             # delete the indexes of workspaces that no longer exist
node bin/orca-sonar.ts agents install    # teach Claude Code and Codex to use Sonar
node bin/orca-sonar.ts agents remove     # take that out again
```

Options: `--root <path>` (default: current folder), `--limit <n>` (default 20),
`--json`, `--warmup` (for `index`: skip when the background build is switched
off), `--background` (for `index`: skip while another process updates the index
or agents are switched off), `--stdin` (for `status`: one workspace root per line; for `prune`: the index
paths of the live workspaces), `-h`/`--help`.
Orca's own background build runs `index` with `ORCA_SONAR_WARMUP=1` in the
environment, which works like `--warmup`. Messages follow Orca's language
setting.

## What gets indexed

Every file git tracks or would track (ignored files such as `node_modules` are
skipped), except binary files and files larger than 1 MB. Symbols are
extracted from TypeScript, JavaScript and Python declarations.

The worktrees of a repository share one index. It keeps each distinct file
content once, under its content hash (git's blob id), and each worktree keeps
only which of its paths holds which content, so uncommitted changes in one
worktree never show up in another, and a second worktree adds little more than
the files that differ. A new worktree's first build reads only the files whose
content the index does not hold yet: git supplies the hashes of unmodified
tracked files without reading them, and Sonar hashes the rest itself, in plain
folders too. A file whose modification time changed but whose content did not,
after a checkout for example, is not indexed again. A search never creates an
index, so a worktree is searched directly until its first build finishes.

The index keeps each searchable line's text once, so it takes roughly 1.7 times
the size of the code it covers (about 210 MB for a 17,000-file, 127 MB
repository). When an update changes the index format, the old index is deleted
on first use and rebuilt. A worktree's own index file, from before the shared index, is still
searched until its first build in the shared index finishes, and then deleted.

Each repository's index is a SQLite file at
`<Orca data folder>/plugins-data/ab2web.orca-sonar/index/<repo>/store.sqlite`,
where `<repo>` is a hash (the data folder is `~/Library/Application Support/orca`
on macOS, `%APPDATA%\orca` on Windows and `~/.config/orca` on Linux). It
records the folders it belongs to, and it does not outlive them: each time the
panels refresh (see _Why the panels wait for activity_), Sonar takes out the
worktrees whose folders no longer exist, with the content only they held, and
gives the space back; the index of a repository whose folders are all gone is
deleted. An index file built
before 0.2.3 records no folder, so it is deleted only when it belongs to none
of the worktrees Orca lists.

## Development

```sh
npm ci
npm run lint
npm run typecheck
npm test
```

To time Sonar against `git grep` on a repository (full build, warm lookups, a lookup right
after edits, and the first lookup in a new worktree), in throwaway worktrees and a throwaway
data folder:

```sh
node scripts/benchmark.ts --repo <git repository> --find "two words" --symbol SomeName
```

Screenshots of both panels in every state, at 1440, 768, 390 and 320 px, light
and dark, Spanish and English. Playwright and the images live outside the
plugin folder, because Orca hashes and copies everything inside it:

```sh
npm --prefix ../.orca-sonar-deps install playwright@1.59.1   # once
npm run screenshots                                          # PNGs in ../.orca-sonar-screenshots
```

The script fails when a state does not show its text, shows text it must not,
scrolls sideways, or a click does not write what the worker expects.

## License

MIT. See [LICENSE](LICENSE).
