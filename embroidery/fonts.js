// Loading fonts: Google Fonts, fonts installed on the computer, and font files.
// A loaded font is { name, data: ArrayBuffer (ttf/otf) }; shape() lays out text with it.
(function () {
    'use strict';
    const BASE = document.currentScript.src;
    const parsed = new Map();

    let decoder = null;
    function woff2() {
        // The decoder is 320 KB: only fetched when a woff2 font shows up
        return decoder ||= new Promise((resolve, reject) => {
            const M = window.Module = { onRuntimeInitialized() { resolve(M); } };       // the decoder reads this global
            const s = document.createElement('script');
            s.src = new URL('vendor/woff2-decompress.js', BASE).href;
            s.onerror = () => { decoder = null; reject(new Error('The font decoder could not be loaded.')); };
            document.head.append(s);
        });
    }

    const tag = b => String.fromCharCode(...new Uint8Array(b, 0, 4));

    // A .ttc holds several fonts that share tables: copy one of them out as a normal font
    function fromCollection(buf, want) {
        const v = new DataView(buf), count = v.getUint32(8), fonts = [];
        for (let i = 0; i < count; i++) {
            const at = v.getUint32(12 + i * 4), n = v.getUint16(at + 4);
            let size = 12 + n * 16;
            const tables = [];
            for (let t = 0; t < n; t++) { const p = at + 12 + t * 16, off = v.getUint32(p + 8), len = v.getUint32(p + 12); tables.push({ p, off, len, to: size }); size += (len + 3) & ~3; }
            const out = new Uint8Array(size), o = new DataView(out.buffer);
            out.set(new Uint8Array(buf, at, 12));
            tables.forEach((t, k) => { out.set(new Uint8Array(buf, t.p, 16), 12 + k * 16); o.setUint32(12 + k * 16 + 8, t.to); out.set(new Uint8Array(buf, t.off, t.len), t.to); });
            fonts.push(out.buffer);
        }
        if (!want) return fonts;
        return fonts.find(f => { try { return nameOf(opentype.parse(f), 'postScriptName') === want; } catch { return false; } }) || fonts[0];
    }

    function nameOf(font, key) {
        const n = font.names, sets = [n, n.windows, n.macintosh, n.unicode];
        for (const s of sets) if (s && s[key]) return s[key].en || Object.values(s[key])[0];
        return '';
    }

    async function normal(buf, want) {
        let kind = tag(buf);
        if (kind === 'wOF2') {
            const M = await woff2(), out = M.decompress(new Uint8Array(buf));
            if (!out) throw new Error('This font file could not be read.');
            buf = new Uint8Array(out).slice().buffer;
            kind = tag(buf);
        }
        if (kind === 'ttcf') buf = fromCollection(buf, want);
        return buf;
    }

    function open(data) {
        let font;
        try { font = opentype.parse(data); } catch { throw new Error('This font file could not be read.'); }
        if (!font || !font.glyphs || !font.glyphs.length) throw new Error('This font has no letters in it.');
        return font;
    }

    async function online(name, weight) {
        const key = `${name.replace(/ /g, '+')}:wght@${weight}`;
        let css;
        try { css = await fetch(`https://fonts.googleapis.com/css2?family=${key}`); } catch { throw new Error('Google Fonts could not be reached. Check your internet connection.'); }
        if (!css.ok) throw new Error(`Google Fonts does not have ${name} any more.`);
        const text = await css.text();
        const blocks = text.split('@font-face').slice(1);
        const block = blocks.find(b => /U\+0000-00FF/i.test(b)) || blocks[blocks.length - 1];
        const url = block && block.match(/url\(([^)]+)\)/);
        if (!url) throw new Error(`${name} could not be loaded.`);
        const file = await fetch(url[1].replace(/["']/g, ''));
        if (!file.ok) throw new Error(`${name} could not be loaded.`);
        const data = await normal(await file.arrayBuffer());
        open(data);
        return { name: weight === 400 ? name : `${name} ${weight}`, data };
    }

    async function local(face) {
        const data = await normal(await (await face.blob()).arrayBuffer(), face.postscriptName);
        open(data);
        return { name: face.fullName, data };
    }

    async function unzip(buf) {
        const v = new DataView(buf), out = [];
        let end = buf.byteLength - 22;
        while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
        if (end < 0) throw new Error('This zip file could not be read.');
        let at = v.getUint32(end + 16, true);
        for (let i = v.getUint16(end + 10, true); i > 0; i--) {
            const method = v.getUint16(at + 10, true), size = v.getUint32(at + 20, true), nl = v.getUint16(at + 28, true), xl = v.getUint16(at + 30, true), cl = v.getUint16(at + 32, true), head = v.getUint32(at + 42, true);
            const name = new TextDecoder().decode(new Uint8Array(buf, at + 46, nl));
            at += 46 + nl + xl + cl;
            if (!/\.(ttf|otf|ttc|woff2?)$/i.test(name) || /(^|\/)(__MACOSX|\._)/.test(name)) continue;
            const from = head + 30 + v.getUint16(head + 26, true) + v.getUint16(head + 28, true);
            const raw = new Blob([new Uint8Array(buf, from, size)]);
            out.push(new File([method === 0 ? raw : await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob()], name.split('/').pop()));
        }
        if (!out.length) throw new Error('There are no fonts in this zip file.');
        return out;
    }

    async function files(list) {
        const out = [];
        for (const f of list) {
            const buf = await f.arrayBuffer();
            if (new DataView(buf).getUint32(0) === 0x504b0304) { out.push(...await files(await unzip(buf))); continue; }
            for (let data of tag(buf) === 'ttcf' ? fromCollection(buf) : [await normal(buf)]) {
                const font = open(data);
                out.push({ name: nameOf(font, 'fullName') || f.name.replace(/\.\w+$/, ''), data });
            }
        }
        return out;
    }

    function get(id, asset) {
        if (!parsed.has(id)) parsed.set(id, open(asset.data));
        return parsed.get(id);
    }

    function flatten(commands) {
        const rings = [];
        let ring = null, p = [0, 0];
        const steps = (...q) => { let l = 0, a = p; for (const b of q) { l += Math.hypot(b[0] - a[0], b[1] - a[1]); a = b; } return Math.max(3, Math.min(28, Math.ceil(Math.sqrt(l) * 4))); };
        for (const c of commands) {
            if (c.type === 'Z') continue;
            const e = [c.x, c.y];
            if (c.type === 'M') rings.push(ring = [e]);
            else if (c.type === 'L') ring.push(e);
            else {
                const a = [c.x1, c.y1], cubic = c.type === 'C', b = cubic ? [c.x2, c.y2] : null, n = cubic ? steps(a, b, e) : steps(a, e);
                for (let i = 1; i <= n; i++) {
                    const t = i / n, u = 1 - t;
                    ring.push([0, 1].map(k => cubic ? u * u * u * p[k] + 3 * u * u * t * a[k] + 3 * u * t * t * b[k] + t * t * t * e[k] : u * u * p[k] + 2 * u * t * a[k] + t * t * e[k]));
                }
            }
            p = e;
        }
        return rings.map(r => { const a = r[0], b = r[r.length - 1]; return r.length > 1 && Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6 ? r.slice(0, -1) : r; });
    }

    // Text as a list of letters, each a list of rings in mm around (0, 0)
    // o: { text, height (of a capital, mm), spacing (mm), line (× height), align, curve (degrees) }
    function shape(font, o) {
        let cap = 0;
        const H = font.charToGlyph('H');
        if (H && H.index) { const b = H.getBoundingBox(); cap = b.y2; }
        cap = cap > 0 ? cap : font.unitsPerEm * 0.7;
        const size = o.height * font.unitsPerEm / cap, missing = new Set(), rows = [];
        for (const line of o.text.split('\n')) {
            const letters = [];
            let k = 0, end = 0;
            font.forEachGlyph(line, 0, 0, size, { kerning: true, features: { liga: !o.spacing, rlig: true, calt: true } }, (glyph, x, y, s) => {
                x += k++ * o.spacing;
                end = x + (glyph.advanceWidth || 0) * s / font.unitsPerEm;
                letters.push({ x, mid: (x + end) / 2, rings: flatten(glyph.getPath(x, y, s, {}, font).commands) });
            });
            for (const ch of line) if (ch.trim() && !font.charToGlyph(ch).index) missing.add(ch);
            rows.push({ letters, width: end });
        }
        const wide = Math.max(0, ...rows.map(r => r.width)), out = [];
        rows.forEach((r, n) => {
            const shift = o.align === 'left' ? -wide / 2 : o.align === 'right' ? wide / 2 - r.width : -r.width / 2, down = n * o.height * o.line * 1.6;
            for (const l of r.letters) {
                let move = p => [p[0] + shift, p[1] + down];
                if (o.curve && wide) {
                    const rad = wide / (o.curve * Math.PI / 180), th = (l.mid + shift) / rad, c = Math.cos(th), s = Math.sin(th);
                    // Each letter keeps its shape and is turned as a whole
                    move = p => { const x = p[0] - l.mid, y = p[1] + down - rad; return [x * c - y * s, x * s + y * c + rad]; };
                }
                if (l.rings.length) out.push(l.rings.map(q => q.map(move)));
            }
        });
        // Centre on what is really there
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const g of out) for (const q of g) for (const p of q) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
        if (!out.length) return { letters: [], w: 0, h: 0, missing: [...missing] };
        const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
        return { letters: out.map(g => g.map(q => q.map(p => [p[0] - cx, p[1] - cy]))), w: x1 - x0, h: y1 - y0, missing: [...missing] };
    }

    window.EmbFonts = { online, local, files, get, shape };
})();
