// The rules for laser numbers (power, speed, passes).
// Nothing here ever invents a power or a speed: both stay null until the user
// types them or picks one of their own presets, and an item without them blocks
// the export. Pure functions, also `require`d by settings.test.cjs.
(function () {
    'use strict';

    const positive = v => typeof v === 'number' && Number.isFinite(v) && v > 0;

    // True when these numbers can be burned with.
    const isSet = n => !!n && positive(n.power) && n.power <= 100 && positive(n.speed);

    // A new SVG colour: what to do with it, but no power or speed.
    function blankOp(kind, color) {
        return {
            op: color === '#ffffff' ? 'off' : kind === 'fill' ? 'fill' : 'line',
            power: null, speed: null, passes: 1, interval: 0.1, presetName: ''
        };
    }

    // Numbers belong to one job. Going from fill to outline (or back) clears
    // them; switching a colour off and on again keeps them.
    function switchOp(op, next) {
        const from = op.op === 'off' ? op.last : op.op;
        const out = { ...op, op: next };
        delete out.last;
        if (next === 'off') {
            if (from) out.last = from;
            return out;
        }
        if (from !== next) Object.assign(out, { power: null, speed: null, passes: 1, presetName: '' });
        return out;
    }

    // Lines that go all the way through the wood, drawn red. The user's choice;
    // until then drawn outlines cut, and SVG lines cut when they are red.
    function isThrough(obj, i) {
        if (obj.type === 'vector') {
            const op = obj.ops[i];
            return op.op === 'line' && (op.through === undefined ? obj.layers[i].color === '#ff0000' : op.through);
        }
        if (obj.type !== 'polyline' && (obj.mode !== 'cut' || (obj.type !== 'rect' && obj.type !== 'ellipse'))) return false;
        return obj.through !== false;
    }

    // ---------- Pictures in shade sections ----------

    // The greys are cut into equal sections, darkest first, each with its own
    // { power, speed }: null = not set yet, power 0 = left unburned (needs no speed).
    const usesSections = obj => obj.type === 'image' && obj.engraveMode === 'sections' && Array.isArray(obj.shades);

    // The lightest section starts unburned, like a white SVG colour.
    // A speed the user already gave the picture is kept.
    const blankShades = (n, speed = null) => Array.from({ length: n }, (_, i) => ({ power: i === n - 1 ? 0 : null, speed }));

    // Sections were once plain powers sharing the picture's speed.
    function upgradeShades(obj) {
        if (Array.isArray(obj.shades)) obj.shades = obj.shades.map(s => s && typeof s === 'object' ? s : { power: s, speed: obj.speed });
    }

    // The section that burns strongest.
    const strongest = shades => shades.reduce((a, b) => (b.power || 0) > (a.power || 0) ? b : a);

    // Section of one grey value (0 black to 255 white).
    const shadeIndex = (gray, n) => Math.min(n - 1, Math.max(0, Math.floor(gray / 255 * n)));

    // Turns RGBA pixels grey in place. With pinks, pink and purple come out light
    // and gold, brown and green darker, so a tongue stands out from golden fur
    // that has the same brightness. Greys stay the same either way.
    function toGrey(data, pinks) {
        const [r, g, b] = pinks ? [0.5, -0.5, 1] : [0.299, 0.587, 0.114];
        for (let i = 0; i < data.length; i += 4) {
            const v = Math.round(r * data[i] + g * data[i + 1] + b * data[i + 2]);
            data[i] = data[i + 1] = data[i + 2] = Math.max(0, Math.min(255, v));
        }
    }

    // Whether more than 1% of the pixels have a clear colour.
    function hasColor(data) {
        let n = 0;
        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] >= 10 && Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]) > 24) n++;
        }
        return n > data.length / 400;
    }

    // More contrast for a picture: spreads its greys over the whole range, part by
    // part, so fur or skin that is all middle grey gets real darks and lights.
    // Changes RGBA pixels in place. Blank (245+) and see-through pixels stay as
    // they are, and pale areas such as a soft shadow never get darker.
    function boostContrast(data, w, h) {
        const BLANK = 245, TILES = 3, LIMIT = 2;
        const grey = i => Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
        const side = Math.min(w, h) / TILES, nx = Math.max(1, Math.round(w / side)), ny = Math.max(1, Math.round(h / side));
        const tiles = Array.from({ length: nx * ny }, () => new Float64Array(BLANK)), all = new Float64Array(BLANK);
        let total = 0;
        for (let y = 0; y < h; y++) {
            const row = Math.floor(y * ny / h) * nx;
            for (let x = 0; x < w; x++) {
                const i = (y * w + x) * 4, g = grey(i);
                if (data[i + 3] < 10 || g >= BLANK) continue;
                tiles[row + Math.floor(x * nx / w)][g]++;
                all[g]++;
                total++;
            }
        }
        // One flat grey has no contrast to bring out.
        if (all.filter(v => v > 0).length < 2) return;
        const share = w * h / tiles.length / 4;
        const maps = tiles.map(t => {
            // Some of the whole picture in every part keeps near-empty parts calm.
            const hist = t.map((v, g) => v + all[g] / total * share), sum = hist.reduce((a, b) => a + b, 0);
            const cap = LIMIT / BLANK;
            let over = 0, run = 0;
            for (let g = 0; g < BLANK; g++) { hist[g] /= sum; over += Math.max(0, hist[g] - cap); }
            return hist.map(v => (run += Math.min(v, cap) + over / BLANK) * (BLANK - 1));
        });
        const spot = (p, size, n) => {
            const v = Math.max(0, Math.min(n - 1, (p + 0.5) * n / size - 0.5)), a = Math.floor(v);
            return [a, Math.min(n - 1, a + 1), v - a];
        };
        for (let y = 0; y < h; y++) {
            const [y0, y1, fy] = spot(y, h, ny);
            for (let x = 0; x < w; x++) {
                const i = (y * w + x) * 4, g = grey(i);
                if (data[i + 3] < 10 || g >= BLANK) continue;
                const [x0, x1, fx] = spot(x, w, nx);
                const at = r => maps[r * nx + x0][g] * (1 - fx) + maps[r * nx + x1][g] * fx;
                let v = at(y0) * (1 - fy) + at(y1) * fy;
                if (v < g) v += (g - v) * Math.max(0, Math.min(1, (g - 195) / 25));
                data[i] = data[i + 1] = data[i + 2] = Math.round(v);
            }
        }
    }

    const tenth = v => Math.round(v * 10) / 10;

    // Another number of sections: the two ends keep their numbers.
    function resizeShades(shades, n) {
        const out = Array.from({ length: n }, () => ({ power: null, speed: null }));
        out[0] = shades[0];
        out[n - 1] = shades[shades.length - 1];
        return out;
    }

    // Middle sections spaced evenly between the user's two ends, or null while an
    // end power is missing. An unburned end has no speed: the other one's is used.
    function evenShades(shades) {
        const a = shades[0], b = shades[shades.length - 1], n = shades.length - 1;
        if (a.power === null || b.power === null) return null;
        const from = a.power === 0 ? b.speed : a.speed, to = b.power === 0 ? from : b.speed;
        return shades.map((s, i) => i === 0 || i === n ? s : {
            power: tenth(a.power + (b.power - a.power) * i / n),
            speed: from && to ? Math.round(from + (to - from) * i / n) : s.speed
        });
    }

    // ---------- Shade test ----------

    // Every power and speed of a test grid, or null while a number is missing.
    function testGrid(t) {
        if (!t || ![t.from, t.to].every(p => positive(p) && p <= 100) || ![t.slow, t.fast].every(positive)) return null;
        const spread = (a, b, n) => Array.from({ length: n }, (_, i) => n === 1 ? b : a + (b - a) * i / (n - 1));
        return {
            powers: spread(t.from, t.to, t.steps).map(tenth),
            speeds: spread(t.slow, t.fast, t.rows).map(Math.round)
        };
    }

    // Numbers an item fills areas with: only those say anything about shades.
    // Outlines are cut far slower and would scorch a filled patch.
    function fillNumbers(obj) {
        if (usesSections(obj)) return { ...strongest(obj.shades), passes: obj.passes };
        if (obj.type === 'vector') return (obj.ops || []).find(op => op.op === 'fill' && isSet(op)) || null;
        return obj.type === 'image' || obj.type === 'text' || ((obj.type === 'rect' || obj.type === 'ellipse') && obj.mode === 'engrave') ? obj : null;
    }

    // A ready-made test. With numbers: shades up to that power, at that speed.
    // Without: a wide sweep to find some. Shown on the card, editable.
    function testDefaults(from) {
        if (isSet(from)) {
            const s = from.speed;
            return { from: Math.max(0.1, tenth(from.power / 10)), to: from.power, steps: 10, slow: s, fast: s, rows: 1, passes: from.passes || 1, patch: 8 };
        }
        return { from: 10, to: 100, steps: 10, slow: 2000, fast: 6000, rows: 3, passes: 1, patch: 8 };
    }

    // A line test: outlined squares from a faint line to a deep cut. Always this
    // wide range, as one item's numbers say little about where cutting starts.
    const lineTestDefaults = () => ({ lines: true, from: 10, to: 100, steps: 10, slow: 300, fast: 1500, rows: 5, passes: 1, patch: 8, source: '' });

    // Highest power and speed an item uses, for labels and G-code comments.
    function peak(obj) {
        if (usesSections(obj)) return { power: strongest(obj.shades).power, speed: Math.max(...obj.shades.map(s => s.power > 0 ? s.speed : 0)) };
        if (obj.type === 'shadetest') return { power: Math.max(obj.test.from, obj.test.to), speed: Math.max(obj.test.slow, obj.test.fast) };
        return { power: obj.power, speed: obj.speed };
    }

    // What still needs numbers: SVG colour indexes, or [0] for any other item.
    function needs(obj) {
        if (obj.type === 'vector') {
            return (obj.layers || []).map((_, i) => i).filter(i => {
                const op = (obj.ops || [])[i];
                return !op || (op.op !== 'off' && !isSet(op));
            });
        }
        if (obj.type === 'shadetest') return testGrid(obj.test) ? [] : [0];
        if (usesSections(obj)) return obj.shades.every(s => s.power === 0 || isSet(s)) ? [] : [0];
        return isSet(obj) ? [] : [0];
    }

    // 'hidden' and 'off' items are left out on purpose; 'needs' blocks the export.
    function state(obj) {
        if (obj.visible === false) return 'hidden';
        if (needs(obj).length) return 'needs';
        if (obj.type === 'vector' && obj.ops.every(op => op.op === 'off')) return 'off';
        if (usesSections(obj) && !obj.shades.some(s => s.power > 0)) return 'off';
        return 'ready';
    }

    // Values older versions filled in by themselves.
    function oldGuess(kind, color) {
        if (kind === 'fill') return { power: { '#ffffff': 20, '#ff8000': 20, '#000000': 50 }[color] || 30, speed: 4000 };
        return color === '#ff0000' ? { power: 100, speed: 300 } : { power: 20, speed: 2000 };
    }

    // For projects saved by those versions: blank the numbers that are exactly
    // what the app would have filled in. Returns true when something was cleared.
    function clearOldGuesses(obj) {
        const wipe = (n, guess) => {
            if (n.presetName || n.power !== guess.power || n.speed !== guess.speed) return false;
            n.power = n.speed = null;
            return true;
        };
        if (obj.type === 'image') return wipe(obj, { power: 40, speed: 1500 });
        if (obj.type !== 'vector') return false;
        let cleared = false;
        (obj.layers || []).forEach((L, i) => {
            const op = (obj.ops || [])[i];
            if (op && wipe(op, oldGuess(L.kind, L.color)) && op.op !== 'off') cleared = true;
        });
        return cleared;
    }

    const api = {
        isSet, blankOp, switchOp, isThrough, needs, state, clearOldGuesses,
        usesSections, blankShades, upgradeShades, shadeIndex, toGrey, hasColor, boostContrast, resizeShades, evenShades, testGrid, fillNumbers, testDefaults, lineTestDefaults, peak
    };
    if (typeof window !== 'undefined') window.LaserSettings = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
