const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const S = require('./settings.js');
const context = { window: {}, console, document: { addEventListener() {}, getElementById() { return null; } } };
vm.createContext(context);
for (const f of ['vector.js', 'settings.js']) vm.runInContext(fs.readFileSync(`${__dirname}/${f}`, 'utf8'), context);
vm.runInContext(fs.readFileSync(__dirname + '/script.js', 'utf8').replace(
    "document.addEventListener('DOMContentLoaded', init);", 'window.CADApp = CADApp;'), context);
const { CADApp } = context.window;

const layer = (kind, color) => ({ kind, color, shapes: [] });
const svg = (...layers) => ({ type: 'vector', layers, ops: layers.map(L => S.blankOp(L.kind, L.color)) });

test('a new SVG colour never gets a power or speed', () => {
    for (const kind of ['fill', 'line']) for (const color of ['#ff0000', '#fe0000', '#000000', '#0000ff', '#ffffff']) {
        const op = S.blankOp(kind, color);
        assert.equal(op.power, null);
        assert.equal(op.speed, null);
    }
});

test('an SVG needs numbers for every colour that burns', () => {
    const o = svg(layer('line', '#ff0000'), layer('fill', '#000000'), layer('fill', '#ffffff'));
    assert.deepEqual(S.needs(o), [0, 1]);
    assert.equal(S.state(o), 'needs');
    Object.assign(o.ops[0], { power: 80, speed: 400 });
    assert.deepEqual(S.needs(o), [1]);
    o.ops[1] = S.switchOp(o.ops[1], 'off');
    assert.equal(S.state(o), 'ready');
    o.ops[0] = S.switchOp(o.ops[0], 'off');
    assert.equal(S.state(o), 'off');
    assert.equal(S.state({ ...svg(layer('line', '#ff0000')), visible: false }), 'hidden');
});

test('a box needs both a power and a speed, within range', () => {
    const box = { type: 'rect', power: null, speed: null };
    assert.equal(S.state(box), 'needs');
    assert.equal(S.state({ ...box, power: 50 }), 'needs');
    assert.equal(S.state({ ...box, speed: 500 }), 'needs');
    assert.equal(S.state({ ...box, power: 0, speed: 500 }), 'needs');
    assert.equal(S.state({ ...box, power: 150, speed: 500 }), 'needs');
    assert.equal(S.state({ ...box, power: 50, speed: 500 }), 'ready');
});

test('fill and outline never share numbers; off and on again keeps them', () => {
    const fill = { ...S.blankOp('fill', '#000000'), power: 30, speed: 3000, passes: 2, presetName: 'Mine' };
    const line = S.switchOp(fill, 'line');
    assert.deepEqual([line.power, line.speed, line.passes, line.presetName], [null, null, 1, '']);
    const off = S.switchOp(fill, 'off');
    assert.equal(S.switchOp(off, 'fill').power, 30);
    assert.equal(S.switchOp(off, 'line').power, null);
});

test('numbers an older version filled in are cleared, typed and preset ones stay', () => {
    const o = svg(layer('line', '#ff0000'), layer('line', '#0000ff'), layer('fill', '#000000'));
    Object.assign(o.ops[0], { power: 100, speed: 300 });
    Object.assign(o.ops[1], { power: 25, speed: 2000 });
    Object.assign(o.ops[2], { power: 50, speed: 4000, presetName: 'Mine' });
    assert.equal(S.clearOldGuesses(o), true);
    assert.deepEqual(o.ops.map(p => p.power), [null, 25, 50]);
    const pic = { type: 'image', power: 40, speed: 1500 };
    assert.equal(S.clearOldGuesses(pic), true);
    assert.equal(pic.speed, null);
    assert.equal(S.clearOldGuesses({ type: 'rect', power: 40, speed: 1500 }), false);
});

test('nothing is exported while any visible item lacks numbers', async () => {
    const app = Object.create(CADApp.prototype);
    const files = [];
    let asked = null;
    Object.assign(app, { bed: { x: 100, y: 100 }, board: null, dom: {},
        downloadGC: text => files.push(text), focusNumbers: o => { asked = o; } });
    const box = { id: 1, name: 'A', type: 'rect', x: 5, y: 5, width: 10, height: 10, mode: 'cut', power: 50, speed: 500, passes: 1 };
    const unset = { ...box, id: 2, name: 'B', x: 30, power: null, speed: null };
    app.objects = [box, unset];
    await app.exportGC();
    assert.equal(files.length, 0);
    assert.equal(asked, unset);
    await assert.rejects(app.boardSplit({}), /power and speed for “B”/);
    unset.visible = false;
    await app.exportGC();
    assert.equal(files.length, 1);
    assert.match(files[0], /S500 F500/);
    assert.doesNotMatch(files[0], /Layer: B/);
    Object.assign(unset, { visible: true, power: 20, speed: 900 });
    await app.exportGC();
    assert.match(files[1], /S200 F900/);
});

