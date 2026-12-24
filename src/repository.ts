import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { HgStatus, parseStatus, runHg, showHgError } from './hg';
import { relPathInRepo, toHgUri } from './contentProvider';
import { StatusIcons } from './statusIcons';

type CountBadgeMode = 'all' | 'tracked' | 'off';

export class HgRepository implements vscode.Disposable {
    readonly root: string;
    readonly repo: vscode.SourceControl;

    /** fired when the working-directory parent revision changes (external
     * commit, update, merge, pull), so views like Graph can reload */
    onChangeParents?: () => void;

    readonly stagedGroup: vscode.SourceControlResourceGroup;
    readonly workingGroup: vscode.SourceControlResourceGroup;
    readonly untrackedGroup: vscode.SourceControlResourceGroup;

    /** git-like staged list: repo-relative paths with forward slashes.
     * Mercurial has no index, so this is purely the extension's own state
     * (in memory only; it is re-intersected with `hg status` on refresh). */
    private readonly stagedRel = new Set<string>();

    private branchItem: vscode.StatusBarItem;
    private disposables: vscode.Disposable[] = [];
    private watcher?: vscode.FileSystemWatcher;
    private timer?: NodeJS.Timeout;
    /** refresh() coalescing: re-run once when events arrive mid-refresh */
    private refreshing = false;
    private refreshPending = false;
    /** last seen .hg/dirstate p1+p2 nodeids (hex), for onChangeParents */
    private lastParents?: string;
    /** full hex node id of parent p1, for cache-busting quick-diff URIs */
    private parentNode?: string;


