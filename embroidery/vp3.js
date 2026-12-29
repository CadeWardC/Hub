// Husqvarna Viking / Pfaff .vp3 files. The byte layout follows pyembroidery's
// Vp3Writer and Vp3Reader (MIT, see vendor/LICENSES.txt). Input: EmbEngine.assemble().
(function (root) {
    'use strict';
    const STITCH = 0, JUMP = 1, TRIM = 2, COLOR = 3;

    function write(p) {
        let buf = new Uint8Array(1 << 16), n = 0;
        const need = k => { if (n + k > buf.length) { const b = new Uint8Array(Math.max(buf.length * 2, n + k)); b.set(buf); buf = b; } };
        const bytes = (...b) => { need(b.length); for (const v of b) buf[n++] = v & 255; };
        const i16 = v => bytes(v >> 8, v), i32 = v => bytes(v >> 24, v >> 16, v >> 8, v);
        const ascii = s => bytes(...[...s].map(c => c.charCodeAt(0)));
        const s16 = s => { i16(s.length * 2); for (let i = 0; i < s.length; i++) i16(s.charCodeAt(i)); };
        const s8 = s => { const b = new TextEncoder().encode(s); i16(b.length); bytes(...b); };
        // Sizes are only known once the block is written: leave a gap and fill it in
        const open = (...tag) => { bytes(...tag); const at = n; i32(0); return () => { const size = n - at - 4; buf[at] = size >> 24; buf[at + 1] = size >> 16; buf[at + 2] = size >> 8; buf[at + 3] = size; }; };

        // Colour blocks: [first index, end index)
        const blocks = [];
        let from = 0, stitches = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (let i = 0; i < p.length; i++) {
            if (p.cmd[i] === COLOR) { blocks.push([from, i]); from = i; }
            if (p.cmd[i] === STITCH) stitches++;
            x0 = Math.min(x0, p.x[i]); x1 = Math.max(x1, p.x[i]); y0 = Math.min(y0, p.y[i]); y1 = Math.max(y1, p.y[i]);
        }
        blocks.push([from, p.length]);
        if (!stitches) throw new Error('There is nothing to sew.');
        if (blocks.length > 255) throw new Error('Too many colour changes for a .vp3 file.');
        // 1/1000 mm in the headers, y pointing up
        const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, um = v => i32(Math.round(v * 100));
        const maker = 'Produced by     Software Ltd';

        ascii('%vsm%'); bytes(0); s16(maker);
        const endFile = open(0, 2, 0);
        s16('');
        um(x1); um(-y0); um(x0); um(-y1);
        i32(p.length); bytes(0, blocks.length, 12, 0, 1);
        const endDesign = open(0, 3, 0);
        um(cx); um(-cy); bytes(0, 0, 0);
        const hw = (x1 - x0) / 2, hh = (y1 - y0) / 2;
        um(-hw); um(hw); um(-hh); um(hh); um(hw * 2); um(hh * 2);
        s16(''); bytes(0x64, 0x64); i32(4096); i32(0); i32(0); i32(4096);
        ascii('xxPP'); bytes(1, 0); s16(maker);
        i16(blocks.length);

        let x = 0, y = 0;       // the machine starts in the middle of the hoop
        blocks.forEach(([a, b], k) => {
            const endBlock = open(0, 5, 0);
            const endX = p.x[b - 1], endY = p.y[b - 1];
            um(x - cx); um(-(y - cy));
            const { color, name } = p.colors[k], rgb = parseInt(color.slice(1), 16);
            bytes(1, 0, rgb >> 16, rgb >> 8, rgb, 0, 0, 0, 5, 40);
            s8(''); s8(name || color); s8('');
            um(endX - x); um(-(endY - y));
            const endStitches = open(0, 1, 0);
            bytes(0x0A, 0xF6, 0);
            for (let i = a; i < b; i++) {
                if (p.cmd[i] === TRIM) { bytes(0x80, 3); continue; }
                if (p.cmd[i] !== STITCH) continue;      // moves are part of the next stitch
                const dx = p.x[i] - x, dy = p.y[i] - y;
                if (Math.abs(dx) <= 127 && Math.abs(dy) <= 127) bytes(dx, dy);
                else { bytes(0x80, 1); i16(dx); i16(dy); bytes(0x80, 2); }
                x += dx; y += dy;
            }
            endStitches();
            bytes(0);
            endBlock();
        });
        endDesign(); endFile();
        return buf.slice(0, n);
    }

    function read(data) {
        const b = data instanceof Uint8Array ? data : new Uint8Array(data);
        const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
        if (String.fromCharCode(...b.slice(0, 5)) !== '%vsm%') throw new Error('This is not a .vp3 file.');
        let at = 6;
        const skip = () => { at += 2 + v.getUint16(at); };
        const text = () => { const l = v.getUint16(at), s = new TextDecoder().decode(b.slice(at + 2, at + 2 + l)); at += 2 + l; return s; };
        const i32 = () => { at += 4; return v.getInt32(at - 4) / 100; };
        skip(); at += 7; skip(); at += 32;
        const cx = i32(), cy = -i32();
        at += 27; skip(); at += 24; skip();
        const count = v.getUint16(at); at += 2;
        const X = [], Y = [], cmd = [], colors = [];
        let x = 0, y = 0;
        const put = c => { X.push(Math.round(x)); Y.push(Math.round(y)); cmd.push(c); };
        for (let k = 0; k < count; k++) {
            at += 3;
            const end = at + 4 + v.getUint32(at); at += 4;
            const sx = i32() + cx, sy = -i32() + cy;
            if (k) put(COLOR);
            x = sx; y = sy;
            const parts = b[at]; at += 2;
            const color = '#' + [0, 1, 2].map(i => b[at + i].toString(16).padStart(2, '0')).join('');
            at += parts * 6 + 2;
            const code = text(), name = text(), brand = text();
            colors.push({ color, name: [brand, code, name].filter(Boolean).join(' ') });
            at += 15 + 3;
            let cut = true;
            while (at < end - 1) {
                const dx = v.getInt8(at), dy = v.getInt8(at + 1); at += 2;
                if (dx !== -128) { x += dx; y += dy; if (cut) { put(JUMP); cut = false; } put(STITCH); }
                else if (dy === 1) { x += v.getInt16(at); y += v.getInt16(at + 2); at += 6; if (cut || Math.hypot(v.getInt16(at - 6), v.getInt16(at - 4)) > 130) { put(JUMP); cut = false; } put(STITCH); }
                else if (dy === 3) { put(TRIM); cut = true; }
            }
            at = end;
        }
        return { x: Int32Array.from(X), y: Int32Array.from(Y), cmd: Uint8Array.from(cmd), owner: new Int32Array(X.length), colors, length: X.length };
    }

    const api = { write, read };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.EmbVp3 = api;
})(typeof window !== 'undefined' ? window : globalThis);
