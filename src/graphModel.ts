import * as vscode from 'vscode';
import {
    ChangesetFile, fetchChangesetFiles, fetchGraph, graphLanes, GraphNode, GraphRow,
    GRAPH_LANE_WIDTH, GRAPH_ROW_HEIGHT, graphIconWidth, laneSegmentSvgElements,
    nodeDotSvgElements
} from './graph';

/** True for art rows that only contain straight lane connectors (| : . space) */
export function isConnectorOnly(art: string): boolean {
    return /^[\|:. ]*$/.test(art.trimEnd());
}

/** Serializable row model sent to the graph webview */
export interface GraphViewItem {
    kind: 'commit';
    svg: string;
    node: GraphNode;
}

export interface GraphWebviewPayload {
    root: string;
    lanes: number;
    iconWidth: number;
    rowHeight: number;
    items: GraphViewItem[];
}

interface ScenePart {
    minY: number;
    maxY: number;
    svg: string;
}

/**
 * Build one SVG per commit row (no extra rows for connectors/S-curves).
 * The icon width is 6 + 16 * lane count and lane pitch is 16px.
 * Each SVG is a slice of one continuous scene whose commit dots sit at the
 * centers of their rows, so vertical lanes and S-curves stay connected.
 */
export function buildCommitRowSvgs(rows: GraphRow[], lanes: number): string[] {
    const commitRows: { index: number; row: GraphRow }[] = [];
    for (let i = 0; i < rows.length; i++) {
        if (rows[i].node) { commitRows.push({ index: i, row: rows[i] }); }
    }
    const count = commitRows.length;
    if (count === 0) { return []; }

    const pitch = GRAPH_ROW_HEIGHT;
    const laneW = GRAPH_LANE_WIDTH;
    const iconWidth = graphIconWidth(lanes);
    const centerY = (k: number): number => (k + 0.5) * pitch;

    // Intervals between consecutive commits in scene coordinates
    const intervals: ScenePart[][] = [];
    for (let k = 0; k < count - 1; k++) {
        const a = commitRows[k];
        const b = commitRows[k + 1];
        const between = rows.slice(a.index + 1, b.index);
        const edges = between.filter(r => !isConnectorOnly(r.art));
        const parts: ScenePart[] = [];
        const yStart = centerY(k);
        const yEnd = centerY(k + 1);

        if (edges.length === 0) {
            // Straight lanes: continue '|' lanes from intermediate lines,
            // plus even lane columns that are non-blank in BOTH commit rows
            // (a commit lane shows 'o'/'@' on its row, not '|').
            const maxLen = Math.max(a.row.art.length, b.row.art.length);
            const artChars: string[] = new Array<string>(maxLen).fill(' ');
            for (const r of between) {
                for (let c = 0; c < r.art.length; c++) {
                    if (r.art[c] === '|' || r.art[c] === ':') { artChars[c] = '|'; }
                }
            }
            for (let c = 0; c < maxLen; c += 2) {
                const ca = a.row.art[c] ?? ' ';
                const cb = b.row.art[c] ?? ' ';
                if (ca !== ' ' && cb !== ' ') { artChars[c] = '|'; }
            }
            const straightArt = artChars.join('');
            parts.push({
                minY: yStart,
                maxY: yEnd,
                svg: laneSegmentSvgElements(straightArt, yStart, yEnd, laneW)
            });
        } else {
            // Tile [yStart, yEnd] with the branch/merge edge lines so the
            // curves connect directly from commit A's center to commit B's center
            const p = edges.length;
            for (let j = 0; j < p; j++) {
                const top = yStart + (j / p) * pitch;
                const bottom = yStart + ((j + 1) / p) * pitch;
                parts.push({
                    minY: top,
                    maxY: bottom,
                    svg: laneSegmentSvgElements(edges[j].art, top, bottom, laneW)
                });
            }
        }
        intervals.push(parts);
    }

    const svgs: string[] = [];
    for (let k = 0; k < count; k++) {
        const { row } = commitRows[k];
        const rowTop = k * pitch;
        const rowBottom = rowTop + pitch;
        const picked: string[] = [];
        const collect = (parts: ScenePart[]): void => {
            for (const part of parts) {
                if (part.maxY >= rowTop && part.minY <= rowBottom) { picked.push(part.svg); }
            }
        };
        if (k > 0) { collect(intervals[k - 1]); }
        if (k < count - 1) { collect(intervals[k]); }
        else {
            // Short tail below the oldest commit if hg printed trailing lanes
            const lastIndex = commitRows[count - 1].index;
            const tail = rows.slice(lastIndex + 1).map(r => r.art).join('');
            if (tail.includes('|')) {
                picked.push(laneSegmentSvgElements(tail, centerY(k), rowBottom, laneW));
            }
        }
        const dot = nodeDotSvgElements(row.art, laneW, centerY(k));
        svgs.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${iconWidth}" height="${pitch}" viewBox="0 0 ${iconWidth} ${pitch}" style="overflow:hidden">`
            + `<g transform="translate(0, ${-rowTop})">${picked.join('')}${dot}</g>`
            + '</svg>');
    }
    return svgs;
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

    /**
     * One row per commit (no separate blank rows for S-curves or straight
     * connectors). Each row's SVG is a window into one continuous scene
     * where commit dots sit at the row centers and branch/merge curves span
     * directly between consecutive commit centers.
     */
    viewItems(): GraphViewItem[] {
        const nodes = this.rowsCache.filter(r => r.node).map(r => r.node!);
        return buildCommitRowSvgs(this.rowsCache, this.lanes).map((svg, i) => ({
            kind: "commit" as const,
            svg,
            node: nodes[i]
        }));
    }

    payload(): GraphWebviewPayload {
        return {
            root: this.getRepoRoots()[0] ?? '',
            lanes: this.lanes,
            iconWidth: graphIconWidth(this.lanes),
            rowHeight: GRAPH_ROW_HEIGHT,
            items: this.viewItems()
        };
    }
}
