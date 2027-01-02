// Run with: node --test laser-engraving/vector.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const V = require('./vector.js');

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test('path data handles relative commands, arcs with packed flags and transforms', () => {
    const [sq] = V.pathToSubpaths('m10 10 h10 v10 h-10 z', [1, 0, 0, 1, 5, 0]);
    assert.equal(sq.closed, true);
    assert.deepEqual(sq.pts, [15, 10, 25, 10, 25, 20, 15, 20]);
    const [circle] = V.pathToSubpaths('M10 0a10 10 0 1 1-20 0a10 10 0 1 1 20 0z', null, 0.01);
    for (let i = 0; i < circle.pts.length; i += 2) close(Math.hypot(circle.pts[i], circle.pts[i + 1]), 10, 0.02);
    const packed = V.pathToSubpaths('M0 0a5 5 0 0010 0', null, 0.01)[0].pts;
    close(packed[packed.length - 2], 10);
    const m = V.parseTransform('translate(10 20) scale(2)');
    assert.deepEqual(V.pathToSubpaths('M1 1L2 2', m)[0].pts, [12, 22, 14, 24]);
});

test('lengths convert to millimetres', () => {
    close(V.lengthToMM('317.5mm'), 317.5);
    close(V.lengthToMM('1in'), 25.4);
    close(V.lengthToMM('96'), 25.4);
    assert.equal(V.normColor('#F80'), '#ff8800');
    assert.equal(V.normColor('none'), null);
    assert.equal(V.normColor('rgb(255, 0, 0)'), '#ff0000');
});

test('scan fill follows even-odd holes and unions shapes that touch', () => {
    const square = [0, 0, 10, 0, 10, 10, 0, 10];
    const hole = [3, 3, 7, 3, 7, 7, 3, 7];
    const rows = V.scanFill([{ rule: 'evenodd', rings: [square, hole] }], null, 1);
    assert.equal(rows.length, 10);
    assert.deepEqual(rows[5].spans, [[0, 3], [7, 10]]);
    assert.deepEqual(rows[0].spans, [[0, 10]]);
    // Same hole with nonzero and the same winding fills solid.
    const solid = V.scanFill([{ rule: 'nonzero', rings: [square, hole] }], null, 1);
    assert.deepEqual(solid[5].spans, [[0, 10]]);
    // Two abutting shapes give one continuous span.
    const right = [10, 0, 20, 0, 20, 10, 10, 10];
    const joined = V.scanFill([{ rule: 'evenodd', rings: [square] }, { rule: 'evenodd', rings: [right] }], null, 1);
    assert.deepEqual(joined[2].spans, [[0, 20]]);
});

test('runs split between positions keep every millimetre exactly once', () => {
    const plan = V.planBoard({ board: { w: 1219.2, h: 609.6 }, laser: { w: 400, h: 400 }, items: [{ x: 40, y: 100, w: 635, h: 406.4 }] });
    assert.equal(plan.tiles.length, 4);
    assert.deepEqual(plan.warnings, []);
    // Every link has two holes, outside the design, inside both work areas.
    for (const l of plan.links) {
        assert.equal(l.holes.length, 2);
        assert.ok(l.dist > 100);
        for (const h of l.holes) {
            const inside = h.x > 40 - 6 && h.x < 675 + 6 && h.y > 100 - 6 && h.y < 506.4 + 6;
            assert.ok(!inside, `hole ${h.label} is on the part`);
            for (const t of [plan.tiles[l.from - 1], plan.tiles[l.to - 1]]) {
                assert.ok(h.x - h.r >= t.win.x && h.x + h.r <= t.win.x + t.win.w && h.y - h.r >= t.win.y && h.y + h.r <= t.win.y + t.win.h);
            }
        }
    }
    // A long row across the whole design, a small cut on the seam, and the outline.
    const runs = [
        { segs: [{ x0: 40, y0: 200, x1: 675, y1: 200, s: 500, f: 4000 }] },
        { segs: [{ x0: 350, y0: 150, x1: 365, y1: 150, s: 1000, f: 300 }, { x0: 365, y0: 150, x1: 365, y1: 160, s: 1000, f: 300 }] },
        { segs: [[40, 100, 675, 100], [675, 100, 675, 506.4], [675, 506.4, 40, 506.4], [40, 506.4, 40, 100]]
            .map(([x0, y0, x1, y1]) => ({ x0, y0, x1, y1, s: 1000, f: 300 })) }
    ];
    const len = rs => rs.reduce((s, r) => s + r.segs.reduce((t, g) => t + (g.s > 0 ? Math.hypot(g.x1 - g.x0, g.y1 - g.y0) : 0), 0), 0);
    const split = V.splitRuns(runs, plan, { marginX: 5, marginY: 1.5 });
    close(split.reduce((s, rs) => s + len(rs), 0), len(runs), 1e-6);
    // The small cut crosses the seam at x = 357.5 but fits one work area, so it stays whole.
    const whole = split.filter(rs => rs.some(r => r.segs.some(g => g.f === 300 && g.y0 === 150)));
    assert.equal(whole.length, 1);
    // Every move of a position stays inside its laser work area.
    split.forEach((rs, i) => {
        const t = plan.tiles[i];
        for (const r of rs) for (const g of r.segs) for (const [x, y] of [[g.x0, g.y0], [g.x1, g.y1]]) {
            const [mx, my] = V.toMachine(t, plan.laser, x, y);
            assert.ok(mx >= -1e-6 && mx <= 400 + 1e-6 && my >= -1e-6 && my <= 400 + 1e-6, `position ${t.n} leaves the work area`);
        }
    });
});

