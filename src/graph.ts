import * as vscode from 'vscode';
import { parseStatus, runHg } from './hg';

export interface GraphNode {
    rev: number;
    node: string;
    branch: string;
    user: string;
    date: string;
    desc: string;
}

export interface GraphRow {
    /** hg's ASCII graph art for this line (trimmed) */
    art: string;
    /** present for changeset rows, absent for pure edge lines */
    node?: GraphNode;
}

const DATA_MARKER = 'hgdata|';
const FIELD_SEP = '\x1f';

// hg's graph charset; everything before the data marker is art
const ART_CHARS = new Set(['o', '@', 'x', '|', '/', '\\', '+', ':', '.', '_', ' ']);

function looksLikeArt(line: string): boolean {
    const t = line.trimEnd();
    if (!t) { return true; }
    for (const c of t) {
        if (!ART_CHARS.has(c)) { return false; }
    }
    return true;
}

/**
 * Fetch the Mercurial history as an ASCII graph.
 * `hg log -G` prints the graph art on every line; changeset lines carry our
 * template output (prefixed by a marker so we can split art from data even
 * when descriptions contain graph-like characters).
 */
export async function fetchGraph(
    hgPath: string,
    root: string,
    limit: number
): Promise<GraphRow[]> {
    const template = `${DATA_MARKER}{rev}${FIELD_SEP}{node|short}${FIELD_SEP}{branch}${FIELD_SEP}{author|user}${FIELD_SEP}{date|shortdate}${FIELD_SEP}{desc|firstline}`;

    const out = await runHg(hgPath, root, [
        '--encoding', 'utf-8',
        'log', '-G', '-l', String(limit), '--template', template
    ]);

    const rows: GraphRow[] = [];
    for (const line of out.split('\n')) {
        if (!line.trim()) { continue; }
        const markerIdx = line.indexOf(DATA_MARKER);
        if (markerIdx >= 0) {
            const art = line.slice(0, markerIdx).trimEnd();
            const fields = line.slice(markerIdx + DATA_MARKER.length).split(FIELD_SEP);
            rows.push({
                art,
                node: {
                    rev: parseInt(fields[0], 10),
                    node: fields[1] ?? '',
                    branch: fields[2] || 'default',
                    user: fields[3] ?? '',
                    date: fields[4] ?? '',
                    desc: fields[5] ?? ''
                }
            });
        } else if (looksLikeArt(line)) {
            rows.push({ art: line.trimEnd() });
        } else {
            // unexpected output (warnings etc.) - skip
        }
    }
    return rows;
}

export interface ChangesetFile {
    status: string; // M, A, R ...
    path: string;
}

/** Files changed by one changeset (`hg status --change <node>`) */
export async function fetchChangesetFiles(
    hgPath: string,
    root: string,
    node: string
): Promise<ChangesetFile[]> {
    const out = await runHg(hgPath, root, ['--encoding', 'utf-8', 'status', '--change', node]);
    return parseStatus(out).map(s => ({ status: s.code, path: s.path }));
}

const PALETTE = ['#4fc1ff', '#b180d7', '#f19f39', '#6cd9cc', '#e06c75', '#98c379'];

export function colorAt(col: number): string {
    const idx = Math.round(col);
    return PALETTE[((idx % PALETTE.length) + PALETTE.length) % PALETTE.length];
}

/** Most lanes drawn in one row icon (icons stay legible beyond this) */
export const MAX_ICON_LANES = 8;

/**
 * Number of lanes the whole graph spans: hg puts lanes at even character
 * columns (0, 2, 4 …), so `ceil(longest art line / 2)` lanes cover it.
 */
export function graphLanes(rows: GraphRow[]): number {
    let cols = 1;
    for (const row of rows) {
        const len = row.art.trimEnd().length;
        if (len > cols) { cols = len; }
    }
    return Math.max(1, Math.min(Math.ceil(cols / 2), MAX_ICON_LANES));
}

/**
 * Render one row of `hg log -G` art as SVG elements, styled like the
 * built-in Git graph: lanes run continuously and branch/merge edges are
 * smooth S-curves.
 *
 * hg's graph geometry: lane k occupies character column 2k, and the edge
 * chars `/` and `\` sit on the odd column BETWEEN two lanes - a `\` at
 * column i connects the lane at column i-1 (top) to the lane at column
 * i+1 (bottom), `/` the other way round. We map character column i to
 * x = (i + 1) * laneW / 2, so lane k is centered at (k + 0.5) * laneW.
 * `laneW` is the on-screen width of one lane; all rows of a graph must
 * pass the same value so the lanes line up. The art is drawn inside a row
 * of height `height` shifted down by `yOffset` (icons center it in a
 * square box).
 */
