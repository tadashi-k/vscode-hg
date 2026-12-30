# vscode-hg

Mercurial source control integration for VS Code, providing an experience
similar to the built-in Git extension.

## Screenshot

![vscode-hg in action](images/screenshot.png)
- Staged Changes, Changes, Untracked Files
- Graph view
- Annotate and hover

## Features

- Source Control view with **Staged Changes**, **Changes** and **Untracked
  Files** groups (empty groups are hidden, like the Git extension)
- Git-like staging without Mercurial's index: **stage/unstage individual
  files or whole groups** (context menu or group-header `+`/`−` buttons);
  untracked files are `hg add`ed automatically when staged
- Smart commit via the SCM input box: commits **only the staged changes**
  when the staged group is non-empty, **all changes** otherwise (or pass
  specific files to commit just those)
- Git-style status letter badges (M/A/R/D/?) with Git's decoration colors at
  the right end of each row
- Add untracked files, revert changes, open files, purge untracked files
  (`hg purge`); **Changes** rows have inline **Open File**, **Revert
  Changes** (hidden for newly added files) and **Stage Changes** (`+`)
  icons; **Untracked Files** rows have inline **Open File**, **Delete**
  and **Add** (`+`) icons; clicking an untracked file opens it directly
- Inline diff against the parent revision (`hg diff`-style view), both by
  clicking a file in the SCM view and via editor **gutter diff
  decorations** (through `quickDiffProvider`, like the Git extension)
- **Annotate (blame)**: line-age prefixes beside the line numbers with
  per-line hover tooltips (author, date, changeset), toggled per editor
- Show repository history (`hg log`)
- **History graph view**: colored revision graph with branches/merges.
  Click a changeset to see its changed files; click a file to see the
  side-by-side diff *at that commit* (parent → changeset, via revset
  expressions like `p1(<node>)`). Right-click for details / whole-commit
  diff / `hg update -r` / copy commit hash or message
- **Graph view in the Source Control area**: like the built-in Git
  extension's Source Control Graph — a `Graph` section appears next to
  Repositories/Changes. Rendered as a webview so each row can show a full
  SVG graph column sized `6 + 16 * lanes` px with colored lanes and dots (branches/merges
  drawn as smooth curves, not ASCII art).
  Click a commit to expand its changed files (M/A/R badges); click a file
  to open the side-by-side diff *at that commit*. Right-click for
  details / whole-commit diff / `hg update -r`. Toggle with
  `hg.showGraphInView`
- Branch name in the SCM view label, with quick branch switching
  (`hg.update`-style picker)
- Automatic refresh on file changes

See [development.md](development.md) for build, test and packaging
instructions.

## Requirements

- Mercurial (`hg`) on your PATH, or set `hg.path` in settings
- VS Code 1.99+

## Current limitations (roadmap toward full Git-parity)

- Single root repository per workspace folder (multi-root works folder-wise)
- No shelve, uncommit, rebase, or bookmarks UI yet
- No push/pull or phase handling

## Configuration

| Setting | Default | Description |
| ------- | ------- | ----------- |
| `hg.enabled` | `true` | Enable/disable the integration |
| `hg.path` | `"hg"` | Path to the hg executable |
| `hg.autoRefresh` | `true` | Refresh status automatically on file changes |
| `hg.countBadge` | `"all"` | Source Control count badge: `"all"` (all changes including untracked), `"tracked"` (exclude untracked files), or `"off"` (no badge) |

## Attribution

The extension icon is the Mercurial logo, downloaded from
[SVG Repo](https://www.svgrepo.com/svg/373835/mercurial)
(file_type_mercurial, free-to-use per SVG Repo's licensing terms).

## License

[MIT](LICENSE)
