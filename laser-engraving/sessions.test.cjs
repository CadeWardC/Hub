const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/script.js', 'utf8');
let blankRows = new Set([1]);
let marginFixture = false;
const context = {
    window: { LaserVector: require('./vector.js') }, console, setTimeout, clearTimeout,
    Image: class { set src(value) { queueMicrotask(() => this.onload()); } },
    document: {
        addEventListener() {}, getElementById() { return null; },
        createElement() {
            return { getContext: () => ({ drawImage() {}, getImageData(x, y, w, h) {
                const data = new Uint8ClampedArray(w * h * 4);
                for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
                    const i = (r * w + c) * 4;
                    data[i] = data[i + 1] = data[i + 2] = (r + c) % 3 * 80;
                    data[i + 3] = blankRows.has(r) ? 0 : 255;
                    if (marginFixture) {
                        data[i] = data[i + 1] = data[i + 2] = c === 1 || c === 3 ? 0 : 255;
                        data[i + 3] = 255;
                    }
                }
                return { data };
            } }) };
        }
    }
};
vm.createContext(context);
vm.runInContext(fs.readFileSync(__dirname + '/settings.js', 'utf8'), context);
vm.runInContext(source.replace("document.addEventListener('DOMContentLoaded', init);",
    'window.testing = { CADApp, imageSessionRange };'), context);
const { CADApp, imageSessionRange } = context.window.testing;

test('session ranges cover each row exactly once, including odd sizes and extreme splits', () => {
    for (const height of [0.2, 0.5, 1.13, 100]) for (const sessionSplit of [1, 33, 50, 99]) {
        const obj = { height, sessionSplit };
        const a = imageSessionRange(obj, 1), b = imageSessionRange(obj, 2);
        assert.equal(a.start, 0);
        assert.equal(a.end, b.start);
        assert.equal(b.end, Math.round(height / 0.1));
        assert.ok(a.end > 0 && b.end > b.start);
    }
    assert.throws(() => imageSessionRange({ height: 0.1 }, 1), /two scan rows/);
});

function burns(lines, initial) {
    let x = initial.x, y = initial.y;
    const result = [];
    for (const line of lines) {
        if (!/^G[01] /.test(line)) continue;
        const nx = / X(-?[\d.]+)/.exec(line), ny = / Y(-?[\d.]+)/.exec(line);
        const power = / S([\d.]+)/.exec(line);
        const endX = nx ? Number(nx[1]) : x, endY = ny ? Number(ny[1]) : y;
        if (line.startsWith('G1 ') && power && Number(power[1]) > 0) {
            result.push(JSON.stringify([x, y, endX, endY, Number(power[1])].map(v => Math.round(v * 1000) / 1000)));
        }
        x = endX; y = endY;
    }
    return result;
}

test('two sessions preserve original burn segments, scan parity, rotation and passes', async () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 100, y: 100 };
    for (const rotation of [0, 37, 90]) for (const engraveMode of ['dither', 'grayscale']) for (const passes of [1, 2]) {
        const obj = { type: 'image', x: 12, y: 15, width: 0.4, height: 0.7, power: 40,
            speed: 1500, passes, rotation, engraveMode, sessionSplit: 40, href: 'fixture' };
        const initial = app.mp(obj, obj.x, obj.y);
        const full = await app.generateImageMoves(obj);
        const first = await app.generateImageMoves(obj, imageSessionRange(obj, 1));
        const second = await app.generateImageMoves(obj, imageSessionRange(obj, 2));
        assert.equal(first[1], 'S0');
        assert.match(second[2], /^G0 X.* Y/);
        assert.match(second.find(l => l.startsWith('G1 ')), /F1500/);
        assert.equal(second.at(-1), 'M5');
        assert.deepEqual([...burns(first, initial), ...burns(second, initial)].sort(), burns(full, initial).sort());
    }
});

