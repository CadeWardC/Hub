// Turns filled shapes into stitches. Pure code: no page, no canvas, runs in Node too.
// Everything is in millimetres, y pointing down. A "part" is one connected piece of a
// shape: a list of closed rings, filled by the non-zero rule.
(function (root) {
    'use strict';

    const DEFAULTS = {
        type: 'auto',       // auto | satin | fill | line
        density: 0.4,       // mm between rows
        angle: 45,          // fill direction, degrees
        length: 3.5,        // fill stitch length
        pull: 0.2,          // mm added to each side, because thread pulls the fabric in
        underlay: true,
        satinMax: 7,        // auto: strokes wider than this are filled
        lineLength: 2.2,
        linePasses: 1,      // 1 = single line, 3 = bold line
    };
    const MAX_STITCH = 7;   // longer satin stitches are split so they don't snag

    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    function ringArea(ring) {
        let a = 0;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
        return a / 2;
    }

    function bounds(rings) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const r of rings) for (const p of r) {
            if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
            if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
        }
        return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
    }

    function winding(rings, x, y) {
        let w = 0;
        for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
            const a = r[j], b = r[i];
            if ((a[1] <= y) === (b[1] <= y)) continue;
            if (a[0] + (y - a[1]) / (b[1] - a[1]) * (b[0] - a[0]) > x) w += b[1] > a[1] ? 1 : -1;
        }
        return w;
    }

    function ringsCross(a, b) {
        const side = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
        for (let i = 0, j = a.length - 1; i < a.length; j = i++) for (let k = 0, l = b.length - 1; k < b.length; l = k++) {
            const p = a[j], q = a[i], r = b[l], s = b[k];
            if (Math.max(p[0], q[0]) < Math.min(r[0], s[0]) || Math.max(r[0], s[0]) < Math.min(p[0], q[0]) ||
                Math.max(p[1], q[1]) < Math.min(r[1], s[1]) || Math.max(r[1], s[1]) < Math.min(p[1], q[1])) continue;
            if (side(p, q, r) * side(p, q, s) < 0 && side(r, s, p) * side(r, s, q) < 0) return true;
        }
        return false;
    }

    // Sort the rings of one letter into parts: outlines that overlap belong together,
    // and each hole goes with the smallest outline around it.
    function groupRings(rings) {
        rings = rings.filter(r => r.length > 2 && Math.abs(ringArea(r)) > 1e-4);
        if (!rings.length) return [];
        const info = rings.map(r => ({ r, a: ringArea(r), b: bounds([r]) }));
        const sign = Math.sign(info.reduce((m, i) => Math.abs(i.a) > Math.abs(m.a) ? i : m).a);
        const outer = info.filter(i => Math.sign(i.a) === sign), holes = info.filter(i => Math.sign(i.a) !== sign);
        const free = [];
        for (const h of holes) {
            h.home = outer.filter(o => winding([o.r], h.r[0][0], h.r[0][1])).sort((a, b) => Math.abs(a.a) - Math.abs(b.a))[0];
            if (!h.home) free.push(h);          // drawn the wrong way round: still a shape
        }
        outer.push(...free);
        const group = outer.map((_, i) => i);
        const find = i => group[i] === i ? i : (group[i] = find(group[i]));
        for (let i = 0; i < outer.length; i++) for (let j = i + 1; j < outer.length; j++) {
            const a = outer[i].b, b = outer[j].b;
            if (a.x1 < b.x0 || b.x1 < a.x0 || a.y1 < b.y0 || b.y1 < a.y0) continue;
            if (ringsCross(outer[i].r, outer[j].r)) group[find(j)] = find(i);
        }
        const parts = new Map();
        outer.forEach((o, i) => {
            const g = find(i);
            if (!parts.has(g)) parts.set(g, []);
            parts.get(g).push(o.r, ...holes.filter(h => h.home === o).map(h => h.r));
        });
        return [...parts.values()];
    }

    // Where the horizontal line at y is inside the shape: [[x0, x1], ...]
    function rowSpans(edges, y) {
        const hits = [];
        for (const e of edges) if (e[1] <= y && e[3] > y) hits.push([e[0] + (y - e[1]) * e[4], e[5]]);
        hits.sort((a, b) => a[0] - b[0]);
        const spans = [];
        let w = 0, from = 0;
        for (const [x, d] of hits) {
            if (w === 0) from = x;
            w += d;
            if (w === 0 && x > from) spans.push([from, x]);
        }
        return spans;
    }

    // [x at top, top y, _, bottom y, slope, direction], sorted by top
    function edgeTable(rings) {
        const edges = [];
        for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
            const a = r[j], b = r[i];
            if (a[1] === b[1]) continue;
            const [t, u, d] = a[1] < b[1] ? [a, b, 1] : [b, a, -1];
            edges.push([t[0], t[1], u[0], u[1], (u[0] - t[0]) / (u[1] - t[1]), d]);
        }
        return edges.sort((a, b) => a[1] - b[1]);
    }

    // Calls fn(y, spans) for evenly spaced rows
    function scan(rings, first, step, count, fn) {
        const edges = edgeTable(rings);
        let next = 0, live = [];
        for (let k = 0; k < count; k++) {
            const y = first + k * step;
            while (next < edges.length && edges[next][1] <= y) live.push(edges[next++]);
            live = live.filter(e => e[3] > y);
            fn(k, y, rowSpans(live, y));
        }
    }

    function makeMask(rings, res, pad = 2) {
        const b = bounds(rings);
        const w = Math.ceil(b.w / res) + pad * 2, h = Math.ceil(b.h / res) + pad * 2;
        const x0 = b.x0 - pad * res, y0 = b.y0 - pad * res;
        const data = new Uint8Array(w * h);
        scan(rings, y0 + res / 2, res, h, (k, y, spans) => {
            for (const [a, c] of spans) {
                const i0 = Math.max(0, Math.ceil((a - x0) / res - 0.5)), i1 = Math.min(w - 1, Math.floor((c - x0) / res - 0.5));
                for (let i = i0; i <= i1; i++) data[k * w + i] = 1;
            }
        });
        return { data, w, h, x0, y0, res };
    }

    // Distance from every inside pixel to the edge, in pixels (Felzenszwalb's exact transform)
    function distances(mask) {
        const { data, w, h } = mask, INF = 1e12, n = Math.max(w, h);
        const out = new Float64Array(w * h), f = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
        for (let i = 0; i < out.length; i++) out[i] = data[i] ? INF : 0;
        const pass = (start, stride, len) => {
            for (let q = 0; q < len; q++) f[q] = out[start + q * stride];
            let k = 0; v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
            for (let q = 1; q < len; q++) {
                let s;
                do { const p = v[k]; s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p); } while (s <= z[k] && --k > -1);
                k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
            }
            k = 0;
            for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; out[start + q * stride] = (q - v[k]) * (q - v[k]) + f[v[k]]; }
        };
        for (let x = 0; x < w; x++) pass(x, w, h);
        for (let y = 0; y < h; y++) pass(y * w, 1, w);
        for (let i = 0; i < out.length; i++) out[i] = Math.sqrt(out[i]);
        return out;
    }

    // Zhang-Suen thinning down to a one pixel wide centre line
    function thin(mask) {
        const { w } = mask, d = mask.data.slice();
        const ring = [-w, -w + 1, 1, w + 1, w, w - 1, -1, -w - 1];
        let live = [];
        for (let i = 0; i < d.length; i++) if (d[i]) live.push(i);
        for (let changed = true; changed;) {
            changed = false;
            for (let step = 0; step < 2; step++) {
                const kill = [];
                for (const i of live) {
                    let count = 0, turns = 0;
                    for (let k = 0; k < 8; k++) {
                        const p = d[i + ring[k]];
                        count += p;
                        if (!p && d[i + ring[(k + 1) & 7]]) turns++;
                    }
                    if (count < 2 || count > 6 || turns !== 1) continue;
                    const N = d[i - w], E = d[i + 1], S = d[i + w], W = d[i - 1];
                    if (step === 0 ? (N && E && S) || (E && S && W) : (N && E && W) || (N && S && W)) continue;
                    kill.push(i);
                }
                if (kill.length) { changed = true; for (const i of kill) d[i] = 0; live = live.filter(i => d[i]); }
            }
        }
        // Take out the corner pixels of staircases, so that only real forks look like forks
        for (const i of live) {
            const N = d[i - w], E = d[i + 1], S = d[i + w], W = d[i - 1];
            const NE = d[i - w + 1], SE = d[i + w + 1], SW = d[i + w - 1], NW = d[i - w - 1];
            if ((N && E && !SW && !S && !W) || (E && S && !NW && !N && !W) || (S && W && !NE && !N && !E) || (W && N && !SE && !S && !E)) d[i] = 0;
        }
        return { d, live: live.filter(i => d[i]) };
    }

    // The centre line as nodes (ends and forks) joined by edges (lists of pixels)
    function skeleton(mask, dt) {
        const { w } = mask, { d, live } = thin(mask);
        const near = [-w, 1, w, -1, -w + 1, w + 1, w - 1, -w - 1];
        const next = i => near.map(k => i + k).filter(k => d[k]);
        const node = new Map(), nodes = [];
        for (const i of live) {
            if (node.has(i) || next(i).length < 3) continue;
            const id = nodes.length, pile = [i], px = [];
            node.set(i, id);
            while (pile.length) { const p = pile.pop(); px.push(p); for (const q of next(p)) if (!node.has(q) && next(q).length >= 3) { node.set(q, id); pile.push(q); } }
            const best = px.reduce((a, b) => dt[b] > dt[a] ? b : a);
            nodes.push({ px, at: best, r: dt[best], edges: [] });
        }
        for (const i of live) if (!node.has(i) && next(i).length <= 1) { node.set(i, nodes.length); nodes.push({ px: [i], at: i, r: dt[i], edges: [] }); }
        const edges = [], seen = new Set();
        const add = (a, b, px) => { const e = { a, b, px }; edges.push(e); nodes[a].edges.push(e); if (a !== b || px.length) nodes[b].edges.push(e); };
        nodes.forEach((n, id) => {
            for (const s of n.px) for (const first of next(s)) {
                if (node.get(first) === id || seen.has(first)) continue;
                if (node.has(first)) { const o = node.get(first); if (o > id && !nodes[id].edges.some(e => e.a === o || e.b === o)) add(id, o, []); continue; }
                const px = [first]; seen.add(first);
                let prev = s, cur = first, end = -1;
                for (;;) {
                    const opts = next(cur).filter(q => q !== prev && !seen.has(q));
                    const stop = opts.find(q => node.has(q) && (node.get(q) !== id || px.length > 2));
                    if (stop !== undefined) { end = node.get(stop); break; }
                    const go = opts.find(q => !node.has(q));
                    if (go === undefined) break;
                    seen.add(go); px.push(go); prev = cur; cur = go;
                }
                if (end >= 0) add(id, end, px);
                else if (px.length) { nodes.push({ px: [cur], at: cur, r: dt[cur], edges: [] }); node.set(cur, nodes.length - 1); add(id, nodes.length - 1, px.slice(0, -1)); }
            }
        });
        // Closed loops without any fork
        for (const i of live) {
            if (node.has(i) || seen.has(i)) continue;
            const px = [i]; seen.add(i);
            for (let cur = i; ;) { const go = next(cur).find(q => !seen.has(q) && !node.has(q)); if (go === undefined) break; seen.add(go); px.push(go); cur = go; }
            if (px.length > 6) edges.push({ a: -1, b: -1, px, loop: true });
        }
        return { nodes, edges };
    }

    // Strokes: the centre lines of the shape as a pen would draw them.
    // Each is { pts, closed, freeA, freeB, joins: [{ node, i, r }] } in mm.
    function strokes(rings) {
        const area = Math.abs(rings.reduce((s, r) => s + ringArea(r), 0));
        const edgeLen = rings.reduce((s, r) => s + r.reduce((t, p, i) => t + dist(p, r[(i + 1) % r.length]), 0), 0);
        const b = bounds(rings);
        const width = 2 * area / Math.max(edgeLen, 1e-6);
        const res = Math.max(clamp(width / 14, 0.03, 0.4), Math.sqrt(b.w * b.h / 1.5e6));
        const mask = makeMask(rings, res), dt = distances(mask), { w } = mask;
        const { nodes, edges } = skeleton(mask, dt);
        const xy = i => [mask.x0 + (i % w + 0.5) * res, mask.y0 + ((i / w | 0) + 0.5) * res];
        const apart = (i, j) => Math.hypot(i % w - j % w, (i / w | 0) - (j / w | 0));
        // Drop the little forks that only point into corners
        const alive = new Set(edges);
        const left = n => n.edges.filter(e => alive.has(e));
        const drop = [];
        for (const e of edges) {
            if (e.loop || e.a === e.b) continue;
            const na = nodes[e.a], nb = nodes[e.b];
            const [tip, fork] = na.edges.length === 1 ? [na, nb] : [nb, na];
            if (tip.edges.length !== 1 || fork.edges.length < 3) continue;
            if (apart(tip.at, fork.at) + tip.r - fork.r < 0.6 * fork.r) drop.push(e);
        }
        drop.forEach(e => alive.delete(e));

        // Which edge carries on as which at every node
        const out = (e, atB) => {
            const px = atB ? e.px.slice().reverse() : e.px, n = nodes[atB ? e.b : e.a], far = nodes[atB ? e.a : e.b];
            const p = px.length ? px[Math.min(px.length - 1, Math.round(n.r * 1.6))] : far.at;
            const a = xy(n.at), c = xy(p), l = dist(a, c) || 1;
            return [(c[0] - a[0]) / l, (c[1] - a[1]) / l];
        };
        const mate = new Map();
        const key = (e, atB) => e.id * 2 + (atB ? 1 : 0);
        [...alive].forEach((e, i) => { e.id = i; });
        nodes.forEach((n, id) => {
            const ends = [];
            for (const e of new Set(left(n))) { if (e.a === id) ends.push([e, false]); if (e.b === id) ends.push([e, true]); }
            n.degree = ends.length;
            const pairs = [];
            for (let i = 0; i < ends.length; i++) for (let j = i + 1; j < ends.length; j++) {
                const u = out(...ends[i]), v = out(...ends[j]);
                pairs.push([u[0] * v[0] + u[1] * v[1], ends[i], ends[j]]);
            }
            pairs.sort((p, q) => p[0] - q[0]);
            for (const [dot, p, q] of pairs) {
                if (dot > (ends.length === 2 ? 0.25 : -0.45)) break;
                if (mate.has(key(...p)) || mate.has(key(...q))) continue;
                mate.set(key(...p), q); mate.set(key(...q), p);
            }
        });
        const used = new Set(), found = [];
        const walk = (e, fromB) => {
            const s = { px: [], joins: [], closed: false };
            const first = nodes[fromB ? e.b : e.a];
            const mark = n => { s.joins.push({ node: nodes.indexOf(n), i: s.px.length, r: n.r * res, degree: n.degree }); s.px.push(n.at); };
            mark(first);
            for (;;) {
                used.add(e);
                s.px.push(...(fromB ? e.px.slice().reverse() : e.px));
                mark(nodes[fromB ? e.a : e.b]);
                const m = mate.get(key(e, !fromB));
                if (!m) break;
                if (used.has(m[0])) { s.closed = nodes[m[1] ? m[0].b : m[0].a] === first; break; }
                [e, fromB] = m;
            }
            found.push(s);
        };
        for (const e of alive) {
            if (e.loop) { found.push({ px: e.px, joins: [], closed: true }); used.add(e); continue; }
            if (used.has(e)) continue;
            if (!mate.has(key(e, false))) walk(e, false); else if (!mate.has(key(e, true))) walk(e, true);
        }
        for (const e of alive) if (!used.has(e)) walk(e, false);

        const result = [];
        for (const s of found) {
            const r = s.px.map(i => dt[i] * res);
            let pts = s.px.map(xy);
            const mean = r.reduce((a, c) => a + c, 0) / r.length;
            const win = clamp(Math.round(mean / res * 0.4), 2, 30);
            for (let k = 0; k < 3; k++) pts = smooth(pts, win, s.closed);
            const length = pts.reduce((t, p, i) => i ? t + dist(p, pts[i - 1]) : 0, 0);
            const j0 = s.joins[0], j1 = s.joins[s.joins.length - 1];
            result.push({
                pts, r, closed: s.closed, joins: s.joins, length, mean,
                // two strokes meeting in a sharp point both run on into the point
                freeA: !s.closed && (!j0 || j0.degree <= 2), freeB: !s.closed && (!j1 || j1.degree <= 2),
            });
        }
        return { list: result, area, width, res };
    }

    function smooth(pts, win, closed) {
        const n = pts.length;
        return pts.map((_, i) => {
            const k = closed ? Math.min(win, n >> 2) : Math.min(win, i, n - 1 - i);
            let x = 0, y = 0;
            for (let j = -k; j <= k; j++) { const p = pts[(i + j + n) % n]; x += p[0]; y += p[1]; }
            return [x / (2 * k + 1), y / (2 * k + 1)];
        });
    }

    // How far the shape goes from p in direction d
    function reach(segs, start, p, d, limit) {
        const hits = [];
        for (const [ax, ay, bx, by] of segs) {
            const ex = bx - ax, ey = by - ay, det = d[0] * ey - d[1] * ex;
            if (Math.abs(det) < 1e-12) continue;
            const t = ((ax - p[0]) * ey - (ay - p[1]) * ex) / det, u = ((ax - p[0]) * d[1] - (ay - p[1]) * d[0]) / det;
            if (t > 0 && u >= 0 && u < 1) hits.push([t, det > 0 ? -1 : 1]);
        }
        hits.sort((a, b) => a[0] - b[0]);
        let w = start;
        for (const [t, s] of hits) { w += s; if (w === 0) return Math.min(t, limit); }
        return hits.length ? Math.min(hits[0][0], limit) : 0;
    }

    // A stroke resampled at even steps, with its left and right edge points
    function ladder(rings, s, opt) {
        const STEP = 0.08;
        let pts = s.pts.slice(), offset = 0;
        const segs = [];
        for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) segs.push([r[j][0], r[j][1], r[i][0], r[i][1]]);
        const along = [0];
        for (let i = 1; i < pts.length; i++) along.push(along[i - 1] + dist(pts[i], pts[i - 1]));
        let total = along[along.length - 1];
        const at = t => {
            t = clamp(t, 0, total);
            let lo = 0, hi = along.length - 1;
            while (hi - lo > 1) { const m = (lo + hi) >> 1; if (along[m] <= t) lo = m; else hi = m; }
            const f = (t - along[lo]) / ((along[hi] - along[lo]) || 1);
            return [pts[lo][0] + (pts[hi][0] - pts[lo][0]) * f, pts[lo][1] + (pts[hi][1] - pts[lo][1]) * f];
        };
        const joins = s.joins.map(j => ({ ...j, t: along[j.i] }));
        // Centre lines bend towards corners near a loose end: cut that off and go straight on to the edge
        let line = [], lead = 0;
        const straighten = (tEnd, dir) => {
            const cut = Math.min(s.mean * 0.7, total * 0.2), a = at(tEnd + dir * cut), b = at(tEnd + dir * Math.min(cut + s.mean * 1.6, total * 0.6));
            const l = dist(a, b);
            if (l < 1e-6) return null;
            const d = [(a[0] - b[0]) / l, (a[1] - b[1]) / l];
            return { cut, a, d, far: Math.max(0, reach(segs, winding(rings, a[0], a[1]), a, d, s.mean * 4) - 0.1) };
        };
        const A = s.freeA && straighten(0, 1), B = s.freeB && straighten(total, -1);
        const t0 = A ? A.cut : 0, t1 = total - (B ? B.cut : 0);
        const seat = [];
        if (A) for (let k = Math.floor(A.far / STEP); k > 0; k--) line.push([A.a[0] + A.d[0] * k * STEP, A.a[1] + A.d[1] * k * STEP]);
        lead = line.length;
        const n = Math.max(1, Math.round((t1 - t0) / STEP));
        for (let k = 0; k <= n; k++) line.push(at(t0 + (t1 - t0) * k / n));
        for (const j of joins) seat.push({ ...j, i: clamp(lead + Math.round((j.t - t0) / (t1 - t0 || 1) * n), 0, 1e9) });
        if (B) for (let k = 1; k <= Math.floor(B.far / STEP); k++) line.push([B.a[0] + B.d[0] * k * STEP, B.a[1] + B.d[1] * k * STEP]);
        if (s.closed) line.pop();
        const m = line.length, look = Math.max(2, Math.round(clamp(s.mean * 0.5, 0.25, 2) / STEP));
        for (const j of seat) j.i = Math.min(j.i, m - 1);
        const cap = s.mean * 2.2;
        const L = [], R = [], normal = [];
        for (let i = 0; i < m; i++) {
            const a = line[s.closed ? (i - look + m) % m : Math.max(0, i - look)], c = line[s.closed ? (i + look) % m : Math.min(m - 1, i + look)];
            const l = dist(a, c) || 1, nx = -(c[1] - a[1]) / l, ny = (c[0] - a[0]) / l;
            const w0 = winding(rings, line[i][0], line[i][1]);
            normal.push([nx, ny]);
            L.push(w0 ? reach(segs, w0, line[i], [nx, ny], cap) : 0);
            R.push(w0 ? reach(segs, w0, line[i], [-nx, -ny], cap) : 0);
        }
        // Where strokes meet, don't let one spill into the other: carry the width straight across
        for (const j of seat) {
            if (j.degree < 3) continue;
            const span = Math.round(j.r * 1.15 / STEP);
            for (const side of [L, R]) {
                const ia = j.i - span, ib = j.i + span;
                const va = s.closed ? side[(ia + m) % m] : side[Math.max(0, ia)], vb = s.closed ? side[ib % m] : side[Math.min(m - 1, ib)];
                const fa = !s.closed && ia < 0 ? vb : va, fb = !s.closed && ib > m - 1 ? va : vb;
                for (let k = ia; k <= ib; k++) {
                    const q = s.closed ? (k + m) % m : k;
                    if (q < 0 || q >= m) continue;
                    side[q] = Math.min(side[q] || Infinity, (fa + (fb - fa) * (k - ia) / (2 * span || 1)) * 1.08);
                }
            }
        }
        const edge = (side, dir) => {
            const k = 2, v = side.map((_, i) => { let t = 0, c = 0; for (let j = -k; j <= k; j++) { const q = s.closed ? (i + j + m) % m : i + j; if (q >= 0 && q < m) { t += side[q]; c++; } } return t / c; });
            return v.map((x, i) => { const h = Math.max(x + opt.pull, 0.5); return [line[i][0] + normal[i][0] * h * dir, line[i][1] + normal[i][1] * h * dir]; });
        };
        // A stroke that starts inside another one tucks its end under it, not all the way to the middle
        let from = 0, to = m - 1;
        if (!s.closed && seat.length > 1) {
            if (!s.freeA && seat[0].degree >= 3) from = Math.min(Math.round(seat[0].r * 0.45 / STEP), m >> 2);
            if (!s.freeB && seat[seat.length - 1].degree >= 3) to = m - 1 - Math.min(Math.round(seat[seat.length - 1].r * 0.45 / STEP), m >> 2);
        }
        return { line, left: edge(L, 1), right: edge(R, -1), closed: s.closed, joins: seat, from, to, length: m * STEP, STEP, mean: s.mean };
    }

    function pushRun(out, pts, len) {
        // pts is a dense or sparse polyline; needle points every len mm, always hitting the last one
        let total = 0;
        for (let i = 1; i < pts.length; i++) total += dist(pts[i], pts[i - 1]);
        const n = Math.max(1, Math.round(total / len)), step = total / n;
        let walked = 0, goal = step;
        for (let i = 1; i < pts.length; i++) {
            const d = dist(pts[i], pts[i - 1]);
            while (walked + d >= goal - 1e-9 && goal < total - 1e-6 && d > 0) {
                const f = (goal - walked) / d;
                out.push([pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f]);
                goal += step;
            }
            walked += d;
        }
        if (pts.length) out.push(pts[pts.length - 1].slice());
    }

    // Satin along ladder indexes idx (in sewing order)
    function pushSatin(out, lad, idx, opt) {
        if (idx.length < 2) return;
        let lastL = null, lastR = null, count = 0;
        for (let k = 0; k < idx.length; k++) {
            const i = idx[k];
            let l = lad.left[i], r = lad.right[i];
            if (lastL) {
                const p = lad.line[idx[k - 1]], q = lad.line[i], dx = q[0] - p[0], dy = q[1] - p[1];
                const fl = (l[0] - lastL[0]) * dx + (l[1] - lastL[1]) * dy, fr = (r[0] - lastR[0]) * dx + (r[1] - lastR[1]) * dy;
                const dl = dist(l, lastL), dr = dist(r, lastR);
                if (Math.max(dl, dr) < opt.density && k < idx.length - 1) continue;
                if (fl < 0 && fr > 0) l = lastL; else if (fr < 0 && fl > 0) r = lastR;
                // Inside of a tight bend: every other stitch stops short so they don't pile up
                if (count % 2 && dl < opt.density * 0.45 && dr >= opt.density * 0.45) l = [l[0] + (r[0] - l[0]) * 0.22, l[1] + (r[1] - l[1]) * 0.22];
                if (count % 2 && dr < opt.density * 0.45 && dl >= opt.density * 0.45) r = [r[0] + (l[0] - r[0]) * 0.22, r[1] + (l[1] - r[1]) * 0.22];
            }
            // One stitch across; the slanted one back leads into the next rung
            pushSplit(out, l, count);
            pushSplit(out, r, count);
            lastL = lad.left[i]; lastR = lad.right[i];
            count++;
        }
    }

    function pushSplit(out, p, count) {
        const q = out[out.length - 1];
        const d = q ? dist(p, q) : 0;
        if (d > MAX_STITCH) {
            const n = Math.ceil(d / (MAX_STITCH * 0.7)), shift = ((count % 3) - 1) * 0.2;
            for (let i = 1; i < n; i++) { const f = (i + shift) / n; out.push([q[0] + (p[0] - q[0]) * f, q[1] + (p[1] - q[1]) * f]); }
        }
        out.push(p.slice());
    }

    // Sew a whole part in satin. Every stroke is first travelled as a running stitch (which
    // is also its underlay) and then covered on the way back, so nothing shows and the
    // thread never has to be cut inside a letter.
    function satinPart(rings, opt, near, known) {
        const sk = known || strokes(rings);
        const list = sk.list.filter(s => s.length + 2 * s.mean > 0.8 && s.pts.length > 1);
        const big = list.some(s => s.length > s.mean * 1.2);
        const lads = big ? list.filter(s => s.length > 0.3).map(s => ladder(rings, s, opt)).filter(l => l.line.length > 4) : [blob(rings, opt)];
        const segments = [], done = new Set();
        const cover = (lad, idx, out) => {
            if (idx.length < 2) return;
            const wide = lad.mean > 1.4 && opt.underlay;
            const pts = idx.map(i => lad.line[i]);
            if (wide) {         // zigzag underlay on the way out
                const gap = Math.round(1.6 / lad.STEP);
                for (let k = 0, s = 0; k < idx.length; k += gap, s ^= 1) {
                    const c = lad.line[idx[k]], e = (s ? lad.left : lad.right)[idx[k]];
                    pushSplit(out, [c[0] + (e[0] - c[0]) * 0.6, c[1] + (e[1] - c[1]) * 0.6], k);
                }
                out.push(pts[pts.length - 1].slice());
            } else pushRun(out, pts, 1.8);
        };
        const sew = (lad, entry, out) => {
            done.add(lad);
            const m = lad.line.length;
            const kids = lads.filter(o => !done.has(o)).map(o => {
                for (const a of lad.joins) for (const b of o.joins) if (a.node === b.node && a.node >= 0) return { lad: o, here: a.i, there: b.i };
            }).filter(Boolean);
            const half = idx => {
                let mark = 0;
                for (const kid of kids.map(k => ({ ...k, k: idx.indexOf(k.here) })).filter(k => k.k >= 0).sort((a, b) => a.k - b.k)) {
                    if (done.has(kid.lad)) continue;
                    cover(lad, idx.slice(mark, kid.k + 1), out);
                    mark = kid.k;
                    sew(kid.lad, kid.there, out);
                    out.push(lad.line[idx[mark]].slice());
                }
                cover(lad, idx.slice(mark), out);
                pushSatin(out, lad, idx.slice().reverse().filter(i => lad.closed || (i >= lad.from && i <= lad.to)), opt);
                out.push(lad.line[idx[0]].slice());
            };
            const range = (a, b) => { const r = []; for (let i = a; a <= b ? i <= b : i >= b; i += a <= b ? 1 : -1) r.push(i); return r; };
            if (lad.closed) { const r = []; for (let i = 0; i <= m; i++) r.push((entry + i) % m); half(r); return; }
            if (entry > 3) half(range(entry, 0));
            if (entry < m - 4) half(range(entry, m - 1));
        };
        let pen = near;
        while (done.size < lads.length) {
            let best = null;
            for (const lad of lads) if (!done.has(lad)) {
                const ends = lad.closed ? lad.line.map((_, i) => i).filter(i => i % 10 === 0) : [0, lad.line.length - 1];
                for (const i of ends) { const d = pen ? dist(pen, lad.line[i]) : i; if (!best || d < best.d) best = { lad, i, d }; }
            }
            const out = [best.lad.line[best.i].slice()];
            sew(best.lad, best.i, out);
            // The last tack back to the middle would show on top of a finished stroke
            if (out.length > 2) out.pop();
            segments.push(out);
            pen = out[out.length - 1];
        }
        return segments;
    }

    // Dots and other lumps have no useful centre line: lay the satin across their long axis
    function blob(rings, opt) {
        let sx = 0, sy = 0, xx = 0, yy = 0, xy = 0, n = 0;
        const b = bounds(rings), m = makeMask(rings, Math.max(b.w, b.h) / 40);
        for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.data[y * m.w + x]) { sx += x; sy += y; xx += x * x; yy += y * y; xy += x * y; n++; }
        n = n || 1;
        const cx = sx / n, cy = sy / n, a = xx / n - cx * cx, c = yy / n - cy * cy, k = xy / n - cx * cy;
        const round = Math.hypot(a - c, 2 * k) < 0.15 * (a + c);
        const th = round ? Math.PI / 2 : 0.5 * Math.atan2(2 * k, a - c), d = [Math.cos(th), Math.sin(th)];
        const p = n > 1 ? [m.x0 + (cx + 0.5) * m.res, m.y0 + (cy + 0.5) * m.res] : [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
        const segs = [];
        for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) segs.push([r[j][0], r[j][1], r[i][0], r[i][1]]);
        const w = winding(rings, p[0], p[1]) || 1, big = b.w + b.h;
        const f = Math.max(0.3, reach(segs, w, p, d, big) - 0.05), g = Math.max(0.3, reach(segs, w, p, [-d[0], -d[1]], big) - 0.05);
        const pts = [], count = 24;
        for (let i = 0; i <= count; i++) { const t = -g + (f + g) * i / count; pts.push([p[0] + d[0] * t, p[1] + d[1] * t]); }
        return ladder(rings, { pts, joins: [], closed: false, freeA: false, freeB: false, mean: Math.max(b.w, b.h) / 2 }, opt);
    }

    // ---- Fill: rows back and forth ----
    function fillPart(rings, opt, near) {
        const out = [];
        let pen = near;
        const area = Math.abs(rings.reduce((s, r) => s + ringArea(r), 0));
        const travel = traveller(rings, area);
        const lay = o => {
            const segs = rows(rings, o, pen, travel);
            for (const s of segs) {
                const last = out[out.length - 1];
                const path = last && travel(last[last.length - 1], s[0]);
                if (path) { pushRun(last, path, 2.5); for (const p of s.slice(1)) last.push(p); } else out.push(s);
                pen = s[s.length - 1];
            }
        };
        if (opt.underlay && area > 12) lay({ angle: opt.angle + 90, density: 2.2, length: 3, pull: -0.5, under: true });
        lay(opt);
        return out;
    }

    function rows(rings, opt, pen, travel) {
        const th = -opt.angle * Math.PI / 180, c = Math.cos(th), s = Math.sin(th);
        const turn = p => [p[0] * c - p[1] * s, p[0] * s + p[1] * c], back = p => [p[0] * c + p[1] * s, -p[0] * s + p[1] * c];
        const spun = rings.map(r => r.map(turn)), b = bounds(spun), step = opt.density;
        // Rows sit on a fixed grid so that neighbouring parts line up
        const k0 = Math.ceil(b.y0 / step + 1e-6), k1 = Math.floor(b.y1 / step - 1e-6);
        const cols = [];
        let prev = [];
        const count = k1 - k0 + 1;
        if (count < 1) return [];
        scan(spun, k0 * step, step, count, (k, y, spans) => {
            const cur = [];
            for (let [x0, x1] of spans) {
                x0 -= opt.pull; x1 += opt.pull;
                if (x1 - x0 < 0.5) { if (opt.under || x1 - x0 < 0.25) continue; const m = (x0 + x1) / 2; x0 = m - 0.3; x1 = m + 0.3; }
                const last = cur[cur.length - 1];
                if (last && x0 <= last.x1) last.x1 = Math.max(last.x1, x1); else cur.push({ x0, x1, y, k: k + k0, up: [], down: [] });
            }
            for (const a of prev) for (const d of cur) if (a.x0 < d.x1 && d.x0 < a.x1) { a.down.push(d); d.up.push(a); }
            for (const d of cur) {
                const a = d.up[0];
                // Rows that run on from one another make a block; forks start new blocks
                if (d.up.length === 1 && a.down.length === 1) { d.col = a.col; d.col.push(d); } else { d.col = [d]; cols.push(d.col); }
            }
            prev = cur;
        });
        const point = (x, y) => back([x, y]);
        const sewn = [];
        const len = opt.length;
        const todo = new Set(cols);
        while (todo.size) {
            let best = null;
            for (const col of todo) for (const flip of [0, 1]) for (const right of [0, 1]) {
                const r = flip ? col[col.length - 1] : col[0], p = point(right ? r.x1 : r.x0, r.y);
                const d = pen ? dist(pen, p) : flip + right;
                if (!best || d < best.d) best = { col, flip, right, d };
            }
            todo.delete(best.col);
            const seg = [];
            let right = best.right;
            for (const r of best.flip ? best.col.slice().reverse() : best.col) {
                const xs = [r.x0], shift = ((r.k % 4 + 4) % 4) * len * (opt.under ? 0 : 0.25) + (r.k % 2 ? len * 0.1 : 0);
                for (let x = Math.ceil((r.x0 + 0.6 - shift) / len) * len + shift; x < r.x1 - 0.6; x += len) xs.push(x);
                xs.push(r.x1);
                if (right) xs.reverse();
                for (const x of xs) seg.push(point(x, r.y));
                right ^= 1;
            }
            const last = sewn[sewn.length - 1], path = last && travel(last[last.length - 1], seg[0]);
            if (path) { pushRun(last, path, 2.5); for (const p of seg.slice(1)) last.push(p); } else sewn.push(seg);
            pen = seg[seg.length - 1];
            if (!opt.under) travel.cover(seg);
        }
        return sewn;
    }

    // Finds a way from one point to another that stays inside the part, so the thread isn't cut.
    // It keeps off finished rows, where it would show; if it can't, there is no way (null) and the thread is cut.
    function traveller(rings, area) {
        let mask = null, done = null;
        const SHOWS = 6;        // mm of thread allowed over finished rows
        const build = () => {
            const b = bounds(rings);
            mask = makeMask(rings, Math.max(0.35, Math.sqrt(b.w * b.h) / 220));
            done = new Uint8Array(mask.data.length);
        };
        const cell = p => [Math.floor((p[0] - mask.x0) / mask.res), Math.floor((p[1] - mask.y0) / mask.res)];
        const inside = (x, y) => x >= 0 && y >= 0 && x < mask.w && y < mask.h && mask.data[y * mask.w + x];
        const clear = (a, b, slack) => {
            const n = Math.ceil(dist(a, b) / (mask.res * 0.7));
            for (let i = 0; i <= n; i++) {
                const p = [a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n];
                if (Math.min(dist(p, a), dist(p, b)) < slack) continue;
                const [x, y] = cell(p);
                if (!inside(x, y)) return false;
            }
            return true;
        };
        const over = pts => {
            let mm = 0;
            for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], b = pts[i], d = dist(a, b), n = Math.ceil(d / mask.res) || 1; for (let k = 0; k < n; k++) { const [x, y] = cell([a[0] + (b[0] - a[0]) * (k + 0.5) / n, a[1] + (b[1] - a[1]) * (k + 0.5) / n]); if (inside(x, y) && done[y * mask.w + x]) mm += d / n; } }
            return mm;
        };
        const snap = p => {
            const [cx, cy] = cell(p);
            for (let r = 0; r < 6; r++) for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) === r && inside(x, y)) return y * mask.w + x;
            return -1;
        };
        const find = (a, b) => {
            if (dist(a, b) < 1.2) return [a, b];
            if (!mask) build();
            if (clear(a, b, 0.8) && over([a, b]) < SHOWS) return [a, b];
            const from = snap(a), to = snap(b), { w } = mask;
            if (from < 0 || to < 0) return null;
            // Shortest way, counting finished rows five times (queues by cost)
            const back = new Int32Array(mask.data.length).fill(-1), cost = new Int32Array(mask.data.length).fill(1e9), queues = [[to]];
            back[to] = to; cost[to] = 0;
            for (let c = 0; c < queues.length && cost[from] >= c; c++) for (let q = 0; queues[c] && q < queues[c].length; q++) {
                const at = queues[c][q];
                if (cost[at] < c) continue;
                for (const d of [1, -1, w, -w, w + 1, w - 1, -w + 1, -w - 1]) { const n = at + d, to = c + (done[n] ? 5 : 1); if (mask.data[n] && to < cost[n]) { cost[n] = to; back[n] = at; (queues[to] ||= []).push(n); } }
            }
            if (back[from] < 0) return null;
            const path = [a];
            for (let i = from; ; i = back[i]) { path.push([mask.x0 + (i % w + 0.5) * mask.res, mask.y0 + ((i / w | 0) + 0.5) * mask.res]); if (i === to) break; }
            path.push(b);
            const short = [a];
            for (let i = 0; i < path.length - 1;) { let j = Math.min(path.length - 1, i + 60); while (j > i + 1 && !(clear(path[i], path[j], 0) && over([path[i], path[j]]) <= over(path.slice(i, j + 1)) + 0.5)) j--; short.push(path[j]); i = j; }
            return over(short) < SHOWS ? short : null;
        };
        find.cover = pts => {
            if (!mask) build();
            for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], b = pts[i], n = Math.ceil(dist(a, b) / mask.res) || 1; for (let k = 0; k <= n; k++) { const [x, y] = cell([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]); if (inside(x, y)) done[y * mask.w + x] = 1; } }
        };
        return find;
    }

    // ---- Lines: along the edges ----
    function linePart(rings, opt, near) {
        const out = [];
        let pen = near;
        for (const ring of rings) {
            let s = 0;
            if (pen) ring.forEach((p, i) => { if (dist(p, pen) < dist(ring[s], pen)) s = i; });
            const loop = [...ring.slice(s), ...ring.slice(0, s + 1)], once = [loop[0].slice()];
            pushRun(once, loop, opt.lineLength);
            let seg = once;
            if (opt.linePasses >= 3) { seg = [once[0]]; for (let i = 1; i < once.length; i++) seg.push(once[i], once[i - 1].slice(), once[i].slice()); }
            out.push(seg);
            pen = seg[seg.length - 1];
        }
        return out;
    }

    // Stitches for one part: a list of runs, each a list of points sewn without a break.
    function sewPart(rings, options, near) {
        const opt = { ...DEFAULTS, ...options };
        const area = Math.abs(rings.reduce((s, r) => s + ringArea(r), 0));
        if (area < 0.02) return { runs: [], kind: 'none' };
        if (opt.type === 'line') return { runs: linePart(rings, opt, near), kind: 'line' };
        if (opt.type === 'fill') return { runs: fillPart(rings, opt, near), kind: 'fill' };
        const edge = rings.reduce((s, r) => s + r.reduce((t, p, i) => t + dist(p, r[(i + 1) % r.length]), 0), 0);
        if (opt.type === 'auto' && 2 * area / edge > opt.satinMax * 1.1) return { runs: fillPart(rings, opt, near), kind: 'fill' };
        const sk = strokes(rings);
        if (opt.type === 'auto') {
            const w = [];
            for (const s of sk.list) for (let i = 0; i < s.r.length; i += 3) w.push(s.r[i] * 2);
            w.sort((a, b) => a - b);
            const wide = w.length ? w[Math.floor(w.length * 0.92)] : 0;
            const b = bounds(rings), long = sk.list.reduce((t, s) => t + s.length, 0);
            const lump = !long || long < wide;
            if (wide > opt.satinMax || (lump && Math.min(b.w, b.h) > opt.satinMax)) return { runs: fillPart(rings, opt, near), kind: 'fill' };
        }
        const runs = satinPart(rings, opt, near, sk);
        return { runs, kind: 'satin', width: sk.width };
    }

    // ---- Putting it all together ----
    // layers: [{ color, name, dx, dy, runs }] in sewing order, mm from the middle of the hoop.
    // Result: whole tenths of a millimetre, which is what embroidery files use.
    const STITCH = 0, JUMP = 1, TRIM = 2, COLOR = 3;
    function assemble(layers, opt = {}) {
        const trimOver = opt.trimOver ?? 1.5;
        const x = [], y = [], cmd = [], colors = [], owner = [];
        let px = 0, py = 0, sewing = false, who = 0, tail = [];
        const put = (X, Y, c) => { x.push(X); y.push(Y); cmd.push(c); owner.push(who); px = X; py = Y; };
        const small = (X, Y) => Math.hypot(X - px, Y - py);
        const stitchTo = (X, Y) => {
            const d = small(X, Y), n = Math.ceil(d / 80), ax = px, ay = py;
            for (let i = 1; i <= n; i++) put(Math.round(ax + (X - ax) * i / n), Math.round(ay + (Y - ay) * i / n), STITCH);
        };
        // Two tiny stitches back and forth lock the thread
        const lock = (tx, ty) => {
            const d = Math.hypot(tx - px, ty - py), ox = px, oy = py;
            const f = d > 7 ? 7 / d : 1, qx = Math.round(ox + (tx - ox) * f), qy = Math.round(oy + (ty - oy) * f);
            if (qx === ox && qy === oy) return;
            for (let i = 0; i < 2; i++) { put(qx, qy, STITCH); put(ox, oy, STITCH); }
        };
        const tieOff = () => {
            if (!sewing) return;
            const n = x.length;
            for (let i = n - 2; i >= 0 && i > n - 6; i--) if (Math.hypot(x[i] - px, y[i] - py) >= 4) { lock(x[i], y[i]); break; }
            put(px, py, TRIM);
            sewing = false;
        };
        let current = null;
        layers.forEach((layer, index) => {
            const runs = layer.runs.filter(r => r.length > 1);
            if (!runs.length) return;
            if (current !== null && layer.color.toLowerCase() !== current) {
                tieOff();
                who = index;
                put(px, py, COLOR);
            }
            who = index;
            if (current === null || layer.color.toLowerCase() !== current) { colors.push({ color: layer.color.toLowerCase(), name: layer.name || '' }); current = layer.color.toLowerCase(); }
            for (const run of runs) {
                const pts = run.map(p => [Math.round((p[0] + layer.dx) * 10), Math.round((p[1] + layer.dy) * 10)]);
                if (sewing && small(...pts[0]) > trimOver * 10) tieOff();
                if (!sewing) {
                    put(pts[0][0], pts[0][1], JUMP);
                    put(pts[0][0], pts[0][1], STITCH);
                    const far = pts.find(p => small(...p) >= 4);
                    if (far) lock(...far);
                    sewing = true;
                } else if (small(...pts[0]) >= 3) stitchTo(...pts[0]);
                for (let i = 1; i < pts.length; i++) if (small(...pts[i]) >= 3 || (i === pts.length - 1 && small(...pts[i]) > 0)) stitchTo(...pts[i]);
            }
        });
        tieOff();
        return { x: Int32Array.from(x), y: Int32Array.from(y), cmd: Uint8Array.from(cmd), owner: Int32Array.from(owner), colors, length: x.length };
    }

    function summary(p) {
        let stitches = 0, trims = 0, jumps = 0, mm = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, longest = 0;
        for (let i = 0; i < p.length; i++) {
            if (p.cmd[i] === TRIM) trims++;
            else if (p.cmd[i] === JUMP) jumps++;
            else if (p.cmd[i] === STITCH) {
                stitches++;
                if (i) { const d = Math.hypot(p.x[i] - p.x[i - 1], p.y[i] - p.y[i - 1]) / 10; mm += d; longest = Math.max(longest, d); }
                x0 = Math.min(x0, p.x[i]); x1 = Math.max(x1, p.x[i]); y0 = Math.min(y0, p.y[i]); y1 = Math.max(y1, p.y[i]);
            }
        }
        if (!stitches) x0 = x1 = y0 = y1 = 0;
        return { stitches, trims, jumps, metres: mm / 1000, colors: p.colors.length, longest, x0: x0 / 10, x1: x1 / 10, y0: y0 / 10, y1: y1 / 10, w: (x1 - x0) / 10, h: (y1 - y0) / 10 };
    }

    // The most needle holes in any square millimetre: thread breaks and holes in the fabric
    function densest(p) {
        const seen = new Map();
        let best = { n: 0, x: 0, y: 0 };
        for (let i = 0; i < p.length; i++) if (p.cmd[i] === STITCH) {
            const gx = Math.floor(p.x[i] / 10), gy = Math.floor(p.y[i] / 10), k = gx * 100003 + gy, n = (seen.get(k) || 0) + 1;
            seen.set(k, n);
            if (n > best.n) best = { n, x: gx + 0.5, y: gy + 0.5 };
        }
        return best;
    }

    const api = { DEFAULTS, STITCH, JUMP, TRIM, COLOR, ringArea, bounds, winding, groupRings, strokes, sewPart, assemble, summary, densest };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.EmbEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