test('an outline on the edge of the design survives G-code rounding', () => {
    // The backing's outline is a rectangle lying exactly on the design box.
    // Read back from G-code (rounded to 0.001 mm) its edges can sit a hair
    // outside the box; they must still be cut, once.
    for (const laser of [{ w: 400, h: 400 }, { w: 400, h: 415 }]) {
        const plan = V.planBoard({ board: { w: 1219.2, h: 609.6 }, laser, items: [{ x: 292.2, y: 101.6, w: 635, h: 406.4 }] });
        const e = 0.0004, x0 = 292.2 - e, y0 = 101.6 - e, x1 = 927.2 + e, y1 = 508 + e;
        const outline = { segs: [[x0, y1, x1, y1], [x1, y1, x1, y0], [x1, y0, x0, y0], [x0, y0, x0, y1]]
            .map(([a, b, c, d]) => ({ x0: a, y0: b, x1: c, y1: d, s: 1000, f: 100 })) };
        const len = rs => rs.reduce((s, r) => s + r.segs.reduce((t, g) => t + (g.s > 0 ? Math.hypot(g.x1 - g.x0, g.y1 - g.y0) : 0), 0), 0);
        const split = V.splitRuns([outline], plan, { marginX: 5, marginY: 1.5 });
        close(split.reduce((s, rs) => s + len(rs), 0), len([outline]), 1e-3);
        // The top edge in particular is burned.
        const top = split.flat().flatMap(r => r.segs).filter(g => g.s > 0 && Math.abs(g.y0 - y0) < 0.01 && Math.abs(g.y1 - y0) < 0.01);
        close(top.reduce((s, g) => s + Math.abs(g.x1 - g.x0), 0), x1 - x0, 1e-3);
    }
});

