// The user's wood colours: reading them from a photo of a burned shade test,
// working out what lies between them, and cutting suggestions for a thickness.
// Pure: no DOM. window.LaserColors, and required by the Node tests.
//
// A wood is { name, base: '#rrggbb' (bare wood), swatches: [{ color, power, speed, passes }] }.
(function () {
    'use strict';

    const HEX = /^#[0-9a-f]{6}$/i;
    const channels = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    const toHex = rgb => '#' + rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

    // ---------- CIE Lab: equal steps look equally different ----------

    function toLab(hex) {
        const [r, g, b] = channels(hex).map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        const f = t => t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116;
        const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
        const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
        const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
        return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
    }

    function fromLab([L, a, b]) {
        const y = (L + 16) / 116, x = y + a / 500, z = y - b / 200;
        const g = t => t ** 3 > 216 / 24389 ? t ** 3 : (116 * t - 16) / (24389 / 27);
        const X = g(x) * 0.95047, Y = g(y), Z = g(z) * 1.08883;
        return toHex([
            3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z,
            -0.969266 * X + 1.8760108 * Y + 0.041556 * Z,
            0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z
        ].map(v => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.max(0, v) ** (1 / 2.4) - 0.055)));
    }

    const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
    const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

    // ---------- What numbers give what colour ----------

    // Measured colours by speed, each from bare wood (power 0) up.
    function speedRows(wood, passes) {
        const rows = new Map();
        for (const s of wood.swatches) {
            if ((s.passes || 1) !== passes) continue;
            if (!rows.has(s.speed)) rows.set(s.speed, [{ power: 0, lab: toLab(wood.base) }]);
            rows.get(s.speed).push({ power: s.power, lab: toLab(s.color) });
        }
        for (const row of rows.values()) row.sort((a, b) => a.power - b.power);
        return new Map([...rows].sort((a, b) => a[0] - b[0]));
    }

    function atPower(row, power) {
        const i = row.findIndex(p => p.power >= power);
        if (i < 0) return null;
        if (row[i].power === power) return { lab: row[i].lab, estimated: false };
        const a = row[i - 1], b = row[i];
        return { lab: mix(a.lab, b.lab, (power - a.power) / (b.power - a.power)), estimated: true };
    }

    // Never guesses past the strongest, slowest or fastest square that was burned.
    function labAt(rows, power, speed) {
        if (rows.has(speed)) return atPower(rows.get(speed), power);
        const speeds = [...rows.keys()], i = speeds.findIndex(s => s > speed);
        if (i < 1) return null;
        const a = atPower(rows.get(speeds[i - 1]), power), b = atPower(rows.get(speeds[i]), power);
        if (!a || !b) return null;
        return { lab: mix(a.lab, b.lab, Math.log(speed / speeds[i - 1]) / Math.log(speeds[i] / speeds[i - 1])), estimated: true };
    }

    // Colour these numbers give on the wood: { color, estimated }, or null when
    // they are outside what was measured.
    function predict(wood, n) {
        if (!wood || !wood.swatches.length || !n) return null;
        if (n.power === 0) return { color: wood.base, estimated: false };
        if (!(n.power > 0) || !(n.speed > 0)) return null;
        const passes = n.passes || 1;
        const exact = wood.swatches.find(s => s.power === n.power && s.speed === n.speed && (s.passes || 1) === passes);
        if (exact) return { color: exact.color, estimated: false };
        const hit = labAt(speedRows(wood, passes), n.power, n.speed);
        return hit && { color: fromLab(hit.lab), estimated: true };
    }

    // Numbers for a wanted colour: { power, speed, passes, color, estimated, off }.
    // off is how far the result is from the wish (under about 5 is hard to see).
    function estimate(wood, color) {
        if (!wood || !wood.swatches.length) return null;
        const want = toLab(color);
        let best = null;
        for (const s of wood.swatches) {
            const off = distance(want, toLab(s.color));
            if (!best || off < best.off) best = { ...s, passes: s.passes || 1, estimated: false, off };
        }
        const measured = best;
        for (const passes of new Set(wood.swatches.map(s => s.passes || 1))) {
            const rows = speedRows(wood, passes), measuredSpeeds = [...rows.keys()];
            const speeds = [...measuredSpeeds];
            for (let i = 1; i < measuredSpeeds.length; i++) {
                for (let k = 1; k < 6; k++) speeds.push(Math.round(measuredSpeeds[i - 1] * (measuredSpeeds[i] / measuredSpeeds[i - 1]) ** (k / 6) / 10) * 10);
            }
            for (const speed of speeds) {
                for (let power = 1; power <= 100; power++) {
                    const hit = labAt(rows, power, speed);
                    if (!hit || !hit.estimated) continue;
                    const off = distance(want, hit.lab);
                    if (off < best.off) best = { power, speed, passes, color: fromLab(hit.lab), estimated: true, off };
                }
            }
        }
        // A square that was really burned beats a slightly nearer estimate.
        return measured.off <= best.off + 1.5 ? measured : best;
    }

    // Picture sections, darkest first, spread evenly from the darkest colour to
    // bare wood. All at one speed, so the laser needn't change pace mid-line, and
    // only with powers inside the test: weaker ones may leave no mark at all.
    // Takes the speed whose sections are furthest apart; fast takes the quickest
    // one that keeps most of that.
    function matchSections(wood, n, fast) {
        if (!wood || !wood.swatches.length) return null;
        const plans = [];
        for (const passes of new Set(wood.swatches.map(s => s.passes || 1))) {
            for (const [speed, points] of speedRows(wood, passes)) {
                const light = points[0].lab[0], range = light - Math.min(...points.map(p => p.lab[0]));
                const powers = new Set(points.map(p => p.power));
                for (let p = Math.ceil(points[1].power); p < points[points.length - 1].power; p++) powers.add(p);
                const list = [...powers].sort((a, b) => a - b).map(power => ({ power, L: atPower(points, power).lab[0] }));
                const picks = Array.from({ length: n }, (_, i) => {
                    if (i === n - 1) return list[0];
                    const want = light - range * (1 - i / (n - 1));
                    return list.slice(1).reduce((a, b) => Math.abs(b.L - want) < Math.abs(a.L - want) - 1e-9 ? b : a);
                });
                const step = Math.min(...picks.slice(1).map((p, i) => p.L - picks[i].L));
                plans.push({ speed, passes, range, step, shades: picks.map(p => ({ power: p.power, speed })) });
            }
        }
        const widest = Math.max(...plans.map(p => p.range));
        if (!(widest > 5)) return null;
        let plan = plans.reduce((a, b) => b.step > a.step ? b : a);
        if (fast) {
            plan = plans.filter(p => p.range >= widest * 0.75 && p.step >= plan.step * 0.6)
                .reduce((a, b) => b.speed / b.passes > a.speed / a.passes ? b : a, plan);
        }
        return { shades: plan.shades, passes: plan.passes, clear: plan.step >= 4 };
    }

    // ---------- Reading a photo ----------

    // Point (u, v) of a unit square seen in the photo as corners
    // [top left, top right, bottom right, bottom left].
    function projector([p0, p1, p2, p3]) {
        const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, sx = p0.x - p1.x + p2.x - p3.x;
        const dy1 = p1.y - p2.y, dy2 = p3.y - p2.y, sy = p0.y - p1.y + p2.y - p3.y;
        const det = dx1 * dy2 - dx2 * dy1 || 1e-9;
        const g = (sx * dy2 - dx2 * sy) / det, h = (dx1 * sy - sx * dy1) / det;
        const a = p1.x - p0.x + g * p1.x, b = p3.x - p0.x + h * p3.x;
        const d = p1.y - p0.y + g * p1.y, e = p3.y - p0.y + h * p3.y;
        return (u, v) => {
            const w = g * u + h * v + 1;
            return { x: (a * u + b * v + p0.x) / w, y: (d * u + e * v + p0.y) / w };
        };
    }

    // Squares as parts of the whole grid: patch mm wide with 1 mm between them.
    function gridCells(cols, rows, patch) {
        const W = cols * (patch + 1) - 1, H = rows * (patch + 1) - 1;
        const cells = [];
        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
                cells.push({ c, r, u: c * (patch + 1) / W, v: r * (patch + 1) / H, w: patch / W, h: patch / H });
            }
        }
        return cells;
    }

    function medianColor(image, points) {
        const values = [[], [], []];
        for (const p of points) {
            const x = Math.round(p.x), y = Math.round(p.y);
            if (x < 0 || y < 0 || x >= image.width || y >= image.height) continue;
            for (let k = 0; k < 3; k++) values[k].push(image.data[(y * image.width + x) * 4 + k]);
        }
        if (!values[0].length) return null;
        return toHex(values.map(v => v.sort((a, b) => a - b)[v.length >> 1]));
    }

    const linear = hex => channels(hex).map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    const unlinear = rgb => toHex(rgb.map(v => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.min(1, v) ** (1 / 2.4) - 0.055)));

    // Clean wood 12 mm outside the squares, past labels and most smoke:
    // [{ u, v, rgb }] in linear light. Anything much darker is not bare wood.
    function woodAround(image, at, W, H) {
        const spots = [];
        for (let i = 0; i <= 8; i++) {
            const t = i / 8;
            for (const [u, v] of [[t, -12 / H], [t, 1 + 12 / H], [-12 / W, t], [1 + 12 / W, t]]) {
                const points = [];
                for (let a = -4; a <= 4; a++) for (let b = -4; b <= 4; b++) points.push(at(u + a / 3 / W, v + b / 3 / H));
                if (points.some(p => p.x < 0 || p.y < 0 || p.x > image.width - 1 || p.y > image.height - 1)) continue;
                const color = medianColor(image, points);
                spots.push({ u: u * W, v: v * H, rgb: linear(color), L: toLab(color)[0] });
            }
        }
        const mid = spots.map(s => s.L).sort((a, b) => a - b)[spots.length >> 1];
        return spots.filter(s => Math.abs(s.L - mid) < 15);
    }

    // Colours of a burned test: the middle of every square, corrected for uneven
    // light by the bare wood around the grid. Bare wood comes from there too, or
    // from the gaps between the squares when the photo is cropped too tightly. grid is testGrid()'s { powers, speeds }.
    function readTest(image, corners, grid, passes, patch) {
        const at = projector(corners), cols = grid.powers.length, rows = grid.speeds.length;
        const cells = gridCells(cols, rows, patch), swatches = [], gaps = [];
        const steps = Array.from({ length: 15 }, (_, i) => 0.25 + i / 28);
        for (const cell of cells) {
            const points = [];
            for (const a of steps) for (const b of steps) points.push(at(cell.u + cell.w * a, cell.v + cell.h * b));
            const color = medianColor(image, points);
            if (!color) return null;
            swatches.push({ color, power: grid.powers[cell.c], speed: grid.speeds[cell.r], passes });
            if (cell.c < cols - 1) for (const b of steps) gaps.push(at(cell.u + cell.w * (1 + 0.5 / patch), cell.v + cell.h * b));
        }
        const W = cols * (patch + 1) - 1, H = rows * (patch + 1) - 1, around = woodAround(image, at, W, H);
        if (around.length < 12) return { swatches, base: medianColor(image, gaps) };
        const base = [0, 1, 2].map(k => around.map(s => s.rgb[k]).sort((a, b) => a - b)[around.length >> 1]);
        cells.forEach((cell, i) => {
            const u = (cell.u + cell.w / 2) * W, v = (cell.v + cell.h / 2) * H;
            const light = [0, 0, 0];
            let sum = 0;
            for (const s of around) {
                const weight = 1 / ((s.u - u) ** 2 + (s.v - v) ** 2);
                sum += weight;
                s.rgb.forEach((x, k) => { light[k] += x * weight; });
            }
            swatches[i].color = unlinear(linear(swatches[i].color).map((x, k) => x * Math.max(0.6, Math.min(1.6, base[k] / (light[k] / sum)))));
        });
        return { swatches, base: unlinear(base) };
    }

    // ---------- Catalog ----------

    const same = (a, b) => a.power === b.power && a.speed === b.speed && (a.passes || 1) === (b.passes || 1);

    // Newer swatches replace older ones with the same numbers.
    const mergeSwatches = (old, add) => old.filter(s => !add.some(a => same(a, s))).concat(add);

    // A wood from storage or a project file, or null when it is not usable.
    function cleanWood(w) {
        if (!w || typeof w.name !== 'string' || !w.name.trim()) return null;
        const d = w.deep;
        return {
            name: w.name.trim().slice(0, 60),
            base: HEX.test(w.base) ? w.base : '#efe2c8',
            swatches: (Array.isArray(w.swatches) ? w.swatches : [])
                .filter(s => s && HEX.test(s.color) && s.power > 0 && s.power <= 100 && s.speed > 0)
                .map(s => ({ color: s.color, power: Number(s.power), speed: Number(s.speed), passes: Math.max(1, Math.round(s.passes) || 1) })),
            // Powers from this one up almost cut through a board mm thick.
            ...(d && d.power > 0 && d.mm > 0 && d.speed > 0 ? { deep: { power: Number(d.power), mm: Number(d.mm), speed: Number(d.speed),
                ok: (Array.isArray(d.ok) ? d.ok : []).filter(o => o && o.power > 0 && o.speed > 0 && o.mm > 0)
                    .map(o => ({ power: Number(o.power), speed: Number(o.speed), mm: Number(o.mm) })) } } : {})
        };
    }

    // The result the user burned without trouble that also covers n on a board mm
    // thick: no more power, no slower, no thinner, one pass. Undefined if none.
    function knownOk(wood, n, mm) {
        return ((wood.deep && wood.deep.ok) || []).find(o =>
            mm >= o.mm && n.power <= o.power && n.speed >= o.speed && (n.passes || 1) === 1);
    }

    // The wood without the powers that almost cut through, when the board is
    // thinner than the tested one. The same wood when they are fine or unknown.
    function safeWood(wood, mm) {
        if (!wood || !wood.deep || !(mm > 0) || mm > wood.deep.mm - 0.1) return wood;
        return { ...wood, swatches: wood.swatches.filter(s => s.power < wood.deep.power || knownOk(wood, s, mm)) };
    }

    // ---------- Cutting suggestions ----------

    // Keeps the energy per mm of wood the same as cut that worked: slower for a
    // little thicker, more passes for much thicker, faster for thinner.
    function scaleCut(cut, from, to) {
        const r = to / from, passes = cut.passes || 1;
        const next = r > 1.3 ? Math.ceil(passes * r) : passes;
        return { power: cut.power, speed: Math.max(1, Math.round(cut.speed * next / (passes * r))), passes: next };
    }

    // Suggested cut for mm of wood, from the user's own cut presets that name a
    // thickness ("Basswood 4mm"), else a rough rule for diode lasers of so many
    // watts. exact: a preset for this very thickness and wood.
    function suggestCut({ mm, wood, presets, watts }) {
        if (!(mm > 0)) return null;
        const words = String(wood || '').toLowerCase().split(/[^a-z]+/).filter(w => w.length > 2);
        const known = (presets || []).map(p => {
            const t = /(\d+(?:\.\d+)?)\s*mm/i.exec(p.name || '');
            return { p, t: t ? Number(t[1]) : 0, match: words.some(w => String(p.name).toLowerCase().includes(w)) };
        }).filter(k => k.t > 0 && k.p.power > 0 && k.p.speed > 0);
        const list = known.some(k => k.match) ? known.filter(k => k.match) : known;
        if (list.length) {
            const near = list.reduce((a, b) => Math.abs(Math.log(b.t / mm)) < Math.abs(Math.log(a.t / mm)) ? b : a);
            return { ...scaleCut(near.p, near.t, mm), preset: near.p.name, otherWood: !near.match && words.length > 0, exact: near.t === mm && (near.match || !words.length) };
        }
        if (!(watts > 0)) return null;
        // About 100 mm/min per watt per mm of basswood; never crawl below 150.
        const speed = 100 * watts / mm, passes = Math.max(1, Math.ceil(150 / speed));
        return { power: 100, speed: Math.max(1, Math.round(speed * passes / 10) * 10), passes, watts, exact: false };
    }

    const api = {
        toLab, fromLab, predict, estimate, matchSections, projector, gridCells, readTest,
        mergeSwatches, cleanWood, safeWood, knownOk, suggestCut
    };
    if (typeof window !== 'undefined') window.LaserColors = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
