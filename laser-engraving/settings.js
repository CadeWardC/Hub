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

    // What still needs numbers: SVG colour indexes, or [0] for any other item.
    function needs(obj) {
        if (obj.type === 'vector') {
            return (obj.layers || []).map((_, i) => i).filter(i => {
                const op = (obj.ops || [])[i];
                return !op || (op.op !== 'off' && !isSet(op));
            });
        }
        return isSet(obj) ? [] : [0];
    }

    // 'hidden' and 'off' items are left out on purpose; 'needs' blocks the export.
    function state(obj) {
        if (obj.visible === false) return 'hidden';
        if (needs(obj).length) return 'needs';
        if (obj.type === 'vector' && obj.ops.every(op => op.op === 'off')) return 'off';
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

    const api = { isSet, blankOp, switchOp, needs, state, clearOldGuesses };
    if (typeof window !== 'undefined') window.LaserSettings = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
