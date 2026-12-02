# Git worktrees and shared folders

Several worktrees of this repo (`contracts`, `contracts-ul9`,
`contracts-tooling-fix`) share one `node_modules`: each worktree's
`node_modules` is a link to `contracts\node_modules`. That folder holds npm's
workspace links back into the main checkout (`tariff-registry`,
`ebt\settle-flow`).

## Rule: never remove a folder that contains a link into a shared folder

`git worktree remove --force`, `rm -rf` and `Remove-Item -Recurse` can follow a
Windows junction or symlink and delete the target's contents.

- On 2026-12-01 a scratch worktree with a `node_modules` junction was removed
  with `--force`. It emptied the shared `node_modules`, then followed the
  workspace links and deleted the main checkout's `tariff-registry\` and
  `ebt\settle-flow\`.
- Tracked files came back with `git restore`. Ignored files there
  (`deployment.json`, `midnight-level-db\`, `.env`) did not.

Before removing a folder:

1. **Unlink first.** Remove each link on its own, without touching its target:
   - cmd: `rmdir <link>`
   - PowerShell: `(Get-Item <link>).Delete()`
   - Git Bash: `rm <link>`, with no trailing slash and no `-r`
2. **Check nothing is left.** `Get-ChildItem -Recurse -Attributes ReparsePoint <folder>`
   (or `find <folder> -type l`) must list nothing.
3. **Then remove** the folder or the worktree.

Better: give a scratch worktree its own `npm ci` (on another drive if C: is
tight), or run the script from an existing worktree, rather than linking a
shared folder into it.

## Restoring the shared install

From the main checkout: `npm ci` (its own `package-lock.json`). This recreates
the workspace links. Then rerun the suites in each worktree you use.

## Temp files on F:

F: has no NTFS ACLs. Tests that check owner-only secret files fail when
`TMP` / `TEMP` point at F:: `tooling/tests/jubjub-keygen`, `preprod-inputs`,
`private-state-password` and `wallet-state` (`*.test.mjs`). Run the test suites with the
default (C:) temp; scratch output and logs can go to a scratch folder on F:.