test('shade sections burn each grey at its own power and leave 0% sections alone', async () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 100, y: 100 };
    // The fixture's greys are 0, 80 and 160: sections 0, 1 and 2 of 4.
    const obj = { type: 'image', x: 12, y: 15, width: 0.4, height: 0.7, power: null, speed: null,
        passes: 1, engraveMode: 'sections', shades: [{ power: 60, speed: 3000 }, { power: 35.5, speed: 1500 }, { power: 10, speed: 1500 }, { power: 0, speed: null }], href: 'fixture' };
    const powers = async o => [...new Set(burns(await app.generateImageMoves(o), app.mp(o, o.x, o.y)).map(b => JSON.parse(b)[4]))].sort((a, b) => a - b);
    assert.deepEqual(await powers(obj), [100, 355, 600]);
    assert.deepEqual(await powers({ ...obj, shades: obj.shades.map((s, i) => i === 1 ? { power: 0, speed: null } : s) }), [100, 600]);
    const first = await app.generateImageMoves(obj, imageSessionRange(obj, 1));
    const second = await app.generateImageMoves(obj, imageSessionRange(obj, 2));
    const start = app.mp(obj, obj.x, obj.y);
    assert.deepEqual([...burns(first, start), ...burns(second, start)].sort(), burns(await app.generateImageMoves(obj), start).sort());
    const gc = await app.objectToGC({ ...obj, name: 'P' });
    assert.match(gc, /Shade sections, darkest first: 60% at 3000, 35.5% at 1500, 10% at 1500, unburned/);
    // Every burning move runs at the speed of its own section, also when two
    // sections share a power.
    for (const shades of [obj.shades, obj.shades.map(s => s.power ? { ...s, power: 60 } : s)]) {
        let feed = null;
        const seen = new Set();
        for (const line of await app.generateImageMoves({ ...obj, shades })) {
            const F = /F([\d.]+)/.exec(line), power = /S([\d.]+)/.exec(line);
            if (F) feed = Number(F[1]);
            if (power && Number(power[1]) > 0) seen.add(`${power[1]}@${feed}`);
        }
        const want = shades.filter(s => s.power).map(s => `${s.power * 10}@${s.speed}`);
        assert.deepEqual([...seen].sort(), [...new Set(want)].sort());
    }
    const time = o => app.generateImageMoves(o, undefined, true);
    const slower = k => ({ ...obj, shades: obj.shades.map(s => ({ ...s, speed: s.speed && s.speed / k })) });
    assert.ok(Math.abs(await time(slower(4)) - 2 * await time(slower(2))) < 1e-9);
});

test('blank image rows produce no travel and each pass positions at its first active row', async () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 100, y: 100 };
    const obj = { type: 'image', x: 12, y: 15, width: 0.4, height: 0.7,
        power: 40, speed: 1500, passes: 2, href: 'fixture' };
    try {
        blankRows = new Set([0, 1, 3, 5, 6]);
        const lines = await app.generateImageMoves(obj);
        const travel = lines.filter(l => l.startsWith('G0 '));
        assert.equal(travel.length, 4); // Only two active rows per pass.
        assert.equal(travel[0], 'G0 X11.1 Y84.8 S0');
        assert.equal(travel[2], travel[0]);
        assert.ok(travel.every(l => /Y84\.[68] S0$/.test(l)));
        blankRows = new Set([0, 1, 2, 3, 4, 5, 6]);
        const empty = await app.generateImageMoves(obj);
        assert.ok(empty.every(l => !/^G[01] /.test(l)));
        blankRows = new Set();
        const filled = await app.generateImageMoves(obj);
        assert.equal(filled[1], 'G0 X11 Y85 S0');
    } finally {
        blankRows = new Set([1]);
    }
});

test('image scans trim side margins while preserving burn positions, internal gaps and rotated sessions', async () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 100, y: 100 };
    marginFixture = true;
    try {
        for (const rotation of [0, 37, 90]) for (const engraveMode of ['dither', 'grayscale']) {
            const obj = { type: 'image', x: 12, y: 15, width: 0.5, height: 0.2,
                power: 40, speed: 1500, passes: 2, rotation, engraveMode, href: 'fixture' };
            const initial = app.mp(obj, obj.x, obj.y);
            const expected = [];
            for (let pass = 0; pass < 2; pass++) for (let row = 0; row < 2; row++) {
                for (const col of row === 0 ? [1, 3] : [3, 1]) {
                    const from = app.mp(obj, obj.x + (col + row) * 0.1, obj.y + row * 0.1);
                    const to = app.mp(obj, obj.x + (col + 1 - row) * 0.1, obj.y + row * 0.1);
                    expected.push(JSON.stringify([from.x, from.y, to.x, to.y, 400].map(v => Math.round(v * 1000) / 1000)));
                }
            }
            const full = await app.generateImageMoves(obj);
            assert.deepEqual(burns(full, initial), expected);
            assert.equal(full.filter(l => /^G1 /.test(l)).length, 20); // Burns, interior gap and two laser-off margins per row.
            assert.equal(full.filter(l => /^G1 .* S0/.test(l)).length, 12);
            const first = await app.generateImageMoves(obj, { start: 0, end: 1 });
            const second = await app.generateImageMoves(obj, { start: 1, end: 2 });
            assert.deepEqual([...burns(first, initial), ...burns(second, initial)].sort(), expected.slice().sort());
        }
    } finally { marginFixture = false; }
});

