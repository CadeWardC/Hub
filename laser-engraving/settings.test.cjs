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