test('alignment holes need their own numbers before a position can be downloaded', async () => {
    const app = Object.create(CADApp.prototype);
    app.boardJob = { holePower: null, holeSpeed: null };
    await assert.rejects(app.boardTileGcode({}, { n: 1, cutHoles: [{}] }), /hole power and hole speed/);
});

test('emptying a number box unsets it', () => {
    const read = CADApp.prototype.readNumber;
    assert.equal(read('power', ''), null);
    assert.equal(read('speed', '0'), null);
    assert.equal(read('power', '250'), 100);
    assert.equal(read('passes', ''), undefined);
    assert.equal(read('passes', '2.7'), 2);
});

const shade = (power, speed = null) => ({ power, speed });

test('shade sections need a speed and a power each; 0 means unburned', () => {
    const pic = { type: 'image', engraveMode: 'sections', shades: S.blankShades(4), power: 40, speed: 900 };
    assert.deepEqual(pic.shades, [shade(null), shade(null), shade(null), shade(0)]);
    assert.equal(S.state(pic), 'needs');
    pic.shades = [shade(70, 3000), shade(40), shade(20, 3000), shade(0)];
    assert.equal(S.state(pic), 'needs');
    pic.shades = [shade(70, 3000), shade(40, 2000), shade(20, 3000), shade(0)];
    assert.equal(S.state(pic), 'ready');
    // Files from when sections shared the picture's speed.
    const old = { type: 'image', shades: [70, 0], speed: 3000 };
    S.upgradeShades(old);
    assert.deepEqual(old.shades, [shade(70, 3000), shade(0, 3000)]);
    assert.equal(S.state({ ...pic, shades: [shade(0), shade(0)] }), 'off');
    assert.deepEqual(S.evenShades([shade(60, 3000), shade(null), shade(null), shade(0)]),
        [shade(60, 3000), shade(40, 3000), shade(20, 3000), shade(0)]);
    assert.deepEqual(S.evenShades([shade(60, 1000), shade(null), shade(20, 3000)])[1], shade(40, 2000));
    assert.equal(S.evenShades([shade(null), shade(null), shade(0)]), null);
    assert.deepEqual(S.resizeShades([shade(60, 900), shade(40, 900), shade(0)], 4), [shade(60, 900), shade(null), shade(null), shade(0)]);
    assert.deepEqual([0, 63, 64, 127, 128, 255].map(g => S.shadeIndex(g, 4)), [0, 0, 1, 1, 2, 3]);
});

test('a shade test is filled in from numbers used for filling, never from a cut', () => {
    const t = S.testDefaults({ power: 50, speed: 3000, passes: 2 });
    assert.deepEqual(S.testGrid(t), { powers: [5, 10, 15, 20, 25, 30, 35, 40, 45, 50], speeds: [3000] });
    assert.equal(t.passes, 2);
    assert.deepEqual(S.testGrid(S.testDefaults(null)).speeds, [2000, 4000, 6000]);
    assert.equal(S.testGrid({ ...t, to: null }), null);
    assert.equal(S.fillNumbers({ type: 'rect', mode: 'cut', power: 90, speed: 200 }), null);
    const best = S.fillNumbers({ type: 'image', engraveMode: 'sections', shades: [shade(55, 1200), shade(null), shade(0)], speed: 2000 });
    assert.deepEqual([best.power, best.speed], [55, 1200]);
});

test('a shade test burns every patch, turned or not, and stays out of the job', async () => {
    const app = Object.create(CADApp.prototype);
    const files = [];
    Object.assign(app, { bed: { x: 200, y: 200 }, board: null, dom: {}, selectedId: null, focusNumbers() {},
        measureTextObject(o) { o.width = 5; o.height = 3; }, generateTextMoves: () => ['M5'],
        downloadGC: (text, name) => files.push({ text, name }) });
    const test1 = { id: 1, name: 'T', type: 'shadetest', mode: 'engrave', x: 20, y: 60, rotation: 0,
        test: { from: 10, to: 30, steps: 3, slow: 1000, fast: 2000, rows: 2, passes: 1, patch: 8 } };
    app.sizeShadeTest(test1);
    app.objects = [test1];
    await app.exportGC();
    assert.equal(files[0].name, 'shade-test.gc');
    for (const s of ['S100 F1000', 'S200 F1000', 'S300 F1000', 'S100 F2000', 'S200 F2000', 'S300 F2000']) assert.ok(files[0].text.includes(s), s);
    // Every patch stays inside the test's own footprint when it is turned.
    const turned = { ...test1, rotation: 30 }, box = app.rotatedBBox(turned);
    for (const p of app.shadeTestParts(turned)) {
        const b = app.rotatedBBox(p);
        assert.ok(b.x >= box.x - 0.01 && b.y >= box.y - 0.01 && b.x + b.w <= box.x + box.w + 0.01 && b.y + b.h <= box.y + box.h + 0.01);
    }
    app.objects.push({ id: 2, name: 'A', type: 'rect', x: 5, y: 5, width: 10, height: 10, mode: 'cut', power: 50, speed: 500, passes: 1 });
    await app.exportGC();
    assert.equal(files[1].name, 'engrave.gc');
    assert.doesNotMatch(files[1].text, /shadetest/);
});