test('one millimetre margins are laser-off, clipped at bed edges, and split pauses preserve burns', async () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 100, y: 100 };
    marginFixture = true;
    try {
        const obj = { type: 'image', x: 12, y: 15, width: 0.5, height: 0.2,
            power: 40, speed: 1500, passes: 2, sessionSplit: 50, href: 'fixture' };
        const base = await app.generateImageMoves(obj);
        assert.equal(base[1], 'G0 X11.1 Y85 S0');
        assert.ok(base.includes('G1 X13.4 S0'));
        const paused = await app.generateImageMoves({ ...obj, pauseAtSplit: true });
        assert.equal(paused.filter(l => l === 'M0').length, 2);
        for (let i = 0; i < paused.length; i++) if (paused[i] === 'M0') {
            assert.equal(paused[i - 1], 'M5');
            assert.equal(paused[i + 1], 'M3 S0');
        }
        const initial = app.mp(obj, obj.x, obj.y);
        assert.deepEqual(burns(paused, initial), burns(base, initial));
        const session = await app.generateImageMoves({ ...obj, pauseAtSplit: true }, { start: 0, end: 1 });
        assert.ok(!session.includes('M0'));
        for (const rotation of [0, 90]) {
            const edge = await app.generateImageMoves({ ...obj, x: 0, y: 0.2, rotation });
            for (const line of edge) for (const match of line.matchAll(/\b[XY](-?[\d.]+)/g)) {
                assert.ok(Number(match[1]) >= 0 && Number(match[1]) <= 100);
            }
        }
    } finally { marginFixture = false; }
});

test('image estimate matches exported feed distance with margins, rotation, passes and blank rows', async () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 100, y: 100 };
    for (const rotation of [0, 37, 90]) for (const engraveMode of ['dither', 'grayscale']) {
        const obj = { type: 'image', x: 0.2, y: 0.3, width: 0.5, height: 0.7,
            rotation, engraveMode, power: 40, speed: 1500, passes: 2, href: 'fixture' };
        const lines = await app.generateImageMoves(obj);
        let x = 0, y = 0, distance = 0;
        for (const line of lines) {
            if (!/^G[01] /.test(line)) continue;
            const mx = / X(-?[\d.]+)/.exec(line), my = / Y(-?[\d.]+)/.exec(line);
            const nx = mx ? Number(mx[1]) : x, ny = my ? Number(my[1]) : y;
            if (line.startsWith('G1 ')) distance += Math.hypot(nx - x, ny - y);
            x = nx; y = ny;
        }
        const estimate = await app.estimateImageSeconds(obj);
        assert.ok(Math.abs(estimate - distance / obj.speed * 60) < 0.002);
        // Slower than this the run-up stays 1 mm, so only the pace changes.
        obj.speed /= 2;
        assert.ok(Math.abs(await app.estimateImageSeconds(obj) - estimate * 2) < 1e-9);
    }
    try {
        blankRows = new Set([0, 1, 2, 3, 4, 5, 6]);
        assert.equal(await app.estimateImageSeconds({ type: 'image', x: 12, y: 15, width: 0.5,
            height: 0.7, power: 40, speed: 1500, href: 'fixture' }), 0);
    } finally { blankRows = new Set([1]); }
});

test('legacy dither displays recover alpha while current images keep their own alpha', () => {
    const app = Object.create(CADApp.prototype);
    app.scale = 1;
    const obj = { type: 'image', id: 1, x: 0, y: 0, width: 10, height: 10, rotation: 20,
        engraveMode: 'dither', grayscaleHref: 'original-alpha', ditheredHref: 'old-dither' };
    const old = app.objectToSVG(obj);
    assert.match(old, /mask-type:alpha/);
    assert.match(old, /href="original-alpha"/);
    assert.match(old, /mask="url\(#image-alpha-1\)"/);
    assert.doesNotMatch(app.objectToSVG({ ...obj, ditherAlphaPreserved: true }), /<mask/);
    assert.doesNotMatch(app.objectToSVG({ ...obj, engraveMode: 'grayscale' }), /<mask/);
});