test('alignment points sit where the last cuts ended, plus holes or points back along them', () => {
    const rect = (x0, y0, x1, y1, s, f) => ({ segs: [[x0, y1, x1, y1], [x1, y1, x1, y0], [x1, y0, x0, y0], [x0, y0, x0, y1]]
        .map(([a, b, c, d]) => ({ x0: a, y0: b, x1: c, y1: d, s, f })) });
    // Backing case: 400 x 415 laser, two positions, no room for holes.
    {
        const plan = V.planBoard({ board: { w: 1219.2, h: 609.6 }, laser: { w: 400, h: 415 }, items: [{ x: 14.26, y: 18.13, w: 635, h: 406.4 }] });
        assert.equal(plan.tiles.length, 2);
        assert.equal(plan.holes.length, 0);
        const fill = { segs: [{ x0: 14.26, y0: 100, x1: 649.26, y1: 100, s: 500, f: 4000 }] };
        const score = { segs: [{ x0: 200, y0: 150, x1: 500, y1: 160, s: 300, f: 2000 }] };
        const outline = rect(14.26, 18.13, 649.26, 424.53, 1000, 100);
        const split = V.splitRuns([fill, score, outline], plan, { marginX: 5, marginY: 1.5 });
        assert.deepEqual(V.alignPoints(split, plan, 0), []);
        const pts = V.alignPoints(split, plan, 1, { marginX: 5 });
        assert.equal(pts.length, 4);
        const seamX = plan.tiles[0].rect.x + plan.tiles[0].rect.w;
        // The two ends are where the outline crosses the seam: top and bottom edge.
        const ends = pts.filter(p => p.kind === 'end').sort((a, b) => a.y - b.y);
        assert.equal(ends.length, 2);
        close(ends[0].x, seamX, 1e-6); close(ends[0].y, 18.13, 1e-6);
        close(ends[1].x, seamX, 1e-6); close(ends[1].y, 424.53, 1e-6);
        assert.ok(ends.every(p => /cut from position 1/.test(p.label)));
        // The other two lie 20 mm back along those edges, inside position 1's part.
        const backs = pts.filter(p => p.kind === 'back').sort((a, b) => a.y - b.y);
        assert.equal(backs.length, 2);
        close(backs[0].x, seamX - 20, 1e-6); close(backs[0].y, 18.13, 1e-6);
        close(backs[1].x, seamX - 20, 1e-6); close(backs[1].y, 424.53, 1e-6);
        // Every point is inside position 2's work area.
        for (const p of pts) {
            const [mx, my] = V.toMachine(plan.tiles[1], plan.laser, p.x, p.y);
            assert.ok(mx > 0 && mx < 400 && my > 0 && my < 415, `point ${p.label} is outside the work area`);
        }
        // Only the cut counts as a cut; the fill row and the score are not.
        const isCut = V.cutRunTest(split.flat());
        assert.equal(isCut(fill), false);
        assert.equal(isCut(score), false);
        assert.equal(isCut(outline), true);
    }
    // With holes: the last two points are the holes.
    {
        const plan = V.planBoard({ board: { w: 1219.2, h: 609.6 }, laser: { w: 400, h: 400 }, items: [{ x: 40, y: 100, w: 635, h: 406.4 }] });
        const split = V.splitRuns([rect(40, 100, 675, 506.4, 1000, 300)], plan, { marginX: 5, marginY: 1.5 });
        for (let i = 1; i < plan.tiles.length; i++) {
            const pts = V.alignPoints(split, plan, i, { marginX: 5 });
            assert.equal(pts.length, 4, `position ${i + 1}`);
            // The first two are on the cut (its end, then another end or a point
            // back along it); the last two are the holes.
            assert.equal(pts[0].kind, 'end');
            assert.ok(['end', 'back'].includes(pts[1].kind));
            assert.deepEqual(pts.slice(2).map(p => p.kind), ['hole', 'hole']);
            const holes = plan.tiles[i].alignHoles;
            close(pts[2].x, holes[0].x); close(pts[3].y, holes[1].y);
        }
    }
});

test('a design that fits the laser needs one position and no holes', () => {
    const plan = V.planBoard({ board: { w: 1219.2, h: 609.6 }, laser: { w: 400, h: 400 }, items: [{ x: 10, y: 10, w: 300, h: 200 }] });
    assert.equal(plan.tiles.length, 1);
    assert.equal(plan.holes.length, 0);
});

test('measured holes give the rotation and shift for a position', () => {
    const th = 0.4 * Math.PI / 180;
    const A = [12, 380], B = [140, 300];
    const move = ([x, y]) => [3 + A[0] + Math.cos(th) * (x - A[0]) - Math.sin(th) * (y - A[1]), -2 + A[1] + Math.sin(th) * (x - A[0]) + Math.cos(th) * (y - A[1])];
    const c = V.correction(A, B, move(A), move(B));
    close(c.angle, 0.4, 1e-9);
    close(c.spacingError, 0, 1e-9);
    const p = c.map(200, 100), q = move([200, 100]);
    close(p[0], q[0], 1e-9);
    close(p[1], q[1], 1e-9);
});

