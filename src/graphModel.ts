import * as vscode from 'vscode';
import {
    ChangesetFile, fetchChangesetFiles, fetchGraph, graphLanes,
    GraphNode, GraphRow, GRAPH_ICON_WIDTH, GRAPH_ROW_HEIGHT, rowSvg
} from './graph';

/** True for art rows that only contain straight lane connectors (| : . space) */
export function isConnectorOnly(art: string): boolean {
    return /^[\|:. ]*$/.test(art.trimEnd());
}

/** Serializable row model sent to the graph webview */
export interface GraphViewItem {
    kind: 'commit' | 'edge';
    svg: string;
    node?: GraphNode;
}

export interface GraphWebviewPayload {
    root: string;
    lanes: number;
    iconWidth: number;
    rowHeight: number;
    items: GraphViewItem[];
}

/**
 * Shared data model for the history graph: fetches `hg log -G` rows,
 * computes the shared lane count, and fetches per-commit changed files.
 */
export class HgGraphModel {
    private rowsCache: GraphRow[] = [];
    private lanes = 1;

    constructor(
        private readonly hgPath: string,
        private readonly getRepoRoots: () => string[]
    ) {}

    rows(): GraphRow[] {
        return this.rowsCache;
    }

    iconLanes(): number {
        return this.lanes;
    }

    limit(): number {
        return vscode.workspace.getConfiguration('hg').get<number>('historyLimit', 200);
    }

    async refresh(): Promise<void> {
        const root = this.getRepoRoots()[0];
        try {
            this.rowsCache = root
                ? await fetchGraph(this.hgPath, root, this.limit())
                : [];
        } catch {
            this.rowsCache = [];
        }
        this.lanes = graphLanes(this.rowsCache);
    }

    async changedFiles(node: string): Promise<ChangesetFile[]> {
        const root = this.getRepoRoots()[0];
        if (!root) { return []; }
        return fetchChangesetFiles(this.hgPath, root, node);
    }

    /** Rows prepared for rendering (commit rows + branch/merge edge rows) */
    viewItems(): GraphViewItem[] {
        const items: GraphViewItem[] = [];
        for (const row of this.rowsCache) {
            if (row.node) {
                items.push({
                    kind: 'commit',
                    svg: rowSvg(row.art, true, this.lanes),
                    node: row.node
                });
            } else if (!isConnectorOnly(row.art)) {
                items.push({
                    kind: 'edge',
                    svg: rowSvg(row.art, false, this.lanes)
                });
            }
        }
        return items;
    }

    payload(): GraphWebviewPayload {
        return {
            root: this.getRepoRoots()[0] ?? '',
            lanes: this.lanes,
            iconWidth: GRAPH_ICON_WIDTH,
            rowHeight: GRAPH_ROW_HEIGHT,
            items: this.viewItems()
        };
    }
}
