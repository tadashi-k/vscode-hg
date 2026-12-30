# Development

## Setup

```bash
npm install
npm run compile
```

Then press **F5** in VS Code to launch an Extension Development Host with the
extension loaded. Open a folder containing a Mercurial repository.

## Testing

### Manual testing (F5)

1. Open this project in VS Code, press **F5** (launches an Extension
   Development Host with the extension loaded)
2. Open a Mercurial repository in the dev host, e.g. the sample repo at
   `../hg-example-repo` (regenerate with: `hg init`, commit something,
   then modify a file and create an untracked one)
3. Check the Source Control view (Staged Changes / Changes / Untracked
   Files), the status-bar branch indicator, and try staging, committing,
   diffing, adding, and reverting files

### Automated integration tests

Tests run the extension inside a real VS Code instance (downloaded to
`.vscode-test/`) with the sample repo opened as the workspace:

```bash
npm test          # compiles, then runs vscode-test
npx vscode-test   # without recompiling
```

Config lives in `.vscode-test.mjs` (tests in `src/test/`, sample repo at
`../hg-example-repo`, mocha BDD ui, `HGRCPATH` pointing to
`../.hg-test-hgrc` so commits can run). The tests verify SCM registration,
status detection (modified + untracked), branch info, the webview graph,
the SCM-area graph webview view, staged-changes behavior (stage/unstage,
staged-only commit, staging untracked files), and end-to-end commit
through the `hg.commit` command.

Note: dev extensions can get a different publisher id than the one in
package.json, so tests look the extension up by name suffix
(`.vscode-hg` / `.mercurial-hg`) and use the API the extension returns
from `activate()`.

### Visual screenshot capture

```bash
HG_VISUAL=1 npm test
```

The last test is skipped unless `HG_VISUAL=1`; it then prepares a dirty
repo state with one file per badge color (M/A/D/?), stages files so all
SCM groups are populated, opens the Source Control view and holds the
window open for ~12 seconds so a screen capture can be recorded
(used for the screenshot in the README). An automated full-screen capture
helper lives at `scripts/capture.ps1`:

```bash
HG_VISUAL=1 npx vscode-test &
sleep 45   # wait for the SCM view to open and hold
powershell -ExecutionPolicy Bypass -File scripts/capture.ps1 -out images/scm-view.png
```

## Building a VSIX

```bash
npx @vscode/vsce package
```