test('G-code moves become runs in design coordinates', () => {
    const runs = V.movesToRuns(['G0 X0 Y0', 'G1 X10 S0 F100', 'G1 X20 S500', 'M5', 'G1 X30', 'G0 X0 Y5', 'G1 X5 S0'], (x, y) => [x, 100 - y]);
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].segs.map(s => s.s), [0, 500, 0]);
    assert.equal(runs[0].segs[1].y0, 100);
});

test('undo restores old values and redo re-applies them', () => {
    const source = fs.readFileSync(__dirname + '/script.js', 'utf8');
    const context = { window: { LaserVector: V }, document: { addEventListener() {}, getElementById() { return null; } }, console, localStorage: { getItem() { return null; }, setItem() {} } };
    vm.createContext(context);
    vm.runInContext(source.replace('document.addEventListener(\'DOMContentLoaded\', init);', 'window.testing = { CADApp };'), context);
    const app = Object.create(context.window.testing.CADApp.prototype);
    const obj = { id: 1, x: 5, y: 5, power: 10, ops: [{ op: 'fill' }] };
    Object.assign(app, { objects: [obj], selectedId: null, undoStack: [], redoStack: [] });
    for (const k of ['renderObjects', 'renderSelection', 'renderLayersPanel', 'updatePropertiesPanel', 'markDirty', 'updateUndoRedoButtons', 'renderFileStatus']) app[k] = () => {};
    obj.x = 50;
    app.pushUndo({ type: 'move', objId: 1, oldX: 5, oldY: 5, newX: 50, newY: 5 });
    const newOps = [{ op: 'off' }];
    app.pushUndo({ type: 'property', objId: 1, prop: 'ops', oldVal: obj.ops, newVal: newOps });
    obj.ops = newOps;
    app.undo();
    assert.equal(obj.ops[0].op, 'fill');
    app.undo();
    assert.equal(obj.x, 5);
    app.redo();
    assert.equal(obj.x, 50);
    app.redo();
    assert.equal(obj.ops[0].op, 'off');
});

test('burn bounds cover powered moves and arcs, not travel', () => {
    assert.deepEqual(V.burnBounds('G0 X0 Y0\nM3 S0\nG1 X5 Y5 S0 F100\nG1 X20 Y10 S500\nG1 X90 S0\nM5\nG0 X0 Y0'), { x1: 5, y1: 5, x2: 20, y2: 10 });
    assert.deepEqual(V.burnBounds('M3\nG0 X30 Y20\nG2 X30 Y20 I-10 J0 S500 F100'), { x1: 10, y1: 10, x2: 30, y2: 30 });
    assert.equal(V.burnBounds('M3 S0\nG1 X5 Y5'), null);
});

test('an attribute written twice on one element is kept once', () => {
    const f = V.dropRepeatedAttributes;
    assert.equal(f('<svg><path d="M 0 0" data-note="a > b" data-note="c" /></svg>'), '<svg><path d="M 0 0" data-note="a > b" /></svg>');
    const fine = `<?xml version='1.0'?><!-- <p a="1" a="2"> --><svg a="1"><g a="1" data-a='a="1" a="2"'/><text>x a="1" a="2"</text></svg>`;
    assert.equal(f(fine), fine);
});

test('build plates sit side by side at full size and lose nothing', () => {
    const laser = { w: 400, h: 400 };
    const size = V.plateBoard(2, 2, laser, 5, 1.5);
    assert.deepEqual(size, { w: 790, h: 797 });
    const x0 = 77.5, y0 = 195.3, x1 = 712.5, y1 = 601.7;
    const plan = V.planPlates({ board: size, laser, items: [{ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }], marginX: 5, marginY: 1.5 });
    assert.deepEqual(plan.tiles.map(t => [t.win.x, t.win.y]), [[0, 0], [390, 0], [390, 397], [0, 397]]);
    const outline = { segs: [[x0, y0, x1, y0], [x1, y0, x1, y1], [x1, y1, x0, y1], [x0, y1, x0, y0]].map(([a, b, c, d]) => ({ x0: a, y0: b, x1: c, y1: d, s: 1000, f: 300 })) };
    const split = V.splitRuns([outline], plan, { marginX: 5, marginY: 1.5 });
    const len = split.flat().flatMap(r => r.segs).filter(g => g.s > 0).reduce((s, g) => s + Math.hypot(g.x1 - g.x0, g.y1 - g.y0), 0);
    close(len, 2 * (x1 - x0 + y1 - y0), 1e-6);
    // Later plates can line up on where earlier cuts ended.
    for (let i = 1; i < 4; i++) assert.ok(V.alignPoints(split, plan, i, { marginX: 5 }).length >= 1);
    // Exactly two plates wide stays two plates; off to the left adds plates.
    const cols = (x, w) => V.planPlates({ laser, items: [{ x, y: 10, w, h: 100 }], marginX: 5, marginY: 1.5 }).cols;
    assert.equal(cols(5, 780), 2);
    assert.equal(cols(-20, 100), 2);
});