export function artSvgElements(
    art: string,
    isCommit: boolean,
    height: number,
    yOffset: number,
    laneW = 11
): string {
    const parts: string[] = [];
    const x = (i: number): number => ((i + 1) * laneW) / 2;
    // dots and strokes shrink with the lane width so multi-lane graphs
    // still fit the icon
    const W = Math.max(1.2, Math.min(2, laneW * 0.2));
    const NODE_R = Math.max(2.2, Math.min(5, laneW * 0.45));

    for (let i = 0; i < art.length; i++) {
        const c = art[i];
        if (c === ' ') { continue; }
        // lanes are the even columns (lane k = column 2k); edge chars sit
        // on the odd column and adopt the color of the lane they merge into
        const isEdge = c === '/' || c === '_' || c.charCodeAt(0) === 92;
        const lane = isEdge ? (i + 1) / 2 : i / 2;
        const color = colorAt(lane);
        const xi = x(i);
        switch (c) {
            case '|':
            case ':':
            case '.':
            case '+':
                parts.push(`<line x1="${xi}" y1="${yOffset}" x2="${xi}" y2="${yOffset + height}" stroke="${color}" stroke-width="${W}"/>`);
                break;
            case '\\': {
                // edge chars sit BETWEEN lanes: `\` at column i runs from
                // the lane at column i-1 (top) to the lane at column i+1
                // (bottom), drawn as a smooth S-curve like Git
                const x1 = x(i - 1);
                const x2 = x(i + 1);
                parts.push(`<path d="M ${x1} ${yOffset} Q ${(x1 + x2) / 2} ${yOffset + height / 2} ${x2} ${yOffset + height}" stroke="${color}" stroke-width="${W}" fill="none"/>`);
                break;
            }
            case '/': {
                // `/` at column i runs from the lane at column i+1 (top)
                // to the lane at column i-1 (bottom)
                const x1 = x(i + 1);
                const x2 = x(i - 1);
                parts.push(`<path d="M ${x1} ${yOffset} Q ${(x1 + x2) / 2} ${yOffset + height / 2} ${x2} ${yOffset + height}" stroke="${color}" stroke-width="${W}" fill="none"/>`);
                break;
            }
            case '_':
                parts.push(`<line x1="${xi}" y1="${yOffset + height / 2}" x2="${x(i + 1)}" y2="${yOffset + height / 2}" stroke="${color}" stroke-width="${W}"/>`);
                break;
            case 'o':
            case '@':
            case 'x': {
                // '@' marks the working-copy parent (the newest revision);
                // draw it as a hollow ring like Git draws the HEAD commit
                const r = c === '@' ? NODE_R + 1 : NODE_R;
                const cy = yOffset + height / 2;
                if (isCommit) {
                    parts.push(`<line x1="${xi}" y1="${yOffset}" x2="${xi}" y2="${cy - r}" stroke="${color}" stroke-width="${W}"/>`);
                    parts.push(`<line x1="${xi}" y1="${cy + r}" x2="${xi}" y2="${yOffset + height}" stroke="${color}" stroke-width="${W}"/>`);
                }
                if (c === '@') {
                    parts.push(`<circle cx="${xi}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="2"/>`);
                } else {
                    parts.push(`<circle cx="${xi}" cy="${cy}" r="${r}" fill="${color}"${c === 'x' ? ' fill-opacity="0.4"' : ''}/>`);
                }
                break;
            }
            default:
                break;
        }
    }
    return parts.join('');
}

/**
 * Draw a slice of graph lane geometry (| / \\ _ etc.) from yTop to yBottom.
 * Curves use cubic Beziers with vertical handles so they leave and join
 * vertical lane lines tangentially at both ends. Node chars are ignored here;
 * draw them with nodeDotSvgElements() so dots sit on top of the lines.
 */
