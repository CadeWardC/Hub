// ========================================
// LASER ENGRAVING APP
// ========================================

(function () {
    'use strict';

    const STORAGE_KEY = 'laserEngraving_bedSize';
    const DEBUG_KEY = 'laserEngraving_debug';

    // Debug logging. Off by default; turn on from the console with
    // LaserDebug.on() (persists), or load the page with ?debug=1.
    const DEBUG = { enabled: false };

    function dlog(scope, msg, data) {
        if (!DEBUG.enabled) return;
        const label = `%c[laser:${scope}]%c ${msg}`;
        const tag = 'color:#d4a853;font-weight:bold';
        if (data !== undefined) {
            console.log(label, tag, 'color:inherit', data);
        } else {
            console.log(label, tag, 'color:inherit');
        }
    }

    function dwarn(scope, msg, data) {
        // Warnings always surface — they mean something actually went wrong.
        if (data !== undefined) console.warn(`[laser:${scope}] ${msg}`, data);
        else console.warn(`[laser:${scope}] ${msg}`);
    }

    window.LaserDebug = {
        on() {
            DEBUG.enabled = true;
            try { localStorage.setItem(DEBUG_KEY, '1'); } catch (_e) {}
            console.log('%c[laser] debug logging ON', 'color:#d4a853;font-weight:bold');
            return 'debug on';
        },
        off() {
            DEBUG.enabled = false;
            try { localStorage.removeItem(DEBUG_KEY); } catch (_e) {}
            console.log('[laser] debug logging OFF');
            return 'debug off';
        },
        get enabled() { return DEBUG.enabled; },
        // Dump the live project state for inspection / bug reports.
        dump() {
            const app = window.__laserApp;
            if (!app) { console.warn('[laser] app not ready'); return null; }
            const state = {
                file: app.fileName || '(untitled)',
                dirty: app.dirty,
                hasFileHandle: !!app.fileHandle,
                bed: app.bed,
                mode: app.mode,
                tool: app.tool,
                objectCount: app.objects.length,
                selectedId: app.selectedId,
                undoDepth: app.undoStack.length,
                redoDepth: app.redoStack.length,
                objects: app.objects.map(o => ({
                    id: o.id, name: o.name, type: o.type, mode: o.mode,
                    x: o.x, y: o.y, w: o.width, h: o.height,
                    rotation: o.rotation || 0,
                    power: o.power, speed: o.speed, passes: o.passes
                }))
            };
            console.table(state.objects);
            console.log('[laser] state', state);
            return state;
        },
        // The exact JSON that a save would write, without opening a file dialog.
        projectJSON() {
            const app = window.__laserApp;
            if (!app) { console.warn('[laser] app not ready'); return null; }
            return app.serializeProject();
        }
    };

    const PROJECT_FORMAT = 'laserengraving-project';
    const PROJECT_VERSION = 1;
    const FONTS_KEY = 'laserEngraving_fonts';
    // Fonts that come with Windows, Mac, iPhone/iPad, Android or Office. The list
    // only shows the ones this device has.
    const CURSIVE_FONTS = ['Snell Roundhand', 'Edwardian Script ITC', 'Kunstler Script', 'Palace Script MT', 'Vivaldi',
        'Vladimir Script', 'Zapfino', 'Savoye LET', 'Apple Chancery', 'Monotype Corsiva', 'Gabriola', 'French Script MT',
        'Script MT Bold', 'Brush Script MT', 'Freestyle Script', 'Segoe Script', 'Lucida Handwriting', 'Lucida Calligraphy',
        'Curlz MT', 'Harlow Solid Italic', 'Dancing Script', 'Bradley Hand', 'Bradley Hand ITC', 'Mistral', 'Ink Free', 'Noteworthy'];
    const OTHER_FONTS = ['Arial', 'Arial Black', 'Arial Rounded MT Bold', 'Impact', 'Verdana', 'Trebuchet MS', 'Comic Sans MS',
        'Times New Roman', 'Georgia', 'Garamond', 'Palatino Linotype', 'Palatino', 'Baskerville', 'Copperplate', 'Papyrus',
        'Chalkduster', 'Marker Felt', 'Courier New', 'Consolas'];
    const cleanFontName = name => String(name).replace(/["'\\;<>{}]/g, '').trim();
    const OBJECT_TYPES = ['rect', 'ellipse', 'image', 'text', 'polyline', 'vector', 'shadetest'];
    const BOARD_KEY = 'laserEngraving_board';
    const V = window.LaserVector;
    const S = window.LaserSettings;
    const C = window.LaserColors;
    const WOOD_KEY = 'laserEngraving_wood';
    const LAST_TEST_KEY = 'laserEngraving_lastTest';
    const THROUGH = '#ff2d2d';   // cut all the way through, and nothing else

    // Red is kept for cutting through: other red artwork is drawn brown.
    const notRed = c => /^#(b|c|d|e|f)[0-9a-f][0-4][0-9a-f][0-4][0-9a-f]$/i.test(c) ? '#7a4a22' : c === '#ffffff' ? '#999999' : c;

    // Laser-off mm beside a burned line, enough to be at full speed when it starts
    // (at 500 mm/s2, a modest machine): 1 mm up to about 1900 mm/min, 10 at most.
    const runUpLength = speed => window.LaserVector.runUpLength(speed);

    // A test runs further past its squares: 5 mm at least and half as much again
    // as above, for machines that stop more slowly.
    const testRunUp = speed => Math.max(5, 1.5 * (speed / 60) ** 2 / 1000);

    // A line test (outlined squares) is a shadetest with test.lines set.
    const isLineTest = o => o.type === 'shadetest' && !!o.test && !!o.test.lines;
    const testName = o => isLineTest(o) ? 'line test' : 'shade test';
    // Space between the squares; outlined ones may come loose, so they get more.
    const testGap = t => t.lines ? 2 : 1;

    // Gaps up to this long in a scan row are crossed without stopping.
    const rowGap = speed => Math.max(3, 2 * runUpLength(speed));

    function loadWood() {
        const out = { list: [], current: 0, mm: null, watts: null };
        try {
            const raw = JSON.parse(localStorage.getItem(WOOD_KEY)) || {};
            out.list = (Array.isArray(raw.list) ? raw.list : []).map(C.cleanWood).filter(Boolean);
            out.current = out.list[raw.current] ? raw.current : 0;
            out.starter = raw.starter === true;
            for (const k of ['mm', 'watts']) if (raw[k] > 0) out[k] = Number(raw[k]);
        } catch (_e) {}
        // The burned test this site comes with is added once, so deleting it sticks.
        const starter = !out.starter && C && C.cleanWood(window.LaserStarterWood);
        if (starter && !out.list.some(w => w.name === starter.name)) out.list.push(starter);
        out.starter = true;
        // Saved copies of that test follow what has been learned about it since.
        const known = C && C.cleanWood(window.LaserStarterWood);
        if (known) for (const w of out.list) if (JSON.stringify(w.swatches) === JSON.stringify(known.swatches)) w.deep = known.deep;
        return out;
    }
    const ROT_HANDLE_GAP = 24;   // screen px between the top edge and the rotate grip
    const ROT_SNAP_DEG = 15;     // Shift-drag rotation increment

    // Parses bulk-pasted preset rows, one preset per line:
    //   | Category | Material | Thickness mm | Power % | Speed | Passes |
    // e.g. "| Engraving | Basswood | 2 | 40 | 3000 | 1 |"
    // Pipes at the ends are optional and tabs also work as separators (so a paste
    // straight from a spreadsheet imports too). Markdown separator rows (|---|)
    // and header rows (non-numeric power/speed) are skipped silently.
    // Returns { presets: [{mode, name, power, speed, passes}], errors: [string] }.
    function parsePresetRows(text) {
        const presets = [];
        const errors = [];
        const lines = String(text || '').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
            const raw = lines[i].trim();
            if (!raw) continue;
            const cells = raw
                .replace(/^\|/, '').replace(/\|$/, '')
                .split(raw.includes('|') ? '|' : '\t')
                .map(c => c.trim());
            if (cells.every(c => !c || /^:?-{2,}:?$/.test(c))) continue; // |---|---| divider
            if (cells.length < 5) {
                errors.push(`Line ${i + 1}: expected 6 columns (category, material, mm, power, speed, passes), got ${cells.length}: "${raw}"`);
                continue;
            }
            const [catRaw, material, thicknessRaw, powerRaw, speedRaw, passesRaw] = cells;
            const power = parseFloat(powerRaw);
            const speed = parseFloat(speedRaw);
            // A header row ("Power", "Speed") parses as NaN — skip it without noise.
            const looksLikeHeader = !isFinite(power) && !isFinite(speed) && /power|speed|category|material/i.test(raw);
            if (looksLikeHeader) continue;

            let mode = null;
            if (/^engrav/i.test(catRaw)) mode = 'engrave';
            else if (/^cut/i.test(catRaw)) mode = 'cut';
            if (!mode) {
                errors.push(`Line ${i + 1}: category must start with "Cutting" or "Engraving", got "${catRaw}"`);
                continue;
            }
            if (!material) {
                errors.push(`Line ${i + 1}: material name is empty`);
                continue;
            }
            const thickness = parseFloat(thicknessRaw);
            if (!isFinite(thickness) || thickness <= 0) {
                errors.push(`Line ${i + 1}: thickness "${thicknessRaw}" is not a positive number`);
                continue;
            }
            if (!isFinite(power) || power <= 0 || !isFinite(speed) || speed <= 0) {
                errors.push(`Line ${i + 1}: power "${powerRaw}" / speed "${speedRaw}" must be positive numbers`);
                continue;
            }
            let passes = parseInt(passesRaw, 10);
            if (!isFinite(passes) || passes < 1) passes = 1;

            presets.push({
                mode,
                name: `${material} ${fmt(thickness)}mm`,
                power,
                speed,
                passes
            });
        }
        return { presets, errors };
    }

    // Returns a human-readable problem string, or null when the project is loadable.
    function validateProject(data) {
        if (!data || typeof data !== 'object') return 'the file is empty or malformed.';
        if (data.format !== PROJECT_FORMAT) return 'this doesn\'t look like a LaserEngraving project file.';
        if (Number(data.version) > PROJECT_VERSION) {
            return `it was saved by a newer version of LaserEngraving (file v${data.version}, this app reads v${PROJECT_VERSION}).`;
        }
        if (!Array.isArray(data.objects)) return 'it has no object list.';
        const bad = data.objects.find(o => !o || OBJECT_TYPES.indexOf(o.type) === -1);
        if (bad) return `it contains an unrecognised object type ("${bad && bad.type}").`;
        return null;
    }

    const views = {
        size: document.getElementById('onboarding-size'),
        main: document.getElementById('app-main')
    };

    const inputs = {
        x: document.getElementById('bed-x'),
        y: document.getElementById('bed-y')
    };

    const errorMsg = document.getElementById('size-error');

    let cadApp = null;

    function init() {
        DEBUG.enabled = _resolveDebug();
        if (DEBUG.enabled) {
            console.log('%c[laser] debug logging is ON — LaserDebug.dump() for state, LaserDebug.off() to disable', 'color:#d4a853;font-weight:bold');
        } else {
            console.log('[laser] LaserDebug.on() enables verbose logging (save/open/export/rotate)');
        }
        const saved = loadBedSize();
        dlog('init', saved ? 'restored bed size from localStorage' : 'no saved bed size — showing onboarding', saved);
        if (saved) {
            showMain(saved);
        } else {
            openSizeView();
        }
        bindEvents();
    }

    function bindEvents() {
        document.getElementById('btn-save-size').addEventListener('click', handleSaveSize);

        [inputs.x, inputs.y].forEach(input => {
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') handleSaveSize();
            });
        });

        document.getElementById('btn-reset').addEventListener('click', openSizeView);
        document.getElementById('btn-cancel-size').addEventListener('click', () => showView('main'));
    }

    // First run, and later "Change" beside the build plate size. The open job is kept.
    function openSizeView() {
        const now = cadApp ? cadApp.laser : null;
        inputs.x.value = now ? fmt(now.x) : '';
        inputs.y.value = now ? fmt(now.y) : '';
        errorMsg.classList.add('hidden');
        document.getElementById('btn-cancel-size').classList.toggle('hidden', !now);
        showView('size');
        inputs.x.focus();
    }

    function handleSaveSize() {
        const x = parseFloat(inputs.x.value);
        const y = parseFloat(inputs.y.value);

        if (!isFinite(x) || !isFinite(y) || x <= 0 || y <= 0) {
            errorMsg.classList.remove('hidden');
            return;
        }

        errorMsg.classList.add('hidden');
        const size = { x, y };
        saveBedSize(size);
        showMain(size);
    }

    function showMain(size) {
        showView('main');
        if (!cadApp) {
            cadApp = new CADApp(size);
            window.__laserApp = cadApp; // for LaserDebug / console inspection
        } else {
            cadApp.setBedSize(size);
        }
    }

    function showView(name) {
        Object.values(views).forEach(el => el.classList.add('hidden'));
        views[name].classList.remove('hidden');
    }

    function saveBedSize(size) {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(size)); } catch (_e) {}
    }

    function loadBedSize() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.x === 'number' && typeof parsed.y === 'number') return parsed;
        } catch (_e) {}
        return null;
    }

    // Large-board job settings (board size, alignment holes), kept per browser.
    const BOARD_DEFAULTS = {
        // plates: tile with build plates side by side instead of a board of size w x h.
        active: false, plates: false, w: 1219.2, h: 609.6, holeD: 3, gap: 6, edge: 5, marginX: 5,
        holePower: null, holeSpeed: null, holePasses: 3, holesSet: false, checkPower: 1, checkSpeed: 600,
        // Stop at each alignment point and after the cut outline until the laser's button is pressed (M0).
        pause: true
    };
    // Alignment edges on the canvas, one colour per position. Not red (cuts
    // through), blue (plates), pink (holes) or gold (selected work area).
    const EDGE_COLORS = ['#22c55e', '#e879f9', '#22d3ee', '#fb923c', '#a3e635', '#a78bfa'];
    const edgeColor = n => EDGE_COLORS[(n - 1) % EDGE_COLORS.length];

    function loadBoardJob() {
        try {
            const raw = JSON.parse(localStorage.getItem(BOARD_KEY) || 'null');
            if (raw && typeof raw === 'object') {
                const out = { ...BOARD_DEFAULTS };
                for (const k of Object.keys(BOARD_DEFAULTS)) {
                    if (typeof BOARD_DEFAULTS[k] === 'boolean') out[k] = typeof raw[k] === 'boolean' ? raw[k] : BOARD_DEFAULTS[k];
                    else if (Number.isFinite(raw[k]) && raw[k] >= 0) out[k] = raw[k];
                }
                // Older versions filled in 100% and 300 mm/min by themselves.
                if (!out.holesSet && out.holePower === 100 && out.holeSpeed === 300) out.holePower = out.holeSpeed = null;
                return out;
            }
        } catch (_e) {}
        return { ...BOARD_DEFAULTS };
    }
    // The user's laser circles the bounds by itself before a job until its button
    // is pressed. For lasers that don't, a switch under Export makes files first
    // trace the box around what they burn, once, at this power.
    const FILE_FRAME_KEY = 'laserEngraving_fileFrame';
    const fileFrame = () => { try { return localStorage.getItem(FILE_FRAME_KEY) === '1'; } catch (_e) { return false; } };
    const FRAME_POWER = 2, FRAME_SPEED = 1500;
    function frameMoves(b, pt = (x, y) => `X${fmt(x)} Y${fmt(y)}`) {
        const go = ` S${FRAME_POWER * 10} F${FRAME_SPEED}`;
        return [`; Bounding box preview at ${FRAME_POWER}% power`,
            `G0 ${pt(b.x1, b.y1)} S0`, `G1 ${pt(b.x2, b.y1)}${go}`, `G1 ${pt(b.x2, b.y2)}${go}`,
            `G1 ${pt(b.x1, b.y2)}${go}`, `G1 ${pt(b.x1, b.y1)}${go}`];
    }
    // The same as a standalone block that then waits for the laser's button.
    function framePreview(body) {
        const b = window.LaserVector.burnBounds(body);
        if (!b) return [];
        return ['G21', 'G90', 'G17', 'G40', 'G54', 'M5', 'S0', 'M3', ...frameMoves(b),
            "; Press the laser's button to start, or stop the job if the box is in the wrong place.", 'M5', 'S0', 'M0', ''];
    }
    const boundsLine = body => {
        const b = window.LaserVector.burnBounds(body);
        return b ? [`; Bounds: X${fmt(b.x1)} Y${fmt(b.y1)} to X${fmt(b.x2)} Y${fmt(b.y2)}`] : [];
    };
    // Items joined into one job: the laser mode goes on once at the start and off
    // once at the end, with power 0 between items. Pauses (M5, M0, M3) stay.
    function joinItems(lines) {
        return lines.map((l, i) => l === 'M5' && lines[i + 1] !== 'M0' ? 'S0'
            : l === 'M3 S0' && lines[i - 1] !== 'M0' ? 'S0' : l).filter((l, i, all) => l !== 'S0' || all[i - 1] !== 'S0');
    }
    function saveBoardJob(job) {
        try { localStorage.setItem(BOARD_KEY, JSON.stringify(job)); } catch (_e) {}
    }

    function colorName(c) {
        const names = { '#ff0000': 'Red', '#0000ff': 'Blue', '#000000': 'Black', '#ff8000': 'Orange', '#ffa500': 'Orange',
            '#00ff00': 'Green', '#008000': 'Green', '#ffffff': 'White', '#ffff00': 'Yellow', '#ff00ff': 'Magenta', '#00ffff': 'Cyan' };
        return names[c] || c;
    }

    // ========================================
    // CAD ENGINE
    // ========================================

    class CADApp {
        constructor(bedSize) {
            // laser = the machine's work area; board = optional larger piece of
            // wood the design is laid out on. The canvas (bed) shows the board when set.
            this.laser = { x: bedSize.x, y: bedSize.y };
            this.boardJob = loadBoardJob();
            // Plates are sized to a design, and a fresh page has none yet.
            if (this.boardJob.plates) this.boardJob.active = false;
            this.board = this.boardJob.active ? { x: this.boardJob.w, y: this.boardJob.h } : null;
            this.bed = this.board ? { ...this.board } : { ...this.laser };
            this.boardMeasured = {};
            this.scale = 2;
            this.offset = { x: 60, y: 60 };
            this.tool = 'select';
            this.mode = 'cut'; // 'cut' | 'engrave'
            this.objects = [];
            this.selectedId = null;
            this.nextId = 1;
            this.openSections = new Set();   // folded sections left open in the item card
            this.objModalId = null;
            this.presetDialogTab = 'single';
            this.presetDialogMode = 'cut';
            this.presetEditing = null;   // {mode, name} of the preset being edited

            this.isDragging = false;
            this.dragType = null;
            this.dragStart = { sx: 0, sy: 0, wx: 0, wy: 0 };
            this.dragObject = null;
            this.dragObjectStart = null;
            this.resizeHandle = null;
            this.tempObject = null;
            this.drawShapeType = null;

            this.keys = { space: false };
            this.listeners = [];
            this.presets = this.loadPresets();
            this.wood = loadWood();      // { list, current, mm, watts }
            this.colorTarget = null;
            this.testPhoto = null;
            this.userFonts = {};         // name -> font file (base64)
            this.deviceFonts = [];       // every installed font, once the user allowed it
            this.lastFont = '';
            this.undoStack = [];
            this.redoStack = [];
            this.snapSize = 1;
            this.guides = [];
            this.isPolylineDrawing = false;
            this.polylinePoints = [];

            // Project file state
            this.fileHandle = null;      // FileSystemFileHandle when available, for re-saving in place
            this.fileName = null;        // null = never saved ("Untitled")
            this.dirty = false;

            this.cacheDOM();
            this.initEvents();
            this.initColors();
            this.renderPresets();
            this.updatePropertiesPanel();
            this.fitToView();
            this.render();
            this.renderFileStatus();
            try { this.loadUserFonts(JSON.parse(localStorage.getItem(FONTS_KEY) || '{}')); } catch (_e) {}
        }

        destroy() {
            clearTimeout(this.timeEstimateTimer);
            this.timeEstimateRevision = (this.timeEstimateRevision || 0) + 1;
            this.listeners.forEach(({ el, type, fn }) => el.removeEventListener(type, fn));
            this.listeners = [];
        }

        cacheDOM() {
            this.dom = {
                svg: document.getElementById('cad-svg'),
                viewport: document.getElementById('viewport'),
                bedRect: document.getElementById('bed-rect'),
                grid10: document.getElementById('grid-10'),
                grid50: document.getElementById('grid-50'),
                objectsLayer: document.getElementById('objects-layer'),
                selectionLayer: document.getElementById('selection-layer'),
                canvasArea: document.getElementById('canvas-area'),
                panelBody: document.getElementById('panel-body'),
                timeEstimate: document.getElementById('time-estimate'),
                timeEstimateMissing: document.getElementById('time-estimate-missing'),
                layersList: document.getElementById('layers-list'),
                exportBtn: document.getElementById('tool-export'),
                exportStatus: document.getElementById('export-status'),
                stepNumbers: document.getElementById('step-numbers'),
                canvasHint: document.getElementById('canvas-hint'),
                presetModal: document.getElementById('preset-modal'),
                colorsModal: document.getElementById('colors-modal'),
                objModal: document.getElementById('obj-modal'),
                objModalName: document.getElementById('obj-modal-name'),
                objModalType: document.getElementById('obj-modal-type'),
                objModalClose: document.getElementById('obj-modal-close'),
                statusPos: document.getElementById('status-pos'),
                statusZoom: document.getElementById('status-zoom'),
                statusBed: document.getElementById('status-bed'),
                statusFile: document.getElementById('status-file'),
                toolBtns: document.querySelectorAll('.tool-btn[data-tool]'),
                imageInput: document.getElementById('image-input'),
                projectInput: document.getElementById('project-input'),
                presetAdd: document.getElementById('preset-add'),
                presetDialog: document.getElementById('preset-dialog'),
                presetBulkText: document.getElementById('preset-bulk-text'),
                presetSingleForm: document.getElementById('preset-single-form'),
                presetBulkForm: document.getElementById('preset-bulk-form'),
                presetSingleName: document.getElementById('preset-single-name'),
                presetSinglePower: document.getElementById('preset-single-power'),
                presetSingleSpeed: document.getElementById('preset-single-speed'),
                presetSinglePasses: document.getElementById('preset-single-passes'),
                presetManageList: document.getElementById('preset-manage-list'),
                layerContextMenu: document.getElementById('layer-context-menu'),
                presetSave: document.getElementById('preset-save'),
                presetCancel: document.getElementById('preset-cancel'),
                boardLayer: document.getElementById('board-layer'),
                boardModal: document.getElementById('board-modal'),
                boardBody: document.getElementById('board-modal-body')
            };
            this.dom.bedRect.setAttribute('width', this.bed.x);
            this.dom.bedRect.setAttribute('height', this.bed.y);
            const inset = 1;
            const gw = Math.max(0, this.bed.x - inset * 2);
            const gh = Math.max(0, this.bed.y - inset * 2);
            this.dom.grid10.setAttribute('x', inset);
            this.dom.grid10.setAttribute('y', inset);
            this.dom.grid10.setAttribute('width', gw);
            this.dom.grid10.setAttribute('height', gh);
            this.dom.grid50.setAttribute('x', inset);
            this.dom.grid50.setAttribute('y', inset);
            this.dom.grid50.setAttribute('width', gw);
            this.dom.grid50.setAttribute('height', gh);
        }

        setBedSize(size) {
            this.laser = { x: size.x, y: size.y };
            this.applyCanvasSize();
        }

        // Canvas = the board in board mode, otherwise the laser work area.
        applyCanvasSize() {
            this.bed = this.board ? { ...this.board } : { ...this.laser };
            this.dom.bedRect.setAttribute('width', this.bed.x);
            this.dom.bedRect.setAttribute('height', this.bed.y);
            const inset = 1;
            const gw = Math.max(0, this.bed.x - inset * 2);
            const gh = Math.max(0, this.bed.y - inset * 2);
            this.dom.grid10.setAttribute('x', inset);
            this.dom.grid10.setAttribute('y', inset);
            this.dom.grid10.setAttribute('width', gw);
            this.dom.grid10.setAttribute('height', gh);
            this.dom.grid50.setAttribute('x', inset);
            this.dom.grid50.setAttribute('y', inset);
            this.dom.grid50.setAttribute('width', gw);
            this.dom.grid50.setAttribute('height', gh);
            this.fitToView();
            this.render();
        }

        on(el, type, fn, opts) {
            el.addEventListener(type, fn, opts);
            this.listeners.push({ el, type, fn });
        }

        initEvents() {
            // Tool buttons
            this.dom.toolBtns.forEach(btn => {
                this.on(btn, 'click', () => this.setTool(btn.dataset.tool));
            });

            this.on(document.getElementById('tool-zoom-in'), 'click', () => {
                const rect = this.dom.canvasArea.getBoundingClientRect();
                this.zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1.25);
            });
            this.on(document.getElementById('tool-zoom-out'), 'click', () => {
                const rect = this.dom.canvasArea.getBoundingClientRect();
                this.zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 0.8);
            });
            this.on(document.getElementById('tool-fit'), 'click', () => {
                this.fitToView();
            });
            this.on(document.getElementById('tool-open'), 'click', () => {
                this.openProject();
            });
            this.on(document.getElementById('tool-save'), 'click', () => {
                this.saveProject(false);
            });
            this.on(this.dom.projectInput, 'change', (e) => this.handleProjectFile(e));
            this.on(window, 'beforeunload', (e) => {
                if (!this.dirty) return;
                e.preventDefault();
                e.returnValue = '';
            });
            this.on(document.getElementById('tool-export'), 'click', () => {
                this.exportGC();
            });
            this.on(document.getElementById('tool-undo'), 'click', () => {
                this.undo();
            });
            this.on(document.getElementById('tool-redo'), 'click', () => {
                this.redo();
            });

            // Large board / positions dialog
            this.on(document.getElementById('tool-board'), 'click', () => this.onTileButton());
            const tileInput = document.getElementById('tile-input');
            this.on(tileInput, 'change', () => this.onTileFile(tileInput));
            // Closed without a file: the dialog still offers a board of your own size.
            this.on(tileInput, 'cancel', () => this.openBoardDialog());
            // Sits over the canvas: keep its presses from drawing or panning.
            const removeBoard = document.getElementById('remove-board');
            for (const el of [removeBoard, document.getElementById('view-controls')]) {
                for (const type of ['mousedown', 'pointerdown', 'touchstart', 'dblclick']) this.on(el, type, e => e.stopPropagation());
            }
            this.on(removeBoard, 'click', () => this.removeBoard());
            this.on(document.getElementById('board-modal-close'), 'click', () => this.closeBoardDialog());
            this.on(this.dom.boardModal, 'mousedown', (e) => {
                if (e.target === this.dom.boardModal) this.closeBoardDialog();
            });
            this.on(this.dom.boardBody, 'change', (e) => this.onBoardInput(e));
            this.on(this.dom.boardBody, 'click', (e) => this.onBoardClick(e));
            this.on(window, 'keydown', (e) => {
                if (e.key === 'Escape' && !this.dom.boardModal.classList.contains('hidden')) this.closeBoardDialog();
            });

            this.on(document.getElementById('add-shade-test'), 'click', () => this.addShadeTest());
            this.on(document.getElementById('add-line-test'), 'click', () => this.addLineTest());

            // Upload image
            const frameBox = document.getElementById('file-frame');
            frameBox.checked = fileFrame();
            this.on(frameBox, 'change', () => {
                try { localStorage.setItem(FILE_FRAME_KEY, frameBox.checked ? '1' : '0'); } catch (_e) {}
            });
            this.on(document.getElementById('tool-upload'), 'click', () => {
                this.dom.imageInput.click();
            });
            const fontInput = document.getElementById('font-input');
            this.on(fontInput, 'change', () => {
                if (fontInput.files[0]) this.addFontFile(fontInput.files[0]);
                fontInput.value = '';
            });
            this.on(this.dom.imageInput, 'change', (e) => this.handleImageUpload(e));

            // Canvas mouse
            this.on(this.dom.canvasArea, 'mousedown', (e) => this.onMouseDown(e));
            this.on(this.dom.canvasArea, 'dblclick', (e) => this.onCanvasDblClick(e));
            this.on(window, 'mousemove', (e) => this.onMouseMove(e));
            this.on(window, 'mouseup', (e) => this.onMouseUp(e));
            this.on(this.dom.canvasArea, 'wheel', (e) => this.onWheel(e), { passive: false });
            this.on(this.dom.canvasArea, 'contextmenu', (e) => e.preventDefault());

            // Keyboard
            this.on(window, 'keydown', (e) => this.onKeyDown(e));
            this.on(window, 'keyup', (e) => this.onKeyUp(e));

            // The selected item's settings. This element lives inside its card in
            // the list, so its events must not reach the list's own handlers.
            this.on(this.dom.panelBody, 'input', (e) => this.onPropInput(e));
            this.on(this.dom.panelBody, 'click', (e) => { e.stopPropagation(); this.onPropChange(e); });
            for (const type of ['dblclick', 'contextmenu']) this.on(this.dom.panelBody, type, e => e.stopPropagation());
            // Leaving a number box shows the value that is really stored.
            this.on(this.dom.panelBody, 'focusout', (e) => this.showStoredNumber(e.target));
            // "toggle" doesn't bubble: catch it on the way down.
            this.on(this.dom.panelBody, 'toggle', (e) => {
                const id = e.target.dataset.section;
                if (!id || !e.target.isConnected) return;
                this.openSections[e.target.open ? 'add' : 'delete'](id);
                if (id === 'sessions') this.renderSelection();
            }, true);

            // Layers panel (delegated)
            this.on(this.dom.layersList, 'click', (e) => this.onLayerClick(e));
            this.on(this.dom.layersList, 'dblclick', (e) => this.onLayerDblClick(e));
            this.on(this.dom.layersList, 'contextmenu', (e) => this.onLayerContextMenu(e));
            this.on(this.dom.layerContextMenu, 'click', (e) => this.onLayerContextAction(e));
            this.on(window, 'mousedown', (e) => {
                if (!this.dom.layerContextMenu.classList.contains('hidden') && !this.dom.layerContextMenu.contains(e.target)) {
                    this.hideLayerContextMenu();
                }
            });
            this.on(window, 'keydown', (e) => {
                if (e.key === 'Escape' && !this.dom.layerContextMenu.classList.contains('hidden')) {
                    this.hideLayerContextMenu();
                }
            });
            // Object info modal
            this.on(this.dom.objModalClose, 'click', () => this.closeObjModal());
            this.on(this.dom.objModal, 'mousedown', (e) => {
                if (e.target === this.dom.objModal) this.closeObjModal();
            });
            this.on(window, 'keydown', (e) => {
                if (e.key === 'Escape' && !this.dom.objModal.classList.contains('hidden')) {
                    this.closeObjModal();
                }
            });
            this.on(this.dom.objModalName, 'input', (e) => {
                if (this.objModalId == null) return;
                const obj = this.objects.find(o => o.id === this.objModalId);
                if (!obj) return;
                const oldName = obj.name;
                obj.name = e.target.value;
                this.pushUndo({ type: 'property', objId: obj.id, prop: 'name', oldVal: oldName, newVal: obj.name });
                this.renderLayersPanel();
            });

            // Presets
            if (this.dom.presetAdd) {
                this.on(this.dom.presetAdd, 'click', () => this.showPresetDialog());
            }
            if (this.dom.presetSave) {
                this.on(this.dom.presetSave, 'click', () => this.savePresetFromDialog());
            }
            if (this.dom.presetCancel) {
                this.on(this.dom.presetCancel, 'click', () => this.cancelPresetDialog());
            }
            document.querySelectorAll('.preset-dialog-tab').forEach(btn => {
                this.on(btn, 'click', () => this.setPresetDialogTab(btn.dataset.presetTab));
            });
            this.on(document.getElementById('open-presets'), 'click', () => this.openPresets());
            this.on(document.getElementById('preset-modal-close'), 'click', () => this.closePresets());
            this.on(this.dom.presetModal, 'mousedown', (e) => {
                if (e.target === this.dom.presetModal) this.closePresets();
            });
            this.on(window, 'keydown', (e) => {
                if (e.key === 'Escape' && !this.dom.presetModal.classList.contains('hidden')) this.closePresets();
            });
            if (this.dom.presetManageList) {
                this.on(this.dom.presetManageList, 'click', (e) => this.onPresetManageClick(e));
            }
            document.querySelectorAll('[data-preset-mode]').forEach(btn => {
                this.on(btn, 'click', () => {
                    this.presetDialogMode = btn.dataset.presetMode;
                    document.querySelectorAll('[data-preset-mode]').forEach(b => b.classList.toggle('active', b.dataset.presetMode === this.presetDialogMode));
                });
            });
        }

        setPresetDialogTab(tab) {
            this.presetDialogTab = tab;
            document.querySelectorAll('.preset-dialog-tab').forEach(b => b.classList.toggle('active', b.dataset.presetTab === tab));
            this.dom.presetSingleForm.classList.toggle('hidden', tab !== 'single');
            this.dom.presetBulkForm.classList.toggle('hidden', tab !== 'bulk');
            if (tab === 'single') this.dom.presetSingleName.focus();
            else if (this.dom.presetBulkText) this.dom.presetBulkText.focus();
        }

        setTool(name) {
            if (this.isPolylineDrawing && name !== 'polyline') {
                this.cancelPolyline();
            }
            this.tool = name;
            this.dom.toolBtns.forEach(btn => {
                btn.classList.toggle('active', btn.dataset.tool === name);
            });
            this.dom.canvasArea.className = 'canvas-area' + (name !== 'select' ? ' tool-' + name : '');
        }

        screenToWorld(sx, sy) {
            const rect = this.dom.canvasArea.getBoundingClientRect();
            const x = sx - rect.left;
            const y = sy - rect.top;
            return {
                x: (x - this.offset.x) / this.scale,
                y: (y - this.offset.y) / this.scale
            };
        }

        worldToScreen(wx, wy) {
            return {
                x: wx * this.scale + this.offset.x,
                y: wy * this.scale + this.offset.y
            };
        }

        zoomAt(sx, sy, factor) {
            const rect = this.dom.canvasArea.getBoundingClientRect();
            const cx = sx - rect.left;
            const cy = sy - rect.top;
            const world = this.screenToWorld(sx, sy);
            this.scale = Math.max(0.1, Math.min(50, this.scale * factor));
            const newScreen = this.worldToScreen(world.x, world.y);
            this.offset.x += cx - newScreen.x;
            this.offset.y += cy - newScreen.y;
            this.renderTransform();
            this.updateStatus();
        }

        fitToView() {
            const rect = this.dom.canvasArea.getBoundingClientRect();
            const pad = 60;
            const availW = rect.width - pad * 2;
            const availH = rect.height - pad * 2;
            this.scale = Math.min(availW / this.bed.x, availH / this.bed.y, 10);
            this.scale = Math.max(0.1, this.scale);
            const bedW = this.bed.x * this.scale;
            const bedH = this.bed.y * this.scale;
            this.offset.x = (rect.width - bedW) / 2;
            this.offset.y = (rect.height - bedH) / 2;
            this.renderTransform();
            this.updateStatus();
        }

        // ---------- IMAGE UPLOAD ----------

        handleImageUpload(e) {
            const files = Array.from(e.target.files || []);
            const svgs = files.filter(f => /\.svg$/i.test(f.name) || f.type === 'image/svg+xml');
            if (svgs.length) {
                this.importSvgFiles(svgs);
                this.dom.imageInput.value = '';
                return;
            }
            const file = files[0];
            if (!file || !file.type.startsWith('image/')) return;
            const reader = new FileReader();
            reader.onload = (ev) => {
                const img = new Image();
                img.onload = () => {
                    const canvas = document.createElement('canvas');
                    const ctx = canvas.getContext('2d');
                    // Measure before resizing so even faint edge pixels define the artwork.
                    canvas.width = img.naturalWidth;
                    canvas.height = img.naturalHeight;
                    ctx.drawImage(img, 0, 0);
                    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
                    const visible = getVisibleImageBounds(pixels), art = getArtBounds(pixels);
                    if (!visible) {
                        alert('This image is fully transparent. Choose an image with visible artwork.');
                        return;
                    }
                    // Size, pixels and place of the picture made from one part of the file.
                    const picture = part => {
                        const ratio = Math.min(1, 800 / Math.max(part.width, part.height));
                        const dw = canvas.width = Math.max(1, Math.round(part.width * ratio));
                        const dh = canvas.height = Math.max(1, Math.round(part.height * ratio));

                        ctx.drawImage(img, part.x, part.y, part.width, part.height, 0, 0, dw, dh);
                        const copies = pictureCopies(canvas, false);

                        const mm = 100 / Math.max(part.width, part.height);
                        const width = part.width * mm, height = part.height * mm;
                        return {
                            x: (this.bed.x - width) / 2, y: (this.bed.y - height) / 2, width, height,
                            ...copies, pxWidth: dw, pxHeight: dh
                        };
                    };
                    this.addObject({
                        type: 'image',
                        ...picture(visible),
                        ditherAlphaPreserved: true,
                        engraveMode: 'dither',
                        contrast: true,
                        mode: 'engrave',
                        power: null,
                        speed: null
                    });
                    // Cropped from the file itself, so the artwork gets all the pixels.
                    if (art && lotsOfBlank(art, visible)) {
                        const full = this.objects[this.objects.length - 1];
                        this.replaceCropped(full, { ...full, ...picture(art) });
                    }
                    this.focusNumbers(this.objects[this.objects.length - 1]);
                };
                img.src = ev.target.result;
            };
            reader.readAsDataURL(file);
            this.dom.imageInput.value = '';
        }

        // ---------- MOUSE EVENTS ----------

        onMouseDown(e) {
            if (e.button === 1 || (e.button === 0 && this.keys.space)) {
                this.startPan(e.clientX, e.clientY);
                e.preventDefault();
                return;
            }
            if (e.button !== 0) return;

            const w = this.screenToWorld(e.clientX, e.clientY);

            if (this.tool === 'select') {
                const handle = this.hitHandle(w.x, w.y);
                if (handle) {
                    this.startResize(handle, w.x, w.y);
                    e.preventDefault();
                    return;
                }
                const obj = this.hitObject(w.x, w.y);
                if (obj) {
                    this.selectObject(obj.id);
                    this.startMove(obj, w.x, w.y);
                    e.preventDefault();
                    return;
                }
                this.selectObject(null);
                this.startPan(e.clientX, e.clientY);
                e.preventDefault();
                return;
            }

            if (this.tool === 'rectangle' || this.tool === 'circle') {
                const handle = this.hitHandle(w.x, w.y);
                if (handle) {
                    this.startResize(handle, w.x, w.y);
                    e.preventDefault();
                    return;
                }
                this.startDraw(w.x, w.y);
                e.preventDefault();
            }

            if (this.tool === 'text') {
                const text = prompt('Enter text:');
                if (text && text.trim()) {
                    this.addObject({
                        type: 'text',
                        x: w.x,
                        y: w.y,
                        text: text.trim(),
                        font: this.lastFont,
                        fontSize: 10,
                        width: 0,
                        height: 0,
                        mode: 'engrave'
                    });
                    this.setTool('select');
                    this.focusNumbers(this.objects[this.objects.length - 1]);
                }
                this.setTool('select');
                e.preventDefault();
            }

            if (this.tool === 'polyline') {
                e.preventDefault();
                if (!this.isPolylineDrawing) {
                    this.isPolylineDrawing = true;
                    this.polylinePoints = [{ x: w.x, y: w.y }];
                    this.renderPolylinePreview();
                } else {
                    const first = this.polylinePoints[0];
                    const dist = Math.hypot(w.x - first.x, w.y - first.y);
                    if (dist < 5 && this.polylinePoints.length > 2) {
                        this.polylinePoints.push({ x: first.x, y: first.y });
                        this.finishPolyline();
                    } else {
                        this.polylinePoints.push({ x: w.x, y: w.y });
                        this.renderPolylinePreview();
                    }
                }
            }
        }

        onMouseMove(e) {
            const w = this.screenToWorld(e.clientX, e.clientY);
            this.updateMousePos(w.x, w.y);

            if (!this.isDragging) {
                if (this.tool === 'select') {
                    const handle = this.hitHandle(w.x, w.y);
                    const obj = this.hitObject(w.x, w.y);
                    if (handle) {
                        this.dom.canvasArea.style.cursor = this.handleCursor(handle.handle);
                    } else if (obj) {
                        this.dom.canvasArea.style.cursor = 'move';
                    } else {
                        this.dom.canvasArea.style.cursor = this.keys.space ? 'grab' : 'default';
                    }
                }
                return;
            }

            if (this.dragType === 'pan') {
                this.offset.x = this.dragStart.ox + (e.clientX - this.dragStart.sx);
                this.offset.y = this.dragStart.oy + (e.clientY - this.dragStart.sy);
                this.renderTransform();
                return;
            }

            if (this.dragType === 'move' && this.dragObject) {
                const dx = w.x - this.dragStart.wx;
                const dy = w.y - this.dragStart.wy;
                let nx = this.dragObjectStart.x + dx;
                let ny = this.dragObjectStart.y + dy;
                if (e.shiftKey) {
                    nx = Math.round(nx / this.snapSize) * this.snapSize;
                    ny = Math.round(ny / this.snapSize) * this.snapSize;
                }
                this.dragObject.x = nx;
                this.dragObject.y = ny;
                this.renderObjects();
                this.renderSelection();
                this.updatePropInputs();
                this.renderGuides(this.dragObject);
                return;
            }

            if (this.dragType === 'rotate' && this.dragObject) {
                this.applyRotate(w.x, w.y, e.shiftKey);
                this.renderObjects();
                this.renderSelection();
                this.updatePropInputs();
                return;
            }

            if (this.dragType === 'resize' && this.dragObject) {
                this.applyResize(w.x, w.y, e.ctrlKey);
                this.renderObjects();
                this.renderSelection();
                this.updatePropInputs();
                return;
            }

            if (this.dragType === 'draw') {
                const x0 = this.dragStart.wx;
                const y0 = this.dragStart.wy;
                let dx = w.x - x0;
                let dy = w.y - y0;

                if (e.ctrlKey) {
                    const size = Math.max(Math.abs(dx), Math.abs(dy));
                    dx = Math.sign(dx || 1) * size;
                    dy = Math.sign(dy || 1) * size;
                }

                let width = Math.abs(dx);
                let height = Math.abs(dy);
                let x, y;

                if (e.shiftKey) {
                    width *= 2;
                    height *= 2;
                    x = x0 - width / 2;
                    y = y0 - height / 2;
                } else {
                    x = dx >= 0 ? x0 : x0 + dx;
                    y = dy >= 0 ? y0 : y0 + dy;
                }

                this.tempObject = {
                    id: -1,
                    type: this.drawShapeType,
                    x,
                    y,
                    width,
                    height,
                    fill: 'rgba(255,255,255,0.15)',
                    stroke: '#ffffff',
                    strokeWidth: 1,
                    mode: this.mode
                };
                this.renderTempObject();
            }
        }

        onMouseUp(e) {
            if (!this.isDragging) return;
            let drawn = null;

            if (this.dragType === 'draw' && this.tempObject) {
                const t = this.tempObject;
                if (t.width > 0.5 && t.height > 0.5) {
                    this.addObject({
                        type: t.type,
                        x: t.x,
                        y: t.y,
                        width: t.width,
                        height: t.height,
                        fill: 'rgba(255,255,255,0.15)',
                        stroke: '#ffffff',
                        strokeWidth: 1,
                        mode: t.mode
                    });
                    drawn = this.objects[this.objects.length - 1];
                    this.setTool('select');
                }
                this.tempObject = null;
                this.renderTempObject();
            }

            if (this.dragType === 'move' && this.dragObject) {
                const obj = this.dragObject;
                const start = this.dragObjectStart;
                if (obj.x !== start.x || obj.y !== start.y) {
                    this.pushUndo({
                        type: 'move',
                        objId: obj.id,
                        oldX: start.x,
                        oldY: start.y,
                        newX: obj.x,
                        newY: obj.y
                    });
                }
            }

            if (this.dragType === 'resize' && this.dragObject) {
                const obj = this.dragObject;
                const start = this.dragObjectStart;
                if (obj.x !== start.x || obj.y !== start.y || obj.width !== start.w || obj.height !== start.h) {
                    this.pushUndo({
                        type: 'resize',
                        objId: obj.id,
                        oldX: start.x,
                        oldY: start.y,
                        oldW: start.w,
                        oldH: start.h,
                        newX: obj.x,
                        newY: obj.y,
                        newW: obj.width,
                        newH: obj.height
                    });
                }
            }

            if (this.dragType === 'rotate' && this.dragObject) {
                const obj = this.dragObject;
                const oldVal = this.dragObjectStart.rotation;
                if ((obj.rotation || 0) !== oldVal) {
                    dlog('rotate', `commit "${obj.name}" ${fmt(oldVal)}° -> ${fmt(obj.rotation)}°`);
                    this.pushUndo({ type: 'property', objId: obj.id, prop: 'rotation', oldVal, newVal: obj.rotation });
                }
            }

            this.isDragging = false;
            this.dragType = null;
            this.dragObject = null;
            this.dragObjectStart = null;
            this.dragCenterStart = null;
            this.resizeHandle = null;
            this.drawShapeType = null;
            this.dom.canvasArea.classList.remove('is-panning');
            this.clearGuides();
            if (drawn) this.focusNumbers(drawn);
        }

        onWheel(e) {
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.15 : 0.87;
            this.zoomAt(e.clientX, e.clientY, factor);
        }

        // ---------- DRAG STARTERS ----------

        startPan(sx, sy) {
            this.isDragging = true;
            this.dragType = 'pan';
            this.dragStart = { sx, sy, ox: this.offset.x, oy: this.offset.y };
            this.dom.canvasArea.classList.add('is-panning');
        }

        startMove(obj, wx, wy) {
            this.isDragging = true;
            this.dragType = 'move';
            this.dragObject = obj;
            this.dragObjectStart = { x: obj.x, y: obj.y };
            this.dragStart = { wx, wy };
        }

        startResize(handleInfo, wx, wy) {
            if (handleInfo.handle === 'rot') {
                this.startRotate(handleInfo.obj, wx, wy);
                return;
            }
            this.isDragging = true;
            this.dragType = 'resize';
            this.dragObject = handleInfo.obj;
            this.dragObjectStart = { x: handleInfo.obj.x, y: handleInfo.obj.y, w: handleInfo.obj.width, h: handleInfo.obj.height };
            // Centre is frozen at drag start: resizing a rotated object pivots about
            // its original transform, which is what keeps the anchor corner still.
            this.dragCenterStart = this.objectCenter(handleInfo.obj);
            this.resizeHandle = handleInfo.handle;
            this.dragStart = { wx, wy };
        }

        startRotate(obj, wx, wy) {
            const c = this.objectCenter(obj);
            this.isDragging = true;
            this.dragType = 'rotate';
            this.dragObject = obj;
            this.dragCenterStart = c;
            this.dragObjectStart = { rotation: obj.rotation || 0 };
            // Angle from centre to the grab point; we track the delta from this.
            this.dragStart = {
                wx, wy,
                angle: Math.atan2(wy - c.y, wx - c.x) * 180 / Math.PI
            };
            dlog('rotate', `start on "${obj.name}" at ${fmt(this.dragObjectStart.rotation)}°`, { center: c });
        }

        applyRotate(wx, wy, shiftKey) {
            const o = this.dragObject;
            const c = this.dragCenterStart;
            const now = Math.atan2(wy - c.y, wx - c.x) * 180 / Math.PI;
            let deg = this.dragObjectStart.rotation + (now - this.dragStart.angle);
            if (shiftKey) deg = Math.round(deg / ROT_SNAP_DEG) * ROT_SNAP_DEG;
            o.rotation = normalizeAngle(deg);
        }

        // Rotate about the centre by a fixed step (used by the 90° buttons).
        rotateSelectedBy(delta) {
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj) return;
            const oldVal = obj.rotation || 0;
            obj.rotation = normalizeAngle(oldVal + delta);
            dlog('rotate', `"${obj.name}" ${fmt(oldVal)}° -> ${fmt(obj.rotation)}° (step ${delta}°)`);
            this.pushUndo({ type: 'property', objId: obj.id, prop: 'rotation', oldVal, newVal: obj.rotation });
            this.renderObjects();
            this.renderSelection();
            this.updatePropInputs();
        }

        startDraw(wx, wy) {
            this.isDragging = true;
            this.dragType = 'draw';
            this.dragStart = { wx, wy };
            this.drawShapeType = this.tool === 'circle' ? 'ellipse' : 'rect';
        }

        // ---------- ROTATION HELPERS ----------

        // Every object rotates about the centre of its unrotated bounding box.
        objectCenter(obj) {
            if (obj.type === 'polyline') {
                const bb = this.polylineBBox(obj);
                return { x: bb.x + bb.w / 2, y: bb.y + bb.h / 2 };
            }
            return { x: obj.x + obj.width / 2, y: obj.y + obj.height / 2 };
        }

        // World point -> the object's unrotated local frame, so all the existing
        // axis-aligned maths (hit tests, resize) keeps working unchanged.
        toLocal(obj, wx, wy) {
            const rot = obj.rotation || 0;
            if (!rot) return { x: wx, y: wy };
            const c = this.objectCenter(obj);
            return rotatePoint(wx, wy, c.x, c.y, -rot);
        }

        // Local (design-space) point -> world.
        toWorld(obj, lx, ly) {
            const rot = obj.rotation || 0;
            if (!rot) return { x: lx, y: ly };
            const c = this.objectCenter(obj);
            return rotatePoint(lx, ly, c.x, c.y, rot);
        }

        // Axis-aligned box around the object's ROTATED footprint, in design space.
        // Anything reasoning about where a shape visually sits (aligning, snapping)
        // must use this rather than x/y/width/height, which ignore the angle.
        // For an unrotated object this returns exactly x/y/width/height.
        rotatedBBox(obj) {
            let pts;
            if (obj.type === 'polyline') {
                const src = obj.points || [];
                if (!src.length) return { x: 0, y: 0, w: 0, h: 0 };
                pts = src.map(p => this.toWorld(obj, p.x, p.y));
            } else {
                pts = [
                    this.toWorld(obj, obj.x, obj.y),
                    this.toWorld(obj, obj.x + obj.width, obj.y),
                    this.toWorld(obj, obj.x + obj.width, obj.y + obj.height),
                    this.toWorld(obj, obj.x, obj.y + obj.height)
                ];
            }
            const xs = pts.map(p => p.x);
            const ys = pts.map(p => p.y);
            const x = Math.min(...xs);
            const y = Math.min(...ys);
            return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
        }

        // ---------- HIT TESTING ----------

        hitObject(wx, wy) {
            for (let i = this.objects.length - 1; i >= 0; i--) {
                const o = this.objects[i];
                if (o.visible === false) continue;
                // Test in the object's local frame so rotated shapes hit accurately.
                const p = this.toLocal(o, wx, wy);
                if (o.type === 'rect' || o.type === 'image' || o.type === 'text' || o.type === 'vector' || o.type === 'shadetest') {
                    if (p.x >= o.x && p.x <= o.x + o.width && p.y >= o.y && p.y <= o.y + o.height) {
                        return o;
                    }
                } else if (o.type === 'ellipse') {
                    const cx = o.x + o.width / 2;
                    const cy = o.y + o.height / 2;
                    const rx = o.width / 2;
                    const ry = o.height / 2;
                    if (rx <= 0 || ry <= 0) continue;
                    const dx = p.x - cx;
                    const dy = p.y - cy;
                    if ((dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) <= 1) {
                        return o;
                    }
                } else if (o.type === 'polyline') {
                    if (this.hitPolyline(o, p.x, p.y)) return o;
                }
            }
            return null;
        }

        hitPolyline(o, wx, wy) {
            const pts = o.points;
            if (!pts || pts.length < 2) return false;
            const threshold = 5;
            for (let i = 0; i < pts.length - 1; i++) {
                const p1 = pts[i];
                const p2 = pts[i + 1];
                const d = this.pointToSegmentDistance(wx, wy, p1.x, p1.y, p2.x, p2.y);
                if (d <= threshold) return true;
            }
            if (pts.length > 2) {
                const first = pts[0];
                const last = pts[pts.length - 1];
                if (first.x === last.x && first.y === last.y) {
                    const d = this.pointToSegmentDistance(wx, wy, last.x, last.y, first.x, first.y);
                    if (d <= threshold) return true;
                }
            }
            return false;
        }

        pointToSegmentDistance(px, py, x1, y1, x2, y2) {
            const dx = x2 - x1;
            const dy = y2 - y1;
            const lenSq = dx * dx + dy * dy;
            if (lenSq === 0) return Math.hypot(px - x1, py - y1);
            let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
            t = Math.max(0, Math.min(1, t));
            return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
        }

        hitHandle(wx, wy) {
            if (!this.selectedId) return null;
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj) return null;
            const handles = this.getHandles(obj);
            const threshold = 10 / this.scale;
            for (const h of handles) {
                const dx = wx - h.x;
                const dy = wy - h.y;
                if (Math.sqrt(dx * dx + dy * dy) <= threshold) {
                    return { obj, handle: h.name };
                }
            }
            return null;
        }

        // Handle positions in the object's LOCAL (unrotated) frame.
        getLocalHandles(obj) {
            let bx, by, bw, bh;
            if (obj.type === 'polyline') {
                const bb = this.polylineBBox(obj);
                bx = bb.x; by = bb.y; bw = bb.w; bh = bb.h;
            } else {
                bx = obj.x; by = obj.y; bw = obj.width; bh = obj.height;
            }
            const cx = bx + bw / 2;
            const cy = by + bh / 2;
            // A test's size follows from its patches: it only turns.
            const handles = obj.type === 'shadetest' ? [] : [
                { name: 'tl', x: bx, y: by },
                { name: 'tm', x: cx, y: by },
                { name: 'tr', x: bx + bw, y: by },
                { name: 'ml', x: bx, y: cy },
                { name: 'mr', x: bx + bw, y: cy },
                { name: 'bl', x: bx, y: by + bh },
                { name: 'bm', x: cx, y: by + bh },
                { name: 'br', x: bx + bw, y: by + bh },
            ];
            // Rotation grip, floating above the top edge at a zoom-independent gap.
            handles.push({ name: 'rot', x: cx, y: by - ROT_HANDLE_GAP / this.scale });
            return handles;
        }

        // Handle positions in WORLD space (local frame put through the rotation).
        getHandles(obj) {
            return this.getLocalHandles(obj).map(h => {
                const p = this.toWorld(obj, h.x, h.y);
                return { name: h.name, x: p.x, y: p.y };
            });
        }

        polylineBBox(o) {
            const pts = o.points;
            if (!pts || pts.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
            let minX = pts[0].x, maxX = pts[0].x, minY = pts[0].y, maxY = pts[0].y;
            for (const p of pts) {
                minX = Math.min(minX, p.x);
                maxX = Math.max(maxX, p.x);
                minY = Math.min(minY, p.y);
                maxY = Math.max(maxY, p.y);
            }
            return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
        }

        handleCursor(name) {
            if (name === 'rot') return 'grab';
            const map = { tl: 'nwse-resize', tm: 'ns-resize', tr: 'nesw-resize', ml: 'ew-resize', mr: 'ew-resize', bl: 'nesw-resize', bm: 'ns-resize', br: 'nwse-resize' };
            return map[name] || 'default';
        }

        // ---------- RESIZE LOGIC ----------

        applyResize(wx, wy, ctrlKey) {
            const s = this.dragObjectStart;
            const o = this.dragObject;
            const h = this.resizeHandle;
            const rot = o.rotation || 0;

            // Work entirely in the object's unrotated frame: pull the pointer back
            // through the rotation, run the original axis-aligned maths, then push
            // the resulting centre forward again. The dragged handle follows the
            // cursor and the opposite corner stays put, at any angle.
            if (rot) {
                const c = this.dragCenterStart;
                const p = rotatePoint(wx, wy, c.x, c.y, -rot);
                wx = p.x;
                wy = p.y;
            }

            let nx = s.x, ny = s.y, nw = s.w, nh = s.h;

            if (h.includes('r')) nw = Math.max(1, wx - s.x);
            if (h.includes('l')) {
                const right = s.x + s.w;
                nx = Math.min(wx, right - 1);
                nw = right - nx;
            }
            if (h.includes('b')) nh = Math.max(1, wy - s.y);
            if (h.includes('t')) {
                const bottom = s.y + s.h;
                ny = Math.min(wy, bottom - 1);
                nh = bottom - ny;
            }

            if (o.type === 'image' || o.type === 'vector') {
                const horizontal = h.includes('l') || h.includes('r');
                const vertical = h.includes('t') || h.includes('b');
                const scale = Math.max(1 / s.w, 1 / s.h,
                    horizontal && vertical ? Math.max(nw / s.w, nh / s.h)
                        : horizontal ? nw / s.w : nh / s.h);
                nw = s.w * scale;
                nh = s.h * scale;
                nx = h.includes('l') ? s.x + s.w - nw
                    : horizontal ? s.x : s.x + (s.w - nw) / 2;
                ny = h.includes('t') ? s.y + s.h - nh
                    : vertical ? s.y : s.y + (s.h - nh) / 2;
            } else if (ctrlKey) {
                const size = Math.max(nw, nh);
                nw = size;
                nh = size;

                switch (h) {
                    case 'se':
                        nx = s.x;
                        ny = s.y;
                        break;
                    case 'sw':
                        nx = s.x + s.w - nw;
                        ny = s.y;
                        break;
                    case 'ne':
                        nx = s.x;
                        ny = s.y + s.h - nh;
                        break;
                    case 'nw':
                        nx = s.x + s.w - nw;
                        ny = s.y + s.h - nh;
                        break;
                    case 'e':
                        nx = s.x;
                        ny = s.y + (s.h - nh) / 2;
                        break;
                    case 'w':
                        nx = s.x + s.w - nw;
                        ny = s.y + (s.h - nh) / 2;
                        break;
                    case 's':
                        nx = s.x + (s.w - nw) / 2;
                        ny = s.y;
                        break;
                    case 'n':
                        nx = s.x + (s.w - nw) / 2;
                        ny = s.y + s.h - nh;
                        break;
                }
            }

            if (rot) {
                // The local-frame centre moved; map it back through the original
                // transform so the untouched edges don't drift.
                const c = this.dragCenterStart;
                const wc = rotatePoint(nx + nw / 2, ny + nh / 2, c.x, c.y, rot);
                nx = wc.x - nw / 2;
                ny = wc.y - nh / 2;
            }

            o.x = nx;
            o.y = ny;
            o.width = nw;
            o.height = nh;
        }

        // ---------- OBJECT MANAGEMENT ----------

        addObject(props, skipUndo) {
            const typeLabel = { rect: 'Box', ellipse: 'Circle', image: 'Image', text: 'Text', polyline: 'Polyline', vector: 'SVG', shadetest: 'Shade test' };
            const base = isLineTest(props) ? 'Line test' : typeLabel[props.type] || 'Object';
            let count = 1;
            while (this.objects.some(o => o.name === base + ' ' + count)) count++;
            const obj = { ...props, id: this.nextId++, mode: props.mode || this.mode, name: props.name || (base + ' ' + count), visible: true,
                power: props.power == null ? null : props.power, speed: props.speed == null ? null : props.speed,
                passes: props.passes || 1, presetName: props.presetName || '', rotation: normalizeAngle(props.rotation || 0) };
            if (props.type === 'text') {
                this.measureTextObject(obj);
            }
            if (props.type === 'shadetest') this.sizeShadeTest(obj);
            this.objects.push(obj);
            this.selectObject(obj.id);
            this.renderObjects();
            this.renderSelection();
            this.renderLayersPanel();
            if (!skipUndo) {
                this.pushUndo({ type: 'add', obj: this.snapshotObject(obj) });
            }
        }

        selectObject(id) {
            this.selectedId = id || null;
            this.updatePropertiesPanel();
            this.renderSelection();
            this.renderLayersPanel();
        }

        deleteSelected() {
            if (!this.selectedId) return;
            const idx = this.objects.findIndex(o => o.id === this.selectedId);
            const obj = idx >= 0 ? this.objects[idx] : null;
            if (obj) {
                this.pushUndo({ type: 'delete', obj: this.snapshotObject(obj), index: idx });
            }
            this.objects = this.objects.filter(o => o.id !== this.selectedId);
            this.selectObject(null);
            this.renderObjects();
            this.renderLayersPanel();
        }

        // ---------- KEYBOARD ----------

        onKeyDown(e) {
            if (e.code === 'Space') {
                this.keys.space = true;
                if (!this.isDragging) this.dom.canvasArea.style.cursor = 'grab';
            }

            // Handled before the INPUT guard so they always beat the browser defaults
            // (Ctrl+S "save page", Ctrl+O "open file"), even while a field has focus.
            if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
                e.preventDefault();
                this.saveProject(e.shiftKey);
                return;
            }
            if ((e.ctrlKey || e.metaKey) && (e.key === 'o' || e.key === 'O')) {
                e.preventDefault();
                this.openProject();
                return;
            }

            if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
            // Nor may keys act on the job behind an open dialog.
            if (document.querySelector('.obj-modal-overlay:not(.hidden)') || views.main.classList.contains('hidden')) return;

            if (e.key === 'v' || e.key === 'V' || e.key === 'Escape') {
                this.setTool('select');
                if (this.isPolylineDrawing) {
                    this.cancelPolyline();
                }
            }
            if (e.key === 'r' || e.key === 'R') {
                this.setTool('rectangle');
            }
            if (e.key === 'c' || e.key === 'C') {
                this.setTool('circle');
            }
            if (e.key === 't' || e.key === 'T') {
                this.setTool('text');
            }
            if (e.key === 'p' || e.key === 'P') {
                this.setTool('polyline');
            }
            if (e.key === 'Delete' || e.key === 'Backspace') {
                this.deleteSelected();
            }
            if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
                e.preventDefault();
                this.undo();
            }
            if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) {
                e.preventDefault();
                this.redo();
            }
            if (e.key === '+' || e.key === '=') {
                const rect = this.dom.canvasArea.getBoundingClientRect();
                this.zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1.25);
            }
            if (e.key === '-' || e.key === '_') {
                const rect = this.dom.canvasArea.getBoundingClientRect();
                this.zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 0.8);
            }
            if (e.key === 'f' || e.key === 'F') {
                this.fitToView();
            }
        }

        onKeyUp(e) {
            if (e.code === 'Space') {
                this.keys.space = false;
                if (!this.isDragging) this.dom.canvasArea.style.cursor = '';
            }
        }

        // ---------- OBJECT INFO MODAL ----------

        objTypeLabel(obj) {
            const typeLabels = { image: 'Image', ellipse: 'Circle', rect: 'Box', text: 'Text', polyline: 'Polyline', vector: 'SVG drawing', shadetest: 'Shade test' };
            return isLineTest(obj) ? 'Line test' : typeLabels[obj.type] || 'Object';
        }

        onCanvasDblClick(e) {
            if (this.tool !== 'select') return;
            const w = this.screenToWorld(e.clientX, e.clientY);
            const obj = this.hitObject(w.x, w.y);
            if (!obj) return;
            this.selectObject(obj.id);
            this.openObjModal(obj);
            e.preventDefault();
        }

        openObjModal(obj) {
            this.objModalId = obj.id;
            this.dom.objModalName.value = obj.name || '';
            this.dom.objModalType.value = this.objTypeLabel(obj);
            this.dom.objModal.classList.remove('hidden');
            this.dom.objModalName.focus();
            this.dom.objModalName.select();
        }

        closeObjModal() {
            this.objModalId = null;
            this.dom.objModal.classList.add('hidden');
        }

        // ---------- READY TO EXPORT? ----------

        // What the export would do now: needs = visible items still missing a
        // number (they block it), ready = items that will burn.
        readiness() {
            const needs = [], ready = [], tests = [];
            for (const o of this.objects) {
                const st = S.state(o) === 'ready' && this.missingFont(o) ? 'needs' : S.state(o);
                if (o.type === 'shadetest') {
                    if (st !== 'hidden') tests.push(o);
                    continue;
                }
                if (st === 'needs') needs.push(o);
                else if (st === 'ready') ready.push(o);
            }
            const over = this.board ? [] : ready.concat(needs, tests).filter(o => {
                const b = this.footprint(o);
                return b.x < -0.01 || b.y < -0.01 || b.x + b.w > this.bed.x + 0.01 || b.y + b.h > this.bed.y + 0.01;
            });
            // With nothing else on the plate, the export button is for the test.
            const test = !needs.length && !ready.length ? tests.find(o => o.id === this.selectedId) || tests[0] : null;
            return { needs, ready, over, tests, test };
        }

        needsText(needs) {
            const noFont = needs.find(o => !S.needs(o).length);
            if (noFont) return `“${noFont.name}” uses a font this device doesn't have.`;
            return needs.length === 1 ? `“${needs[0].name}” still needs power and speed.`
                : `${needs.length} items still need power and speed.`;
        }

        // Labels in the list and the export step, patched in place so typing in
        // a number box never loses focus.
        updateReadiness() {
            if (!this.dom.exportBtn) return;
            const { needs, ready, over, tests, test } = this.readiness();
            for (const el of this.dom.layersList.querySelectorAll('.layer-item')) {
                const o = this.objects.find(x => x.id === Number(el.dataset.id));
                const label = el.querySelector('.item-state');
                if (!o || !label) continue;
                const noFont = S.state(o) === 'ready' && this.missingFont(o);
                const st = noFont ? 'needs' : S.state(o), left = S.needs(o).length;
                const on = o.type === 'vector' ? o.ops.filter(op => op.op !== 'off') : [o];
                label.className = `item-state ${st}`;
                label.textContent = st === 'hidden' ? 'Hidden, not exported'
                    : st === 'off' ? 'Nothing to burn'
                    : noFont ? 'Font not on this device'
                    : st === 'needs' ? (on.length > 1 ? `${left} of ${on.length} colours need numbers` : 'Needs numbers')
                    : on.length > 1 ? `${on.length} colours set`
                    : o.type === 'shadetest' ? 'Test, exported on its own'
                    : S.usesSections(o) ? `${o.shades.filter(s => s.power > 0).length} shades, up to ${fmt(S.peak(o).power)}%`
                    : `${fmt(on[0].power)}% at ${fmt(on[0].speed)} mm/min${(on[0].passes || 1) > 1 ? ` × ${on[0].passes}` : ''}`;
            }
            // An unburned section needs no speed.
            const picked = this.objects.find(x => x.id === this.selectedId);
            this.dom.panelBody.querySelectorAll('[data-shade-key="speed"]').forEach(el => {
                el.disabled = !!(picked && picked.shades && picked.shades[el.dataset.shade] && picked.shades[el.dataset.shade].power === 0);
            });
            this.dom.panelBody.querySelectorAll('[data-required]').forEach(el => el.classList.toggle('needs', this.isEmptyNumber(el)));
            this.updateColorNotes();
            this.dom.exportBtn.classList.toggle('blocked', needs.length > 0);
            this.dom.exportBtn.disabled = !needs.length && !ready.length && !test;
            this.dom.exportBtn.textContent = test ? `Export ${testName(test)}` : needs.length ? 'Set the missing numbers'
                : this.board ? 'Choose a position to export' : 'Export G-code';
            this.dom.exportStatus.textContent = needs.length ? this.needsText(needs)
                : test ? (S.needs(test).length ? `The ${testName(test)} has an empty number.` : `The ${testName(test)} is ready. Check its numbers first.`)
                : !ready.length ? 'Add something to burn first.'
                : `${ready.length} item${ready.length === 1 ? '' : 's'} ready with your numbers.${tests.length > 1 ? ' The tests are left out.' : tests.length ? ` The ${testName(tests[0])} is left out.` : ''}`;
            this.dom.exportStatus.className = `export-status ${needs.length ? 'needs' : ready.length ? 'ready' : ''}`;
            const warn = document.getElementById('export-warning');
            warn.textContent = over.length ? `${over.length === 1 ? `“${over[0].name}” goes` : `${over.length} items go`} past the edge of the build plate.` : '';
            this.dom.stepNumbers.classList.toggle('hidden', !this.objects.length);
            this.dom.canvasHint.classList.toggle('hidden', this.objects.length > 0);
        }

        // Open an item's card and put the cursor in its first empty number box.
        focusNumbers(obj) {
            if (!obj) return;
            if (this.selectedId !== obj.id) this.selectObject(obj.id);
            const el = Array.from(this.dom.panelBody.querySelectorAll('[data-required]')).find(x => this.isEmptyNumber(x))
                || (this.missingFont(obj) ? document.getElementById('prop-font') : null);
            if (!el) return;
            el.scrollIntoView({ block: 'center' });
            el.focus();
        }

        // A section may be 0 (left unburned); every other number must be above 0.
        isEmptyNumber(el) {
            const v = parseFloat(el.value);
            return !el.disabled && (el.dataset.shadeKey === 'power' ? !(v >= 0) : !(v > 0));
        }

        // Typed text -> stored value: null when a power or speed box is empty or
        // zero, undefined when the text should be ignored.
        readNumber(key, text) {
            const v = parseFloat(text);
            if (key === 'power' || key === 'speed') return v > 0 ? Math.min(v, key === 'power' ? 100 : 100000) : null;
            if (!Number.isFinite(v)) return undefined;
            if (key === 'passes') return Math.max(1, Math.min(100, Math.floor(v)));
            return Math.max(0.02, Math.min(2, v)); // interval
        }

        showStoredNumber(el) {
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj || !el.dataset) return;
            const { num, shade, test } = el.dataset;
            if (!num && shade == null && !test) return;
            const from = shade != null ? obj.shades[shade] : test ? obj.test : obj.type === 'vector' ? obj.ops[Number(el.dataset.vl)] : obj;
            const v = from && from[el.dataset.shadeKey || test || num];
            el.value = v == null ? '' : fmt(v);
        }

        // Power, speed, passes, job and preset of one item, as a single undo step.
        changeNumbers(obj, patch) {
            const cmd = { type: 'preset', objId: obj.id, oldPreset: obj.presetName, oldPower: obj.power, oldSpeed: obj.speed, oldMode: obj.mode, oldPasses: obj.passes };
            Object.assign(obj, patch);
            this.pushUndo(Object.assign(cmd, { newPreset: obj.presetName, newPower: obj.power, newSpeed: obj.speed, newMode: obj.mode, newPasses: obj.passes }));
            this.renderObjects();
            this.renderSelection();
        }

        // ---------- ITEM CARD ----------

        // Number boxes for one item, or for one colour (i) of an SVG.
        numbersHTML(n, i, passesOnly) {
            const box = (key, label, attrs, required) => `
                <label class="num-field"><span>${label}</span>
                    <input type="number" inputmode="decimal" ${attrs} data-num="${key}"${required ? ' data-required placeholder="Set this"' : ''}
                        ${i == null ? `id="prop-${key}"` : `data-vl="${i}" data-vk="${key}"`} value="${n[key] == null ? '' : fmt(n[key])}"></label>`;
            return `<div class="num-grid">
                ${passesOnly ? '' : box('power', 'Power (%)', 'min="0" max="100" step="any"', true)}
                ${passesOnly ? '' : box('speed', 'Speed (mm/min)', 'min="0" step="any"', true)}
                ${box('passes', 'Passes', 'min="1" step="1"')}
                ${i != null && n.op === 'fill' ? box('interval', 'Line gap (mm)', 'min="0.02" max="2" step="0.01"') : ''}
            </div>`;
        }

        // "Use a preset" list; nothing when no preset fits this job.
        presetSelectHTML(modes, current, attrs) {
            const groups = modes.filter(m => (this.presets[m] || []).length).map(m =>
                `<optgroup label="${m === 'cut' ? 'Lines and cuts' : 'Fills and pictures'}">${this.presets[m].map((p, k) =>
                    `<option value="${m}:${k}"${current && current === p.name ? ' selected' : ''}>${escapeHtml(p.name)}: ${fmt(p.power || 0)}% at ${fmt(p.speed || 0)}</option>`).join('')}</optgroup>`);
            return groups.length ? `<select class="preset-pick" aria-label="Use a preset" ${attrs}><option value="">Use a preset…</option>${groups.join('')}</select>` : '';
        }

        vectorNumbersHTML(obj) {
            return obj.layers.map((L, i) => {
                const op = obj.ops[i];
                const choices = L.kind === 'fill' ? [['fill', 'Fill in'], ['line', 'Line only'], ['through', 'Cut through'], ['off', "Don't burn"]] : [['line', 'Line only'], ['through', 'Cut through'], ['off', "Don't burn"]];
                const through = S.isThrough(obj, i), current = through ? 'through' : op.op;
                const same = obj.ops.filter(o => o.op === op.op).length > 1;
                return `
                <div class="vec-layer${op.op === 'off' ? ' off' : ''}">
                    <div class="vec-layer-head">
                        <span class="vec-swatch" style="background:${L.color}"></span>
                        <strong>${escapeHtml(colorName(L.color))} ${L.kind === 'fill' ? 'shapes' : 'lines'}</strong>
                    </div>
                    <div class="prop-mode-toggle${choices.length > 3 ? ' two-rows' : ''}">${choices.map(([v, t]) =>
                        `<button class="prop-mode-btn${current === v ? ' active' : ''}${v === 'through' ? ' through' : ''}" data-vop="${v}" data-vl="${i}">${t}</button>`).join('')}</div>
                    ${op.op === 'off' ? '' : `
                    ${this.numbersHTML(op, i)}
                    ${op.op === 'fill' ? this.colorNoteHTML(i) + `<p class="cut-tip" data-deep-note="${i}" role="status" hidden></p>` : ''}
                    ${through ? this.cutSuggestionHTML(i) : ''}
                    ${this.presetSelectHTML([op.op === 'fill' ? 'engrave' : 'cut'], op.presetName, `data-vl="${i}" data-vk="preset"`)}
                    <div class="card-links">
                        ${same ? `<button class="link-btn" data-card-act="copy" data-vl="${i}">Use for all ${op.op === 'fill' ? 'filled' : 'line'} colours</button>` : ''}
                        <button class="link-btn" data-card-act="save-preset" data-vl="${i}">Save as preset</button>
                    </div>`}
                </div>`;
            }).join('');
        }

        // Pictures from older projects get their contrast copy made here.
        async setContrast(obj, on) {
            if (on && !obj.contrastHref) {
                const source = obj.grayscaleHref || obj.href, img = new Image();
                img.src = source;
                try { await img.decode(); } catch { alert('The picture could not be read.'); this.updatePropertiesPanel(); return; }
                const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
                const w = canvas.width = img.naturalWidth, h = canvas.height = img.naturalHeight;
                ctx.drawImage(img, 0, 0);
                const pixels = ctx.getImageData(0, 0, w, h);
                S.boostContrast(pixels.data, w, h);
                ctx.putImageData(pixels, 0, 0);
                // Cropped or undone while loading: that picture needs its own copy.
                if ((obj.grayscaleHref || obj.href) !== source) return this.setContrast(obj, on);
                obj.contrastHref = canvas.toDataURL('image/png');
            }
            if (obj.contrast !== on) {
                this.pushUndo({ type: 'property', objId: obj.id, prop: 'contrast', oldVal: obj.contrast, newVal: on });
                obj.contrast = on;
            }
            this.renderObjects();
            this.renderSelection();
            this.updatePropertiesPanel();
        }

        // Mixes the greys again from the colours. Projects from before the colours
        // were kept ask for the photo once; it takes the same place and numbers.
        async setPinks(obj, on) {
            const back = () => this.updatePropertiesPanel();
            const load = async href => { const img = new Image(); img.src = href; await img.decode(); return img; };
            const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
            try {
                if (obj.colorHref) {
                    const img = await load(obj.colorHref);
                    canvas.width = img.naturalWidth;
                    canvas.height = img.naturalHeight;
                    ctx.drawImage(img, 0, 0);
                } else {
                    back();
                    const file = await new Promise(resolve => {
                        const input = document.createElement('input');
                        input.type = 'file';
                        input.accept = 'image/*';
                        input.onchange = () => resolve(input.files[0]);
                        input.oncancel = () => resolve(null);
                        input.click();
                    });
                    if (!file) return;
                    const url = URL.createObjectURL(file);
                    const img = await load(url).finally(() => URL.revokeObjectURL(url));
                    canvas.width = img.naturalWidth;
                    canvas.height = img.naturalHeight;
                    ctx.drawImage(img, 0, 0);
                    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
                    if (!S.hasColor(pixels.data)) { alert('This photo has no colours, so there are no pinks to make lighter.'); return; }
                    // The same photo, whole or without its blank edges: whichever has the item's shape.
                    const off = b => Math.abs(Math.log(b.width / b.height / (obj.pxWidth / obj.pxHeight)));
                    const part = [getVisibleImageBounds(pixels), getArtBounds(pixels)].filter(Boolean).sort((a, b) => off(a) - off(b))[0];
                    if (!part || off(part) > 0.02) { alert('This photo has a different shape from the picture here. Pick the photo you used before, or add it as a new picture.'); return; }
                    const ratio = Math.min(1, 800 / Math.max(part.width, part.height));
                    canvas.width = Math.max(1, Math.round(part.width * ratio));
                    canvas.height = Math.max(1, Math.round(part.height * ratio));
                    ctx.drawImage(img, part.x, part.y, part.width, part.height, 0, 0, canvas.width, canvas.height);
                }
            } catch {
                alert('The picture could not be read.');
                back();
                return;
            }
            // Removed or replaced while the picture was being read: leave it.
            if (!this.objects.includes(obj)) return;
            const { colorHref, ...copies } = pictureCopies(canvas, on);
            this.replaceCropped(obj, { ...obj, ...copies, colorHref: obj.colorHref || colorHref, pinks: on, ditherAlphaPreserved: true,
                pxWidth: canvas.width, pxHeight: canvas.height }, '');
        }

        pictureStyleHTML(obj) {
            const pinks = obj.colorHref === null ? '' : `<label class="board-check"><input type="checkbox" data-pinks${obj.pinks ? ' checked' : ''}> Make pinks lighter (tongues, lips)${obj.colorHref ? '' : ': asks for the colour photo again'}</label>`;
            const contrast = `<label class="board-check"><input type="checkbox" data-contrast${obj.contrast ? ' checked' : ''}> More contrast (deeper darks, more bare wood)</label>`;
            if (!S.usesSections(obj)) {
                return `<p class="panel-hint">${obj.engraveMode === 'grayscale'
                    ? 'Power follows the picture: black burns at your full power, lighter greys at less, white not at all.'
                    : 'One power. Closer or wider dots make the greys.'}</p>
                    ${obj.engraveMode === 'grayscale' ? contrast : ''}
                    ${pinks}
                    <button class="btn-quiet" data-card-act="calc-fast">Calculate fast, good-looking settings</button>`;
            }
            const n = obj.shades.length;
            return `
                <p class="panel-hint">The greys are split into sections, each with its own power and speed. Power 0 leaves a section unburned.</p>
                ${contrast}
                ${pinks}
                <label class="num-field shade-count"><span>Sections</span>
                    <select class="preset-pick" data-shade-count>${[2, 3, 4, 5, 6, 7, 8].map(k => `<option${k === n ? ' selected' : ''}>${k}</option>`).join('')}</select></label>
                <div class="shade-list">
                    <div class="shade-row shade-head"><span></span><span></span><span>Power (%)</span><span>mm/min</span></div>
                    ${obj.shades.map((s, i) => `
                    <div class="shade-row">
                        <button class="shade-swatch" data-card-act="pick-color" data-vl="${i}" data-color-chip="${i}" data-grey="rgb(${Array(3).fill(Math.round(i / (n - 1) * 255)).join()})" title="Pick a wood colour" aria-label="Pick a wood colour for section ${i + 1}"></button>
                        <span>${i === 0 ? 'Darkest' : i === n - 1 ? 'Lightest' : `Shade ${i + 1}`} <em data-color-note="${i}"></em></span>
                        ${[['power', 'max="100"', 'Power (%)'], ['speed', '', 'Speed (mm/min)']].map(([key, max, label]) => `
                        <input type="number" inputmode="decimal" min="0" ${max} step="any" data-required data-shade="${i}" data-shade-key="${key}" placeholder="Set" value="${s[key] == null ? '' : fmt(s[key])}" aria-label="${label} for section ${i + 1}">`).join('')}
                    </div>`).join('')}
                </div>
                <p class="panel-hint">Click a square to pick a colour from your wood. “est.” means the colour is estimated.</p>
                <button class="btn-quiet" data-card-act="calc-fast">Calculate fast, good-looking settings</button>
                <button class="btn-quiet" data-card-act="calc-best">Calculate most contrast</button>
                ${this.wood.mm ? '' : '<p class="panel-hint">Enter your board thickness under Your wood, so Calculate can leave out powers that could cut through a thin board.</p>'}
                ${this.calcNote && this.calcNote.shades === obj.shades ? `<p class="panel-hint calc-note" role="status">${escapeHtml(this.calcNote.text)}</p>` : ''}
                ${n > 2 ? '<button class="btn-quiet" data-card-act="even">Space the middle ones evenly</button>' : ''}`;
        }

        // ---------- SHADE TEST ----------

        // A labelled grid of filled patches: power goes up from left to right,
        // one row per speed. Patches use the same line gap as pictures, so a
        // patch looks the way a picture burned with its numbers will.
        addShadeTest(from) {
            const pick = o => { const n = o && o.type !== 'shadetest' ? S.fillNumbers(o) : null; return S.isSet(n) ? n : null; };
            const source = [from, this.objects.find(o => o.id === this.selectedId), ...this.objects.filter(o => o.type === 'image'), ...this.objects].find(pick);
            this.addObject({ type: 'shadetest', mode: 'engrave', x: 5, y: 0, test: { ...S.testDefaults(pick(source)), source: source ? source.name : '' } }, true);
            this.placeTest();
        }

        // Outlined squares: shows how lines look and which numbers cut through.
        addLineTest() {
            this.addObject({ type: 'shadetest', mode: 'cut', x: 5, y: 0, test: S.lineTestDefaults() }, true);
            this.placeTest();
        }

        // Finishes adding the newest item, a test.
        placeTest() {
            const obj = this.objects[this.objects.length - 1];
            // Front left of the plate, where scrap is easy to place.
            // The next one goes above the tests already there, while there is room.
            const floor = Math.min(this.bed.y, ...this.objects.filter(o => o !== obj && o.type === 'shadetest').map(o => this.rotatedBBox(o).y));
            obj.y = floor - obj.height - 5 >= 5 ? floor - obj.height - 5 : Math.max(5, this.bed.y - obj.height - 5);
            this.pushUndo({ type: 'add', obj: this.snapshotObject(obj) });
            this.renderObjects();
            this.renderSelection();
            this.updatePropertiesPanel();
            this.dom.panelBody.scrollIntoView({ block: 'nearest' });
        }

        sizeShadeTest(obj) {
            const t = obj.test;
            obj.width = 11 + t.steps * (t.patch + testGap(t));
            obj.height = 5 + t.rows * (t.patch + testGap(t));
        }

        // Patches and labels as plain boxes and texts, not turned yet.
        shadeTestLayout(obj) {
            const t = obj.test, grid = S.testGrid(t);
            if (!grid) return [];
            const parts = [], pitch = t.patch + testGap(t);
            // Labels use the middle power and the slowest speed, to stay readable.
            const ink = { mode: 'engrave', power: grid.powers[Math.floor(grid.powers.length / 2)], speed: Math.min(...grid.speeds), passes: t.passes };
            // Cutting speeds would scorch filled letters: burn those faster, once.
            if (t.lines) Object.assign(ink, { speed: Math.round(Math.max(ink.speed, ink.power / 0.03)), passes: 1 });
            const label = (text, x, y) => {
                const o = { type: 'text', text, fontSize: 2.5, x, y, ...ink };
                this.measureTextObject(o);
                parts.push(o);
            };
            grid.powers.forEach((p, c) => label(`${fmt(p)}%`, obj.x + 11 + c * pitch, obj.y));
            grid.speeds.forEach((speed, r) => {
                const y = obj.y + 5 + r * pitch;
                label(String(speed), obj.x, y + (t.patch - 3) / 2);
                grid.powers.forEach((power, c) => parts.push({ type: 'rect', mode: t.lines ? 'cut' : 'engrave', x: obj.x + 11 + c * pitch, y, width: t.patch, height: t.patch, power, speed, passes: t.passes }));
            });
            return parts;
        }

        // The same parts turned with the test: each turns about its own middle.
        shadeTestParts(obj) {
            return this.shadeTestLayout(obj).map(p => {
                const c = this.toWorld(obj, p.x + p.width / 2, p.y + p.height / 2);
                return { ...p, x: c.x - p.width / 2, y: c.y - p.height / 2, rotation: obj.rotation || 0 };
            });
        }

        shadeTestToSVG(o, rt) {
            const parts = this.shadeTestLayout(o), wood = this.currentWood();
            const ink = p => {
                if (o.test.lines) return `fill="none" stroke="#2b1a0e" stroke-width="0.3" stroke-opacity="${fmt(Math.max(0.15, Math.sqrt(dose(p) / most)))}"`;
                const hit = this.woodColor(p);
                return hit ? `fill="${hit.color}"` : `fill="#2b1a0e" fill-opacity="${fmt(dose(p) / most)}"`;
            };
            const dose = p => p.power / p.speed, most = Math.max(...parts.filter(p => p.type === 'rect').map(dose));
            return `<g class="cad-object"${rt} data-id="${o.id}">
                <rect x="${fmt(o.x)}" y="${fmt(o.y)}" width="${fmt(o.width)}" height="${fmt(o.height)}" fill="${wood && wood.swatches.length ? wood.base : '#efe2c8'}"/>${parts.map(p => p.type === 'rect'
                    ? `<rect x="${fmt(p.x)}" y="${fmt(p.y)}" width="${fmt(p.width)}" height="${fmt(p.height)}" ${ink(p)}/>`
                    : `<text x="${fmt(p.x)}" y="${fmt(p.y + p.fontSize)}" font-family="sans-serif" font-size="${fmt(p.fontSize)}" fill="#2b1a0e">${escapeHtml(p.text)}</text>`).join('')}</g>`;
        }

        shadeTestHTML(obj) {
            const t = obj.test;
            const box = (key, label, attrs, required) => `
                <label class="num-field"><span>${label}</span>
                    <input type="number" inputmode="decimal" ${attrs} data-test="${key}"${required ? ' data-required placeholder="Set this"' : ''} value="${t[key] == null ? '' : fmt(t[key])}"></label>`;
            return `
                <p class="panel-hint">${t.lines ? 'Outlined squares: more power to the right, one row per speed. Squares that drop out were cut through. A wide starting range, not tuned to your laser. Burn it on scrap of the wood you will cut and stay with the laser.</p>' : `${t.source ? `Filled in from “${escapeHtml(t.source)}”.` : 'A wide starting range, not tuned to your laser: lower the power if yours is strong.'} Burn it on scrap of the same material and stay with the laser.</p>`}
                <div class="num-grid">
                    ${box('from', t.lines ? 'Lowest power (%)' : 'Lightest power (%)', 'min="0" max="100" step="any"', true)}
                    ${box('to', t.lines ? 'Highest power (%)' : 'Darkest power (%)', 'min="0" max="100" step="any"', true)}
                    ${box('steps', t.lines ? 'Powers to try' : 'Shades', 'min="2" max="20" step="1"')}
                    ${box('rows', 'Speeds to try', 'min="1" max="8" step="1"')}
                    ${t.rows > 1 ? box('slow', 'Slowest (mm/min)', 'min="0" step="any"', true) : ''}
                    ${box('fast', t.rows > 1 ? 'Fastest (mm/min)' : 'Speed (mm/min)', 'min="0" step="any"', true)}
                    ${box('passes', 'Passes', 'min="1" step="1"')}
                    ${box('patch', 'Square size (mm)', 'min="8" max="30" step="1"')}
                </div>
                <button class="btn-quiet" data-card-act="export-test">Export only this test</button>
                ${this.board ? '<p class="panel-hint">Tiling is on: the test is exported for the front left of one build plate.</p>' : ''}`;
        }

        onShadeTestInput(obj, el) {
            const key = el.dataset.test, v = parseFloat(el.value);
            const limits = { steps: [2, 20], rows: [1, 8], passes: [1, 100], patch: [8, 30] }[key];
            let value;
            if (limits) {
                if (!Number.isFinite(v)) return;
                value = Math.max(limits[0], Math.min(limits[1], Math.round(v)));
            } else value = this.readNumber(key === 'from' || key === 'to' ? 'power' : 'speed', el.value);
            if (value === obj.test[key]) return;
            const test = { ...obj.test, [key]: value };
            // One row has one speed; more rows start at half of it.
            if (test.rows === 1) test.slow = test.fast;
            else if (obj.test.rows === 1 && test.fast) test.slow = Math.max(1, Math.round(test.fast / 2));
            this.pushUndo({ type: 'property', objId: obj.id, prop: 'test', oldVal: obj.test, newVal: test });
            const rowsShown = (obj.test.rows > 1) !== (test.rows > 1);
            obj.test = test;
            this.sizeShadeTest(obj);
            if (rowsShown) {
                this.updatePropertiesPanel();
                const again = this.dom.panelBody.querySelector('[data-test="rows"]');
                if (again) again.focus();
            }
            this.renderObjects();
            this.renderSelection();
        }

        async exportShadeTest(obj) {
            if (S.needs(obj).length) { this.focusNumbers(obj); return; }
            const app = Object.create(this);
            let test = obj;
            if (this.board) {
                app.bed = { ...this.laser };
                test = { ...obj, rotation: 0, x: 5, y: Math.max(0, this.laser.y - obj.height - 5) };
            }
            const b = app.rotatedBBox(test);
            if (b.x < -0.01 || b.y < -0.01 || b.x + b.w > app.bed.x + 0.01 || b.y + b.h > app.bed.y + 0.01) {
                alert(`The ${testName(test)} goes past the edge of the build plate. Move it, or use fewer or smaller squares.`);
                return;
            }
            if (app.testTooClose(test) && !confirm('This test is so close to the edge of the build plate that the laser has no room to run past the squares, so their edges can burn too deep. Move it away from the edge to fix that.\n\nExport it anyway?')) return;
            await this.saveGC(await app.jobGcode([test]), isLineTest(test) ? 'line-test.gc' : 'shade-test.gc');
            if (isLineTest(test)) return;
            // So that a photo of it can be read later, without the project.
            try { localStorage.setItem(LAST_TEST_KEY, JSON.stringify(obj.test)); } catch (_e) {}
        }

        // Whether the plate's edge leaves a row less than 5 mm (more when fast) to
        // run past its squares.
        testTooClose(obj) {
            const t = obj.test;
            if (t.lines) return false;
            const left = obj.x + 11, right = obj.x + obj.width - testGap(t), need = Math.max(5, runUpLength(Math.max(t.slow, t.fast)));
            return [obj.y + 5, obj.y + obj.height].some(y =>
                left - this.runUp(obj, left, y, -1, need) < need - 0.01 || this.runUp(obj, right, y, 1, need) - right < need - 0.01);
        }

        onShadeInput(obj, el) {
            const i = Number(el.dataset.shade), key = el.dataset.shadeKey;
            // Unlike elsewhere, a typed power of 0 means something: unburned.
            const value = key === 'power' && parseFloat(el.value) === 0 ? 0 : this.readNumber(key, el.value);
            if (obj.shades[i][key] !== value) this.setShades(obj, obj.shades.map((s, k) => k === i ? { ...s, [key]: value } : s));
        }

        setShades(obj, shades) {
            this.pushUndo({ type: 'property', objId: obj.id, prop: 'shades', oldVal: obj.shades, newVal: shades });
            obj.shades = shades;
            this.renderObjects();
            this.renderSelection();
        }

        // Settings of the selected item. The element sits inside its card in the
        // list (renderLayersPanel puts it there): numbers first, the rest folded.
        updatePropertiesPanel() {
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj) {
                this.dom.panelBody.innerHTML = '';
                return;
            }
            const section = (id, title, body) => `
                <details class="item-section" data-section="${id}"${this.openSections.has(id) ? ' open' : ''}>
                    <summary>${title}</summary><div class="item-section-body">${body}</div>
                </details>`;
            const field = (id, label, value, attrs) => `<div class="prop-row"><label for="${id}">${label}</label><input type="number" id="${id}" step="0.1" value="${fmt(value)}" ${attrs || ''}></div>`;
            const toggle = (attr, current, choices) => `<div class="prop-mode-toggle">${choices.map(([v, t]) =>
                `<button class="prop-mode-btn${current === v ? ' active' : ''}" data-${attr}="${v}">${t}</button>`).join('')}</div>`;

            let numbers;
            const cut = S.usesSections(obj);
            if (obj.type === 'shadetest') {
                numbers = this.shadeTestHTML(obj);
            } else if (obj.type === 'vector') {
                numbers = (obj.warnings || []).map(w => `<p class="needs-note">${escapeHtml(w)}</p>`).join('') + this.vectorNumbersHTML(obj);
            } else {
                const shape = obj.type === 'rect' || obj.type === 'ellipse';
                numbers = `
                    ${obj.type === 'text' ? `
                    <div class="prop-row"><label for="prop-text">Text</label><input type="text" id="prop-text" value="${escapeHtml(obj.text || '')}"></div>
                    ${this.fontSelectHTML(obj)}
                    ${field('prop-fontsize', 'Letter size (mm)', obj.fontSize || 10)}` : ''}
                    ${shape || obj.type === 'polyline' ? toggle('set-mode', S.isThrough(obj) ? 'through' : obj.type === 'polyline' ? 'cut' : obj.mode,
                        [['through', 'Cut through'], ['cut', 'Line only'], ...(shape ? [['engrave', 'Fill in']] : [])]) : ''}
                    ${obj.type === 'image' ? toggle('set-style', obj.engraveMode, [['dither', 'Dots'], ['grayscale', 'Smooth'], ['sections', 'Sections']]) + this.pictureStyleHTML(obj) : ''}
                    ${this.numbersHTML(obj, null, cut)}
                    ${!cut && S.fillNumbers(obj) || S.usesSections(obj) ? '<p class="cut-tip" data-deep-note="0" role="status" hidden></p>' : ''}
                    ${!cut && S.fillNumbers(obj) ? this.colorNoteHTML(0) : ''}
                    ${S.isThrough(obj) ? this.cutSuggestionHTML(0) : ''}
                    ${cut ? '' : this.presetSelectHTML(obj.type === 'image' ? ['engrave'] : shape ? [obj.mode === 'engrave' ? 'engrave' : 'cut'] : ['cut', 'engrave'], obj.presetName, 'id="prop-preset"')}
                    <div class="card-links">
                        ${cut ? '' : '<button class="link-btn" data-card-act="save-preset">Save as preset</button>'}
                        ${obj.type === 'image' ? '<button class="link-btn" data-card-act="shade-test">Shade test with these numbers</button>' : ''}
                    </div>`;
            }

            const locked = obj.type === 'text' || obj.type === 'shadetest' ? 'disabled' : '';
            const scale = obj.type === 'vector' ? obj.width / obj.natW : 1;
            const size = section('size', 'Size and position', `
                ${obj.type === 'polyline' ? '' : `
                <div class="field-pair">${field('prop-w', 'Width (mm)', obj.width, locked)}${field('prop-h', 'Length (mm)', obj.height, locked)}</div>
                ${Math.abs(scale - 1) > 0.0005 ? `<p class="panel-hint">${fmt(scale * 100)}% of the file's own size.</p>` : ''}
                <div class="field-pair">${field('prop-x', 'From left (mm)', obj.x)}${field('prop-y', 'From top (mm)', obj.y)}</div>`}
                ${obj.type === 'image' || obj.type === 'vector' ? '<button class="btn-quiet" data-card-act="crop">Crop blank edges</button><p class="panel-hint" id="crop-status" role="status"></p>' : ''}
                ${field('prop-rotation', 'Turned (degrees)', normalizeAngle(obj.rotation || 0))}
                <div class="rot-quick">
                    <button class="rot-btn" data-rotate="-90">↺ 90°</button>
                    <button class="rot-btn" data-rotate="90">↻ 90°</button>
                    <button class="rot-btn" data-rotate-reset="1">Straighten</button>
                </div>
                <div class="align-grid" role="group" aria-label="Move to the edge or middle of the build plate">
                    ${[['left', 'Left'], ['hcenter', 'Centre'], ['right', 'Right'], ['top', 'Back'], ['vcenter', 'Middle'], ['bottom', 'Front']].map(([a, t]) => `<button class="align-btn" data-align="${a}">${t}</button>`).join('')}
                </div>`);

            const picture = obj.type !== 'image' ? '' : section('outline', 'Trace around the picture', `
                <div class="field-pair">
                    ${field('outline-padding', 'Gap (mm)', 2, 'min="0" max="100"')}
                    ${field('outline-threshold', 'White cut-off', 245, 'min="1" max="255"').replace('step="0.1"', 'step="1"')}
                </div>
                <p class="panel-hint">Adds a separate line around the subject, for cutting it out. Lower the white cut-off to remove more background.</p>
                <button class="btn-quiet" id="btn-outline">Make outline</button>
                <p class="panel-hint" id="outline-status" role="status"></p>`) + section('sessions', 'Engrave in two sessions', `
                <div class="prop-row">
                    <label for="prop-session-split">Top section (%)</label>
                    <input id="prop-session-split" type="number" min="1" max="99" step="1" required value="${fmt(obj.sessionSplit || 50)}">
                </div>
                <p class="panel-hint">The dashed gold line shows the split. Download both files with the same settings and keep the material in place.</p>
                <button class="btn-quiet" data-export-session="1">Download session 1 (top)</button>
                <button class="btn-quiet" data-export-session="2">Download session 2 (bottom)</button>
                <p class="panel-hint" id="session-status" role="status">These files hold only this picture.</p>
                <label class="board-check"><input id="prop-pause-split" type="checkbox"${obj.pauseAtSplit ? ' checked' : ''}> Or pause at the split in the normal export</label>
                <p class="panel-hint">The laser turns off until you resume it (M0). Falcon SD-card button resume is unverified: test a small job first and keep the power on.</p>`);

            const last = this.undoStack[this.undoStack.length - 1];
            const cropped = last && last.type === 'crop' && last.after.id === obj.id;
            this.dom.panelBody.innerHTML = `
                ${cropped && last.note ? `<p class="panel-hint">${last.note}</p>` : ''}
                <div class="item-numbers">${numbers}</div>
                ${size}${picture}
                <div class="card-links card-end">
                    <button class="link-btn" data-card-act="duplicate">Duplicate</button>
                    <button class="link-btn danger" id="btn-delete">Delete</button>
                </div>`;
            this.updateReadiness();
        }


        updatePropInputs() {
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj) return;
            const x = document.getElementById('prop-x');
            const y = document.getElementById('prop-y');
            const w = document.getElementById('prop-w');
            const h = document.getElementById('prop-h');
            const text = document.getElementById('prop-text');
            const fontSize = document.getElementById('prop-fontsize');
            if (x) x.value = fmt(obj.x);
            if (y) y.value = fmt(obj.y);
            if (w) w.value = fmt(obj.width);
            if (h) h.value = fmt(obj.height);
            if (text) text.value = obj.text || '';
            if (fontSize) fontSize.value = fmt(obj.fontSize || 10);
            const rotation = document.getElementById('prop-rotation');
            // Don't fight the user while they're typing in the field.
            if (rotation && document.activeElement !== rotation) {
                rotation.value = fmt(normalizeAngle(obj.rotation || 0));
            }
        }

        onPropInput(e) {
            if (!this.selectedId) return;
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj) return;
            if (obj.type === 'vector' && e.target.dataset.vk) {
                this.onVectorLayerInput(obj, e.target);
                return;
            }
            if (e.target.dataset.shade != null) { this.onShadeInput(obj, e.target); return; }
            if (e.target.dataset.test) { this.onShadeTestInput(obj, e.target); return; }
            if (e.target.dataset.pinks != null) { this.setPinks(obj, e.target.checked); return; }
            if (e.target.dataset.contrast != null) { this.setContrast(obj, e.target.checked); return; }
            if (e.target.dataset.shadeCount != null) {
                this.setShades(obj, S.resizeShades(obj.shades, Number(e.target.value)));
                this.updatePropertiesPanel();
                return;
            }
            const id = e.target.id;
            if (id === 'prop-preset') {
                const [mode, idx] = e.target.value.split(':');
                const p = (this.presets[mode] || [])[Number(idx)];
                this.changeNumbers(obj, p
                    ? { presetName: p.name, power: p.power, speed: p.speed, passes: p.passes || 1, ...(obj.type === 'image' ? {} : { mode }) }
                    : { presetName: '' });
                this.updatePropertiesPanel();
                return;
            }
            if (id === 'prop-power' || id === 'prop-speed' || id === 'prop-passes') {
                const key = id.slice(5), v = this.readNumber(key, e.target.value);
                if (v === undefined || v === obj[key]) return;
                this.changeNumbers(obj, { [key]: v, presetName: '' });
                const preset = document.getElementById('prop-preset');
                if (preset) preset.value = '';
                return;
            }
            if (id === 'prop-font') { this.setFont(obj, e.target.value); return; }
            if (id === 'prop-text') {
                const oldText = obj.text;
                obj.text = e.target.value;
                this.measureTextObject(obj);
                this.pushUndo({ type: 'property', objId: obj.id, prop: 'text', oldVal: oldText, newVal: obj.text });
                this.renderObjects();
                this.renderSelection();
                this.updatePropInputs();
                return;
            }
            if (id === 'prop-fontsize') {
                const oldVal = obj.fontSize;
                const val = parseFloat(e.target.value);
                if (!isFinite(val)) return;
                obj.fontSize = Math.max(1, val);
                this.measureTextObject(obj);
                this.pushUndo({ type: 'property', objId: obj.id, prop: 'fontSize', oldVal, newVal: obj.fontSize });
                this.renderObjects();
                this.renderSelection();
                return;
            }
            if (id === 'prop-rotation') {
                const val = parseFloat(e.target.value);
                if (!isFinite(val)) return;
                const oldVal = obj.rotation || 0;
                obj.rotation = normalizeAngle(val);
                dlog('rotate', `"${obj.name}" set to ${fmt(obj.rotation)}° via panel`);
                this.pushUndo({ type: 'property', objId: obj.id, prop: 'rotation', oldVal, newVal: obj.rotation });
                this.renderObjects();
                this.renderSelection();
                return;
            }
            const val = parseFloat(e.target.value);
            if (!isFinite(val)) return;
            const propMap = { 'prop-x': 'x', 'prop-y': 'y', 'prop-w': 'width', 'prop-h': 'height', 'prop-session-split': 'sessionSplit' };
            const prop = propMap[id];
            if (!prop) return;
            if ((obj.type === 'image' || obj.type === 'vector') && (id === 'prop-w' || id === 'prop-h')) {
                const oldW = obj.width, oldH = obj.height;
                const scale = Math.max(0.1 / oldW, 0.1 / oldH,
                    val / (id === 'prop-w' ? oldW : oldH));
                obj.width = oldW * scale;
                obj.height = oldH * scale;
                this.pushUndo({ type: 'resize', objId: obj.id,
                    oldX: obj.x, oldY: obj.y, oldW, oldH,
                    newX: obj.x, newY: obj.y, newW: obj.width, newH: obj.height });
                const linkedInput = document.getElementById(id === 'prop-w' ? 'prop-h' : 'prop-w');
                if (linkedInput) linkedInput.value = fmt(id === 'prop-w' ? obj.height : obj.width);
                this.renderObjects();
                this.renderSelection();
                return;
            }
            const oldVal = obj[prop];
            if (id === 'prop-w') obj.width = Math.max(0.1, val);
            else if (id === 'prop-h') obj.height = Math.max(0.1, val);
            else if (id === 'prop-session-split') obj.sessionSplit = Math.max(1, Math.min(99, Math.round(val)));
            else obj[prop] = val;
            this.pushUndo({ type: 'property', objId: obj.id, prop, oldVal, newVal: obj[prop] });
            this.renderObjects();
            this.renderSelection();
        }

        onPropChange(e) {
            const vopBtn = e.target.closest ? e.target.closest('[data-vop]') : null;
            if (vopBtn) {
                const obj = this.objects.find(o => o.id === this.selectedId), i = Number(vopBtn.dataset.vl);
                const vop = vopBtn.dataset.vop, next = vop === 'through' ? 'line' : vop;
                if (obj && obj.type === 'vector' && (obj.ops[i].op !== next || S.isThrough(obj, i) !== (vop === 'through'))) {
                    this.setVectorOps(obj, obj.ops.map((op, k) => k !== i ? op
                        : { ...(op.op === next ? op : S.switchOp(op, next)), ...(next === 'line' ? { through: vop === 'through' } : {}) }));
                }
                return;
            }
            const act = e.target.dataset.cardAct;
            if (act) {
                const obj = this.objects.find(o => o.id === this.selectedId), i = Number(e.target.dataset.vl) || 0;
                if (!obj) return;
                if (act === 'duplicate') { this.duplicateLayer(obj.id); return; }
                if (act === 'export-test') { this.exportShadeTest(obj); return; }
                if (act === 'pick-color') { this.openColors({ id: obj.id, i }); return; }
                if (act === 'calc-fast' || act === 'calc-best') { this.matchWood(obj, act === 'calc-fast'); return; }
                if (act === 'use-cut') { this.useCutSuggestion(obj, i); return; }
                if (act === 'add-font') { document.getElementById('font-input').click(); return; }
                if (act === 'device-fonts') { this.showDeviceFonts(); return; }
                if (act === 'crop') { this.cropBlank(obj, e.target); return; }
                if (act === 'even') {
                    const shades = S.evenShades(obj.shades);
                    if (!shades) { this.focusNumbers(obj); return; }
                    this.setShades(obj, shades);
                    this.updatePropertiesPanel();
                    return;
                }
                if (act === 'shade-test') {
                    if (S.isSet(S.fillNumbers(obj))) this.addShadeTest(obj);
                    else this.focusNumbers(obj);
                    return;
                }
                const from = obj.type === 'vector' ? obj.ops[i] : obj;
                if (!S.isSet(from)) { this.focusNumbers(obj); return; }
                if (act === 'copy') {
                    this.setVectorOps(obj, obj.ops.map(op => op.op === from.op ? { ...from } : op));
                } else if (act === 'save-preset') {
                    const fill = obj.type === 'vector' ? from.op === 'fill' : obj.mode === 'engrave';
                    this.openPresets();
                    this.showPresetDialog({ mode: fill ? 'engrave' : 'cut', power: from.power, speed: from.speed, passes: from.passes || 1 });
                }
                return;
            }
            if (e.target.id === 'prop-pause-split') {
                const obj = this.objects.find(o => o.id === this.selectedId);
                if (!obj) return;
                const oldVal = obj.pauseAtSplit;
                obj.pauseAtSplit = e.target.checked;
                this.updateTimeEstimate();
                this.pushUndo({ type: 'property', objId: obj.id, prop: 'pauseAtSplit', oldVal, newVal: obj.pauseAtSplit });
                return;
            }
            if (e.target.dataset.exportSession) {
                this.exportImageSession(Number(e.target.dataset.exportSession), e.target);
                return;
            }
            if (e.target.id === 'btn-outline') {
                this.outlineSelectedImage();
                return;
            }
            if (e.target.id === 'btn-delete') {
                this.deleteSelected();
                return;
            }
            const rotBtn = e.target.closest ? e.target.closest('.rot-btn') : null;
            if (rotBtn) {
                if (rotBtn.dataset.rotateReset) {
                    const obj = this.objects.find(o => o.id === this.selectedId);
                    if (obj && (obj.rotation || 0) !== 0) {
                        const oldVal = obj.rotation || 0;
                        obj.rotation = 0;
                        dlog('rotate', `"${obj.name}" reset ${fmt(oldVal)}° -> 0°`);
                        this.pushUndo({ type: 'property', objId: obj.id, prop: 'rotation', oldVal, newVal: 0 });
                        this.renderObjects();
                        this.renderSelection();
                        this.updatePropInputs();
                    }
                } else {
                    this.rotateSelectedBy(parseFloat(rotBtn.dataset.rotate));
                }
                return;
            }
            if (e.target.classList.contains('prop-mode-btn')) {
                if (!this.selectedId) return;
                const obj = this.objects.find(o => o.id === this.selectedId);
                if (!obj) return;
                const newStyle = e.target.dataset.setStyle;
                if (newStyle && obj.type === 'image') {
                    const oldStyle = obj.engraveMode;
                    if (newStyle === 'sections' && !obj.shades) obj.shades = S.blankShades(4, obj.speed);
                    obj.engraveMode = newStyle;
                    this.pushUndo({ type: 'property', objId: obj.id, prop: 'engraveMode', oldVal: oldStyle, newVal: newStyle });
                    this.updatePropertiesPanel();
                    this.renderObjects();
                }
                const picked = e.target.dataset.setMode, newMode = picked === 'through' ? 'cut' : picked;
                if (newMode === 'cut' && S.isThrough({ ...obj, mode: 'cut' }) !== (picked === 'through')) {
                    this.pushUndo({ type: 'property', objId: obj.id, prop: 'through', oldVal: obj.through, newVal: picked === 'through' });
                    obj.through = picked === 'through';
                    this.updatePropertiesPanel();
                    this.renderObjects();
                }
                if (newMode && obj.type !== 'image' && obj.type !== 'polyline' && newMode !== obj.mode) {
                    // Outline and fill need different numbers: start them empty.
                    this.changeNumbers(obj, { mode: newMode, power: null, speed: null, passes: 1, presetName: '' });
                    this.updatePropertiesPanel();
                }
                return;
            }
            if (e.target.classList.contains('align-btn')) {
                this.alignObject(e.target.dataset.align);
                return;
            }
        }

        // ---------- PRESETS ----------

        async outlineSelectedImage() {
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj || obj.type !== 'image') return;
            const paddingInput = document.getElementById('outline-padding');
            const thresholdInput = document.getElementById('outline-threshold');
            if (!paddingInput.reportValidity() || !thresholdInput.reportValidity()) return;
            const padding = Number(paddingInput.value);
            const threshold = Number(thresholdInput.value);
            const button = document.getElementById('btn-outline');
            const status = document.getElementById('outline-status');
            button.disabled = true;
            status.textContent = 'Tracing outline…';
            try {
                const img = new Image();
                await new Promise((resolve, reject) => {
                    img.onload = resolve;
                    img.onerror = () => reject(new Error('The picture could not be loaded.'));
                    img.src = obj.grayscaleHref || obj.href;
                });
                if (!this.objects.includes(obj)) return;
                // A square physical sampling grid keeps padding uniform on stretched images.
                const step = Math.max(0.05, (Math.max(obj.width, obj.height) + 2 * padding) / 700);
                const margin = Math.ceil(padding / step) + 2;
                const w = Math.max(1, Math.round(obj.width / step));
                const h = Math.max(1, Math.round(obj.height / step));
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, w, h);
                const rgba = ctx.getImageData(0, 0, w, h).data;
                const transparent = rgba.some((v, i) => i % 4 === 3 && v < 128);
                const cols = w + margin * 2, rows = h + margin * 2;
                const mask = new Uint8Array(cols * rows);
                for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                    const i = (y * w + x) * 4;
                    mask[(y + margin) * cols + x + margin] = rgba[i + 3] >= 128 &&
                        (transparent || rgba[i] < threshold) ? 1 : 0;
                }
                const paths = traceOutlineMask(mask, cols, rows, padding / step);
                if (!paths.length) throw new Error('No subject found. Try a higher threshold or a picture with a transparent background.');
                const added = [];
                for (const path of paths) {
                    const points = path.map(p => this.toWorld(obj,
                        obj.x + (p.x - margin) * step, obj.y + (p.y - margin) * step));
                    const outline = { id: this.nextId++, type: 'polyline', points,
                        x: 0, y: 0, width: 0, height: 0, rotation: 0, visible: true,
                        mode: 'cut', power: null, speed: null, passes: 1, presetName: '',
                        name: `${obj.name} outline${paths.length > 1 ? ' ' + (added.length + 1) : ''}` };
                    this.objects.push(outline);
                    added.push(this.snapshotObject(outline));
                }
                this.pushUndo({ type: 'outline', objects: added });
                this.renderObjects();
                this.selectObject(added[added.length - 1].id);
            } catch (err) {
                status.textContent = err.message || 'Could not trace this picture.';
            } finally {
                button.disabled = false;
            }
        }

        loadPresets() {
            try {
                const raw = localStorage.getItem('laserEngraving_presets');
                if (raw) {
                    const p = JSON.parse(raw);
                    if (p && Array.isArray(p.cut) && Array.isArray(p.engrave)) return p;
                }
            } catch (_e) {}
            return { cut: [], engrave: [] };
        }

        savePresets() {
            try {
                localStorage.setItem('laserEngraving_presets', JSON.stringify(this.presets));
            } catch (_e) {}
        }

        renderPresets() {
            this.renderPresetManageList();
        }

        openPresets() {
            this.dom.presetModal.classList.remove('hidden');
            this.renderPresets();
        }

        closePresets() {
            this.cancelPresetDialog();
            this.dom.presetModal.classList.add('hidden');
            this.updatePropertiesPanel();
        }

        // from = numbers to start with (saving an item's own numbers).
        showPresetDialog(from) {
            this.presetEditing = null;
            this.dom.presetDialog.classList.remove('hidden');
            this.dom.presetBulkText.value = '';
            this.dom.presetSingleName.value = '';
            this.dom.presetSinglePower.value = from ? fmt(from.power) : '';
            this.dom.presetSingleSpeed.value = from ? fmt(from.speed) : '';
            this.dom.presetSinglePasses.value = from ? String(from.passes) : '1';
            if (from) {
                this.presetDialogMode = from.mode;
                document.querySelectorAll('[data-preset-mode]').forEach(b => b.classList.toggle('active', b.dataset.presetMode === from.mode));
            }
            this.setPresetDialogTab(from ? 'single' : this.presetDialogTab || 'single');
        }

        // ---------- PRESET MANAGEMENT ----------


        renderPresetManageList() {
            if (!this.dom.presetManageList) return;
            let html = '';
            for (const mode of ['cut', 'engrave']) {
                const list = this.presets[mode] || [];
                if (!list.length) continue;
                html += `<div class="preset-manage-group">${mode === 'cut' ? 'Lines and cuts' : 'Fills and pictures'}</div>`;
                list.forEach((p, i) => {
                    html += `
                    <div class="preset-manage-item" data-mode="${mode}" data-index="${i}">
                        <div class="preset-manage-info">
                            <span class="preset-manage-name">${escapeHtml(p.name || 'Unnamed')}</span>
                            <span class="preset-manage-vals">${fmt(p.power || 0)}% · ${fmt(p.speed || 0)} mm/min${(p.passes || 1) > 1 ? ` · ×${p.passes}` : ''}</span>
                        </div>
                        <button class="preset-manage-edit" title="Edit">✎</button>
                        <button class="preset-manage-delete" title="Delete">×</button>
                    </div>`;
                });
            }
            if (!html) {
                html = '<p class="panel-hint">None saved yet. Add numbers that worked in a test, then pick them for any item.</p>';
            } else {
                html += '<button class="btn-danger preset-clear-btn" id="preset-clear">Delete all presets</button>';
            }
            this.dom.presetManageList.innerHTML = html;
        }

        onPresetManageClick(e) {
            if (e.target.id === 'preset-clear') {
                const total = (this.presets.cut || []).length + (this.presets.engrave || []).length;
                if (!confirm(`Delete all ${total} presets? This cannot be undone.`)) return;
                this.presets.cut = [];
                this.presets.engrave = [];
                this.savePresets();
                this.renderPresets();
                this.renderPresetManageList();
                return;
            }
            const item = e.target.closest('.preset-manage-item');
            if (!item) return;
            const mode = item.dataset.mode;
            const index = parseInt(item.dataset.index, 10);
            const preset = (this.presets[mode] || [])[index];
            if (!preset) return;

            if (e.target.closest('.preset-manage-delete')) {
                this.presets[mode].splice(index, 1);
                this.savePresets();
                this.renderPresets();
                this.renderPresetManageList();
                return;
            }
            if (e.target.closest('.preset-manage-edit')) {
                this.openPresetEditor(mode, preset);
            }
        }

        openPresetEditor(mode, preset) {
            this.showPresetDialog();
            this.presetEditing = { mode, name: preset.name };
            this.presetDialogMode = mode;
            document.querySelectorAll('[data-preset-mode]').forEach(b => b.classList.toggle('active', b.dataset.presetMode === mode));
            this.dom.presetSingleName.value = preset.name || '';
            this.dom.presetSinglePower.value = fmt(preset.power || 0);
            this.dom.presetSingleSpeed.value = fmt(preset.speed || 0);
            this.dom.presetSinglePasses.value = String(preset.passes || 1);
            this.setPresetDialogTab('single');
        }

        cancelPresetDialog() {
            if (!this.dom.presetDialog) return;
            this.presetEditing = null;
            this.dom.presetDialog.classList.add('hidden');
        }

        saveSinglePreset() {
            const name = this.dom.presetSingleName.value.trim();
            const power = parseFloat(this.dom.presetSinglePower.value);
            const speed = parseFloat(this.dom.presetSingleSpeed.value);
            const passes = Math.max(1, parseInt(this.dom.presetSinglePasses.value, 10) || 1);
            const problems = [];
            if (!name) problems.push('Name is required.');
            if (!isFinite(power) || power <= 0 || power > 100) problems.push('Power must be above 0 and at most 100.');
            if (!isFinite(speed) || speed <= 0) problems.push('Speed must be a positive number.');
            if (problems.length) {
                alert(problems.join('\n'));
                return;
            }
            const mode = this.presetDialogMode || 'cut';
            // When editing, pull the original entry first so a rename or mode
            // change replaces it instead of leaving the old one behind.
            if (this.presetEditing) {
                const src = this.presets[this.presetEditing.mode] || [];
                const idx = src.findIndex(x => x.name === this.presetEditing.name);
                if (idx >= 0) src.splice(idx, 1);
                this.presetEditing = null;
            }
            const list = this.presets[mode];
            const entry = { name, power, speed, passes };
            const existing = list.findIndex(x => x.name === name);
            if (existing >= 0) list[existing] = entry;
            else list.push(entry);
            dlog('presets', `single preset ${existing >= 0 ? 'updated' : 'added'}: ${mode} "${name}" LP:${power} LS:${speed} ×${passes}`);
            this.savePresets();
            this.renderPresets();
            this.cancelPresetDialog();
        }

        savePresetFromDialog() {
            if (this.presetDialogTab === 'single') {
                this.saveSinglePreset();
                return;
            }
            const text = this.dom.presetBulkText ? this.dom.presetBulkText.value : '';
            const { presets, errors } = parsePresetRows(text);
            dlog('presets', `bulk import parsed ${presets.length} preset(s), ${errors.length} error(s)`, { presets, errors });

            if (presets.length === 0) {
                alert(errors.length
                    ? 'No presets imported:\n\n' + errors.join('\n')
                    : 'Nothing to import. Paste rows like:\n| Engraving | Basswood | 2 | 40 | 3000 | 1 |');
                return;
            }

            // Upsert by name within each category, so re-pasting a tweaked table
            // updates presets in place instead of stacking duplicates.
            let added = 0;
            let updated = 0;
            for (const p of presets) {
                const list = this.presets[p.mode];
                const entry = { name: p.name, power: p.power, speed: p.speed, passes: p.passes };
                const existing = list.findIndex(x => x.name === p.name);
                if (existing >= 0) { list[existing] = entry; updated++; }
                else { list.push(entry); added++; }
            }
            this.savePresets();
            this.renderPresets();
            this.cancelPresetDialog();

            const cut = presets.filter(p => p.mode === 'cut').length;
            const eng = presets.length - cut;
            dlog('presets', `imported: ${added} new, ${updated} updated (${cut} cut, ${eng} engrave)`);
            let msg = `Imported ${presets.length} preset${presets.length === 1 ? '' : 's'} (${cut} cut, ${eng} engrave)`;
            if (updated) msg += `, ${updated} updated existing`;
            if (errors.length) msg += `.\n\nSkipped ${errors.length} line(s):\n` + errors.join('\n');
            alert(msg);
        }



        // ---------- PROJECT SAVE / OPEN ----------

        serializeProject() {
            return JSON.stringify({
                format: PROJECT_FORMAT,
                version: PROJECT_VERSION,
                savedAt: new Date().toISOString(),
                bed: { x: this.laser.x, y: this.laser.y },
                board: this.board ? { x: this.board.x, y: this.board.y, ...(this.boardJob.plates ? { plates: true } : {}) } : null,
                view: { scale: this.scale, offset: { x: this.offset.x, y: this.offset.y } },
                nextId: this.nextId,
                // Every number in this file was set by the user (see S.clearOldGuesses).
                numbersSet: true,
                ...(this.currentWood() ? { wood: this.currentWood() } : {}),
                ...(this.wood.mm ? { woodMm: this.wood.mm } : {}),
                // Added font files travel with the project.
                fonts: Object.fromEntries(Object.entries(this.userFonts).filter(([n]) => this.objects.some(o => o.font === n))),
                objects: this.objects.map(o => this.snapshotObject(o))
            }, null, 2);
        }

        // saveAs=true always prompts for a new location; otherwise we write straight
        // back to the handle we opened/saved with, so Ctrl+S is a true in-place save.
        async saveProject(saveAs) {
            const content = this.serializeProject();
            const suggested = this.fileName || 'project.laser';
            dlog('save', `saveProject(saveAs=${!!saveAs}) — ${this.objects.length} objects, ${content.length} bytes`, {
                currentFile: this.fileName,
                reusingHandle: !saveAs && !!this.fileHandle,
                filePickerAvailable: typeof window.showSaveFilePicker === 'function'
            });

            if (typeof window.showSaveFilePicker === 'function') {
                try {
                    let handle = saveAs ? null : this.fileHandle;
                    if (!handle) {
                        dlog('save', 'prompting for a save location…');
                        handle = await window.showSaveFilePicker({
                            suggestedName: suggested,
                            types: [{ description: 'LaserEngraving project', accept: { 'application/json': ['.laser', '.json'] } }]
                        });
                    } else {
                        dlog('save', `writing in place to "${handle.name}"`);
                    }
                    const writable = await handle.createWritable();
                    await writable.write(content);
                    await writable.close();
                    this.fileHandle = handle;
                    this.setFileName(handle.name);
                    this.markClean();
                    dlog('save', `saved OK -> "${handle.name}"`);
                    return;
                } catch (err) {
                    if (err.name === 'AbortError') {
                        dlog('save', 'cancelled by user');
                        return;
                    }
                    dwarn('save', 'file picker failed, falling back to download', err);
                }
            }

            dlog('save', `downloading as "${suggested}" (no File System Access API)`);
            this.downloadProject(content, suggested);
            this.setFileName(suggested);
            this.markClean();
        }

        downloadProject(content, name) {
            const blob = new Blob([content], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            a.click();
            URL.revokeObjectURL(url);
        }

        async openProject() {
            dlog('open', 'openProject()', { dirty: this.dirty });
            if (!this.confirmDiscard()) {
                dlog('open', 'cancelled — user kept unsaved changes');
                return;
            }

            if (typeof window.showOpenFilePicker === 'function') {
                try {
                    const [handle] = await window.showOpenFilePicker({
                        types: [{ description: 'LaserEngraving project', accept: { 'application/json': ['.laser', '.json'] } }],
                        multiple: false
                    });
                    const file = await handle.getFile();
                    const text = await file.text();
                    dlog('open', `read "${file.name}" (${text.length} bytes)`);
                    if (this.loadProjectText(text, file.name)) {
                        this.fileHandle = handle;
                        dlog('open', 'handle kept — Ctrl+S will save in place');
                    }
                    return;
                } catch (err) {
                    if (err.name === 'AbortError') {
                        dlog('open', 'cancelled by user');
                        return;
                    }
                    dwarn('open', 'file picker failed, falling back to file input', err);
                }
            }

            dlog('open', 'using <input type=file> fallback');
            this.dom.projectInput.click();
        }

        handleProjectFile(e) {
            const file = e.target.files && e.target.files[0];
            this.dom.projectInput.value = '';
            if (!file) return;
            const reader = new FileReader();
            reader.onload = (ev) => {
                if (this.loadProjectText(ev.target.result, file.name)) {
                    // No handle via <input>, so Ctrl+S must prompt for a location.
                    this.fileHandle = null;
                }
            };
            reader.onerror = () => alert('Could not read that file.');
            reader.readAsText(file);
        }

        loadProjectText(text, name) {
            let data;
            try {
                data = JSON.parse(text);
            } catch (err) {
                dwarn('open', `"${name}" is not parseable JSON`, err);
                alert('That file isn\'t a valid LaserEngraving project (unreadable JSON).');
                return false;
            }
            const problem = validateProject(data);
            if (problem) {
                dwarn('open', `rejected "${name}": ${problem}`, data);
                alert('Could not open project: ' + problem);
                return false;
            }
            dlog('open', `loading "${name}" — v${data.version}, ${data.objects.length} objects, saved ${data.savedAt || 'unknown'}`);
            this.applyProject(data);
            this.setFileName(name);
            this.markClean();
            dlog('open', `opened "${name}" OK`);
            return true;
        }

        applyProject(data) {
            // Bed size first: it drives fitToView and is persisted for onboarding.
            const bed = data.bed;
            const board = data.board;
            const hasBoard = board && isFinite(board.x) && isFinite(board.y) && board.x > 0 && board.y > 0;
            this.board = hasBoard ? { x: board.x, y: board.y } : null;
            this.boardJob.active = !!hasBoard;
            this.boardJob.plates = !!(hasBoard && board.plates);
            if (hasBoard && !board.plates) { this.boardJob.w = board.x; this.boardJob.h = board.y; }
            saveBoardJob(this.boardJob);
            this.boardMeasured = {};
            if (bed && isFinite(bed.x) && isFinite(bed.y) && bed.x > 0 && bed.y > 0) {
                if (bed.x !== this.bed.x || bed.y !== this.bed.y) {
                    dlog('open', `bed size changing ${this.bed.x}x${this.bed.y} -> ${bed.x}x${bed.y}`);
                }
                saveBedSize({ x: bed.x, y: bed.y });
                this.setBedSize({ x: bed.x, y: bed.y });
            } else {
                dwarn('open', 'project has no valid bed size — keeping the current one', bed);
                this.applyCanvasSize();
            }

            // Restore objects verbatim — addObject() would renumber ids and rename layers.
            this.objects = data.objects.map(o => JSON.parse(JSON.stringify(o)));
            this.objects.forEach(o => { if (o.type === 'image') S.upgradeShades(o); });
            this.objects.forEach(o => { if (o.font) o.font = cleanFontName(o.font); });
            this.objects.forEach(o => {
                if (o.visible === undefined) o.visible = true;
                if (o.passes === undefined) o.passes = 1;
                if (o.presetName === undefined) o.presetName = '';
                // Files saved before rotation existed simply have no angle.
                o.rotation = normalizeAngle(o.rotation || 0);
                // Fonts may render differently here than where the file was saved.
                if (o.type === 'text') this.measureTextObject(o);
            });

            const cleared = data.numbersSet ? 0 : this.objects.filter(o => S.clearOldGuesses(o)).length;
            this.objects.forEach(o => { if (o.type === 'vector') this.syncVectorPower(o); });

            const maxId = this.objects.reduce((m, o) => Math.max(m, Number(o.id) || 0), 0);
            this.nextId = Math.max(Number(data.nextId) || 0, maxId + 1);

            this.selectedId = null;
            this.undoStack = [];
            this.redoStack = [];
            this.tempObject = null;
            this.dragObject = null;
            this.isDragging = false;
            this.cancelPolyline();

            const view = data.view;
            if (view && isFinite(view.scale) && view.scale > 0 && view.offset && isFinite(view.offset.x) && isFinite(view.offset.y)) {
                this.scale = view.scale;
                this.offset = { x: view.offset.x, y: view.offset.y };
            } else {
                this.fitToView();
            }

            this.openProjectWood(data);
            this.setTool('select');
            this.selectObject(null);
            this.render();
            this.loadUserFonts(data.fonts);
            dlog('open', `applied: ${this.objects.length} objects, nextId=${this.nextId}, bed ${this.bed.x}x${this.bed.y}`,
                this.objects.map(o => `${o.id}:${o.type}${o.rotation ? '@' + fmt(o.rotation) + '°' : ''}`));
            if (cleared) {
                alert(`This project is from an older version that filled in power and speed by itself. Those numbers were removed from ${cleared} item${cleared === 1 ? '' : 's'}: set your own before exporting.`);
            }
        }

        markDirty() {
            this.dirty = true;
            this.renderFileStatus();
        }

        markClean() {
            this.dirty = false;
            this.renderFileStatus();
        }

        setFileName(name) {
            this.fileName = name || null;
            this.renderFileStatus();
        }

        renderFileStatus() {
            if (!this.dom.statusFile) return;
            this.dom.statusFile.textContent = (this.fileName || 'Untitled') + (this.dirty ? ' •' : '');
            this.dom.statusFile.title = this.dirty ? 'Unsaved changes' : 'Saved';
        }

        confirmDiscard() {
            if (!this.dirty) return true;
            return confirm('You have unsaved changes that will be lost. Open another project anyway?');
        }

        // ---------- G-CODE EXPORT ----------

        async exportImageSession(session, button) {
            const selected = this.objects.find(o => o.id === this.selectedId);
            const status = document.getElementById('session-status');
            const splitInput = document.getElementById('prop-session-split');
            if (!selected || selected.type !== 'image' || !splitInput.reportValidity()) return;
            button.disabled = true;
            status.textContent = `Preparing session ${session}…`;
            try {
                const obj = this.snapshotObject(selected);
                obj.sessionSplit = Number(splitInput.value);
                if (S.needs(obj).length) throw new Error('Set the image’s laser power and speed before downloading.');
                const range = imageSessionRange(obj, session);
                const body = await this.objectToGC(obj, range);
                const content = [
                    `; Image session ${session} of 2 (${session === 1 ? 'top' : 'bottom'})`,
                    `; Scan rows ${range.start + 1}-${range.end} of ${range.rows}; split ${fmt(obj.sessionSplit)}%`,
                    '; Keep the material position and G54 work origin unchanged between sessions.',
                    '; Coordinates refer to the full image; other layers are not included.',
                    'M5', 'G21', 'G90', 'G17', 'G40', 'G54',
                    `; Work Area: ${fmt(this.bed.x)}mm x ${fmt(this.bed.y)}mm`,
                    ...(fileFrame() ? framePreview(body) : []), body, 'M5', 'M9', 'G0 X0 Y0'
                ].join('\n');
                const base = (obj.name || 'image').replace(/[^a-z0-9_-]+/gi, '-');
                this.downloadGC(content, `${base}-session-${session}.gc`);
                status.textContent = `Session ${session} downloaded. Download the other session before changing the picture or settings.`;
            } catch (err) {
                status.textContent = err.message || 'Could not prepare this session. Please try again.';
            } finally {
                button.disabled = false;
            }
        }

        async exportGC() {
            const { needs, ready, test } = this.readiness();
            if (needs.length) {
                this.focusNumbers(needs[0]);
                return;
            }
            if (test) {
                await this.exportShadeTest(test);
                return;
            }
            if (this.board) {
                this.openBoardDialog();
                return;
            }
            if (ready.length) await this.saveGC(await this.jobGcode(ready), 'engrave.gc');
        }

        // One complete file that runs as a single job: one header, one bounds line,
        // laser and air on once, then every item in order.
        async jobGcode(validObjects) {
            dlog('export', `${validObjects.length} of ${this.objects.length} objects will burn`, validObjects.map(o => ({ name: o.name, power: o.power, speed: o.speed })));
            let gc = [];
            gc.push('; Header');
            gc.push('G21 ; mm');
            gc.push('G90 ; Absolute');
            gc.push(`; Machine Standard: X0 Y0 to X${fmt(this.bed.x)} Y${fmt(this.bed.y)}`);
            gc.push(`; Work Area: ${fmt(this.bed.x)}mm x ${fmt(this.bed.y)}mm`);
            gc.push('; Generated by LaserEngraving');
            gc.push('G90');
            gc.push('');
            const bodies = [];
            for (const obj of validObjects) {
                const body = [...this.itemComments(obj), ...await this.generateObjectMoves(obj)];
                const b = this.getBounds(obj);
                dlog('export', `"${obj.name}" (${obj.type}, ${obj.mode}, ${fmt(obj.rotation || 0)}°) -> ${body.length} lines`,
                    { machineBounds: `X${fmt(b.x1)}..${fmt(b.x2)} Y${fmt(b.y1)}..${fmt(b.y2)}` });
                if (b.x1 < -0.001 || b.y1 < -0.001 || b.x2 > this.bed.x + 0.001 || b.y2 > this.bed.y + 0.001) {
                    dwarn('export', `"${obj.name}" extends outside the ${this.bed.x}x${this.bed.y}mm bed`,
                        { x1: fmt(b.x1), y1: fmt(b.y1), x2: fmt(b.x2), y2: fmt(b.y2) });
                }
                for (const line of body) bodies.push(line);
                bodies.push('S0'); // Off before travelling to the next item.
            }
            const moves = joinItems(bodies).join('\n'), job = `M3 S0\n${moves}`;
            gc.push(...boundsLine(job));
            if (fileFrame()) gc.push(...framePreview(job));
            gc.push('G00 G17 G40 G21 G54', 'G90', '; Constant Laser Power Mode', 'S0', 'M3', '; Air assist / laser power relay on', 'M8');
            gc.push(moves);
            gc.push('M5', 'M9');
            gc.push('G0 X0 Y0');
            dlog('export', `G-code ready: ${gc.length} blocks`);
            return gc.join('\n');
        }

        async saveGC(gcContent, name) {
            if (typeof window.showSaveFilePicker === 'function') {
                try {
                    const handle = await window.showSaveFilePicker({
                        suggestedName: name,
                        types: [{ description: 'G-code files', accept: { 'text/plain': ['.gc', '.nc', '.gcode'] } }]
                    });
                    const writable = await handle.createWritable();
                    await writable.write(gcContent);
                    await writable.close();
                    dlog('export', `wrote "${handle.name}"`);
                } catch (err) {
                    if (err.name !== 'AbortError') {
                        dwarn('export', 'file picker failed, downloading instead', err);
                        this.downloadGC(gcContent, name);
                    } else {
                        dlog('export', 'cancelled by user');
                    }
                }
            } else {
                this.downloadGC(gcContent, name);
            }
        }

        downloadGC(content, name = 'engrave.gc') {
            const blob = new Blob([content], { type: 'text/plain' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            a.click();
            URL.revokeObjectURL(url);
        }

        // Machine-space extents of an object, accounting for rotation. Reported in
        // the G-code header, so it has to follow the shape's real rotated footprint.
        getBounds(obj) {
            let pts;
            if (obj.type === 'polyline') {
                const src = obj.points || [];
                pts = src.map(p => this.mp(obj, p.x, p.y));
                if (!pts.length) return { x1: 0, y1: 0, x2: 0, y2: 0 };
            } else {
                pts = [
                    this.mp(obj, obj.x, obj.y),
                    this.mp(obj, obj.x + obj.width, obj.y),
                    this.mp(obj, obj.x + obj.width, obj.y + obj.height),
                    this.mp(obj, obj.x, obj.y + obj.height)
                ];
            }
            const xs = pts.map(p => p.x);
            const ys = pts.map(p => p.y);
            return {
                x1: Math.min(...xs),
                y1: Math.min(...ys),
                x2: Math.max(...xs),
                y2: Math.max(...ys)
            };
        }

        itemComments(obj) {
            const lines = [];
            const modeLabel = obj.mode === 'engrave' ? 'Engrave' : 'Cut';
            const top = S.peak(obj), cut = S.usesSections(obj);
            lines.push(`; --- Layer: ${obj.name} (${obj.type}) ---`);
            lines.push(`; Speed: ${fmt(top.speed)}, Power: ${fmt(top.power)}`);
            if (cut) lines.push(`; Shade sections, darkest first: ${obj.shades.map(s => s.power === 0 ? 'unburned' : `${fmt(s.power)}% at ${fmt(s.speed)}`).join(', ')}`);
            lines.push(`; Mode: ${modeLabel}`);
            if (obj.presetName && !cut) lines.push(`; Preset: ${obj.presetName}`);
            if ((obj.passes || 1) > 1) lines.push(`; Passes: ${obj.passes || 1}`);
            return lines;
        }

        // One item as a block of its own, for the two-session files.
        async objectToGC(obj, imageRange) {
            const lines = this.itemComments(obj), bounds = this.getBounds(obj), top = S.peak(obj);
            lines.push(`; Bounds: X${fmt(bounds.x1)} Y${fmt(bounds.y1)} to X${fmt(bounds.x2)} Y${fmt(bounds.y2)}`);
            lines.push('G00 G17 G40 G21 G54');
            lines.push('G90');
            lines.push('; Constant Laser Power Mode');
            lines.push('S0');
            lines.push('M3');
            lines.push(`; ${obj.type} @ ${fmt(top.speed)} mm/min, ${fmt(top.power)}% power`);
            lines.push('; Air assist / laser power relay on');
            lines.push('M8');
            const body = imageRange && obj.type === 'image'
                ? await this.generateImageMoves(obj, imageRange)
                : await this.generateObjectMoves(obj);
            for (const line of body) lines.push(line);
            lines.push('M5');
            lines.push('M9');
            lines.push('G90');
            lines.push('');
            return lines.join('\n');
        }

        async generateObjectMoves(obj) {
            if (obj.type === 'image') return this.generateImageMoves(obj);
            if (obj.type === 'rect') return this.generateRectMoves(obj);
            if (obj.type === 'ellipse') return this.generateEllipseMoves(obj);
            if (obj.type === 'text') {
                await this.fontsReady;
                return this.generateTextMoves(obj);
            }
            if (obj.type === 'polyline') return this.generatePolylineMoves(obj);
            if (obj.type === 'vector') return this.generateVectorMoves(obj);
            if (obj.type === 'shadetest') {
                const lines = [];
                for (const part of this.shadeTestParts(obj).filter(p => p.type === 'text')) {
                    // Text ends with M5: switch the laser mode back on, at zero power.
                    lines.push(`; Label ${part.text}`, 'M3 S0');
                    for (const line of await this.generateObjectMoves(part)) lines.push(line);
                }
                if (!isLineTest(obj)) return lines.concat(this.shadeRowMoves(obj));
                // Outlines burn just like a box drawn on the plate.
                for (const part of this.shadeTestParts(obj).filter(p => p.type === 'rect')) {
                    lines.push(`; Outline ${fmt(part.power)}% at ${fmt(part.speed)} mm/min`, 'M3 S0', ...this.generateRectMoves(part), 'M5');
                }
                return lines;
            }
            return [];
        }

        // Design-space point -> machine coordinates: apply the object's rotation
        // about its centre, then flip Y (design Y grows down, machine Y grows up).
        // Every generator emits through this so rotation lands in the real toolpath.
        mp(obj, x, y) {
            const p = this.toWorld(obj, x, y);
            return { x: p.x, y: this.bed.y - p.y };
        }

        generateTextMoves(obj) {
            const lines = [];
            const pwrOn = Math.round(obj.power * 10);
            const passes = obj.passes || 1;
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            const pxSize = Math.max(10, obj.fontSize * 10);
            ctx.font = this.cssFont(obj.font, pxSize);
            const metrics = ctx.measureText(obj.text || '');
            const ink = obj.font ? this.inkBox(obj) : null;
            const textW = ink ? ink.w : Math.ceil(metrics.width);
            const textH = ink ? ink.h : Math.ceil(obj.fontSize * 12);
            canvas.width = textW;
            canvas.height = textH;
            ctx.font = this.cssFont(obj.font, pxSize);
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = '#fff';
            ctx.textBaseline = ink ? 'alphabetic' : 'top';
            ctx.fillText(obj.text || '', ink ? ink.left : 0, ink ? ink.up : 0);
            const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const data = imageData.data;
            
            const cols = canvas.width;
            const rows = canvas.height;
            const stepX = obj.width / cols;
            const stepY = obj.height / rows;
            
            // Same local-frame scan as images: rows follow the text's own baseline
            // direction, so rotated text engraves along its own angle.
            const startX = obj.x;

            lines.push('G90'); // Absolute mode

            for (let pass = 0; pass < passes; pass++) {
                for (let r = 0; r < rows; r++) {
                    const lyRow = obj.y + r * stepY;

                    // Build pixels array (true if pixel is white, i.e. text foreground)
                    const rowPixels = [];
                    for (let c = 0; c < cols; c++) {
                        const idx = (r * cols + c) * 4;
                        rowPixels.push(data[idx] > 128);
                    }
                    
                    // Group consecutive pixels
                    const groups = [];
                    for (let i = 0; i < rowPixels.length; i++) {
                        const on = rowPixels[i];
                        if (groups.length === 0 || groups[groups.length - 1].on !== on) {
                            groups.push({ on, count: 1 });
                        } else {
                            groups[groups.length - 1].count++;
                        }
                    }
                    
                    const allOff = groups.length === 1 && !groups[0].on;
                    if (allOff) {
                        continue;
                    }
                    
                    const spans = [];
                    let accumX = startX;
                    for (const g of groups) {
                        if (g.on) spans.push([accumX, accumX + g.count * stepX]);
                        accumX += g.count * stepX;
                    }
                    for (const line of this.fillRow(obj, lyRow, spans, 1, obj.speed, pwrOn)) lines.push(line);
                }
            }
            
            lines.push('M5');
            return lines;
        }

        generatePolylineMoves(obj) {
            const lines = [];
            const pwrOn = Math.round(obj.power * 10);
            const f = fmt(obj.speed);
            const passes = obj.passes || 1;
            const pts = obj.points;
            if (!pts || pts.length < 2) return lines;
            const mpts = pts.map(p => this.mp(obj, p.x, p.y));
            for (let pass = 0; pass < passes; pass++) {
                lines.push(`G0 X${fmt(mpts[0].x)} Y${fmt(mpts[0].y)}`);
                for (let i = 1; i < mpts.length; i++) {
                    lines.push(`G1 X${fmt(mpts[i].x)} Y${fmt(mpts[i].y)} S${pwrOn} F${f}`);
                }
            }
            return lines;
        }

        generateRectMoves(obj) {
            const lines = [];
            const pwrOn = Math.round(obj.power * 10);
            const f = fmt(obj.speed);
            const passes = obj.passes || 1;
            // Corners in design space; mp() rotates them and flips to machine coords.
            const lx1 = obj.x;
            const ly1 = obj.y;
            const lx2 = obj.x + obj.width;
            const ly2 = obj.y + obj.height;
            for (let pass = 0; pass < passes; pass++) {
                if (obj.mode === 'cut') {
                    const c = [
                        this.mp(obj, lx1, ly1),
                        this.mp(obj, lx2, ly1),
                        this.mp(obj, lx2, ly2),
                        this.mp(obj, lx1, ly2)
                    ];
                    lines.push(`G0 X${fmt(c[0].x)} Y${fmt(c[0].y)}`);
                    for (let i = 1; i < 4; i++) {
                        lines.push(`G1 X${fmt(c[i].x)} Y${fmt(c[i].y)} S${pwrOn} F${f}`);
                    }
                    lines.push(`G1 X${fmt(c[0].x)} Y${fmt(c[0].y)} S${pwrOn} F${f}`);
                } else {
                    // Scan rows stay horizontal in the object's own frame, so a rotated
                    // rect gets rotated fill lines that still cover it exactly.
                    const step = 0.1;
                    const numRows = Math.max(1, Math.floor(obj.height / step));
                    for (let row = 0; row < numRows; row++) {
                        const ly = obj.y + row * step;
                        lines.push(...this.fillRow(obj, ly, [[lx1, lx2]], row % 2 ? -1 : 1, obj.speed, pwrOn));
                    }
                }
            }
            return lines;
        }

        generateEllipseMoves(obj) {
            const lines = [];
            const pwrOn = Math.round(obj.power * 10);
            const f = fmt(obj.speed);
            const passes = obj.passes || 1;
            const cx = obj.x + obj.width / 2;
            const cy = obj.y + obj.height / 2;
            const rx = obj.width / 2;
            const ry = obj.height / 2;
            const isCircle = Math.abs(rx - ry) < 0.1;
            for (let pass = 0; pass < passes; pass++) {
                if (obj.mode === 'cut') {
                    if (isCircle && !this.noArcs) {
                        // A circle rotated about its own centre is the same circle,
                        // so the arc needs no rotation maths — emit it as-is.
                        const r = rx;
                        const sx = cx + r;
                        const sy = this.bed.y - cy;
                        lines.push(`G0 X${fmt(sx)} Y${fmt(sy)}`);
                        lines.push(`G2 X${fmt(sx)} Y${fmt(sy)} I${fmt(-r)} J0 S${pwrOn} F${f}`);
                    } else {
                        const segments = 64;
                        for (let i = 0; i <= segments; i++) {
                            const angle = (i / segments) * Math.PI * 2;
                            const p = this.mp(obj, cx + rx * Math.cos(angle), cy + ry * Math.sin(angle));
                            const cmd = i === 0 ? 'G0' : 'G1';
                            const s = i === 0 ? '' : ` S${pwrOn}`;
                            const feed = i === 0 ? '' : ` F${f}`;
                            lines.push(`${cmd} X${fmt(p.x)} Y${fmt(p.y)}${s}${feed}`);
                        }
                    }
                } else {
                    const step = 0.1;
                    const numRows = Math.max(1, Math.floor(obj.height / step));
                    for (let row = 0; row < numRows; row++) {
                        const localY = -ry + row * step;
                        if (Math.abs(localY) > ry) continue;
                        const halfWidth = rx * Math.sqrt(Math.max(0, 1 - (localY * localY) / (ry * ry)));
                        if (halfWidth > 0) lines.push(...this.fillRow(obj, cy + localY, [[cx - halfWidth, cx + halfWidth]], row % 2 ? -1 : 1, obj.speed, pwrOn));
                    }
                }
            }
            return lines;
        }

        // Dots are burned from the dithered copy, everything else from the greys.
        // With More contrast on, those greys are the spread-out ones.
        imageSource(o) {
            return o.engraveMode === 'grayscale' || o.engraveMode === 'sections' ? ((o.contrast && o.contrastHref) || o.grayscaleHref || o.href) : (o.ditheredHref || o.href);
        }

        // x moved up to length mm along direction, but never off the bed.
        runUp(obj, x, y, direction, length) {
            const p = this.mp(obj, x, y), q = this.mp(obj, x + direction, y);
            for (const [axis, max] of [['x', this.bed.x], ['y', this.bed.y]]) {
                const delta = q[axis] - p[axis];
                if (delta > 1e-8) length = Math.min(length, (max - p[axis]) / delta);
                else if (delta < -1e-8) length = Math.min(length, -p[axis] / delta);
            }
            return x + direction * Math.max(0, length);
        }

        // One scan row of a fill. The head gets up to speed before it burns and
        // slows down after, laser off: slowing down with the laser on is what
        // burned the edges of the first shade test nearly through the board.
        // spans: [left, right] in the item's own frame, left to right.
        fillRow(obj, y, spans, dir, speed, power) {
            const lead = runUpLength(speed), F = ` F${fmt(speed)}`, out = [];
            const at = (cmd, x, rest) => {
                const p = this.mp(obj, x, y);
                return `${cmd} X${fmt(p.x)} Y${fmt(p.y)}${rest}`;
            };
            const list = dir > 0 ? spans : spans.map(s => [s[1], s[0]]).reverse();
            list.forEach(([a, b], k) => {
                // Crossing a short gap at the same speed beats stopping twice.
                const gap = k ? Math.abs(a - list[k - 1][1]) : Infinity;
                if (gap > rowGap(speed)) out.push(at('G0', this.runUp(obj, a, y, -dir, lead), ' S0'));
                out.push(at('G1', a, ` S0${F}`), at('G1', b, ` S${power}${F}`));
                if (k === list.length - 1 || Math.abs(list[k + 1][0] - b) > rowGap(speed)) out.push(at('G1', this.runUp(obj, b, y, dir, lead), ` S0${F}`));
            });
            return out;
        }

        // Every row of a test is swept in one go: the power changes from square to
        // square but the speed never does, so each square really is burned at the
        // speed on its label.
        shadeRowMoves(obj) {
            const t = obj.test, grid = S.testGrid(t), lines = [], pitch = t.patch + testGap(t);
            const at = (cmd, x, y, rest) => {
                const p = this.mp(obj, x, y);
                return `${cmd} X${fmt(p.x)} Y${fmt(p.y)}${rest}`;
            };
            grid.speeds.forEach((speed, r) => {
                const F = ` F${fmt(speed)}`, lead = testRunUp(speed);
                lines.push(`; ${fmt(grid.powers[0])}-${fmt(grid.powers[grid.powers.length - 1])}% at ${fmt(speed)} mm/min`, 'M3 S0');
                for (let pass = 0; pass < (t.passes || 1); pass++) {
                    for (let k = 0; k < Math.round(t.patch / 0.1); k++) {
                        const y = obj.y + 5 + r * pitch + k * 0.1, dir = k % 2 ? -1 : 1;
                        const spans = grid.powers.map((p, c) => [obj.x + 11 + c * pitch, obj.x + 11 + c * pitch + t.patch, Math.round(p * 10)]);
                        if (dir < 0) spans.reverse().forEach(s => s.splice(0, 2, s[1], s[0]));
                        lines.push(at('G0', this.runUp(obj, spans[0][0], y, -dir, lead), y, ' S0'));
                        for (const [a, b, power] of spans) {
                            lines.push(at('G1', a, y, ` S0${F}`), at('G1', b, y, ` S${power}${F}`));
                        }
                        lines.push(at('G1', this.runUp(obj, spans[spans.length - 1][1], y, dir, lead), y, ` S0${F}`));
                    }
                }
            });
            lines.push('M5');
            return lines;
        }

        generateImageMoves(obj, range, estimateOnly = false) {
            const pauseRow = !range && obj.pauseAtSplit ? imageSessionRange(obj, 1).end : -1;
            return new Promise((resolve, reject) => {
                const img = new Image();
                img.onload = () => {
                    try {
                    const step = 0.1; // 0.1mm pixel step
                    const cols = Math.max(1, Math.round(obj.width / step));
                    const rows = Math.max(1, Math.round(obj.height / step));
                    const firstRow = range ? range.start : 0;
                    const endRow = range ? range.end : rows;
                    const canvas = document.createElement('canvas');
                    canvas.width = cols;
                    canvas.height = rows;
                    const ctx = canvas.getContext('2d');
                    ctx.imageSmoothingEnabled = false;
                    ctx.drawImage(img, 0, 0, cols, rows);
                    const imageData = ctx.getImageData(0, 0, cols, rows);
                    const data = imageData.data;
                    
                    const lines = [];
                    const pwrOn = Math.round(obj.power * 10); // Standard GRBL S0-S1000 scale
                    const sections = S && S.usesSections(obj) ? obj.shades.map(s => ({ power: Math.round(s.power * 10), speed: s.speed })) : null;
                    // Gaps inside the artwork are crossed at the fastest speed in use.
                    const gapSpeed = sections ? S.peak(obj).speed : obj.speed;
                    const passes = estimateOnly ? 1 : (obj.passes || 1);
                    let scanMinutes = 0;
                    
                    // Scan in the image's own frame and map each point out through mp().
                    // Rows stay parallel to the image's edges, so a rotated engrave
                    // sweeps at the same angle instead of skewing off the artwork.
                    const rotated = !!normalizeAngle(obj.rotation || 0);
                    const emit = (cmd, lx, ly, suffix) => {
                        const p = this.mp(obj, lx, ly);
                        // Unrotated rows share a constant Y, so keep the original
                        // X-only moves and leave existing G-code byte-for-byte the same.
                        if (!rotated && cmd === 'G1') return `G1 X${fmt(p.x)}${suffix}`;
                        return `${cmd} X${fmt(p.x)} Y${fmt(p.y)}${suffix}`;
                    };

                    const startLX = firstRow % 2 === 0 ? obj.x : obj.x + obj.width;
                    const startLY = obj.y + firstRow * step;
                    // Clip the laser-off run-up/run-out to the configured bed.
                    const paddedX = (x, y, direction, speed) => this.runUp(obj, x, y, direction, runUpLength(speed));

                    lines.push('G90'); // Absolute mode
                    // Each session starts independently, at the original row position.
                    // S0 clears any power inherited from a previously run file.
                    if (range) {
                        lines.push('S0');
                        lines.push(emit('G0', startLX, startLY, ''));
                    }

                    // A full export may follow another object at any position.
                    let currentX = range ? startLX : NaN;
                    let currentY = range ? startLY : NaN;

                    for (let pass = 0; pass < passes; pass++) {
                        if (pass > 0) {
                            currentX = NaN;
                            currentY = NaN;
                        }

                        let isFirstMove = true;
                        for (let r = firstRow; r < endRow; r++) {
                            if (r === pauseRow) {
                                lines.push('; Pause at image split: resume to continue', 'M5', 'M0', 'M3 S0');
                            }
                            const lyRow = obj.y + r * step;
                            const isEven = r % 2 === 0;
                            
                            const rowPowers = [], rowSpeeds = [];
                            for (let c = 0; c < cols; c++) {
                                const idx = (r * cols + c) * 4;
                                const rVal = data[idx];
                                const gVal = data[idx + 1];
                                const bVal = data[idx + 2];
                                const aVal = data[idx + 3];
                                
                                let sVal = 0, speed = gapSpeed;
                                if (aVal < 10) {
                                    sVal = 0;
                                } else {
                                    const gray = 0.299 * rVal + 0.587 * gVal + 0.114 * bVal;
                                    if (sections) {
                                        // Each section of the greys burns at its own power and speed.
                                        const section = sections[S.shadeIndex(gray, sections.length)];
                                        sVal = section.power;
                                        if (sVal) speed = section.speed;
                                    } else if (obj.engraveMode === 'grayscale') {
                                        // Map 0-255 grayscale (white to black) to 0-pwrOn S scale
                                        sVal = Math.round(pwrOn * (1 - gray / 255));
                                    } else {
                                        // Dither mode thresholding
                                        sVal = gray < 128 ? pwrOn : 0;
                                    }
                                }
                                rowPowers.push(sVal);
                                rowSpeeds.push(speed);
                            }
                            
                            // Reverse reading direction for bi-directional travel (odd rows)
                            if (!isEven) {
                                rowPowers.reverse();
                                rowSpeeds.reverse();
                            }
                            
                            const groups = [];
                            for (let i = 0; i < rowPowers.length; i++) {
                                const p = rowPowers[i];
                                if (groups.length === 0 || groups[groups.length - 1].power !== p || groups[groups.length - 1].speed !== rowSpeeds[i]) {
                                    groups.push({ power: p, speed: rowSpeeds[i], count: 1 });
                                } else {
                                    groups[groups.length - 1].count++;
                                }
                            }
                            
                            const allOff = groups.length === 1 && groups[0].power === 0;
                            let rowStartX = isEven ? obj.x : obj.x + obj.width;

                            if (allOff) {
                                // Leave the head in place until a row actually needs engraving.
                                continue;
                            }

                            // Trim only unpowered margins. Keep gaps inside the artwork
                            // and the original pixel spacing, direction and power values.
                            if (groups[0].power === 0) {
                                const margin = groups.shift().count * step;
                                rowStartX += isEven ? margin : -margin;
                            }
                            if (groups[groups.length - 1].power === 0) groups.pop();

                            const direction = isEven ? 1 : -1;
                            const leadX = paddedX(rowStartX, lyRow, -direction, groups[0].speed);
                            if (estimateOnly) {
                                const endX = rowStartX + direction * groups.reduce((sum, g) => sum + g.count * step, 0);
                                // Run-up and run-out go at the speed of the burn beside them.
                                scanMinutes += Math.abs(rowStartX - leadX) / groups[0].speed
                                    + groups.reduce((sum, g) => sum + g.count * step / g.speed, 0)
                                    + Math.abs(paddedX(endX, lyRow, direction, groups[groups.length - 1].speed) - endX) / groups[groups.length - 1].speed;
                                continue;
                            }
                            if (!Number.isFinite(currentX) || Math.abs(currentX - leadX) > 1e-8 || Math.abs(currentY - lyRow) > 1e-8) {
                                lines.push(emit('G0', leadX, lyRow, ' S0'));
                                currentX = leadX;
                                currentY = lyRow;
                            }
                            let feed = groups[0].speed;
                            lines.push(emit('G1', rowStartX, lyRow, ` S0 F${fmt(feed)}`));

                            let accumX = rowStartX;
                            for (const g of groups) {
                                const dx = g.count * step;
                                accumX = isEven ? (accumX + dx) : (accumX - dx);
                                if (isFirstMove || g.speed !== feed) {
                                    feed = g.speed;
                                    lines.push(emit('G1', accumX, lyRow, ` S${g.power} F${fmt(feed)}`));
                                    isFirstMove = false;
                                } else {
                                    lines.push(emit('G1', accumX, lyRow, ` S${g.power}`));
                                }
                            }
                            const trailX = paddedX(accumX, lyRow, direction, groups[groups.length - 1].speed);
                            lines.push(emit('G1', trailX, lyRow, ' S0'));
                            currentX = trailX;
                            currentY = lyRow;
                        }
                    }
                    lines.push('M5');
                    resolve(estimateOnly ? scanMinutes * 60 * Math.max(1, Math.ceil(obj.passes || 1)) : lines);
                    } catch (error) { reject(error); }
                };
                img.onerror = reject;
                img.src = this.imageSource(obj);
            });
        }

        // ---------- RENDERING ----------

        render() {
            this.renderTransform();
            this.renderObjects();
            this.renderSelection();
            this.renderLayersPanel();
            this.updateStatus();
        }

        renderTransform() {
            this.dom.viewport.setAttribute('transform', `translate(${this.offset.x.toFixed(2)}, ${this.offset.y.toFixed(2)}) scale(${this.scale.toFixed(4)})`);
        }

        // Feed time in seconds; image pixels are measured asynchronously below.
        estimateObjectSeconds(obj) {
            if (obj.type === 'shadetest') {
                const t = obj.test, gaps = t.lines ? 0 : S.testGrid(t).speeds.reduce((sum, v) =>
                    sum + (t.steps - 1 + 2 * testRunUp(v) - 2 * t.steps * runUpLength(v)) * t.patch * 10 / v * 60 * t.passes, 0);
                return this.shadeTestParts(obj).reduce((sum, p) => sum + this.estimateObjectSeconds(p), gaps);
            }
            if (!Number.isFinite(obj.speed) || obj.speed <= 0 ||
                !Number.isFinite(obj.power) || obj.power <= 0) return null;
            const w = Math.abs(obj.width || 0), h = Math.abs(obj.height || 0), ends = 2 * runUpLength(obj.speed);
            let distance = 0;
            if (obj.type === 'polyline') {
                const pts = obj.points || [];
                for (let i = 1; i < pts.length; i++) {
                    distance += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
                }
            } else if (obj.type === 'rect') {
                distance = obj.mode === 'cut' ? 2 * (w + h) : (w + ends) * Math.max(1, Math.floor(h / 0.1));
            } else if (obj.type === 'ellipse') {
                const rx = w / 2, ry = h / 2;
                if (obj.mode === 'cut') {
                    if (Math.abs(rx - ry) < 0.1) distance = 2 * Math.PI * rx;
                    else for (let i = 1; i <= 64; i++) {
                        const a = (i - 1) * Math.PI / 32, b = i * Math.PI / 32;
                        distance += Math.hypot(rx * (Math.cos(b) - Math.cos(a)), ry * (Math.sin(b) - Math.sin(a)));
                    }
                } else if (ry > 0) {
                    for (let row = 0; row < Math.max(1, Math.floor(h / 0.1)); row++) {
                        const y = -ry + row * 0.1;
                        const half = rx * Math.sqrt(Math.max(0, 1 - y * y / (ry * ry)));
                        if (half > 0) distance += 2 * half + ends;
                    }
                }
            } else if (obj.type === 'image') {
                return null;
            } else if (obj.type === 'vector') {
                return this.estimateVectorSeconds(obj);
            } else if (obj.type === 'text') {
                distance = (obj.text || '').trim() ? (w + ends) * (obj.font ? Math.ceil(h * 10) : Math.ceil(obj.fontSize * 12)) : 0;
            } else return null;
            const seconds = distance / obj.speed * 60 * Math.max(1, Math.ceil(obj.passes || 1));
            return Number.isFinite(seconds) ? seconds : null;
        }

        estimateImageSeconds(obj) {
            if (!this.imageTimeCache) this.imageTimeCache = new WeakMap();
            const href = this.imageSource(obj);
            const key = JSON.stringify([obj.x, obj.y, obj.width, obj.height, obj.rotation,
                obj.power, obj.shades, obj.speed, obj.passes, obj.engraveMode, this.bed.x, this.bed.y]);
            const cached = this.imageTimeCache.get(obj);
            if (cached && cached.key === key && cached.href === href) return cached.promise;
            const snapshot = { ...obj, pauseAtSplit: false };
            const worker = Object.create(this);
            worker.bed = { ...this.bed };
            const promise = worker.generateImageMoves(snapshot, undefined, true);
            this.imageTimeCache.set(obj, { key, href, promise });
            return promise;
        }

        async updateTimeEstimate() {
            if (!this.dom.timeEstimate) return;
            const revision = this.timeEstimateRevision = (this.timeEstimateRevision || 0) + 1;
            let visible = this.objects.filter(o => !['hidden', 'off'].includes(S.state(o)));
            if (visible.some(o => o.type !== 'shadetest')) visible = visible.filter(o => o.type !== 'shadetest');
            if (visible.some(o => o.type === 'image')) this.dom.timeEstimate.textContent = 'Calculating estimated time…';
            const results = await Promise.all(visible.map(async obj => {
                if (S.needs(obj).length) return null;
                try { return obj.type === 'image' ? await this.estimateImageSeconds(obj) : this.estimateObjectSeconds(obj); }
                catch (_) { return 'failed'; }
            }));
            if (revision !== this.timeEstimateRevision) return;
            const missing = results.filter(value => value === null).length;
            const failed = results.filter(value => value === 'failed').length;
            const seconds = results.reduce((sum, value) => sum + (typeof value === 'number' ? value : 0), 0);
            const rounded = Math.ceil(seconds);
            const duration = rounded < 60 ? `${rounded}s` : rounded < 3600
                ? `${Math.floor(rounded / 60)}m ${rounded % 60}s`
                : `${Math.floor(rounded / 3600)}h ${Math.floor(rounded % 3600 / 60)}m`;
            this.dom.timeEstimate.textContent = visible.length === 0 ? ''
                : missing === visible.length ? 'Time shows once numbers are set'
                : failed === visible.length ? 'Could not estimate image time'
                : `${missing || failed ? 'Partial estimate' : 'Estimated time'}: ~${duration}`;
            this.dom.timeEstimateMissing.textContent = [
                missing && missing < visible.length ? `Without the ${missing} item${missing === 1 ? '' : 's'} that need${missing === 1 ? 's' : ''} numbers.` : '',
                failed ? `${failed} image${failed === 1 ? '' : 's'} could not be read.` : '',
                visible.some(o => o.type === 'image' && o.pauseAtSplit) ? 'Manual pause time is not included.' : ''
            ].filter(Boolean).join(' ');
        }

        renderObjects() {
            this.objects.forEach(o => { if (o.type === 'vector') this.syncVectorPower(o); });
            const svg = this.objects.filter(o => o.visible !== false).map(o => this.objectToSVG(o)).join('');
            this.dom.objectsLayer.innerHTML = svg;
            this.updateReadiness();
            this.scheduleBoardPlan();
            clearTimeout(this.timeEstimateTimer);
            this.timeEstimateRevision = (this.timeEstimateRevision || 0) + 1;
            this.timeEstimateTimer = setTimeout(() => this.updateTimeEstimate(), 150);
        }

        renderTempObject() {
            if (!this.tempObject) {
                this.renderObjects();
                return;
            }
            const svg = this.objects.map(o => this.objectToSVG(o)).join('') + this.objectToSVG(this.tempObject);
            this.dom.objectsLayer.innerHTML = svg;
        }

        // SVG transform attribute for an object's rotation (empty when unrotated).
        rotAttr(o) {
            const rot = normalizeAngle(o.rotation || 0);
            if (!rot) return '';
            const c = this.objectCenter(o);
            return ` transform="rotate(${fmt(rot)} ${fmt(c.x)} ${fmt(c.y)})"`;
        }

        objectToSVG(o) {
            const rt = this.rotAttr(o);
            if (o.type === 'vector') return this.vectorToSVG(o, rt);
            if (o.type === 'shadetest') return this.shadeTestToSVG(o, rt);

            if (o.type === 'image') {
                const imgHref = this.imageSource(o);
                const bounds = `x="${fmt(o.x)}" y="${fmt(o.y)}" width="${fmt(o.width)}" height="${fmt(o.height)}"`;
                // Older projects flattened dither transparency to white. Recover the
                // original alpha from their retained grayscale image when displaying.
                const restoreAlpha = imgHref !== o.grayscaleHref && !o.ditherAlphaPreserved && o.grayscaleHref;
                const maskId = `image-alpha-${o.id}`;
                const mask = restoreAlpha ? `<defs><mask id="${maskId}" maskUnits="userSpaceOnUse" ${bounds} style="mask-type:alpha"><image ${bounds} href="${o.grayscaleHref}"/></mask></defs>` : '';
                // Discrete filter steps match shadeIndex(); unburned sections show white.
                const cut = S.usesSections(o);
                // Sections show the wood's own colour as soon as it is known.
                const colors = cut ? o.shades.map((s, i) => {
                    const hit = this.woodColor({ ...s, passes: o.passes });
                    if (hit) return [1, 3, 5].map(k => parseInt(hit.color.slice(k, k + 2), 16) / 255);
                    return Array(3).fill(s.power === 0 ? 1 : i / (o.shades.length - 1));
                }) : [];
                const filter = cut ? `<defs><filter id="shades-${o.id}" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB"><feComponentTransfer>${['R', 'G', 'B'].map((c, k) => `<feFunc${c} type="discrete" tableValues="${colors.map(v => v[k].toFixed(3)).join(' ')}"/>`).join('')}</feComponentTransfer></filter></defs>` : '';
                return `${mask}${filter}<image class="cad-object" ${bounds} href="${imgHref}" style="filter:${cut ? `url(#shades-${o.id})` : 'grayscale(1)'}"${restoreAlpha ? ` mask="url(#${maskId})"` : ''}${rt} data-id="${o.id}"/>`;
            }

            const isSel = o.id === this.selectedId;
            const through = S.isThrough(o);
            const stroke = through ? THROUGH : isSel ? '#ffffff' : (o.stroke || '#ffffff');
            const known = S.fillNumbers(o) ? this.woodColor(o) : null;
            const fill = known && o.type !== 'text' ? known.color : 'none';
            const sw = through ? 2 : 1;
            // Burned letters are dark: show them on the wood they are burned in.
            const plank = known && o.type === 'text' ? `<rect x="${fmt(o.x)}" y="${fmt(o.y)}" width="${fmt(o.width)}" height="${fmt(o.height)}" fill="${this.currentWood().base}"${rt}/>` : '';
            const dash = o.mode === 'engrave' ? `stroke-dasharray="${fmt(4 / this.scale)} ${fmt(4 / this.scale)}"` : '';

            if (o.type === 'rect') {
                return `<rect class="cad-object" x="${fmt(o.x)}" y="${fmt(o.y)}" width="${fmt(o.width)}" height="${fmt(o.height)}" fill="${fill}" stroke="${stroke}" stroke-width="${fmt(sw / this.scale)}" rx="${fmt(2 / this.scale)}" ${dash}${rt} data-id="${o.id}"/>`;
            }
            if (o.type === 'ellipse') {
                const cx = o.x + o.width / 2;
                const cy = o.y + o.height / 2;
                const rx = o.width / 2;
                const ry = o.height / 2;
                return `<ellipse class="cad-object" cx="${fmt(cx)}" cy="${fmt(cy)}" rx="${fmt(rx)}" ry="${fmt(ry)}" fill="${fill}" stroke="${stroke}" stroke-width="${fmt(sw / this.scale)}" ${dash}${rt} data-id="${o.id}"/>`;
            }
            if (o.type === 'text' && o.font) {
                // Same letters, box and stretch as generateTextMoves().
                const b = this.inkBox(o);
                return `${plank}<g class="cad-object"${rt} data-id="${o.id}"><rect x="${fmt(o.x)}" y="${fmt(o.y)}" width="${fmt(o.width)}" height="${fmt(o.height)}" fill="transparent"/><text transform="translate(${o.x} ${o.y}) scale(${o.width / b.w} ${o.height / b.h})" x="${b.left}" y="${b.up}" style="font-family:'${escapeHtml(o.font)}',sans-serif;font-size:${b.px}px" fill="${known ? known.color : '#ffffff'}" fill-opacity="${known ? 1 : 0.85}">${escapeHtml(o.text || '')}</text></g>`;
            }
            if (o.type === 'text') {
                return `${plank}<text class="cad-object" x="${fmt(o.x)}" y="${fmt(o.y + o.fontSize)}" font-family="sans-serif" font-size="${fmt(o.fontSize)}" fill="${known ? known.color : o.mode === 'engrave' ? 'rgba(255,255,255,0.25)' : fill}" stroke="${known ? 'none' : stroke}" stroke-width="${fmt(sw / this.scale)}" ${dash}${rt} data-id="${o.id}">${escapeHtml(o.text || '')}</text>`;
            }
            if (o.type === 'polyline') {
                const pts = o.points;
                if (!pts || pts.length < 2) return '';
                const pointsStr = pts.map(p => `${fmt(p.x)},${fmt(p.y)}`).join(' ');
                const isClosed = pts.length > 2 && pts[0].x === pts[pts.length - 1].x && pts[0].y === pts[pts.length - 1].y;
                if (isClosed) {
                    return `<polygon class="cad-object" points="${pointsStr}" fill="${o.mode === 'engrave' ? 'rgba(255,255,255,0.15)' : fill}" stroke="${stroke}" stroke-width="${fmt(sw / this.scale)}" ${dash}${rt} data-id="${o.id}"/>`;
                }
                return `<polyline class="cad-object" points="${pointsStr}" fill="none" stroke="${stroke}" stroke-width="${fmt(sw / this.scale)}" ${dash}${rt} data-id="${o.id}"/>`;
            }
            return '';
        }

        renderSelection() {
            if (!this.selectedId) {
                this.dom.selectionLayer.innerHTML = '';
                return;
            }
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj) {
                this.dom.selectionLayer.innerHTML = '';
                return;
            }
            const s = 6 / this.scale;
            const hs2 = s / 2;
            let bx, by, bw, bh;
            if (obj.type === 'polyline') {
                const bb = this.polylineBBox(obj);
                bx = bb.x; by = bb.y; bw = bb.w; bh = bb.h;
            } else {
                bx = obj.x; by = obj.y; bw = obj.width; bh = obj.height;
            }

            // Draw the overlay in local coordinates and rotate the whole group, so
            // the box hugs the shape instead of ballooning into an outer bbox.
            const rt = this.rotAttr(obj);
            const local = this.getLocalHandles(obj);
            const stemTop = by - ROT_HANDLE_GAP / this.scale;

            let svg = `<g${rt} pointer-events="none">`;
            if (obj.type === 'image' && (this.openSections.has('sessions') || obj.pauseAtSplit) && Math.round(obj.height / 0.1) >= 2) {
                const split = imageSessionRange(obj, 1).end;
                const sy = obj.y + split * 0.1;
                svg += `<line x1="${fmt(obj.x)}" y1="${fmt(sy)}" x2="${fmt(obj.x + obj.width)}" y2="${fmt(sy)}" stroke="#d4a853" stroke-width="${fmt(2 / this.scale)}" stroke-dasharray="${fmt(6 / this.scale)} ${fmt(4 / this.scale)}"/>`;
            }
            svg += `<rect x="${fmt(bx)}" y="${fmt(by)}" width="${fmt(bw)}" height="${fmt(bh)}" fill="none" stroke="#ffffff" stroke-width="${fmt(1.5 / this.scale)}" stroke-dasharray="${fmt(6 / this.scale)} ${fmt(4 / this.scale)}"/>`;
            // Stem connecting the shape to its rotate grip.
            svg += `<line x1="${fmt(bx + bw / 2)}" y1="${fmt(by)}" x2="${fmt(bx + bw / 2)}" y2="${fmt(stemTop)}" stroke="#d4a853" stroke-width="${fmt(1 / this.scale)}"/>`;
            for (const h of local) {
                if (h.name === 'rot') {
                    svg += `<circle cx="${fmt(h.x)}" cy="${fmt(h.y)}" r="${fmt(4.5 / this.scale)}" fill="#d4a853" stroke="#0a0a0f" stroke-width="${fmt(1 / this.scale)}" data-handle="rot"/>`;
                } else {
                    svg += `<rect x="${fmt(h.x - hs2)}" y="${fmt(h.y - hs2)}" width="${fmt(s)}" height="${fmt(s)}" fill="#ffffff" stroke="#0a0a0f" stroke-width="${fmt(1 / this.scale)}" rx="${fmt(1 / this.scale)}" data-handle="${h.name}"/>`;
                }
            }
            svg += '</g>';
            this.dom.selectionLayer.innerHTML = svg;
        }

        updateStatus() {
            const removeBtn = document.getElementById('remove-board');
            removeBtn.classList.toggle('hidden', !this.board);
            removeBtn.textContent = this.boardJob.plates ? '✕ Remove tiling' : '✕ Remove board';
            this.dom.statusBed.textContent = this.board
                ? `${this.boardJob.plates ? 'Build plates' : 'Board'} ${fmt(this.board.x)} × ${fmt(this.board.y)} mm · laser ${fmt(this.laser.x)} × ${fmt(this.laser.y)} mm`
                : `${fmt(this.bed.x)} × ${fmt(this.bed.y)} mm`;
            this.dom.statusZoom.textContent = `${Math.round(this.scale * 100)}%`;
        }

        updateMousePos(wx, wy) {
            this.dom.statusPos.textContent = `${fmt(wx)}, ${fmt(wy)} mm`;
        }

        // ---------- LAYERS PANEL ----------

        layerTypeIcon(obj) {
            const attrs = 'viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
            switch (obj.type) {
                case 'rect': return `<svg ${attrs}><rect x="3" y="3" width="18" height="18" rx="2"/></svg>`;
                case 'ellipse': return `<svg ${attrs}><circle cx="12" cy="12" r="10"/></svg>`;
                case 'text': return `<svg ${attrs}><polyline points="4 7 4 4 20 4 20 7"/><line x1="9" y1="20" x2="15" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/></svg>`;
                case 'polyline': return `<svg ${attrs}><polyline points="3 21 9 3 15 21 21 9"/></svg>`;
                case 'image': return `<svg ${attrs}><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;
                case 'vector': return `<svg ${attrs}><path d="M4 20c4-1 6-6 8-10s4-6 8-6"/><circle cx="4" cy="20" r="1.5"/><circle cx="20" cy="4" r="1.5"/></svg>`;
                case 'shadetest': if (isLineTest(obj)) return `<svg ${attrs}><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>`;
                    return `<svg ${attrs}><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18M15 3v18"/><rect x="15" y="3" width="6" height="18" fill="currentColor"/></svg>`;
                default: return `<svg ${attrs}><circle cx="12" cy="12" r="3"/></svg>`;
            }
        }

        renderLayersPanel() {
            if (!this.dom.layersList) return;
            let html = '';
            for (const o of this.objects) {
                const isSel = o.id === this.selectedId;
                const eyeSvg = o.visible !== false
                    ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>'
                    : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
                html += `
                <div class="layer-item${isSel ? ' selected' : ''}" data-id="${o.id}">
                  <div class="layer-head">
                    <span class="layer-type-icon">${this.layerTypeIcon(o)}</span>
                    <button class="layer-visibility${o.visible !== false ? ' active' : ''}" title="${o.visible !== false ? 'Hide and leave out of the export' : 'Show and include in the export'}">${eyeSvg}</button>
                    <span class="layer-name" title="${escapeHtml(o.name || 'Item')}">${escapeHtml(o.name || 'Item')}</span>
                    <div class="layer-actions">
                        <button class="layer-up" title="Burn earlier">▲</button>
                        <button class="layer-down" title="Burn later">▼</button>
                        <button class="layer-delete" title="Delete">×</button>
                    </div>
                    <span class="item-state"></span>
                  </div>
                </div>`;
            }
            this.dom.layersList.innerHTML = html;
            const open = this.dom.layersList.querySelector('.layer-item.selected');
            if (open) open.appendChild(this.dom.panelBody);
            this.updateReadiness();
        }

        onLayerClick(e) {
            const item = e.target.closest('.layer-item');
            if (!item) return;
            const id = parseInt(item.dataset.id, 10);

            if (e.target.closest('.layer-visibility')) {
                this.toggleLayerVisibility(id);
                return;
            }
            if (e.target.closest('.layer-up')) {
                this.moveLayerDown(id); // earlier in the list = burned earlier
                return;
            }
            if (e.target.closest('.layer-down')) {
                this.moveLayerUp(id);
                return;
            }
            if (e.target.closest('.layer-delete')) {
                this.deleteLayer(id);
                return;
            }

            if (id !== this.selectedId && e.target.tagName !== 'INPUT') this.selectObject(id);
        }

        onLayerDblClick(e) {
            const nameEl = e.target.closest('.layer-name');
            if (!nameEl) return;
            const item = nameEl.closest('.layer-item');
            if (!item) return;
            this.startLayerRename(parseInt(item.dataset.id, 10));
        }

        startLayerRename(id) {
            const obj = this.objects.find(o => o.id === id);
            if (!obj) return;
            const item = this.dom.layersList.querySelector(`.layer-item[data-id="${id}"]`);
            const nameEl = item ? item.querySelector('.layer-name') : null;
            if (!nameEl) return;

            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'layer-rename-input';
            input.value = obj.name || '';
            nameEl.replaceWith(input);
            input.focus();
            input.select();

            const finish = () => {
                const val = input.value.trim();
                if (val) this.renameLayer(id, val);
                else this.renderLayersPanel();
            };

            input.addEventListener('blur', finish, { once: true });
            input.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
                if (ev.key === 'Escape') { input.value = obj.name || ''; input.blur(); }
            });
        }

        onLayerContextMenu(e) {
            const item = e.target.closest('.layer-item');
            if (!item) return;
            e.preventDefault();
            const id = parseInt(item.dataset.id, 10);
            this.ctxLayerId = id;
            this.selectObject(id);
            const menu = this.dom.layerContextMenu;
            menu.classList.remove('hidden');
            // Keep the menu on-screen when opened near the bottom edge.
            const rect = menu.getBoundingClientRect();
            menu.style.left = `${Math.min(e.clientX, window.innerWidth - rect.width - 4)}px`;
            menu.style.top = `${Math.min(e.clientY, window.innerHeight - rect.height - 4)}px`;
        }

        hideLayerContextMenu() {
            this.ctxLayerId = null;
            this.dom.layerContextMenu.classList.add('hidden');
        }

        onLayerContextAction(e) {
            const btn = e.target.closest('.context-menu-item');
            if (!btn) return;
            const id = this.ctxLayerId;
            this.hideLayerContextMenu();
            if (id == null) return;
            if (btn.dataset.ctx === 'rename') this.startLayerRename(id);
            else if (btn.dataset.ctx === 'duplicate') this.duplicateLayer(id);
            else if (btn.dataset.ctx === 'delete') this.deleteLayer(id);
        }

        duplicateLayer(id) {
            const src = this.objects.find(o => o.id === id);
            if (!src) return;
            const copy = this.snapshotObject(src);
            copy.id = this.nextId++;
            // Nudge the copy so it doesn't sit invisibly on top of the original.
            const OFFSET = 5;
            if (copy.type === 'polyline' && copy.points) {
                copy.points = copy.points.map(p => ({ x: p.x + OFFSET, y: p.y + OFFSET }));
            } else {
                copy.x = (copy.x || 0) + OFFSET;
                copy.y = (copy.y || 0) + OFFSET;
            }
            const base = `${src.name || 'Layer'} copy`;
            let name = base;
            let n = 2;
            while (this.objects.some(o => o.name === name)) name = `${base} ${n++}`;
            copy.name = name;
            const idx = this.objects.findIndex(o => o.id === id);
            this.objects.splice(idx + 1, 0, copy);
            this.pushUndo({ type: 'add', obj: this.snapshotObject(copy) });
            this.selectObject(copy.id);
            this.renderObjects();
            this.renderSelection();
            this.renderLayersPanel();
        }

        toggleLayerVisibility(id) {
            const obj = this.objects.find(o => o.id === id);
            if (!obj) return;
            obj.visible = obj.visible === false ? true : false;
            if (obj.visible === false && this.selectedId === id) {
                this.selectObject(null);
            }
            this.renderObjects();
            this.renderSelection();
            this.renderLayersPanel();
        }

        moveLayerUp(id) {
            const i = this.objects.findIndex(o => o.id === id);
            if (i === -1 || i >= this.objects.length - 1) return;
            [this.objects[i], this.objects[i + 1]] = [this.objects[i + 1], this.objects[i]];
            this.renderObjects();
            this.renderSelection();
            this.renderLayersPanel();
        }

        moveLayerDown(id) {
            const i = this.objects.findIndex(o => o.id === id);
            if (i <= 0) return;
            [this.objects[i], this.objects[i - 1]] = [this.objects[i - 1], this.objects[i]];
            this.renderObjects();
            this.renderSelection();
            this.renderLayersPanel();
        }

        renameLayer(id, name) {
            const obj = this.objects.find(o => o.id === id);
            if (!obj) return;
            obj.name = name;
            this.renderLayersPanel();
            if (this.selectedId === id) this.updatePropertiesPanel();
        }

        deleteLayer(id) {
            const idx = this.objects.findIndex(o => o.id === id);
            const obj = idx >= 0 ? this.objects[idx] : null;
            if (obj) {
                this.pushUndo({ type: 'delete', obj: this.snapshotObject(obj), index: idx });
            }
            this.objects = this.objects.filter(o => o.id !== id);
            if (this.selectedId === id) this.selectObject(null);
            this.renderObjects();
            this.renderLayersPanel();
        }

        // ---------- UNDO / REDO ----------

        snapshotObject(obj) {
            return JSON.parse(JSON.stringify(obj));
        }

        pushUndo(cmd) {
            this.undoStack.push(cmd);
            if (this.undoStack.length > 100) this.undoStack.shift();
            this.redoStack = [];
            this.markDirty();
            this.updateUndoRedoButtons();
        }

        undo() {
            if (this.undoStack.length === 0) return;
            const cmd = this.undoStack.pop();
            this.applyCommand(cmd, true);
            this.redoStack.push(cmd);
            this.markDirty();
            this.updateUndoRedoButtons();
        }

        redo() {
            if (this.redoStack.length === 0) return;
            const cmd = this.redoStack.pop();
            this.applyCommand(cmd, false);
            this.undoStack.push(cmd);
            this.markDirty();
            this.updateUndoRedoButtons();
        }

        applyCommand(cmd, reverse) {
            // add/delete/outline branches perform the recorded action, while the
            // move/resize/property/preset branches restore the OLD values (their
            // un* twins apply the new ones), so those flip the other way.
            const restoring = ['move', 'resize', 'property', 'preset'].includes(cmd.type);
            const type = restoring === !!reverse ? cmd.type : this.invertType(cmd.type);
            if (type === 'crop') {
                const to = reverse ? cmd.before : cmd.after;
                this.objects = this.objects.map(o => o.id === to.id ? this.snapshotObject(to) : o);
            } else if (type === 'outline') {
                if (reverse) {
                    const ids = new Set(cmd.objects.map(o => o.id));
                    this.objects = this.objects.filter(o => !ids.has(o.id));
                    this.selectObject(null);
                } else {
                    this.objects.push(...cmd.objects.map(o => this.snapshotObject(o)));
                    this.selectObject(cmd.objects[cmd.objects.length - 1].id);
                }
            } else if (type === 'add') {
                const obj = { ...cmd.obj };
                this.objects.push(obj);
                this.selectObject(obj.id);
            } else if (type === 'delete') {
                this.objects = this.objects.filter(o => o.id !== cmd.obj.id);
                if (this.selectedId === cmd.obj.id) this.selectObject(null);
            } else if (type === 'move') {
                const obj = this.objects.find(o => o.id === cmd.objId);
                if (obj) { obj.x = cmd.oldX; obj.y = cmd.oldY; }
            } else if (type === 'unmove') {
                const obj = this.objects.find(o => o.id === cmd.objId);
                if (obj) { obj.x = cmd.newX; obj.y = cmd.newY; }
            } else if (type === 'resize') {
                const obj = this.objects.find(o => o.id === cmd.objId);
                if (obj) { obj.x = cmd.oldX; obj.y = cmd.oldY; obj.width = cmd.oldW; obj.height = cmd.oldH; }
            } else if (type === 'unresize') {
                const obj = this.objects.find(o => o.id === cmd.objId);
                if (obj) { obj.x = cmd.newX; obj.y = cmd.newY; obj.width = cmd.newW; obj.height = cmd.newH; }
            } else if (type === 'property') {
                const obj = this.objects.find(o => o.id === cmd.objId);
                if (obj) {
                    obj[cmd.prop] = cmd.oldVal;
                    if (['text', 'fontSize', 'font'].includes(cmd.prop)) this.measureTextObject(obj);
                    if (cmd.prop === 'test') this.sizeShadeTest(obj);
                }
            } else if (type === 'unproperty') {
                const obj = this.objects.find(o => o.id === cmd.objId);
                if (obj) {
                    obj[cmd.prop] = cmd.newVal;
                    if (['text', 'fontSize', 'font'].includes(cmd.prop)) this.measureTextObject(obj);
                    if (cmd.prop === 'test') this.sizeShadeTest(obj);
                }
            } else if (type === 'preset') {
                const obj = this.objects.find(o => o.id === cmd.objId);
                if (obj) {
                    obj.presetName = cmd.oldPreset; obj.power = cmd.oldPower; obj.speed = cmd.oldSpeed; obj.mode = cmd.oldMode;
                    if (cmd.oldPasses !== undefined) obj.passes = cmd.oldPasses;
                }
            } else if (type === 'unpreset') {
                const obj = this.objects.find(o => o.id === cmd.objId);
                if (obj) {
                    obj.presetName = cmd.newPreset; obj.power = cmd.newPower; obj.speed = cmd.newSpeed; obj.mode = cmd.newMode;
                    if (cmd.newPasses !== undefined) obj.passes = cmd.newPasses;
                }
            }
            this.renderObjects();
            this.renderSelection();
            this.renderLayersPanel();
            if (this.selectedId) this.updatePropertiesPanel();
        }

        invertType(type) {
            const map = { move: 'unmove', unmove: 'move', resize: 'unresize', unresize: 'resize', property: 'unproperty', unproperty: 'property', preset: 'unpreset', unpreset: 'preset', add: 'delete', delete: 'add' };
            return map[type] || type;
        }

        updateUndoRedoButtons() {
            const undoBtn = document.getElementById('tool-undo');
            const redoBtn = document.getElementById('tool-redo');
            if (undoBtn) undoBtn.style.opacity = this.undoStack.length ? '1' : '0.3';
            if (redoBtn) redoBtn.style.opacity = this.redoStack.length ? '1' : '0.3';
        }

        // ---------- TEXT ----------

        // ---------- WOOD: COLOURS AND THICKNESS ----------

        currentWood() {
            return this.wood.list[this.wood.current] || null;
        }

        saveWood() {
            try { localStorage.setItem(WOOD_KEY, JSON.stringify(this.wood)); }
            catch (_e) { alert('The wood colours could not be stored on this device. Save the project to keep them.'); }
        }

        // Colours or wood changed: every preview may look different now.
        refreshWood() {
            this.saveWood();
            this.renderWoodBar();
            this.updatePropertiesPanel();
            this.renderObjects();
        }

        addWood(name) {
            const wood = C.cleanWood({ name });
            if (!wood) return null;
            const i = this.wood.list.findIndex(w => w.name.toLowerCase() === wood.name.toLowerCase());
            if (i < 0) this.wood.list.push(wood);
            this.wood.current = i < 0 ? this.wood.list.length - 1 : i;
            return this.currentWood();
        }

        renderWoodBar() {
            const options = this.wood.list.map((w, i) => `<option value="${i}"${i === this.wood.current ? ' selected' : ''}>${escapeHtml(w.name)}</option>`).join('');
            document.querySelectorAll('[data-wood-select]').forEach(el => {
                el.innerHTML = `${this.wood.list.length ? '' : '<option value="">Not set</option>'}${options}<option value="new">Add a wood…</option>`;
            });
            const mm = document.getElementById('wood-mm'), watts = document.getElementById('laser-watts');
            if (document.activeElement !== mm) mm.value = this.wood.mm || '';
            if (document.activeElement !== watts) watts.value = this.wood.watts || '';
        }

        onWoodSelect(value) {
            if (value === 'new') {
                const name = prompt('Name of the wood, for example Basswood:');
                if (name) this.addWood(name);
            } else if (value !== '') this.wood.current = Number(value);
            this.refreshWood();
            if (!this.dom.colorsModal.classList.contains('hidden')) this.renderColors();
        }

        // Colour of filled areas burned with these numbers, or null when unknown.
        // Swatches are burned with 0.1 mm between lines, like pictures.
        woodColor(n) {
            if (!C || (n.interval || 0.1) !== 0.1) return null;
            return C.predict(this.currentWood(), n);
        }

        // Numbers behind a colour note: an item, SVG colour i, or picture section i.
        colorSource(obj, i) {
            if (S.usesSections(obj)) return obj.shades[i] && { ...obj.shades[i], passes: obj.passes };
            if (obj.type === 'vector') return obj.ops[i] && obj.ops[i].op === 'fill' ? obj.ops[i] : null;
            return S.fillNumbers(obj);
        }

        colorNoteHTML(i) {
            return `<div class="color-note"><span class="color-chip" data-color-chip="${i}"></span><span data-color-note="${i}"></span>
                <button class="link-btn" data-card-act="pick-color" data-vl="${i}">Pick a wood colour</button></div>`;
        }

        // What the user has burned on a board this thin without going through.
        okText(wood) {
            return wood.deep.ok.filter(o => this.wood.mm >= o.mm)
                .map(o => ` Up to ${fmt(o.power)}% at ${fmt(o.speed)} mm/min or faster is okay on ${fmt(o.mm)} mm.`).join('');
        }

        // Why these numbers could cut through this board, or ''.
        deepWarning(n) {
            const wood = this.currentWood(), d = wood && wood.deep, mm = this.wood.mm;
            if (!d || !n || !(n.power >= d.power) || mm > d.mm + 0.1 || C.knownOk(wood, n, mm)) return '';
            const thin = C.safeWood(wood, mm) !== wood, slow = n.speed && n.speed < d.speed;
            return `Careful: ${fmt(d.power)}% and up almost cut through ${fmt(d.mm)} mm at the edges of your test.${thin
                ? ` Your board is only ${fmt(mm)} mm, so it could go through.` : ''}${this.okText(wood)}${(n.passes || 1) > 1 || slow
                ? ` ${slow ? 'This is slower than anything you tested' : 'More than one pass goes deeper than your test'}.` : ''} Try it on scrap first.`;
        }

        // Kept in step while the user types.
        updateColorNotes() {
            const obj = this.objects.find(o => o.id === this.selectedId), wood = this.currentWood();
            if (!obj) return;
            this.dom.panelBody.querySelectorAll('[data-deep-note]').forEach(el => {
                const list = S.usesSections(obj) ? obj.shades.map((_, i) => i) : [Number(el.dataset.deepNote)];
                el.textContent = list.map(i => this.deepWarning(this.colorSource(obj, i))).sort((a, b) => b.length - a.length)[0] || '';
                el.hidden = !el.textContent;
            });
            this.dom.panelBody.querySelectorAll('[data-color-chip]').forEach(chip => {
                const n = this.colorSource(obj, Number(chip.dataset.colorChip));
                const hit = n && this.woodColor(n);
                const note = this.dom.panelBody.querySelector(`[data-color-note="${chip.dataset.colorChip}"]`);
                if (chip.dataset.grey) chip.style.background = `linear-gradient(90deg, ${chip.dataset.grey} 50%, ${hit ? hit.color : chip.dataset.grey} 50%)`;
                else {
                    chip.style.background = hit ? hit.color : 'transparent';
                    chip.classList.toggle('empty', !hit);
                }
                if (note) note.textContent = chip.dataset.grey ? (hit && hit.estimated ? 'est.' : '')
                    : hit ? `${hit.estimated ? 'Estimated' : 'Measured'} on ${wood.name}` : 'Colour not known';
            });
        }

        // ---------- COLOUR CATALOG ----------

        // target: { id, i } when the user is choosing a colour for something.
        openColors(target) {
            this.colorTarget = target || null;
            this.testPhoto = null;
            this.dom.colorsModal.classList.remove('hidden');
            this.renderColors();
        }

        closeColors() {
            this.dom.colorsModal.classList.add('hidden');
            this.colorTarget = null;
            this.testPhoto = null;
        }

        colorTargetObject() {
            return this.colorTarget && this.objects.find(o => o.id === this.colorTarget.id);
        }

        renderColors() {
            this.renderWoodBar();
            const wood = this.currentWood(), target = this.colorTargetObject();
            document.getElementById('colors-title').textContent = target ? 'Pick a wood colour' : 'Wood colours';
            document.getElementById('colors-tools').classList.toggle('hidden', !wood);
            const list = document.getElementById('colors-list');
            if (!wood) {
                list.innerHTML = '<p class="panel-hint">Add the wood you burn on, then read its colours from a photo of a burned shade test.</p>';
                return;
            }
            const order = wood.swatches.map((s, i) => ({ s, i, L: C.toLab(s.color)[0] })).sort((a, b) => b.L - a.L);
            list.innerHTML = (order.length ? `
                <p class="panel-hint">${target ? `Click a colour to use its numbers for “${escapeHtml(target.name)}”.` : 'Colours you burned, lightest first.'}</p>
                <div class="color-grid">${order.map(({ s, i }) => `
                    <div class="color-tile">
                        <button class="color-face" data-swatch="${i}" style="background:${s.color}"${target ? '' : ' disabled'} aria-label="${fmt(s.power)}% at ${fmt(s.speed)} mm/min"></button>
                        <span>${fmt(s.power)}% at ${fmt(s.speed)}${s.passes > 1 ? ` × ${s.passes}` : ''}</span>
                        ${target ? '' : `<button class="link-btn danger" data-swatch-delete="${i}" aria-label="Delete ${fmt(s.power)}% at ${fmt(s.speed)}">Delete</button>`}
                    </div>`).join('')}</div>`
                : '<p class="panel-hint">No colours for this wood yet.</p>');
            document.getElementById('color-base').value = wood.base;
            document.getElementById('color-manage').classList.toggle('hidden', !!target);
            this.renderEstimate();
            this.renderPhoto();
        }

        renderEstimate() {
            const wish = document.getElementById('color-wish').value, out = document.getElementById('color-estimate');
            const hit = C.estimate(this.currentWood(), wish);
            this.colorEstimate = hit;
            out.innerHTML = !hit ? '<p class="panel-hint">Needs at least one burned colour to work from.</p>' : `
                <div class="estimate-row">
                    <span class="color-chip big" style="background:${hit.color}"></span>
                    <div><strong>${hit.estimated ? 'Estimated' : 'Measured'}: ${fmt(hit.power)}% at ${fmt(hit.speed)} mm/min${hit.passes > 1 ? ` × ${hit.passes}` : ''}</strong>
                    <p class="panel-hint">${hit.off > 8 ? 'This wood can’t reach that colour with the squares you burned. This is the closest.'
                        : hit.estimated ? 'Worked out from the squares around it. Test it on scrap first.' : 'You burned a square with these numbers.'}</p></div>
                </div>
                ${this.colorTargetObject() ? '<button class="btn-quiet" id="color-use-estimate">Use these numbers</button>' : ''}`;
        }

        applyColor(n) {
            const obj = this.colorTargetObject(), i = this.colorTarget && this.colorTarget.i;
            if (!obj || !n) return;
            const numbers = { power: n.power, speed: n.speed, passes: n.passes || 1, presetName: '' };
            if (S.usesSections(obj)) {
                // Passes belong to the whole picture.
                if ((obj.passes || 1) !== numbers.passes) this.changeNumbers(obj, { passes: numbers.passes });
                this.setShades(obj, obj.shades.map((s, k) => k === i ? { power: n.power, speed: n.speed } : s));
            } else if (obj.type === 'vector') {
                this.setVectorOps(obj, obj.ops.map((op, k) => k === i ? { ...op, ...numbers, interval: 0.1 } : op), true);
            } else this.changeNumbers(obj, numbers);
            this.closeColors();
            this.updatePropertiesPanel();
        }

        // Works out every section from the burned colours: the fastest settings
        // that still look good, or the most contrast whatever the time.
        matchWood(obj, fast) {
            const wood = this.currentWood(), n = S.usesSections(obj) ? obj.shades.length : 4;
            const safe = C.safeWood(wood, this.wood.mm), skipped = safe !== wood;
            const hit = C.matchSections(safe, n, fast);
            if (!hit) {
                alert('This needs the colours of your wood first. Burn a shade test, then read a photo of it under Wood colours.');
                this.openColors();
                return;
            }
            if ((obj.passes || 1) !== hit.passes) this.changeNumbers(obj, { passes: hit.passes });
            if (!S.usesSections(obj)) {
                this.pushUndo({ type: 'property', objId: obj.id, prop: 'engraveMode', oldVal: obj.engraveMode, newVal: 'sections' });
                obj.engraveMode = 'sections';
                if (!obj.shades) obj.shades = S.blankShades(4);
            }
            this.setShades(obj, hit.shades);
            // Older pictures where it was never chosen; a cleared box stays cleared.
            if (obj.contrast === undefined) this.setContrast(obj, true);
            const guessed = hit.shades.filter(s => (this.woodColor({ ...s, passes: hit.passes }) || {}).estimated).length;
            this.calcNote = { shades: hit.shades, text: `${fast ? 'Fastest good-looking' : 'Most contrast'} on ${wood.name}: ${fmt(hit.shades[0].speed)} mm/min. ${guessed
                ? `${guessed} of ${n} sections estimated between your burned squares.` : 'All from squares you burned.'}${hit.clear ? '' : ' These sections are close in colour: fewer would look clearer.'}${skipped
                ? `${this.okText(wood)} Left out ${this.okText(wood) ? 'the other settings from' : ''} ${fmt(wood.deep.power)}% and up: they almost cut through ${fmt(wood.deep.mm)} mm, and yours is ${fmt(this.wood.mm)} mm.`.replace('  ', ' ') : ''} Test a small piece first.` };
            this.updatePropertiesPanel();
        }

        addSwatchByHand() {
            const read = id => parseFloat(document.getElementById(id).value);
            const swatch = { color: document.getElementById('swatch-color').value, power: read('swatch-power'), speed: read('swatch-speed'), passes: read('swatch-passes') || 1 };
            const clean = C.cleanWood({ name: 'x', swatches: [swatch] }).swatches;
            const wood = this.currentWood();
            if (!clean.length || !wood) { alert('Fill in a power from 0.1 to 100 and a speed.'); return; }
            wood.swatches = C.mergeSwatches(wood.swatches, clean);
            this.refreshWood();
            this.renderColors();
        }

        // ---------- READING A PHOTO OF A TEST ----------

        // The test in the photo: the one on the plate, else the last one exported.
        photoTest() {
            const on = this.objects.filter(o => o.type === 'shadetest' && !isLineTest(o));
            const obj = on.find(o => o.id === this.selectedId) || on[on.length - 1];
            if (obj) return { ...obj.test };
            try {
                const last = JSON.parse(localStorage.getItem(LAST_TEST_KEY));
                if (S.testGrid(last)) return last;
            } catch (_e) {}
            return S.testDefaults(null);
        }

        loadTestPhoto(file) {
            const url = URL.createObjectURL(file), img = new Image();
            img.onload = () => {
                URL.revokeObjectURL(url);
                const k = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
                const canvas = document.getElementById('photo-canvas');
                const w = canvas.width = Math.round(img.naturalWidth * k), h = canvas.height = Math.round(img.naturalHeight * k);
                canvas.getContext('2d').drawImage(img, 0, 0, w, h);
                this.testPhoto = {
                    w, h, test: this.photoTest(), drag: -1,
                    corners: [[0.2, 0.3], [0.8, 0.3], [0.8, 0.7], [0.2, 0.7]].map(([x, y]) => ({ x: x * w, y: y * h }))
                };
                this.renderPhoto();
                document.getElementById('photo-area').scrollIntoView({ block: 'nearest' });
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                alert('This photo could not be opened. If it is a HEIC photo, turn it into a JPEG first.');
            };
            img.src = url;
        }

        renderPhoto() {
            const p = this.testPhoto;
            document.getElementById('photo-area').classList.toggle('hidden', !p);
            if (!p) return;
            const t = p.test;
            document.getElementById('photo-fields').innerHTML = [['from', 'Lightest power (%)'], ['to', 'Darkest power (%)'], ['steps', 'Shades'],
                ['rows', 'Speeds'], ['slow', 'Slowest (mm/min)'], ['fast', 'Fastest (mm/min)'], ['passes', 'Passes'], ['patch', 'Square size (mm)']].map(([key, label]) =>
                `<label class="num-field"><span>${label}</span><input type="number" inputmode="decimal" min="0" step="any" data-photo-test="${key}" value="${t[key] == null ? '' : fmt(t[key])}"></label>`).join('');
            this.drawPhotoGrid();
        }

        drawPhotoGrid() {
            const { w, h, test, corners } = this.testPhoto, svg = document.getElementById('photo-overlay');
            const grid = S.testGrid(test), at = C.projector(corners), r = w / 45;
            const pt = (u, v) => { const q = at(u, v); return `${q.x.toFixed(1)},${q.y.toFixed(1)}`; };
            svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
            svg.innerHTML = (grid ? C.gridCells(test.steps, test.rows, test.patch).map(c =>
                `<polygon points="${pt(c.u, c.v)} ${pt(c.u + c.w, c.v)} ${pt(c.u + c.w, c.v + c.h)} ${pt(c.u, c.v + c.h)}" fill="none" stroke="#00e5ff" stroke-width="${w / 500}"/>`).join('') : '')
                + corners.map((c, i) => `<circle cx="${c.x}" cy="${c.y}" r="${r}" fill="${i === 0 ? '#fbbf24' : '#ffffff'}" fill-opacity="0.35" stroke="${i === 0 ? '#fbbf24' : '#ffffff'}" stroke-width="${w / 250}"/>`).join('');
            document.getElementById('photo-read').disabled = !grid;
        }

        photoPoint(e) {
            const b = document.getElementById('photo-overlay').getBoundingClientRect(), p = this.testPhoto;
            return {
                x: Math.max(0, Math.min(p.w, (e.clientX - b.left) / b.width * p.w)),
                y: Math.max(0, Math.min(p.h, (e.clientY - b.top) / b.height * p.h))
            };
        }

        onPhotoField(el) {
            const key = el.dataset.photoTest, t = this.testPhoto.test, v = parseFloat(el.value);
            const limits = { steps: [2, 20], rows: [1, 8], passes: [1, 100], patch: [8, 30] }[key];
            t[key] = !Number.isFinite(v) ? null : limits ? Math.max(limits[0], Math.min(limits[1], Math.round(v))) : v;
            if (t[key] === null && limits) t[key] = limits[0];
            this.drawPhotoGrid();
        }

        readPhoto() {
            const p = this.testPhoto, wood = this.currentWood(), grid = S.testGrid(p.test);
            if (!wood || !grid) return;
            const pixels = document.getElementById('photo-canvas').getContext('2d').getImageData(0, 0, p.w, p.h);
            const found = C.readTest(pixels, p.corners, grid, p.test.passes || 1, p.test.patch);
            if (!found) { alert('The grid goes outside the photo. Put the four corners on the squares.'); return; }
            wood.swatches = C.mergeSwatches(wood.swatches, found.swatches);
            if (found.base) wood.base = found.base;
            this.testPhoto = null;
            this.refreshWood();
            this.renderColors();
            this.dom.colorsModal.querySelector('.obj-modal-body').scrollTop = 0;
        }

        initColors() {
            const $ = id => document.getElementById(id), modal = this.dom.colorsModal;
            this.on($('open-colors'), 'click', () => this.openColors());
            this.on($('colors-close'), 'click', () => this.closeColors());
            this.on(modal, 'mousedown', e => { if (e.target === modal) this.closeColors(); });
            this.on(document, 'keydown', e => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) this.closeColors(); });
            document.querySelectorAll('[data-wood-select]').forEach(el => this.on(el, 'change', () => this.onWoodSelect(el.value)));
            for (const [id, key] of [['wood-mm', 'mm'], ['laser-watts', 'watts']]) {
                this.on($(id), 'input', () => {
                    const v = parseFloat($(id).value);
                    this.wood[key] = v > 0 ? v : null;
                    this.saveWood();
                    this.updatePropertiesPanel();
                });
            }
            this.on(modal, 'click', e => {
                const wood = this.currentWood(), d = e.target.dataset;
                if (d.swatch) this.applyColor(wood.swatches[Number(d.swatch)]);
                else if (d.swatchDelete) {
                    wood.swatches = wood.swatches.filter((_, i) => i !== Number(d.swatchDelete));
                    this.refreshWood();
                    this.renderColors();
                } else if (e.target.id === 'color-use-estimate') this.applyColor(this.colorEstimate);
            });
            this.on($('color-wish'), 'input', () => this.renderEstimate());
            this.on($('color-base'), 'change', () => {
                this.currentWood().base = $('color-base').value;
                this.refreshWood();
                this.renderEstimate();
            });
            this.on($('swatch-add'), 'click', () => this.addSwatchByHand());
            this.on($('wood-rename'), 'click', () => {
                const wood = this.currentWood(), clean = wood && C.cleanWood({ name: prompt('Name of the wood:', wood.name) });
                if (!clean) return;
                wood.name = clean.name;
                this.refreshWood();
                this.renderColors();
            });
            this.on($('wood-delete'), 'click', () => {
                const wood = this.currentWood();
                if (!wood || !confirm(`Delete ${wood.name} and its ${wood.swatches.length} colours from this device?`)) return;
                this.wood.list.splice(this.wood.current, 1);
                this.wood.current = 0;
                this.refreshWood();
                this.renderColors();
            });
            this.on($('photo-open'), 'click', () => $('photo-input').click());
            this.on($('photo-input'), 'change', () => {
                if ($('photo-input').files[0]) this.loadTestPhoto($('photo-input').files[0]);
                $('photo-input').value = '';
            });
            this.on($('photo-fields'), 'input', e => { if (e.target.dataset.photoTest) this.onPhotoField(e.target); });
            this.on($('photo-read'), 'click', () => this.readPhoto());
            const overlay = $('photo-overlay');
            this.on(overlay, 'pointerdown', e => {
                const p = this.testPhoto, q = this.photoPoint(e);
                const far = c => Math.hypot(c.x - q.x, c.y - q.y);
                p.drag = p.corners.reduce((a, c, i) => far(c) < far(p.corners[a]) ? i : a, 0);
                overlay.setPointerCapture(e.pointerId);
                e.preventDefault();
            });
            this.on(overlay, 'pointermove', e => {
                const p = this.testPhoto;
                if (!p || p.drag < 0) return;
                p.corners[p.drag] = this.photoPoint(e);
                this.drawPhotoGrid();
            });
            for (const end of ['pointerup', 'pointercancel']) this.on(overlay, end, () => { if (this.testPhoto) this.testPhoto.drag = -1; });
            this.renderWoodBar();
        }

        // ---------- CUTTING SUGGESTION ----------

        // Only ever an offer: nothing is filled in until the user takes it.
        cutSuggestion() {
            if (!C) return null;
            const wood = this.currentWood();
            return C.suggestCut({ mm: this.wood.mm, wood: wood && wood.name, presets: this.presets.cut, watts: this.wood.watts });
        }

        cutSuggestionHTML(i) {
            const cut = this.cutSuggestion();
            if (!cut) {
                return `<p class="panel-hint">${this.wood.mm > 0 ? 'For a cutting suggestion, add your laser’s watts under Your wood, or save a cut preset with its thickness in the name, like “Basswood 4mm”.'
                    : 'Enter the thickness under Your wood for a cutting suggestion.'}</p>`;
            }
            const why = !cut.preset ? `A rough estimate for a ${fmt(cut.watts)} W diode laser in basswood or thin plywood. Harder wood needs more.`
                : cut.exact ? `From your preset “${escapeHtml(cut.preset)}”.`
                : `Estimated from your preset “${escapeHtml(cut.preset)}”${cut.otherWood ? ', which is for another wood' : ''}.`;
            return `<div class="cut-tip"><p><strong>Suggested for ${fmt(this.wood.mm)} mm: ${fmt(cut.power)}% at ${fmt(cut.speed)} mm/min, ${cut.passes} pass${cut.passes === 1 ? '' : 'es'}</strong></p>
                <p class="panel-hint">${why} Test on scrap first.</p>
                <button class="btn-quiet" data-card-act="use-cut" data-vl="${i}">Use these numbers</button></div>`;
        }

        useCutSuggestion(obj, i) {
            const cut = this.cutSuggestion();
            if (!cut) return;
            const numbers = { power: cut.power, speed: cut.speed, passes: cut.passes, presetName: '' };
            if (obj.type === 'vector') this.setVectorOps(obj, obj.ops.map((op, k) => k === i ? { ...op, ...numbers } : op));
            else {
                this.changeNumbers(obj, numbers);
                this.updatePropertiesPanel();
            }
        }

        // Projects carry the wood they were made for.
        openProjectWood(data) {
            const wood = C && C.cleanWood(data.wood);
            if (wood) {
                const own = this.addWood(wood.name);
                // On this device's own colours win over the file's.
                if (!own.swatches.length) own.base = wood.base;
                own.swatches = C.mergeSwatches(wood.swatches, own.swatches);
            }
            if (data.woodMm > 0) this.wood.mm = data.woodMm;
            if (wood || data.woodMm > 0) {
                this.saveWood();
                this.renderWoodBar();
            }
        }

        // ---------- FONTS ----------

        // '' is the plain font the app always used. Other names are fonts of this
        // device, or font files the user added (kept on the device and in projects).
        cssFont(name, px) {
            return `${px}px ${name ? `"${name}", ` : ''}sans-serif`;
        }

        // A missing font would silently burn as plain letters, so check for it:
        // an installed one gives other widths than at least one fallback.
        hasFont(name) {
            if (!name || this.userFonts[name]) return true;
            if (!this.fontCache) this.fontCache = new Map();
            if (!this.fontCache.has(name)) {
                const ctx = document.createElement('canvas').getContext('2d');
                const width = family => {
                    ctx.font = `72px ${family}`;
                    return ctx.measureText('mmMwWLliI0O&fgQ').width;
                };
                this.fontCache.set(name, ['monospace', 'serif', 'sans-serif'].some(f => width(`"${name}", ${f}`) !== width(f)));
            }
            return this.fontCache.get(name);
        }

        missingFont(obj) {
            return obj.type === 'text' && !!obj.font && !this.hasFont(obj.font);
        }

        fontSelectHTML(obj) {
            const current = obj.font || '';
            const groups = [
                ['Your font files', Object.keys(this.userFonts)],
                ['Cursive and curly', CURSIVE_FONTS.filter(f => this.hasFont(f))],
                ['Other', ['', ...OTHER_FONTS.filter(f => this.hasFont(f))]],
                ['All fonts on this device', this.deviceFonts]
            ];
            const seen = new Set();
            const html = groups.map(([label, names]) => {
                const own = names.filter(n => !seen.has(n) && seen.add(n));
                return own.length ? `<optgroup label="${label}">${own.map(n =>
                    `<option value="${escapeHtml(n)}" style="font-family:${n ? `'${escapeHtml(n)}'` : 'sans-serif'};font-size:1.15rem"${n === current ? ' selected' : ''}>${n ? escapeHtml(n) : 'Plain'}</option>`).join('')}</optgroup>` : '';
            }).join('');
            const missing = this.missingFont(obj);
            return `
                <div class="prop-row"><label for="prop-font">Font</label>
                    <select id="prop-font" class="preset-pick${missing ? ' needs' : ''}">${seen.has(current) ? '' : `<option value="${escapeHtml(current)}" selected>${escapeHtml(current)}${missing ? ' (not on this device)' : ''}</option>`}${html}</select></div>
                ${missing ? `<p class="needs-note">This device doesn't have “${escapeHtml(current)}”. Pick another font or add its file.</p>` : ''}
                <div class="card-links">
                    <button class="link-btn" data-card-act="add-font">Add a font file</button>
                    ${typeof window.queryLocalFonts === 'function' && !this.deviceFonts.length ? '<button class="link-btn" data-card-act="device-fonts">Show all my fonts</button>' : ''}
                </div>`;
        }

        setFont(obj, font) {
            if ((obj.font || '') === font) return;
            const oldVal = obj.font || '';
            obj.font = this.lastFont = font;
            this.measureTextObject(obj);
            this.pushUndo({ type: 'property', objId: obj.id, prop: 'font', oldVal, newVal: font });
            this.renderObjects();
            this.renderSelection();
            this.updatePropertiesPanel();
        }

        // Chrome and Edge on a computer can list every installed font, after asking.
        async showDeviceFonts() {
            try {
                const fonts = await window.queryLocalFonts();
                this.deviceFonts = [...new Set(fonts.map(f => cleanFontName(f.family)))].filter(Boolean).sort((a, b) => a.localeCompare(b));
            } catch (_e) { /* treated as not allowed below */ }
            if (!this.deviceFonts.length) alert('The browser did not share your fonts. You can still add a font file.');
            this.updatePropertiesPanel();
        }

        async registerFont(name, base64) {
            const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
            const face = new FontFace(name, bytes.buffer);
            await face.load();
            document.fonts.add(face);
            this.userFonts[name] = base64;
            if (this.fontCache) this.fontCache.delete(name);
        }

        async addFontFile(file) {
            const obj = this.objects.find(o => o.id === this.selectedId);
            const name = cleanFontName(file.name.replace(/\.[^.]+$/, ''));
            try {
                if (!name) throw new Error('no name');
                const url = await new Promise((resolve, reject) => {
                    const r = new FileReader();
                    r.onload = () => resolve(r.result);
                    r.onerror = reject;
                    r.readAsDataURL(file);
                });
                await this.registerFont(name, url.slice(url.indexOf(',') + 1));
            } catch (_e) {
                alert(`${file.name} could not be used. Choose a .ttf, .otf, .woff or .woff2 font.`);
                return;
            }
            try { localStorage.setItem(FONTS_KEY, JSON.stringify(this.userFonts)); }
            catch (_e) { alert(`${name} is too big to remember on this device. It works now, and is kept in projects you save.`); }
            this.refreshText();
            if (obj && obj.type === 'text' && this.objects.includes(obj)) this.setFont(obj, name);
        }

        loadUserFonts(fonts) {
            const list = Object.entries(fonts || {}).filter(([n, d]) => n && n === cleanFontName(n) && typeof d === 'string' && !this.userFonts[n]);
            if (!list.length) return this.fontsReady;
            this.fontsReady = Promise.all([this.fontsReady, ...list.map(([n, d]) => this.registerFont(n, d).catch(() => dwarn('fonts', `could not load "${n}"`)))])
                .then(() => this.refreshText());
            return this.fontsReady;
        }

        // A font arrived: letters have another size now.
        refreshText() {
            this.objects.forEach(o => { if (o.type === 'text' && o.font) this.measureTextObject(o); });
            this.renderObjects();
            this.renderSelection();
            this.updatePropertiesPanel();
        }

        // Outer edges of the letters themselves, in 0.1 mm pixels. Curly letters
        // reach past the space they are set in, so that space would cut them off.
        inkBox(obj) {
            const ctx = document.createElement('canvas').getContext('2d');
            const px = Math.max(10, obj.fontSize * 10);
            ctx.font = this.cssFont(obj.font, px);
            const m = ctx.measureText(obj.text || '');
            const left = Math.ceil(m.actualBoundingBoxLeft) + 1, up = Math.ceil(m.actualBoundingBoxAscent) + 1;
            return {
                px, left, up,
                w: Math.max(1, left + Math.ceil(m.actualBoundingBoxRight) + 1),
                h: Math.max(1, up + Math.ceil(m.actualBoundingBoxDescent) + 1)
            };
        }

        measureTextObject(obj) {
            if (obj.font) {
                const b = this.inkBox(obj);
                obj.width = b.w / 10;
                obj.height = b.h / 10;
                return;
            }
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            const pxSize = Math.max(10, obj.fontSize * 10);
            ctx.font = `${pxSize}px sans-serif`;
            const metrics = ctx.measureText(obj.text || '');
            obj.width = metrics.width / 10;
            obj.height = obj.fontSize * 1.2;
        }

        // ---------- POLYLINE ----------

        renderPolylinePreview() {
            const pts = this.polylinePoints;
            if (pts.length < 2) return;
            const d = pts.map((p, i) => (i === 0 ? 'M' : 'L') + fmt(p.x) + ',' + fmt(p.y)).join(' ');
            const svg = `<path d="${d}" fill="none" stroke="#ffffff" stroke-width="${fmt(1 / this.scale)}" stroke-dasharray="${fmt(4 / this.scale)} ${fmt(4 / this.scale)}"/>`;
            this.dom.objectsLayer.innerHTML = this.objects.filter(o => o.visible !== false).map(o => this.objectToSVG(o)).join('') + svg;
        }

        finishPolyline() {
            const pts = this.polylinePoints.map(p => ({ x: p.x, y: p.y }));
            if (pts.length >= 3) {
                this.addObject({
                    type: 'polyline',
                    points: pts,
                    mode: this.mode,
                    x: 0,
                    y: 0,
                    width: 0,
                    height: 0
                });
            }
            this.isPolylineDrawing = false;
            this.polylinePoints = [];
            this.renderObjects();
            if (pts.length >= 3) {
                this.setTool('select');
                this.focusNumbers(this.objects[this.objects.length - 1]);
            }
        }

        cancelPolyline() {
            this.isPolylineDrawing = false;
            this.polylinePoints = [];
            this.renderObjects();
        }

        // ---------- SNAP & GUIDES ----------

        renderGuides(obj) {
            const guides = [];
            const threshold = 2;
            // Guides track the rotated footprint, so they line up with the edges the
            // user can actually see rather than the shape's unrotated box.
            const bb = this.rotatedBBox(obj);
            const centerX = bb.x + bb.w / 2;
            const centerY = bb.y + bb.h / 2;
            const rightX = bb.x + bb.w;
            const bottomY = bb.y + bb.h;

            const checks = [
                { val: bb.x, target: 0, label: 'bed-left' },
                { val: centerX, target: this.bed.x / 2, label: 'bed-hcenter' },
                { val: rightX, target: this.bed.x, label: 'bed-right' },
                { val: bb.y, target: 0, label: 'bed-top' },
                { val: centerY, target: this.bed.y / 2, label: 'bed-vcenter' },
                { val: bottomY, target: this.bed.y, label: 'bed-bottom' }
            ];

            for (const other of this.objects) {
                if (other.id === obj.id) continue;
                const ob = this.rotatedBBox(other);
                const ocx = ob.x + ob.w / 2;
                const ocy = ob.y + ob.h / 2;
                const orx = ob.x + ob.w;
                const oby = ob.y + ob.h;
                checks.push(
                    { val: bb.x, target: ob.x, label: 'obj-left' },
                    { val: centerX, target: ocx, label: 'obj-hcenter' },
                    { val: rightX, target: orx, label: 'obj-right' },
                    { val: bb.y, target: ob.y, label: 'obj-top' },
                    { val: centerY, target: ocy, label: 'obj-vcenter' },
                    { val: bottomY, target: oby, label: 'obj-bottom' }
                );
            }

            for (const c of checks) {
                if (Math.abs(c.val - c.target) < threshold) {
                    const isHoriz = c.label.includes('left') || c.label.includes('right') || c.label.includes('hcenter');
                    if (isHoriz) {
                        guides.push(`<line x1="${fmt(c.target)}" y1="0" x2="${fmt(c.target)}" y2="${fmt(this.bed.y)}" stroke="#d4a853" stroke-width="${fmt(1 / this.scale)}" stroke-dasharray="${fmt(4 / this.scale)} ${fmt(4 / this.scale)}" opacity="0.6"/>`);
                    } else {
                        guides.push(`<line x1="0" y1="${fmt(c.target)}" x2="${fmt(this.bed.x)}" y2="${fmt(c.target)}" stroke="#d4a853" stroke-width="${fmt(1 / this.scale)}" stroke-dasharray="${fmt(4 / this.scale)} ${fmt(4 / this.scale)}" opacity="0.6"/>`);
                    }
                }
            }

            this.guides = guides;
            this.renderGuideLayer();
        }

        clearGuides() {
            this.guides = [];
            this.renderGuideLayer();
        }

        renderGuideLayer() {
            const existing = document.getElementById('guide-layer');
            if (existing) existing.remove();
            if (this.guides.length === 0) return;
            const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
            g.id = 'guide-layer';
            g.innerHTML = this.guides.join('');
            this.dom.viewport.appendChild(g);
        }

        // ---------- ALIGN ----------

        // ---------- SVG (VECTOR) OBJECTS ----------

        // ---------- CROPPING BLANK EDGES ----------

        // Swaps an item for its cropped self as one undo step.
        replaceCropped(obj, next, note = 'Blank edges were cropped. Undo now if you want them back.') {
            this.pushUndo({ type: 'crop', note, before: this.snapshotObject(obj), after: this.snapshotObject(next) });
            this.objects = this.objects.map(o => o === obj ? next : o);
            this.renderObjects();
            this.renderSelection();
            this.renderLayersPanel();
            this.updatePropertiesPanel();
        }

        // Place of a part (0-1 of the item's box) so that the artwork stays
        // exactly where it is, also on a turned item.
        cropPlace(obj, fx, fy, fw, fh) {
            const c = this.toWorld(obj, obj.x + (fx + fw / 2) * obj.width, obj.y + (fy + fh / 2) * obj.height);
            const width = obj.width * fw, height = obj.height * fh;
            return { x: c.x - width / 2, y: c.y - height / 2, width, height };
        }

        // The SVG without its blank page edges, or null when there is nothing to
        // cut. A white rectangle behind the whole page counts as blank unless it
        // was given numbers to burn.
        croppedVector(obj) {
            const page = { width: obj.natW, height: obj.natH }, tol = 0.01;
            const layers = [], ops = [];
            obj.layers.forEach((L, i) => {
                let shapes = L.shapes;
                if (L.kind === 'fill' && L.color === '#ffffff' && obj.ops[i].op === 'off') {
                    shapes = shapes.filter(sh => {
                        if (sh.rings.length !== 1 || sh.rings[0].length > 10) return true;
                        const b = V.layersBBox([{ shapes: [sh] }]);
                        return b.x > tol || b.y > tol || b.x + b.w < page.width - tol || b.y + b.h < page.height - tol;
                    });
                }
                if (!shapes.length) return;
                layers.push(shapes === L.shapes ? L : { ...L, shapes });
                ops.push(obj.ops[i]);
            });
            const geo = V.layersBBox(layers);
            if (!geo) return null;
            // Artwork outside the page never makes the box bigger; a single
            // straight line keeps the page's size across it.
            const side = (from, size, whole) => {
                const a = Math.max(0, from), b = Math.min(whole, from + size);
                return b - a > 0.1 ? [a, b - a] : [0, whole];
            };
            const [x, w] = side(geo.x, geo.w, page.width), [y, h] = side(geo.y, geo.h, page.height);
            if (w > page.width - tol && h > page.height - tol) return null;
            const shift = r => r.map((v, i) => Math.round((v - (i % 2 ? y : x)) * 1000) / 1000);
            return {
                ...obj,
                ...this.cropPlace(obj, x / page.width, y / page.height, w / page.width, h / page.height),
                natW: w, natH: h, ops,
                geomBox: { x: geo.x - x, y: geo.y - y, w: geo.w, h: geo.h },
                layers: layers.map(L => ({ ...L, shapes: L.shapes.map(sh => ({ ...sh, rings: sh.rings.map(shift) })) }))
            };
        }

        async croppedImage(obj) {
            const load = href => new Promise((resolve, reject) => {
                const img = new Image();
                img.onload = () => resolve(img);
                img.onerror = () => reject(new Error('The picture could not be read.'));
                img.src = href;
            });
            const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
            const grey = await load(obj.grayscaleHref || obj.href);
            const W = canvas.width = grey.naturalWidth, H = canvas.height = grey.naturalHeight;
            ctx.drawImage(grey, 0, 0);
            const b = getArtBounds(ctx.getImageData(0, 0, W, H));
            if (!b || (b.width === W && b.height === H)) return null;
            const next = { ...obj, ...this.cropPlace(obj, b.x / W, b.y / H, b.width / W, b.height / H), pxWidth: b.width, pxHeight: b.height };
            for (const key of ['href', 'grayscaleHref', 'contrastHref', 'ditheredHref', 'colorHref']) {
                if (!obj[key]) continue;
                const img = await load(obj[key]);
                canvas.width = b.width;
                canvas.height = b.height;
                ctx.drawImage(img, b.x, b.y, b.width, b.height, 0, 0, b.width, b.height);
                next[key] = canvas.toDataURL('image/png');
            }
            return next;
        }

        async cropBlank(obj, button) {
            const status = document.getElementById('crop-status');
            button.disabled = true;
            try {
                const before = JSON.stringify(obj);
                const next = obj.type === 'image' ? await this.croppedImage(obj) : this.croppedVector(obj);
                if (!next) status.textContent = 'There are no blank edges to crop.';
                // Changed or removed while the picture was being read: leave it.
                else if (this.objects.includes(obj) && JSON.stringify(obj) === before) this.replaceCropped(obj, next);
            } catch (err) {
                status.textContent = err.message || 'Could not crop this.';
            } finally {
                button.disabled = false;
            }
        }

        async importSvgFiles(files) {
            let placed = 0;
            for (const file of files) {
                let parsed;
                try {
                    parsed = V.parseSvgText(await file.text());
                } catch (err) {
                    alert(`${file.name}: ${err.message || 'could not read this SVG.'}`);
                    continue;
                }
                if (!parsed.layers.length || !parsed.box) {
                    alert(`${file.name} has no shapes the laser can use.${parsed.warnings.length ? '\n\n' + parsed.warnings.join('\n') : ''}`);
                    continue;
                }
                const box = parsed.box;
                const shift = r => r.map((v, i) => Math.round((i % 2 ? v - box.y : v - box.x) * 1000) / 1000);
                const layers = parsed.layers.map(L => ({
                    kind: L.kind, color: L.color,
                    shapes: L.shapes.map(sh => ({ rule: sh.rule, rings: sh.rings.map(shift) }))
                }));
                const geo = parsed.geomBox || box;
                const stem = file.name.replace(/\.svg$/i, '');
                let name = stem, n = 2;
                while (this.objects.some(o => o.name === name)) name = `${stem} ${n++}`;
                this.addObject({
                    type: 'vector', name, fileName: file.name,
                    x: (this.bed.x - box.w) / 2 + placed * 10,
                    y: (this.bed.y - box.h) / 2 + placed * 10,
                    width: box.w, height: box.h, natW: box.w, natH: box.h,
                    geomBox: { x: geo.x - box.x, y: geo.y - box.y, w: geo.w, h: geo.h },
                    layers, ops: layers.map(L => S.blankOp(L.kind, L.color)),
                    warnings: parsed.warnings, mode: 'cut', power: null, speed: null
                });
                // Files added together may share one page, so those keep lining up.
                if (files.length === 1) {
                    const full = this.objects[this.objects.length - 1], next = this.croppedVector(full);
                    if (next && lotsOfBlank(next, full)) {
                        next.x = (this.bed.x - next.width) / 2;
                        next.y = (this.bed.y - next.height) / 2;
                        this.replaceCropped(full, next);
                    }
                }
                placed++;
            }
            if (placed) {
                this.focusNumbers(this.objects.slice(-placed).find(o => S.needs(o).length));
            }
        }

        // The panel, time estimate and export filters read obj.power/speed/mode:
        // keep them in step with the per-colour settings.
        syncVectorPower(obj) {
            const on = (obj.ops || []).filter(o => o.op !== 'off' && S.isSet(o));
            obj.power = on.length ? Math.max(...on.map(o => o.power)) : 0;
            obj.speed = on.length ? Math.max(...on.map(o => o.speed)) : 0;
            obj.mode = on.length && on.every(o => o.op === 'fill') ? 'engrave' : 'cut';
        }


        onVectorLayerInput(obj, el) {
            const i = Number(el.dataset.vl), key = el.dataset.vk;
            if (!obj.ops[i]) return;
            const patch = p => obj.ops.map((op, k) => k === i ? { ...op, ...p } : op);
            if (key === 'preset') {
                const [mode, idx] = el.value.split(':');
                const p = (this.presets[mode] || [])[Number(idx)];
                this.setVectorOps(obj, patch(p ? { presetName: p.name, power: p.power, speed: p.speed, passes: p.passes || 1 } : { presetName: '' }));
                return;
            }
            const v = this.readNumber(key, el.value);
            if (v === undefined || v === obj.ops[i][key]) return;
            this.setVectorOps(obj, patch({ [key]: v, ...(key === 'interval' ? {} : { presetName: '' }) }), true);
            const preset = this.dom.panelBody.querySelector(`select[data-vl="${i}"]`);
            if (preset && key !== 'interval') preset.value = '';
        }

        // The laser settings of every colour in one SVG, with undo.
        setVectorOps(obj, ops, keepPanel) {
            this.pushUndo({ type: 'property', objId: obj.id, prop: 'ops', oldVal: obj.ops, newVal: ops });
            obj.ops = ops;
            this.syncVectorPower(obj);
            if (!keepPanel) this.updatePropertiesPanel();
            this.renderObjects();
            this.renderSelection();
        }

        // Path data for one colour layer, grouped by fill rule. Layers never change
        // after import, so the strings are cached per layer object.
        vectorPaths(L) {
            if (!this.vectorPathCache) this.vectorPathCache = new WeakMap();
            let cached = this.vectorPathCache.get(L);
            if (cached) return cached;
            const groups = new Map();
            for (const sh of L.shapes) {
                const rule = L.kind === 'fill' ? sh.rule : 'nonzero';
                let d = groups.get(rule) || '';
                for (const r of sh.rings) {
                    let s = 'M' + r[0] + ' ' + r[1];
                    for (let k = 2; k < r.length; k += 2) s += 'L' + r[k] + ' ' + r[k + 1];
                    d += s + (L.kind === 'fill' ? 'Z' : '');
                }
                groups.set(rule, d);
            }
            cached = Array.from(groups.entries());
            this.vectorPathCache.set(L, cached);
            return cached;
        }

        vectorToSVG(o, rt) {
            const sx = o.width / o.natW, sy = o.height / o.natH, wood = this.currentWood();
            const isSel = o.id === this.selectedId;
            let inner = `<rect x="0" y="0" width="${fmt(o.natW)}" height="${fmt(o.natH)}" fill="${wood && wood.swatches.length ? wood.base : '#efe2c8'}" fill-opacity="0.92" stroke="${isSel ? '#ffffff' : 'rgba(255,255,255,0.35)'}" stroke-width="1" vector-effect="non-scaling-stroke"/>`;
            o.layers.forEach((L, i) => {
                const op = (o.ops && o.ops[i]) || {};
                if (op.op === 'off') return;
                const known = op.op === 'fill' ? this.woodColor(op) : null, through = S.isThrough(o, i);
                for (const [rule, d] of this.vectorPaths(L)) {
                    inner += op.op === 'fill'
                        ? `<path d="${d}" fill="${known ? known.color : L.color === '#ffffff' ? L.color : notRed(L.color)}" fill-rule="${rule}" stroke="none"/>`
                        : `<path d="${d}" fill="none" stroke="${through ? THROUGH : notRed(L.color)}" stroke-width="${through ? 2 : 1.2}" vector-effect="non-scaling-stroke"/>`;
                }
            });
            return `<g class="cad-object"${rt} data-id="${o.id}"><g transform="translate(${fmt(o.x)} ${fmt(o.y)}) scale(${sx} ${sy})">${inner}</g></g>`;
        }

        // Fills first, then lines, red (cut) lines last.
        vectorOrder(obj) {
            const idx = obj.layers.map((_, i) => i).filter(i => {
                const op = obj.ops[i];
                return op && op.op !== 'off' && op.power > 0 && op.speed > 0;
            });
            const rank = i => obj.ops[i].op === 'fill' ? 0 : S.isThrough(obj, i) ? 2 : 1;
            return idx.sort((a, b) => rank(a) - rank(b) || a - b);
        }

        vectorClosedRings(L) {
            const rings = [];
            for (const sh of L.shapes) for (const r of sh.rings) {
                const closed = L.kind === 'fill' && (r[0] !== r[r.length - 2] || r[1] !== r[r.length - 1]);
                rings.push(closed ? r.concat([r[0], r[1]]) : r);
            }
            return rings.sort((a, b) => V.ringArea(a) - V.ringArea(b));
        }

        generateVectorMoves(obj) {
            const lines = [];
            const sx = obj.width / obj.natW, sy = obj.height / obj.natH;
            const local = (px, py) => [obj.x + px * sx, obj.y + py * sy];
            const P = (lx, ly) => this.mp(obj, lx, ly);
            const g = (cmd, p, rest) => `${cmd} X${fmt(p.x)} Y${fmt(p.y)}${rest || ''}`;
            for (const i of this.vectorOrder(obj)) {
                const L = obj.layers[i], op = obj.ops[i];
                const S = Math.round(op.power * 10), F = fmt(op.speed);
                const passes = Math.max(1, Math.floor(op.passes || 1));
                lines.push(`; ${colorName(L.color)} ${L.kind === 'fill' ? 'fill' : 'lines'}: ${op.op === 'fill' ? 'fill' : 'line'} ${fmt(op.power)}% ${fmt(op.speed)} mm/min, ${passes} pass${passes === 1 ? '' : 'es'}`);
                if (op.op === 'fill') {
                    const rows = V.scanFill(L.shapes, local, op.interval || 0.1);
                    for (let pass = 0; pass < passes; pass++) {
                        rows.forEach((row, ri) => {
                            lines.push(...this.fillRow(obj, row.y, row.spans, ri % 2 ? -1 : 1, op.speed, S));
                        });
                    }
                } else {
                    const rings = this.vectorClosedRings(L);
                    for (let pass = 0; pass < passes; pass++) {
                        for (const r of rings) {
                            const pts = [];
                            for (let k = 0; k < r.length; k += 2) pts.push(P(...local(r[k], r[k + 1])));
                            lines.push(g('G0', pts[0], ' S0'));
                            for (let k = 1; k < pts.length; k++) lines.push(g('G1', pts[k], ` S${S} F${F}`));
                        }
                    }
                }
            }
            return lines;
        }

        estimateVectorSeconds(obj) {
            if (!this.vectorTimeCache) this.vectorTimeCache = new WeakMap();
            const key = JSON.stringify([obj.width, obj.height, obj.ops]);
            const cached = this.vectorTimeCache.get(obj);
            if (cached && cached.key === key) return cached.value;
            const sx = obj.width / obj.natW, sy = obj.height / obj.natH;
            const local = (px, py) => [px * sx, py * sy];
            let seconds = 0;
            for (const i of this.vectorOrder(obj)) {
                const L = obj.layers[i], op = obj.ops[i];
                let dist = 0;
                if (op.op === 'fill') {
                    for (const row of V.scanFill(L.shapes, local, op.interval || 0.1)) {
                        // Mirrors generateVectorMoves: long gaps are rapid moves, each run adds its run-ups.
                        row.spans.forEach((sp, k) => {
                            const gap = k ? sp[0] - row.spans[k - 1][1] : Infinity;
                            dist += sp[1] - sp[0] + (gap > rowGap(op.speed) ? 2 * runUpLength(op.speed) : gap);
                        });
                    }
                } else {
                    for (const r of this.vectorClosedRings(L)) dist += V.ringLength(r) * (sx + sy) / 2;
                }
                seconds += dist / op.speed * 60 * Math.max(1, Math.floor(op.passes || 1));
            }
            this.vectorTimeCache.set(obj, { key, value: seconds });
            return seconds;
        }

        // ---------- LARGE BOARD (POSITIONS + ALIGNMENT HOLES) ----------

        // Grid button: with a tiling or board on, show its positions. Otherwise tile
        // the SVG on the canvas, or ask for one when the canvas is empty.
        onTileButton() {
            if (this.board) this.openBoardDialog();
            else if (this.objects.some(o => o.type === 'vector' && o.visible !== false)) this.tileWithPlates();
            else if (!this.objects.length) document.getElementById('tile-input').click();
            else this.openBoardDialog();
        }

        async onTileFile(input) {
            const files = Array.from(input.files || []);
            input.value = '';
            const before = this.objects.length;
            await this.importSvgFiles(files);
            if (this.objects.length > before) this.tileWithPlates();
        }

        // Cover the design with as few build plates as possible, centred on them.
        tileWithPlates() {
            const j = this.boardJob, items = this.boardItems();
            const laser = { w: this.laser.x, h: this.laser.y };
            const uw = laser.w - 2 * j.marginX, uh = laser.h - 3;
            if (items.length && uw > 0 && uh > 0) {
                const D = V.unionBox(items);
                const cols = Math.max(1, Math.ceil(D.w / uw - 1e-6)), rows = Math.max(1, Math.ceil(D.h / uh - 1e-6));
                const size = V.plateBoard(cols, rows, laser, j.marginX, 1.5);
                const dx = (size.w - D.w) / 2 - D.x, dy = (size.h - D.h) / 2 - D.y;
                if (Math.abs(dx) > 1e-6 || Math.abs(dy) > 1e-6) {
                    for (const o of this.objects) {
                        const m = { type: 'move', objId: o.id, oldX: o.x, oldY: o.y, newX: o.x + dx, newY: o.y + dy };
                        o.x = m.newX; o.y = m.newY;
                        this.pushUndo(m);
                    }
                }
            }
            this.setBoardMode(true, true);
            this.updatePropertiesPanel();
            this.openBoardDialog();
        }

        // Canvas for the plates the design touches now; it follows moves and resizes.
        plateCanvas() {
            const laser = { w: this.laser.x, h: this.laser.y }, items = this.boardItems(), m = this.boardJob.marginX;
            const g = items.length ? V.plateGrid(V.unionBox(items), laser, m, 1.5) : null;
            if (!g) return { x: laser.w, y: laser.h };
            const s = V.plateBoard(Math.max(1, g.c1 + 1), Math.max(1, g.r1 + 1), laser, m, 1.5);
            return { x: s.w, y: s.h };
        }

        // Returns true when the canvas changed size.
        syncPlateCanvas() {
            if (!this.board || !this.boardJob.plates) return false;
            const size = this.plateCanvas();
            if (Math.abs(size.x - this.board.x) < 1e-6 && Math.abs(size.y - this.board.y) < 1e-6) return false;
            this.board = size;
            this.applyCanvasSize();
            return true;
        }

        setBoardMode(on, plates) {
            const j = this.boardJob;
            j.active = !!on;
            j.plates = !!(on && plates);
            saveBoardJob(j);
            this.board = !on ? null : j.plates ? this.plateCanvas() : { x: j.w, y: j.h };
            this.boardMeasured = {};
            this.boardPlan = null;
            this.applyCanvasSize();
            this.markDirty();
        }

        // Back to the plain build plate. The board's size and settings are kept
        // for next time; only typed-in hole measurements are lost, so ask first.
        dropMeasured() {
            const measured = Object.values(this.boardMeasured).some(m => Object.values(m).some(v => v != null));
            return !measured || confirm('Remove the board? The hole positions you measured will be cleared.');
        }

        removeBoard() {
            if (!this.dropMeasured()) return;
            this.setBoardMode(false);
            this.renderBoardLayer();
        }

        // Footprints of everything on the board, in board coordinates. Imported SVGs
        // use their drawn shapes, not the file's page, so margins don't block holes.
        boardItems() {
            return this.objects.filter(o => o.visible !== false && o.type !== 'shadetest').map(o => this.footprint(o)).filter(b => b.w > 0 || b.h > 0);
        }

        footprint(o) {
                if (o.type === 'vector' && o.geomBox) {
                    const sx = o.width / o.natW, sy = o.height / o.natH, g = o.geomBox;
                    const pts = [[g.x, g.y], [g.x + g.w, g.y], [g.x + g.w, g.y + g.h], [g.x, g.y + g.h]]
                        .map(([px, py]) => this.toWorld(o, o.x + px * sx, o.y + py * sy));
                    const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
                    return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
                }
                const b = this.rotatedBBox(o);
                return { x: b.x, y: b.y, w: b.w, h: b.h };
        }

        computeBoardPlan() {
            if (!this.board) return null;
            const j = this.boardJob;
            return (j.plates ? V.planPlates : V.planBoard)({
                board: { w: this.board.x, h: this.board.y }, laser: { w: this.laser.x, h: this.laser.y },
                items: this.boardItems(), marginX: j.marginX, marginY: 1.5, holeD: j.holeD, gap: j.gap, edge: j.edge
            });
        }

        scheduleBoardPlan() {
            clearTimeout(this.boardPlanTimer);
            if (!this.board) {
                this.boardPlan = null;
                this.renderBoardLayer();
                return;
            }
            this.boardPlanTimer = setTimeout(() => {
                // Don't resize the canvas under a drag.
                if (this.isDragging) { this.scheduleBoardPlan(); return; }
                this.syncPlateCanvas();
                const before = JSON.stringify(this.boardPlan && this.boardPlan.tiles.map(t => [t.rect, t.win]));
                this.boardPlan = this.computeBoardPlan();
                this.renderBoardLayer();
                const after = JSON.stringify(this.boardPlan && this.boardPlan.tiles.map(t => [t.rect, t.win]));
                if (before !== after) this.boardMeasured = {};
                if (!this.dom.boardModal.classList.contains('hidden')) this.renderBoardDialog();
            }, 250);
        }

        // The straight edge each position lines up on (V.straightEdge), or null per
        // position. Only traced lines are generated, so it is quick enough to draw.
        boardEdges(plan) {
            if (this.edgeCache && this.edgeCache.plan === plan) return this.edgeCache.edges;
            const runs = [];
            this.noArcs = true;
            try {
                for (const o of this.readiness().ready) {
                    let body = [];
                    if (o.type === 'vector') body = this.generateVectorMoves({ ...o, ops: o.ops.map(op => op.op === 'line' ? op : { ...op, op: 'off' }) });
                    else if (o.type === 'polyline') body = this.generatePolylineMoves(o);
                    else if (o.type === 'rect' && o.mode === 'cut') body = this.generateRectMoves(o);
                    else if (o.type === 'ellipse' && o.mode === 'cut') body = this.generateEllipseMoves(o);
                    runs.push(...V.movesToRuns(body, (mx, my) => [mx, this.bed.y - my]));
                }
            } finally {
                this.noArcs = false;
            }
            const split = V.splitRuns(runs, plan, { marginX: this.boardJob.marginX, marginY: 1.5 });
            const edges = plan.tiles.map((t, i) => V.straightEdge(split, plan, i));
            this.edgeCache = { plan, edges };
            return edges;
        }

        // Says in the position list which edge the coloured line is.
        boardEdgeHTML(t, edge) {
            if (!edge) return '<p>No straight cut edge here to line up on.</p>';
            const what = this.boardJob.plates ? 'plate' : 'position', o = edge.overlap;
            const length = Math.round(Math.hypot(edge.x1 - edge.x0, edge.y1 - edge.y0));
            return o && o.length >= 0.1
                ? `<p><span class="edge-key" style="background:${edgeColor(t.n)}"></span>Lines up where this colour is in the drawing: ${o.length.toFixed(1)} mm of the cut from an earlier ${what}. The beam runs on from there, ${length} mm in all.</p>`
                : `<p>The straight edge beam runs along the longest straight edge this ${what} cuts, ${length} mm. It touches no earlier cut.</p>`;
        }

        renderBoardLayer() {
            const layer = this.dom.boardLayer;
            if (!layer) return;
            const p = this.boardPlan;
            if (!this.board || !p || !p.tiles.length) { layer.innerHTML = ''; return; }
            const ns = 'vector-effect="non-scaling-stroke"';
            const font = Math.max(6, Math.min(this.board.x, this.board.y) / 40);
            let svg = '';
            const focus = p.tiles.find(t => t.n === this.boardFocus);
            if (focus) {
                svg += `<rect x="${fmt(focus.win.x)}" y="${fmt(focus.win.y)}" width="${fmt(focus.win.w)}" height="${fmt(focus.win.h)}" fill="rgba(212,168,83,0.08)" stroke="#d4a853" stroke-width="1.5" stroke-dasharray="2 3" ${ns}/>`;
            }
            for (const t of p.tiles) {
                const r = t.rect;
                svg += `<rect x="${fmt(r.x)}" y="${fmt(r.y)}" width="${fmt(r.w)}" height="${fmt(r.h)}" fill="none" stroke="#60a5fa" stroke-width="1.5" stroke-dasharray="6 4" ${ns}/>`;
                svg += `<text x="${fmt(r.x + r.w / 2)}" y="${fmt(r.y + r.h / 2)}" font-size="${fmt(font * 2)}" text-anchor="middle" dominant-baseline="middle" fill="rgba(96,165,250,0.55)" font-family="sans-serif" font-weight="700">${t.n}</text>`;
            }
            for (const h of p.holes) {
                svg += `<circle cx="${fmt(h.x)}" cy="${fmt(h.y)}" r="${fmt(h.r)}" fill="rgba(244,114,182,0.3)" stroke="#f472b6" stroke-width="1.5" ${ns}/>`;
                svg += `<path d="M${fmt(h.x - h.r * 2.5)} ${fmt(h.y)}H${fmt(h.x + h.r * 2.5)}M${fmt(h.x)} ${fmt(h.y - h.r * 2.5)}V${fmt(h.y + h.r * 2.5)}" stroke="#f472b6" stroke-width="1" ${ns}/>`;
                svg += `<text x="${fmt(h.x + h.r * 2 + 1)}" y="${fmt(h.y - h.r * 2 - 1)}" font-size="${fmt(font)}" fill="#f472b6" font-family="sans-serif" font-weight="700">${h.label}</text>`;
            }
            // Only the piece of an earlier cut that a position lines up on is coloured,
            // not the whole edge the beam runs along.
            this.boardEdges(p).forEach((edge, i) => {
                const e = edge && edge.overlap;
                if (!e || e.length < 0.1) return;
                const t = p.tiles[i], color = edgeColor(t.n), flat = Math.abs(e.x1 - e.x0) >= Math.abs(e.y1 - e.y0);
                const mx = (e.x0 + e.x1) / 2, my = (e.y0 + e.y1) / 2, size = font * 0.9;
                // The label sits beside it, on the side of the position's middle.
                const x = flat ? mx : mx + (mx < t.rect.x + t.rect.w / 2 ? size : -size), y = flat ? my + (my < t.rect.y + t.rect.h / 2 ? size : -size) : my;
                svg += `<line x1="${fmt(e.x0)}" y1="${fmt(e.y0)}" x2="${fmt(e.x1)}" y2="${fmt(e.y1)}" stroke="${color}" stroke-width="6" ${ns}/>`;
                svg += `<text x="${fmt(x)}" y="${fmt(y)}" font-size="${fmt(size)}"${flat ? '' : ` transform="rotate(-90 ${fmt(x)} ${fmt(y)})"`} text-anchor="middle" dominant-baseline="middle" fill="${color}" stroke="#18181b" stroke-width="${fmt(size * 0.25)}" stroke-linejoin="round" paint-order="stroke" font-family="sans-serif" font-weight="700">${this.boardJob.plates ? 'Plate' : 'Position'} ${t.n} lines up here</text>`;
            });
            layer.innerHTML = svg;
        }

        openBoardDialog() {
            this.dom.boardModal.classList.remove('hidden');
            this.boardPlan = this.computeBoardPlan();
            this.renderBoardLayer();
            this.renderBoardDialog();
        }

        closeBoardDialog() {
            this.dom.boardModal.classList.add('hidden');
            this.boardFocus = null;
            this.renderBoardLayer();
        }

        boardCorrection(tile) {
            const m = this.boardMeasured[tile.n];
            if (!m || tile.alignHoles.length < 2) return null;
            const vals = [m.ax, m.ay, m.bx, m.by];
            if (!vals.every(v => Number.isFinite(v))) return null;
            const laser = { w: this.laser.x, h: this.laser.y };
            const [A, B] = tile.alignHoles;
            return V.correction(V.toMachine(tile, laser, A.x, A.y), V.toMachine(tile, laser, B.x, B.y), [m.ax, m.ay], [m.bx, m.by]);
        }

        correctionText(tile) {
            const c = this.boardCorrection(tile);
            if (!c) return 'Optional. Leave empty if you lined the laser up by eye with the alignment check.';
            const warn = Math.abs(c.spacingError) > 1
                ? ` Warning: the measured holes are ${fmt(Math.abs(c.spacingError))} mm ${c.spacingError > 0 ? 'further apart' : 'closer together'} than planned — check you measured the right holes.`
                : '';
            return `Downloads for this position will be turned ${fmt(Math.abs(c.angle))}° ${c.angle >= 0 ? 'anticlockwise' : 'clockwise'} and shifted onto the measured holes.${warn}`;
        }

        renderBoardDialog() {
            const j = this.boardJob;
            const plates = !!this.board && j.plates;
            document.getElementById('board-modal-title').textContent = plates ? 'Build plates' : this.board ? 'Large board' : 'Tile a job';
            const num = (key, label, attrs) => `<div class="prop-row"><label>${label}</label><input type="number" data-bj="${key}" value="${j[key] == null ? '' : fmt(j[key])}"${j[key] == null ? ' class="needs" placeholder="Set this"' : ''} ${attrs || 'min="0" step="0.1"'}></div>`;
            const modes = `
                    <div class="prop-mode-toggle board-mode">
                        <button class="prop-mode-btn${plates ? ' active' : ''}" data-board-act="plates">Build plates</button>
                        <button class="prop-mode-btn${this.board && !plates ? ' active' : ''}" data-board-act="custom">Board of my own size</button>
                    </div>`;
            const { needs } = this.readiness();
            const blocked = needs.length ? ' disabled' : '';
            let html = needs.length ? `<p class="needs-note">${escapeHtml(this.needsText(needs))} <button class="link-btn" data-board-act="numbers">Set numbers</button></p>` : '';
            html += plates ? `
                <section class="board-section">${modes}
                    <p class="panel-hint">The design is tiled with your ${fmt(this.laser.x)} × ${fmt(this.laser.y)} mm build plate. Between positions you move the laser (or the wood) by one plate, then line it up with the alignment files. Plates overlap by ${fmt(2 * j.marginX)} mm side to side and 3 mm front to back, the room the laser needs at its edges.</p>
                    <button class="prop-mode-btn" data-board-act="toggle">Remove tiling (back to one build plate)</button>
                </section>` : `
                <section class="board-section">${modes}
                    <p class="panel-hint">Lay parts out on a piece of wood bigger than your laser. The job is split into laser-sized positions. Between positions you move the laser (or the wood), then line it up on alignment holes cut in spare wood outside your parts.</p>
                    <div class="board-grid">
                        ${num('w', 'Board width (mm)', 'min="1" step="0.1"')}
                        ${num('h', 'Board length (mm)', 'min="1" step="0.1"')}
                    </div>
                    <p class="panel-hint">Laser work area: ${fmt(this.laser.x)} × ${fmt(this.laser.y)} mm. 4 ft × 2 ft is 1219.2 × 609.6 mm.</p>
                    <button class="prop-mode-btn${this.board ? '' : ' active'}" data-board-act="toggle">${this.board ? 'Remove board (back to build plate)' : 'Use this board'}</button>
                </section>`;
            if (this.board) {
                const p = this.boardPlan || this.computeBoardPlan();
                const laser = { w: this.laser.x, h: this.laser.y };
                html += plates ? `
                <section class="board-section">
                    <h3>Alignment</h3>
                    <div class="board-grid">
                        ${num('checkPower', 'Check beam power (%)', 'min="0" max="10" step="0.1"')}
                        ${num('checkSpeed', 'Check speed (mm/min)', 'min="1" step="10"')}
                        ${num('marginX', 'Run-up room (mm)', 'min="2" max="40" step="0.5"')}
                    </div>
                    <label class="board-check"><input type="checkbox" data-bj-bool="pause"${j.pause ? ' checked' : ''}> Wait for the laser's button at each seam point and before cutting (M0 pause)</label>
                    <p class="panel-hint">The 4 ends file always waits at each point. The check beam marks faint crosses at very low power. Wear laser goggles and never look at the beam without them.</p>
                </section>` : `
                <section class="board-section">
                    <h3>Alignment holes</h3>
                    <div class="board-grid">
                        ${num('holeD', 'Hole size (mm)', 'min="1" max="20" step="0.1"')}
                        ${num('gap', 'Gap from parts (mm)', 'min="1" step="0.5"')}
                        ${num('holePower', 'Hole power (%)', 'min="0" max="100" step="1"')}
                        ${num('holeSpeed', 'Hole speed (mm/min)', 'min="1" step="10"')}
                        ${num('holePasses', 'Hole passes', 'min="1" max="50" step="1"')}
                        ${num('checkPower', 'Check beam power (%)', 'min="0" max="10" step="0.1"')}
                        ${num('checkSpeed', 'Check speed (mm/min)', 'min="1" step="10"')}
                        ${num('marginX', 'Run-up room (mm)', 'min="2" max="40" step="0.5"')}
                    </div>
                    <label class="board-check"><input type="checkbox" data-bj-bool="pause"${j.pause ? ' checked' : ''}> Wait for the laser's button at each alignment point and after the cut outline (M0 pause)</label>
                    <p class="panel-hint">Set the hole power, speed and passes to cut through your wood (use your cut test). The check beam marks faint crosses at very low power so you can see where the laser thinks the alignment points are. Every position file first traces the bounding box of its work at 2% power, then the shape it will cut with the check beam${j.pause ? ', then waits for the button before cutting' : ''}. Wear laser goggles and never look at the beam without them.</p>
                </section>`;
                html += `
                <section class="board-section">
                    <h3>${plates ? 'Plates' : 'Positions'}${p && p.tiles.length ? ` (${p.tiles.length})` : ''}</h3>
                    ${(p ? p.warnings : []).map(w => `<p class="board-warning">${escapeHtml(w)}</p>`).join('')}
                    <ol class="board-positions">`;
                const edges = p && p.tiles.length ? this.boardEdges(p) : [];
                for (const t of (p ? p.tiles : [])) {
                    const fromLeft = t.win.x, fromBottom = this.board.y - (t.win.y + t.win.h);
                    const m = this.boardMeasured[t.n] || {};
                    const first = p.tiles[0].win, right = t.win.x - first.x, front = t.win.y - first.y;
                    const where = !plates
                        ? `Put the laser so the front-left corner of its work area is <b>${fmt(fromLeft)} mm</b> from the board's left edge and <b>${fmt(fromBottom)} mm</b> from its bottom edge (as drawn).${fromLeft < 0 || fromBottom < 0 ? ' The work area hangs over the board edge here: keep the laser level (put spacers as thick as the board under any feet that are off the wood).' : ''}`
                        : t.n === 1 ? 'Start at the back-left of the wood. The other plates are measured from where this one sits.'
                            : `Move the laser so it sits ${[right ? `<b>${fmt(right)} mm</b> to the right` : '', front ? `<b>${fmt(front)} mm</b> to the front` : ''].filter(Boolean).join(' and ')} of where plate 1 was.`;
                    const exp = t.alignHoles.map(h => V.toMachine(t, laser, h.x, h.y));
                    html += `
                        <li class="board-position${this.boardFocus === t.n ? ' focus' : ''}" data-board-focus="${t.n}">
                            <div class="board-position-head"><strong>${t.n} · ${escapeHtml(t.name)}</strong>
                                <button class="prop-mode-btn" data-board-act="show" data-n="${t.n}">Show work area</button></div>
                            <p>${where}</p>
                            ${needs.length ? '' : this.boardEdgeHTML(t, edges[t.n - 1])}
                            <button class="prop-mode-btn" data-board-act="edge" data-n="${t.n}"${blocked || (edges[t.n - 1] ? '' : ' disabled')}>Download straight edge alignment</button>
                            <button class="prop-mode-btn" data-board-act="ends" data-n="${t.n}"${blocked}>Download 4 ends alignment</button>
                            ${t.n > 1 ? `<button class="prop-mode-btn" data-board-act="check" data-n="${t.n}"${blocked}>${plates ? 'Download seam alignment (where the last cuts ended)' : 'Download alignment check (4 points)'}</button>` : ''}
                            ${t.alignHoles.length ? `
                            <p>Before cutting, line up on holes <b>${t.alignHoles.map(h => h.label).join(' and ')}</b> (cut by position ${t.n - 1}). In laser coordinates they should be at ${exp.map((e, k) => `${t.alignHoles[k].label} X${fmt(e[0])} Y${fmt(e[1])}`).join(', ')}.</p>
                            <details class="board-measure"${m.ax != null ? ' open' : ''}>
                                <summary>Enter measured hole positions</summary>
                                <p class="panel-hint">Jog the laser's weak beam to the centre of each hole and copy the X/Y your laser software shows.</p>
                                <div class="board-grid board-grid-4">
                                    ${['ax', 'ay', 'bx', 'by'].map((k, ki) => `<div class="prop-row"><label>${t.alignHoles[ki < 2 ? 0 : 1].label} ${k[1].toUpperCase()}</label><input type="number" step="0.01" data-meas="${t.n}:${k}" value="${m[k] != null ? fmt(m[k]) : ''}"></div>`).join('')}
                                </div>
                                <p class="panel-hint" data-meas-status="${t.n}">${escapeHtml(this.correctionText(t))}</p>
                            </details>` : (t.n === 1 ? '<p>First position: nothing to line up yet.</p>' : plates ? '' : '<p class="board-warning">No alignment holes for this position.</p>')}
                            ${t.cutHoles.length ? `<p>Also cuts holes <b>${t.cutHoles.map(h => h.label).join(' and ')}</b> for position ${t.n + 1}. Don't move the wood or the laser until they are cut.</p>` : ''}
                            <button class="prop-mode-btn active" data-board-act="tile" data-n="${t.n}"${blocked}>Download position ${t.n} G-code</button>
                        </li>`;
                }
                html += `
                    </ol>
                    <p class="panel-hint" id="board-status" role="status"></p>
                </section>
                <section class="board-section">
                    <h3>How to run it</h3>
                    <p class="panel-hint">Straight edge alignment: the faint beam runs along one straight cut edge, waits a second at the end, runs back and keeps going for about 5 minutes. Nudge the laser or the wood until the beam stays on the edge all the way, then stop the job. From the second position on it starts on the last cut, when a straight cut crosses the seam.</p>
                    <ol class="board-steps">${plates ? `
                        <li>Clamp the wood flat so it can't move during a position.</li>
                        <li>Plate 1: place the laser and focus. Run its 4 ends alignment: the laser goes to the four outermost points of that plate's work, marks a faint cross and waits at each. Check the spot, then press the laser's button to go to the next. If one is off the wood, move the laser and run it again.</li>
                        <li>Run plate 1's G-code.</li>
                        <li>Move the laser to the next plate. Run its seam alignment and nudge the laser until the crosses sit where the last cuts ended, then run its 4 ends alignment to check the rest of the plate.</li>
                        <li>Run the plate's G-code. It visits the seam points again, then traces the cuts faintly before burning. Repeat for every plate in order, with the same settings and focus height.</li>` : `
                        <li>Clamp the wood flat so it can't move during the job. If you move the wood instead of the laser, the wood moves; the laser must not.</li>
                        <li>Position 1: place the laser as shown, focus, run its file. It burns its part and cuts the holes for position 2.</li>
                        <li>Move the laser to the next position. Run that position's alignment check: it goes to 4 points, two where the last position's cuts ended and two more (the holes, or a bit further back along those cuts), and marks a faint cross at each.${j.pause ? " It waits at each point until you press the laser's button." : ''} Nudge the laser until every cross sits on its point (or enter the measured hole positions, which corrects the file instead).</li>
                        <li>Run the position's G-code. It visits the same points, then traces the shape it will cut with the faint check beam${j.pause ? ' and waits for the button again: press it to engrave and cut, or stop the job if the preview is in the wrong place' : ''}. Repeat for every position in order.</li>
                        <li>Seams are where positions meet. Keep the same settings and focus height for every position.</li>
                        <li>The 4 ends alignment works at every position: it goes to the four outermost points of that position's work and waits at each until you press the laser's button.</li>`}
                    </ol>
                </section>`;
            }
            this.dom.boardBody.innerHTML = html;
        }

        onBoardInput(e) {
            const el = e.target;
            if (el.dataset.bjBool) {
                this.boardJob[el.dataset.bjBool] = el.checked;
                saveBoardJob(this.boardJob);
                this.renderBoardDialog();
                return;
            }
            if (el.dataset.meas) {
                const [n, k] = el.dataset.meas.split(':');
                const m = this.boardMeasured[n] = this.boardMeasured[n] || {};
                const v = parseFloat(el.value);
                m[k] = Number.isFinite(v) ? v : null;
                const tile = this.boardPlan && this.boardPlan.tiles.find(t => t.n === Number(n));
                const status = this.dom.boardBody.querySelector(`[data-meas-status="${n}"]`);
                if (tile && status) status.textContent = this.correctionText(tile);
                return;
            }
            const key = el.dataset.bj;
            if (!key) return;
            let v = parseFloat(el.value);
            if (key === 'holePower' || key === 'holeSpeed') {
                v = v > 0 ? Math.min(v, key === 'holePower' ? 100 : 100000) : null;
                this.boardJob.holesSet = true;
            } else if (!Number.isFinite(v) || v < 0) { el.value = fmt(this.boardJob[key]); return; }
            this.boardJob[key] = key === 'holePasses' ? Math.max(1, Math.round(v)) : v;
            saveBoardJob(this.boardJob);
            if ((key === 'w' || key === 'h') && this.board) {
                this.board = { x: this.boardJob.w, y: this.boardJob.h };
                this.applyCanvasSize();
                this.markDirty();
            }
            this.syncPlateCanvas();
            this.boardPlan = this.computeBoardPlan();
            this.renderBoardLayer();
            this.renderBoardDialog();
        }

        onBoardClick(e) {
            const btn = e.target.closest('[data-board-act]');
            if (!btn) return;
            const plates = () => !!this.board && this.boardJob.plates;
            const act = btn.dataset.boardAct, n = Number(btn.dataset.n);
            if (act === 'numbers') {
                this.closeBoardDialog();
                this.focusNumbers(this.readiness().needs[0]);
            } else if (act === 'plates') {
                if (!plates()) {
                    if (this.board && !this.dropMeasured()) return;
                    if (this.objects.length) this.tileWithPlates();
                    else { this.closeBoardDialog(); document.getElementById('tile-input').click(); }
                }
            } else if (act === 'custom') {
                if (this.board && !plates()) return;
                this.setBoardMode(true);
                this.openBoardDialog();
            } else if (act === 'toggle') {
                if (this.board) this.removeBoard();
                else this.setBoardMode(true);
                this.boardPlan = this.computeBoardPlan();
                this.renderBoardLayer();
                this.renderBoardDialog();
            } else if (act === 'show') {
                this.boardFocus = this.boardFocus === n ? null : n;
                this.renderBoardLayer();
                this.dom.boardBody.querySelectorAll('.board-position').forEach(li =>
                    li.classList.toggle('focus', Number(li.dataset.boardFocus) === this.boardFocus));
            } else if (act === 'tile' || act === 'check' || act === 'ends' || act === 'edge') {
                this.downloadBoardFile(act, n, btn);
            }
        }

        async downloadBoardFile(kind, n, btn) {
            const status = document.getElementById('board-status');
            const plan = this.computeBoardPlan();
            const tile = plan && plan.tiles.find(t => t.n === n);
            if (!tile) return;
            btn.disabled = true;
            if (status) status.textContent = `Preparing position ${n}…`;
            try {
                const out = kind === 'edge' ? await this.boardEdgeGcode(plan, tile) : kind === 'ends' ? await this.boardEndsGcode(plan, tile) : kind === 'check' ? await this.boardCheckGcode(plan, tile) : await this.boardTileGcode(plan, tile);
                const base = plan.plates ? 'plate' : 'board-position';
                const name = kind === 'edge' ? `${base}-${n}-edge-alignment.gc` : kind === 'ends' ? `${base}-${n}-4-ends-alignment.gc` : kind === 'check' ? `${base}-${n}-alignment-check.gc` : `${base}-${n}-of-${plan.tiles.length}.gc`;
                this.downloadGC(out.text, name);
                if (status) status.textContent = out.warning || `Downloaded ${name}.`;
                if (out.warning) alert(out.warning);
            } catch (err) {
                if (status) status.textContent = err.message || 'Could not prepare this position.';
            } finally {
                btn.disabled = false;
            }
        }

        // Laser coordinates for one position, with any measured correction, plus
        // a check that every move stays inside the laser's work area.
        boardWriter(tile, plan) {
            const origin = plan.tiles[0].win;
            const laser = { w: this.laser.x, h: this.laser.y };
            const corr = this.boardCorrection(tile);
            const box = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
            const pt = (x, y) => {
                let p = V.toMachine(tile, laser, x, y);
                if (corr) p = corr.map(p[0], p[1]);
                box.x1 = Math.min(box.x1, p[0]); box.x2 = Math.max(box.x2, p[0]);
                box.y1 = Math.min(box.y1, p[1]); box.y2 = Math.max(box.y2, p[1]);
                return `X${fmt(p[0])} Y${fmt(p[1])}`;
            };
            const outside = () => box.x1 < -0.01 || box.y1 < -0.01 || box.x2 > laser.w + 0.01 || box.y2 > laser.h + 0.01;
            const header = this.boardJob.plates ? [
                `; Tiled with ${fmt(laser.w)} x ${fmt(laser.h)} mm build plates`,
                `; This plate sits ${fmt(tile.win.x - origin.x)} mm to the right and ${fmt(tile.win.y - origin.y)} mm to the front of plate 1`
            ] : [
                `; Board ${fmt(this.board.x)} x ${fmt(this.board.y)} mm, laser work area ${fmt(laser.w)} x ${fmt(laser.h)} mm`,
                `; Work area front-left corner: ${fmt(tile.win.x)} mm from the board's left edge, ${fmt(this.board.y - tile.win.y - tile.win.h)} mm from its bottom edge`
            ];
            if (corr) header.push(`; Corrected from measured holes: turned ${fmt(corr.angle)} deg`);
            return { pt, outside, box, corr, header };
        }

        // Every object's moves, split between the positions of the plan.
        async boardSplit(plan) {
            const { needs, ready: valid } = this.readiness();
            if (needs.length) throw new Error(`Set the power and speed for “${needs[0].name}” first.`);
            if (!valid.length) throw new Error('Nothing to export: add something to burn first.');
            const runs = [];
            this.noArcs = true;
            try {
                for (const obj of valid) {
                    const body = await this.generateObjectMoves(obj);
                    runs.push(...V.movesToRuns(body, (mx, my) => [mx, this.bed.y - my]));
                }
            } finally {
                this.noArcs = false;
            }
            return V.splitRuns(runs, plan, { marginX: this.boardJob.marginX, marginY: 1.5 });
        }

        // Visit each alignment point: mark a faint cross there, park on it, and
        // (with pausing on) wait for the laser's button.
        boardPointMoves(points, w, pause = this.boardJob.pause) {
            const j = this.boardJob, S = Math.round(j.checkPower * 10), F = fmt(j.checkSpeed), r = 1.5;
            const out = [];
            points.forEach((p, k) => {
                out.push(`; Alignment point ${p.label}`,
                    `G0 ${w.pt(p.x - r, p.y)} S0`, `G1 ${w.pt(p.x + r, p.y)} S${S} F${F}`,
                    `G0 ${w.pt(p.x, p.y - r)} S0`, `G1 ${w.pt(p.x, p.y + r)} S${S} F${F}`,
                    `G0 ${w.pt(p.x, p.y)} S0`);
                if (pause) out.push(`; Laser is over point ${k + 1} of ${points.length}. Press the laser's button to go on.`, 'M5', 'M0', 'M3');
            });
            return out;
        }

        // Trace this position's cuts with the faint check beam.
        boardOutlineMoves(mine, split, w) {
            // The preview only shows where the cut goes, so it runs at least 1500 mm/min.
            const j = this.boardJob, S = Math.round(j.checkPower * 10), F = fmt(Math.max(j.checkSpeed, 1500));
            const isCut = V.cutRunTest(split.flat());
            // Extra passes repeat the same path: trace each path once.
            const seen = new Set();
            let runs = mine.filter(isCut).filter(r => {
                const key = r.segs.filter(g => g.s > 0).map(g => [g.x0, g.y0, g.x1, g.y1].map(v => v.toFixed(3)).join(',')).join(';');
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
            const out = [];
            if (!runs.length) return out;
            out.push('; Outline preview: traces what this position will cut, with the faint check beam');
            let cx = Infinity, cy = Infinity;
            for (const run of runs) {
                for (const s of run.segs) {
                    if (!(s.s > 0)) continue;
                    if (Math.abs(s.x0 - cx) > 1e-6 || Math.abs(s.y0 - cy) > 1e-6) out.push(`G0 ${w.pt(s.x0, s.y0)} S0`);
                    out.push(`G1 ${w.pt(s.x1, s.y1)} S${S} F${F}`);
                    cx = s.x1; cy = s.y1;
                }
            }
            return out;
        }

        // Box around everything this position burns, its alignment holes included.
        boardFrameMoves(mine, tile, w) {
            const xs = [], ys = [];
            for (const r of mine) for (const s of r.segs) if (s.s > 0) { xs.push(s.x0, s.x1); ys.push(s.y0, s.y1); }
            for (const h of tile.cutHoles) { xs.push(h.x - h.r, h.x + h.r); ys.push(h.y - h.r, h.y + h.r); }
            if (!xs.length) return [];
            const min = a => a.reduce((m, v) => Math.min(m, v), Infinity), max = a => a.reduce((m, v) => Math.max(m, v), -Infinity);
            return frameMoves({ x1: min(xs), y1: min(ys), x2: max(xs), y2: max(ys) }, w.pt);
        }

        async boardTileGcode(plan, tile) {
            if (tile.cutHoles.length && !S.isSet({ power: this.boardJob.holePower, speed: this.boardJob.holeSpeed })) {
                throw new Error('This position also cuts alignment holes: set the hole power and hole speed above first.');
            }
            const split = await this.boardSplit(plan);
            const mine = split[tile.n - 1];
            const points = V.alignPoints(split, plan, tile.n - 1, { marginX: this.boardJob.marginX });
            const j = this.boardJob;
            const w = this.boardWriter(tile, plan);
            const out = [`; LaserEngraving board job: position ${tile.n} of ${plan.tiles.length} (${tile.name})`, ...w.header,
                tile.alignHoles.length ? `; Line up on holes ${tile.alignHoles.map(h => h.label).join(' and ')} before running this file` : (tile.n === 1 ? '; First position' : (plan.plates ? '; Line up on the ends of the last cuts before running this file' : '; No alignment holes: place the work area by the front-left corner given above')),
                'G21', 'G90', 'G17', 'G40', 'G54', 'M5', 'S0', 'M3', 'M8'];
            if (points.length) out.push(...this.boardPointMoves(points, w));
            const preview = [...(fileFrame() ? this.boardFrameMoves(mine, tile, w) : []), ...this.boardOutlineMoves(mine, split, w)];
            out.push(...preview);
            if (preview.length && j.pause) out.push("; Preview done. Press the laser's button to engrave and cut, or stop the job if it is in the wrong place.", 'M5', 'M0', 'M3');
            if (tile.cutHoles.length) {
                out.push(`; Alignment holes ${tile.cutHoles.map(h => h.label).join(', ')} for position ${tile.n + 1}: ${fmt(j.holePower)}% ${fmt(j.holeSpeed)} mm/min, ${j.holePasses} passes`);
                for (const h of tile.cutHoles) {
                    const pts = V.circlePoints(h.x, h.y, h.r, 48);
                    for (let pass = 0; pass < j.holePasses; pass++) {
                        out.push(`G0 ${w.pt(...pts[0])} S0`);
                        for (let k = 1; k < pts.length; k++) out.push(`G1 ${w.pt(...pts[k])} S${Math.round(j.holePower * 10)} F${fmt(j.holeSpeed)}`);
                    }
                }
            }
            out.push('; Design');
            let cx = Infinity, cy = Infinity;
            for (const run of mine) {
                for (const s of run.segs) {
                    if (Math.abs(s.x0 - cx) > 1e-6 || Math.abs(s.y0 - cy) > 1e-6) out.push(`G0 ${w.pt(s.x0, s.y0)} S0`);
                    out.push(`G1 ${w.pt(s.x1, s.y1)} S${Math.round(s.s)} F${fmt(s.f)}`);
                    cx = s.x1; cy = s.y1;
                }
            }
            out.push('M5', 'M9', 'G0 X0 Y0');
            let warning = '';
            if (!mine.length && !tile.cutHoles.length) warning = `Position ${tile.n} has nothing to burn.`;
            if (w.outside()) {
                warning = `Position ${tile.n} goes outside the laser's work area (X ${fmt(w.box.x1)} to ${fmt(w.box.x2)}, Y ${fmt(w.box.y1)} to ${fmt(w.box.y2)}). ${w.corr ? 'The measured holes are too far from where they were planned: move the laser closer to the planned spot and measure again.' : 'Check the board and laser sizes.'}`;
                out.unshift(`; WARNING: ${warning}`);
            }
            return { text: out.join('\n'), warning };
        }

        // Goes to the outermost points of what this position burns and always
        // waits at each one until the laser's button is pressed.
        async boardEndsGcode(plan, tile) {
            const points = V.endPoints((await this.boardSplit(plan))[tile.n - 1]);
            if (!points.length) throw new Error(`Position ${tile.n} has nothing to burn, so it has no ends to line up.`);
            const w = this.boardWriter(tile, plan);
            const out = [`; LaserEngraving board job: 4 ends alignment for position ${tile.n} of ${plan.tiles.length} (${tile.name})`, ...w.header,
                `; Goes to ${points.length} end points of this position's work, marks a faint ${fmt(this.boardJob.checkPower)}% cross and waits at each.`,
                "; Check the spot, then press the laser's button to go to the next one.",
                'G21', 'G90', 'G17', 'G40', 'G54', 'M5', 'S0', 'M3', 'M8', '; Design',
                ...this.boardPointMoves(points, w, true),
                'M5', 'M9', 'G0 X0 Y0'];
            const warning = w.outside() ? 'The 4 ends alignment goes outside the laser work area: check the run-up room and laser size.' : '';
            return { text: out.join('\n'), warning };
        }

        // Runs the check beam back and forth along one straight cut edge, waiting a
        // second at each end, for about five minutes or until the job is stopped.
        async boardEdgeGcode(plan, tile) {
            const { needs } = this.readiness();
            if (needs.length) throw new Error(`Set the power and speed for “${needs[0].name}” first.`);
            const e = this.boardEdges(plan)[tile.n - 1];
            if (!e) throw new Error(`Position ${tile.n} cuts no straight edge of 10 mm or more. Use the 4 ends alignment instead.`);
            const j = this.boardJob, w = this.boardWriter(tile, plan);
            const S = Math.round(j.checkPower * 10), speed = Math.max(j.checkSpeed, 1500), F = fmt(speed);
            const length = Math.hypot(e.x1 - e.x0, e.y1 - e.y0), trips = Math.max(3, Math.ceil(150 / (length / speed * 60 + 1)));
            // Standing still, never more than 1%, so the ends are not scorched.
            const wait = S > 10 ? ['S10', 'G4 P1'] : ['G4 P1'];
            const out = [`; LaserEngraving board job: straight edge alignment for position ${tile.n} of ${plan.tiles.length} (${tile.name})`, ...w.header,
                `; Runs the faint ${fmt(j.checkPower)}% beam along a ${fmt(length)} mm straight edge and back, ${trips} times, waiting 1 second at each end.`,
                e.seam ? '; It starts on the cut made from an earlier position: line the beam up with that cut.' : '; This is the longest straight edge this position will cut.',
                '; Stop the job once it is lined up.',
                'G21', 'G90', 'G17', 'G40', 'G54', 'M5', 'S0', 'M3', 'M8', '; Design',
                `G0 ${w.pt(e.x0, e.y0)} S0`];
            for (let k = 0; k < trips; k++) {
                out.push(`G1 ${w.pt(e.x1, e.y1)} S${S} F${F}`, ...wait, `G1 ${w.pt(e.x0, e.y0)} S${S} F${F}`, ...wait);
            }
            out.push('M5', 'M9', 'G0 X0 Y0');
            const warning = w.outside() ? 'The straight edge alignment goes outside the laser work area: move the laser closer to the planned spot.' : '';
            return { text: out.join('\n'), warning };
        }

        async boardCheckGcode(plan, tile) {
            const split = await this.boardSplit(plan);
            const points = V.alignPoints(split, plan, tile.n - 1, { marginX: this.boardJob.marginX });
            if (!points.length) throw new Error(`Position ${tile.n} has no alignment points: no cut from an earlier position reaches it and there are no holes. Use the 4 ends alignment instead.`);
            const j = this.boardJob;
            const w = this.boardWriter(tile, plan);
            const out = [`; LaserEngraving board job: alignment check for position ${tile.n} of ${plan.tiles.length} (${tile.name})`, ...w.header,
                `; Visits ${points.length} points and marks a faint ${fmt(j.checkPower)}% cross at each${j.pause ? ", waiting for the laser's button between points" : ''}.`,
                '; Nudge the laser until every cross sits on its point.',
                'G21', 'G90', 'G17', 'G40', 'G54', 'M5', 'S0', 'M3', 'M8', '; Design',
                ...this.boardPointMoves(points, w),
                'M5', 'M9', 'G0 X0 Y0'];
            const warning = w.outside() ? 'The alignment check goes outside the laser work area: move the laser closer to the planned spot.'
                : points.length < 2 ? `Only one earlier cut ends at position ${tile.n}, so this check can't show if the laser is turned. Keep it square to the last position, for example against a straight edge.` : '';
            return { text: out.join('\n'), warning };
        }

        alignObject(align) {
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj) return;
            const oldX = obj.x;
            const oldY = obj.y;

            // Align the rotated footprint (what the user actually sees) by shifting
            // the object, instead of assigning the unrotated box straight to x/y —
            // a rotated shape would otherwise hang off the bed edge.
            const bb = this.rotatedBBox(obj);
            let dx = 0;
            let dy = 0;
            if (align === 'left') dx = 0 - bb.x;
            if (align === 'hcenter') dx = (this.bed.x - bb.w) / 2 - bb.x;
            if (align === 'right') dx = (this.bed.x - bb.w) - bb.x;
            if (align === 'top') dy = 0 - bb.y;
            if (align === 'vcenter') dy = (this.bed.y - bb.h) / 2 - bb.y;
            if (align === 'bottom') dy = (this.bed.y - bb.h) - bb.y;
            if (!isFinite(dx) || !isFinite(dy)) return;

            obj.x = oldX + dx;
            obj.y = oldY + dy;
            dlog('align', `"${obj.name}" ${align} (rot ${fmt(obj.rotation || 0)}°) moved by ${fmt(dx)},${fmt(dy)}`);
            this.pushUndo({ type: 'move', objId: obj.id, oldX, oldY, newX: obj.x, newY: obj.y });
            this.renderObjects();
            this.renderSelection();
            this.updatePropInputs();
        }
    }

    function fmt(n) {
        return Number(n.toFixed(3));
    }

    // ---------- ROTATION GEOMETRY ----------
    // Rotation is stored per-object in degrees, clockwise on screen, about the
    // object's own bounding-box centre. Screen Y grows downward, so a positive
    // angle looks clockwise to the user with the standard rotation matrix.

    function normalizeAngle(deg) {
        let a = Number(deg) || 0;
        a = a % 360;
        if (a < 0) a += 360;
        return a;
    }

    // Rotate (px,py) by `deg` about (cx,cy).
    function rotatePoint(px, py, cx, cy, deg) {
        const a = normalizeAngle(deg);
        if (a === 0) return { x: px, y: py };
        const r = a * Math.PI / 180;
        const cos = Math.cos(r);
        const sin = Math.sin(r);
        const dx = px - cx;
        const dy = py - cy;
        return {
            x: cx + dx * cos - dy * sin,
            y: cy + dx * sin + dy * cos
        };
    }

    function escapeHtml(str) {
        return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function _resolveDebug() {
        try {
            if (localStorage.getItem(DEBUG_KEY) === '1') return true;
        } catch (_e) {}
        return /[?&]debug=1/.test(location.search);
    }

    function imageSessionRange(obj, session) {
        const rows = Math.max(1, Math.round(obj.height / 0.1));
        if (rows < 2) throw new Error('The image must be at least two scan rows tall to split.');
        if (session !== 1 && session !== 2) throw new Error('Choose session 1 or 2.');
        const percent = Number.isFinite(obj.sessionSplit) ? Math.max(1, Math.min(99, obj.sessionSplit)) : 50;
        const split = Math.max(1, Math.min(rows - 1, Math.round(rows * percent / 100)));
        return { start: session === 1 ? 0 : split, end: session === 1 ? split : rows, rows };
    }

    // Exact squared Euclidean distance transform, followed by clockwise pixel-edge
    // tracing. Positive-area loops are exterior contours; holes are excluded.
    function traceOutlineMask(mask, w, h, radius) {
        if (radius > 0) {
            const dist = Float64Array.from(mask, v => v ? 0 : 1e12);
            const transform = (values) => {
                const n = values.length, sites = new Int32Array(n), limits = new Float64Array(n + 1);
                const result = new Float64Array(n);
                let k = 0;
                limits[0] = -Infinity; limits[1] = Infinity;
                for (let q = 1; q < n; q++) {
                    let s;
                    do {
                        const p = sites[k];
                        s = ((values[q] + q * q) - (values[p] + p * p)) / (2 * (q - p));
                        if (s > limits[k]) break;
                        k--;
                    } while (k >= 0);
                    sites[++k] = q; limits[k] = s; limits[k + 1] = Infinity;
                }
                k = 0;
                for (let q = 0; q < n; q++) {
                    while (limits[k + 1] < q) k++;
                    result[q] = (q - sites[k]) ** 2 + values[sites[k]];
                }
                return result;
            };
            for (let y = 0; y < h; y++) dist.set(transform(dist.slice(y * w, (y + 1) * w)), y * w);
            for (let x = 0; x < w; x++) {
                const column = transform(Float64Array.from({ length: h }, (_, y) => dist[y * w + x]));
                for (let y = 0; y < h; y++) mask[y * w + x] = column[y] <= radius * radius ? 1 : 0;
            }
        }
        const edges = new Map(), stride = w + 1;
        const edge = (x, y, dx, dy, dir) => {
            const start = y * stride + x;
            if (!edges.has(start)) edges.set(start, []);
            edges.get(start).push({ end: (y + dy) * stride + x + dx, dir });
        };
        const filled = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x];
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (filled(x, y)) {
            if (!filled(x, y - 1)) edge(x, y, 1, 0, 0);
            if (!filled(x + 1, y)) edge(x + 1, y, 0, 1, 1);
            if (!filled(x, y + 1)) edge(x + 1, y + 1, -1, 0, 2);
            if (!filled(x - 1, y)) edge(x, y + 1, 0, -1, 3);
        }
        const paths = [];
        while (edges.size) {
            const start = edges.keys().next().value;
            let at = start, previous = null;
            const path = [];
            do {
                path.push({ x: at % stride, y: Math.floor(at / stride) });
                const options = edges.get(at);
                // At diagonal contacts, turn right to keep separate subjects separate.
                const rank = dir => [1, 0, 3, 2][(dir - previous + 4) % 4];
                if (previous !== null) options.sort((a, b) => rank(a.dir) - rank(b.dir));
                const next = options.shift();
                if (!options.length) edges.delete(at);
                at = next.end; previous = next.dir;
            } while (at !== start);
            const area = path.reduce((sum, p, i) => {
                const q = path[(i + 1) % path.length];
                return sum + p.x * q.y - q.x * p.y;
            }, 0);
            if (area <= 0) continue;
            // Remove collinear points without altering the traced silhouette.
            const corners = path.filter((p, i) => {
                const a = path[(i + path.length - 1) % path.length], b = path[(i + 1) % path.length];
                return (p.x - a.x) * (b.y - p.y) !== (p.y - a.y) * (b.x - p.x);
            });
            corners.push({ ...corners[0] });
            paths.push(corners);
        }
        return paths;
    }

    function getVisibleImageBounds({ data, width, height }) {
        let left = width, top = height, right = -1, bottom = -1;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                if (data[(y * width + x) * 4 + 3] === 0) continue;
                left = Math.min(left, x);
                top = Math.min(top, y);
                right = Math.max(right, x);
                bottom = Math.max(bottom, y);
            }
        }
        return right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
    }

    // Bounds of what is not white (or see-through): white is never worth burning.
    // Null when the picture is blank.
    function getArtBounds({ data, width, height }) {
        let left = width, top = height, right = -1, bottom = -1;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4;
                if (data[i + 3] < 10 || 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2] >= 245) continue;
                left = Math.min(left, x);
                top = Math.min(top, y);
                right = Math.max(right, x);
                bottom = Math.max(bottom, y);
            }
        }
        return right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
    }

    // Uploads are cropped by themselves when over a tenth of a side is blank.
    function lotsOfBlank(art, full) {
        return art.width < full.width * 0.9 || art.height < full.height * 0.9;
    }

    // Every copy of a picture the app burns or shows, from the colours on canvas:
    // greys, greys with more contrast, dots, and the colours themselves (null for
    // a picture without any), so the greys can be mixed again later.
    function pictureCopies(canvas, pinks) {
        const ctx = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
        const pixels = ctx.getImageData(0, 0, w, h);
        const colorHref = S.hasColor(pixels.data) ? canvas.toDataURL('image/webp', 0.92) : null;
        const save = image => { ctx.putImageData(image, 0, 0); return canvas.toDataURL('image/png'); };
        S.toGrey(pixels.data, pinks);
        const grayscaleHref = save(pixels);
        const boosted = ctx.getImageData(0, 0, w, h);
        S.boostContrast(boosted.data, w, h);
        const contrastHref = save(boosted);
        ditherImageData(pixels);
        const ditheredHref = save(pixels);
        return { href: ditheredHref, grayscaleHref, contrastHref, ditheredHref, colorHref };
    }

    function ditherImageData(imageData) {
        const w = imageData.width;
        const h = imageData.height;
        const data = imageData.data;
        const gray = new Float32Array(w * h);
        for (let i = 0; i < w * h; i++) {
            const idx = i * 4;
            const alpha = data[idx + 3] / 255;
            gray[i] = (0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]) * alpha + 255 * (1 - alpha);
        }
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const i = y * w + x;
                const oldVal = gray[i];
                const newVal = oldVal < 128 ? 0 : 255;
                const error = oldVal - newVal;
                gray[i] = newVal;
                if (x + 1 < w) gray[i + 1] += error * 7 / 16;
                if (y + 1 < h) {
                    if (x > 0) gray[i + w - 1] += error * 3 / 16;
                    gray[i + w] += error * 5 / 16;
                    if (x + 1 < w) gray[i + w + 1] += error * 1 / 16;
                }
            }
        }
        for (let i = 0; i < w * h; i++) {
            const idx = i * 4;
            const v = gray[i] < 128 ? 0 : 255;
            data[idx] = v;
            data[idx + 1] = v;
            data[idx + 2] = v;
            // Preserve the source alpha so the editor canvas shows through.
        }
    }

    document.addEventListener('DOMContentLoaded', init);
})();