test('the straight edge to line up on carries on the last cut, else it is the longest', () => {
    const run = pts => ({ segs: pts.slice(1).map((p, i) => ({ x0: pts[i][0], y0: pts[i][1], x1: p[0], y1: p[1], s: 500, f: 100 })) });
    const plan = V.planPlates({ laser: { w: 400, h: 415 }, items: [{ x: 14, y: 20, w: 635, h: 300 }], marginX: 5, marginY: 1.5 });
    // The outline starts halfway along its left edge, and plate 2's own right
    // edge is longer than the two that cross the seam.
    const outline = run([[14, 150], [14, 20], [649, 20], [649, 320], [14, 320], [14, 150]]);
    const split = V.splitRuns([outline], plan, { marginX: 5, marginY: 1.5 });
    const round = e => [e.x0, e.y0, e.x1, e.y1].map(v => Math.round(v * 100) / 100);
    const two = V.straightEdge(split, plan, 1), seam = plan.tiles[1].rect.x;
    assert.equal(two.seam, true);
    assert.ok(two.x0 < seam - 1 && two.x0 >= plan.tiles[1].win.x + 1.5 - 1e-6);
    close(two.x1, 649, 1e-6);
    // Only the piece on the earlier cut counts as the overlap.
    assert.deepEqual([two.overlap.x0, two.overlap.x1], [two.x0, seam]);
    close(two.overlap.length, seam - two.x0, 1e-6);
    close(two.y0, two.y1, 1e-6);
    // One plate: the whole left edge in one piece, though the path starts halfway.
    const one = { tiles: [{ win: { x: 0, y: 0, w: 400, h: 415 } }] };
    const tall = V.straightEdge([[run([[14, 150], [14, 20], [100, 20], [100, 320], [14, 320], [14, 150]])]], one, 0);
    assert.equal(tall.seam, false);
    assert.equal(Math.abs(tall.y1 - tall.y0), 300);
    const left = V.straightEdge([[run([[14, 150], [14, 20], [90, 100], [14, 320], [14, 150]])]], one, 0);
    assert.deepEqual(round(left), [14, 320, 14, 20]);
    // A circle and a filled area have no edge to follow.
    assert.equal(V.straightEdge([[run(V.circlePoints(100, 100, 20, 48))]], one, 0), null);
    assert.equal(V.straightEdge([[run([[10, 10], [200, 10]])]], one, 0), null);
});

test('the four ends of a position are its outermost points', () => {
    const run = pts => ({ segs: pts.slice(1).map((p, i) => ({ x0: pts[i][0], y0: pts[i][1], x1: p[0], y1: p[1], s: 500, f: 100 })) });
    const ends = pts => V.endPoints([run(pts)]);
    const box = ends([[10, 10], [110, 10], [110, 60], [10, 60], [10, 10]]);
    assert.deepEqual(box.map(p => [p.x, p.y]), [[10, 60], [10, 10], [110, 10], [110, 60]]);
    assert.match(box[0].label, /front left/);
    assert.equal(ends([[50, 0], [100, 50], [50, 100], [0, 50], [50, 0]]).length, 4);
    assert.equal(ends([[0, 0], [100, 0]]).length, 4);
    assert.equal(ends([[0, 0], [100, 0], [100, 80]]).length, 4);
    assert.deepEqual(V.endPoints([]), []);
});