test('session download is a standalone file for the selected image with power cleared before M3', async () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 100, y: 100 };
    app.selectedId = 1;
    app.objects = [{ id: 1, name: 'Tiger', type: 'image', x: 10, y: 10, width: 0.4,
        height: 0.7, power: 40, speed: 1500, mode: 'engrave', href: 'fixture' }];
    const status = {}, button = { disabled: false };
    context.document.getElementById = id => id === 'session-status' ? status : { value: '40', reportValidity: () => true };
    let saved;
    app.downloadGC = (content, name) => { saved = { content, name }; };
    await app.exportImageSession(2, button);
    // The laser circles the bounds itself, so the file doesn't.
    assert.doesNotMatch(saved.content, /Bounding box preview|M0\n/);
    context.localStorage = { getItem: () => '1' };
    try { await app.exportImageSession(2, button); } finally { delete context.localStorage; }
    assert.equal(saved.name, 'Tiger-session-2.gc');
    assert.match(saved.content, /Scan rows 4-7 of 7/);
    assert.ok(saved.content.indexOf('S0') < saved.content.indexOf('M3'));
    // Switched on, the 2% bounding box comes first and waits for the button.
    assert.match(saved.content, /Bounding box preview at 2%[\s\S]*?S20 F1500[\s\S]*?M5\nS0\nM0\n[\s\S]*?S\d+ F1500/);
    assert.match(saved.content, /M5\nM9\nG0 X0 Y0$/);
    assert.equal(button.disabled, false);
    assert.match(status.textContent, /downloaded/);
});

test('fast pictures get a longer laser-off run-up, still inside the bed', async () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 100, y: 100 };
    const reach = async (x, speed) => {
        const obj = { type: 'image', x, y: 15, width: 0.4, height: 0.7, power: 50, speed, passes: 1, engraveMode: 'grayscale', href: 'fixture' };
        const xs = (await app.generateImageMoves(obj)).map(l => /X(-?[\d.]+)/.exec(l)).filter(Boolean).map(m => Number(m[1]));
        return [Math.min(...xs), Math.max(...xs)];
    };
    const slow = await reach(50, 1500), fast = await reach(50, 4500);
    assert.ok(slow[0] >= 49 && slow[1] <= 51.4);
    assert.ok(fast[0] < 44.6 && fast[0] > 44.3 && fast[1] > 55.7);
    assert.equal((await reach(2, 4500))[0], 0);
});

test('fills only burn at full speed: laser off while getting going, slowing down and moving on', () => {
    const app = Object.create(CADApp.prototype);
    app.bed = { x: 400, y: 400 };
    const base = { x: 100, y: 100, width: 30, height: 2, mode: 'engrave', power: 100, speed: 4500, passes: 2 };
    const layers = [{ color: '#000000', kind: 'fill', shapes: [{ rings: [[0, 0, 30, 0, 30, 2, 0, 2]], rule: 'nonzero' }] }];
    const vector = { ...base, type: 'vector', natW: 30, natH: 2, layers, ops: [{ op: 'fill', power: 100, speed: 4500, passes: 1 }] };
    for (const [obj, moves] of [[base, 'generateRectMoves'], [base, 'generateEllipseMoves'], [vector, 'generateVectorMoves']]) {
        let x = 0, burned = 0, before = null;
        const lines = app[moves](obj).filter(l => /^G[01] /.test(l));
        lines.forEach((line, i) => {
            const nx = Number(/ X(-?[\d.]+)/.exec(line)[1]), s = Number(/ S([\d.]+)/.exec(line)[1]);
            if (s > 0) {
                burned++;
                const next = lines[i + 1], out = Number(/ X(-?[\d.]+)/.exec(next)[1]);
                assert.ok(Math.abs(before) > 5.6 && Math.abs(out - nx) > 5.6 && / S0 /.test(next), moves);
            }
            before = nx - x; x = nx;
        });
        assert.ok(burned > 10, moves);
    }
});
