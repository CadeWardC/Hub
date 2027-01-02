// Vector geometry for LaserEngraving: SVG import, vector fill scanning, and
// splitting a board that is bigger than the laser into laser-sized positions
// with alignment holes. Pure functions: loaded by index.html as
// window.LaserVector and required by the Node tests.
(function (root) {
    'use strict';

    const NUM_RE = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
    const r3 = n => Math.round(n * 1000) / 1000;

    // ---------- Affine matrices, SVG order [a b c d e f] ----------

    const IDENT = [1, 0, 0, 1, 0, 0];
    // m * n: apply n first, then m.
    function mul(m, n) {
        return [
            m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
            m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
            m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]
        ];
    }
    function apply(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }
    function matrixScale(m) { return Math.max(Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3])); }

    function parseTransform(str) {
        let m = IDENT;
        if (!str) return m;
        const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
        let t;
        while ((t = re.exec(str))) {
            const a = (t[2].match(NUM_RE) || []).map(Number);
            let n = IDENT;
            if (t[1] === 'matrix' && a.length === 6) n = a;
            else if (t[1] === 'translate') n = [1, 0, 0, 1, a[0] || 0, a[1] || 0];
            else if (t[1] === 'scale') {
                const sx = a.length ? a[0] : 1;
                n = [sx, 0, 0, a.length > 1 ? a[1] : sx, 0, 0];
            } else if (t[1] === 'rotate') {
                const r = (a[0] || 0) * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
                n = [c, s, -s, c, 0, 0];
                if (a.length >= 3) n = mul(mul([1, 0, 0, 1, a[1], a[2]], n), [1, 0, 0, 1, -a[1], -a[2]]);
            } else if (t[1] === 'skewX') n = [1, 0, Math.tan((a[0] || 0) * Math.PI / 180), 1, 0, 0];
            else if (t[1] === 'skewY') n = [1, Math.tan((a[0] || 0) * Math.PI / 180), 0, 1, 0, 0];
            m = mul(m, n);
        }
        return m;
    }

    // ---------- Path data ----------

    function tokenizePath(d) {
        const out = [];
        const numRe = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y;
        let cur = null;
        for (let i = 0; i < d.length;) {
            const ch = d[i];
            if (/[MmLlHhVvCcSsQqTtAaZz]/.test(ch)) { cur = { cmd: ch, args: [] }; out.push(cur); i++; continue; }
            if (/[\s,]/.test(ch) || !cur) { i++; continue; }
            // Arc flags may be written without separators ("a1 1 0 00 1 1").
            if ((cur.cmd === 'A' || cur.cmd === 'a') && (ch === '0' || ch === '1')) {
                const k = cur.args.length % 7;
                if (k === 3 || k === 4) { cur.args.push(+ch); i++; continue; }
            }
            numRe.lastIndex = i;
            const m = numRe.exec(d);
            if (!m) { i++; continue; }
            cur.args.push(parseFloat(m[0]));
            i = numRe.lastIndex;
        }
        return out;
    }

    // Endpoint arc -> centre parameters (SVG 1.1 appendix F.6.5).
    function arcCenter(x1, y1, rx, ry, phiDeg, fa, fs, x2, y2) {
        rx = Math.abs(rx); ry = Math.abs(ry);
        const phi = phiDeg * Math.PI / 180, cos = Math.cos(phi), sin = Math.sin(phi);
        const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
        const x1p = cos * dx + sin * dy, y1p = -sin * dx + cos * dy;
        const lam = x1p * x1p / (rx * rx) + y1p * y1p / (ry * ry);
        if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; }
        const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
        const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
        let coef = den ? Math.sqrt(Math.max(0, num / den)) : 0;
        if (fa === fs) coef = -coef;
        const cxp = coef * rx * y1p / ry, cyp = -coef * ry * x1p / rx;
        const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
        const t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
        let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
        if (!fs && dt > 0) dt -= 2 * Math.PI;
        else if (fs && dt < 0) dt += 2 * Math.PI;
        return {
            cx: cos * cxp - sin * cyp + (x1 + x2) / 2,
            cy: sin * cxp + cos * cyp + (y1 + y2) / 2,
            rx, ry, cos, sin, t1, dt
        };
    }

    // Path data -> flattened subpaths in the target space of matrix m.
    // Each subpath is { pts: [x0, y0, x1, y1, ...], closed }. tol is in target units.
    function pathToSubpaths(d, m, tol) {
        m = m || IDENT;
        tol = tol || 0.02;
        const subs = [];
        let sub = null;
        let cx = 0, cy = 0, sx = 0, sy = 0;
        let pcx = null, pcy = null, pqx = null, pqy = null;
        const addRaw = (x, y) => {
            const p = sub.pts;
            const n = p.length;
            if (n && Math.abs(p[n - 2] - x) < 1e-9 && Math.abs(p[n - 1] - y) < 1e-9) return;
            p.push(x, y);
        };
        const add = (x, y) => { const q = apply(m, x, y); addRaw(q[0], q[1]); };
        const start = (x, y) => { sub = { pts: [], closed: false }; subs.push(sub); add(x, y); };
        const ensure = () => { if (!sub || sub.closed) start(cx, cy); };
        const cubic = (x0, y0, x1, y1, x2, y2, x3, y3) => {
            const [a0, b0] = apply(m, x0, y0), [a1, b1] = apply(m, x1, y1);
            const [a2, b2] = apply(m, x2, y2), [a3, b3] = apply(m, x3, y3);
            const dd = Math.max(Math.hypot(a0 - 2 * a1 + a2, b0 - 2 * b1 + b2), Math.hypot(a1 - 2 * a2 + a3, b1 - 2 * b2 + b3));
            const n = Math.max(1, Math.min(200, Math.ceil(Math.sqrt(0.75 * dd / tol))));
            for (let i = 1; i <= n; i++) {
                const t = i / n, u = 1 - t;
                addRaw(u * u * u * a0 + 3 * u * u * t * a1 + 3 * u * t * t * a2 + t * t * t * a3,
                    u * u * u * b0 + 3 * u * u * t * b1 + 3 * u * t * t * b2 + t * t * t * b3);
            }
        };
        const quad = (x0, y0, x1, y1, x2, y2) => {
            const [a0, b0] = apply(m, x0, y0), [a1, b1] = apply(m, x1, y1), [a2, b2] = apply(m, x2, y2);
            const dd = Math.hypot(a0 - 2 * a1 + a2, b0 - 2 * b1 + b2);
            const n = Math.max(1, Math.min(200, Math.ceil(Math.sqrt(dd / (4 * tol)))));
            for (let i = 1; i <= n; i++) {
                const t = i / n, u = 1 - t;
                addRaw(u * u * a0 + 2 * u * t * a1 + t * t * a2, u * u * b0 + 2 * u * t * b1 + t * t * b2);
            }
        };
        const arc = (x1, y1, rx, ry, phi, fa, fs, x2, y2) => {
            if (x1 === x2 && y1 === y2) return;
            if (!rx || !ry) { add(x2, y2); return; }
            const a = arcCenter(x1, y1, rx, ry, phi, fa, fs, x2, y2);
            const r = Math.max(a.rx, a.ry) * matrixScale(m);
            const step = r > tol ? 2 * Math.acos(Math.max(-1, 1 - tol / r)) : Math.PI / 2;
            const n = Math.max(1, Math.min(720, Math.ceil(Math.abs(a.dt) / Math.max(step, 1e-3))));
            for (let i = 1; i < n; i++) {
                const t = a.t1 + a.dt * i / n, ct = Math.cos(t), st = Math.sin(t);
                add(a.cx + a.rx * ct * a.cos - a.ry * st * a.sin, a.cy + a.rx * ct * a.sin + a.ry * st * a.cos);
            }
            add(x2, y2);
        };
        const SIZE = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7 };
        for (const { cmd, args } of tokenizePath(d || '')) {
            const C = cmd.toUpperCase(), rel = cmd !== C;
            if (C === 'Z') {
                if (sub && !sub.closed) { sub.closed = true; cx = sx; cy = sy; }
                pcx = pqx = null;
                continue;
            }
            const size = SIZE[C];
            for (let k = 0; k + size <= args.length; k += size) {
                const a = args.slice(k, k + size);
                const ox = rel ? cx : 0, oy = rel ? cy : 0;
                const type = C === 'M' && k > 0 ? 'L' : C;
                if (type === 'M') {
                    cx = a[0] + ox; cy = a[1] + oy; sx = cx; sy = cy;
                    start(cx, cy);
                    pcx = pqx = null;
                    continue;
                }
                ensure();
                if (type === 'L') { cx = a[0] + ox; cy = a[1] + oy; add(cx, cy); pcx = pqx = null; }
                else if (type === 'H') { cx = a[0] + ox; add(cx, cy); pcx = pqx = null; }
                else if (type === 'V') { cy = a[0] + oy; add(cx, cy); pcx = pqx = null; }
                else if (type === 'C') {
                    cubic(cx, cy, a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy, a[4] + ox, a[5] + oy);
                    pcx = a[2] + ox; pcy = a[3] + oy; cx = a[4] + ox; cy = a[5] + oy; pqx = null;
                } else if (type === 'S') {
                    const x1 = pcx === null ? cx : 2 * cx - pcx, y1 = pcx === null ? cy : 2 * cy - pcy;
                    cubic(cx, cy, x1, y1, a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy);
                    pcx = a[0] + ox; pcy = a[1] + oy; cx = a[2] + ox; cy = a[3] + oy; pqx = null;
                } else if (type === 'Q') {
                    quad(cx, cy, a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy);
                    pqx = a[0] + ox; pqy = a[1] + oy; cx = a[2] + ox; cy = a[3] + oy; pcx = null;
                } else if (type === 'T') {
                    const x1 = pqx === null ? cx : 2 * cx - pqx, y1 = pqx === null ? cy : 2 * cy - pqy;
                    quad(cx, cy, x1, y1, a[0] + ox, a[1] + oy);
                    pqx = x1; pqy = y1; cx = a[0] + ox; cy = a[1] + oy; pcx = null;
                } else if (type === 'A') {
                    arc(cx, cy, a[0], a[1], a[2], a[3], a[4], a[5] + ox, a[6] + oy);
                    cx = a[5] + ox; cy = a[6] + oy; pcx = pqx = null;
                }
            }
        }
        return subs.filter(s => s.pts.length >= 4);
    }

    // ---------- SVG documents ----------

    const UNIT_MM = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, px: 25.4 / 96, '': 25.4 / 96 };
    function lengthToMM(str) {
        const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*(mm|cm|in|pt|pc|px)?\s*$/.exec(str || '');
        if (!m) return null;
        return parseFloat(m[1]) * UNIT_MM[m[2] || ''];
    }

    const NAMED = {
        black: '#000000', white: '#ffffff', red: '#ff0000', lime: '#00ff00', green: '#008000', blue: '#0000ff',
        yellow: '#ffff00', cyan: '#00ffff', aqua: '#00ffff', magenta: '#ff00ff', fuchsia: '#ff00ff',
        orange: '#ffa500', purple: '#800080', gray: '#808080', grey: '#808080', brown: '#a52a2a'
    };
    let colorCtx = null;
    // CSS colour -> "#rrggbb", or null for none/transparent.
    function normColor(c) {
        if (c == null) return null;
        c = String(c).trim().toLowerCase();
        if (!c || c === 'none' || c === 'transparent') return null;
        if (c.startsWith('url(')) return '#000000';
        if (c === 'currentcolor') return '#000000';
        let m = /^#([0-9a-f]{3})$/.exec(c);
        if (m) return '#' + m[1].split('').map(h => h + h).join('');
        if (/^#[0-9a-f]{6}$/.test(c)) return c;
        if (/^#[0-9a-f]{8}$/.test(c)) return c.slice(0, 7);
        m = /^rgba?\(\s*([\d.]+)(%?)\s*[, ]\s*([\d.]+)(%?)\s*[, ]\s*([\d.]+)(%?)/.exec(c);
        if (m) {
            const ch = (v, pct) => Math.max(0, Math.min(255, Math.round(pct ? v * 2.55 : +v)));
            return '#' + [ch(m[1], m[2]), ch(m[3], m[4]), ch(m[5], m[6])].map(v => v.toString(16).padStart(2, '0')).join('');
        }
        if (NAMED[c]) return NAMED[c];
        if (typeof document !== 'undefined' && document.createElement) {
            try {
                colorCtx = colorCtx || document.createElement('canvas').getContext('2d');
                colorCtx.fillStyle = '#010203';
                colorCtx.fillStyle = c;
                const v = colorCtx.fillStyle;
                if (v !== '#010203' && /^#[0-9a-f]{6}$/.test(v)) return v;
            } catch (_) { /* fall through */ }
        }
        return '#000000';
    }

    function parseDeclarations(text, into) {
        for (const part of String(text || '').split(';')) {
            const i = part.indexOf(':');
            if (i < 0) continue;
            const k = part.slice(0, i).trim().toLowerCase();
            const v = part.slice(i + 1).replace(/!important/i, '').trim();
            if (k) into[k] = v;
        }
        return into;
    }

    function parseStyleSheets(svg) {
        const rules = [];
        for (const el of svg.getElementsByTagName('style')) {
            const css = (el.textContent || '').replace(/\/\*[\s\S]*?\*\//g, '');
            const re = /([^{}]+)\{([^}]*)\}/g;
            let m;
            while ((m = re.exec(css))) {
                const decl = parseDeclarations(m[2], {});
                for (const sel of m[1].split(',')) {
                    const s = sel.trim();
                    if (/^[.#]?[\w-]+$/.test(s)) rules.push({ sel: s, decl, spec: s[0] === '#' ? 2 : s[0] === '.' ? 1 : 0 });
                }
            }
        }
        return rules.sort((a, b) => a.spec - b.spec);
    }

    const STYLE_KEYS = ['fill', 'stroke', 'fill-rule', 'display', 'visibility', 'stroke-width'];
    const SKIP_TAGS = new Set(['defs', 'clippath', 'mask', 'symbol', 'marker', 'pattern', 'lineargradient',
        'radialgradient', 'title', 'desc', 'metadata', 'style', 'script', 'foreignobject', 'filter']);

    function shapeToPath(tag, el) {
        const n = k => parseFloat(el.getAttribute(k)) || 0;
        if (tag === 'path') return el.getAttribute('d') || '';
        if (tag === 'rect') {
            const x = n('x'), y = n('y'), w = n('width'), h = n('height');
            if (w <= 0 || h <= 0) return '';
            let rx = el.hasAttribute('rx') ? n('rx') : null, ry = el.hasAttribute('ry') ? n('ry') : null;
            if (rx === null) rx = ry || 0;
            if (ry === null) ry = rx;
            rx = Math.min(Math.max(rx, 0), w / 2); ry = Math.min(Math.max(ry, 0), h / 2);
            if (!rx || !ry) return `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
            return `M${x + rx} ${y}H${x + w - rx}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}V${y + h - ry}` +
                `A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}H${x + rx}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}` +
                `V${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`;
        }
        if (tag === 'circle' || tag === 'ellipse') {
            const cx = n('cx'), cy = n('cy');
            const rx = tag === 'circle' ? n('r') : n('rx'), ry = tag === 'circle' ? n('r') : n('ry');
            if (rx <= 0 || ry <= 0) return '';
            return `M${cx + rx} ${cy}A${rx} ${ry} 0 1 1 ${cx - rx} ${cy}A${rx} ${ry} 0 1 1 ${cx + rx} ${cy}Z`;
        }
        if (tag === 'line') return `M${n('x1')} ${n('y1')}L${n('x2')} ${n('y2')}`;
        if (tag === 'polyline' || tag === 'polygon') {
            const v = (el.getAttribute('points') || '').match(NUM_RE) || [];
            if (v.length < 4) return '';
            let d = `M${v[0]} ${v[1]}`;
            for (let i = 2; i + 1 < v.length; i += 2) d += `L${v[i]} ${v[i + 1]}`;
            return tag === 'polygon' ? d + 'Z' : d;
        }
        return '';
    }

    // Parse an <svg> element into colour layers in millimetres.
    // Returns { width, height, box, layers: [{ kind: 'line'|'fill', color, shapes: [{ rule, rings }] }], warnings }.
    // Rings are flat [x0, y0, x1, y1, ...] arrays; closed stroke rings repeat their first point.
    function parseSvgElement(svg, opts) {
        const tol = (opts && opts.tolerance) || 0.02;
        const warnings = new Set();
        const vb = ((svg.getAttribute('viewBox') || '').match(NUM_RE) || []).map(Number);
        let wmm = lengthToMM(svg.getAttribute('width'));
        let hmm = lengthToMM(svg.getAttribute('height'));
        if (/%/.test(svg.getAttribute('width') || '')) wmm = null;
        if (/%/.test(svg.getAttribute('height') || '')) hmm = null;
        let root = IDENT;
        if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
            if (wmm == null && hmm == null) { wmm = vb[2] * UNIT_MM.px; hmm = vb[3] * UNIT_MM.px; }
            else if (wmm == null) wmm = hmm * vb[2] / vb[3];
            else if (hmm == null) hmm = wmm * vb[3] / vb[2];
            root = mul([wmm / vb[2], 0, 0, hmm / vb[3], 0, 0], [1, 0, 0, 1, -vb[0], -vb[1]]);
        } else {
            root = [UNIT_MM.px, 0, 0, UNIT_MM.px, 0, 0];
            if (wmm != null || hmm != null) warnings.add('No viewBox: sizes read as 96 dpi pixels.');
        }
        const rules = parseStyleSheets(svg);
        const layerMap = new Map();
        const layer = (kind, color) => {
            const key = kind + ':' + color;
            if (!layerMap.has(key)) layerMap.set(key, { kind, color, shapes: [] });
            return layerMap.get(key);
        };
        const round = pts => pts.map(r3);

        const walk = (el, m, inherited) => {
            const tag = (el.localName || el.tagName || '').toLowerCase().replace(/^svg:/, '');
            if (SKIP_TAGS.has(tag)) return;
            const style = { ...inherited };
            delete style.display;
            for (const k of STYLE_KEYS) {
                const v = el.getAttribute && el.getAttribute(k);
                if (v != null && v !== 'inherit') style[k] = v;
            }
            const cls = (el.getAttribute && el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
            const id = el.getAttribute && el.getAttribute('id');
            for (const r of rules) {
                if ((r.spec === 0 && r.sel === tag) || (r.spec === 1 && cls.includes(r.sel.slice(1))) || (r.spec === 2 && r.sel.slice(1) === id)) {
                    for (const k of STYLE_KEYS) if (r.decl[k] != null && r.decl[k] !== 'inherit') style[k] = r.decl[k];
                }
            }
            const inline = parseDeclarations(el.getAttribute && el.getAttribute('style'), {});
            for (const k of STYLE_KEYS) if (inline[k] != null && inline[k] !== 'inherit') style[k] = inline[k];
            if (style.display === 'none') return;
            let mm = el === svg ? m : mul(m, parseTransform(el.getAttribute && el.getAttribute('transform')));
            if (tag === 'svg' && el !== svg) {
                mm = mul(mm, [1, 0, 0, 1, parseFloat(el.getAttribute('x')) || 0, parseFloat(el.getAttribute('y')) || 0]);
            }
            if (tag === 'g' || tag === 'svg' || tag === 'a' || tag === 'switch') {
                for (const child of Array.from(el.children || [])) walk(child, mm, style);
                return;
            }
            if (tag === 'text' || tag === 'tspan') { warnings.add('Live text was skipped. Convert text to paths first.'); return; }
            if (tag === 'image') { warnings.add('Embedded pictures were skipped. Import them with the picture button.'); return; }
            if (tag === 'use') { warnings.add('Cloned shapes (<use>) were skipped. Unlink clones first.'); return; }
            const d = shapeToPath(tag, el);
            if (!d || style.visibility === 'hidden') return;
            const subs = pathToSubpaths(d, mm, tol);
            if (!subs.length) return;
            const fill = normColor(style.fill == null ? 'black' : style.fill);
            const stroke = normColor(style.stroke);
            const isOpenLine = tag === 'line' || tag === 'polyline';
            if (fill && !isOpenLine) {
                const rings = subs.filter(s => s.pts.length >= 6).map(s => round(s.pts));
                if (rings.length) layer('fill', fill).shapes.push({ rule: style['fill-rule'] === 'evenodd' ? 'evenodd' : 'nonzero', rings });
            }
            if (stroke) {
                const rings = subs.map(s => {
                    const p = round(s.pts);
                    if (s.closed && (p[0] !== p[p.length - 2] || p[1] !== p[p.length - 1])) p.push(p[0], p[1]);
                    return p;
                });
                layer('line', stroke).shapes.push({ rule: 'nonzero', rings });
            }
        };
        walk(svg, root, {});

        const layers = Array.from(layerMap.values());
        const geo = layersBBox(layers);
        const box = (wmm > 0 && hmm > 0) ? { x: 0, y: 0, w: wmm, h: hmm } : geo;
        return { width: box ? box.w : 0, height: box ? box.h : 0, box, geomBox: geo, layers, warnings: Array.from(warnings) };
    }

    function parseSvgText(text, opts) {
        const read = src => {
            const doc = new DOMParser().parseFromString(src, 'image/svg+xml');
            const svg = doc.documentElement;
            const ok = svg && (svg.localName || '').toLowerCase() === 'svg' && !doc.getElementsByTagName('parsererror').length;
            return ok ? svg : null;
        };
        const svg = read(text) || read(dropRepeatedAttributes(text));
        if (!svg) throw new Error('This file is not a readable SVG.');
        return parseSvgElement(svg, opts);
    }

    // One attribute written twice on an element makes a browser reject the
    // whole file. Keep the first of each, as HTML does. Comments, CDATA and
    // the text between tags are left alone.
    function dropRepeatedAttributes(text) {
        return text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[A-Za-z_](?:[^<>"']|"[^"]*"|'[^']*')*>/g, tag => {
            if (tag[1] === '!') return tag;
            const seen = new Set();
            return tag.replace(/\s+([^\s=<>"'\/]+)\s*=\s*(?:"[^"]*"|'[^']*')/g, (attr, name) => {
                if (seen.has(name)) return '';
                seen.add(name);
                return attr;
            });
        });
    }

    function layersBBox(layers) {
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        for (const l of layers) for (const s of l.shapes) for (const r of s.rings) {
            for (let i = 0; i < r.length; i += 2) {
                if (r[i] < x1) x1 = r[i];
                if (r[i] > x2) x2 = r[i];
                if (r[i + 1] < y1) y1 = r[i + 1];
                if (r[i + 1] > y2) y2 = r[i + 1];
            }
        }
        return x1 === Infinity ? null : { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }

    // ---------- Vector fill ----------

    // Horizontal scan spans for a set of filled shapes. map(x, y) -> [x, y] places
    // the shape coordinates; rows run from y0 at the given interval, sampled at
    // their middle. Each shape keeps its own fill rule; the shapes are unioned.
    // Returns [{ y, spans: [[xa, xb], ...] }] for rows that contain something.
    function scanFill(shapes, map, interval) {
        interval = interval > 0 ? interval : 0.1;
        const edges = [];
        let ymin = Infinity, ymax = -Infinity;
        shapes.forEach((shape, si) => {
            for (const ring of shape.rings) {
                const n = ring.length / 2;
                if (n < 3) continue;
                const pts = [];
                for (let i = 0; i < n; i++) pts.push(map ? map(ring[2 * i], ring[2 * i + 1]) : [ring[2 * i], ring[2 * i + 1]]);
                for (let i = 0; i < n; i++) {
                    const a = pts[i], b = pts[(i + 1) % n];
                    if (a[1] === b[1]) continue;
                    const up = a[1] < b[1];
                    const lo = up ? a : b, hi = up ? b : a;
                    edges.push({ y0: lo[1], y1: hi[1], x0: lo[0], k: (hi[0] - lo[0]) / (hi[1] - lo[1]), dir: up ? 1 : -1, s: si });
                    if (lo[1] < ymin) ymin = lo[1];
                    if (hi[1] > ymax) ymax = hi[1];
                }
            }
        });
        const rows = [];
        if (!edges.length) return rows;
        edges.sort((a, b) => a.y0 - b.y0);
        const count = Math.ceil((ymax - ymin) / interval);
        let next = 0;
        let active = [];
        for (let r = 0; r < count; r++) {
            const y = ymin + (r + 0.5) * interval;
            while (next < edges.length && edges[next].y0 <= y) active.push(edges[next++]);
            active = active.filter(e => e.y1 > y);
            if (!active.length) continue;
            const byShape = new Map();
            for (const e of active) {
                if (e.y0 > y) continue;
                let list = byShape.get(e.s);
                if (!list) byShape.set(e.s, list = []);
                list.push({ x: e.x0 + (y - e.y0) * e.k, dir: e.dir });
            }
            const spans = [];
            for (const [si, list] of byShape) {
                list.sort((a, b) => a.x - b.x);
                if (shapes[si].rule === 'evenodd') {
                    for (let i = 0; i + 1 < list.length; i += 2) spans.push([list[i].x, list[i + 1].x]);
                } else {
                    let w = 0, start = 0;
                    for (const c of list) {
                        const was = w;
                        w += c.dir;
                        if (!was && w) start = c.x;
                        else if (was && !w) spans.push([start, c.x]);
                    }
                }
            }
            if (!spans.length) continue;
            spans.sort((a, b) => a[0] - b[0]);
            const merged = [spans[0].slice()];
            for (let i = 1; i < spans.length; i++) {
                const last = merged[merged.length - 1];
                if (spans[i][0] <= last[1] + 1e-6) last[1] = Math.max(last[1], spans[i][1]);
                else merged.push(spans[i].slice());
            }
            const kept = merged.filter(s => s[1] - s[0] > 1e-4);
            if (kept.length) rows.push({ y, spans: kept });
        }
        return rows;
    }

    function ringLength(r) {
        let d = 0;
        for (let i = 2; i < r.length; i += 2) d += Math.hypot(r[i] - r[i - 2], r[i + 1] - r[i - 1]);
        return d;
    }

    function ringArea(r) {
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        for (let i = 0; i < r.length; i += 2) {
            x1 = Math.min(x1, r[i]); x2 = Math.max(x2, r[i]);
            y1 = Math.min(y1, r[i + 1]); y2 = Math.max(y2, r[i + 1]);
        }
        return (x2 - x1) * (y2 - y1);
    }

    // ---------- G-code moves -> runs ----------

    // Reads the motion lines a generator emitted (machine coordinates) and groups
    // them into runs: a rapid move starts a new run, feed moves extend it.
    // toDesign(mx, my) -> [x, y] converts to board design coordinates.
    // Runs with no powered segment are dropped.
    function movesToRuns(lines, toDesign) {
        const runs = [];
        let x = 0, y = 0, s = 0, f = 1000, on = true, run = null;
        const num = (line, k) => {
            const m = new RegExp(k + '\\s*([-+]?(?:\\d+\\.?\\d*|\\.\\d+))', 'i').exec(line);
            return m ? parseFloat(m[1]) : null;
        };
        for (const raw of lines) {
            const line = String(raw).replace(/;.*$/, '').replace(/\(.*?\)/g, '').trim().toUpperCase();
            if (!line) continue;
            const g = /^G0*([0-3])(?![0-9])/.exec(line);
            const sv = num(line, 'S');
            if (!g) {
                if (/^M0*5\b/.test(line)) on = false;
                else if (/^M0*[34]\b/.test(line)) on = true;
                if (sv !== null) s = sv;
                continue;
            }
            const nx = num(line, 'X'), ny = num(line, 'Y'), nf = num(line, 'F');
            if (sv !== null) s = sv;
            if (nf !== null) f = nf;
            const tx = nx === null ? x : nx, ty = ny === null ? y : ny;
            if (g[1] === '0') {
                run = null;
            } else if (tx !== x || ty !== y) {
                if (!run) { run = { segs: [] }; runs.push(run); }
                const a = toDesign(x, y), b = toDesign(tx, ty);
                run.segs.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1], s: on ? s : 0, f });
            }
            x = tx; y = ty;
        }
        return runs.filter(r => r.segs.some(sg => sg.s > 0));
    }

    // Machine-space box around everything a G-code text burns (moves with the
    // laser on and S above 0), or null. Arcs count as their whole circle.
    function burnBounds(text) {
        let x = 0, y = 0, s = 0, on = false, any = false;
        const b = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
        const add = (px, py) => {
            any = true;
            b.x1 = Math.min(b.x1, px); b.x2 = Math.max(b.x2, px);
            b.y1 = Math.min(b.y1, py); b.y2 = Math.max(b.y2, py);
        };
        for (const raw of text.split('\n')) {
            const line = raw.replace(/;.*$/, '');
            const w = {};
            for (const m of line.matchAll(/([GMXYIJS])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g)) if (!(m[1] in w)) w[m[1]] = parseFloat(m[2]);
            if (w.M === 5) on = false;
            else if (w.M === 3 || w.M === 4) on = true;
            if (w.S !== undefined) s = w.S;
            if (!(w.G >= 0 && w.G <= 3) || (w.X === undefined && w.Y === undefined)) continue;
            const nx = w.X === undefined ? x : w.X, ny = w.Y === undefined ? y : w.Y;
            if (w.G > 0 && on && s > 0) {
                add(x, y); add(nx, ny);
                if (w.G > 1) {
                    const i = w.I || 0, j = w.J || 0, r = Math.hypot(i, j);
                    add(x + i - r, y + j - r); add(x + i + r, y + j + r);
                }
            }
            x = nx; y = ny;
        }
        return any ? b : null;
    }

    // Liang-Barsky clip of a segment to a rectangle. Returns [t0, t1] or null.
    function clipT(x0, y0, x1, y1, r) {
        let t0 = 0, t1 = 1;
        const dx = x1 - x0, dy = y1 - y0;
        const p = [-dx, dx, -dy, dy];
        const q = [x0 - r.x, r.x + r.w - x0, y0 - r.y, r.y + r.h - y0];
        for (let i = 0; i < 4; i++) {
            if (Math.abs(p[i]) < 1e-12) { if (q[i] < -1e-9) return null; continue; }
            const t = q[i] / p[i];
            if (p[i] < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
            else { if (t < t0) return null; if (t < t1) t1 = t; }
        }
        return t1 - t0 > 1e-9 ? [t0, t1] : null;
    }

    const inset = (r, d) => ({ x: r.x + d, y: r.y + d, w: r.w - 2 * d, h: r.h - 2 * d });
    const inRect = (r, x, y) => x >= r.x - 1e-9 && x <= r.x + r.w + 1e-9 && y >= r.y - 1e-9 && y <= r.y + r.h + 1e-9;
    function boxOf(segs, poweredOnly) {
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        for (const s of segs) {
            if (poweredOnly && !(s.s > 0)) continue;
            x1 = Math.min(x1, s.x0, s.x1); x2 = Math.max(x2, s.x0, s.x1);
            y1 = Math.min(y1, s.y0, s.y1); y2 = Math.max(y2, s.y0, s.y1);
        }
        return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }

    // ---------- Board planning ----------

    function unionBox(boxes) {
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        for (const b of boxes) {
            x1 = Math.min(x1, b.x); y1 = Math.min(y1, b.y);
            x2 = Math.max(x2, b.x + b.w); y2 = Math.max(y2, b.y + b.h);
        }
        return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }

    function intersect(a, b) {
        const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
        const w = Math.min(a.x + a.w, b.x + b.w) - x, h = Math.min(a.y + a.h, b.y + b.h) - y;
        return w > 0 && h > 0 ? { x, y, w, h } : null;
    }

    function tileName(col, row, cols, rows) {
        if (cols === 1 && rows === 1) return 'Whole job';
        const v = rows === 1 ? '' : row === 0 ? 'top' : row === rows - 1 ? 'bottom' : `row ${row + 1}`;
        const h = cols === 1 ? '' : col === 0 ? 'left' : col === cols - 1 ? 'right' : `column ${col + 1}`;
        const name = [v, h].filter(Boolean).join(rows > 2 || cols > 2 ? ', ' : '-');
        return name.charAt(0).toUpperCase() + name.slice(1);
    }

    // Splits the design into laser-sized positions and places alignment holes.
    // All rectangles are in board design coordinates (mm, Y down from the
    // board's back-left corner, as drawn on screen).
    //   board {w, h}; laser {w, h}; items [{x, y, w, h}] (part footprints)
    //   marginX/marginY: room kept between a position's work and the laser's
    //   edge (scan run-up); holeD: hole diameter; gap: hole clearance from parts;
    //   edge: hole clearance from the board edge.
    // Returns { design, cols, rows, tiles: [{ n, name, rect, win, alignHoles, cutHoles }], holes, links, warnings }.
    // Build plates laid side by side from the canvas corner until they cover the
    // design. Neighbouring plates overlap only by the margins, so every position
    // burns a full plate. Same result shape as planBoard, without holes.
    function plateGrid(D, laser, mX, mY) {
        const uw = laser.w - 2 * mX, uh = laser.h - 2 * mY;
        if (uw <= 0 || uh <= 0) return null;
        const span = (lo, size, m, u) => {
            const a = Math.floor((lo - m) / u + 1e-6);
            return [a, Math.max(a, Math.ceil((lo + size - m) / u - 1e-6) - 1)];
        };
        const [c0, c1] = span(D.x, D.w, mX, uw), [r0, r1] = span(D.y, D.h, mY, uh);
        return { uw, uh, c0, c1, r0, r1 };
    }

    // Canvas size that holds `cols` x `rows` plates.
    function plateBoard(cols, rows, laser, mX, mY) {
        return { w: cols * (laser.w - 2 * mX) + 2 * mX, h: rows * (laser.h - 2 * mY) + 2 * mY };
    }

    function planPlates(o) {
        const laser = o.laser, items = o.items || [];
        const mX = o.marginX != null ? o.marginX : 5, mY = o.marginY != null ? o.marginY : 1.5;
        const none = w => ({ tiles: [], holes: [], links: [], warnings: [w] });
        if (!items.length) return none('Pick an SVG to tile first.');
        const D = unionBox(items), g = plateGrid(D, laser, mX, mY);
        if (!g) return none('The laser work area is too small.');
        const cols = g.c1 - g.c0 + 1, rows = g.r1 - g.r0 + 1;
        const tiles = [];
        for (let row = 0; row < rows; row++) {
            for (let i = 0; i < cols; i++) {
                const col = row % 2 ? cols - 1 - i : i;
                const x = (g.c0 + col) * g.uw, y = (g.r0 + row) * g.uh;
                tiles.push({ n: tiles.length + 1, col, row, name: tileName(col, row, cols, rows),
                    rect: { x: x + mX, y: y + mY, w: g.uw, h: g.uh }, win: { x, y, w: laser.w, h: laser.h },
                    alignHoles: [], cutHoles: [] });
            }
        }
        return { design: D, cols, rows, tiles, holes: [], links: [], warnings: [], laser, board: o.board, plates: true };
    }

    function planBoard(o) {
        const board = o.board, laser = o.laser, items = o.items || [];
        const mX = o.marginX != null ? o.marginX : 5, mY = o.marginY != null ? o.marginY : 1.5;
        const holeR = (o.holeD || 3) / 2, gap = o.gap != null ? o.gap : 6, edge = o.edge != null ? o.edge : 5;
        const warnings = [];
        if (!items.length) return { tiles: [], holes: [], links: [], warnings: ['Add something to the board first.'] };
        const D = unionBox(items);
        const uw = laser.w - 2 * mX, uh = laser.h - 2 * mY;
        if (uw <= 0 || uh <= 0) return { tiles: [], holes: [], links: [], warnings: ['The laser work area is too small.'] };
        const cols = Math.max(1, Math.ceil(D.w / uw - 1e-9)), rows = Math.max(1, Math.ceil(D.h / uh - 1e-9));
        const tw = D.w / cols, th = D.h / rows;
        const tiles = [];
        for (let r = 0; r < rows; r++) {
            const order = Array.from({ length: cols }, (_, i) => r % 2 ? cols - 1 - i : i);
            for (const c of order) {
                tiles.push({ col: c, row: r, name: tileName(c, r, cols, rows),
                    rect: { x: D.x + c * tw, y: D.y + r * th, w: tw, h: th } });
            }
        }
        tiles.forEach((t, i) => { t.n = i + 1; t.alignHoles = []; t.cutHoles = []; });
        if (D.x < -1e-6 || D.y < -1e-6 || D.x + D.w > board.w + 1e-6 || D.y + D.h > board.h + 1e-6) {
            warnings.push('Part of the design is off the board. Move it onto the board outline.');
        }

        // Window choices per tile: the laser's work area, placed so the tile sits inside with the margins.
        const K = tiles.length === 1 ? 1 : 5;
        const lin = (lo, hi) => K === 1 || hi - lo < 1e-6 ? [(lo + hi) / 2] : Array.from({ length: K }, (_, i) => lo + (hi - lo) * i / (K - 1));
        const options = tiles.map(t => {
            const xs = lin(t.rect.x + t.rect.w + mX - laser.w, t.rect.x - mX);
            const ys = lin(t.rect.y + t.rect.h + mY - laser.h, t.rect.y - mY);
            const out = [];
            for (const x of xs) for (const y of ys) out.push({ x, y, w: laser.w, h: laser.h });
            return out;
        });
        const blocked = items.map(b => inset(b, -(gap + holeR)));
        const inner = { x: edge + holeR, y: edge + holeR, w: board.w - 2 * (edge + holeR), h: board.h - 2 * (edge + holeR) };
        const allowed = (x, y) => inRect(inner, x, y) && !blocked.some(b => x > b.x && x < b.x + b.w && y > b.y && y < b.y + b.h);
        const linkCache = new Map();
        const bestPair = (wa, wb) => {
            const key = [wa.x, wa.y, wb.x, wb.y].map(v => v.toFixed(3)).join(',');
            if (linkCache.has(key)) return linkCache.get(key);
            let res = { d: 0 };
            // Holes stay 10 mm inside both work areas, so a laser placed a little off
            // the planned spot still reaches them.
            let R = intersect(inset(wa, holeR + 10), inset(wb, holeR + 10));
            R = R && intersect(R, inner);
            if (R) {
                const n = 24, pts = [];
                for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) {
                    const x = R.x + R.w * i / n, y = R.y + R.h * j / n;
                    if (allowed(x, y)) pts.push([x, y]);
                }
                if (pts.length >= 2) {
                    const ext = [];
                    for (let a = 0; a < 180; a += 15) {
                        const c = Math.cos(a * Math.PI / 180), s = Math.sin(a * Math.PI / 180);
                        let lo = null, hi = null, lv = Infinity, hv = -Infinity;
                        for (const p of pts) {
                            const v = p[0] * c + p[1] * s;
                            if (v < lv) { lv = v; lo = p; }
                            if (v > hv) { hv = v; hi = p; }
                        }
                        ext.push(lo, hi);
                    }
                    for (let i = 0; i < ext.length; i++) for (let j = i + 1; j < ext.length; j++) {
                        const d = Math.hypot(ext[i][0] - ext[j][0], ext[i][1] - ext[j][1]);
                        if (d > res.d) res = { d, a: ext[i], b: ext[j] };
                    }
                }
            }
            linkCache.set(key, res);
            return res;
        };

        // Choose windows: maximise the shortest hole spacing along the chain (DP).
        const score = (min, sum) => min * 1e4 + sum;
        let dp = options[0].map(() => ({ min: Infinity, sum: 0, prev: -1 }));
        const back = [dp];
        for (let k = 1; k < tiles.length; k++) {
            const next = options[k].map((wb) => {
                let best = { min: -1, sum: -1, prev: 0 };
                options[k - 1].forEach((wa, i) => {
                    const d = bestPair(wa, wb).d;
                    const min = Math.min(dp[i].min, d), sum = dp[i].sum + d;
                    if (score(min === Infinity ? 0 : min, sum) > score(best.min, best.sum)) best = { min, sum, prev: i };
                });
                return best;
            });
            back.push(next);
            dp = next;
        }
        let pick = 0;
        if (tiles.length > 1) dp.forEach((v, i) => { if (score(v.min, v.sum) > score(dp[pick].min, dp[pick].sum)) pick = i; });
        else pick = Math.floor(options[0].length / 2);
        for (let k = tiles.length - 1; k >= 0; k--) {
            tiles[k].win = options[k][pick];
            pick = back[k][pick].prev;
        }

        const holes = [], links = [];
        for (let k = 0; k + 1 < tiles.length; k++) {
            const p = bestPair(tiles[k].win, tiles[k + 1].win);
            const link = { from: k + 1, to: k + 2, dist: p.d, holes: [] };
            if (p.d >= 2 * holeR + 2) {
                for (const [suffix, pt] of [['A', p.a], ['B', p.b]]) {
                    const h = { label: `${k + 1}${suffix}`, x: pt[0], y: pt[1], r: holeR, cutBy: k + 1, alignFor: k + 2 };
                    holes.push(h);
                    link.holes.push(h);
                }
                tiles[k].cutHoles = link.holes;
                tiles[k + 1].alignHoles = link.holes;
                if (p.d < 60) warnings.push(`Holes ${k + 1}A and ${k + 1}B are only ${Math.round(p.d)} mm apart, so the angle of position ${k + 2} is less certain. More spare wood around the design spreads them out.`);
            } else {
                warnings.push(`No free wood for alignment holes between positions ${k + 1} and ${k + 2}. Leave spare wood around the design (at least ${Math.ceil(gap + 2 * holeR + edge)} mm).`);
            }
            links.push(link);
        }
        return { design: D, cols, rows, tiles, holes, links, warnings, laser, board };
    }

    // ---------- Splitting runs between positions ----------

    // Laser-off mm beside a burned line, enough to be at full speed when it starts
    // (at 500 mm/s2, a modest machine): 1 mm up to about 1900 mm/min, 10 at most.
    const runUpLength = speed => Math.max(1, Math.min(10, (speed / 60) ** 2 / 1000));

    // Assigns every run to the position that will burn it. A run that fits
    // inside one position's work area (less the margins) is burned whole by the
    // position holding its middle, so cuts are not split at a seam. Longer runs
    // are clipped to the position rectangles, with a short laser-off run-up.
    // Returns an array (one per tile) of run lists.
    function splitRuns(runs, plan, opts) {
        const mX = opts && opts.marginX != null ? opts.marginX : 5;
        const mY = opts && opts.marginY != null ? opts.marginY : 1.5;
        const leadFor = f => Math.max(0, Math.min(Math.max(1.5, runUpLength(f)), mX - 0.5));
        const tiles = plan.tiles;
        const out = tiles.map(() => []);
        const usable = tiles.map(t => ({ x: t.win.x + mX, y: t.win.y + mY, w: t.win.w - 2 * mX, h: t.win.h - 2 * mY }));
        const safe = tiles.map(t => inset(t.win, 0.2));
        const owner = (x, y) => {
            let best = 0, bd = Infinity;
            tiles.forEach((t, i) => {
                const r = t.rect;
                const dx = Math.max(r.x - x, 0, x - (r.x + r.w)), dy = Math.max(r.y - y, 0, y - (r.y + r.h));
                const d = Math.hypot(dx, dy);
                if (d < bd - 1e-9) { bd = d; best = i; }
            });
            return best;
        };
        // Clip areas: each position's rectangle, grown by 0.5 mm on the sides
        // that are the design's outer edge (seams between positions stay
        // exact). Moves read back from rounded G-code can sit a hair outside
        // the design box; without this an outline lying on the box is lost.
        const EDGE = 0.5;
        const clipRects = tiles.map(t => {
            const r = t.rect;
            const l = t.col === 0 ? EDGE : 0, rt = t.col === plan.cols - 1 ? EDGE : 0;
            const tp = t.row === 0 ? EDGE : 0, b = t.row === plan.rows - 1 ? EDGE : 0;
            return { x: r.x - l, y: r.y - tp, w: r.w + l + rt, h: r.h + tp + b };
        });
        const halfOpen = (t, x, y) => {
            const r = clipRects[t.n - 1];
            const lastCol = t.col === plan.cols - 1, lastRow = t.row === plan.rows - 1;
            return x >= r.x - 1e-9 && (lastCol ? x <= r.x + r.w + 1e-9 : x < r.x + r.w - 1e-9) &&
                y >= r.y - 1e-9 && (lastRow ? y <= r.y + r.h + 1e-9 : y < r.y + r.h - 1e-9);
        };
        const clipTo = (s, r) => {
            const t = clipT(s.x0, s.y0, s.x1, s.y1, r);
            if (!t) return null;
            const dx = s.x1 - s.x0, dy = s.y1 - s.y0;
            return { x0: s.x0 + dx * t[0], y0: s.y0 + dy * t[0], x1: s.x0 + dx * t[1], y1: s.y0 + dy * t[1], s: s.s, f: s.f };
        };
        for (const run of runs) {
            const pb = boxOf(run.segs, true);
            const i = owner(pb.x + pb.w / 2, pb.y + pb.h / 2);
            const u = usable[i];
            if (pb.x >= u.x - 1e-6 && pb.y >= u.y - 1e-6 && pb.x + pb.w <= u.x + u.w + 1e-6 && pb.y + pb.h <= u.y + u.h + 1e-6) {
                const segs = [];
                for (const s of run.segs) {
                    if (s.s > 0) segs.push(s);
                    else { const c = clipTo(s, safe[i]); if (c) segs.push(c); }
                }
                out[i].push({ segs });
                continue;
            }
            tiles.forEach((t, ti) => {
                let cur = null;
                const finish = () => {
                    if (!cur) return;
                    const a = cur.segs[0], b = cur.segs[cur.segs.length - 1], lead = leadFor(a.f);
                    const la = Math.hypot(a.x1 - a.x0, a.y1 - a.y0), lb = Math.hypot(b.x1 - b.x0, b.y1 - b.y0);
                    if (lead > 0 && la > 1e-6) {
                        const c = clipTo({ x0: a.x0 - (a.x1 - a.x0) / la * lead, y0: a.y0 - (a.y1 - a.y0) / la * lead, x1: a.x0, y1: a.y0, s: 0, f: a.f }, safe[ti]);
                        if (c) cur.segs.unshift(c);
                    }
                    if (lead > 0 && lb > 1e-6) {
                        const c = clipTo({ x0: b.x1, y0: b.y1, x1: b.x1 + (b.x1 - b.x0) / lb * lead, y1: b.y1 + (b.y1 - b.y0) / lb * lead, s: 0, f: b.f }, safe[ti]);
                        if (c) cur.segs.push(c);
                    }
                    out[ti].push(cur);
                    cur = null;
                };
                for (const s of run.segs) {
                    if (!(s.s > 0)) continue;
                    const c = clipTo(s, clipRects[ti]);
                    if (!c || !halfOpen(t, (c.x0 + c.x1) / 2, (c.y0 + c.y1) / 2)) { finish(); continue; }
                    const last = cur && cur.segs[cur.segs.length - 1];
                    if (last && Math.abs(last.x1 - c.x0) < 1e-6 && Math.abs(last.y1 - c.y0) < 1e-6) cur.segs.push(c);
                    else { finish(); cur = { segs: [c] }; }
                }
                finish();
            });
        }
        return out;
    }

    // ---------- Alignment points and cut outlines ----------

    // A traced line (cut or score) has a burning move that is not a horizontal
    // scan row. Fills and pictures burn horizontal rows only.
    function isLineRun(run) {
        return run.segs.some(s => s.s > 0 && Math.abs(s.y1 - s.y0) > 1e-9);
    }

    // The cuts of a job: moves burned at the highest power any traced line
    // uses, at a speed such a line uses (red cuts outrank blue scores). Judged
    // by power and speed so a straight piece of a cut, split off at a seam,
    // still counts. Returns a predicate for runs.
    function cutRunTest(allRuns) {
        let top = 0;
        for (const r of allRuns) if (isLineRun(r)) for (const s of r.segs) if (s.s > top) top = s.s;
        const feeds = new Set();
        for (const r of allRuns) if (isLineRun(r)) for (const s of r.segs) if (top > 0 && Math.abs(s.s - top) < 1e-9) feeds.add(s.f);
        return run => top > 0 && run.segs.some(s => Math.abs(s.s - top) < 1e-9 && feeds.has(s.f));
    }

    const powered = run => run.segs.filter(s => s.s > 0);

    // Up to four points to line up position index i (0-based) before it runs:
    // the two places, farthest apart, where an earlier position's cut stopped at
    // this position's seam ("ends"), plus the alignment holes when the plan has
    // them, otherwise one point `back` mm back along each of those cuts (so a
    // twist shows too). `split` is splitRuns' output. Points stay inside the
    // position's work area less the margins.
    function alignPoints(split, plan, i, opts) {
        const tile = plan.tiles[i];
        if (!tile || i === 0) return [];
        const back = opts && opts.back != null ? opts.back : 20;
        // A point needs room for its 1.5 mm cross inside the work area.
        const u = inset(tile.win, 1.5);
        const inside = (x, y) => x >= u.x - 1e-6 && x <= u.x + u.w + 1e-6 && y >= u.y - 1e-6 && y <= u.y + u.h + 1e-6;
        const all = split.flat();
        const isCut = cutRunTest(all);
        const near = (a, b) => Math.abs(a[0] - b[0]) < 1e-3 && Math.abs(a[1] - b[1]) < 1e-3;
        const here = [];
        for (const r of split[i]) {
            const p = powered(r);
            if (p.length) here.push([p[0].x0, p[0].y0], [p[p.length - 1].x1, p[p.length - 1].y1]);
        }
        // Earlier pieces ending where a piece of this position starts or ends.
        const found = [];
        for (let k = 0; k < i; k++) {
            for (const r of split[k]) {
                const p = powered(r);
                if (!p.length) continue;
                const cut = isCut(r);
                for (const atEnd of [true, false]) {
                    const pt = atEnd ? [p[p.length - 1].x1, p[p.length - 1].y1] : [p[0].x0, p[0].y0];
                    if (!inside(pt[0], pt[1]) || !here.some(h => near(h, pt))) continue;
                    // Points back along this earlier piece, away from the seam.
                    const segs = atEnd ? p.slice().reverse().map(s => ({ x0: s.x1, y0: s.y1, x1: s.x0, y1: s.y0 })) : p;
                    const walk = dist => {
                        let left = dist, bx = pt[0], by = pt[1];
                        for (const s of segs) {
                            const len = Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
                            if (len < 1e-9) continue;
                            const t = Math.min(1, left / len);
                            const nx = s.x0 + (s.x1 - s.x0) * t, ny = s.y0 + (s.y1 - s.y0) * t;
                            if (!inside(nx, ny)) break;
                            bx = nx; by = ny; left -= len * t;
                            if (left <= 1e-9) break;
                        }
                        return { x: bx, y: by, d: Math.hypot(bx - pt[0], by - pt[1]) };
                    };
                    const b1 = walk(back), b2 = walk(2 * back);
                    const backs = [];
                    if (b1.d >= 3) backs.push(b1);
                    if (b2.d >= b1.d + 3) backs.push(b2);
                    found.push({ x: pt[0], y: pt[1], cut, from: k + 1, backs });
                }
            }
        }
        const pool = found.some(f => f.cut) ? found.filter(f => f.cut) : found;
        let pair = pool.slice(0, 1);
        let best = -1;
        for (let a = 0; a < pool.length; a++) {
            for (let b = a + 1; b < pool.length; b++) {
                const d = Math.hypot(pool[a].x - pool[b].x, pool[a].y - pool[b].y);
                if (d > best) { best = d; pair = [pool[a], pool[b]]; }
            }
        }
        // Four points: the ends, then the holes, then points back along the
        // cuts (nearest first) to make up the number.
        // With only one cut end, the point back along it comes next so the
        // first two points are always on the cut.
        const want = 4;
        const pts = pair.map(f => ({ x: f.x, y: f.y, what: `end of the ${f.cut ? 'cut' : 'line'} from position ${f.from}`, kind: 'end' }));
        const backs = [];
        for (let level = 0; level < 2; level++) {
            for (const f of pair) {
                const b = f.backs[level];
                if (b) backs.push({ x: b.x, y: b.y, what: `${fmtNum(b.d)} mm back along the ${f.cut ? 'cut' : 'line'} that ends at the seam`, kind: 'back' });
            }
        }
        while (pts.length < 2 && backs.length) pts.push(backs.shift());
        for (const h of tile.alignHoles) if (pts.length < want) pts.push({ x: h.x, y: h.y, what: `centre of hole ${h.label}`, kind: 'hole' });
        while (pts.length < want && backs.length) pts.push(backs.shift());
        return pts.map((p, k) => ({ x: p.x, y: p.y, kind: p.kind, label: `${k + 1}: ${p.what}` }));
    }

    // The outermost points of what one position burns (`mine`, its runs): four
    // (fewer only for tiny work), spread as far apart as possible, so a rectangle gives its corners.
    // Ordered around the work from the front-left one.
    function endPoints(mine) {
        const pts = [];
        for (const r of mine) for (const s of powered(r)) pts.push([s.x0, s.y0], [s.x1, s.y1]);
        if (!pts.length) return [];
        // Farthest burned point in each of 16 directions.
        const cand = [];
        for (let k = 0; k < 16; k++) {
            const c = Math.cos(k * Math.PI / 8 + Math.PI / 4), s = Math.sin(k * Math.PI / 8 + Math.PI / 4);
            let best = pts[0], bv = -Infinity;
            for (const p of pts) { const v = p[0] * c + p[1] * s; if (v > bv + 1e-6) { bv = v; best = p; } }
            cand.push(best);
        }
        const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
        let out = [cand[0]], far = 0;
        for (const a of cand) for (const b of cand) if (dist(a, b) > far) { far = dist(a, b); out = [a, b]; }
        const spread = from => {
            while (out.length < 4) {
                let next = null, gap = 1;
                for (const p of from) {
                    const d = Math.min(...out.map(q => dist(p, q)));
                    if (d > gap + 1e-6) { gap = d; next = p; }
                }
                if (!next) break;
                out.push(next);
            }
        };
        spread(cand);
        // An L or a single line has fewer than four ends: fill up with the
        // points along the burned lines that are farthest from the others.
        if (out.length < 4) {
            const along = [];
            for (const r of mine) for (const s of powered(r)) {
                for (let k = 0; k <= 12; k++) along.push([s.x0 + (s.x1 - s.x0) * k / 12, s.y0 + (s.y1 - s.y0) * k / 12]);
            }
            spread(along);
        }
        const cx = out.reduce((t, p) => t + p[0], 0) / out.length, cy = out.reduce((t, p) => t + p[1], 0) / out.length;
        // Angle from the front-left diagonal (Y is down), going round the work.
        const turn = p => { const a = Math.atan2(p[1] - cy, p[0] - cx) - 3 * Math.PI / 4 + 0.7; return (a + 4 * Math.PI) % (2 * Math.PI); };
        out.sort((a, b) => turn(a) - turn(b));
        return out.map((p, k) => {
            const side = `${p[1] > cy + 1e-6 ? 'front' : p[1] < cy - 1e-6 ? 'back' : ''} ${p[0] < cx - 1e-6 ? 'left' : p[0] > cx + 1e-6 ? 'right' : ''}`.trim();
            return { x: p[0], y: p[1], kind: 'corner', label: `${k + 1}: ${side ? side + ' end' : 'end'} of this position's work` };
        });
    }

    // Straight stretches of a traced run as [x0, y0, x1, y1]: moves that follow
    // on from each other and stay within 0.1 mm of one line. An outline may start
    // halfway along an edge, so a closed run is read past its start.
    function straightParts(run) {
        const segs = powered(run), n = segs.length, out = [];
        if (!n) return out;
        const joins = (a, b) => Math.hypot(a.x1 - b.x0, a.y1 - b.y0) < 1e-3;
        const list = n > 1 && joins(segs[n - 1], segs[0]) ? segs.concat(segs) : segs;
        for (let a = 0; a < n;) {
            const s = list[a], mids = [];
            let b = a;
            while (b + 1 < list.length && b + 1 - a < n && joins(list[b], list[b + 1])) {
                const e = list[b + 1], dx = e.x1 - s.x0, dy = e.y1 - s.y0, len = Math.hypot(dx, dy);
                mids.push([e.x0, e.y0]);
                let past = 0;
                if (len < 1e-6 || !mids.every(([x, y]) => {
                    const along = ((x - s.x0) * dx + (y - s.y0) * dy) / len, off = Math.abs((x - s.x0) * dy - (y - s.y0) * dx) / len;
                    const ok = off <= 0.1 && along >= past - 1e-3 && along <= len + 1e-3;
                    past = along;
                    return ok;
                })) break;
                b++;
            }
            out.push([s.x0, s.y0, list[b].x1, list[b].y1]);
            a = b + 1;
        }
        return out;
    }

    // The straight cut edge to line position index i up on, as
    // { x0, y0, x1, y1, seam, overlap }, or null: the longest one. From the second position
    // on, one that carries on an earlier position's cut wins (seam), and it starts
    // a little back on that cut, as far as this position reaches (overlap).
    function straightEdge(split, plan, i) {
        const isCut = cutRunTest(split.flat());
        const edges = runs => runs.filter(isCut).flatMap(straightParts);
        const len = e => Math.hypot(e[2] - e[0], e[3] - e[1]);
        const mine = edges(split[i]).filter(e => len(e) >= 10).sort((a, b) => len(b) - len(a));
        if (!mine.length) return null;
        const u = inset(plan.tiles[i].win, 1.5);
        const before = edges(split.slice(0, i).flat());
        for (const e of mine) {
            if (len(e) < 30) break;
            for (const [x0, y0, x1, y1] of [e, [e[2], e[3], e[0], e[1]]]) {
                const L = len(e), dx = (x1 - x0) / L, dy = (y1 - y0) / L;
                for (const p of before) for (const [nx, ny, fx, fy] of [p, [p[2], p[3], p[0], p[1]]]) {
                    if (Math.hypot(nx - x0, ny - y0) > 1e-2) continue;
                    // How far that cut runs straight back from here.
                    let back = (x0 - fx) * dx + (y0 - fy) * dy;
                    if (back < 1 || Math.abs((fx - x0) * dy - (fy - y0) * dx) > 0.1) continue;
                    if (dx > 1e-9) back = Math.min(back, (x0 - u.x) / dx);
                    if (dx < -1e-9) back = Math.min(back, (x0 - u.x - u.w) / dx);
                    if (dy > 1e-9) back = Math.min(back, (y0 - u.y) / dy);
                    if (dy < -1e-9) back = Math.min(back, (y0 - u.y - u.h) / dy);
                    back = Math.max(0, back);
                    return { x0: x0 - dx * back, y0: y0 - dy * back, x1, y1, seam: true, overlap: { x0: x0 - dx * back, y0: y0 - dy * back, x1: x0, y1: y0, length: back } };
                }
            }
        }
        const [x0, y0, x1, y1] = mine[0];
        return { x0, y0, x1, y1, seam: false };
    }

    const fmtNum = v => String(Math.round(v * 10) / 10);

    // ---------- Position -> machine coordinates ----------

    // Design point -> laser coordinates for a position: X from the work area's
    // left edge, Y up from its front edge (G-code convention, origin front-left).
    function toMachine(tile, laser, x, y) {
        return [x - tile.win.x, laser.h - (y - tile.win.y)];
    }

    // Rotation + shift that moves the expected hole spots onto where the holes
    // were measured. Returns { map(x, y), angle (degrees), spacingError (mm) }.
    function correction(expA, expB, measA, measB) {
        const ea = Math.atan2(expB[1] - expA[1], expB[0] - expA[0]);
        const ma = Math.atan2(measB[1] - measA[1], measB[0] - measA[0]);
        const th = ma - ea, c = Math.cos(th), s = Math.sin(th);
        return {
            angle: th * 180 / Math.PI,
            spacingError: Math.hypot(measB[0] - measA[0], measB[1] - measA[1]) - Math.hypot(expB[0] - expA[0], expB[1] - expA[1]),
            map: (x, y) => {
                const dx = x - expA[0], dy = y - expA[1];
                return [measA[0] + c * dx - s * dy, measA[1] + s * dx + c * dy];
            }
        };
    }

    function circlePoints(cx, cy, r, n) {
        const pts = [];
        for (let i = 0; i <= n; i++) {
            const a = i / n * 2 * Math.PI;
            pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
        }
        return pts;
    }

    const api = {
        parseTransform, pathToSubpaths, parseSvgElement, parseSvgText, dropRepeatedAttributes, burnBounds, normColor, lengthToMM,
        scanFill, ringLength, ringArea, layersBBox, movesToRuns, clipT, planBoard, planPlates, plateGrid, plateBoard, endPoints, splitRuns, runUpLength,
        toMachine, correction, circlePoints, unionBox, isLineRun, cutRunTest, alignPoints, straightEdge
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    root.LaserVector = api;
})(typeof window !== 'undefined' ? window : globalThis);
