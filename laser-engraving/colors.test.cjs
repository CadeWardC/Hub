// Run with: node --test laser-engraving/colors.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const C = require('./colors.js');
const S = require('./settings.js');

const sw = (color, power, speed, passes = 1) => ({ color, power, speed, passes });
const wood = {
    name: 'Basswood', base: '#e8d5b0',
    swatches: [sw('#c9a878', 20, 2000), sw('#7a4f2c', 60, 2000), sw('#2e1a0e', 100, 2000), sw('#d8c096', 20, 4000), sw('#a57c50', 60, 4000), sw('#6b4526', 100, 4000)]
};
const off = (a, b) => Math.hypot(...C.toLab(a).map((v, i) => v - C.toLab(b)[i]));

test('Lab converts there and back', () => {
    for (const c of ['#000000', '#ffffff', '#8a5a34', '#ff2d2d', '#102030']) assert.equal(C.fromLab(C.toLab(c)), c);
});

test('burned squares are measured, everything between them is estimated, nothing is guessed beyond', () => {
    assert.deepEqual(C.predict(wood, { power: 60, speed: 2000 }), { color: '#7a4f2c', estimated: false });
    const between = C.predict(wood, { power: 40, speed: 2000 });
    assert.equal(between.estimated, true);
    assert.ok(C.toLab(between.color)[0] < C.toLab('#c9a878')[0] && C.toLab(between.color)[0] > C.toLab('#7a4f2c')[0]);
    assert.equal(C.predict(wood, { power: 60, speed: 3000 }).estimated, true);
    assert.equal(C.predict(wood, { power: 60, speed: 1000 }), null);
    assert.equal(C.predict(wood, { power: 60, speed: 6000 }), null);
    assert.equal(C.predict(wood, { power: 60, speed: 2000, passes: 2 }), null);
    assert.deepEqual(C.predict(wood, { power: 0 }), { color: '#e8d5b0', estimated: false });
});

test('a wanted colour gives a burned square, or an estimate that predicts it back', () => {
    const exact = C.estimate(wood, '#7a4f2c');
    assert.deepEqual([exact.power, exact.speed, exact.estimated], [60, 2000, false]);
    const wish = C.predict(wood, { power: 41, speed: 2000 }).color, hit = C.estimate(wood, wish);
    assert.equal(hit.estimated, true);
    assert.ok(hit.off < 2);
    assert.ok(off(C.predict(wood, hit).color, wish) < 3);
    assert.ok(C.estimate(wood, '#0000ff').off > 8);
    assert.equal(C.estimate({ ...wood, swatches: [] }, wish), null);
});

test('sections run from the darkest colour to bare wood at one speed', () => {
    const { shades } = C.matchSections(wood, 5);
    assert.deepEqual([shades[0].power, shades[4].power], [100, 0]);
    assert.ok(shades.every((s, i) => s.speed === 2000 && (!i || s.power < shades[i - 1].power)));
});

test('a tilted photo is read back to the colours in it', () => {
    const grid = { powers: [10, 40, 70, 100], speeds: [2000, 5000] }, patch = 8;
    const corners = [{ x: 60, y: 50 }, { x: 540, y: 90 }, { x: 500, y: 330 }, { x: 90, y: 280 }];
    const image = { width: 600, height: 400, data: new Uint8ClampedArray(600 * 400 * 4) };
    const hex = (x, y, c) => image.data.set([...[1, 3, 5].map(k => parseInt(c.slice(k, k + 2), 16)), 255], (y * 600 + x) * 4);
    for (let y = 0; y < 400; y++) for (let x = 0; x < 600; x++) hex(x, y, '#e8d5b0');
    const at = C.projector(corners), want = [];
    C.gridCells(4, 2, patch).forEach((c, i) => {
        const color = '#' + [200 - i * 20, 150 - i * 15, 90 - i * 8].map(v => v.toString(16).padStart(2, '0')).join('');
        want.push(color);
        for (let a = 0; a <= 1; a += 0.004) for (let b = 0; b <= 1; b += 0.004) {
            const p = at(c.u + c.w * a, c.v + c.h * b);
            hex(Math.round(p.x), Math.round(p.y), color);
        }
    });
    const got = C.readTest(image, corners, grid, 1, patch);
    assert.deepEqual(got.swatches.map(s => s.color), want);
    assert.deepEqual([got.swatches[5].power, got.swatches[5].speed], [40, 5000]);
    assert.equal(got.base, '#e8d5b0');
    corners.forEach((c, i) => { const p = at(...[[0, 0], [1, 0], [1, 1], [0, 1]][i]); assert.ok(Math.hypot(p.x - c.x, p.y - c.y) < 1e-6); });
});

test('new swatches replace old ones; broken woods are dropped', () => {
    assert.deepEqual(C.mergeSwatches([sw('#111111', 10, 900), sw('#222222', 20, 900)], [sw('#333333', 10, 900)]), [sw('#222222', 20, 900), sw('#333333', 10, 900)]);
    assert.equal(C.cleanWood({ name: ' ' }), null);
    assert.deepEqual(C.cleanWood({ name: 'x', base: '"><b', swatches: [{ color: 'red', power: 5, speed: 5 }, sw('#111111', 10, 900)] }),
        { name: 'x', base: '#efe2c8', swatches: [sw('#111111', 10, 900)] });
});

