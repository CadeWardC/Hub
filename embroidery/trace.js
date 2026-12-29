// Turns a picture into a few flat thread colours and traces their outlines. Pure code.
(function (root) {
    'use strict';

    function toLab(r, g, b) {
        const f = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        const R = f(r), G = f(g), B = f(b), h = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
        const x = h((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047), y = h(0.2126 * R + 0.7152 * G + 0.0722 * B), z = h((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
        return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
    }
    const gap = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

    // Evens out texture and noise but keeps edges (bilateral filter)
    function soften(px, w, h, passes) {
        for (let k = 0; k < passes; k++) {
            const src = px.slice();
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                const i = (y * w + x) * 4;
                if (src[i + 3] < 128) continue;
                let r = 0, g = 0, b = 0, t = 0;
                for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
                    const X = x + dx, Y = y + dy;
                    if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
                    const j = (Y * w + X) * 4;
                    if (src[j + 3] < 128) continue;
                    const d = (src[i] - src[j]) ** 2 + (src[i + 1] - src[j + 1]) ** 2 + (src[i + 2] - src[j + 2]) ** 2;
                    const q = 1 / (1 + d / 900 + (dx * dx + dy * dy) / 6);
                    r += src[j] * q; g += src[j + 1] * q; b += src[j + 2] * q; t += q;
                }
                px[i] = r / t; px[i + 1] = g / t; px[i + 2] = b / t;
            }
        }
        return px;
    }

    function pickColors(px, w, h, count) {
        const bins = new Map();
        const collect = flatOnly => {
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                const i = (y * w + x) * 4;
                if (px[i + 3] < 128) continue;
                if (flatOnly) {         // blurred edges between two colours are not colours of their own
                    let d = 0;
                    for (const j of [x ? i - 4 : i, x < w - 1 ? i + 4 : i, y ? i - w * 4 : i, y < h - 1 ? i + w * 4 : i]) d = Math.max(d, Math.abs(px[i] - px[j]) + Math.abs(px[i + 1] - px[j + 1]) + Math.abs(px[i + 2] - px[j + 2]));
                    if (d > 36) continue;
                }
                const k = (px[i] >> 3) << 10 | (px[i + 1] >> 3) << 5 | px[i + 2] >> 3;
                let b = bins.get(k);
                if (!b) bins.set(k, b = { n: 0, r: 0, g: 0, b: 0 });
                b.n++; b.r += px[i]; b.g += px[i + 1]; b.b += px[i + 2];
            }
        };
        collect(true);
        let total = 0;
        for (const b of bins.values()) total += b.n;
        if (total < w * h * 0.05) { bins.clear(); collect(false); }
        const list = [...bins.values()];
        for (const b of list) b.lab = toLab(b.r / b.n, b.g / b.n, b.b / b.n);
        if (!list.length) return [];
        const mids = [list.reduce((a, b) => b.n > a.n ? b : a).lab];
        while (mids.length < count) {
            let best = null, score = 0;
            for (const b of list) { const s = Math.min(...mids.map(m => gap(m, b.lab))) * Math.sqrt(b.n); if (s > score) { score = s; best = b; } }
            if (!best || Math.min(...mids.map(m => gap(m, best.lab))) < 16) break;
            mids.push(best.lab);
        }
        let sums = [];
        for (let k = 0; k < 14; k++) {
            sums = mids.map(() => ({ n: 0, r: 0, g: 0, b: 0, l: [0, 0, 0] }));
            for (const b of list) {
                let j = 0;
                for (let m = 1; m < mids.length; m++) if (gap(mids[m], b.lab) < gap(mids[j], b.lab)) j = m;
                const s = sums[j];
                s.n += b.n; s.r += b.r; s.g += b.g; s.b += b.b;
                for (let c = 0; c < 3; c++) s.l[c] += b.lab[c] * b.n;
            }
            sums.forEach((s, j) => { if (s.n) mids[j] = s.l.map(v => v / s.n); });
        }
        return sums.map((s, j) => s.n && { lab: mids[j], rgb: [s.r / s.n, s.g / s.n, s.b / s.n].map(Math.round) }).filter(Boolean);
    }

    // Connected areas of the same label (sideways and up/down neighbours)
    function areas(label, w, h) {
        const id = new Int32Array(w * h).fill(-1), list = [], pile = [];
        for (let i = 0; i < id.length; i++) {
            if (id[i] >= 0) continue;
            const a = { label: label[i], n: 0, edge: false, px: i }, me = list.length;
            id[i] = me; pile.push(i);
            while (pile.length) {
                const p = pile.pop(), x = p % w;
                a.n++;
                if (x === 0 || x === w - 1 || p < w || p >= w * (h - 1)) a.edge = true;
                if (x > 0 && id[p - 1] < 0 && label[p - 1] === a.label) { id[p - 1] = me; pile.push(p - 1); }
                if (x < w - 1 && id[p + 1] < 0 && label[p + 1] === a.label) { id[p + 1] = me; pile.push(p + 1); }
                if (p >= w && id[p - w] < 0 && label[p - w] === a.label) { id[p - w] = me; pile.push(p - w); }
                if (p < w * (h - 1) && id[p + w] < 0 && label[p + w] === a.label) { id[p + w] = me; pile.push(p + w); }
            }
            list.push(a);
        }
        return { id, list };
    }

    // Areas too small to sew take the colour they mostly touch
    function absorb(label, w, h, min) {
        for (let k = 0; k < 6; k++) {
            const { id, list } = areas(label, w, h), votes = new Map();
            for (let i = 0; i < id.length; i++) {
                const a = list[id[i]];
                if (a.n >= min) continue;
                if (!votes.has(id[i])) votes.set(id[i], new Map());
                const v = votes.get(id[i]), x = i % w;
                for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < id.length && label[j] !== a.label) v.set(label[j], (v.get(label[j]) || 0) + Math.min(list[id[j]].n, min * 4));
            }
            if (!votes.size) return;
            let changed = false;
            const to = new Map();
            for (const [a, v] of votes) if (v.size) to.set(a, [...v].sort((p, q) => q[1] - p[1])[0][0]);
            for (let i = 0; i < id.length; i++) if (to.has(id[i])) { label[i] = to.get(id[i]); changed = true; }
            if (!changed) return;
        }
    }

    // Walks around an area with the area on its right hand
    function outlines(id, w, h) {
        const seen = new Uint8Array(w * h), rings = [];
        const at = (x, y) => x < 0 || y < 0 || x >= w || y >= h ? -1 : id[y * w + x];
        const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
        // pixel ahead on the right / on the left of a corner, per direction (E, S, W, N)
        const FR = [[0, 0], [-1, 0], [-1, -1], [0, -1]], FL = [[0, -1], [0, 0], [-1, 0], [-1, -1]];
        for (let sy = 0; sy < h; sy++) for (let sx = 0; sx < w; sx++) {
            const me = id[sy * w + sx];
            if (seen[sy * w + sx] || at(sx, sy - 1) === me) continue;
            const ring = [];
            let x = sx, y = sy, d = 0;
            do {
                if (d === 0) seen[y * w + x] = 1;
                ring.push([x, y]);
                x += DX[d]; y += DY[d];
                if (at(x + FR[d][0], y + FR[d][1]) !== me) d = (d + 1) & 3;
                else if (at(x + FL[d][0], y + FL[d][1]) === me) d = (d + 3) & 3;
            } while (x !== sx || y !== sy || d !== 0);
            rings.push({ me, ring });
        }
        return rings;
    }

    function round(ring) {
        let r = ring;
        for (let k = 0; k < 4 && r.length > 6; k++) r = r.map((p, i) => { const a = r[(i + r.length - 1) % r.length], b = r[(i + 1) % r.length]; return [(a[0] + 2 * p[0] + b[0]) / 4, (a[1] + 2 * p[1] + b[1]) / 4]; });
        return simplify(r, 0.12);
    }

    function simplify(r, tol) {
        if (r.length < 8) return r;
        const keep = new Uint8Array(r.length), half = r.length >> 1, pile = [[0, half], [half, r.length]];
        keep[0] = keep[half] = 1;
        while (pile.length) {
            const [a, b] = pile.pop(), p = r[a], q = r[b % r.length], l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1e-9;
            let far = tol, at = -1;
            for (let i = a + 1; i < b; i++) { const d = Math.abs((q[0] - p[0]) * (r[i][1] - p[1]) - (q[1] - p[1]) * (r[i][0] - p[0])) / l; if (d > far) { far = d; at = i; } }
            if (at > 0) { keep[at] = 1; pile.push([a, at], [at, b]); }
        }
        return r.filter((_, i) => keep[i]);
    }

    // opt: { colors, smooth 0-5, minArea in pixels }
    // Result: { w, h, layers: [{ key (stays the same at any minArea), rgb, background, area, parts }] }, parts in pixels, biggest first
    function trace(rgba, w, h, opt) {
        const px = soften(Uint8ClampedArray.from(rgba), w, h, opt.smooth);
        const palette = pickColors(px, w, h, opt.colors);
        const CLEAR = 255, label = new Uint8Array(w * h);
        for (let i = 0; i < label.length; i++) {
            if (px[i * 4 + 3] < 128 || !palette.length) { label[i] = CLEAR; continue; }
            const c = toLab(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
            let j = 0;
            for (let m = 1; m < palette.length; m++) if (gap(palette[m].lab, c) < gap(palette[j].lab, c)) j = m;
            label[i] = j;
        }
        // Thin seams of in-between colour along edges: take the most common neighbour
        for (let k = 0; k < 2; k++) {
            const src = label.slice(), votes = new Uint8Array(256);
            for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
                const i = y * w + x;
                votes.fill(0);
                let best = src[i];
                for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) votes[src[i + dy * w + dx]]++;
                for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const l = src[i + dy * w + dx]; if (votes[l] > votes[best]) best = l; }
                if (votes[src[i]] <= 3) label[i] = best;
            }
        }
        absorb(label, w, h, Math.max(2, opt.minArea));
        // The colour along most of the edge is the background; the same colour inside the picture is not
        const rim = new Map();
        let around = 0;
        for (let i = 0; i < label.length; i++) { const x = i % w; if (x === 0 || x === w - 1 || i < w || i >= w * (h - 1)) { rim.set(label[i], (rim.get(label[i]) || 0) + 1); around++; } }
        const [back, share] = [...rim].sort((a, b) => b[1] - a[1])[0];
        const { id, list } = areas(label, w, h);
        const layers = palette.map((p, i) => ({ key: String(i), rgb: p.rgb, background: false, area: 0, parts: new Map() }));
        let behind = null;
        if (back !== CLEAR && share > around * 0.4) layers.push(behind = { key: 'back', rgb: palette[back].rgb, background: true, area: 0, parts: new Map() });
        const home = a => a.label === CLEAR ? null : behind && a.label === back && a.edge ? behind : layers[a.label];
        for (const a of list) { const l = home(a); if (l) l.area += a.n; }
        for (const { me, ring } of outlines(id, w, h)) {
            const l = home(list[me]);
            if (!l) continue;
            if (!l.parts.has(me)) l.parts.set(me, []);
            const r = round(ring);
            if (r.length > 2) l.parts.get(me).push(r);
        }
        return {
            w, h,
            layers: layers.filter(l => l.area).map(l => ({ ...l, parts: [...l.parts.values()].filter(p => p.length) }))
                .sort((a, b) => b.background - a.background || b.area - a.area),
        };
    }

    const api = { trace, toLab, simplify };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.EmbTrace = api;
})(typeof window !== 'undefined' ? window : globalThis);
