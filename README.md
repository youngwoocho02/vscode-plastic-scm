# Plastic SCM Diff Viewer

[한국어 문서](./README.ko.md)

VS Code extension for viewing Plastic SCM (Unity Version Control) pending changes as Git-style diffs — individual file clicks and a scrollable **Multi Diff Editor** that shows every changed file in one view.

## Features

- **Source Control Graph** — browse Plastic branches and merges in VS Code, expand a changeset to compare individual files or use **Open Changes** for the full comparison.
- **Multi Diff Editor** — every pending change in one scrollable view, like Git's "Open All Changes"
- **Single file diff** — click any file in the Source Control sidebar for a standard diff
- **Git-style Added / Deleted views** — added files show "empty → new", deleted files show "old → empty"
- **Lazy base loading** — historical content is fetched only for files opened in a diff
- **Managed content cache** — opened historical revisions are reused across VS Code reloads, scoped by workspace and changeset
- **Changeset diff** — compare any two changesets by number
- **Auto refresh** — change list stays in sync with the workspace

## Requirements

- VS Code 1.86+
- [Plastic SCM / Unity Version Control](https://www.plasticscm.com/) CLI (`cm`) installed and in `PATH`

## Install

### Linux / macOS

```bash
curl -fsSL https://raw.githubusercontent.com/youngwoocho02/plastic-scm-diff-viewer/master/install.sh | sh
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/youngwoocho02/plastic-scm-diff-viewer/master/install.ps1 | iex
```

### Other options

Download `plastic-scm-diff-viewer.vsix` from the [Releases page](https://github.com/youngwoocho02/plastic-scm-diff-viewer/releases) and run:

```bash
code --install-extension plastic-scm-diff-viewer.vsix
```

Or build from source — see [Building](#building).

## Usage

For the native graph, use version 0.2.0 or later of this extension. VS Code currently requires [proposed API access](https://code.visualstudio.com/api/advanced-topics/using-proposed-api). In **Preferences: Configure Runtime Arguments**, include `fedtop.plastic-scm-diff-viewer` in the `enable-proposed-api` array and fully restart VS Code. Without access the extension offers a branch history list. Build from source if the latest release predates this version.

1. Open a folder containing a Plastic SCM workspace. Parent folders also work — subdirectories are scanned for `.plastic/` markers automatically.
2. A **Plastic SCM** group appears in VS Code's Source Control sidebar listing every pending change.
3. Click the **diff-multiple** (🗂) icon in the SCM title bar to open the Multi Diff Editor, or click any individual file for a single-file diff.
4. In **Graph**, **Auto** shows recent repository history. Select branches to restrict results to changesets made on those branches. The workspace marker identifies the loaded changeset. Merge comparisons use the first parent.

### Commands

| Command | Description |
|---|---|
| `Plastic SCM: View All Changes (Multi Diff)` | Open every pending change in the Multi Diff Editor |
| `Plastic SCM: View Changeset Diff` | Compare two changesets by number |
| `Plastic SCM: Refresh` | Manually refresh the change list |
| `Plastic SCM: Clear Content Cache` | Drop the memory and disk content cache (troubleshooting only) |

## Configuration

| Setting | Default | Description |
|---|---|---|
| `plasticDiff.cmPath` | `cm` | Path to the `cm` CLI executable |
| `plasticDiff.hidePureRenames` | `true` | Hide Moved entries with no content change |
| `plasticDiff.hideMetaFiles` | `true` | Hide Unity `.meta` file changes |
| `plasticDiff.autoRefreshInterval` | `10000` | Auto-refresh interval in ms. Refresh lists changes only; file content is fetched when a diff is opened. Set to `0` to disable auto-refresh. |

## How It Works

Plastic SCM is a centralized VCS — historical content lives on a repository server, not in the workspace. Every "show me this file at cs:N" request goes over the wire via `cm cat`. That call is expensive (often 2–4 seconds per file). The extension is a thin adapter that minimizes the wire-round-trip count.

### Data flow (cold refresh)

1. **`cm wi`** — detect the workspace root.
2. Read the loaded changeset and pending files together with `cm status --all --machinereadable --iscochanged` while `cm wi` reads the branch.
3. Apply display filters locally. Graph pages use changeset and merge records. File contents are fetched on demand.

### Diff rendering

- **Changed** → `plastic://path?ref=cs:N` (base) vs `file://path` (workspace)
- **Added** → empty virtual document vs `file://path`
- **Deleted** → `plastic://path?ref=cs:N` vs empty virtual document
- **Moved** → `plastic://oldPath?ref=cs:N` vs `file://newPath`

The `plastic://` URI scheme is served by a `TextDocumentContentProvider` that decodes the `ref` from the query string and calls `cm cat` for that opened file only. Results are cached in memory and under VS Code global storage; only the 10 most recently used changeset cache folders are kept.

### Concurrency

`cm` holds a workspace-level lock, so the extension gates every CLI invocation through a 4-wide semaphore. The limit was chosen by measurement — `limit=4` is reliable in production, `limit=6` works on isolated benchmarks but flakes under concurrent `cm status` load.

Concurrent calls for the same `path#ref` key are coalesced into a single in-flight promise, so repeated diff opens never duplicate work.

## Known Limitations

- **First open of a file diff can be slow** on a remote repository because `cm cat` fetches historical content over the network.
- **Phantom Changed entries** may appear because refresh does not compare every file by default. Use **Clear Identical from Pending** to drop Changed text files that match head after LF normalization (`cm undo` / `cm unco --all` by status, verified with a later `cm status`).
- **Plastic `.private` leftovers** (`Foo.cs.private`, `Foo.cs.private.0`, plus `.meta`) can appear after update/merge collisions. Use **Clear .private Leftovers** to delete those untracked files. Other Private/untracked files are left alone.
- **Binary files** are rendered as UTF-8 decoded strings — non-text files may appear garbled.
- **Multi-root workspaces** — only the first detected Plastic root is monitored.

## Building

```bash
npm install
npm run build
```

Package as `.vsix`:

```bash
npm run package
```

## License

MIT
