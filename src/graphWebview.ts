import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { ChangesetFile } from './graph';
import { GraphWebviewPayload, HgGraphModel } from './graphModel';
import { showFileDiffAtRevision, showRevisionDetails, showRevisionDiff, updateToRevision } from './revisions';

interface WebviewMessage {
    type: 'ready' | 'refresh' | 'loadFiles' | 'details' | 'commitDiff' | 'update'
        | 'copyHash' | 'copyMessage' | 'fileDiff';
    rev?: number;
    node?: string;
    desc?: string;
    path?: string;
    status?: string;
}

/**
 * The Mercurial history graph as a webview view in the Source Control area.
 * Unlike a native TreeView (whose icon is forced into a 16px box), this renders
 * each `hg log -G` row as an inline SVG sized (6 + 16 * lanes) px next to text.
 */
export class HgGraphWebviewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    static readonly viewId = 'hg.graph';

    private view?: vscode.WebviewView;
    private readonly model: HgGraphModel;
    private refreshChain: Promise<void> = Promise.resolve();
    private pendingReveal = false;
    private readonly disposables: vscode.Disposable[] = [];
    private viewDisposables: vscode.Disposable[] = [];

    constructor(
        private readonly hgPath: string,
        private readonly getRepoRoots: () => string[],
        onRepoChange: (cb: () => void) => vscode.Disposable,
        private readonly onReposRefresh: () => Promise<void>
    ) {
        this.model = new HgGraphModel(hgPath, getRepoRoots);
        this.disposables.push(onRepoChange(() => { void this.refresh(); }));
    }

    get isResolved(): boolean {
        return this.view !== undefined;
    }

    rows() {
        return this.model.rows();
    }

    iconLanes(): number {
        return this.model.iconLanes();
    }

    async changedFiles(node: string): Promise<ChangesetFile[]> {
        return this.model.changedFiles(node);
    }

    viewItems() {
        return this.model.viewItems();
    }

    payload(): GraphWebviewPayload {
        return this.model.payload();
    }

    resolveWebviewView(
        view: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        token: vscode.CancellationToken
    ): void {
        this.disposeViewListeners();
        this.view = view;
        view.webview.options = { enableScripts: true, localResourceRoots: [] };

        const messageSub = view.webview.onDidReceiveMessage(msg => {
            void this.onMessage(msg as WebviewMessage);
        });
        const disposeSub = view.onDidDispose(() => {
            if (this.view === view) {
                this.view = undefined;
            }
            this.disposeViewListeners();
        });
        this.viewDisposables = [messageSub, disposeSub];
        token.onCancellationRequested(() => this.disposeViewListeners(), undefined, this.viewDisposables);

        view.webview.html = this.renderHtml();
    }

    /** Refresh from hg and push the new graph to the webview (serialized) */
    refresh(): Promise<void> {
        const run = this.refreshChain.then(async () => {
            await this.model.refresh();
            await this.pushGraph();
        });
        this.refreshChain = run.then(() => undefined, () => undefined);
        return run;
    }

    /** Expand and scroll to the newest commit (used by hg.graph.revealLatest) */
    async revealLatest(): Promise<void> {
        this.pendingReveal = true;
        if (!this.view) {
            await vscode.commands.executeCommand('workbench.view.scm');
            await vscode.commands.executeCommand('hg.graph.focus');
        } else {
            this.view.show(true);
        }
        await this.refresh();
    }

    private async pushGraph(): Promise<void> {
        if (!this.view) { return; }
        await this.view.webview.postMessage({ type: 'graph', payload: this.model.payload() });
        if (this.pendingReveal) {
            await this.view.webview.postMessage({ type: 'revealLatest' });
            this.pendingReveal = false;
        }
    }

    private async onMessage(msg: WebviewMessage): Promise<void> {
        if (!msg || typeof msg.type !== 'string') { return; }
        const root = this.getRepoRoots()[0];
        try {
            switch (msg.type) {
                case 'ready':
                    await this.pushGraph();
                    return;
                case 'refresh':
                    await this.refresh();
                    return;
                case 'loadFiles': {
                    if (!msg.node || !root) { return; }
                    const files = await this.model.changedFiles(msg.node);
                    await this.view?.webview.postMessage({
                        type: 'files', node: msg.node, files
                    });
                    return;
                }
            }

            if (!root) { return; }
            switch (msg.type) {
                case 'details':
                    if (msg.rev !== undefined && msg.node) {
                        await showRevisionDetails(this.hgPath, root, msg.rev, msg.node);
                    }
                    break;
                case 'commitDiff':
                    if (msg.rev !== undefined && msg.node) {
                        await showRevisionDiff(this.hgPath, root, msg.rev, msg.node);
                    }
                    break;
                case 'update':
                    if (msg.rev !== undefined) {
                        await updateToRevision(this.hgPath, root, msg.rev);
                        await this.onReposRefresh();
                        await this.refresh();
                    }
                    break;
                case 'copyHash':
                    if (msg.node) {
                        await vscode.env.clipboard.writeText(msg.node);
                    }
                    break;
                case 'copyMessage':
                    if (msg.desc !== undefined) {
                        await vscode.env.clipboard.writeText(msg.desc.split('\n')[0].trim());
                    }
                    break;
                case 'fileDiff':
                    if (msg.rev !== undefined && msg.node && msg.path) {
                        await showFileDiffAtRevision(
                            this.hgPath, root, msg.path, msg.rev, msg.node, msg.status ?? 'M');
                    }
                    break;
            }
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            if (!/nothing changed/i.test(text)) {
                vscode.window.showErrorMessage(`Mercurial: ${text}`);
            }
        }
    }

    /** Full HTML document (also inspected by integration tests) */
    renderHtml(): string {
        const nonce = crypto.randomBytes(16).toString('hex');
        const cspSource = this.view?.webview.cspSource ?? "'self'";
        const initialJson = JSON.stringify(this.model.payload()).replace(/</g, '\\u003c');

        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src ${cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
${this.styles()}
</style>
</head>
<body>
<div id="list" aria-label="Mercurial history graph"></div>
<script nonce="${nonce}">
const INITIAL_PAYLOAD = ${initialJson};
${this.script()}
</script>
</body>
</html>`;
    }

    private styles(): string {
        return `
:root { color-scheme: light dark; }
html, body { margin: 0; padding: 0; }
body {
    color: var(--vscode-sideBar-foreground, var(--vscode-foreground));
    background: var(--vscode-sideBar-background, transparent);
    font-family: var(--vscode-font-family, sans-serif);
    font-size: var(--vscode-font-size, 12px);
    user-select: none;
}
#list { padding: 2px 0; }
.row {
    display: flex;
    align-items: center;
    height: 22px;
    line-height: 22px;
    box-sizing: border-box;
    padding-right: 8px;
}
.row.edge { pointer-events: none; }
.art {
    flex: 0 0 var(--hg-graph-w, 22px);
    width: var(--hg-graph-w, 22px);
    height: 22px;
    display: block;
}
.art svg { display: block; }
.row.commit { cursor: pointer; }
.row.commit:hover { background: var(--vscode-list-hoverBackground); }
.row.commit.selected {
    background: var(--vscode-list-activeSelectionBackground);
    color: var(--vscode-list-activeSelectionForeground);
}
.label {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: baseline;
    gap: 8px;
    overflow: hidden;
    white-space: nowrap;
}
.title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.author {
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    flex-shrink: 0;
    max-width: 40%;
    overflow: hidden;
    text-overflow: ellipsis;
}
.files {
    position: relative;
    padding-bottom: 3px;
}
.files-items {
    position: relative;
}
.pass-art {
    position: absolute;
    top: 0;
    left: 0;
    bottom: 0;
    height: 100%;
    width: var(--hg-graph-w, 22px);
    pointer-events: none;
}
.file {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 22px;
    line-height: 22px;
    padding-right: 8px;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
}
.file:hover { background: var(--vscode-list-hoverBackground); }
.badge { font-weight: bold; width: 14px; text-align: center; flex-shrink: 0; }
.badge-M { color: var(--vscode-hgDecoration-modifiedResourceForeground, #c9a53a); }
.badge-A { color: var(--vscode-hgDecoration-addedResourceForeground, #81b88b); }
.badge-R, .badge-\\! { color: var(--vscode-hgDecoration-removedResourceForeground, #c74e59); }
.badge-\\? { color: var(--vscode-hgDecoration-untrackedResourceForeground, #9d9d9d); }
.file-name { overflow: hidden; text-overflow: ellipsis; }
.file-dir {
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
}
.empty {
    padding: 8px 12px;
    color: var(--vscode-descriptionForeground);
}
.menu {
    position: fixed;
    z-index: 100;
    display: flex;
    flex-direction: column;
    min-width: 180px;
    padding: 4px;
    background: var(--vscode-menu-background);
    color: var(--vscode-menu-foreground);
    border: 1px solid var(--vscode-menu-border, transparent);
    border-radius: 5px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
}
.menu button {
    background: transparent;
    color: inherit;
    border: none;
    text-align: left;
    padding: 4px 10px;
    font: inherit;
    border-radius: 3px;
    cursor: pointer;
}
.menu button:hover {
    background: var(--vscode-menu-selectionBackground);
    color: var(--vscode-menu-selectionForeground);
}
.menu hr {
    border: none;
    border-top: 1px solid var(--vscode-menu-separatorBackground, rgba(128,128,128,0.35));
    margin: 3px 2px;
}
`;
    }

    private script(): string {
        // Runs inside the webview. Text is written via textContent only.
        return `
const vscode = acquireVsCodeApi();
const list = document.getElementById('list');
const saved = vscode.getState() || {};
const expanded = new Set(Array.isArray(saved.expanded) ? saved.expanded : []);
const filesCache = new Map();
const pendingFiles = new Set();
let payload = INITIAL_PAYLOAD;
let selectedNode = saved.selectedNode || null;
let openMenu = null;

function saveState() {
    vscode.setState({ expanded: Array.from(expanded), selectedNode });
}

function basename(p) {
    const parts = String(p).split(/[\\\\/]/);
    return parts[parts.length - 1] || p;
}
function dirname(p) {
    const norm = String(p).replace(/\\\\/g, '/');
    const idx = norm.lastIndexOf('/');
    return idx > 0 ? norm.slice(0, idx) : '';
}

function closeMenu() {
    if (openMenu) { openMenu.remove(); openMenu = null; }
}

function renderFileList(node, files) {
    const host = list.querySelector('.files[data-owner="' + CSS.escape(node) + '"]');
    if (!host) { return; }
    // Only clear the file-item container: .pass-art (the vertical lane lines)
    // lives alongside it and must survive async file list refreshes.
    let container = host.querySelector('.files-items');
    if (!container) {
        container = document.createElement('div');
        container.className = 'files-items';
        host.appendChild(container);
    }
    container.textContent = '';
    if (!files || files.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.style.paddingLeft = payload.iconWidth + 'px';
        empty.textContent = 'No changed files';
        container.appendChild(empty);
        return;
    }
    for (const f of files) {
        const row = document.createElement('div');
        row.className = 'file';
        row.style.paddingLeft = (payload.iconWidth + 8) + 'px';
        row.title = f.path;

        const badge = document.createElement('span');
        badge.className = 'badge badge-' + f.status;
        badge.textContent = f.status === '!' ? 'D' : f.status;
        row.appendChild(badge);

        const name = document.createElement('span');
        name.className = 'file-name';
        name.textContent = basename(f.path);
        row.appendChild(name);

        const dir = dirname(f.path);
        if (dir) {
            const dirEl = document.createElement('span');
            dirEl.className = 'file-dir';
            dirEl.textContent = dir;
            row.appendChild(dirEl);
        }

        row.addEventListener('click', ev => {
            ev.stopPropagation();
            const commit = payload.items.find(i => i.node && i.node.node === node);
            vscode.postMessage({
                type: 'fileDiff',
                rev: commit ? commit.node.rev : 0,
                node,
                path: f.path,
                status: f.status
            });
        });
        container.appendChild(row);
    }
}

function requestFiles(node) {
    if (pendingFiles.has(node)) { return; }
    pendingFiles.add(node);
    vscode.postMessage({ type: 'loadFiles', node });
}

function toggleCommit(item, rowEl) {
    const node = item.node.node;
    closeMenu();
    selectedNode = node;
    list.querySelectorAll('.row.commit.selected').forEach(el => el.classList.remove('selected'));
    if (rowEl) { rowEl.classList.add('selected'); }

    if (expanded.has(node)) {
        expanded.delete(node);
        saveState();
        render();
        return;
    }
    expanded.add(node);
    saveState();
    render();
    requestFiles(node);
}

function buildCommitRow(item) {
    const n = item.node;
    const row = document.createElement('div');
    row.className = 'row commit' + (selectedNode === n.node ? ' selected' : '');
    row.dataset.node = n.node;
    row.dataset.rev = String(n.rev);
    row.title = n.desc + '\\n' + n.user + ' · ' + n.date + '\\nr' + n.rev + ' · ' + n.branch + ' · ' + n.node;

    const art = document.createElement('div');
    art.className = 'art';
    art.innerHTML = item.svg;
    row.appendChild(art);

    const label = document.createElement('div');
    label.className = 'label';
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = n.desc || ('r' + n.rev);
    label.appendChild(title);
    if (n.user) {
        const author = document.createElement('span');
        author.className = 'author';
        author.textContent = n.user;
        label.appendChild(author);
    }
    row.appendChild(label);

    row.addEventListener('click', () => toggleCommit(item, row));
    row.addEventListener('contextmenu', e => {
        e.preventDefault();
        e.stopPropagation();
        showMenu(e.clientX, e.clientY, n);
    });
    return row;
}

function buildFilesHost(node, passSvg) {
    const host = document.createElement('div');
    host.className = 'files';
    host.dataset.owner = node;
    if (passSvg) {
        const wrap = document.createElement('div');
        wrap.className = 'pass-art';
        wrap.innerHTML = passSvg;
        host.appendChild(wrap);
    }
    const items = document.createElement('div');
    items.className = 'files-items';
    host.appendChild(items);
    return host;
}

function render() {
    closeMenu();
    document.documentElement.style.setProperty('--hg-graph-w', payload.iconWidth + 'px');
    list.textContent = '';
    if (!payload.items.some(i => i.kind === 'commit')) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = payload.root ? 'No history found' : 'Loading history...';
        list.appendChild(empty);
        return;
    }
    const hostsToFill = [];
    for (const item of payload.items) {
        if (item.kind === 'commit') {
            list.appendChild(buildCommitRow(item));
            const node = item.node.node;
            if (expanded.has(node)) {
                const host = buildFilesHost(node, item.passSvg);
                list.appendChild(host);
                hostsToFill.push([node, host]);
            }
        } else {
            const row = document.createElement('div');
            row.className = 'row edge';
            const art = document.createElement('div');
            art.className = 'art';
            art.innerHTML = item.svg;
            row.appendChild(art);
            list.appendChild(row);
        }
    }
    for (const [node, host] of hostsToFill) {
        const cached = filesCache.get(node);
        if (cached) {
            renderFileList(node, cached);
            requestFiles(node);
        } else {
            requestFiles(node);
        }
    }
}

function showMenu(x, y, n) {
    closeMenu();
    const menu = document.createElement('div');
    menu.className = 'menu';
    const entries = [
        ['details', 'Show Revision Details'],
        ['commitDiff', 'Show Revision Diff'],
        ['update', 'Update to r' + n.rev],
        null,
        ['copyHash', 'Copy Commit Hash'],
        ['copyMessage', 'Copy Commit Message']
    ];
    for (const entry of entries) {
        if (!entry) {
            menu.appendChild(document.createElement('hr'));
            continue;
        }
        const btn = document.createElement('button');
        btn.textContent = entry[1];
        btn.addEventListener('click', ev => {
            ev.stopPropagation();
            closeMenu();
            vscode.postMessage({ type: entry[0], rev: n.rev, node: n.node, desc: n.desc });
        });
        menu.appendChild(btn);
    }
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    menu.style.left = Math.max(0, Math.min(x, window.innerWidth - rect.width - 4)) + 'px';
    menu.style.top = Math.max(0, Math.min(y, window.innerHeight - rect.height - 4)) + 'px';
    openMenu = menu;
}

window.addEventListener('message', e => {
    const m = e.data;
    if (!m) { return; }
    if (m.type === 'graph') {
        payload = m.payload;
        render();
    } else if (m.type === 'files') {
        pendingFiles.delete(m.node);
        filesCache.set(m.node, m.files || []);
        renderFileList(m.node, m.files || []);
    } else if (m.type === 'revealLatest') {
        const first = payload.items.find(i => i.kind === 'commit' && i.node);
        if (first) {
            selectedNode = first.node.node;
            if (!expanded.has(first.node.node)) {
                expanded.add(first.node.node);
                saveState();
                render();
            }
            const el = list.querySelector('.row.commit[data-node="' + CSS.escape(first.node.node) + '"]');
            if (el) { el.scrollIntoView({ block: 'nearest' }); }
        }
    }
});

window.addEventListener('click', e => {
    if (openMenu && !openMenu.contains(e.target)) { closeMenu(); }
});
window.addEventListener('keydown', e => {
    if (e.key === 'Escape') { closeMenu(); }
});
window.addEventListener('blur', () => closeMenu());

render();
vscode.postMessage({ type: 'ready' });
`;
    }

    private disposeViewListeners(): void {
        for (const d of this.viewDisposables) { d.dispose(); }
        this.viewDisposables = [];
    }

    dispose(): void {
        this.disposeViewListeners();
        for (const d of this.disposables) { d.dispose(); }
        this.view = undefined;
    }
}
