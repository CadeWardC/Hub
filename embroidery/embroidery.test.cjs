const { test } = require('node:test');
const assert = require('node:assert/strict');
const E = require('./engine.js'), V = require('./vp3.js'), T = require('./trace.js');

const box = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const circle = (r, n = 60, dir = 1) => Array.from({ length: n }, (_, i) => { const a = dir * i / n * 2 * Math.PI; return [r * Math.cos(a), r * Math.sin(a)]; });
const layer = (runs, color = '#ff0000', name = 'Red') => ({ runs, color, name, dx: 0, dy: 0 });

// Share of the shape that ends up under 0.4 mm thread, and the furthest a stitch strays outside
function cover(rings, runs) {
    const b = E.bounds(rings), hit = new Set(), key = (x, y) => Math.floor(x / 0.2) + ',' + Math.floor(y / 0.2);
    for (const r of runs) for (let i = 1; i < r.length; i++) {
        const [a, c] = [r[i - 1], r[i]], n = Math.ceil(Math.hypot(c[0] - a[0], c[1] - a[1]) / 0.1) || 1;
        for (let k = 0; k <= n; k++) for (const dx of [-0.2, 0, 0.2]) for (const dy of [-0.2, 0, 0.2]) hit.add(key(a[0] + (c[0] - a[0]) * k / n + dx, a[1] + (c[1] - a[1]) * k / n + dy));
    }
    let inside = 0, covered = 0;
    for (let y = b.y0 + 0.1; y < b.y1; y += 0.2) for (let x = b.x0 + 0.1; x < b.x1; x += 0.2) if (E.winding(rings, x, y)) { inside++; if (hit.has(key(x, y))) covered++; }
    return covered / inside;
}

test('a narrow bar is satin, a big square is filled, and both are covered', () => {
    const bar = [box(0, 0, 4, 30)], square = [box(0, 0, 40, 40)];
    const a = E.sewPart(bar, {}, null), b = E.sewPart(square, {}, null);
    assert.equal(a.kind, 'satin'); assert.equal(b.kind, 'fill');
    assert.ok(cover(bar, a.runs) > 0.97); assert.ok(cover(square, b.runs) > 0.97);
});

test('a ring keeps its hole open', () => {
    for (const type of ['satin', 'fill']) {
        const ring = [circle(12), circle(8, 60, -1)], { runs } = E.sewPart(ring, { type }, null);
        assert.ok(cover(ring, runs) > 0.95, type);
        for (const p of runs.flat()) assert.ok(Math.hypot(...p) > 7, type);
    }
});

test('stitches stay short and the thread is not cut inside a letter', () => {
    const T7 = [[[0, 0], [30, 0], [30, 5], [17.5, 5], [17.5, 40], [12.5, 40], [12.5, 5], [0, 5]]];
    const { runs, kind } = E.sewPart(T7, {}, null), p = E.assemble([layer(runs)]);
    assert.equal(kind, 'satin'); assert.equal(runs.length, 1);
    assert.ok(E.summary(p).longest <= 8.1);
});

test('holes go with the outline around them', () => {
    const parts = E.groupRings([box(0, 0, 10, 10), box(2, 2, 4, 4).reverse(), box(20, 0, 5, 5), box(8, 8, 6, 6)]);
    assert.deepEqual(parts.map(p => p.length).sort(), [1, 3]);
});

test('.vp3 files read back exactly, colours and cuts included', () => {
    const p = E.assemble([layer(E.sewPart([circle(15)], {}, null).runs), layer(E.sewPart([box(30, -20, 3, 25)], {}, null).runs, '#0040a0', 'Blåbær')]);
    const q = V.read(V.write(p)), pick = (d, c) => [...d.cmd].flatMap((v, i) => v === c ? [[d.x[i], d.y[i]]] : []);
    assert.deepEqual(pick(q, E.STITCH), pick(p, E.STITCH));
    assert.equal(pick(q, E.TRIM).length, pick(p, E.TRIM).length);
    assert.deepEqual(q.colors, p.colors);
    assert.throws(() => V.write(E.assemble([])));
});

test('a picture becomes flat colours with the background apart', () => {
    const w = 80, h = 80, px = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const r = Math.hypot(x - 40, y - 40), c = r < 10 ? [255, 255, 255] : r < 30 ? [200, 30, 40] : [255, 255, 255];
        px.set([...c, 255], (y * w + x) * 4);
    }
    const t = T.trace(px, w, h, { colors: 2, smooth: 1, minArea: 10 });
    assert.equal(t.layers.length, 3);
    assert.equal(t.layers.filter(l => l.background).length, 1);
    const red = t.layers.find(l => l.rgb[0] < 230);
    assert.equal(red.parts.length, 1); assert.equal(red.parts[0].length, 2);
    // Other piece sizes keep the same keys
    assert.deepEqual(T.trace(px, w, h, { colors: 2, smooth: 1, minArea: 500 }).layers.every(l => t.layers.some(o => o.key === l.key)), true);
});
