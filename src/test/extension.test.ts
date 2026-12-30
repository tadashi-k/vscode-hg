import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { alignBlames, parseAnnotate, parseAnnotateNodes, splitLogBlocks } from '../annotate';
import { toHgUri } from '../contentProvider';
import type { HgExtensionApi } from '../extension';
import { GRAPH_LANE_WIDTH, GRAPH_ROW_HEIGHT } from '../graph';
import { buildCommitRowModels, buildCommitRowSvgs } from '../graphModel';

const HG_TEST_ENV = process.env.HGRCPATH
    ? { ...process.env, HGRCPATH: process.env.HGRCPATH }
    : process.env;

let root: string;
let api: HgExtensionApi;
let autoActivated = false;

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** poll until the condition holds; throws after `ms` so timing failures
 * surface as test errors instead of silent hangs */
async function waitFor(cond: () => boolean, ms = 10000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > ms) {
            throw new Error(`condition not met within ${ms}ms`);
        }
        await sleep(250);
    }
}

function changeNames(): string[] {
    return api.repositories()
        .flatMap(r => [...r.workingGroup.resourceStates, ...r.untrackedGroup.resourceStates])
        .map(r => path.basename(r.resourceUri.fsPath));
}

describe('vscode-hg extension', () => {
    before(async function () {
        this.timeout(30000);
        // dev extensions may get a different publisher id than package.json states
        const ext = vscode.extensions.all.find(e =>
            e.id.endsWith('.vscode-hg') || e.id.endsWith('.mercurial-hg'));
        if (!ext) {
            throw new Error(`vscode-hg extension not found, have: ${vscode.extensions.all.map(e => e.id).join(', ')}`);
        }

        // check natural activation (activation events) BEFORE forcing activate()
        const start = Date.now();
        while (!ext.isActive && Date.now() - start < 15000) {
            await sleep(250);
        }
        autoActivated = ext.isActive;

        api = await ext.activate();

        root = vscode.workspace.workspaceFolders![0].uri.fsPath;
        const run = (args: string[], opts: { ignore?: boolean } = {}): string =>
            (execFileSync('hg', args, {
                cwd: root, env: HG_TEST_ENV,
                stdio: opts.ignore ? 'ignore' : 'pipe'
            }) ?? '').toString();

        // deterministic dirty state, idempotent across repeated test runs
        run(['update', '-q', '-C', '.'], { ignore: true }); // discard leftover edits
        // untrack newfile.py if a previous test run committed it
        if (run(['manifest']).includes('newfile.py')) {
            run(['remove', '--force', 'newfile.py'], { ignore: true });
            run(['commit', '-q', '-m', 'test setup: untrack newfile.py'], { ignore: true });
        }
        fs.writeFileSync(path.join(root, 'newfile.py'), 'print("new file")\n', 'utf8');
        fs.appendFileSync(path.join(root, 'main.py'), '// test-run change\n', 'utf8');

        await sleep(1500); // wait for detection + refresh
    });

    it('auto-activates on workspace open (activation events)', () => {
        if (!autoActivated) {
            throw new Error('extension was not activated by activation events '
                + '(onStartupFinished / workspaceContains) before the tests forced activation');
        }
    });

    it('registers a Mercurial source control for the workspace', () => {
        const repos = api.repositories();
        if (repos.length !== 1) {
            throw new Error(`expected 1 repository, got ${repos.length}`);
        }
        if (!repos[0].root.startsWith(root)) {
            throw new Error(`repository root ${repos[0].root} does not match workspace ${root}`);
        }
    });

    it('detects modified and untracked files', () => {
        const names = changeNames();
        if (!names.includes('main.py')) {
            throw new Error(`main.py not in changes, got: ${names.join(', ')}`);
        }
        if (!names.includes('newfile.py')) {
            throw new Error(`newfile.py not in changes, got: ${names.join(', ')}`);
        }
    });

    it('auto-refreshes on external changes (subfolder file, CLI add)', async function () {
        this.timeout(30000);
        const sub = path.join(root, 'sub');
        fs.mkdirSync(sub, { recursive: true });
        try {
            // file in a SUBFOLDER: the old root-level glob never matched this
            fs.writeFileSync(path.join(sub, 'nested.txt'), 'nested\n', 'utf8');
            await waitFor(() => changeNames().includes('nested.txt'));

            // external `hg add` only rewrites .hg/dirstate (not the store):
            // the old watcher missed it; now it must move into Changes (A)
            execFileSync('hg', ['add', 'sub/nested.txt'], { cwd: root, env: HG_TEST_ENV });
            const repo = api.repositories()[0];
            const working = () => [...repo.workingGroup.resourceStates];
            await waitFor(() => working().some(r => path.basename(r.resourceUri.fsPath) === 'nested.txt'));
            if (repo.untrackedGroup.resourceStates.some(r => path.basename(r.resourceUri.fsPath) === 'nested.txt')) {
                throw new Error('nested.txt still untracked after external hg add');
            }
            // added files carry the contextValue that drives the Forget menu
            const added = working().find(r => path.basename(r.resourceUri.fsPath) === 'nested.txt');
            if (added?.contextValue !== 'hg.added') {
                throw new Error(`added file contextValue is ${String(added?.contextValue)}, expected 'hg.added'`);
            }
        } finally {
            try { execFileSync('hg', ['forget', 'sub/nested.txt'], { cwd: root, env: HG_TEST_ENV, stdio: 'ignore' }); } catch { /* ok */ }
            try { fs.rmSync(sub, { recursive: true, force: true }); } catch { /* ok */ }
        }
    });

    it('decorates resources with git-style SVG letter badges', () => {
        // typed access to resource states
        const api2 = api as unknown as {
            repositories(): Array<{
                workingGroup: { resourceStates: Array<{ resourceUri: vscode.Uri; decorations?: { light?: { iconPath?: unknown }; dark?: { iconPath?: unknown } } }> };
                untrackedGroup: { resourceStates: Array<{ resourceUri: vscode.Uri; decorations?: { light?: { iconPath?: unknown }; dark?: { iconPath?: unknown } } }> };
            }>;
        };
        const all = api2.repositories().flatMap(r =>
            [...r.workingGroup.resourceStates, ...r.untrackedGroup.resourceStates]);
        if (all.length === 0) { throw new Error('no resource states to check'); }
        for (const rs of all) {
            for (const theme of ['light', 'dark'] as const) {
                const icon = rs.decorations?.[theme]?.iconPath;
                if (!(icon instanceof vscode.Uri)) {
                    throw new Error(`${theme} iconPath is not an SVG Uri: ${String(icon)}`);
                }
                if (!/status-icons[\\/](light|dark)[\\/](m|a|r|deleted|untracked)\.svg$/i.test(icon.fsPath)) {
                    throw new Error(`unexpected badge path: ${icon.fsPath}`);
                }
            }
        }
    });

    it('supports hg.countBadge all, tracked and off modes', async function () {
        this.timeout(30000);
        const repo = api.repositories()[0];
        const rootUri = repo.repo.rootUri!;
        const config = vscode.workspace.getConfiguration('hg', rootUri);
        // Use Global (the test instance's isolated user settings) so the
        // test does not create an untracked .vscode/settings.json in the repo.
        const target = vscode.ConfigurationTarget.Global;
        const previous = config.inspect<string>('countBadge')?.globalValue;

        const counts = () => {
            const tracked = repo.stagedGroup.resourceStates.length
                + repo.workingGroup.resourceStates.length;
            const untracked = repo.untrackedGroup.resourceStates.length;
            return { tracked, untracked, all: tracked + untracked };
        };

        try {
            // fixture starts with main.py modified and newfile.py untracked
            await waitFor(() => counts().tracked > 0 && counts().untracked > 0);

            await config.update('countBadge', 'all', target);
            await waitFor(() => repo.repo.count === counts().all);

            await config.update('countBadge', 'tracked', target);
            await waitFor(() => repo.repo.count === counts().tracked);
            if (repo.repo.count === counts().all) {
                throw new Error('tracked count unexpectedly included untracked files');
            }

            await config.update('countBadge', 'off', target);
            await waitFor(() => repo.repo.count === 0);
        } finally {
            await config.update('countBadge', previous, target);
        }
    });

    it('shows branch information', () => {
        const statusOut = execFileSync('hg', ['branch'], { cwd: root, env: HG_TEST_ENV })
            .toString().trim();
        if (!statusOut) { throw new Error('hg branch returned nothing'); }
    });

    it('builds the graphical Graph view in the Source Control area', async function () {
        this.timeout(30000);
        const graph = api.historyGraph();
        if (!graph) { throw new Error('Graph view not created'); }
        await graph.refresh();
        const rows = graph.rows();
        const nodes = rows.filter(r => r.node);
        if (nodes.length < 3) {
            throw new Error(`expected at least 3 revisions in graph, got ${nodes.length}`);
        }
        if (!nodes.every(n => n.node!.node.length === 12)) {
            throw new Error('unexpected node hash format in graph rows');
        }
        // the sample repo has a feature branch merged into default
        const hasMergeArt = rows.some(r => r.art.includes('\\') || r.art.includes('/'));
        if (!hasMergeArt) {
            throw new Error('expected branch/merge art (\\ or /) in graph, got: '
                + rows.map(r => r.art).join(' | '));
        }
    });

    it('resolves the Graph webview view in the Source Control area', async function () {
        this.timeout(40000);
        const graph = api.historyGraph();
        if (!graph) { throw new Error('Graph webview provider not created'); }
        if (graph.isResolved) { return; }
        await vscode.commands.executeCommand('workbench.view.scm');
        await vscode.commands.executeCommand('hg.graph.focus');
        await waitFor(() => graph.isResolved, 20000);
    });

    it('shows a diff when a file in Changes is clicked', async function () {
        this.timeout(30000);
        await vscode.commands.executeCommand('hg.refresh');
        await sleep(1500);

        const repo = api.repositories()[0];
        const mainUri = vscode.Uri.file(path.join(root, 'main.py'));

        // 1) the resource state must carry a diff command (what clicking triggers)
        const state = repo.workingGroup.resourceStates
            .find(s => path.basename(s.resourceUri.fsPath) === 'main.py');
        if (!state?.command) {
            throw new Error('main.py resource state has no command attached');
        }
        await vscode.commands.executeCommand(
            state.command.command, ...(state.command.arguments ?? [])
        );

        // 2) the hg: content provider must serve parent-revision content
        const doc = await vscode.workspace.openTextDocument(toHgUri(root, 'main.py', '.'));
        const expected = execFileSync('hg', ['cat', '-r', '.', '--', 'main.py'],
            { cwd: root, env: HG_TEST_ENV }).toString();
        if (doc.getText() !== expected) {
            throw new Error('hg: provider content does not match `hg cat -r . main.py`\n'
                + `provider: ${JSON.stringify(doc.getText().slice(0, 100))}\n`
                + `hg:       ${JSON.stringify(expected.slice(0, 100))}`);
        }
        void mainUri;
    });

    it('refreshes quick-diff original resource after commit (gutter indicators)', async function () {
        this.timeout(30000);
        const repo = api.repositories()[0];
        const mainUri = vscode.Uri.file(path.join(root, 'main.py'));
        const cts = new vscode.CancellationTokenSource();
        const token = cts.token;
        const qdp = repo.repo.quickDiffProvider!;

        try {
            await repo.refresh();
            const origBefore = await qdp.provideOriginalResource!(mainUri, token);
            if (!(origBefore instanceof vscode.Uri)) {
                throw new Error('quickDiffProvider returned no original resource for main.py');
            }
            // Pre-load the pre-commit original model (under the old URI) so a
            // stale cache would be observable if the URI did not change.
            const docBefore = await vscode.workspace.openTextDocument(origBefore);
            const textBefore = docBefore.getText();
            const workBefore = fs.readFileSync(mainUri.fsPath, 'utf8');
            if (textBefore === workBefore) {
                throw new Error('expected main.py to differ from its parent before commit');
            }

            await repo.commit('test quick-diff refresh after commit', [mainUri]);
            await waitFor(() => !repo.workingGroup.resourceStates
                .some(r => r.resourceUri.fsPath === mainUri.fsPath));

            const origAfter = await qdp.provideOriginalResource!(mainUri, token);
            if (!(origAfter instanceof vscode.Uri)) {
                throw new Error('quickDiffProvider returned no original resource after commit');
            }
            if (origAfter.toString() === origBefore.toString()) {
                throw new Error(`quick-diff original URI did not change after commit: ${origAfter}`);
            }
            const expectedNode = execFileSync('hg', ['log', '-r', '.', '--template', '{node}'],
                { cwd: root, env: HG_TEST_ENV }).toString().trim();
            if (origAfter.fragment !== expectedNode) {
                throw new Error(`original URI fragment ${origAfter.fragment} != parent node ${expectedNode}`);
            }

            const docAfter = await vscode.workspace.openTextDocument(origAfter);
            const workAfter = fs.readFileSync(mainUri.fsPath, 'utf8');
            if (docAfter.getText() !== workAfter) {
                throw new Error('new quick-diff original content does not match committed working copy');
            }
            // the old open hg: model is allowed to keep its historical snapshot
            if (docBefore.getText() !== textBefore) {
                throw new Error('pre-commit snapshot model unexpectedly mutated');
            }
        } finally {
            cts.dispose();
            // later staging tests expect main.py to be modified in Changes
            fs.appendFileSync(mainUri.fsPath, '// restore dirty state for staging tests\n', 'utf8');
            await repo.refresh();
            await waitFor(() => repo.workingGroup.resourceStates
                .some(r => r.resourceUri.fsPath === mainUri.fsPath));
        }
    });

    it('opens untracked files on click instead of diffing', async function () {
        this.timeout(30000);
        const repo = api.repositories()[0];
        const state = repo.untrackedGroup.resourceStates
            .find(s => path.basename(s.resourceUri.fsPath) === 'newfile.py');
        if (!state) { throw new Error('newfile.py is not in the Untracked Files group'); }
        if (state.command?.command !== 'hg.openFile') {
            throw new Error(`untracked row command is ${state.command?.command}, expected hg.openFile`);
        }

        await vscode.commands.executeCommand(
            state.command.command, ...(state.command.arguments ?? [])
        );
        await waitFor(() =>
            vscode.window.activeTextEditor?.document.uri.fsPath === state.resourceUri.fsPath);
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    });

    it('contributes inline action icons for Changes and Untracked Files rows', () => {
        const ext = vscode.extensions.all.find(e =>
            e.id.endsWith('.vscode-hg') || e.id.endsWith('.mercurial-hg'))!;
        const pkg = ext.packageJSON as {
            contributes: {
                commands: Array<{ command: string; icon?: string }>;
                menus: Record<string, Array<{ command: string; when: string; group: string }>>;
            };
        };
        const iconOf = (id: string) =>
            pkg.contributes.commands.find(c => c.command === id)?.icon;
        const expectedIcons: Record<string, string> = {
            'hg.openFile': '$(go-to-file)',
            'hg.revert': '$(discard)',
            'hg.deleteFile': '$(discard)',
            'hg.stage': '$(add)',
            'hg.add': '$(add)'
        };
        for (const [command, icon] of Object.entries(expectedIcons)) {
            if (iconOf(command) !== icon) {
                throw new Error(`unexpected ${command} icon: ${iconOf(command)} (expected ${icon})`);
            }
        }

        const menu = pkg.contributes.menus['scm/resourceState/context'];
        const expectedInline = [
            { command: 'hg.openFile', when: 'scmProvider == hg && scmResourceGroup == working', group: 'inline@1' },
            { command: 'hg.revert', when: 'scmProvider == hg && scmResourceGroup == working && scmResourceState != hg.added', group: 'inline@2' },
            { command: 'hg.stage', when: 'scmProvider == hg && scmResourceGroup == working', group: 'inline@3' },
            { command: 'hg.openFile', when: 'scmProvider == hg && scmResourceGroup == untracked', group: 'inline@1' },
            { command: 'hg.deleteFile', when: 'scmProvider == hg && scmResourceGroup == untracked', group: 'inline@2' },
            { command: 'hg.add', when: 'scmProvider == hg && scmResourceGroup == untracked', group: 'inline@3' }
        ];
        for (const expected of expectedInline) {
            const found = menu.some(e => e.command === expected.command
                && e.group === expected.group && e.when === expected.when);
            if (!found) {
                throw new Error(`missing inline menu ${JSON.stringify(expected)}`);
            }
        }
    });

    it('opens a file via the inline Open File command arguments', async function () {
        this.timeout(30000);
        const repo = api.repositories()[0];
        const state = repo.workingGroup.resourceStates
            .find(s => path.basename(s.resourceUri.fsPath) === 'main.py');
        if (!state) { throw new Error('main.py is not in the Changes group'); }

        await vscode.commands.executeCommand('hg.openFile', state);
        await waitFor(() =>
            vscode.window.activeTextEditor?.document.uri.fsPath === state.resourceUri.fsPath);
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    });

    it('sizes graph SVGs to 22px per lane and renders webview commit rows', async function () {
        this.timeout(40000);
        const graph = api.historyGraph();
        if (!graph) { throw new Error('Graph view not created'); }
        await graph.refresh();
        await sleep(300);
        const items = graph.viewItems();
        const commits = items.filter(i => i.kind === 'commit');
        if (commits.length < 3) {
            throw new Error(`expected at least 3 commit rows, got ${commits.length}`);
        }
        // no separate blank/edge rows for S-curves: one row per commit only
        if (items.length !== graph.rows().filter(r => r.node).length || items.length !== commits.length) {
            throw new Error(`expected only commit rows (${graph.rows().filter(r => r.node).length}), got ${items.length}`);
        }
        for (const item of items) {
            const ty = parseFloat(item.svg.match(/translate\(0, (-?[\d.]+)\)/)?.[1] ?? '0');
            const localCys = [...item.svg.matchAll(/<circle[^>]*\bcy="([\d.]+)"/g)]
                .map(m => parseFloat(m[1]) + ty);
            if (localCys.length === 0 || !localCys.every(cy => cy === GRAPH_ROW_HEIGHT / 2)) {
                throw new Error(`commit dot is not centered in its row: ${item.svg}`);
            }
        }
        const first = commits[0].node;
        if (!first?.desc || !first.user || !first.node || typeof first.rev !== 'number') {
            throw new Error(`commit row lacks desc/user/rev/node: ${JSON.stringify(first)}`);
        }
        const expectedWidth = 6 + 16 * graph.iconLanes();
        for (const item of items) {
            if (!item.svg.includes(`width="${expectedWidth}"`) ||
                !item.svg.includes(`height="${GRAPH_ROW_HEIGHT}"`) ||
                !item.svg.includes(`viewBox="0 0 ${expectedWidth} ${GRAPH_ROW_HEIGHT}"`)) {
                throw new Error(`graph row SVG width does not match ${expectedWidth}: ${item.svg.slice(0, 120)}`);
            }
        }
        if (graph.payload().iconWidth !== expectedWidth) {
            throw new Error(`payload iconWidth ${graph.payload().iconWidth} !== ${expectedWidth}`);
        }
        // the whole graph (incl. the merged feature branch) needs more
        // than one lane: all lanes must fit inside the icon-width SVG
        if (graph.iconLanes() < 2) {
            throw new Error(`expected >= 2 lanes for a branched repo, got ${graph.iconLanes()}`);
        }
        const commitRows = graph.rows().filter(r => r.node);
        for (let idx = 0; idx < commitRows.length; idx++) {
            const art = commitRows[idx].art;
            const col = [...art].findIndex(ch => ch === 'o' || ch === '@' || ch === 'x');
            const expectedCx = 3 + ((col + 1) * GRAPH_LANE_WIDTH) / 2;
            const cxs = [...items[idx].svg.matchAll(/<circle[^>]*\bcx="([\d.]+)"/g)].map(m => parseFloat(m[1]));
            if (!cxs.some(cx => Math.abs(cx - expectedCx) < 0.01)) {
                throw new Error(`dot cx mismatch for art ${JSON.stringify(art)}: ${items[idx].svg}`);
            }
        }
        const html = graph.renderHtml();
        if (!html.includes('Content-Security-Policy') || !html.includes('--hg-graph-w')) {
            throw new Error('webview HTML is missing CSP or dynamic graph-width style');
        }
        // expanding a commit lazily lists its changed files
        const files = await graph.changedFiles(first.node);
        void files;
    });

    it('connects branch lanes vertically and draws S-curves without blank rows', () => {
        const mk = (art: string, rev?: number) => ({
            art,
            ...(rev !== undefined
                ? { node: { rev, node: String(rev), branch: 'default', user: 'u', date: '', desc: `c${rev}` } }
                : {})
        });
        const rows = [
            mk('@   ', 4), mk('|\\'), mk('| o ', 3), mk('| |'), mk('| o ', 2), mk('|/'), mk('o   ', 1)
        ];
        const svgs = buildCommitRowSvgs(rows, 2);
        if (svgs.length !== 4) {
            throw new Error(`expected 4 commit-only row SVGs, got ${svgs.length}`);
        }
        for (const svg of svgs) {
            if (svg.includes('stroke="undefined"') || svg.includes('NaN')) {
                throw new Error(`invalid SVG stroke/coordinate: ${svg}`);
            }
        }
        // branch commits (index 1 and 2, lane 1 at x = 3 + 24 = 27 when laneW=16)
        // must have a vertical lane-1 line in the interval between them
        const lane1Line = '<line x1="27"';
        if (!svgs[1].includes(lane1Line) || !svgs[2].includes(lane1Line)) {
            throw new Error(`lane-1 vertical line missing between branch commits: ${svgs[1]} / ${svgs[2]}`);
        }
        // merge and branch-out intervals must contain S-curves (cubic paths)
        if (!svgs[0].includes('<path') || !svgs[2].includes('<path')) {
            throw new Error('expected S-curve paths in fork and merge intervals');
        }
        // icon width: 6 + 16*lanes -> 22px for 1 lane, 38px for 2 lanes
        const linear = buildCommitRowSvgs([mk('o ', 0), mk('o ', 1)].reverse(), 1);
        if (!linear[0].includes('width="22"') || !svgs[0].includes('width="38"')) {
            throw new Error('icon width should be 6 + 16 * lanes');
        }
        // expanded commit file blocks keep vertical lane lines passing through them
        const models = buildCommitRowModels(rows, 2);
        // models[1] is the first branch commit, whose files sit between it and
        // the next branch commit on the same lane (a straight two-lane interval)
        if (!models[1].passSvg.includes('x1="11"') || !models[1].passSvg.includes('x1="27"')) {
            throw new Error(`expanded branch commit should continue both lanes: ${models[1].passSvg}`);
        }
        if (models[3].passSvg !== '') {
            throw new Error('oldest commit must not draw dangling lines below its files');
        }
    });

    it('lists changed files per commit and diffs a file at that revision', async function () {
        this.timeout(30000);
        const graph = api.historyGraph();
        if (!graph) { throw new Error('Graph view not created'); }
        await graph.refresh();

        const commits = graph.rows().filter(r => r.node);
        const target = commits.find(r => r.node!.desc.includes('integration test'));
        if (!target?.node) { throw new Error('no suitable commit found in graph'); }

        // expanding the commit lists its changed files
        const files = await graph.changedFiles(target.node.node);
        if (files.length === 0) {
            throw new Error('changedFiles() returned no files for the commit');
        }

        // clicking a file opens the diff at that commit (parent -> commit)
        const first = files[0];
        await vscode.commands.executeCommand(
            'hg.showFileDiffAtRevision',
            root, first.path, target.node!.rev, target.node.node, first.status
        );
    });

    it('parses hg annotate -u -d -q output into per-line blame prefixes', () => {
        // real format of `hg annotate -u -d -q`: user, short date, ': ', code
        const out = [
            'tadashi 2025-01-14: first line',
            'alice 2024-12-31: second line',
            '',
            'no-separator-line'
        ].join('\n');
        const hints = parseAnnotate(out);
        if (hints.length !== 2) {
            throw new Error(`expected 2 hints, got ${hints.length}: ${JSON.stringify(hints)}`);
        }
        if (hints[0] !== 'tadashi 2025-01-14') {
            throw new Error(`unexpected first hint: ${hints[0]}`);
        }
        if (hints[1] !== 'alice 2024-12-31') {
            throw new Error(`unexpected second hint: ${hints[1]}`);
        }
        // dates can contain ': ' inside? no - hg output separates with ': ' once,
        // but the separator itself must be found at the FIRST occurrence
        if (parseAnnotate('').length !== 0) {
            throw new Error('empty output must parse to no hints');
        }
    });

    it('right-aligns blame prefixes to a common column', () => {
        const out = alignBlames(['bob 2026-02-08', 'kobayasi 2026-03-28']);
        // longest = 'kobayasi 2026-03-28' (19 chars), so pad 19-14 = 5 spaces
        if (out[0] !== '     bob 2026-02-08' || out[1] !== 'kobayasi 2026-03-28') {
            throw new Error(`unexpected alignment: ${JSON.stringify(out)}`);
        }
        if (out[0].length !== out[1].length) {
            throw new Error('aligned prefixes must have equal length');
        }
        if (JSON.stringify(alignBlames([])) !== '[]') {
            throw new Error('empty input must stay empty');
        }
    });

    it('splits batched hg log -v output into per-revision blocks with localized labels', () => {
        // hg labels are localized (e.g. Japanese "チェンジセット" instead of
        // "changeset"); block detection must not depend on the label text
        const output = [
            'チェンジセット:   0:aaaaaaaaaaaa',
            'ユーザー:         User One',
            '要約:             first',
            '',
            'チェンジセット:   1:bbbbbbbbbbbb',
            'ユーザー:         User Two',
            '要約:             second: not a header',
            ''
        ].join('\n');
        const blocks = splitLogBlocks(output);
        if (blocks.size !== 2) {
            throw new Error(`expected 2 blocks, got ${blocks.size}`);
        }
        if (![...blocks.keys()].find(k => k === 'aaaaaaaaaaaa')) {
            throw new Error('missing block for aaaaaaaaaaaaa');
        }
        // a description line containing "label:" must not split the block
        const second = blocks.get('bbbbbbbbbbbb') ?? '';
        if (!second.includes('second: not a header')) {
            throw new Error('block content broken by description line');
        }
    });

    it('keeps parent: lines inside their block (merge commits)', () => {
        // `hg log -v` prints "parent: <rev>:<hex>" lines right after the
        // changeset header of merge commits; those must NOT start a new
        // block (the symptom was hover popups showing only "changeset:")
        const output = [
            'changeset:   289:bfb8c4ac737d',
            'parent:      286:a7dd1bf66bcc',
            'user:        Tadashi <x@example.com>',
            'date:        Sat Mar 14 19:37:20 2026 +0100',
            'files:       src/foo.ts',
            'description:',
            'merge something',
            '',
            'changeset:   176:c40b3faef3a6',
            'user:        bot <bot@example.com>',
            'date:        Sat Feb 28 20:31:57 2026 +0000',
            'files:       src/bar.ts',
            'description:',
            'other commit',
            ''
        ].join('\n');
        const blocks = splitLogBlocks(output);
        if (blocks.size !== 2) {
            throw new Error(`expected 2 blocks, got ${blocks.size}`);
        }
        if (blocks.has('a7dd1bf66bcc')) {
            throw new Error('parent line wrongly split off as its own block');
        }
        const merge = blocks.get('bfb8c4ac737d') ?? '';
        for (const expected of ['parent:', 'user:', 'date:', 'files:', 'merge something']) {
            if (!merge.includes(expected)) {
                throw new Error(`merge block lost "${expected}": ${JSON.stringify(merge)}`);
            }
        }
    });

    it('parses hg annotate -c -q output into per-line nodes', () => {
        const out = [
            '3f5a0d1c2b3e: first',
            '9c8b7a6f5e4d: second',
            'no-node-here',
            ''
        ].join('\n');
        const nodes = parseAnnotateNodes(out);
        if (JSON.stringify(nodes) !== JSON.stringify(['3f5a0d1c2b3e', '9c8b7a6f5e4d'])) {
            throw new Error(`unexpected nodes: ${JSON.stringify(nodes)}`);
        }
        if (parseAnnotateNodes('').length !== 0) {
            throw new Error('empty output must parse to no nodes');
        }
    });

    it('stages and unstages a modified file into the Staged Changes group', async function () {
        this.timeout(30000);
        const repo = api.repositories()[0];
        const main = vscode.Uri.file(path.join(root, 'main.py'));

        await vscode.commands.executeCommand('hg.stage', main);
        const staged = repo.stagedGroup.resourceStates.map(r => path.basename(r.resourceUri.fsPath));
        const working = repo.workingGroup.resourceStates.map(r => path.basename(r.resourceUri.fsPath));
        if (!staged.includes('main.py') || working.includes('main.py')) {
            throw new Error(`main.py not staged: staged=[${staged}] working=[${working}]`);
        }

        await vscode.commands.executeCommand('hg.unstage', main);
        const working2 = repo.workingGroup.resourceStates.map(r => path.basename(r.resourceUri.fsPath));
        if (repo.stagedGroup.resourceStates.length !== 0 || !working2.includes('main.py')) {
            throw new Error(`main.py not back in Changes after unstage: ` +
                `staged=${repo.stagedGroup.resourceStates.length} working=[${working2}]`);
        }
    });

    it('commits only the staged changes when the staged group is not empty', async function () {
        this.timeout(30000);
        const repo = api.repositories()[0];
        await vscode.commands.executeCommand('hg.stage', vscode.Uri.file(path.join(root, 'main.py')));

        await vscode.commands.executeCommand('hg.commit', 'staged-only commit from integration test');
        await sleep(500); // post-commit refresh

        const log = execFileSync('hg', ['log', '-l', '1', '--template', '{desc}'],
            { cwd: root, env: HG_TEST_ENV }).toString();
        if (!log.includes('staged-only commit from integration test')) {
            throw new Error(`staged-only commit not found in log, got: ${log}`);
        }
        const status = execFileSync('hg', ['status', '-mardu'],
            { cwd: root, env: HG_TEST_ENV }).toString();
        if (/^M main\.py$/m.test(status)) {
            throw new Error(`main.py still modified after staged-only commit: ${status}`);
        }
        if (!/^\? newfile\.py$/m.test(status)) {
            throw new Error(`untracked newfile.py must remain uncommitted, got: ${status}`);
        }
        if (repo.stagedGroup.resourceStates.length !== 0) {
            throw new Error('staged group not emptied after commit');
        }
        // re-create dirty state for the commit-all test below
        fs.appendFileSync(path.join(root, 'main.py'), '// test-run change\n', 'utf8');
    });

    it('stages an untracked file by hg add-ing it and unstages it back', async function () {
        this.timeout(30000);
        const repo = api.repositories()[0];
        const newfile = vscode.Uri.file(path.join(root, 'newfile.py'));

        await vscode.commands.executeCommand('hg.stage', newfile);
        const status = execFileSync('hg', ['status', '-mardu'],
            { cwd: root, env: HG_TEST_ENV }).toString();
        if (!/^A newfile\.py$/m.test(status)) {
            throw new Error(`newfile.py was not hg add'ed on stage, got: ${status}`);
        }
        const staged = repo.stagedGroup.resourceStates.map(r => path.basename(r.resourceUri.fsPath));
        if (!staged.includes('newfile.py')) {
            throw new Error(`newfile.py not in staged group, got: [${staged}]`);
        }

        await vscode.commands.executeCommand('hg.unstage', newfile);
        const working = repo.workingGroup.resourceStates.map(r => path.basename(r.resourceUri.fsPath));
        if (!working.includes('newfile.py')) {
            throw new Error(`newfile.py not back in Changes after unstage: [${working}]`);
        }
        // restore untracked state for the commit-all test below
        execFileSync('hg', ['forget', 'newfile.py'], { cwd: root, env: HG_TEST_ENV });
    });

    it('commits all tracked changes via hg.commit, leaving untracked files out', async function () {
        this.timeout(30000);
        await vscode.commands.executeCommand('hg.commit', 'test commit from integration test');
        await sleep(1500); // wait for post-commit refresh

        const names = changeNames();
        if (names.length !== 1 || !names.includes('newfile.py')) {
            throw new Error(
                `expected only untracked newfile.py to remain after commit, got: ${names.join(', ')}`);
        }
        const log = execFileSync('hg', ['log', '-l', '1', '--template', '{desc}'],
            { cwd: root, env: HG_TEST_ENV }).toString();
        if (!log.includes('test commit from integration test')) {
            throw new Error(`commit not found in log, got: ${log}`);
        }
    });

    // visual check: with HG_VISUAL=1, stage one file of each badge color
    // (M/A/D/?) in the SCM view and hold the window open so a screen
    // capture can record the badge rendering
    it('visual: opens the SCM view for screen capture', async function () {
        if (process.env.HG_VISUAL !== '1') { this.skip(); }
        this.timeout(30000);
        const runv = (args: string[]): string =>
            (execFileSync('hg', args, { cwd: root, env: HG_TEST_ENV }) ?? '').toString();
        const ignore = (args: string[]) => { try { runv(args); } catch { /* ok */ } };
        runv(['update', '-q', '-C', '.']);
        fs.appendFileSync(path.join(root, 'main.py'), '// visual change\n', 'utf8');  // M yellow
        fs.writeFileSync(path.join(root, 'added.py'), 'x\n', 'utf8');
        ignore(['add', 'added.py']);                                                  // A green
        fs.unlinkSync(path.join(root, 'd.txt'));                                      // D red
        fs.writeFileSync(path.join(root, 'newfile.py'), 'print("new file")\n', 'utf8'); // ? grey
        // populate the Staged Changes group for the capture
        await vscode.commands.executeCommand('hg.stage',
            vscode.Uri.file(path.join(root, 'main.py')),
            vscode.Uri.file(path.join(root, 'added.py')));
        await sleep(1500); // wait for the extension refresh
        await vscode.commands.executeCommand('workbench.view.scm');
        // show the hidden-by-default Repositories section so the row with
        // the branch badge is visible in the capture
        try { await vscode.commands.executeCommand('workbench.scm.repositories.focus'); } catch { /* view not available */ }
        // expand the newest commit in the Graph view so its changed-file
        // rows (with their status badges) are visible in the capture
        await vscode.commands.executeCommand('hg.graph.revealLatest');
        console.log('[visual] SCM view opened, holding window open...');
        await sleep(12000);
        // restore clean state so other test runs are not polluted
        ignore(['update', '-q', '-C', '.']);
        ignore(['forget', 'added.py']);
        try { fs.unlinkSync(path.join(root, 'added.py')); } catch { /* ok */ }
    });

    after(function () {
        // re-create dirty state so manual testing keeps something to look at
        try {
            fs.appendFileSync(path.join(root, 'main.py'), '// test-run change\n', 'utf8');
        } catch { /* ignore */ }
        void api;
    });
});