test('cut suggestions start from the user\'s own presets', () => {
    const presets = [{ name: 'Basswood 4mm', power: 100, speed: 200, passes: 1 }, { name: 'Acrylic 3 mm', power: 90, speed: 100, passes: 2 }];
    const tip = (mm, wood) => C.suggestCut({ mm, wood, presets, watts: 10 });
    assert.deepEqual([tip(4, 'Basswood').speed, tip(4, 'Basswood').exact], [200, true]);
    assert.deepEqual([tip(3, 'Basswood').speed, tip(3, 'Basswood').preset, tip(3, 'Basswood').exact], [267, 'Basswood 4mm', false]);
    // Twice as thick: two passes at the same speed.
    assert.deepEqual([tip(8, 'Basswood').speed, tip(8, 'Basswood').passes], [200, 2]);
    assert.equal(tip(3, 'Walnut').otherWood, true);
    const rough = C.suggestCut({ mm: 4, presets: [], watts: 10 });
    assert.deepEqual([rough.power, rough.speed, rough.passes, rough.preset], [100, 250, 1, undefined]);
    assert.equal(C.suggestCut({ mm: 4, presets: [] }), null);
    assert.equal(C.suggestCut({ mm: null, presets, watts: 10 }), null);
});

test('red SVG lines and drawn outlines cut through until the user says otherwise', () => {
    const svg = { type: 'vector', layers: [{ color: '#ff0000' }, { color: '#0000ff' }, { color: '#ff0000' }], ops: [{ op: 'line' }, { op: 'line' }, { op: 'fill' }] };
    assert.deepEqual([0, 1, 2].map(i => S.isThrough(svg, i)), [true, false, false]);
    svg.ops[0].through = false;
    svg.ops[1].through = true;
    assert.deepEqual([0, 1].map(i => S.isThrough(svg, i)), [false, true]);
    assert.equal(S.isThrough({ type: 'rect', mode: 'cut' }), true);
    assert.equal(S.isThrough({ type: 'rect', mode: 'cut', through: false }), false);
    assert.equal(S.isThrough({ type: 'rect', mode: 'engrave' }), false);
    assert.equal(S.isThrough({ type: 'text', mode: 'cut' }), false);
});

test('fast settings take the quickest speed that keeps the contrast', () => {
    const quick = { ...wood, swatches: [...wood.swatches, sw('#d2b48c', 20, 5000), sw('#8a6844', 60, 5000), sw('#33200f', 100, 5000),
        sw('#c9a878', 100, 9000)] };
    // Nothing between bare wood and the weakest square that was burned.
    for (const fast of [true, false]) assert.ok(C.matchSections(wood, 6, fast).shades.every(s => s.power === 0 || s.power >= 20));
    assert.equal(C.matchSections(quick, 4, true).shades[0].speed, 5000);
    assert.equal(C.matchSections(quick, 4, true).clear, true);
});

test('uneven light is evened out by the bare wood around the grid', () => {
    const corners = [{ x: 150, y: 150 }, { x: 450, y: 150 }, { x: 450, y: 290 }, { x: 150, y: 290 }];
    const image = { width: 600, height: 440, data: new Uint8ClampedArray(600 * 440 * 4) };
    const grid = { powers: [20, 40, 60, 80], speeds: [1000, 2000] }, cells = C.gridCells(4, 2, 8);
    for (let y = 0; y < 440; y++) for (let x = 0; x < 600; x++) {
        const u = (x - 150) / 300, v = (y - 150) / 140, light = 0.55 + 0.45 * x / 600;
        const burned = cells.some(c => u >= c.u && u <= c.u + c.w && v >= c.v && v <= c.v + c.h);
        [220, 190, 150].forEach((k, i) => { image.data[(y * 600 + x) * 4 + i] = 255 * ((k / 255) ** 2.4 * light * (burned ? 0.3 : 1)) ** (1 / 2.4); });
    }
    const got = C.readTest(image, corners, grid, 1, 8).swatches.map(s => C.toLab(s.color)[0]);
    assert.ok(Math.max(...got) - Math.min(...got) < 3, got.join());
});

test('the wood that comes with the site is usable', () => {
    const starter = require('./starter-wood.js'), clean = C.cleanWood(starter);
    assert.equal(clean.swatches.length, 80);
    assert.deepEqual(clean, { name: starter.name, base: starter.base, swatches: starter.swatches, deep: starter.deep });
    // On a thinner board Calculate leaves out the powers that almost came through,
    // but for what was burned on 2 mm without trouble: 90% at 2000 mm/min.
    for (const fast of [true, false]) for (let n = 2; n <= 8; n++) {
        assert.ok(C.matchSections(C.safeWood(clean, 2), n, fast).shades.every(s => s.power < 70 || (s.power <= 90 && s.speed >= 2000)));
        assert.ok(C.matchSections(C.safeWood(clean, 1.5), n, fast).shades.every(s => s.power < 70));
    }
    assert.ok(C.knownOk(clean, { power: 90, speed: 2000 }, 2));
    for (const n of [{ power: 91, speed: 2000 }, { power: 90, speed: 1900 }, { power: 90, speed: 2000, passes: 2 }]) assert.ok(!C.knownOk(clean, n, 2));
    for (const mm of [null, 3.175, 3.2, 6]) assert.equal(C.safeWood(clean, mm), clean);
    assert.ok(C.matchSections(clean, 4, true).shades[0].speed >= C.matchSections(clean, 4).shades[0].speed);
});