    constructor(
        private readonly hgPath: string,
        rootUri: vscode.Uri,
        private readonly autoRefresh: boolean,
        /** git-style letter badges per status code (see statusIcons.ts) */
        private readonly iconUris?: StatusIcons
    ) {
        this.root = rootUri.fsPath;

        this.repo = vscode.scm.createSourceControl('hg', 'Mercurial', rootUri);
        this.repo.acceptInputCommand = { command: 'hg.commit', title: 'Commit' };

        // gutter diff decorations against the parent revision, like the Git extension
        this.repo.quickDiffProvider = {
            provideOriginalResource: (uri: vscode.Uri): vscode.Uri | undefined => {
                if (uri.scheme !== 'file') { return undefined; }
                const rel = relPathInRepo(this.root, uri);
                // Use the immutable p1 node hash (not '.') in the URI: VS Code's
                // quick-diff model only swaps in a fresh original document when
                // originalResource's URI string changes. With '#.', the cached
                // hg: model kept pre-commit text and the added/changed gutter
                // markers survived commits.
                return rel ? toHgUri(this.root, rel, this.parentNode ?? '.') : undefined;
            }
        };

        this.branchItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
        this.disposables.push(this.branchItem);

        // created first so the SCM view renders the groups in git's order:
        // Staged Changes, Changes, Untracked Files; empty groups are hidden
        this.stagedGroup = this.repo.createResourceGroup('staged', 'Staged Changes');
        this.workingGroup = this.repo.createResourceGroup('working', 'Changes');
        this.untrackedGroup = this.repo.createResourceGroup('untracked', 'Untracked Files');
        for (const g of [this.stagedGroup, this.workingGroup, this.untrackedGroup]) {
            g.hideWhenEmpty = true;
        }

        this.repo.inputBox.placeholder = 'Commit message (Mercurial)';

        this.disposables.push(
            vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('hg.countBadge', this.repo.rootUri)) {
                    this.updateCountBadge();
                }
            })
        );

        if (this.autoRefresh) {
            // root-wide native watching, like the Git extension: matches every
            // depth and file type (VS Code applies files.watcherExclude) and
            // also covers .hg/dirstate, which external hg commands (add,
            // remove, update, commit, ...) rewrite. A previous version watched
            // a hardcoded `{.hg/store/**,*.py,...}` glob, which only matched
            // top-level files of listed types and never fired in practice.
            const pattern = new vscode.RelativePattern(rootUri, '**');
            this.watcher = vscode.workspace.createFileSystemWatcher(pattern);
            this.disposables.push(this.watcher);
            const onChange = () => this.scheduleRefresh();
            this.disposables.push(
                this.watcher.onDidChange(onChange),
                this.watcher.onDidCreate(onChange),
                this.watcher.onDidDelete(onChange)
            );
        }

        this.disposables.push(this.repo);
    }

    /** Absolute path for a repo-relative path */
    abs(rel: string): string {
        return path.join(this.root, rel);
    }

    async refresh(): Promise<void> {
        // events arriving mid-refresh just mark it stale; the finally block
        // re-runs it once, so bursts (big pull/commit) collapse to one rerun
        if (this.refreshing) { this.refreshPending = true; return; }
        this.refreshing = true;
        try {
            const [branch, statusOut] = await Promise.all([
                runHg(this.hgPath, this.root, ['branch']),
                runHg(this.hgPath, this.root, ['status', '-mardu'])
            ]);

            const statuses = parseStatus(statusOut);
            const b = branch.trim();
            const dirty = statuses.length > 0;
            this.branchItem.text = `$(git-branch) hg:${b || 'default'}`;
            this.branchItem.tooltip = `Mercurial branch: ${b || 'default'}\n${this.root}`;
            this.branchItem.show();

            // branch shown right of the repository name in the SCM
            // "Repositories" row, like the Git extension: the row's toolbar
            // renders the provider's statusBarCommands ("$(git-branch) master*")
            this.repo.statusBarCommands = [{
                command: 'hg.checkoutBranch',
                title: `$(git-branch) ${b || 'default'}${dirty ? '*' : ''}`,
                tooltip: `Mercurial branch: ${b || 'default'}${dirty ? ' (with changes)' : ''}`,
                arguments: [this]
            }];

            // files staged here but no longer differing from the parent
            // (reverted, committed elsewhere, ...) are pruned silently
            for (const rel of [...this.stagedRel]) {
                if (!statuses.some(s => s.path === rel)) { this.stagedRel.delete(rel); }
            }
            const staged = statuses.filter(s => this.stagedRel.has(s.path));
            const unstaged = statuses.filter(s => !this.stagedRel.has(s.path));

            // Update parentNode BEFORE resourceStates: publishing new
            // resourceStates fires onDidChangeResources, which triggers
            // QuickDiffModel to re-query provideOriginalResource immediately.
            // dirstate bytes 0..20 are p1 (20 bytes), bytes 20..40 are p2.
            let parentsChanged = false;
            try {
                const dirstate = await fs.promises.readFile(
                    path.join(this.root, '.hg', 'dirstate'));
                this.parentNode = dirstate.subarray(0, 20).toString('hex');
                const parents = dirstate.subarray(0, 40).toString('hex');
                parentsChanged = this.lastParents !== undefined && parents !== this.lastParents;
                this.lastParents = parents;
            } catch { /* dirstate unreadable: keep previous parentNode */ }

            this.stagedGroup.resourceStates = staged.map(s => this.toResourceState(s));
            this.workingGroup.resourceStates = unstaged
                .filter(s => s.code !== '?')
                .map(s => this.toResourceState(s));
            this.untrackedGroup.resourceStates = unstaged
                .filter(s => s.code === '?')
                .map(s => this.toResourceState(s));
            this.updateCountBadge();

            // fire when the working-directory parent changes (external
            // commit, update, merge, ...) so views like Graph can reload
            if (parentsChanged) {
                this.onChangeParents?.();
            }
        } catch (err) {
            showHgError(err);
        } finally {
            this.refreshing = false;
            if (this.refreshPending) {
                this.refreshPending = false;
                this.scheduleRefresh();
            }
        }
    }

    private updateCountBadge(): void {
        const mode = vscode.workspace
            .getConfiguration('hg', this.repo.rootUri)
            .get<CountBadgeMode>('countBadge', 'all');
        const tracked = this.stagedGroup.resourceStates.length
            + this.workingGroup.resourceStates.length;
        const untracked = this.untrackedGroup.resourceStates.length;

        // Keep this explicit (rather than undefined on 'off') so VS Code
        // does not add the resource states to the aggregate SCM badge.
        this.repo.count = mode === 'off' ? 0
            : mode === 'tracked' ? tracked
            : tracked + untracked;
    }

    private toResourceState(s: HgStatus): vscode.SourceControlResourceState {
        const fileUri = vscode.Uri.file(this.abs(s.path));
        // git-style letter badge if available (rendered at the row's right
        // end like the Git extension); fall back to a codicon glyph
        const icons = this.iconUris?.get(s.code);
        const icon = {
            M: 'diff-modified',
            A: 'diff-added',
            R: 'diff-removed',
            '!': 'diff-removed',
            '?': 'new-file',
            C: 'circle-outline'
        }[s.code] ?? 'warning';

        return {
            resourceUri: fileUri,
            // matched by `scmResourceState` in scm/resourceState/context
            // when-clauses (e.g. added files offer "Forget" instead of
            // "Revert Changes"); always set so `!=` comparisons work
            contextValue: s.code === 'A' ? 'hg.added' : 'hg.tracked',
            // untracked files have no parent revision to diff against:
            // clicking them opens the working file directly
            command: s.code === '?'
                ? { command: 'hg.openFile', title: 'Open File', arguments: [fileUri] }
                : s.code !== 'R'
                    ? { command: 'hg.showDiff', title: 'Show Diff', arguments: [this, fileUri] }
                    : undefined,
            decorations: {
                iconPath: icons?.light ?? new vscode.ThemeIcon(icon),
                light: icons ? { iconPath: icons.light } : undefined,
                dark: icons ? { iconPath: icons.dark } : undefined,
                strikeThrough: s.code === 'R' || s.code === '!',
                tooltip: `(${s.code}) ${s.path}`
            }
        };
    }

    scheduleRefresh(): void {
        // events during an in-flight refresh only mark it stale (handled in
        // refresh's finally block); otherwise debounce bursts to one run
        if (this.refreshing) { this.refreshPending = true; return; }
        if (this.timer) { clearTimeout(this.timer); }
        this.timer = setTimeout(() => { void this.refresh(); }, 500);
    }

    /** Refresh that resolves only once the resource groups are up to date.
     * refresh() on its own can be a silent no-op - it just marks
     * refreshPending and returns when a watcher-triggered refresh is
     * already running, leaving the actual group update detached behind
     * scheduleRefresh's 500 ms debounce. Commands that mutate the repo
     * (stage/unstage/commit/...) must not return before the SCM groups
     * reflect them, so they wait the queue out and then refresh fully. */
    private async refreshAndWait(): Promise<void> {
        // force a rerun of any in-flight refresh, then wait it out
        for (let i = 0; (this.refreshing || this.refreshPending) && i < 200; i++) {
            this.refreshPending = true;
            await new Promise(r => setTimeout(r, 25));
        }
        // the rerun may have armed the debounce timer: fire it now
        if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
        await this.refresh();
    }

    async commit(message: string, files?: vscode.Uri[]): Promise<void> {
        if (!message.trim()) {
            vscode.window.showWarningMessage('Mercurial: commit message is empty');
            return;
        }
        const args = ['commit', '-m', message, '--quiet'];
        let targets: string[] | undefined;
        if (files && files.length > 0) {
            targets = files.map(u => u.fsPath);
        } else if (this.stagedRel.size > 0) {
            // git-like staged-only commit: pass the staged paths to hg.
            // Intersect with the current status first so stale entries
            // cannot abort hg with "file not tracked".
            const statusOut = await runHg(this.hgPath, this.root, ['status', '-mardu']);
            const present = new Set(parseStatus(statusOut).map(s => s.path));
            for (const rel of [...this.stagedRel]) {
                if (!present.has(rel)) { this.stagedRel.delete(rel); }
            }
            targets = [...this.stagedRel].map(rel => this.abs(rel));
        }
        if (targets && targets.length > 0) {
            args.push('--', ...targets);
        }
        try {
            await runHg(this.hgPath, this.root, args, { stdin: message });
            await this.refreshAndWait();
            this.repo.inputBox.value = '';
        } catch (err) {
            showHgError(err);
        }
    }

    async add(files: vscode.Uri[]): Promise<void> {
        const rels = files.map(u => path.relative(this.root, u.fsPath));
        try {
            await runHg(this.hgPath, this.root, ['add', '--', ...rels]);
            await this.refreshAndWait();
        } catch (err) {
            showHgError(err);
        }
    }

    /** repo-relative path in hg's forward-slash format */
    private relPath(uri: vscode.Uri): string {
        return path.relative(this.root, uri.fsPath).replace(/\\/g, '/');
    }

    /** git-like staging: remember the files for the next commit; untracked
     * ones are hg add'ed so a path-limited commit can include them */
    async stage(files: vscode.Uri[]): Promise<void> {
        if (files.length === 0) { return; }
        const rels = files.map(u => this.relPath(u));
        try {
            const statusOut = await runHg(this.hgPath, this.root, ['status', '-u', '--', ...rels]);
            const unknown = parseStatus(statusOut).map(s => s.path);
            if (unknown.length > 0) {
                await runHg(this.hgPath, this.root, ['add', '--', ...unknown]);
            }
            for (const rel of rels) { this.stagedRel.add(rel); }
            await this.refreshAndWait();
        } catch (err) {
            showHgError(err);
        }
    }

    /** git-like unstaging: drop the files from the staged list. A file that
     * was hg add'ed only for staging stays tracked and moves back to Changes. */
    async unstage(files: vscode.Uri[]): Promise<void> {
        for (const u of files) { this.stagedRel.delete(this.relPath(u)); }
        await this.refreshAndWait();
    }

    async revert(files: vscode.Uri[]): Promise<void> {
        const rels = files.map(u => path.relative(this.root, u.fsPath));
        try {
            await runHg(this.hgPath, this.root, ['revert', '--no-backup', '--', ...rels]);
            await this.refreshAndWait();
        } catch (err) {
            showHgError(err);
        }
    }

    /** hg forget: untrack added files (content stays on disk) */
    async forget(files: vscode.Uri[]): Promise<void> {
        const rels = files.map(u => path.relative(this.root, u.fsPath));
        for (const u of files) { this.stagedRel.delete(this.relPath(u)); }
        try {
            await runHg(this.hgPath, this.root, ['forget', '--', ...rels]);
            await this.refreshAndWait();
        } catch (err) {
            showHgError(err);
        }
    }

    async clean(): Promise<void> {
        try {
            await runHg(this.hgPath, this.root, ['purge']);
            await this.refreshAndWait();
        } catch {
            // fall back: purge extension may not be enabled
            showHgError(new Error('hg purge failed. Is the "purge" extension enabled? Run: hg config extensions.purge='));
        }
    }

    async showDiff(fileUri: vscode.Uri): Promise<void> {
        const rel = relPathInRepo(this.root, fileUri);
        if (!rel) {
            vscode.window.showWarningMessage(`Mercurial: ${fileUri.fsPath} is not inside repository ${this.root}`);
            return;
        }
        const original = toHgUri(this.root, rel, this.parentNode ?? '.');
        const title = `Mercurial: ${rel} (parent) ↔ working`;
        await vscode.commands.executeCommand('vscode.diff', original, fileUri, title);
    }

    static async detect(
        hgPath: string,
        folder: vscode.WorkspaceFolder,
        autoRefresh: boolean,
        iconUris?: StatusIcons
    ): Promise<HgRepository | undefined> {
        try {
            await fs.promises.access(path.join(folder.uri.fsPath, '.hg'), fs.constants.F_OK);
        } catch {
            return undefined;
        }
        // verify hg is actually available
        try {
            await runHg(hgPath, folder.uri.fsPath, ['root']);
        } catch (err) {
            console.error(`[vscode-hg] hg not found for ${folder.uri.fsPath}:`, err);
            return undefined;
        }
        return new HgRepository(hgPath, folder.uri, autoRefresh, iconUris);
    }

    dispose(): void {
        this.branchItem.hide();
        if (this.timer) { clearTimeout(this.timer); }
        for (const d of this.disposables) { d.dispose(); }
        this.disposables = [];
    }
}