export function laneSegmentSvgElements(
    art: string,
    yTop: number,
    yBottom: number,
    laneW: number
): string {
    const parts: string[] = [];
    const x = (i: number): number => GRAPH_ICON_PADDING + ((i + 1) * laneW) / 2;
    const W = Math.max(1.2, Math.min(2, laneW * 0.2));

    for (let i = 0; i < art.length; i++) {
        const c = art[i];
        if (c === ' ') { continue; }
        const isEdge = c === '/' || c === '_' || c === '\\';
        const lane = isEdge ? (i + 1) / 2 : i / 2;
        const color = colorAt(lane);
        const xi = x(i);
        switch (c) {
            case '|':
            case ':':
            case '.':
            case '+':
                parts.push(`<line x1="${xi}" y1="${yTop}" x2="${xi}" y2="${yBottom}" stroke="${color}" stroke-width="${W}"/>`);
                break;
            case '\\': {
                const x1 = x(i - 1);
                const x2 = x(i + 1);
                const ym = (yTop + yBottom) / 2;
                parts.push(`<path d="M ${x1} ${yTop} C ${x1} ${ym} ${x2} ${ym} ${x2} ${yBottom}" stroke="${color}" stroke-width="${W}" fill="none"/>`);
                break;
            }
            case '/': {
                const x1 = x(i + 1);
                const x2 = x(i - 1);
                const ym = (yTop + yBottom) / 2;
                parts.push(`<path d="M ${x1} ${yTop} C ${x1} ${ym} ${x2} ${ym} ${x2} ${yBottom}" stroke="${color}" stroke-width="${W}" fill="none"/>`);
                break;
            }
            case '_':
                parts.push(`<line x1="${xi}" y1="${(yTop + yBottom) / 2}" x2="${x(i + 1)}" y2="${(yTop + yBottom) / 2}" stroke="${color}" stroke-width="${W}"/>`);
                break;
            default:
                break;
        }
    }
    return parts.join('');
}

/**
 * Draw the node dot ('o', '@', 'x') found in a commit's art at (laneX, cy).
 * '@' is drawn as a ring filled with the sidebar background so lane lines
 * passing underneath do not show through its center.
 */
export function nodeDotSvgElements(art: string, laneW: number, cy: number): string {
    const x = (i: number): number => GRAPH_ICON_PADDING + ((i + 1) * laneW) / 2;
    const NODE_R = Math.max(2.2, Math.min(5, laneW * 0.45));
    for (let i = 0; i < art.length; i++) {
        const c = art[i];
        if (c !== 'o' && c !== '@' && c !== 'x') { continue; }
        const xi = x(i);
        const color = colorAt(i / 2);
        if (c === '@') {
            const r = NODE_R + 1;
            return `<circle cx="${xi}" cy="${cy}" r="${r}" fill="var(--vscode-sideBar-background, #1e1e1e)" stroke="${color}" stroke-width="2"/>`;
        }
        const opacity = c === 'x' ? ' fill-opacity="0.4"' : '';
        return `<circle cx="${xi}" cy="${cy}" r="${NODE_R}" fill="${color}"${opacity}/>`;
    }
    return '';
}

/** Width and height of one graph lane icon in the webview graph */
/** Per-lane pitch (px) and outer left/right gutter (px) for the webview graph */
export const GRAPH_LANE_WIDTH = 16;
export const GRAPH_ICON_PADDING = 3;
export const GRAPH_ROW_HEIGHT = 22;

/** Total icon width: 6 + 16 * lane count (= 3px gutter + 16px per lane + 3px gutter) */
export function graphIconWidth(lanes: number): number {
    const clamped = Math.max(1, Math.min(lanes, MAX_ICON_LANES));
    return 2 * GRAPH_ICON_PADDING + GRAPH_LANE_WIDTH * clamped;
}

/**
 * Render one row of `hg log -G` art as a standalone inline SVG element.
 * Unlike TreeItem.iconPath (which VS Code forces into a 16px-wide box),
 * a webview displays this SVG at its exact width and height.
 */
export function rowSvg(
    art: string,
    isCommit: boolean,
    lanes = 1,
    width = graphIconWidth(lanes),
    height = GRAPH_ROW_HEIGHT
): string {
    const clamped = Math.max(1, Math.min(lanes, MAX_ICON_LANES));
    const laneW = width / clamped;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
        + artSvgElements(art, isCommit, height, 0, laneW)
        + '</svg>';
}

/**
 * Icon for a tree row: a square 22x22 viewBox so it fills the tree's
 * 16x16 icon box and the node dot renders as a proper circle (like Git).
 * `lanes` is the lane count of the WHOLE graph (see graphLanes()): all
 * rows share it, so every lane compresses to laneW = 22/lanes and the
 * lanes stay aligned across rows - a two-lane graph renders both
 * vertical lines, a branch commit `| o` shows its dot on lane 1, etc.
 */
export function rowIconUri(art: string, isCommit: boolean, lanes = 1): vscode.Uri {
    const svg = rowSvg(art, isCommit, lanes, 22, 22);
    return vscode.Uri.parse('data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64'));
}

export function escapeHtml(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
