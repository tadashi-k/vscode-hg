// Offline verification: run the real compiled fetchGraph/graphLanes/rowIconUri
// against the two-lane scratch repo and dump each row's icon SVG.
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, ...args) {
    if (request === 'vscode') {
        return { Uri: { parse: (s) => ({ toString: () => s }) }, window: {} };
    }
    return origLoad.apply(this, arguments);
};

const repo = process.argv[2] || (require('os').tmpdir() + '/hggraphtest');
const { fetchGraph, graphLanes, rowIconUri } = require(require('path').join(__dirname, '..', 'out', 'graph'));

(async () => {
    const hg = 'hg';
    const rows = await fetchGraph(hg, repo, 50);
    const lanes = graphLanes(rows);
    console.log(`repo: ${repo}`);
    console.log(`art rows: ${rows.length}, lanes: ${lanes}`);
    const laneW = 22 / lanes;
    const xOf = (i) => ((i + 1) * laneW) / 2;

    let fail = 0;
    for (const row of rows) {
        const uri = rowIconUri(row.art, !!row.node, lanes);
        const svg = Buffer.from(uri.toString().split(',')[1], 'base64').toString('utf8');
        const circles = svg.match(/<circle [^>]*>/g) || [];
        const xs = [...svg.matchAll(/(?:x|x1|cx)="(-?[\d.]+)"/g)].map(m => parseFloat(m[1]));
        const outOfBox = xs.filter(v => v < -0.01 || v > 22.01);
        const desc = row.node ? `r${row.node.rev} ${row.node.desc}` : '(edge)';
        console.log(`art=${JSON.stringify(row.art)}  ${desc}`);
        console.log(`  circles: ${circles.length}  x-range: [${Math.min(...xs, 99)}, ${Math.max(...xs, -1)}]`);
        // every commit row must have its dot, drawn inside the viewBox
        if (row.node && circles.length === 0) {
            console.log('  FAIL: commit row has no dot');
            fail++;
        }
        if (outOfBox.length) {
            console.log(`  FAIL: x outside 0..22: ${outOfBox.join(', ')}`);
            fail++;
        }
        // lane-1 presence: rows whose art reaches column 2 must draw there
        if (row.art.length > 2 && row.art[2] !== ' ') {
            const expectedX = xOf(2);
            const hasLane1 = xs.some(v => Math.abs(v - expectedX) < 0.11);
            if (!hasLane1) { console.log('  FAIL: column-2 art not drawn at lane-1 x'); fail++; }
            else { console.log(`  ok: lane-1 drawn at x=${expectedX}`); }
        }
    }
    // the branch commit `| o` must show its dot at lane 1 (column 2)
    const branch = rows.find(r => r.node && r.art.startsWith('| o'));
    if (branch) {
        const uri = rowIconUri(branch.art, true, lanes);
        const svg = Buffer.from(uri.toString().split(',')[1], 'base64').toString('utf8');
        const cx = parseFloat(svg.match(/cx="([\d.]+)"/)[1]);
        console.log(`branch commit dot cx=${cx}, expected ${xOf(2)}`);
        if (Math.abs(cx - xOf(2)) > 0.11) { console.log('FAIL: branch dot not on lane 1'); fail++; }
    } else {
        console.log('NOTE: no `| o` branch commit row found in this repo');
    }
    console.log(fail === 0 ? 'ALL CHECKS PASSED' : `${fail} CHECKS FAILED`);
    process.exit(fail === 0 ? 0 : 1);
})();
