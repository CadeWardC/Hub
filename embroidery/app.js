(function () {
    'use strict';
    const E = window.EmbEngine, $ = id => document.getElementById(id);
    const el = (tag, props = {}, ...kids) => {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (v === undefined || v === null) continue;
            if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
            else if (k === 'class') n.className = v;
            else if (k === 'style') Object.assign(n.style, v);
            else if (k in n && k !== 'list') n[k] = v; else n.setAttribute(k, v);
        }
        n.append(...kids.filter(k => k !== null && k !== undefined && k !== false));
        return n;
    };
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const round = (v, d = 1) => Number(v.toFixed(d));
    const uid = () => Math.random().toString(36).slice(2, 10);

    // The first three come with the Designer Epic 2. Sizes are the sewing area, tall side up.
    const HOOPS = [
        ['imperial', 'Imperial 360 × 260 (included)', 260, 360], ['crown', 'Crown 260 × 200 (included)', 200, 260], ['splendid', 'Splendid Square 120 × 120 (included)', 120, 120],
        ['quilters', 'Mega Quilters 260 × 260', 260, 260], ['royal', 'Royal 360 × 200', 200, 360], ['metal', 'Metal 200 × 200', 200, 200], ['endless', 'Endless 180 × 100', 100, 180],
        ['custom', 'Other size', 0, 0],
    ];
    const NAMES = [['#ffffff', 'White'], ['#f5efdc', 'Cream'], ['#e8d3a8', 'Beige'], ['#c9a877', 'Tan'], ['#a0703c', 'Light brown'], ['#6b4423', 'Brown'], ['#3b2414', 'Dark brown'], ['#000000', 'Black'], ['#404040', 'Charcoal'], ['#808080', 'Grey'], ['#c0c0c0', 'Silver grey'],
        ['#fff4a0', 'Pale yellow'], ['#ffd92f', 'Yellow'], ['#e0a820', 'Gold'], ['#ff9a1f', 'Orange'], ['#e8601c', 'Dark orange'], ['#ffc9a8', 'Peach'], ['#f58a78', 'Coral'], ['#e02030', 'Red'], ['#a01028', 'Dark red'], ['#6a1028', 'Burgundy'],
        ['#f9c8d4', 'Pale pink'], ['#f48fb1', 'Pink'], ['#e0408a', 'Hot pink'], ['#c8a0dc', 'Lilac'], ['#8a4fb0', 'Purple'], ['#4a2470', 'Dark purple'], ['#b8dcf4', 'Pale blue'], ['#5fa8e0', 'Sky blue'], ['#2060c0', 'Blue'], ['#14285a', 'Navy'], ['#30b0b0', 'Turquoise'], ['#106068', 'Teal'],
        ['#c4e4b0', 'Pale green'], ['#80c040', 'Lime green'], ['#30903c', 'Green'], ['#1c5028', 'Dark green'], ['#808030', 'Olive']].map(([c, n]) => [window.EmbTrace.toLab(...rgb(c)), n]);
    function rgb(hex) { return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)); }
    const hexOf = c => '#' + c.map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('');
    const colorName = hex => { const l = window.EmbTrace.toLab(...rgb(hex)); return NAMES.reduce((a, b) => d2(b[0], l) < d2(a[0], l) ? b : a)[1]; };
    const d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

    // ---- State ----
    const blank = () => ({ name: 'Untitled', hoop: 'imperial', custom: [150, 150], fabric: '#f3f1ec', trimOver: 1.5, spm: 800, items: [] });
    let state = blank();
    let assets = {};                // id -> { kind: 'picture', url } | { kind: 'font', name, data }
    let picked = null;              // { item, layer } ids; layer null = the whole item
    let undoList = [], redoList = [], settled = JSON.stringify(state);
    let pattern = null, stats = null, busy = false, watching = null;
    const hoopSize = () => { if (state.hoop === 'custom') return state.custom; const h = HOOPS.find(h => h[0] === state.hoop) || HOOPS[0]; return [h[2], h[3]]; };
    const itemOf = id => state.items.find(i => i.id === id);
    const current = () => picked && itemOf(picked.item);
    const currentLayer = () => { const i = current(); return i && picked.layer && i.layers.find(l => l.id === picked.layer); };

    // Every finished change ends here: undo step, autosave, new stitches
    let commitTimer = 0;
    function changed({ soon = false, rebuild = true } = {}) {
        clearTimeout(commitTimer);
        const done = () => {
            commitTimer = 0;
            const now = JSON.stringify(state);
            if (now !== settled) { undoList.push(settled); if (undoList.length > 100) undoList.shift(); redoList = []; settled = now; }
            showUndo(); autosave();
        };
        if (soon) commitTimer = setTimeout(done, 500); else done();
        if (rebuild) build();
    }
    function step(from, to) {
        if (commitTimer) changed({ rebuild: false });
        if (!from.length) return;
        to.push(settled); settled = from.pop(); state = JSON.parse(settled);
        if (picked && !itemOf(picked.item)) picked = null;
        showAll(); autosave(); build();
    }
    const showUndo = () => { $('undo').disabled = !undoList.length; $('redo').disabled = !redoList.length; };

    // ---- Saving on this device ----
    const db = () => new Promise((ok, no) => { const r = indexedDB.open('embroidery', 1); r.onupgradeneeded = () => r.result.createObjectStore('work'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    let saveTimer = 0, saveFailed = false;
    function autosave() { clearTimeout(saveTimer); saveTimer = setTimeout(store, 400); }
    async function store() {
        clearTimeout(saveTimer);
        try {
            const d = await db();
            await new Promise((ok, no) => { const t = d.transaction('work', 'readwrite'); t.objectStore('work').put({ state, assets: usedAssets() }, 'current'); t.oncomplete = ok; t.onerror = () => no(t.error); });
            d.close();
        } catch { if (!saveFailed) { saveFailed = true; toast('This browser is not keeping your work. Use Save to keep a file.'); } }
    }
    async function restore() {
        try {
            const d = await db();
            const v = await new Promise((ok, no) => { const r = d.transaction('work').objectStore('work').get('current'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
            d.close();
            if (v && v.state) { state = { ...blank(), ...v.state }; assets = v.assets || {}; settled = JSON.stringify(state); }
        } catch { /* first visit, or storage is off */ }
    }
    const usedAssets = () => Object.fromEntries(state.items.map(i => [i.asset, assets[i.asset]]).filter(a => a[1]));

    let toastTimer = 0;
    function toast(text) { $('toast').textContent = text; $('toast').classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('on'), 4500); }

    // ---- Shapes: item -> layers -> parts, in mm around the middle of the item ----
    const pixels = new Map(), traces = new Map(), layouts = new Map();
    async function loadPixels(id) {
        if (pixels.has(id)) return pixels.get(id);
        const img = new Image();
        img.src = assets[id].url;
        await img.decode();
        const c = el('canvas', { width: img.naturalWidth, height: img.naturalHeight }), g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        const d = { w: c.width, h: c.height, data: g.getImageData(0, 0, c.width, c.height).data };
        pixels.set(id, d);
        return d;
    }
    // Small pieces are measured in mm, so the size of the picture matters a little: round it to keep the cache useful
    const traceKey = i => [i.asset, i.colors, i.smooth, i.minArea, Math.round(Math.log2(i.width) * 4)].join('|');
    async function traceOf(item) {
        const key = traceKey(item);
        if (!traces.has(key)) {
            const p = await loadPixels(item.asset), mm = 2 ** (Math.round(Math.log2(item.width) * 4) / 4) / p.w;
            if (traces.size > 12) traces.delete(traces.keys().next().value);
            traces.set(key, window.EmbTrace.trace(p.data, p.w, p.h, { colors: item.colors, smooth: item.smooth, minArea: Math.round(item.minArea / (mm * mm)) }));
        }
        return traces.get(key);
    }
    function layoutOf(item) {
        const key = JSON.stringify([item.asset, item.text, item.height, item.spacing, item.line, item.align, item.curve]);
        if (!layouts.has(key)) {
            if (layouts.size > 40) layouts.delete(layouts.keys().next().value);
            const s = window.EmbFonts.shape(window.EmbFonts.get(item.asset, assets[item.asset]), item);
            s.parts = s.letters.flatMap(l => E.groupRings(l));
            layouts.set(key, s);
        }
        return layouts.get(key);
    }
    const stitchDefaults = (over = {}) => ({ ...E.DEFAULTS, ...over });
    function layersFrom(trace) {
        let n = 0;
        return trace.layers.map(l => {
            const color = hexOf(l.rgb);
            return { id: uid(), src: l.key, color, name: l.background ? 'Background' : colorName(color), on: !l.background, st: stitchDefaults({ density: 0.35, satinMax: 5, angle: l.background ? 0 : [45, 135, 20, 110][n++ % 4] }) };
        });
    }
    // { w, h, parts(layer) } before turning
    async function geometry(item) {
        if (item.kind === 'text') { const s = layoutOf(item); return { w: s.w, h: s.h, missing: s.missing, parts: () => s.parts, key: () => JSON.stringify([item.asset, item.text, item.height, item.spacing, item.line, item.align, item.curve]) }; }
        const t = await traceOf(item), k = item.width / t.w;
        return { w: item.width, h: t.h * k, trace: t, parts: l => (t.layers.find(x => x.key === l.src)?.parts || []).map(p => p.map(r => r.map(q => [(q[0] - t.w / 2) * k, (q[1] - t.h / 2) * k]))), key: () => traceKey(item) + '|' + item.width };
    }
    const sizes = new Map();        // item id -> { w, h, missing, edges } of the last build
    const spin = (p, a) => { const c = Math.cos(a), s = Math.sin(a); return [p[0] * c - p[1] * s, p[0] * s + p[1] * c]; };

    // ---- Building the stitches ----
    const sewn = new Map();         // key -> { runs, kinds }
    let buildNo = 0, buildTimer = 0;
    function build(wait = 120) {
        clearTimeout(buildTimer);
        buildNo++;
        busy = state.items.length > 0;
        buildTimer = setTimeout(run, wait);
        showExport();
    }
    const breathe = () => new Promise(r => setTimeout(r));
    async function run() {
        const me = ++buildNo, layers = [], live = new Set();
        const slow = setTimeout(() => { if (me === buildNo) $('busy').hidden = false; }, 250);
        try {
            let mark = performance.now();
            for (const item of state.items) {
                const g = await geometry(item);
                if (me !== buildNo) return;
                sizes.set(item.id, { w: g.w, h: g.h, missing: g.missing || [], thin: false });
                // A bigger picture can bring back a colour that was too small to sew before
                const back = g.trace ? layersFrom(g.trace).filter(l => !item.layers.some(o => o.src === l.src)) : [];
                if (back.length) { item.layers.push(...back); if (!commitTimer) settled = JSON.stringify(state); autosave(); }
                const turn = item.rot * Math.PI / 180;
                for (const layer of item.layers) {
                    if (!layer.on) continue;
                    const key = [g.key(), item.kind === 'text' ? '' : layer.src, item.rot, JSON.stringify(layer.st)].join('#');
                    live.add(key);
                    if (!sewn.has(key)) {
                        const parts = g.parts(layer), runs = [], kinds = {};
                        let near = null, n = 0, narrow = Infinity;
                        // Letters go in reading order; pieces of a picture go nearest first
                        const queue = parts.map(p => ({ p: p.map(r => r.map(q => spin(q, turn))) }));
                        for (const q of queue) q.b = E.bounds(q.p);
                        while (queue.length) {
                            let at = 0;
                            if (item.kind !== 'text' && near) { let best = Infinity; queue.forEach((q, i) => { const d = Math.hypot(Math.max(q.b.x0 - near[0], 0, near[0] - q.b.x1), Math.max(q.b.y0 - near[1], 0, near[1] - q.b.y1)); if (d < best) { best = d; at = i; } }); }
                            const q = queue.splice(at, 1)[0];
                            const done = E.sewPart(q.p, layer.st, near);
                            kinds[done.kind] = (kinds[done.kind] || 0) + 1;
                            if (done.width) narrow = Math.min(narrow, done.width);
                            for (const r of done.runs) { runs.push(r); near = r[r.length - 1]; }
                            if (performance.now() - mark > 30) {
                                $('busy-text').textContent = `Making stitches: ${layer.name}, ${++n && parts.length - queue.length} of ${parts.length}`;
                                await breathe();
                                if (me !== buildNo) return;
                                mark = performance.now();
                            }
                        }
                        sewn.set(key, { runs, kinds, narrow });
                    }
                    const s = sewn.get(key);
                    layers.push({ item: item.id, id: layer.id, color: layer.color, name: layer.name, dx: item.x, dy: item.y, runs: s.runs });
                    if (item.kind === 'text' && s.narrow < 0.8) sizes.get(item.id).thin = true;
                }
            }
            if (sewn.size > 120) for (const k of sewn.keys()) if (!live.has(k)) sewn.delete(k);
            pattern = E.assemble(layers, { trimOver: state.trimOver });
            pattern.layers = layers;
            stats = E.summary(pattern);
            stats.dense = E.densest(pattern);
            busy = false;
            if (!watching) loadSim(pattern);
            showItems(); showExport();
            const width = $('item-width');
            if (width && current() && document.activeElement !== width) width.value = round(sizes.get(picked.item)?.w || 0);
            drawOver();
        } catch (e) {
            if (me === buildNo) { busy = false; pattern = null; stats = null; loadSim(null); showExport(); toast('The stitches could not be made: ' + e.message); }
            console.error(e);
        } finally {
            clearTimeout(slow);
            if (me === buildNo) $('busy').hidden = true;
        }
    }

    // ---- View ----
    const thread = $('thread'), over = $('over'), tg = thread.getContext('2d'), og = over.getContext('2d');
    const view = { x: 0, y: 0, k: 2 };      // screen middle in mm, px per mm
    let W = 0, H = 0, dpr = 1, fitted = true;     // fitted: the view shows the whole hoop
    const toScreen = p => [(p[0] - view.x) * view.k + W / 2, (p[1] - view.y) * view.k + H / 2];
    const toMm = (x, y) => [(x - W / 2) / view.k + view.x, (y - H / 2) / view.k + view.y];
    function resize() {
        const r = $('stage').getBoundingClientRect();
        const first = !W;
        W = r.width; H = r.height; dpr = Math.min(2, window.devicePixelRatio || 1);
        for (const c of [thread, over]) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
        if (first || fitted) fit(); else redraw();
    }
    function fit() {
        const [w, h] = hoopSize();
        view.x = view.y = 0; fitted = true;
        view.k = Math.max(0.2, Math.min((W - 110) / w, (H - 50) / h));
        redraw();
    }
    function zoom(f, x = W / 2, y = H / 2) {
        const p = toMm(x, y);
        fitted = false;
        view.k = clamp(view.k * f, 0.3, 60);
        const q = toMm(x, y);
        view.x += p[0] - q[0]; view.y += p[1] - q[1];
        redraw();
    }

    // Thread is drawn in eight shades: it shines differently in every direction
    const shades = new Map();
    function shade(color) {
        if (!shades.has(color)) {
            const c = rgb(color), mix = (t, f) => hexOf(c.map(v => v + (t - v) * f));
            shades.set(color, { dark: mix(0, 0.34), tones: Array.from({ length: 8 }, (_, i) => { const s = Math.sin((i + 0.5) * Math.PI / 8 - 0.6); return s > 0 ? mix(255, s * 0.2) : mix(0, -s * 0.16); }) });
        }
        return shades.get(color);
    }
    let drawn = 0, redrawQueued = false;
    function redraw() {
        if (redrawQueued) return;
        redrawQueued = true;
        requestAnimationFrame(() => {
            redrawQueued = false;
            tg.setTransform(dpr, 0, 0, dpr, 0, 0);
            tg.clearRect(0, 0, W, H);
            const [w, h] = hoopSize(), a = toScreen([-w / 2, -h / 2]);
            tg.fillStyle = state.fabric;
            tg.fillRect(a[0], a[1], w * view.k, h * view.k);
            drawn = 0;
            drawTo(sim.at);
            drawOver();
        });
    }
    // Adds the stitches from `drawn` up to n
    function drawTo(n) {
        const p = sim.p;
        if (!p) return;
        const k = view.k / 10, ox = W / 2 - view.x * view.k, oy = H / 2 - view.y * view.k;
        const fine = view.k > 3, thick = Math.max(0.9, 0.42 * view.k);
        tg.lineCap = 'round';
        while (drawn < n) {
            const color = p.colors[sim.colorAt[drawn]].color, tone = shade(color), end = Math.min(n, drawn + 160), lines = Array.from({ length: 8 }, () => []);
            let i = drawn;
            for (; i < end && p.colors[sim.colorAt[i]].color === color; i++) {
                if (p.cmd[i] !== E.STITCH || !i) continue;
                const x0 = p.x[i - 1] * k + ox, y0 = p.y[i - 1] * k + oy, x1 = p.x[i] * k + ox, y1 = p.y[i] * k + oy;
                if (Math.max(x0, x1) < -5 || Math.min(x0, x1) > W + 5 || Math.max(y0, y1) < -5 || Math.min(y0, y1) > H + 5) continue;
                let t = Math.atan2(y1 - y0, x1 - x0) / Math.PI * 8; if (t < 0) t += 8;
                lines[Math.floor(t) & 7].push(x0, y0, x1, y1);
            }
            const path = l => { tg.beginPath(); for (let j = 0; j < l.length; j += 4) { tg.moveTo(l[j], l[j + 1]); tg.lineTo(l[j + 2], l[j + 3]); } tg.stroke(); };
            if (fine) { tg.strokeStyle = tone.dark; tg.lineWidth = thick; path(lines.flat()); }
            tg.lineWidth = fine ? thick * 0.66 : thick;
            lines.forEach((l, j) => { if (l.length) { tg.strokeStyle = tone.tones[j]; path(l); } });
            if (sim.holes && view.k > 1.5) {
                tg.fillStyle = 'rgba(0,0,0,.75)';
                const s = clamp(view.k * 0.14, 0.8, 4);
                for (let j = drawn; j < i; j++) if (p.cmd[j] === E.STITCH) tg.fillRect(p.x[j] * k + ox - s / 2, p.y[j] * k + oy - s / 2, s, s);
            }
            if (sim.jumps) {
                tg.save(); tg.strokeStyle = '#d0006f'; tg.lineWidth = 1; tg.setLineDash([4, 4]); tg.beginPath();
                for (let j = Math.max(1, drawn); j < i; j++) if (p.cmd[j] === E.JUMP) { tg.moveTo(p.x[j - 1] * k + ox, p.y[j - 1] * k + oy); tg.lineTo(p.x[j] * k + ox, p.y[j] * k + oy); }
                tg.stroke(); tg.restore();
            }
            drawn = i;
        }
    }

    // Corners of an item on the hoop (mm), including a move that is going on
    function corners(item) {
        const s = sizes.get(item.id);
        if (!s) return null;
        const w = s.w / 2 * (item._k || 1), h = s.h / 2 * (item._k || 1), a = item.rot * Math.PI / 180;
        return [[-w, -h], [w, -h], [w, h], [-w, h]].map(p => { const q = spin(p, a); return [q[0] + item.x, q[1] + item.y]; });
    }
    function drawOver() {
        og.setTransform(dpr, 0, 0, dpr, 0, 0);
        og.clearRect(0, 0, W, H);
        const [w, h] = hoopSize(), a = toScreen([-w / 2, -h / 2]);
        og.strokeStyle = '#6d7684'; og.lineWidth = 1.5; og.strokeRect(a[0], a[1], w * view.k, h * view.k);
        const m = toScreen([0, 0]);
        og.beginPath(); og.moveTo(m[0] - 7, m[1]); og.lineTo(m[0] + 7, m[1]); og.moveTo(m[0], m[1] - 7); og.lineTo(m[0], m[1] + 7); og.lineWidth = 1; og.stroke();
        og.fillStyle = '#5b6574'; og.font = '12px sans-serif'; og.fillText(`${w} × ${h} mm`, a[0], a[1] - 6);
        const item = !watching && current(), c = item && corners(item);
        if (c && !sim.playing) {
            const q = c.map(toScreen);
            og.strokeStyle = '#b3263f'; og.lineWidth = 1.5; og.beginPath(); q.forEach((p, i) => i ? og.lineTo(...p) : og.moveTo(...p)); og.closePath(); og.stroke();
            og.fillStyle = '#fff';
            for (const p of q) { og.beginPath(); og.rect(p[0] - 5, p[1] - 5, 10, 10); og.fill(); og.stroke(); }
            const t = turnHandle(q);
            og.beginPath(); og.moveTo((q[0][0] + q[1][0]) / 2, (q[0][1] + q[1][1]) / 2); og.lineTo(...t); og.stroke();
            og.beginPath(); og.arc(t[0], t[1], 6, 0, 7); og.fill(); og.stroke();
        }
        if (sim.p && sim.at > 0 && sim.at < sim.p.length) {
            const p = toScreen([sim.p.x[sim.at - 1] / 10, sim.p.y[sim.at - 1] / 10]);
            og.strokeStyle = '#fff'; og.lineWidth = 4; og.beginPath(); og.arc(p[0], p[1], 7, 0, 7); og.stroke();
            og.strokeStyle = '#1d2430'; og.lineWidth = 2; og.beginPath(); og.arc(p[0], p[1], 7, 0, 7); og.stroke();
        }
    }
    const turnHandle = q => { const mx = (q[0][0] + q[1][0]) / 2, my = (q[0][1] + q[1][1]) / 2, dx = q[0][0] - q[3][0], dy = q[0][1] - q[3][1], l = Math.hypot(dx, dy) || 1; return [mx + dx / l * 28, my + dy / l * 28]; };

    // ---- Simulator ----
    const sim = { p: null, at: 0, playing: false, jumps: false, holes: false, colorAt: [], starts: [], carry: 0, last: 0 };
    function loadSim(p) {
        // At the end, stay at the end; in the middle, stay at about the same place
        const part = sim.p && sim.at < sim.p.length ? sim.at / sim.p.length : 1;
        sim.p = p && p.length ? p : null;
        sim.colorAt = []; sim.starts = [];
        if (sim.p) {
            const at = new Uint8Array(p.length); let c = 0;
            sim.starts.push(0);
            for (let i = 0; i < p.length; i++) { if (p.cmd[i] === E.COLOR) { c++; sim.starts.push(i); } at[i] = c; }
            sim.colorAt = at;
        }
        const n = sim.p ? p.length : 0;
        sim.at = Math.round(n * part);
        $('sim-pos').max = n;
        $('sim-colors').replaceChildren(...sim.starts.map((s, i) => el('span', { style: { background: p.colors[i].color, flex: String((sim.starts[i + 1] || n) - s) } })));
        for (const id of ['sim-prev', 'sim-back', 'sim-play', 'sim-next', 'sim-skip', 'sim-pos']) $(id).disabled = !sim.p;
        if (!sim.p) stop();
        redraw(); showSim();
    }
    function seek(n) {
        if (!sim.p) return;
        n = clamp(Math.round(n), 0, sim.p.length);
        if (n < sim.at || drawn > n) { sim.at = n; redraw(); } else { sim.at = n; drawTo(n); drawOver(); }
        showSim();
    }
    function stop() { sim.playing = false; $('sim-play').textContent = 'Play'; drawOver(); }
    function play() {
        if (sim.playing) return stop();
        if (!sim.p) return;
        if (sim.at >= sim.p.length) seek(0);
        sim.playing = true; sim.carry = 0; sim.last = performance.now();
        $('sim-play').textContent = 'Pause';
        requestAnimationFrame(tick);
    }
    function tick(now) {
        if (!sim.playing) return;
        sim.carry += Math.min(200, now - sim.last) / 60000 * state.spm * Number($('sim-speed').value);
        sim.last = now;
        const n = Math.floor(sim.carry);
        if (n) { sim.carry -= n; seek(sim.at + n); }
        if (sim.at >= sim.p.length) return stop();
        requestAnimationFrame(tick);
    }
    const minutes = m => m < 1 ? 'under a minute' : m < 60 ? `${Math.round(m)} min` : `${Math.floor(m / 60)} h ${Math.round(m % 60)} min`;
    // Machine time: stitches, plus about 8 s per thread cut and a minute per colour change by hand
    const timeFor = s => s.stitches / state.spm + s.trims * 8 / 60 + Math.max(0, s.colors - 1);
    function showSim() {
        $('sim-pos').value = sim.at;
        if (!sim.p) { $('sim-now').textContent = 'Nothing to sew yet'; $('sim-time').textContent = ''; return; }
        const c = sim.p.colors[sim.colorAt[Math.max(0, sim.at - 1)]], n = sim.colorAt[Math.max(0, sim.at - 1)] + 1;
        $('sim-now').textContent = sim.at >= sim.p.length ? `Finished: ${sim.p.colors.length} ${sim.p.colors.length === 1 ? 'colour' : 'colours'}` : `Colour ${n} of ${sim.p.colors.length}: ${c.name || c.color}`;
        $('sim-time').textContent = `${sim.at.toLocaleString()} / ${sim.p.length.toLocaleString()}`;
    }

    // ---- Moving things on the hoop ----
    const fingers = new Map();
    let drag = null;
    const inQuad = (p, q) => { let s = 0; for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4], c = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]); if (c === 0) continue; if (!s) s = Math.sign(c); else if (Math.sign(c) !== s) return false; } return true; };
    const place = e => { const r = $('stage').getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    // The colour whose thread is nearest to a point
    function layerAt(item, mm) {
        if (!pattern || item.layers.length < 2) return null;
        let best = null, d = 1.2 * 100;
        for (let i = 0; i < pattern.length; i++) {
            const l = pattern.layers[pattern.owner[i]];
            if (pattern.cmd[i] !== E.STITCH || !i || l.item !== item.id) continue;
            const ax = pattern.x[i - 1], ay = pattern.y[i - 1], bx = pattern.x[i] - ax, by = pattern.y[i] - ay, px = mm[0] * 10 - ax, py = mm[1] * 10 - ay;
            const t = clamp((px * bx + py * by) / (bx * bx + by * by || 1), 0, 1), q = (px - bx * t) ** 2 + (py - by * t) ** 2;
            if (q <= Math.max(d, 16)) { best = l.id; d = q; }       // later stitches lie on top
        }
        return best;
    }
    over.addEventListener('pointerdown', e => {
        over.setPointerCapture(e.pointerId);
        const p = place(e);
        fingers.set(e.pointerId, p);
        if (fingers.size === 2) { if (drag && drag.item) dropDrag(true); const [a, b] = [...fingers.values()]; drag = { kind: 'pinch', d: Math.hypot(a[0] - b[0], a[1] - b[1]), m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] }; return; }
        const mm = toMm(...p);
        drag = { kind: 'pan', p, vx: view.x, vy: view.y };
        if (watching || sim.playing || e.button === 1) return;
        const sel = current(), c = sel && corners(sel);
        const reach = e.pointerType === 'touch' ? 20 : 11;
        if (c) {
            const q = c.map(toScreen), t = turnHandle(q);
            if (Math.hypot(t[0] - p[0], t[1] - p[1]) < reach) { drag = { kind: 'turn', item: sel, p, rot: sel.rot, a: Math.atan2(mm[1] - sel.y, mm[0] - sel.x) }; return; }
            if (q.some(k => Math.hypot(k[0] - p[0], k[1] - p[1]) < reach)) { drag = { kind: 'size', item: sel, p, d: Math.hypot(mm[0] - sel.x, mm[1] - sel.y) }; return; }
        }
        const under = [...state.items].reverse().filter(i => { const k = corners(i); return k && inQuad(mm, k); });
        const hit = under.includes(sel) ? sel : under[0];
        if (hit) { drag = { kind: 'move', item: hit, p, mm, x: hit.x, y: hit.y, was: sel === hit }; if (sel !== hit) pick(hit.id, null); }
        else if (sel) drag.clear = true;
    });
    over.addEventListener('pointermove', e => {
        const p = place(e);
        if (!fingers.has(e.pointerId)) return;
        fingers.set(e.pointerId, p);
        if (!drag) return;
        if (drag.kind === 'pinch') {
            const [a, b] = [...fingers.values()]; if (!b) return;
            const d = Math.hypot(a[0] - b[0], a[1] - b[1]), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
            view.x -= (m[0] - drag.m[0]) / view.k; view.y -= (m[1] - drag.m[1]) / view.k;
            zoom(d / (drag.d || 1), ...m); drag.d = d; drag.m = m; return;
        }
        if (!drag.moved && Math.hypot(p[0] - drag.p[0], p[1] - drag.p[1]) < 4) return;
        drag.moved = true;
        const mm = toMm(...p), i = drag.item;
        if (drag.kind === 'pan') { fitted = false; view.x = drag.vx - (p[0] - drag.p[0]) / view.k; view.y = drag.vy - (p[1] - drag.p[1]) / view.k; redraw(); return; }
        if (drag.kind === 'move') {
            i.x = round(drag.x + mm[0] - drag.mm[0]); i.y = round(drag.y + mm[1] - drag.mm[1]);
            if (Math.abs(i.x) < 5 / view.k) i.x = 0;        // snaps to the middle of the hoop
            if (Math.abs(i.y) < 5 / view.k) i.y = 0;
        }
        if (drag.kind === 'size') i._k = clamp(Math.hypot(mm[0] - i.x, mm[1] - i.y) / drag.d, 0.05, 20);
        if (drag.kind === 'turn') { let r = drag.rot + (Math.atan2(mm[1] - i.y, mm[0] - i.x) - drag.a) * 180 / Math.PI; r = ((r + 540) % 360) - 180; const q = Math.round(r / 45) * 45; i.rot = Math.abs(r - q) < 3 ? (q === -180 ? 180 : q) : Math.round(r); }
        drawOver();
    });
    function dropDrag(moved) {
        const d = drag; drag = null;
        if (!d || !d.item || !moved) return;
        const k = d.item._k; delete d.item._k;
        if (k) resizeItem(d.item, k);
        changed(); showSettings();
    }
    function resizeItem(i, k) { if (i.kind === 'text') i.height = clamp(round(i.height * k), 3, 300); else i.width = clamp(round(i.width * k), 5, 900); }
    for (const kind of ['pointerup', 'pointercancel']) over.addEventListener(kind, e => {
        const p = place(e);
        fingers.delete(e.pointerId);
        if (!drag) return;
        if (drag.kind === 'pinch') { drag = null; return; }
        if (!drag.moved) {
            if (drag.clear) pick(null);
            else if (drag.kind === 'move' && drag.was) pick(drag.item.id, layerAt(drag.item, toMm(...p)));
        }
        dropDrag(drag.moved);
    });
    over.addEventListener('wheel', e => { e.preventDefault(); zoom(Math.exp(-e.deltaY * (e.deltaMode ? 0.04 : 0.0016)), ...place(e)); }, { passive: false });

    // ---- Panel: list ----
    function pick(item, layer = null) { picked = item ? { item, layer } : null; showItems(); showSettings(); drawOver(); }
    const swap = (list, i, d) => { const [x] = list.splice(i, 1); list.splice(i + d, 0, x); };
    function showItems() {
        $('step-adjust').hidden = !state.items.length;
        $('export-no').textContent = state.items.length ? '3' : '2';
        $('empty').hidden = state.items.length > 0 || !!watching;
        const count = new Map();
        if (pattern && !busy) for (let i = 0; i < pattern.length; i++) if (pattern.cmd[i] === E.STITCH) { const id = pattern.layers[pattern.owner[i]].id; count.set(id, (count.get(id) || 0) + 1); }
        const arrows = (list, i, name) => list.length < 2 ? [] : [
            el('button', { class: 'mini', title: 'Sew earlier', 'aria-label': `Sew ${name} earlier`, disabled: i === 0, onclick: () => { swap(list, i, -1); changed(); showItems(); } }, '↑'),
            el('button', { class: 'mini', title: 'Sew later', 'aria-label': `Sew ${name} later`, disabled: i === list.length - 1, onclick: () => { swap(list, i, 1); changed(); showItems(); } }, '↓'),
        ];
        $('items').replaceChildren(...state.items.map((item, n) => {
            const on = picked && picked.item === item.id, name = item.kind === 'text' ? item.text.replace(/\s+/g, ' ').trim() || 'Text' : item.name;
            const card = el('div', { class: 'item' + (on ? ' on' : '') },
                el('div', { class: 'line head' + (on && !picked.layer ? ' on' : '') },
                    item.kind === 'text' ? el('span', { class: 'swatch', style: { background: item.layers[0].color } }) : null,
                    el('button', { class: 'name', onclick: () => pick(item.id) }, name),
                    ...arrows(state.items, n, name)));
            if (item.kind === 'picture') item.layers.forEach((l, i) => card.append(
                el('div', { class: 'line layer' + (on && picked.layer === l.id ? ' on' : '') + (l.on ? '' : ' off') },
                    el('input', { type: 'checkbox', checked: l.on, title: 'Sew this colour', 'aria-label': `Sew ${l.name}`, onchange: e => { l.on = e.target.checked; changed(); showItems(); } }),
                    el('span', { class: 'swatch', style: { background: l.color } }),
                    el('button', { class: 'name', onclick: () => pick(item.id, l.id) }, l.name),
                    count.has(l.id) ? el('span', { class: 'count' }, count.get(l.id).toLocaleString()) : null,
                    ...arrows(item.layers, i, l.name))));
            return card;
        }));
    }

    // ---- Panel: settings of what is picked ----
    // Where the stitches of an item really are, relative to its middle (blank background left out)
    function sewnBox(item) {
        if (!pattern || busy) return null;
        const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
        for (let i = 0; i < pattern.length; i++) if (pattern.cmd[i] === E.STITCH && pattern.layers[pattern.owner[i]].item === item.id) { const x = pattern.x[i] / 10, y = pattern.y[i] / 10; b.x0 = Math.min(b.x0, x); b.x1 = Math.max(b.x1, x); b.y0 = Math.min(b.y0, y); b.y1 = Math.max(b.y1, y); }
        if (b.x1 <= b.x0) return null;
        return { w: b.x1 - b.x0, h: b.y1 - b.y0, x: (b.x0 + b.x1) / 2 - item.x, y: (b.y0 + b.y1) / 2 - item.y };
    }
    const number = (label, get, set, { min, max, unit = 'mm', id } = {}) => el('label', { class: 'field' }, el('span', {}, unit ? `${label}, ${unit}` : label),
        el('input', { id, type: 'number', min, max, step: 'any', value: round(get(), 2), onchange: e => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) { set(clamp(v, min, max)); changed(); } e.target.value = round(get(), 2); } }));
    function slider(label, get, set, { min, max, step = 1, show = v => v, soon = true }) {
        const out = el('output', {}, show(get()));
        return el('label', { class: 'field slide' }, el('span', {}, label), out, el('input', { type: 'range', min, max, step, value: get(), oninput: e => { set(Number(e.target.value)); out.textContent = show(get()); if (soon) changed({ soon: true }); }, onchange: () => { if (!soon) changed(); } }));
    }
    const segments = (label, options, get, set) => el('div', { class: 'segments', role: 'group', 'aria-label': label }, ...options.map(([v, t]) => el('button', { 'aria-pressed': String(get() === v), onclick: () => { set(v); changed(); showSettings(); } }, t)));

    function threadGroup(l, title) {
        const s = l.st;
        const name = el('input', { type: 'text', value: l.name, maxLength: 40, 'aria-label': 'Thread name', title: 'Shown on the machine', onchange: e => { l.name = e.target.value.trim() || colorName(l.color); e.target.value = l.name; changed(); showItems(); } });
        const g = el('div', { class: 'group' }, el('h3', {}, title),
            el('div', { class: 'colorline' }, el('input', { type: 'color', value: l.color, 'aria-label': 'Thread colour', oninput: e => {
                const auto = l.name === colorName(l.color); l.color = e.target.value; if (auto) { l.name = colorName(l.color); name.value = l.name; } changed({ soon: true }); showItems(); } }), name),
            segments('Stitch', [['auto', 'Auto'], ['satin', 'Satin'], ['fill', 'Fill'], ['line', 'Outline']], () => s.type, v => { s.type = v; }));
        if (s.type === 'auto') g.append(slider('Satin for strokes up to', () => s.satinMax, v => { s.satinMax = v; }, { min: 1, max: 12, step: 0.5, show: v => `${v} mm`, soon: false }), el('p', { class: 'hint' }, 'Wider parts are filled with rows instead.'));
        if (s.type === 'line') g.append(
            slider('Stitch length', () => s.lineLength, v => { s.lineLength = v; }, { min: 1, max: 5, step: 0.1, show: v => `${v.toFixed(1)} mm`, soon: false }),
            segments('Line', [[1, 'Thin line'], [3, 'Bold line']], () => s.linePasses, v => { s.linePasses = v; }));
        else {
            g.append(slider('Space between rows', () => s.density, v => { s.density = v; }, { min: 0.25, max: 1.5, step: 0.05, show: v => `${v.toFixed(2)} mm`, soon: false }));
            if (s.type !== 'satin') g.append(slider('Fill direction', () => s.angle, v => { s.angle = v; }, { min: 0, max: 175, step: 5, show: v => `${v}°`, soon: false }));
            const more = el('details', { open: moreOpen, ontoggle: e => { moreOpen = e.target.open; } }, el('summary', {}, 'More stitch settings'), el('div', { class: 'group' },
                s.type !== 'satin' ? slider('Fill stitch length', () => s.length, v => { s.length = v; }, { min: 1.5, max: 6, step: 0.1, show: v => `${v.toFixed(1)} mm`, soon: false }) : null,
                slider('Widen against pull', () => s.pull, v => { s.pull = v; }, { min: 0, max: 0.8, step: 0.05, show: v => `${v.toFixed(2)} mm`, soon: false }),
                el('p', { class: 'hint' }, 'Thread pulls fabric together, so shapes sew out thinner. Use more on stretchy fabric.'),
                el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: s.underlay, onchange: e => { s.underlay = e.target.checked; changed(); } }), 'Underlay (holds the fabric steady)')));
            g.append(more);
        }
        return g;
    }
    let moreOpen = false;

    function showSettings() {
        const item = current(), box = $('settings');
        if (!item) return box.replaceChildren();
        const layer = currentLayer();
        if (layer) {
            const from = item.layers.filter(l => l !== layer);
            return box.replaceChildren(threadGroup(layer, layer.name), from.length ? el('div', { class: 'acts' }, el('button', { onclick: () => { for (const l of from) l.st = { ...layer.st, angle: l.st.angle }; changed(); toast('Every colour in this picture now uses these stitch settings.'); } }, 'Use for all colours')) : '');
        }
        const groups = [];
        if (item.kind === 'text') {
            const text = el('textarea', { value: item.text, oninput: e => { item.text = e.target.value; changed({ soon: true }); showItems(); } });
            groups.push(el('div', { class: 'group' }, el('h3', {}, 'Text'),
                el('label', { class: 'field' }, el('span', {}, 'Words'), text),
                el('div', { class: 'field' }, el('span', {}, 'Font'), el('button', { id: 'change-font', onclick: () => openFonts(item) }, assets[item.asset]?.name || 'Choose a font')),
                el('div', { class: 'row2' }, number('Capital height', () => item.height, v => { item.height = v; }, { min: 3, max: 300, step: 0.5 }), number('Letter spacing', () => item.spacing, v => { item.spacing = v; }, { min: -10, max: 50, step: 0.2 })),
                slider('Curve', () => item.curve, v => { item.curve = Math.abs(v) < 8 ? 0 : v; }, { min: -330, max: 330, step: 5, show: v => v ? `${Math.abs(v)}° ${v > 0 ? 'up' : 'down'}` : 'Straight', soon: false }),
                item.text.includes('\n') ? segments('Line up', [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']], () => item.align, v => { item.align = v; }) : null,
                item.text.includes('\n') ? slider('Line spacing', () => item.line, v => { item.line = v; }, { min: 0.6, max: 2, step: 0.05, show: v => `${v.toFixed(2)}×`, soon: false }) : null));
            groups.push(threadGroup(item.layers[0], 'Thread'));
        } else {
            const again = async set => { set(); await retrace(item); };
            const slide = (label, key, o) => { const out = el('output', {}, o.show(item[key])); return el('label', { class: 'field slide' }, el('span', {}, label), out, el('input', { type: 'range', min: o.min, max: o.max, step: o.step, value: item[key], oninput: e => { out.textContent = o.show(Number(e.target.value)); }, onchange: e => again(() => { item[key] = Number(e.target.value); }) })); };
            groups.push(el('div', { class: 'group' }, el('h3', {}, 'Picture'),
                slide('Thread colours', 'colors', { min: 1, max: 15, step: 1, show: v => v }),
                slide('Smooth out texture', 'smooth', { min: 0, max: 5, step: 1, show: v => v ? v : 'Off' }),
                slide('Leave out pieces under', 'minArea', { min: 0.5, max: 20, step: 0.5, show: v => `${v} mm²` }),
                el('p', { class: 'hint' }, 'Changing these picks the colours again, and resets the settings of each colour.')));
        }
        const s = sizes.get(item.id) || { w: 0, h: 0 };
        const quarter = d => { item.rot = ((item.rot + d + 540) % 360) - 180; if (item.rot === -180) item.rot = 180; changed(); showSettings(); };
        groups.push(el('div', { class: 'group' }, el('h3', {}, 'Size and place'),
            el('div', { class: 'row2' },
                number(item.kind === 'picture' ? 'Picture width' : 'Width', () => (sizes.get(item.id) || s).w, v => { const w = (sizes.get(item.id) || s).w; if (w) resizeItem(item, v / w); }, { min: 2, max: 900, step: 1, id: 'item-width' }),
                number('Turned', () => item.rot, v => { item.rot = v; }, { min: -180, max: 180, unit: 'degrees' }),
                number('Right of middle', () => item.x, v => { item.x = v; }, { min: -300, max: 300 }),
                number('Below middle', () => item.y, v => { item.y = v; }, { min: -300, max: 300 })),
            el('div', { class: 'acts' },
                el('button', { onclick: () => { const b = sewnBox(item) || { x: 0, y: 0 }; item.x = round(-b.x); item.y = round(-b.y); changed(); showSettings(); } }, 'Centre'),
                el('button', { onclick: () => { const b = sewnBox(item), [w, h] = hoopSize(); if (!b) return; const k = Math.min((w - 6) / b.w, (h - 6) / b.h); resizeItem(item, k); item.x = round(-b.x * k); item.y = round(-b.y * k); changed(); showSettings(); } }, 'Fill the hoop'),
                el('button', { onclick: () => quarter(90) }, 'Turn 90°'),
                el('button', { onclick: () => { const c = JSON.parse(JSON.stringify(item)); c.id = uid(); c.layers.forEach(l => { l.id = uid(); }); c.x += 10; c.y += 10; state.items.push(c); pick(c.id); changed(); } }, 'Duplicate'),
                el('button', { onclick: removePicked }, 'Delete'))));
        box.replaceChildren(...groups);
    }
    function removePicked() { const i = current(); if (!i) return; state.items = state.items.filter(x => x !== i); picked = null; showAll(); changed(); toast('Deleted. Undo brings it back.'); }
    async function retrace(item) {
        $('busy-text').textContent = 'Finding the colours'; $('busy').hidden = false;
        await new Promise(r => setTimeout(r, 30));
        try { item.layers = layersFrom(await traceOf(item)); } catch (e) { toast(e.message); }
        if (picked && picked.item === item.id) picked.layer = null;
        showItems(); changed();
    }

    // ---- Panel: export ----
    function showExport() {
        const [w, h] = hoopSize(), checks = [];
        let ok = !!(pattern && stats && stats.stitches && !busy);
        if (pattern && stats && stats.stitches && state.items.length) {
            const row = (a, b) => [el('dt', {}, a), el('dd', {}, b)];
            $('stats').replaceChildren(...row('Size', `${round(stats.w)} × ${round(stats.h)} mm`), ...row('Stitches', stats.stitches.toLocaleString()), ...row('Thread colours', stats.colors), ...row('Thread cuts', stats.trims), ...row('Thread', `about ${Math.ceil(stats.metres)} m`), ...row('Time', `about ${minutes(timeFor(stats))}`));
            if (!busy) {
                if (stats.x0 < -w / 2 || stats.x1 > w / 2 || stats.y0 < -h / 2 || stats.y1 > h / 2) { ok = false; checks.push(['bad', 'The design sticks out of the hoop. Make it smaller, move it, or pick a bigger hoop.']); }
                if (stats.colors > 255) { ok = false; checks.push(['bad', 'There are too many colour changes for a .vp3 file.']); }
                if (stats.dense.n > 34) checks.push(['', `One spot gets ${stats.dense.n} stitches in a square millimetre, which can break thread. Use more space between rows, or fewer overlapping layers.`]);
                for (const i of state.items) {
                    const s = sizes.get(i.id);
                    if (!s) continue;
                    if (s.missing.length) checks.push(['', `This font has no ${s.missing.join(' ')}. Pick another font or change the words.`]);
                    if (i.kind === 'text' && i.height < 5) checks.push(['', 'Letters under 5 mm are hard to sew neatly.']);
                    else if (s.thin) checks.push(['', 'Some letters have lines under 0.8 mm, so they are sewn 1 mm wide. Make the text bigger if they look clumsy.']);
                }
            }
        } else $('stats').replaceChildren();
        $('checks').replaceChildren(...checks.map(([c, t]) => el('li', { class: c }, t)));
        $('export').disabled = !ok;
        $('export').textContent = busy ? 'Making stitches…' : 'Download .vp3';
    }
    const fileName = ext => (state.name.replace(/[^\w\- ]+/g, '').trim() || 'design') + ext;
    function download(data, name) { const a = el('a', { href: URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' })), download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 20000); }
    $('export').onclick = () => { try { download(window.EmbVp3.write(pattern), fileName('.vp3')); } catch (e) { toast(e.message); } };

    function showAll() {
        $('project-name').value = state.name; $('fabric').value = state.fabric; $('trim-over').value = state.trimOver; $('spm').value = state.spm;
        $('hoop').value = state.hoop; $('hoop-custom').hidden = state.hoop !== 'custom'; $('hoop-w').value = state.custom[0]; $('hoop-h').value = state.custom[1];
        showItems(); showSettings(); showExport(); showUndo(); redraw();
    }

    // ---- Adding ----
    async function addPicture(file) {
        leaveWatch();
        const url = URL.createObjectURL(file);
        try {
            const img = new Image();
            img.src = url;
            try { await img.decode(); } catch { throw new Error('This picture could not be opened. Try a JPEG, PNG or SVG.'); }
            const nw = img.naturalWidth || 600, nh = img.naturalHeight || 600, svg = /svg/.test(file.type), k = svg ? 640 / Math.max(nw, nh) : Math.min(1, 640 / Math.max(nw, nh));
            const c = el('canvas', { width: Math.max(1, Math.round(nw * k)), height: Math.max(1, Math.round(nh * k)) }), g = c.getContext('2d');
            g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, c.width, c.height);
            const id = uid();
            assets[id] = { kind: 'picture', url: c.toDataURL('image/png') };
            const [w, h] = hoopSize(), fitW = Math.min(100, w * 0.8, h * 0.8 * c.width / c.height);
            const item = { id: uid(), kind: 'picture', name: file.name.replace(/\.\w+$/, ''), asset: id, x: 0, y: 0, rot: 0, width: round(fitW, 0) || 10, colors: 6, smooth: 2, minArea: 2, layers: [] };
            $('busy-text').textContent = 'Finding the colours'; $('busy').hidden = false;
            await new Promise(r => setTimeout(r, 30));
            item.layers = layersFrom(await traceOf(item));
            state.items.push(item);
            if (state.name === 'Untitled') $('project-name').value = state.name = item.name.slice(0, 60);
            picked = { item: item.id, layer: null };
            showItems(); showSettings(); changed();
        } catch (e) { $('busy').hidden = true; toast(e.message); } finally { URL.revokeObjectURL(url); }
    }
    function addText(font) {
        leaveWatch();
        const id = uid(); assets[id] = { kind: 'font', ...font };
        const item = { id: uid(), kind: 'text', text: 'Hello', asset: id, x: 0, y: 0, rot: 0, height: 25, spacing: 0, line: 1, align: 'center', curve: 0, layers: [{ id: uid(), color: '#b3263f', name: colorName('#b3263f'), on: true, st: stitchDefaults() }] };
        state.items.push(item); picked = { item: item.id, layer: null };
        showItems(); showSettings(); changed();
        const t = document.querySelector('#settings textarea'); if (t) { t.focus(); t.select(); }
    }

    // ---- Fonts ----
    const dialog = $('font-dialog'), added = [];
    let fontFor = null, tab = 'online', localFonts = null, listNo = 0;
    const STARTERS = ['Pacifico', 'Great Vibes', 'Dancing Script', 'Lobster', 'Sacramento', 'Alex Brush', 'Satisfy', 'Playball', 'Fredoka', 'Baloo 2', 'Chewy', 'Bungee', 'Abril Fatface', 'Playfair Display', 'Alfa Slab One', 'Graduate', 'Montserrat', 'Poppins'];
    function openFonts(item) { fontFor = item || null; showFonts(); dialog.showModal(); }
    const sampleText = () => (fontFor && fontFor.text.split('\n')[0].trim()) || 'Hello Emily 123';
    async function useFont(load) {
        const say = $('font-message'), before = [...say.childNodes];
        say.replaceChildren('Loading the font…');
        try {
            const f = await load();
            dialog.close();
            if (fontFor && itemOf(fontFor.id)) { const id = uid(); assets[id] = { kind: 'font', ...f }; fontFor.asset = id; changed(); showSettings(); } else addText(f);
        } catch (e) { say.replaceChildren(el('span', { class: 'error' }, e.message || 'This font could not be loaded.'), ...before.filter(n => n.className !== 'error')); }
    }
    const seen = new IntersectionObserver(list => { for (const e of list) if (e.isIntersecting) { seen.unobserve(e.target); e.target._show(); } }, { root: $('font-list'), rootMargin: '200px' });
    function fontRow(name, label, choose, sample, weights) {
        const s = el('button', { class: 'sample', onclick: () => choose(weights ? Number(w.value) : undefined) }, sampleText());
        let w = null;
        if (weights && weights.length > 1) w = el('select', { 'aria-label': `Thickness of ${name}` }, ...weights.map(v => el('option', { value: v, selected: v === 400 }, { 100: 'Hairline', 200: 'Extra light', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'Semi bold', 700: 'Bold', 800: 'Extra bold', 900: 'Black' }[v] || v)));
        else if (weights) w = { value: weights[0] };
        const row = el('div', { class: 'font' }, s, el('span', { class: 'label' }, label), el('div', { class: 'pick' }, w instanceof Node ? w : null, el('button', { 'aria-label': `Use ${name}`, onclick: () => choose(weights ? Number(w.value) : undefined) }, 'Use')));
        row._show = () => sample(s);
        return row;
    }
    function showFonts() {
        const me = ++listNo, list = $('font-list'), say = $('font-message'), q = $('font-search').value.trim().toLowerCase(), kind = $('font-kind').value;
        for (const b of dialog.querySelectorAll('[role=tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
        $('font-kind').hidden = tab !== 'online';
        document.querySelector('.font-filter').hidden = tab === 'file' || (tab === 'local' && !localFonts);
        say.replaceChildren(); list.replaceChildren(); list.scrollTop = 0; seen.disconnect();
        let rows = [];
        if (tab === 'online') {
            let fonts = window.EMB_FONTS;
            if (!q && !kind) fonts = [...STARTERS.map(n => fonts.find(f => f.name === n)).filter(Boolean), ...fonts.filter(f => !STARTERS.includes(f.name))];
            fonts = fonts.filter(f => (!kind || f.kind === kind) && f.name.toLowerCase().includes(q));
            say.append(`${fonts.length.toLocaleString()} free fonts from Google Fonts.`);
            rows = fonts.map(f => () => fontRow(f.name, f.name, w => useFont(() => window.EmbFonts.online(f.name, w)), s => {
                const weight = f.weights.includes(400) ? 400 : f.weights[0];
                document.head.append(el('link', { rel: 'stylesheet', href: `https://fonts.googleapis.com/css2?family=${f.name.replace(/ /g, '+')}:wght@${weight}&text=${encodeURIComponent([...new Set(sampleText())].join(''))}&display=swap` }));
                s.style.fontFamily = `"${f.name}", sans-serif`; s.style.fontWeight = weight;
            }, f.weights));
        } else if (tab === 'local') {
            if (!window.queryLocalFonts) say.append('This browser cannot list the fonts on your computer. Open this page in Chrome or Edge on a computer, or add the font file yourself.', el('button', { onclick: () => $('pick-font').click() }, 'Add a font file'));
            else if (!localFonts) say.append('Your browser will ask if this page may see your fonts. They stay on your computer.', el('button', { class: 'primary', onclick: async () => {
                try { localFonts = await window.queryLocalFonts(); if (!localFonts.length) { localFonts = null; throw new Error(); } showFonts(); } catch { say.prepend(el('span', { class: 'error' }, 'The browser did not share any fonts. Allow "Fonts" for this page in the site settings next to the address, then try again.')); }
            } }, 'Show my fonts'));
            else {
                const fonts = localFonts.filter(f => f.fullName.toLowerCase().includes(q));
                say.append(`${fonts.length.toLocaleString()} fonts on this computer.`);
                rows = fonts.map(f => () => fontRow(f.fullName, f.fullName, () => useFont(() => window.EmbFonts.local(f)), async s => {
                    const name = 'local-' + f.postscriptName;
                    document.fonts.add(new FontFace(name, `local("${f.postscriptName}")`));
                    s.style.fontFamily = `"${name}", sans-serif`;
                }));
            }
        } else {
            say.append('Fonts you downloaded: .ttf, .otf, .ttc, .woff, .woff2, or the .zip they came in.', el('button', { onclick: () => $('pick-font').click() }, 'Choose files'));
            rows = added.map((f, i) => () => fontRow(f.name, f.name, () => useFont(async () => f), async s => {
                try { const face = new FontFace('added-' + i, f.data.slice(0)); await face.load(); document.fonts.add(face); s.style.fontFamily = `"added-${i}", sans-serif`; } catch { /* shown in the normal font */ }
            }));
        }
        // Long lists are filled in as you scroll
        let next = 0;
        const more = () => { while (next < rows.length && me === listNo && list.scrollHeight < list.scrollTop + list.clientHeight + 900) for (let k = 0; k < 20 && next < rows.length; k++) { const r = rows[next++](); list.append(r); seen.observe(r); } };
        list.onscroll = more;
        requestAnimationFrame(more);
    }
    async function addFontFiles(files) {
        try {
            const got = await window.EmbFonts.files(files);
            added.unshift(...got);
            if (!dialog.open) { fontFor = current()?.kind === 'text' ? current() : null; dialog.showModal(); }
            tab = 'file'; showFonts();
        } catch (e) { if (dialog.open) $('font-message').append(el('span', { class: 'error' }, e.message)); else toast(e.message); }
    }

    // ---- Files ----
    const b64 = buf => { let s = ''; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
    const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0)).buffer;
    $('save').onclick = () => {
        const a = Object.fromEntries(Object.entries(usedAssets()).map(([k, v]) => [k, v.kind === 'font' ? { ...v, data: b64(v.data) } : v]));
        download(JSON.stringify({ app: 'hub-embroidery', version: 1, state, assets: a }), fileName('.stitch'));
    };
    async function openProject(file) {
        try {
            const d = JSON.parse(await file.text());
            if (d.app !== 'hub-embroidery' || !d.state || !Array.isArray(d.state.items)) throw new Error();
            for (const [k, v] of Object.entries(d.assets)) assets[k] = v.kind === 'font' ? { ...v, data: unb64(v.data) } : v;
            leaveWatch(); state = { ...blank(), ...d.state }; picked = null;
            showAll(); changed(); fit();
        } catch { toast('This is not a project saved from here.'); }
    }
    async function watchFile(file) {
        try {
            const p = window.EmbVp3.read(await file.arrayBuffer());
            if (!p.length) throw new Error('This file has no stitches in it.');
            watching = file.name; stop(); sim.at = 0; sim.p = null;
            loadSim(p); seek(0);
            const s = E.summary(p);
            $('viewing').hidden = false; $('viewing').firstElementChild.textContent = `${file.name}: ${round(s.w)} × ${round(s.h)} mm, ${s.stitches.toLocaleString()} stitches`;
            $('empty').hidden = true; fit(); play();
        } catch (e) { toast(e instanceof RangeError ? 'This .vp3 file is damaged.' : e.message); }
    }
    function leaveWatch() { if (!watching) return; watching = null; stop(); $('viewing').hidden = true; sim.p = null; loadSim(pattern); showItems(); }

    // ---- Wiring ----
    $('hoop').append(...HOOPS.map(h => el('option', { value: h[0] }, h[1])));
    $('hoop').onchange = e => { state.hoop = e.target.value; $('hoop-custom').hidden = state.hoop !== 'custom'; changed({ rebuild: false }); showExport(); fit(); };
    for (const [id, i] of [['hoop-w', 0], ['hoop-h', 1]]) $(id).onchange = e => { const v = parseFloat(e.target.value); if (v) state.custom[i] = clamp(v, 20, 400); e.target.value = state.custom[i]; changed({ rebuild: false }); showExport(); fit(); };
    $('trim-over').onchange = e => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) state.trimOver = clamp(v, 0, 20); e.target.value = state.trimOver; changed(); };
    $('spm').onchange = e => { const v = parseFloat(e.target.value); if (v) state.spm = clamp(v, 100, 1200); e.target.value = state.spm; changed({ rebuild: false }); showExport(); };
    $('fabric').oninput = e => { state.fabric = e.target.value; changed({ soon: true, rebuild: false }); redraw(); };
    $('project-name').onchange = e => { state.name = e.target.value.trim() || 'Untitled'; e.target.value = state.name; changed({ rebuild: false }); };
    $('undo').onclick = () => step(undoList, redoList);
    $('redo').onclick = () => step(redoList, undoList);
    $('new').onclick = () => { if (!state.items.length) return; leaveWatch(); state = { ...blank(), hoop: state.hoop, custom: state.custom, fabric: state.fabric, spm: state.spm }; picked = null; pattern = stats = null; showAll(); changed(); toast('Started a new design. Undo brings the old one back.'); };
    $('open').onclick = () => $('pick-project').click();
    $('add-picture').onclick = () => $('pick-picture').click();
    $('add-text').onclick = () => openFonts(null);
    $('watch').onclick = () => $('pick-vp3').click();
    $('viewing-close').onclick = leaveWatch;
    const picker = (id, fn) => { $(id).onchange = e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) fn(f); }; };
    picker('pick-picture', f => addPicture(f[0])); picker('pick-font', addFontFiles); picker('pick-project', f => openProject(f[0])); picker('pick-vp3', f => watchFile(f[0]));
    $('zoom-in').onclick = () => zoom(1.4); $('zoom-out').onclick = () => zoom(1 / 1.4); $('zoom-fit').onclick = fit;
    $('sim-play').onclick = play;
    $('sim-pos').oninput = e => { stop(); seek(Number(e.target.value)); };
    $('sim-back').onclick = () => { stop(); seek(sim.at - 1); };
    $('sim-next').onclick = () => { stop(); seek(sim.at + 1); };
    $('sim-prev').onclick = () => { const s = [...sim.starts].reverse().find(s => s < sim.at - 1); seek(s ?? 0); };
    $('sim-skip').onclick = () => seek(sim.starts.find(s => s > sim.at) ?? sim.p.length);
    $('show-jumps').onchange = e => { sim.jumps = e.target.checked; redraw(); };
    $('show-holes').onchange = e => { sim.holes = e.target.checked; redraw(); };
    $('font-close').onclick = () => dialog.close();
    for (const b of dialog.querySelectorAll('[role=tab]')) b.onclick = () => { tab = b.dataset.tab; showFonts(); };
    let typing = 0;
    $('font-search').oninput = () => { clearTimeout(typing); typing = setTimeout(showFonts, 150); };
    $('font-kind').onchange = showFonts;

    document.addEventListener('keydown', e => {
        const typingIn = e.target.closest('textarea, select, input:not([type=range]):not([type=checkbox])');
        if (dialog.open) return;
        const mod = e.ctrlKey || e.metaKey;
        if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); $('save').click(); return; }
        if (typingIn) return;
        if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); $(e.shiftKey ? 'redo' : 'undo').click(); }
        else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); $('redo').click(); }
        else if (e.key === ' ' && !e.target.closest('button, input, summary')) { e.preventDefault(); play(); }
        else if ((e.key === 'Delete' || e.key === 'Backspace') && !watching) removePicked();
        else if (e.key === 'Escape') pick(null);
        else if (e.key.startsWith('Arrow') && current() && !e.target.closest('input, button')) {
            e.preventDefault(); const i = current(), d = e.shiftKey ? 5 : 0.5;
            if (e.key === 'ArrowLeft') i.x = round(i.x - d); if (e.key === 'ArrowRight') i.x = round(i.x + d); if (e.key === 'ArrowUp') i.y = round(i.y - d); if (e.key === 'ArrowDown') i.y = round(i.y + d);
            changed({ soon: true }); drawOver();
        }
    });
    const stage = $('stage');
    stage.addEventListener('dragover', e => { e.preventDefault(); stage.classList.add('drop'); });
    stage.addEventListener('dragleave', e => { if (!stage.contains(e.relatedTarget)) stage.classList.remove('drop'); });
    stage.addEventListener('drop', e => {
        e.preventDefault(); stage.classList.remove('drop');
        const f = [...e.dataTransfer.files]; if (!f.length) return;
        const n = f[0].name.toLowerCase();
        if (/\.vp3$/.test(n)) watchFile(f[0]); else if (/\.stitch$/.test(n)) openProject(f[0]); else if (/\.(ttf|otf|ttc|woff2?|zip)$/.test(n)) addFontFiles(f); else addPicture(f[0]);
    });
    window.addEventListener('pagehide', store);
    new ResizeObserver(resize).observe(stage);

    restore().then(() => { loadSim(null); showAll(); if (state.items.length) build(0); });
    window.EmbApp = { get state() { return state; }, get pattern() { return pattern; }, get stats() { return stats; }, get busy() { return busy; } };
})();
