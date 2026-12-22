// Run with: node --test laser-engraving/outline.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/script.js', 'utf8');
const context = { window: { LaserVector: require('./vector.js') }, document: { addEventListener() {}, getElementById() { return null; } }, console };
vm.createContext(context);
vm.runInContext(source.replace('document.addEventListener(\'DOMContentLoaded\', init);',
    'window.testing = { traceOutlineMask, ditherImageData, getVisibleImageBounds, getArtBounds, lotsOfBlank, CADApp };'), context);
const { traceOutlineMask, ditherImageData, getVisibleImageBounds, getArtBounds, lotsOfBlank, CADApp } = context.window.testing;
const mask = (w, h, predicate) => Uint8Array.from({ length: w * h }, (_, i) => +predicate(i % w, Math.floor(i / w)));

test('image dimensions exclude transparent margins and include faint edge pixels', () => {
    const data = new Uint8ClampedArray(8 * 6 * 4);
    data[(2 * 8 + 3) * 4 + 3] = 255;
    data[(4 * 8 + 6) * 4 + 3] = 1;
    const bounds = getVisibleImageBounds({ data, width: 8, height: 6 });
    assert.deepEqual({ ...bounds }, { x: 3, y: 2, width: 4, height: 3 });
});

test('visible bounds handle opaque, fully transparent and single-pixel images', () => {
    const data = new Uint8ClampedArray(4 * 3 * 4).fill(255);
    assert.deepEqual({ ...getVisibleImageBounds({ data, width: 4, height: 3 }) },
        { x: 0, y: 0, width: 4, height: 3 });
    data.fill(0);
    assert.equal(getVisibleImageBounds({ data, width: 4, height: 3 }), null);
    data[(2 * 4 + 3) * 4 + 3] = 255;
    assert.deepEqual({ ...getVisibleImageBounds({ data, width: 4, height: 3 }) },
        { x: 3, y: 2, width: 1, height: 1 });
});

test('traces a concave subject, closes paths and excludes interior holes', () => {
    const concave = traceOutlineMask(mask(10, 10, (x, y) => x >= 2 && y >= 2 && x < 8 && y < 8 && (x < 4 || y > 5)), 10, 10, 0);
    assert.equal(concave.length, 1);
    assert.equal(concave[0].length, 7);
    assert.deepEqual(concave[0][0], concave[0].at(-1));
    const ring = traceOutlineMask(mask(10, 10, (x, y) => x >= 2 && y >= 2 && x < 8 && y < 8 && !(x > 3 && x < 6 && y > 3 && y < 6)), 10, 10, 0);
    assert.equal(ring.length, 1);
    assert.equal(ring[0].length, 5);
});

test('disk padding matches brute-force Euclidean distance for fractional radii', () => {
    for (const radius of [0.5, 1, 1.5, 2.75, 4]) {
        const w = 18, h = 16, seeds = [[6, 6], [9, 8], [8, 10]];
        const actual = mask(w, h, (x, y) => seeds.some(([a, b]) => x === a && y === b));
        traceOutlineMask(actual, w, h, radius);
        const expected = mask(w, h, (x, y) => seeds.some(([a, b]) => (x - a) ** 2 + (y - b) ** 2 <= radius ** 2));
        assert.deepEqual(actual, expected);
    }
});

test('diagonally touching subjects stay separate; blank images have no outline', () => {
    assert.equal(traceOutlineMask(mask(5, 5, (x, y) => x === y && x > 0 && x < 4), 5, 5, 0).length, 3);
    assert.equal(traceOutlineMask(new Uint8Array(25), 5, 5, 2).length, 0);
});

test('transparent pixels stay invisible during dithering; opaque white details remain intact', () => {
    const image = { width: 3, height: 1, data: new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255, 255]) };
    ditherImageData(image);
    assert.deepEqual([...image.data], [255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255, 255]);
});

test('outline paths rotate with their image, export closed G-code, and undo together', () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 100, y: 100 };
    const image = { id: 1, type: 'image', x: 10, y: 20, width: 20, height: 10, rotation: 90 };
    const point = app.toWorld(image, 10, 20);
    assert.equal(point.x, 25);
    assert.equal(point.y, 15);
    const outline = { id: 2, type: 'polyline', rotation: 0, power: 0, speed: 1500,
        points: [{ x: 1, y: 1 }, { x: 3, y: 1 }, { x: 3, y: 3 }, { x: 1, y: 1 }] };
    const moves = app.generatePolylineMoves(outline);
    assert.equal(moves.length, 4);
    assert.match(moves.at(-1), /X1 Y99 S0 F1500/);
    app.objects = [image, outline];
    for (const name of ['renderObjects', 'renderSelection', 'renderLayersPanel', 'updatePropertiesPanel']) app[name] = () => {};
    app.selectObject = id => { app.selectedId = id; };
    const command = { type: 'outline', objects: [outline] };
    app.applyCommand(command, true);
    assert.equal(app.objects.length, 1);
    app.applyCommand(command, false);
    assert.equal(app.objects.length, 2);
    assert.equal(JSON.stringify(app.objects[1].points), JSON.stringify(outline.points));
});

test('white and see-through edges are blank, faint artwork is not', () => {
    const data = new Uint8ClampedArray(10 * 8 * 4).fill(255);
    const put = (x, y, g, a) => data.set([g, g, g, a], (y * 10 + x) * 4);
    put(0, 0, 0, 5);
    put(9, 7, 250, 255);
    assert.equal(getArtBounds({ data, width: 10, height: 8 }), null);
    put(3, 2, 240, 255);
    put(6, 5, 0, 255);
    assert.deepEqual({ ...getArtBounds({ data, width: 10, height: 8 }) }, { x: 3, y: 2, width: 4, height: 4 });
    assert.equal(lotsOfBlank({ width: 95, height: 95 }, { width: 100, height: 100 }), false);
    assert.equal(lotsOfBlank({ width: 100, height: 60 }, { width: 100, height: 100 }), true);
});

test('cropping an SVG leaves the artwork the same size in the same place', () => {
    const app = Object.create(CADApp.prototype);
    const box = (x, y, w, h) => ({ rule: 'nonzero', rings: [[x, y, x + w, y, x + w, y + h, x, y + h, x, y]] });
    const obj = { type: 'vector', x: 10, y: 20, width: 400, height: 200, natW: 200, natH: 100, rotation: 30,
        ops: [{ op: 'off' }, { op: 'fill', power: 30, speed: 900 }],
        layers: [{ kind: 'fill', color: '#ffffff', shapes: [box(0, 0, 200, 100)] }, { kind: 'fill', color: '#000000', shapes: [box(50, 40, 30, 20)] }] };
    const cut = app.croppedVector(obj);
    assert.deepEqual([cut.width, cut.height, cut.natW, cut.natH], [60, 40, 30, 20]);
    assert.equal(cut.layers.length, 1);
    assert.deepEqual([...cut.ops], [obj.ops[1]]);
    const was = app.toWorld(obj, 10 + 50 * 2, 20 + 40 * 2), now = app.toWorld(cut, cut.x, cut.y);
    assert.ok(Math.hypot(was.x - now.x, was.y - now.y) < 1e-6);
    assert.equal(app.croppedVector(cut), null);
    // A white page the user chose to burn is artwork.
    assert.equal(app.croppedVector({ ...obj, ops: [{ op: 'fill', power: 10, speed: 900 }, obj.ops[1]] }), null);
});