test('text in a font this device lacks blocks the export until another is picked', async () => {
    const app = Object.create(CADApp.prototype);
    const files = [], focused = [];
    const text = { id: 1, name: 'T', type: 'text', text: 'Hi', font: 'Curly', fontSize: 10, x: 5, y: 5, width: 10, height: 12, mode: 'engrave', power: 20, speed: 900, passes: 1 };
    Object.assign(app, { bed: { x: 100, y: 100 }, board: null, dom: {}, selectedId: null, objects: [text], userFonts: {},
        fontCache: new Map([['Curly', false]]), generateTextMoves: () => ['G0 X5 Y90', 'G1 X9 S200 F900', 'M5'],
        focusNumbers: o => focused.push(o), downloadGC: t => files.push(t) });
    await app.exportGC();
    assert.equal(files.length, 0);
    assert.deepEqual(focused, [text]);
    assert.match(app.needsText([text]), /font this device doesn't have/);
    text.font = '';
    await app.exportGC();
    assert.equal(files.length, 1);
});

test('a test row is swept at one speed, with a run-up and only its squares burned', () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 200, y: 200 };
    const t = { from: 10, to: 30, steps: 3, slow: 6000, fast: 6000, rows: 1, passes: 1, patch: 8 };
    const lines = app.shadeRowMoves({ type: 'shadetest', x: 20, y: 60, width: 38, height: 14, rotation: 0, test: t });
    const first = lines.slice(lines.findIndex(l => l.startsWith('G0')), lines.findIndex(l => l.startsWith('G0')) + 8);
    assert.deepEqual([...first.map(l => l.replace(/ Y\S+/, '').replace(' F6000', ''))],
        ['G0 X16 S0', 'G1 X31 S0', 'G1 X39 S100', 'G1 X40 S0', 'G1 X48 S200', 'G1 X49 S0', 'G1 X57 S300', 'G1 X72 S0']);
    assert.ok(lines.filter(l => l.startsWith('G1')).every(l => l.endsWith('F6000')));
    assert.equal(lines.filter(l => l.startsWith('G0')).length, 80);
});

test('a slow shade test still runs 5 mm past its squares, unless the plate ends', () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 200, y: 200 };
    const obj = { type: 'shadetest', x: 20, y: 60, rotation: 0, test: { from: 10, to: 30, steps: 3, slow: 1000, fast: 1000, rows: 1, passes: 1, patch: 8 } };
    app.sizeShadeTest(obj);
    const xs = app.shadeRowMoves(obj).filter(l => /^G/.test(l)).map(l => Number(/X(\S+)/.exec(l)[1]));
    assert.deepEqual([Math.min(...xs), Math.max(...xs)], [26, 62]);
    assert.equal(app.testTooClose(obj), false);
    assert.equal(app.testTooClose({ ...obj, x: 200 - obj.width }), true);
});

test('a line test outlines every square once, on its own file, with gentle labels', async () => {
    const app = Object.create(CADApp.prototype), files = [], labels = [];
    Object.assign(app, { bed: { x: 200, y: 200 }, board: null, dom: {}, selectedId: null, focusNumbers() {},
        measureTextObject(o) { o.width = 5; o.height = 3; }, generateTextMoves: o => { labels.push(o); return ['M5']; },
        downloadGC: (text, name) => files.push({ text, name }) });
    const obj = { id: 1, name: 'L', type: 'shadetest', mode: 'cut', x: 5, y: 100, rotation: 0, test: S.lineTestDefaults() };
    app.sizeShadeTest(obj);
    app.objects = [obj];
    await app.exportGC();
    assert.equal(files[0].name, 'line-test.gc');
    const lines = files[0].text.split('\n');
    // Four sides for each of the 50 squares, at the numbers on its labels.
    for (const speed of [300, 600, 900, 1200, 1500]) for (let p = 100; p <= 1000; p += 100) {
        assert.equal(lines.filter(l => l.startsWith('G1') && l.endsWith(` S${p} F${speed}`)).length, 4, `${p} ${speed}`);
    }
    assert.ok(labels.every(l => l.power / l.speed <= 0.0301 && l.passes === 1));
    assert.ok(app.estimateObjectSeconds(obj) > 50 * 32 / 1500 * 60);
});

