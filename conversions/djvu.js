/* ============================================================
   djvu.js — a small DjVu writer for the Conversions app.
   Encodes RGBA pixels as a DjVu "photo" page (IW44 wavelet
   background in BG44 chunks) and bundles pages into one
   multi-page document (FORM:DJVM with a BZZ-packed DIRM).
   The bitstream follows the DjVu v3 format: ZP adaptive binary
   coder, IW44 colour wavelet codec, BZZ (block sort) for the
   page directory. Runs in the browser and under Node.
   ============================================================ */
(function (root) {
    'use strict';

    // ---------- ZP coder: probability/adaptation table ----------
    const ZP_P = new Uint16Array([
        0x8000, 0x8000, 0x8000, 0x6bbd, 0x6bbd, 0x5d45, 0x5d45, 0x51b9, 0x51b9, 0x4813, 0x4813, 0x3fd5,
        0x3fd5, 0x38b1, 0x38b1, 0x3275, 0x3275, 0x2cfd, 0x2cfd, 0x2825, 0x2825, 0x23ab, 0x23ab, 0x1f87,
        0x1f87, 0x1bbb, 0x1bbb, 0x1845, 0x1845, 0x1523, 0x1523, 0x1253, 0x1253, 0xfcf, 0xfcf, 0xd95, 0xd95,
        0xb9d, 0xb9d, 0x9e3, 0x9e3, 0x861, 0x861, 0x711, 0x711, 0x5f1, 0x5f1, 0x4f9, 0x4f9, 0x425, 0x425,
        0x371, 0x371, 0x2d9, 0x2d9, 0x259, 0x259, 0x1ed, 0x1ed, 0x193, 0x193, 0x149, 0x149, 0x10b, 0x10b,
        0xd5, 0xd5, 0xa5, 0xa5, 0x7b, 0x7b, 0x57, 0x57, 0x3b, 0x3b, 0x23, 0x23, 0x13, 0x13, 0x7, 0x7, 0x1,
        0x1, 0x5695, 0x24ee, 0x8000, 0xd30, 0x481a, 0x481, 0x3579, 0x17a, 0x24ef, 0x7b, 0x1978, 0x28,
        0x10ca, 0xd, 0xb5d, 0x34, 0x78a, 0xa0, 0x50f, 0x117, 0x358, 0x1ea, 0x234, 0x144, 0x173, 0x234, 0xf5,
        0x353, 0xa1, 0x5c5, 0x11a, 0x3cf, 0x1aa, 0x285, 0x286, 0x1ab, 0x3d3, 0x11a, 0x5c5, 0xba, 0x8ad,
        0x7a, 0xccc, 0x1eb, 0x1302, 0x2e6, 0x1b81, 0x45e, 0x24ef, 0x690, 0x2865, 0x9de, 0x3987, 0xdc8,
        0x2c99, 0x10ca, 0x3b5f, 0xb5d, 0x5695, 0x78a, 0x8000, 0x50f, 0x24ee, 0x358, 0xd30, 0x234, 0x481,
        0x173, 0x17a, 0xf5, 0x7b, 0xa1, 0x28, 0x11a, 0xd, 0x1aa, 0x34, 0x286, 0xa0, 0x3d3, 0x117, 0x5c5,
        0x1ea, 0x8ad, 0x144, 0xccc, 0x234, 0x1302, 0x353, 0x1b81, 0x5c5, 0x24ef, 0x3cf, 0x2b74, 0x285,
        0x201d, 0x1ab, 0x1715, 0x11a, 0xfb7, 0xba, 0xa67, 0x1eb, 0x6e7, 0x2e6, 0x496, 0x45e, 0x30d, 0x690,
        0x206, 0x9de, 0x155, 0xdc8, 0xe1, 0x2b74, 0x94, 0x201d, 0x188, 0x1715, 0x252, 0xfb7, 0x383, 0xa67,
        0x547, 0x6e7, 0x7e2, 0x496, 0xbc0, 0x30d, 0x1178, 0x206, 0x19da, 0x155, 0x24ef, 0xe1, 0x320e, 0x94,
        0x432a, 0x188, 0x447d, 0x252, 0x5ece, 0x383, 0x8000, 0x547, 0x481a, 0x7e2, 0x3579, 0xbc0, 0x24ef,
        0x1178, 0x1978, 0x19da, 0x2865, 0x24ef, 0x3987, 0x320e, 0x2c99, 0x432a, 0x3b5f, 0x447d, 0x5695,
        0x5ece, 0x8000, 0x8000, 0x5695, 0x481a, 0x481a
    ]);
    const ZP_M = new Uint16Array([
        0x0, 0x0, 0x0, 0x10a5, 0x10a5, 0x1f28, 0x1f28, 0x2bd3, 0x2bd3, 0x36e3, 0x36e3, 0x408c, 0x408c,
        0x48fd, 0x48fd, 0x505d, 0x505d, 0x56d0, 0x56d0, 0x5c71, 0x5c71, 0x615b, 0x615b, 0x65a5, 0x65a5,
        0x6962, 0x6962, 0x6ca2, 0x6ca2, 0x6f74, 0x6f74, 0x71e6, 0x71e6, 0x7404, 0x7404, 0x75d6, 0x75d6,
        0x7768, 0x7768, 0x78c2, 0x78c2, 0x79ea, 0x79ea, 0x7ae7, 0x7ae7, 0x7bbe, 0x7bbe, 0x7c75, 0x7c75,
        0x7d0f, 0x7d0f, 0x7d91, 0x7d91, 0x7dfe, 0x7dfe, 0x7e5a, 0x7e5a, 0x7ea6, 0x7ea6, 0x7ee6, 0x7ee6,
        0x7f1a, 0x7f1a, 0x7f45, 0x7f45, 0x7f6b, 0x7f6b, 0x7f8d, 0x7f8d, 0x7faa, 0x7faa, 0x7fc3, 0x7fc3,
        0x7fd7, 0x7fd7, 0x7fe7, 0x7fe7, 0x7ff2, 0x7ff2, 0x7ffa, 0x7ffa, 0x7fff, 0x7fff, 0x0, 0x0, 0x0, 0x0,
        0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0,
        0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0,
        0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0,
        0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0,
        0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0,
        0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0,
        0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0,
        0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0, 0x0,
        0x0, 0x0, 0x0, 0x0
    ]);
    const ZP_UP = new Uint8Array([
        84, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
        29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53,
        54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78,
        79, 80, 81, 82, 81, 82, 9, 86, 5, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 82, 99, 76, 101, 70, 103,
        66, 105, 106, 107, 66, 109, 60, 111, 56, 69, 114, 65, 116, 61, 118, 57, 120, 53, 122, 49, 124, 43,
        72, 39, 60, 33, 56, 29, 52, 23, 48, 23, 42, 137, 38, 21, 140, 15, 142, 9, 144, 141, 146, 147, 148,
        149, 150, 151, 152, 153, 154, 155, 70, 157, 66, 81, 62, 75, 58, 69, 54, 65, 50, 167, 44, 65, 40, 59,
        34, 55, 30, 175, 24, 177, 178, 179, 180, 181, 182, 183, 184, 69, 186, 59, 188, 55, 190, 51, 192, 47,
        194, 41, 196, 37, 198, 199, 72, 201, 62, 203, 58, 205, 54, 207, 50, 209, 46, 211, 40, 213, 36, 215,
        30, 217, 26, 219, 20, 71, 14, 61, 14, 57, 8, 53, 228, 49, 230, 45, 232, 39, 234, 35, 138, 29, 24,
        25, 240, 19, 22, 13, 16, 13, 10, 7, 244, 249, 10, 89, 230
    ]);
    const ZP_DN = new Uint8Array([
        145, 4, 3, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
        25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49,
        50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74,
        75, 76, 77, 78, 79, 80, 85, 226, 6, 176, 143, 138, 141, 112, 135, 104, 133, 100, 129, 98, 127, 72,
        125, 102, 123, 60, 121, 110, 119, 108, 117, 54, 115, 48, 113, 134, 59, 132, 55, 130, 51, 128, 47,
        126, 41, 62, 37, 66, 31, 54, 25, 50, 131, 46, 17, 40, 15, 136, 7, 32, 139, 172, 9, 170, 85, 168,
        248, 166, 247, 164, 197, 162, 95, 160, 173, 158, 165, 156, 161, 60, 159, 56, 71, 52, 163, 48, 59,
        42, 171, 38, 169, 32, 53, 26, 47, 174, 193, 18, 191, 222, 189, 218, 187, 216, 185, 214, 61, 212, 53,
        210, 49, 208, 45, 206, 39, 204, 195, 202, 31, 200, 243, 64, 239, 56, 237, 52, 235, 48, 233, 44, 231,
        38, 229, 34, 227, 28, 225, 22, 223, 16, 221, 220, 63, 8, 55, 224, 51, 2, 47, 87, 43, 246, 37, 244,
        33, 238, 27, 236, 21, 16, 15, 8, 241, 242, 7, 10, 245, 2, 1, 83, 250, 2, 143, 246
    ]);

    class ByteSink {
        constructor() { this.buf = new Uint8Array(4096); this.len = 0; }
        push(b) {
            if (this.len === this.buf.length) {
                const next = new Uint8Array(this.buf.length * 2);
                next.set(this.buf);
                this.buf = next;
            }
            this.buf[this.len++] = b;
        }
        bytes() { return this.buf.slice(0, this.len); }
    }

    class ZPEncoder {
        constructor() {
            this.out = new ByteSink();
            this.a = 0;
            this.scount = 0;
            this.byte = 0;
            this.delay = 25;
            this.subend = 0;
            this.buffer = 0xffffff;
            this.nrun = 0;
        }

        outbit(bit) {
            if (this.delay > 0) {
                if (this.delay < 0xff) this.delay--;
                return;
            }
            this.byte = ((this.byte << 1) | bit) & 0xff;
            if (++this.scount === 8) {
                this.out.push(this.byte);
                this.scount = 0;
                this.byte = 0;
            }
        }

        zemit(b) {
            this.buffer = ((this.buffer << 1) + b) >>> 0;
            b = this.buffer >>> 24;
            this.buffer &= 0xffffff;
            if (b === 1) {
                this.outbit(1);
                while (this.nrun-- > 0) this.outbit(0);
                this.nrun = 0;
            } else if (b === 0xff) {
                this.outbit(0);
                while (this.nrun-- > 0) this.outbit(1);
                this.nrun = 0;
            } else {
                this.nrun++;
            }
        }

        shift() {
            this.zemit(1 - (this.subend >>> 15));
            this.subend = (this.subend << 1) & 0xffff;
            this.a = (this.a << 1) & 0xffff;
        }

        lps(z) {
            z = 0x10000 - z;
            this.subend += z;
            this.a += z;
            while (this.a >= 0x8000) this.shift();
        }

        mps(z) {
            this.a = z;
            if (this.a >= 0x8000) this.shift();
        }

        // Adaptive bit: ctx[i] holds the context state.
        encode(bit, ctx, i) {
            const state = ctx[i];
            let z = this.a + ZP_P[state];
            if (bit !== (state & 1)) {
                const d = 0x6000 + ((z + this.a) >> 2);
                if (z > d) z = d;
                ctx[i] = ZP_DN[state];
                this.lps(z);
            } else if (z >= 0x8000) {
                const d = 0x6000 + ((z + this.a) >> 2);
                if (z > d) z = d;
                if (this.a >= ZP_M[state]) ctx[i] = ZP_UP[state];
                this.mps(z);
            } else {
                this.a = z;
            }
        }

        // Pass-through bit (no context).
        encodeRaw(bit) {
            const z = 0x8000 + (this.a >> 1);
            if (bit) this.lps(z); else this.mps(z);
        }

        // Fixed-probability bit used by IW44 for signs and low mantissa bits.
        encodeIW(bit) {
            const z = 0x8000 + ((this.a * 3) >> 3);
            if (bit) this.lps(z); else this.mps(z);
        }

        finish() {
            if (this.subend > 0x8000) this.subend = 0x10000;
            else if (this.subend > 0) this.subend = 0x8000;
            while (this.buffer !== 0xffffff || this.subend) {
                this.zemit(1 - (this.subend >>> 15));
                this.subend = (this.subend << 1) & 0xffff;
            }
            this.outbit(1);
            while (this.nrun-- > 0) this.outbit(0);
            this.nrun = 0;
            while (this.scount > 0) this.outbit(1);
            this.delay = 0xff;
            return this.out.bytes();
        }
    }

    // ---------- IW44: forward wavelet transform ----------
    function filterFv(d, w, h, rowsize, scale) {
        const s = scale * rowsize;
        const s3 = s * 3;
        h = (((h - 1) / scale) | 0) + 1;
        let y = 1;
        let p = s;
        while (y - 3 < h) {
            // 1 - Delta
            {
                let q = p;
                const e = q + w;
                if (y >= 3 && y + 3 < h) {
                    for (; q < e; q += scale) {
                        const a = d[q - s] + d[q + s];
                        const b = d[q - s3] + d[q + s3];
                        d[q] -= ((a << 3) + a - b + 8) >> 4;
                    }
                } else if (y < h) {
                    let q1 = (y + 1 < h) ? q + s : q - s;
                    for (; q < e; q += scale, q1 += scale) {
                        const a = d[q - s] + d[q1];
                        d[q] -= (a + 1) >> 1;
                    }
                }
            }
            // 2 - Update
            {
                let q = p - s3;
                const e = q + w;
                if (y >= 6 && y < h) {
                    for (; q < e; q += scale) {
                        const a = d[q - s] + d[q + s];
                        const b = d[q - s3] + d[q + s3];
                        d[q] += ((a << 3) + a - b + 16) >> 5;
                    }
                } else if (y >= 3) {
                    const has1 = y - 2 < h;
                    const has3 = y < h;
                    for (; q < e; q += scale) {
                        let a = has1 ? d[q + s] : 0;
                        let b = has3 ? d[q + s3] : 0;
                        if (y >= 4) a += d[q - s];
                        if (y >= 6) b += d[q - s3];
                        d[q] += ((a << 3) + a - b + 16) >> 5;
                    }
                }
            }
            y += 2;
            p += s + s;
        }
    }

    function filterFh(d, w, h, rowsize, scale) {
        const s = scale;
        const s3 = s * 3;
        const step = rowsize * scale;
        for (let y = 0, p = 0; y < h; y += scale, p += step) {
            let q = p + s;
            const e = p + w;
            let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
            let b0 = 0, b1 = 0, b2 = 0, b3 = 0;
            if (q < e) {
                a1 = a2 = a3 = d[q - s];
                if (q + s < e) a2 = d[q + s];
                if (q + s3 < e) a3 = d[q + s3];
                b3 = d[q] - ((a1 + a2 + 1) >> 1);
                d[q] = b3;
                q += s + s;
            }
            while (q + s3 < e) {
                a0 = a1; a1 = a2; a2 = a3; a3 = d[q + s3];
                b0 = b1; b1 = b2; b2 = b3;
                b3 = d[q] - ((((a1 + a2) << 3) + (a1 + a2) - a0 - a3 + 8) >> 4);
                d[q] = b3;
                d[q - s3] += (((b1 + b2) << 3) + (b1 + b2) - b0 - b3 + 16) >> 5;
                q += s + s;
            }
            while (q < e) {
                a1 = a2; a2 = a3;
                b0 = b1; b1 = b2; b2 = b3;
                b3 = d[q] - ((a1 + a2 + 1) >> 1);
                d[q] = b3;
                d[q - s3] += (((b1 + b2) << 3) + (b1 + b2) - b0 - b3 + 16) >> 5;
                q += s + s;
            }
            while (q - s3 < e) {
                b0 = b1; b1 = b2; b2 = b3; b3 = 0;
                if (q - s3 >= p) d[q - s3] += (((b1 + b2) << 3) + (b1 + b2) - b0 - b3 + 16) >> 5;
                q += s + s;
            }
        }
    }

    // Position of coefficient n (bucket * 16 + index) inside a 32x32 block.
    const ZIGZAG = (() => {
        const t = new Uint16Array(1024);
        for (let n = 0; n < 1024; n++) {
            let x = 0, y = 0, k = n;
            for (let i = 0; i < 5; i++) {
                x = (x << 1) | (k & 1); k >>= 1;
                y = (y << 1) | (k & 1); k >>= 1;
            }
            t[n] = y * 32 + x;
        }
        return t;
    })();

    // plane: Int8Array of w*h samples (row 0 = bottom row of the image).
    // Returns the coefficients of every 32x32 block, 1024 per block.
    function makeMap(plane, w, h) {
        const bw = (w + 31) & ~31;
        const bh = (h + 31) & ~31;
        const d = new Int16Array(bw * bh);
        for (let i = 0; i < h; i++) {
            const src = i * w, dst = i * bw;
            for (let j = 0; j < w; j++) d[dst + j] = plane[src + j] << 6;
        }
        for (let scale = 1; scale < 32; scale <<= 1) {
            filterFh(d, w, h, bw, scale);
            filterFv(d, w, h, bw, scale);
        }
        const nb = (bw * bh) >> 10;
        const blocks = new Int16Array(nb * 1024);
        let o = 0;
        for (let by = 0; by < bh; by += 32) {
            for (let bx = 0; bx < bw; bx += 32) {
                const base = by * bw + bx;
                for (let n = 0; n < 1024; n++) {
                    const z = ZIGZAG[n];
                    blocks[o++] = d[base + (z >> 5) * bw + (z & 31)];
                }
            }
        }
        return { blocks, nb };
    }

    // ---------- IW44: progressive coefficient coder ----------
    const IW_QUANT = [
        0x004000,
        0x008000, 0x008000, 0x010000,
        0x010000, 0x010000, 0x020000,
        0x020000, 0x020000, 0x040000,
        0x040000, 0x040000, 0x080000,
        0x040000, 0x040000, 0x080000
    ];
    const BAND_START = [0, 1, 2, 3, 4, 8, 12, 16, 32, 48];
    const BAND_SIZE = [1, 1, 1, 1, 4, 4, 4, 16, 16, 16];
    const ZERO = 1, ACTIVE = 2, NEW = 4, UNK = 8;
    const CTX_BUCKET = 32, CTX_MANT = 112, CTX_ROOT = 113;

    class IWCodec {
        constructor(map) {
            this.blocks = map.blocks;
            this.nb = map.nb;
            this.eblocks = new Int16Array(map.blocks.length); // what the decoder knows so far
            this.quantLo = new Int32Array(16);
            this.quantHi = new Int32Array(10);
            let i = 0, q = 0;
            while (i < 4) this.quantLo[i++] = IW_QUANT[q++];
            for (let k = 0; k < 3; k++, q++) {
                for (let j = 0; j < 4; j++) this.quantLo[i++] = IW_QUANT[q];
            }
            for (let j = 1; j < 10; j++) this.quantHi[j] = IW_QUANT[q++];
            this.ctx = new Uint8Array(114);
            this.curband = 0;
            this.curbit = 1;
            this.cstate = new Uint8Array(256);
            this.bstate = new Uint8Array(16);
        }

        isNullSlice() {
            if (this.curband === 0) {
                let isNull = true;
                for (let i = 0; i < 16; i++) {
                    const t = this.quantLo[i];
                    this.cstate[i] = ZERO;
                    if (t > 0 && t < 0x8000) { this.cstate[i] = UNK; isNull = false; }
                }
                return isNull;
            }
            const t = this.quantHi[this.curband];
            return !(t > 0 && t < 0x8000);
        }

        codeSlice(zp) {
            if (this.curbit < 0) return 0;
            if (!this.isNullSlice()) {
                const band = this.curband;
                for (let b = 0; b < this.nb; b++) {
                    this.encodeBuckets(zp, band, b << 10, BAND_START[band], BAND_SIZE[band]);
                }
            }
            // Halve the thresholds and move to the next slice
            this.quantHi[this.curband] >>= 1;
            if (this.curband === 0) {
                for (let i = 0; i < 16; i++) this.quantLo[i] >>= 1;
            }
            if (++this.curband >= 10) {
                this.curband = 0;
                this.curbit++;
                if (this.quantHi[9] === 0) { this.curbit = -1; return 0; }
            }
            return 1;
        }

        encodeBuckets(zp, band, base, fbucket, nbucket) {
            const blk = this.blocks, eblk = this.eblocks;
            const cstate = this.cstate, bstate = this.bstate, ctx = this.ctx;
            const quantLo = this.quantLo;
            let thres = this.quantHi[band];
            let bbstate = 0;

            // States of every coefficient in these buckets
            if (band) {
                for (let buck = 0; buck < nbucket; buck++) {
                    const off = base + ((fbucket + buck) << 4);
                    const cs = buck << 4;
                    let bs = 0;
                    for (let i = 0; i < 16; i++) {
                        let st = UNK;
                        if (eblk[off + i]) st = ACTIVE;
                        else {
                            const c = blk[off + i];
                            if (c >= thres || c <= -thres) st = NEW | UNK;
                        }
                        cstate[cs + i] = st;
                        bs |= st;
                    }
                    bstate[buck] = bs;
                    bbstate |= bs;
                }
            } else {
                for (let i = 0; i < 16; i++) {
                    let st = cstate[i];
                    if (st !== ZERO) {
                        const t = quantLo[i];
                        st = UNK;
                        if (eblk[base + i]) st = ACTIVE;
                        else {
                            const c = blk[base + i];
                            if (c >= t || c <= -t) st = NEW | UNK;
                        }
                    }
                    cstate[i] = st;
                    bbstate |= st;
                }
                bstate[0] = bbstate;
            }

            // Root bit
            if (nbucket < 16 || (bbstate & ACTIVE)) {
                bbstate |= NEW;
            } else if (bbstate & UNK) {
                zp.encode((bbstate & NEW) ? 1 : 0, ctx, CTX_ROOT);
            }
            if (!(bbstate & NEW) && !(bbstate & ACTIVE)) return;

            // Bucket bits
            if (bbstate & NEW) {
                for (let buck = 0; buck < nbucket; buck++) {
                    if (!(bstate[buck] & UNK)) continue;
                    let c = 0;
                    if (band > 0) {
                        const k = base + ((fbucket + buck) << 2);
                        if (eblk[k]) c++;
                        if (eblk[k + 1]) c++;
                        if (eblk[k + 2]) c++;
                        if (c < 3 && eblk[k + 3]) c++;
                    }
                    if (bbstate & ACTIVE) c |= 4;
                    zp.encode((bstate[buck] & NEW) ? 1 : 0, ctx, CTX_BUCKET + band * 8 + c);
                }
            }

            // Newly significant coefficients and their signs
            if (bbstate & NEW) {
                for (let buck = 0; buck < nbucket; buck++) {
                    if (!(bstate[buck] & NEW)) continue;
                    const cs = buck << 4;
                    const off = base + ((fbucket + buck) << 4);
                    let gotcha = 0;
                    for (let i = 0; i < 16; i++) if (cstate[cs + i] & UNK) gotcha++;
                    for (let i = 0; i < 16; i++) {
                        const st = cstate[cs + i];
                        if (!(st & UNK)) continue;
                        let c = gotcha >= 7 ? 7 : gotcha;
                        if (bstate[buck] & ACTIVE) c |= 8;
                        if (st & NEW) {
                            zp.encode(1, ctx, c);
                            zp.encodeIW(blk[off + i] < 0 ? 1 : 0);
                            if (band === 0) thres = quantLo[i];
                            eblk[off + i] = thres + (thres >> 1);
                            gotcha = 0;
                        } else {
                            zp.encode(0, ctx, c);
                            if (gotcha > 0) gotcha--;
                        }
                    }
                }
            }

            // Mantissa bits of coefficients that were already significant
            if (bbstate & ACTIVE) {
                thres = this.quantHi[band];
                for (let buck = 0; buck < nbucket; buck++) {
                    if (!(bstate[buck] & ACTIVE)) continue;
                    const cs = buck << 4;
                    const off = base + ((fbucket + buck) << 4);
                    for (let i = 0; i < 16; i++) {
                        if (!(cstate[cs + i] & ACTIVE)) continue;
                        let coeff = blk[off + i];
                        const ecoeff = eblk[off + i];
                        if (coeff < 0) coeff = -coeff;
                        if (band === 0) thres = quantLo[i];
                        const pix = coeff >= ecoeff ? 1 : 0;
                        if (ecoeff <= 3 * thres) zp.encode(pix, ctx, CTX_MANT);
                        else zp.encodeIW(pix);
                        eblk[off + i] = ecoeff - (pix ? 0 : thres) + (thres >> 1);
                    }
                }
            }
        }
    }

    // ---------- Colour ----------
    const RGB_TO_YCC = [
        [0.304348, 0.608696, 0.086956],
        [0.463768, -0.405797, -0.057971],
        [-0.173913, -0.347826, 0.521739]
    ];

    // Returns [Y, Cb, Cr] planes, bottom row first, as DjVu stores images.
    function colourPlanes(rgba, w, h) {
        const mul = RGB_TO_YCC.map((row) => row.map((f) => {
            const t = new Int32Array(256);
            for (let k = 0; k < 256; k++) t[k] = Math.trunc(k * 0x10000 * f);
            return t;
        }));
        const Y = new Int8Array(w * h), Cb = new Int8Array(w * h), Cr = new Int8Array(w * h);
        const clamp = (v) => (v < -128 ? -128 : v > 127 ? 127 : v);
        for (let i = 0; i < h; i++) {
            let s = (h - 1 - i) * w * 4;
            let o = i * w;
            for (let j = 0; j < w; j++, s += 4, o++) {
                const r = rgba[s], g = rgba[s + 1], b = rgba[s + 2];
                Y[o] = ((mul[0][0][r] + mul[0][1][g] + mul[0][2][b] + 32768) >> 16) - 128;
                Cb[o] = clamp((mul[2][0][r] + mul[2][1][g] + mul[2][2][b] + 32768) >> 16);
                Cr[o] = clamp((mul[1][0][r] + mul[1][1][g] + mul[1][2][b] + 32768) >> 16);
            }
        }
        return [Y, Cb, Cr];
    }

    const CRCB_DELAY = 10;

    // Encodes the picture as IW44 chunk payloads. `slices` lists the slice
    // count at which each chunk ends (more slices = more detail, more bytes).
    function encodeIW44(rgba, w, h, slices) {
        const planes = colourPlanes(rgba, w, h);
        const codecs = planes.map((plane) => new IWCodec(makeMap(plane, w, h)));
        const chunks = [];
        let cslice = 0;
        let flag = 1;
        for (let serial = 0; serial < slices.length && flag; serial++) {
            const zp = new ZPEncoder();
            let n = 0;
            while (flag && cslice + n < slices[serial] && n < 255) {
                flag = codecs[0].codeSlice(zp);
                if (cslice + n >= CRCB_DELAY) {
                    flag |= codecs[1].codeSlice(zp);
                    flag |= codecs[2].codeSlice(zp);
                }
                n++;
            }
            const data = zp.finish();
            const head = serial === 0
                ? [serial, n, 1, 2, (w >> 8) & 0xff, w & 0xff, (h >> 8) & 0xff, h & 0xff, 0x80 | CRCB_DELAY]
                : [serial, n];
            const chunk = new Uint8Array(head.length + data.length);
            chunk.set(head);
            chunk.set(data, head.length);
            chunks.push(chunk);
            cslice += n;
        }
        return chunks;
    }

    // ---------- BZZ (block sort + ZP), used for the page directory ----------
    function bzzEncode(input) {
        const size = input.length + 1; // one end-of-block marker follows the data
        if (size > 4096 * 1024) throw new Error('DjVu directory too large.');
        // Sort the suffixes; the marker sorts before every byte.
        const posn = new Array(size);
        for (let i = 0; i < size; i++) posn[i] = i;
        const last = size - 1;
        posn.sort((x, y) => {
            if (x === y) return 0;
            for (;;) {
                if (x === last) return -1;
                if (y === last) return 1;
                const d = input[x] - input[y];
                if (d) return d;
                x++; y++;
            }
        });
        const data = new Uint8Array(size);
        let markerpos = -1;
        for (let i = 0; i < size; i++) {
            const j = posn[i];
            if (j > 0) data[i] = input[j - 1];
            else markerpos = i;
        }

        const zp = new ZPEncoder();
        const raw = (bits, x) => {
            let n = 1;
            const m = 1 << bits;
            while (n < m) {
                x = (x & (m - 1)) << 1;
                const b = x >> bits;
                zp.encodeRaw(b);
                n = (n << 1) | b;
            }
        };
        const ctx = new Uint8Array(300);
        const binary = (cx, bits, x) => {
            let n = 1;
            const m = 1 << bits;
            while (n < m) {
                x = (x & (m - 1)) << 1;
                const b = x >> bits;
                zp.encode(b, ctx, cx - 1 + n);
                n = (n << 1) | b;
            }
        };

        raw(24, size);
        let fshift = 0;
        if (size < 100000) { zp.encodeRaw(0); }
        else if (size < 1000000) { fshift = 1; zp.encodeRaw(1); zp.encodeRaw(0); }
        else { fshift = 2; zp.encodeRaw(1); zp.encodeRaw(1); }

        const FREQMAX = 4, CTXIDS = 3;
        const mtf = new Uint8Array(256), rmtf = new Uint16Array(256);
        for (let m = 0; m < 256; m++) { mtf[m] = m; rmtf[m] = m; }
        const freq = [0, 0, 0, 0];
        let fadd = 4;
        let mtfno = 3;
        for (let i = 0; i < size; i++) {
            const c = data[i];
            let ctxid = CTXIDS - 1;
            if (ctxid > mtfno) ctxid = mtfno;
            mtfno = rmtf[c];
            if (i === markerpos) mtfno = 256;

            let cx = 0;
            let b = mtfno === 0 ? 1 : 0;
            zp.encode(b, ctx, cx + ctxid);
            if (!b) {
                cx += CTXIDS;
                b = mtfno === 1 ? 1 : 0;
                zp.encode(b, ctx, cx + ctxid);
                if (!b) {
                    cx += CTXIDS;
                    let coded = false;
                    for (let bits = 1; bits <= 7; bits++) {
                        const limit = 2 << bits;
                        b = mtfno < limit ? 1 : 0;
                        zp.encode(b, ctx, cx);
                        if (b) { binary(cx + 1, bits, mtfno - (limit >> 1)); coded = true; break; }
                        cx += limit >> 1;
                    }
                    if (!coded) continue; // the marker: nothing to rotate
                }
            }

            // Move-to-front, ordered by how often each byte has been seen
            fadd = fadd + (fadd >> fshift);
            if (fadd > 0x10000000) {
                fadd >>= 24;
                for (let k = 0; k < FREQMAX; k++) freq[k] >>>= 24;
            }
            let fc = fadd;
            if (mtfno < FREQMAX) fc += freq[mtfno];
            let k;
            for (k = mtfno; k >= FREQMAX; k--) {
                mtf[k] = mtf[k - 1];
                rmtf[mtf[k]] = k;
            }
            for (; k > 0 && fc >= freq[k - 1]; k--) {
                mtf[k] = mtf[k - 1];
                freq[k] = freq[k - 1];
                rmtf[mtf[k]] = k;
            }
            mtf[k] = c;
            freq[k] = fc;
            rmtf[c] = k;
        }
        raw(24, 0); // end of stream
        return zp.finish();
    }

    // ---------- IFF containers ----------
    function ascii(text) {
        const out = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
        return out;
    }

    function concat(parts) {
        let total = 0;
        for (const p of parts) total += p.length;
        const out = new Uint8Array(total);
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
    }

    function u32(n) { return new Uint8Array([n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]); }

    // One chunk: id, big-endian length, payload, padded to an even length.
    function chunk(id, payload) {
        const parts = [ascii(id), u32(payload.length), payload];
        if (payload.length & 1) parts.push(new Uint8Array(1));
        return concat(parts);
    }

    function form(type, chunks) {
        const body = concat([ascii(type)].concat(chunks));
        return concat([ascii('FORM'), u32(body.length), body]);
    }

    const DEFAULT_SLICES = [74, 89, 99];

    // rgba: Uint8Array / Uint8ClampedArray of width*height*4 (alpha ignored).
    // Returns one page (a FORM:DJVU) ready for buildDocument().
    function encodePage(rgba, width, height, options) {
        options = options || {};
        if (width < 1 || height < 1 || width > 65535 || height > 65535) {
            throw new Error('Image size not supported by DjVu.');
        }
        const dpi = Math.max(25, Math.min(6000, Math.round(options.dpi || 100)));
        const info = new Uint8Array([
            width >> 8, width & 0xff, height >> 8, height & 0xff,
            26, 0,                 // format version, minor then major
            dpi & 0xff, dpi >> 8,  // little-endian
            22,                    // gamma 2.2
            1                      // upright
        ]);
        const chunks = [chunk('INFO', info)];
        for (const data of encodeIW44(rgba, width, height, options.slices || DEFAULT_SLICES)) {
            chunks.push(chunk('BG44', data));
        }
        return form('DJVU', chunks);
    }

    // pages: array of encodePage() results. Returns the bytes of a .djvu file.
    function buildDocument(pages) {
        if (!pages.length) throw new Error('No pages to write.');
        const magic = ascii('AT&T');
        if (pages.length === 1) return concat([magic, pages[0]]);

        const names = pages.map((_, i) => 'p' + String(i + 1).padStart(4, '0') + '.djvu');
        const dir = [];
        for (const page of pages) dir.push((page.length >> 16) & 0xff, (page.length >> 8) & 0xff, page.length & 0xff);
        for (let i = 0; i < pages.length; i++) dir.push(1); // every component is a page
        for (const name of names) {
            for (let i = 0; i < name.length; i++) dir.push(name.charCodeAt(i));
            dir.push(0);
        }
        const packed = bzzEncode(new Uint8Array(dir));

        const dirmSize = 3 + 4 * pages.length + packed.length;
        // "AT&T" + "FORM" + length + "DJVM" + DIRM header, then the padded DIRM payload
        let offset = 4 + 4 + 4 + 4 + 8 + dirmSize + (dirmSize & 1);
        const head = [0x81, (pages.length >> 8) & 0xff, pages.length & 0xff]; // version 1, bundled
        for (const page of pages) {
            head.push(offset >>> 24, (offset >>> 16) & 0xff, (offset >>> 8) & 0xff, offset & 0xff);
            offset += page.length + (page.length & 1);
        }
        const dirm = chunk('DIRM', concat([new Uint8Array(head), packed]));
        const parts = [dirm];
        for (const page of pages) {
            parts.push(page);
            if (page.length & 1) parts.push(new Uint8Array(1));
        }
        return concat([magic, form('DJVM', parts)]);
    }

    const api = { encodePage, buildDocument };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.DjVuWriter = api;
})(typeof self !== 'undefined' ? self : this);