test('more contrast spreads middle greys and leaves blank, clear and pale pixels alone', () => {
    const w = 60, h = 60, data = new Uint8ClampedArray(w * h * 4);
    const put = (i, g, a = 255) => { data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = g; data[i * 4 + 3] = a; };
    for (let i = 0; i < w * h; i++) put(i, 110 + (i * 7) % 60);
    put(0, 255); put(1, 120, 0); put(2, 235);
    const before = data.slice();
    S.boostContrast(data, w, h);
    const greys = [...data].filter((_, i) => i % 4 === 0).slice(3);
    assert.ok(Math.max(...greys) - Math.min(...greys) > 59 * 1.4);
    assert.deepEqual([...data.slice(0, 8)], [...before.slice(0, 8)]);
    assert.ok(data[8] >= 235);
    // Darker pixels stay darker.
    const pairs = [...before].map((g, i) => [g, data[i]]).filter((_, i) => i % 4 === 0 && i > 12 && i < 80).sort((a, b) => a[0] - b[0]);
    assert.ok(pairs.every((p, i) => !i || p[1] >= pairs[i - 1][1] - 3));
    const flat = new Uint8ClampedArray(400).fill(128);
    S.boostContrast(flat, 10, 10);
    assert.ok(flat.every(v => v === 128));
});

test('making pinks lighter lifts a tongue above golden fur and keeps greys', () => {
    const grey = (rgb, pinks) => { const d = new Uint8ClampedArray([...rgb, 255]); S.toGrey(d, pinks); return d[0]; };
    const tongue = [205, 125, 165], fur = [200, 140, 80];
    assert.ok(Math.abs(grey(tongue) - grey(fur)) < 12);
    assert.ok(grey(tongue, true) - grey(fur, true) > 60);
    for (const v of [0, 90, 255]) assert.deepEqual([grey([v, v, v]), grey([v, v, v], true)], [v, v]);
    assert.equal(S.hasColor(new Uint8ClampedArray(400).fill(120)), false);
    assert.equal(S.hasColor(new Uint8ClampedArray([...tongue, 255])), true);
});

test('several items export as one job that circles nothing and switches the laser on once', async () => {
    const app = Object.create(CADApp.prototype), files = [];
    const box = (id, x, more) => ({ id, name: 'B' + id, type: 'rect', x, y: 5, width: 10, height: 10, passes: 1, ...more });
    Object.assign(app, { bed: { x: 100, y: 100 }, board: null, dom: {}, selectedId: null, focusNumbers() {}, downloadGC: t => files.push(t),
        objects: [box(1, 5, { mode: 'engrave', power: 20, speed: 900 }), box(2, 40, { mode: 'engrave', power: 30, speed: 800 }), box(3, 70, { mode: 'cut', power: 90, speed: 300 })] });
    await app.exportGC();
    const lines = files[0].split('\n'), count = re => lines.filter(l => re.test(l)).length;
    for (const re of [/^M3\b/, /^M5\b/, /^M8\b/, /^M9\b/, /^; Bounds:/]) assert.equal(count(re), 1, String(re));
    assert.equal(count(/^M0\b|Bounding box/), 0);
    assert.equal(count(/^; --- Layer/), 3);
    assert.match(files[0], /; Bounds: X5 Y85 to X80 Y95/);
    // Also when an item switches the laser off itself, as pictures and text do.
    const own = app.generateObjectMoves;
    app.generateObjectMoves = async o => [...await own.call(app, o), 'M5'];
    await app.exportGC();
    delete app.generateObjectMoves;
    assert.equal(files.pop(), files[0]);
    // Power is off at the end of each item, before the travel to the next.
    lines.forEach((l, i) => { if (i && /^; --- Layer/.test(l) && !/^M8/.test(lines[i - 1])) assert.equal(lines[i - 1], 'S0'); });
    context.localStorage = { getItem: () => '1' };
    try { await app.exportGC(); } finally { delete context.localStorage; }
    assert.equal(files[1].split('Bounding box preview').length, 2);
    assert.equal(files[1].split('\nM0\n').length, 2);
});
