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
    const OBJECT_TYPES = ['rect', 'ellipse', 'image', 'text', 'polyline', 'vector'];
    const BOARD_KEY = 'laserEngraving_board';
    const V = window.LaserVector;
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
        welcome: document.getElementById('onboarding-welcome'),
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
            showView('welcome');
        }
        bindEvents();
    }

    function bindEvents() {
        document.getElementById('btn-start').addEventListener('click', () => {
            showView('size');
            setTimeout(() => inputs.x.focus(), 100);
        });

        document.getElementById('btn-save-size').addEventListener('click', handleSaveSize);

        [inputs.x, inputs.y].forEach(input => {
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') handleSaveSize();
            });
        });

        document.getElementById('btn-reset').addEventListener('click', () => {
            if (confirm('Reset bed size and restart onboarding?')) {
                localStorage.removeItem(STORAGE_KEY);
                if (cadApp) { cadApp.destroy(); cadApp = null; }
                inputs.x.value = '';
                inputs.y.value = '';
                errorMsg.classList.add('hidden');
                showView('welcome');
            }
        });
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
        holePower: 100, holeSpeed: 300, holePasses: 3, checkPower: 1, checkSpeed: 600,
        // Stop at each alignment point and after the cut outline until the laser's button is pressed (M0).
        pause: true
    };
    function loadBoardJob() {
        try {
            const raw = JSON.parse(localStorage.getItem(BOARD_KEY) || 'null');
            if (raw && typeof raw === 'object') {
                const out = { ...BOARD_DEFAULTS };
                for (const k of Object.keys(BOARD_DEFAULTS)) {
                    if (k === 'active' || k === 'plates' || k === 'pause') out[k] = typeof raw[k] === 'boolean' ? raw[k] : BOARD_DEFAULTS[k];
                    else if (Number.isFinite(raw[k]) && raw[k] >= 0) out[k] = raw[k];
                }
                return out;
            }
        } catch (_e) {}
        return { ...BOARD_DEFAULTS };
    }
    // Every exported job first traces the box around what it will burn at this
    // power, so the bounds can be checked on the wood.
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
    function saveBoardJob(job) {
        try { localStorage.setItem(BOARD_KEY, JSON.stringify(job)); } catch (_e) {}
    }

    // Starting laser settings per SVG colour. Colours never store power, so these
    // are only a first guess: the user sets real values from a test on their wood.
    function defaultVectorOp(kind, color) {
        if (kind === 'fill') {
            if (color === '#ffffff') return { op: 'off', power: 20, speed: 4000, passes: 1, interval: 0.1 };
            const tone = { '#ff8000': 20, '#0000ff': 30, '#000000': 50 }[color] || 30;
            return { op: 'fill', power: tone, speed: 4000, passes: 1, interval: 0.1 };
        }
        if (color === '#ff0000') return { op: 'line', power: 100, speed: 300, passes: 1, interval: 0.1 };
        if (color === '#ffffff') return { op: 'off', power: 20, speed: 2000, passes: 1, interval: 0.1 };
        return { op: 'line', power: 20, speed: 2000, passes: 1, interval: 0.1 };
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
            this.propTab = 'dimensions';
            this.posOpen = false;
            this.objModalId = null;
            this.presetDialogTab = 'single';
            this.presetDialogMode = 'cut';
            this.presetManageMode = false;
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
            this.renderPresets();
            this.updatePropertiesPanel();
            this.fitToView();
            this.render();
            this.renderFileStatus();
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
                layersPanel: document.getElementById('layers-panel'),
                layersToggle: document.getElementById('layers-toggle'),
                presetsArea: document.querySelector('.presets-area'),
                propertiesTabs: document.getElementById('properties-tabs'),
                toolRotate: document.getElementById('tool-rotate'),
                toolAlign: document.getElementById('tool-align'),
                rotateFlyout: document.getElementById('rotate-flyout'),
                alignFlyout: document.getElementById('align-flyout'),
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
                presetList: document.getElementById('preset-list'),
                presetAdd: document.getElementById('preset-add'),
                presetDropdown: document.getElementById('preset-dropdown'),
                presetRemove: document.getElementById('preset-remove'),
                presetDialog: document.getElementById('preset-dialog'),
                presetBulkText: document.getElementById('preset-bulk-text'),
                presetSingleForm: document.getElementById('preset-single-form'),
                presetBulkForm: document.getElementById('preset-bulk-form'),
                presetSingleName: document.getElementById('preset-single-name'),
                presetSinglePower: document.getElementById('preset-single-power'),
                presetSingleSpeed: document.getElementById('preset-single-speed'),
                presetSinglePasses: document.getElementById('preset-single-passes'),
                presetManage: document.getElementById('preset-manage'),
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
                this.zoomAt(rect.width / 2, rect.height / 2, 1.25);
            });
            this.on(document.getElementById('tool-zoom-out'), 'click', () => {
                const rect = this.dom.canvasArea.getBoundingClientRect();
                this.zoomAt(rect.width / 2, rect.height / 2, 0.8);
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
            for (const type of ['mousedown', 'pointerdown', 'touchstart', 'dblclick']) this.on(removeBoard, type, e => e.stopPropagation());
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

            // Upload image
            this.on(document.getElementById('tool-upload'), 'click', () => {
                this.dom.imageInput.click();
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

            // Properties panel (delegated)
            this.on(this.dom.panelBody, 'input', (e) => this.onPropInput(e));
            this.on(this.dom.panelBody, 'click', (e) => this.onPropChange(e));
            this.on(this.dom.propertiesTabs, 'click', (e) => this.onPropChange(e));

            // Rotate / align toolbar flyouts
            this.on(this.dom.toolRotate, 'click', () => this.toggleFlyout(this.dom.rotateFlyout, this.dom.toolRotate));
            this.on(this.dom.toolAlign, 'click', () => this.toggleFlyout(this.dom.alignFlyout, this.dom.toolAlign));
            this.on(this.dom.rotateFlyout, 'click', (e) => this.onPropChange(e));
            this.on(this.dom.rotateFlyout, 'input', (e) => this.onPropInput(e));
            this.on(this.dom.alignFlyout, 'click', (e) => this.onPropChange(e));
            this.on(window, 'mousedown', (e) => {
                for (const [flyout, btn] of [[this.dom.rotateFlyout, this.dom.toolRotate], [this.dom.alignFlyout, this.dom.toolAlign]]) {
                    if (!flyout.classList.contains('hidden') && !flyout.contains(e.target) && !btn.contains(e.target)) {
                        flyout.classList.add('hidden');
                    }
                }
            });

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
            this.on(this.dom.layersToggle, 'click', () => {
                const collapsed = this.dom.layersPanel.classList.toggle('collapsed');
                this.dom.layersToggle.title = collapsed ? 'Show layers panel' : 'Hide layers panel';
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

            // Mode toggle
            document.querySelectorAll('.mode-btn').forEach(btn => {
                this.on(btn, 'click', () => {
                    this.mode = btn.dataset.mode;
                    document.querySelectorAll('.mode-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === this.mode));
                    this.renderPresets();
                });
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
            if (this.dom.presetRemove) {
                this.on(this.dom.presetRemove, 'click', () => this.removeSelectedPreset());
            }
            if (this.dom.presetDropdown) {
                this.on(this.dom.presetDropdown, 'change', (e) => this.applyPreset(e.target.value));
            }
            document.querySelectorAll('.preset-dialog-tab').forEach(btn => {
                this.on(btn, 'click', () => this.setPresetDialogTab(btn.dataset.presetTab));
            });
            if (this.dom.presetManage) {
                this.on(this.dom.presetManage, 'click', () => this.togglePresetManage());
            }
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
                    const visible = getVisibleImageBounds(ctx.getImageData(0, 0, canvas.width, canvas.height));
                    if (!visible) {
                        alert('This image is fully transparent. Choose an image with visible artwork.');
                        return;
                    }
                    const maxDim = 800;
                    let dw = visible.width;
                    let dh = visible.height;
                    if (dw > maxDim || dh > maxDim) {
                        const ratio = Math.min(maxDim / dw, maxDim / dh);
                        dw = Math.max(1, Math.round(dw * ratio));
                        dh = Math.max(1, Math.round(dh * ratio));
                    }
                    canvas.width = dw;
                    canvas.height = dh;
                    
                    // Create grayscale version
                    ctx.drawImage(img, visible.x, visible.y, visible.width, visible.height, 0, 0, dw, dh);
                    const grayImageData = ctx.getImageData(0, 0, dw, dh);
                    const data = grayImageData.data;
                    for (let i = 0; i < data.length; i += 4) {
                        const g = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
                        data[i] = g;
                        data[i + 1] = g;
                        data[i + 2] = g;
                    }
                    ctx.putImageData(grayImageData, 0, 0);
                    const grayscaleHref = canvas.toDataURL('image/png');

                    // Create dithered version from grayscale
                    ditherImageData(grayImageData);
                    ctx.putImageData(grayImageData, 0, 0);
                    const ditheredHref = canvas.toDataURL('image/png');

                    const aspect = visible.width / visible.height;
                    const cx = this.bed.x / 2;
                    const cy = this.bed.y / 2;
                    let w = 100;
                    let h = w / aspect;
                    if (h > 100) {
                        h = 100;
                        w = h * aspect;
                    }
                    this.addObject({
                        type: 'image',
                        x: cx - w / 2,
                        y: cy - h / 2,
                        width: w,
                        height: h,
                        href: ditheredHref,
                        grayscaleHref: grayscaleHref,
                        ditheredHref: ditheredHref,
                        ditherAlphaPreserved: true,
                        engraveMode: 'dither',
                        mode: 'engrave',
                        pxWidth: dw,
                        pxHeight: dh,
                        power: 40,
                        speed: 1500
                    });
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
                        fontSize: 10,
                        width: 0,
                        height: 0,
                        mode: this.mode
                    });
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
                    }, true);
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
                if (o.type === 'rect' || o.type === 'image' || o.type === 'text' || o.type === 'vector') {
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
            const handles = [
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
            const typeLabel = { rect: 'Rectangle', ellipse: 'Circle', image: 'Image', text: 'Text', polyline: 'Polyline', vector: 'SVG' };
            const base = typeLabel[props.type] || 'Object';
            let count = 1;
            while (this.objects.some(o => o.name === base + ' ' + count)) count++;
            const obj = { ...props, id: this.nextId++, mode: props.mode || this.mode, name: props.name || (base + ' ' + count), visible: true, passes: props.passes || 1, presetName: props.presetName || '', rotation: normalizeAngle(props.rotation || 0) };
            if (props.type === 'text') {
                this.measureTextObject(obj);
            }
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

            if (e.target.tagName === 'INPUT') return;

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
            const typeLabels = { image: 'Image', ellipse: 'Circle', rect: 'Rectangle', text: 'Text', polyline: 'Polyline', vector: 'SVG drawing' };
            return typeLabels[obj.type] || 'Object';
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

        // ---------- TOOLBAR FLYOUTS ----------

        toggleFlyout(flyout, btn) {
            const wasHidden = flyout.classList.contains('hidden');
            this.dom.rotateFlyout.classList.add('hidden');
            this.dom.alignFlyout.classList.add('hidden');
            if (!wasHidden) return;
            const rect = btn.getBoundingClientRect();
            flyout.style.left = `${rect.right + 8}px`;
            flyout.style.top = `${rect.top}px`;
            flyout.classList.remove('hidden');
            if (flyout === this.dom.rotateFlyout) this.updatePropInputs();
        }

        // ---------- PROPERTIES PANEL ----------

        updatePropertiesPanel() {
            const activeTab = this.propTab || 'dimensions';
            this.syncPropTabs();
            if (this.dom.presetsArea) this.dom.presetsArea.classList.toggle('hidden', activeTab !== 'presets');
            this.dom.panelBody.classList.toggle('hidden', activeTab === 'presets');
            if (activeTab === 'presets') return;

            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj) {
                this.dom.panelBody.innerHTML = '<p class="panel-hint">Select an object to edit its properties.</p>';
                return;
            }
            let presetOptions = '<option value="">Custom</option>';
            // Only offer presets matching the object's current mode (images always engrave).
            const presetModes = obj.type === 'image' ? ['engrave'] : [obj.mode === 'engrave' ? 'engrave' : 'cut'];
            presetModes.forEach(m => {
                const list = this.presets[m] || [];
                if (list.length) {
                    presetOptions += `<optgroup label="${m.charAt(0).toUpperCase() + m.slice(1)}">`;
                    list.forEach((p, i) => {
                        const sel = obj.presetName === p.name && obj.mode === m ? ' selected' : '';
                        presetOptions += `<option value="${m}:${i}"${sel}>${escapeHtml(p.name)}</option>`;
                    });
                    presetOptions += '</optgroup>';
                }
            });
            let textFields = '';
            if (obj.type === 'text') {
                textFields = `
                    <div class="prop-row">
                        <label>Text</label>
                        <input type="text" id="prop-text" value="${escapeHtml(obj.text || '')}">
                    </div>
                    <div class="prop-row">
                        <label>Font Size (mm)</label>
                        <input type="number" id="prop-fontsize" step="0.5" value="${fmt(obj.fontSize || 10)}">
                    </div>`;
            }
            let dimFields = '';
            let posCollapse = '';
            if (obj.type === 'polyline') {
                const ptCount = obj.points ? obj.points.length : 0;
                dimFields = `
                    <div class="prop-row">
                        <label>Points</label>
                        <input type="text" value="${ptCount}" disabled>
                    </div>`;
            } else {
                dimFields = `
                    <div class="prop-row">
                        <label>Width</label>
                        <input type="number" id="prop-w" step="0.1" value="${fmt(obj.width)}"${obj.type === 'text' ? ' disabled' : ''}>
                    </div>
                    <div class="prop-row">
                        <label>Length</label>
                        <input type="number" id="prop-h" step="0.1" value="${fmt(obj.height)}"${obj.type === 'text' ? ' disabled' : ''}>
                    </div>
                    ${obj.type === 'image' ? '<p class="panel-hint">Proportions locked. Changing width or length updates both.</p>' : ''}
                    ${obj.type === 'vector' ? `<p class="panel-hint">Proportions locked. Scale ${fmt(obj.width / obj.natW * 100)}% of the file's own size${Math.abs(obj.width / obj.natW - 1) > 0.0005 ? ' — files made to size should stay at 100%' : ''}.</p>` : ''}`;
                posCollapse = `
                    <div class="prop-collapse${this.posOpen ? ' open' : ''}">
                        <button class="prop-collapse-toggle" data-toggle-pos>
                            <span>Position (X, Y)</span>
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <polyline points="6 9 12 15 18 9"/>
                            </svg>
                        </button>
                        ${this.posOpen ? `
                        <div class="prop-collapse-body">
                            <div class="prop-row">
                                <label>X</label>
                                <input type="number" id="prop-x" step="0.1" value="${fmt(obj.x)}">
                            </div>
                            <div class="prop-row">
                                <label>Y</label>
                                <input type="number" id="prop-y" step="0.1" value="${fmt(obj.y)}">
                            </div>
                        </div>` : ''}
                    </div>`;
            }

            const modeAndPreset = `
                    ${obj.type === 'image' ? '' : `
                    <div class="prop-row">
                        <div class="prop-mode-toggle">
                            <button class="prop-mode-btn${obj.mode === 'cut' ? ' active' : ''}" data-set-mode="cut">Cut</button>
                            <button class="prop-mode-btn${obj.mode === 'engrave' ? ' active' : ''}" data-set-mode="engrave">Engrave</button>
                        </div>
                    </div>`}
                    <div class="prop-row">
                        <select id="prop-preset">${presetOptions}</select>
                    </div>`;

            const tab = this.propTab || 'dimensions';
            let tabContent = '';
            if (tab === 'dimensions') {
                tabContent = `
                <div class="prop-section">
                    ${obj.type === 'vector' ? `<p class="panel-hint">${obj.layers.length} colour${obj.layers.length === 1 ? '' : 's'}${obj.fileName ? ' from ' + escapeHtml(obj.fileName) : ''}. Set cut, fill and power for each colour on the Laser Settings tab.</p>${(obj.warnings || []).map(w => `<p class="panel-hint">${escapeHtml(w)}</p>`).join('')}` : modeAndPreset}
                    ${textFields}
                    ${dimFields}
                    ${posCollapse}
                    ${obj.type === 'image' ? `
                    <div class="prop-row">
                        <label for="outline-padding">Outline padding (mm)</label>
                        <input id="outline-padding" type="number" min="0" max="100" step="0.1" value="2">
                    </div>
                    <div class="prop-row">
                        <label for="outline-threshold">White background threshold</label>
                        <input id="outline-threshold" type="number" min="1" max="255" step="1" value="245">
                    </div>
                    <p class="panel-hint">Traces the outer subject edge. Uses transparency when available; otherwise removes pixels lighter than the threshold. Lower it to remove more background. Photos may need background removal first.</p>
                    <button class="prop-mode-btn" id="btn-outline">Outline picture</button>
                    <p class="panel-hint" id="outline-status" role="status">Creates separate editable paths. Set their laser power before exporting.</p>
                    <h3>Two engraving sessions</h3>
                    <div class="prop-row">
                        <label for="prop-session-split">Top section (%)</label>
                        <input id="prop-session-split" type="number" min="1" max="99" step="1" required value="${fmt(obj.sessionSplit || 50)}">
                    </div>
                    <p class="panel-hint">Split from top to bottom along the picture’s own orientation. 50% makes two equal sections, rounded to complete scan rows. The dashed gold line shows the split.</p>
                    <div class="prop-row"><label for="prop-pause-split">Pause at split</label><input id="prop-pause-split" type="checkbox"${obj.pauseAtSplit ? ' checked' : ''}></div>
                    <p class="panel-hint">Optional pause in the main export, at this split on each pass. Laser turns off until resumed. Uses M0; Falcon SD-card button resume is unverified. Test a small job first. Keep power on and the material in place.</p>
                    <div class="prop-row"><button class="prop-mode-btn" data-export-session="1">Download session 1 · Top</button></div>
                    <div class="prop-row"><button class="prop-mode-btn" data-export-session="2">Download session 2 · Bottom</button></div>
                    <p class="panel-hint" id="session-status" role="status">Exports only this image. Keep the material and work origin unchanged between sessions. Download both files with the same settings. Outlines export separately through the main export button.</p>
                    ` : ''}
                </div>`;
            } else if (obj.type === 'vector') {
                tabContent = this.vectorLayersHTML(obj);
            } else {
                tabContent = `
                <div class="prop-section">
                    ${obj.type === 'image' ? `
                    <div class="prop-row">
                        <label>Engrave Style</label>
                        <div class="prop-mode-toggle">
                            <button class="prop-mode-btn${obj.engraveMode === 'dither' ? ' active' : ''}" data-set-style="dither">Dither</button>
                            <button class="prop-mode-btn${obj.engraveMode === 'grayscale' ? ' active' : ''}" data-set-style="grayscale">Grayscale</button>
                        </div>
                    </div>
                    ` : `
                    <div class="prop-row">
                        <label>Mode</label>
                        <div class="prop-mode-toggle">
                            <button class="prop-mode-btn${obj.mode === 'cut' ? ' active' : ''}" data-set-mode="cut">Cut</button>
                            <button class="prop-mode-btn${obj.mode === 'engrave' ? ' active' : ''}" data-set-mode="engrave">Engrave</button>
                        </div>
                    </div>
                    `}
                    <div class="prop-row">
                        <label>Preset</label>
                        <select id="prop-preset">${presetOptions}</select>
                    </div>
                    <div class="prop-row">
                        <label>Power (%)</label>
                        <input type="number" id="prop-power" step="0.1" value="${fmt(typeof obj.power === 'number' ? obj.power : 0)}">
                    </div>
                    <div class="prop-row">
                        <label>Speed (mm/min)</label>
                        <input type="number" id="prop-speed" step="0.1" value="${fmt(typeof obj.speed === 'number' ? obj.speed : 0)}">
                    </div>
                    <div class="prop-row">
                        <label>Passes</label>
                        <input type="number" id="prop-passes" min="1" step="1" value="${obj.passes || 1}">
                    </div>
                </div>`;
            }

            this.dom.panelBody.innerHTML = `
                ${tabContent}
                <div class="prop-divider"></div>
                <button class="btn-danger" id="btn-delete">Delete Object</button>
            `;
        }

        syncPropTabs() {
            const tab = this.propTab || 'dimensions';
            if (!this.dom.propertiesTabs) return;
            this.dom.propertiesTabs.querySelectorAll('.prop-tab-btn').forEach(btn => {
                btn.classList.toggle('active', btn.dataset.propTab === tab);
            });
        }

        updatePropInputs() {
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (!obj) return;
            const x = document.getElementById('prop-x');
            const y = document.getElementById('prop-y');
            const w = document.getElementById('prop-w');
            const h = document.getElementById('prop-h');
            const pwr = document.getElementById('prop-power');
            const spd = document.getElementById('prop-speed');
            const name = document.getElementById('prop-name');
            const passes = document.getElementById('prop-passes');
            const text = document.getElementById('prop-text');
            const fontSize = document.getElementById('prop-fontsize');
            if (x) x.value = fmt(obj.x);
            if (y) y.value = fmt(obj.y);
            if (w) w.value = fmt(obj.width);
            if (h) h.value = fmt(obj.height);
            if (pwr) pwr.value = fmt(typeof obj.power === 'number' ? obj.power : 0);
            if (spd) spd.value = fmt(typeof obj.speed === 'number' ? obj.speed : 0);
            if (name) name.value = obj.name || '';
            if (passes) passes.value = obj.passes || 1;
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
            const id = e.target.id;
            if (id === 'prop-name') {
                const oldName = obj.name;
                obj.name = e.target.value;
                this.pushUndo({ type: 'property', objId: obj.id, prop: 'name', oldVal: oldName, newVal: obj.name });
                this.renderLayersPanel();
                return;
            }
            if (id === 'prop-preset') {
                const val = e.target.value;
                const oldPreset = obj.presetName;
                const oldPower = obj.power;
                const oldSpeed = obj.speed;
                const oldMode = obj.mode;
                const oldPasses = obj.passes;
                if (val) {
                    const [mode, idxStr] = val.split(':');
                    const idx = parseInt(idxStr, 10);
                    const preset = this.presets[mode][idx];
                    if (preset) {
                        obj.presetName = preset.name;
                        obj.power = preset.power;
                        obj.speed = preset.speed;
                        if (preset.passes) obj.passes = preset.passes;
                        if (obj.type !== 'image') obj.mode = mode;
                    }
                } else {
                    obj.presetName = '';
                }
                this.pushUndo({ type: 'preset', objId: obj.id, oldPreset, oldPower, oldSpeed, oldMode, oldPasses, newPreset: obj.presetName, newPower: obj.power, newSpeed: obj.speed, newMode: obj.mode, newPasses: obj.passes });
                this.updatePropertiesPanel();
                this.renderObjects();
                this.renderLayersPanel();
                return;
            }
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
            const propMap = { 'prop-x': 'x', 'prop-y': 'y', 'prop-w': 'width', 'prop-h': 'height', 'prop-power': 'power', 'prop-speed': 'speed', 'prop-passes': 'passes', 'prop-session-split': 'sessionSplit' };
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
            else if (id === 'prop-power') obj.power = Math.max(0, val);
            else if (id === 'prop-speed') obj.speed = Math.max(0, val);
            else if (id === 'prop-passes') obj.passes = Math.max(1, Math.floor(val));
            else if (id === 'prop-session-split') obj.sessionSplit = Math.max(1, Math.min(99, Math.round(val)));
            else obj[prop] = val;
            this.pushUndo({ type: 'property', objId: obj.id, prop, oldVal, newVal: obj[prop] });
            this.renderObjects();
            this.renderSelection();
        }

        onPropChange(e) {
            const vopBtn = e.target.closest ? e.target.closest('[data-vop]') : null;
            if (vopBtn) {
                const obj = this.objects.find(o => o.id === this.selectedId);
                if (obj && obj.type === 'vector') this.setVectorOps(obj, Number(vopBtn.dataset.vl), { op: vopBtn.dataset.vop });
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
            const tabBtn = e.target.closest ? e.target.closest('.prop-tab-btn') : null;
            if (tabBtn) {
                this.propTab = tabBtn.dataset.propTab;
                this.updatePropertiesPanel();
                this.renderSelection();
                return;
            }
            if (e.target.closest && e.target.closest('[data-toggle-pos]')) {
                this.posOpen = !this.posOpen;
                this.updatePropertiesPanel();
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
                    obj.engraveMode = newStyle;
                    this.pushUndo({ type: 'property', objId: obj.id, prop: 'engraveMode', oldVal: oldStyle, newVal: newStyle });
                    this.updatePropertiesPanel();
                    this.renderObjects();
                }
                const newMode = e.target.dataset.setMode;
                if (newMode && obj.type !== 'image') {
                    const oldMode = obj.mode;
                    obj.mode = newMode;
                    this.pushUndo({ type: 'property', objId: obj.id, prop: 'mode', oldVal: oldMode, newVal: newMode });
                    this.updatePropertiesPanel();
                    this.renderObjects();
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
                        mode: 'cut', power: 0, speed: obj.speed || 1500, passes: 1, presetName: '',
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
            if (!this.dom.presetDropdown) return;
            const list = this.presets[this.mode] || [];
            let html = '<option value="">Select a preset...</option>';
            for (let i = 0; i < list.length; i++) {
                const p = list[i];
                const label = `${escapeHtml(p.name || 'Unnamed')} LP:${fmt(p.power || 0)} LS:${fmt(p.speed || 0)}${(p.passes || 1) > 1 ? ` ×${p.passes}` : ''}`;
                html += `<option value="${i}">${label}</option>`;
            }
            this.dom.presetDropdown.innerHTML = html;
            if (this.dom.presetRemove) {
                this.dom.presetRemove.classList.toggle('hidden', list.length === 0);
            }
            if (this.presetManageMode) this.renderPresetManageList();
        }

        showPresetDialog() {
            if (!this.dom.presetDialog) return;
            this.presetEditing = null;
            this.dom.presetDialog.classList.remove('hidden');
            if (this.dom.presetBulkText) this.dom.presetBulkText.value = '';
            this.dom.presetSingleName.value = '';
            this.dom.presetSinglePower.value = '';
            this.dom.presetSingleSpeed.value = '';
            this.dom.presetSinglePasses.value = '1';
            this.setPresetDialogTab(this.presetDialogTab || 'single');
        }

        // ---------- PRESET MANAGEMENT ----------

        togglePresetManage() {
            this.presetManageMode = !this.presetManageMode;
            if (this.dom.presetsArea) this.dom.presetsArea.classList.toggle('managing', this.presetManageMode);
            this.dom.presetManage.classList.toggle('active', this.presetManageMode);
            this.dom.presetManage.title = this.presetManageMode ? 'Done editing' : 'Edit presets';
            if (this.presetManageMode) this.renderPresetManageList();
        }

        renderPresetManageList() {
            if (!this.dom.presetManageList) return;
            let html = '';
            for (const mode of ['cut', 'engrave']) {
                const list = this.presets[mode] || [];
                if (!list.length) continue;
                html += `<div class="preset-manage-group">${mode === 'cut' ? 'Cut' : 'Engrave'}</div>`;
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
                html = '<p class="panel-hint">No presets yet. Use + to add one.</p>';
            } else {
                html += '<button class="btn-danger preset-clear-btn" id="preset-clear">Clear All Presets</button>';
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
            if (!isFinite(power) || power < 0 || power > 100) problems.push('Power must be between 0 and 100.');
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

        removeSelectedPreset() {
            const idx = parseInt(this.dom.presetDropdown ? this.dom.presetDropdown.value : -1, 10);
            if (isNaN(idx) || idx < 0) return;
            this.presets[this.mode].splice(idx, 1);
            this.savePresets();
            this.renderPresets();
        }

        applyPreset(indexStr) {
            const idx = parseInt(indexStr, 10);
            if (isNaN(idx)) return;
            const preset = this.presets[this.mode][idx];
            if (!preset) return;
            const obj = this.objects.find(o => o.id === this.selectedId);
            if (obj) {
                obj.presetName = preset.name;
                obj.power = preset.power;
                obj.speed = preset.speed;
                if (preset.passes) obj.passes = preset.passes;
                if (obj.type !== 'image') {
                    obj.mode = this.mode;
                }
                dlog('presets', `applied "${preset.name}" to "${obj.name}"`, { power: preset.power, speed: preset.speed, passes: preset.passes });
                this.updatePropertiesPanel();
                this.renderObjects();
            }
        }

        // ---------- PROJECT SAVE / OPEN ----------

        serializeProject() {
            return JSON.stringify({
                format: PROJECT_FORMAT,
                version: PROJECT_VERSION,
                savedAt: new Date().toISOString(),
                bed: { x: this.laser.x, y: this.laser.y },
                board: this.board ? { x: this.board.x, y: this.board.y, ...(this.boardJob.plates ? { plates: true } : {}) } : null,
                mode: this.mode,
                view: { scale: this.scale, offset: { x: this.offset.x, y: this.offset.y } },
                nextId: this.nextId,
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
            this.objects.forEach(o => {
                if (o.visible === undefined) o.visible = true;
                if (o.passes === undefined) o.passes = 1;
                if (o.presetName === undefined) o.presetName = '';
                // Files saved before rotation existed simply have no angle.
                o.rotation = normalizeAngle(o.rotation || 0);
                // Fonts may render differently here than where the file was saved.
                if (o.type === 'text') this.measureTextObject(o);
            });

            const maxId = this.objects.reduce((m, o) => Math.max(m, Number(o.id) || 0), 0);
            this.nextId = Math.max(Number(data.nextId) || 0, maxId + 1);

            this.selectedId = null;
            this.undoStack = [];
            this.redoStack = [];
            this.tempObject = null;
            this.dragObject = null;
            this.isDragging = false;
            this.cancelPolyline();

            if (data.mode === 'cut' || data.mode === 'engrave') {
                this.mode = data.mode;
                document.querySelectorAll('.mode-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === this.mode));
                this.renderPresets();
            }

            const view = data.view;
            if (view && isFinite(view.scale) && view.scale > 0 && view.offset && isFinite(view.offset.x) && isFinite(view.offset.y)) {
                this.scale = view.scale;
                this.offset = { x: view.offset.x, y: view.offset.y };
            } else {
                this.fitToView();
            }

            this.setTool('select');
            this.selectObject(null);
            this.render();
            dlog('open', `applied: ${this.objects.length} objects, nextId=${this.nextId}, bed ${this.bed.x}x${this.bed.y}`,
                this.objects.map(o => `${o.id}:${o.type}${o.rotation ? '@' + fmt(o.rotation) + '°' : ''}`));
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
                if (!(obj.power > 0 && obj.speed > 0)) throw new Error('Set the image’s laser power and speed before downloading.');
                const range = imageSessionRange(obj, session);
                const body = await this.objectToGC(obj, range);
                const content = [
                    `; Image session ${session} of 2 (${session === 1 ? 'top' : 'bottom'})`,
                    `; Scan rows ${range.start + 1}-${range.end} of ${range.rows}; split ${fmt(obj.sessionSplit)}%`,
                    '; Keep the material position and G54 work origin unchanged between sessions.',
                    '; Coordinates refer to the full image; other layers are not included.',
                    'M5', 'G21', 'G90', 'G17', 'G40', 'G54',
                    `; Work Area: ${fmt(this.bed.x)}mm x ${fmt(this.bed.y)}mm`,
                    ...framePreview(body), body, 'M5', 'M9', 'G0 X0 Y0'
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
            if (this.board) {
                this.openBoardDialog();
                return;
            }
            const validObjects = this.objects.filter(o => o.visible !== false && typeof o.power === 'number' && typeof o.speed === 'number' && o.power > 0 && o.speed > 0);
            dlog('export', `${validObjects.length} of ${this.objects.length} objects are exportable`,
                this.objects.map(o => ({
                    name: o.name, type: o.type, mode: o.mode,
                    rotation: fmt(o.rotation || 0),
                    power: o.power, speed: o.speed, visible: o.visible !== false,
                    skipped: !(o.visible !== false && o.power > 0 && o.speed > 0)
                })));
            if (validObjects.length === 0) {
                dwarn('export', 'nothing to export — objects need power > 0 and speed > 0');
                alert('No objects with power and speed settings to export.');
                return;
            }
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
                const body = await this.objectToGC(obj);
                const b = this.getBounds(obj);
                dlog('export', `"${obj.name}" (${obj.type}, ${obj.mode}, ${fmt(obj.rotation || 0)}°) -> ${body.split('\n').length} lines`,
                    { machineBounds: `X${fmt(b.x1)}..${fmt(b.x2)} Y${fmt(b.y1)}..${fmt(b.y2)}` });
                if (b.x1 < -0.001 || b.y1 < -0.001 || b.x2 > this.bed.x + 0.001 || b.y2 > this.bed.y + 0.001) {
                    dwarn('export', `"${obj.name}" extends outside the ${this.bed.x}x${this.bed.y}mm bed`,
                        { x1: fmt(b.x1), y1: fmt(b.y1), x2: fmt(b.x2), y2: fmt(b.y2) });
                }
                bodies.push(body);
            }
            gc.push(...framePreview(bodies.join('\n')), ...bodies);
            gc.push('M5');
            gc.push('G0 X0 Y0');
            const gcContent = gc.join('\n');
            dlog('export', `G-code ready: ${gc.length} blocks, ${gcContent.length} bytes`);
            if (typeof window.showSaveFilePicker === 'function') {
                try {
                    const handle = await window.showSaveFilePicker({
                        suggestedName: 'engrave.gc',
                        types: [{ description: 'G-code files', accept: { 'text/plain': ['.gc', '.nc', '.gcode'] } }]
                    });
                    const writable = await handle.createWritable();
                    await writable.write(gcContent);
                    await writable.close();
                    dlog('export', `wrote "${handle.name}"`);
                } catch (err) {
                    if (err.name !== 'AbortError') {
                        dwarn('export', 'file picker failed, downloading instead', err);
                        this.downloadGC(gcContent);
                    } else {
                        dlog('export', 'cancelled by user');
                    }
                }
            } else {
                this.downloadGC(gcContent);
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

        async objectToGC(obj, imageRange) {
            const lines = [];
            const bounds = this.getBounds(obj);
            const modeLabel = obj.mode === 'engrave' ? 'Engrave' : 'Cut';
            lines.push(`; --- Layer: ${obj.name} (${obj.type}) ---`);
            lines.push(`; Speed: ${fmt(obj.speed)}, Power: ${fmt(obj.power)}`);
            lines.push(`; Mode: ${modeLabel}`);
            if (obj.presetName) lines.push(`; Preset: ${obj.presetName}`);
            if ((obj.passes || 1) > 1) lines.push(`; Passes: ${obj.passes || 1}`);
            lines.push(`; Bounds: X${fmt(bounds.x1)} Y${fmt(bounds.y1)} to X${fmt(bounds.x2)} Y${fmt(bounds.y2)}`);
            lines.push('G00 G17 G40 G21 G54');
            lines.push('G90');
            lines.push('; Constant Laser Power Mode');
            lines.push('S0');
            lines.push('M3');
            lines.push(`; ${obj.type} @ ${fmt(obj.speed)} mm/min, ${fmt(obj.power)}% power`);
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
            if (obj.type === 'text') return this.generateTextMoves(obj);
            if (obj.type === 'polyline') return this.generatePolylineMoves(obj);
            if (obj.type === 'vector') return this.generateVectorMoves(obj);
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
            const f = fmt(obj.speed);
            const passes = obj.passes || 1;
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            const pxSize = Math.max(10, obj.fontSize * 10);
            ctx.font = `${pxSize}px sans-serif`;
            const metrics = ctx.measureText(obj.text || '');
            const textW = Math.ceil(metrics.width);
            const textH = Math.ceil(obj.fontSize * 12);
            canvas.width = textW;
            canvas.height = textH;
            ctx.font = `${pxSize}px sans-serif`;
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = '#fff';
            ctx.textBaseline = 'top';
            ctx.fillText(obj.text || '', 0, 0);
            const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const data = imageData.data;
            
            const cols = canvas.width;
            const rows = canvas.height;
            const stepX = obj.width / cols;
            const stepY = obj.height / rows;
            
            // Same local-frame scan as images: rows follow the text's own baseline
            // direction, so rotated text engraves along its own angle.
            const rotated = !!normalizeAngle(obj.rotation || 0);
            const emit = (cmd, lx, ly, suffix) => {
                const p = this.mp(obj, lx, ly);
                if (!rotated && cmd === 'G1') return `G1 X${fmt(p.x)}${suffix}`;
                return `${cmd} X${fmt(p.x)} Y${fmt(p.y)}${suffix}`;
            };

            const startX = obj.x;
            const startLY = obj.y;

            lines.push('G90'); // Absolute mode

            let currentX = startX;
            let currentY = startLY;

            for (let pass = 0; pass < passes; pass++) {
                if (pass > 0) {
                    lines.push(emit('G0', startX, startLY, ''));
                    currentX = startX;
                    currentY = startLY;
                }

                let isFirstMove = true;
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
                    
                    // Move to start of the row
                    if (Math.abs(currentX - startX) > 0.01 || Math.abs(currentY - lyRow) > 0.01) {
                        lines.push(emit('G0', startX, lyRow, ''));
                        currentX = startX;
                        currentY = lyRow;
                    }

                    let accumX = startX;
                    for (const g of groups) {
                        const dx = g.count * stepX;
                        accumX += dx;
                        const s = g.on ? pwrOn : 0;
                        if (isFirstMove) {
                            lines.push(emit('G1', accumX, lyRow, ` S${s} F${f}`));
                            isFirstMove = false;
                        } else {
                            lines.push(emit('G1', accumX, lyRow, ` S${s}`));
                        }
                    }
                    currentX = accumX;
                    currentY = lyRow;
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
                        const a = this.mp(obj, lx1, ly);
                        const b = this.mp(obj, lx2, ly);
                        const from = row % 2 === 0 ? a : b;
                        const to = row % 2 === 0 ? b : a;
                        lines.push(`G0 X${fmt(from.x)} Y${fmt(from.y)}`);
                        lines.push(`G1 X${fmt(to.x)} Y${fmt(to.y)} S${pwrOn} F${f}`);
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
                        const a = this.mp(obj, cx - halfWidth, cy + localY);
                        const b = this.mp(obj, cx + halfWidth, cy + localY);
                        const from = row % 2 === 0 ? a : b;
                        const to = row % 2 === 0 ? b : a;
                        lines.push(`G0 X${fmt(from.x)} Y${fmt(from.y)}`);
                        lines.push(`G1 X${fmt(to.x)} Y${fmt(to.y)} S${pwrOn} F${f}`);
                    }
                }
            }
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
                    const f = fmt(obj.speed);
                    const passes = estimateOnly ? 1 : (obj.passes || 1);
                    let scanDistance = 0;
                    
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
                    // Clip the 1 mm laser-off run-up/run-out to the configured bed.
                    const paddedX = (x, y, direction) => {
                        const p = this.mp(obj, x, y), q = this.mp(obj, x + direction, y);
                        let length = 1;
                        for (const [axis, max] of [['x', this.bed.x], ['y', this.bed.y]]) {
                            const delta = q[axis] - p[axis];
                            if (delta > 1e-8) length = Math.min(length, (max - p[axis]) / delta);
                            else if (delta < -1e-8) length = Math.min(length, -p[axis] / delta);
                        }
                        return x + direction * Math.max(0, length);
                    };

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
                            
                            const rowPowers = [];
                            for (let c = 0; c < cols; c++) {
                                const idx = (r * cols + c) * 4;
                                const rVal = data[idx];
                                const gVal = data[idx + 1];
                                const bVal = data[idx + 2];
                                const aVal = data[idx + 3];
                                
                                let sVal = 0;
                                if (aVal < 10) {
                                    sVal = 0;
                                } else {
                                    const gray = 0.299 * rVal + 0.587 * gVal + 0.114 * bVal;
                                    if (obj.engraveMode === 'grayscale') {
                                        // Map 0-255 grayscale (white to black) to 0-pwrOn S scale
                                        sVal = Math.round(pwrOn * (1 - gray / 255));
                                    } else {
                                        // Dither mode thresholding
                                        sVal = gray < 128 ? pwrOn : 0;
                                    }
                                }
                                rowPowers.push(sVal);
                            }
                            
                            // Reverse reading direction for bi-directional travel (odd rows)
                            if (!isEven) {
                                rowPowers.reverse();
                            }
                            
                            const groups = [];
                            for (let i = 0; i < rowPowers.length; i++) {
                                const p = rowPowers[i];
                                if (groups.length === 0 || groups[groups.length - 1].power !== p) {
                                    groups.push({ power: p, count: 1 });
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
                            const leadX = paddedX(rowStartX, lyRow, -direction);
                            if (estimateOnly) {
                                const endX = rowStartX + direction * groups.reduce((sum, g) => sum + g.count * step, 0);
                                scanDistance += Math.abs(paddedX(endX, lyRow, direction) - leadX);
                                continue;
                            }
                            if (!Number.isFinite(currentX) || Math.abs(currentX - leadX) > 1e-8 || Math.abs(currentY - lyRow) > 1e-8) {
                                lines.push(emit('G0', leadX, lyRow, ' S0'));
                                currentX = leadX;
                                currentY = lyRow;
                            }
                            lines.push(emit('G1', rowStartX, lyRow, ` S0 F${f}`));

                            let accumX = rowStartX;
                            for (const g of groups) {
                                const dx = g.count * step;
                                accumX = isEven ? (accumX + dx) : (accumX - dx);
                                if (isFirstMove) {
                                    lines.push(emit('G1', accumX, lyRow, ` S${g.power} F${f}`));
                                    isFirstMove = false;
                                } else {
                                    lines.push(emit('G1', accumX, lyRow, ` S${g.power}`));
                                }
                            }
                            const trailX = paddedX(accumX, lyRow, direction);
                            lines.push(emit('G1', trailX, lyRow, ' S0'));
                            currentX = trailX;
                            currentY = lyRow;
                        }
                    }
                    lines.push('M5');
                    resolve(estimateOnly ? scanDistance / obj.speed * 60 * Math.max(1, Math.ceil(obj.passes || 1)) : lines);
                    } catch (error) { reject(error); }
                };
                img.onerror = reject;
                img.src = obj.engraveMode === 'grayscale' ? (obj.grayscaleHref || obj.href) : (obj.ditheredHref || obj.href);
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
            if (!Number.isFinite(obj.speed) || obj.speed <= 0 ||
                !Number.isFinite(obj.power) || obj.power <= 0) return null;
            const w = Math.abs(obj.width || 0), h = Math.abs(obj.height || 0);
            let distance = 0;
            if (obj.type === 'polyline') {
                const pts = obj.points || [];
                for (let i = 1; i < pts.length; i++) {
                    distance += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
                }
            } else if (obj.type === 'rect') {
                distance = obj.mode === 'cut' ? 2 * (w + h) : w * Math.max(1, Math.floor(h / 0.1));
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
                        distance += 2 * rx * Math.sqrt(Math.max(0, 1 - y * y / (ry * ry)));
                    }
                }
            } else if (obj.type === 'image') {
                return null;
            } else if (obj.type === 'vector') {
                return this.estimateVectorSeconds(obj);
            } else if (obj.type === 'text') {
                distance = (obj.text || '').trim() ? w * Math.ceil(obj.fontSize * 12) : 0;
            } else return null;
            const seconds = distance / obj.speed * 60 * Math.max(1, Math.ceil(obj.passes || 1));
            return Number.isFinite(seconds) ? seconds : null;
        }

        estimateImageSeconds(obj) {
            if (!this.imageTimeCache) this.imageTimeCache = new WeakMap();
            const href = obj.engraveMode === 'grayscale' ? (obj.grayscaleHref || obj.href) : (obj.ditheredHref || obj.href);
            const key = JSON.stringify([obj.x, obj.y, obj.width, obj.height, obj.rotation,
                obj.power, obj.speed, obj.passes, obj.engraveMode, this.bed.x, this.bed.y]);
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
            const visible = this.objects.filter(o => o.visible !== false);
            if (visible.some(o => o.type === 'image')) this.dom.timeEstimate.textContent = 'Calculating estimated time…';
            const results = await Promise.all(visible.map(async obj => {
                if (!Number.isFinite(obj.speed) || obj.speed <= 0 || !Number.isFinite(obj.power) || obj.power <= 0) return null;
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
            this.dom.timeEstimate.textContent = visible.length === 0 ? 'Add items to estimate time'
                : missing === visible.length ? 'Choose a preset or set power and speed'
                : failed === visible.length ? 'Could not estimate image time'
                : `${missing || failed ? 'Partial estimate' : 'Estimated time'}: ~${duration}`;
            this.dom.timeEstimateMissing.textContent = [
                missing ? `${missing} item${missing === 1 ? '' : 's'} excluded: set power and speed.` : '',
                failed ? `${failed} image${failed === 1 ? '' : 's'} could not be read.` : '',
                visible.some(o => o.type === 'image' && o.pauseAtSplit) ? 'Manual pause time is not included.' : ''
            ].filter(Boolean).join(' ');
        }

        renderObjects() {
            this.objects.forEach(o => { if (o.type === 'vector') this.syncVectorPower(o); });
            const svg = this.objects.filter(o => o.visible !== false).map(o => this.objectToSVG(o)).join('');
            this.dom.objectsLayer.innerHTML = svg;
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

            if (o.type === 'image') {
                const imgHref = o.engraveMode === 'grayscale' ? (o.grayscaleHref || o.href) : (o.ditheredHref || o.href);
                const bounds = `x="${fmt(o.x)}" y="${fmt(o.y)}" width="${fmt(o.width)}" height="${fmt(o.height)}"`;
                // Older projects flattened dither transparency to white. Recover the
                // original alpha from their retained grayscale image when displaying.
                const restoreAlpha = o.engraveMode !== 'grayscale' && !o.ditherAlphaPreserved && o.grayscaleHref;
                const maskId = `image-alpha-${o.id}`;
                const mask = restoreAlpha ? `<defs><mask id="${maskId}" maskUnits="userSpaceOnUse" ${bounds} style="mask-type:alpha"><image ${bounds} href="${o.grayscaleHref}"/></mask></defs>` : '';
                return `${mask}<image class="cad-object" ${bounds} href="${imgHref}" style="filter:grayscale(1)"${restoreAlpha ? ` mask="url(#${maskId})"` : ''}${rt} data-id="${o.id}"/>`;
            }

            const isSel = o.id === this.selectedId;
            const stroke = isSel ? '#ffffff' : (o.stroke || '#ffffff');
            const fill = 'none';
            const sw = 1;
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
            if (o.type === 'text') {
                return `<text class="cad-object" x="${fmt(o.x)}" y="${fmt(o.y + o.fontSize)}" font-family="sans-serif" font-size="${fmt(o.fontSize)}" fill="${o.mode === 'engrave' ? 'rgba(255,255,255,0.25)' : fill}" stroke="${stroke}" stroke-width="${fmt(sw / this.scale)}" ${dash}${rt} data-id="${o.id}">${escapeHtml(o.text || '')}</text>`;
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
            if (obj.type === 'image' && (this.propTab || 'dimensions') === 'dimensions' && Math.round(obj.height / 0.1) >= 2) {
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
                default: return `<svg ${attrs}><circle cx="12" cy="12" r="3"/></svg>`;
            }
        }

        renderLayersPanel() {
            if (!this.dom.layersList) return;
            const list = this.objects.slice().reverse();
            let html = '';
            for (const o of list) {
                const isSel = o.id === this.selectedId;
                const eyeSvg = o.visible !== false
                    ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>'
                    : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
                html += `
                <div class="layer-item${isSel ? ' selected' : ''}" data-id="${o.id}" title="${escapeHtml(o.name || 'Layer')}">
                    <span class="layer-type-icon">${this.layerTypeIcon(o)}</span>
                    <button class="layer-visibility${o.visible !== false ? ' active' : ''}" title="Toggle visibility">${eyeSvg}</button>
                    <span class="layer-name">${escapeHtml(o.name || 'Layer')}</span>
                    <div class="layer-actions">
                        <button class="layer-up" title="Move up">▲</button>
                        <button class="layer-down" title="Move down">▼</button>
                        <button class="layer-delete" title="Delete">×</button>
                    </div>
                </div>`;
            }
            this.dom.layersList.innerHTML = html;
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
                this.moveLayerUp(id);
                return;
            }
            if (e.target.closest('.layer-down')) {
                this.moveLayerDown(id);
                return;
            }
            if (e.target.closest('.layer-delete')) {
                this.deleteLayer(id);
                return;
            }

            this.selectObject(id);
        }

        onLayerDblClick(e) {
            if (this.dom.layersPanel && this.dom.layersPanel.classList.contains('collapsed')) {
                const item = e.target.closest('.layer-item');
                if (!item) return;
                const obj = this.objects.find(o => o.id === parseInt(item.dataset.id, 10));
                if (!obj) return;
                this.selectObject(obj.id);
                this.openObjModal(obj);
                return;
            }
            const nameEl = e.target.closest('.layer-name');
            if (!nameEl) return;
            const item = nameEl.closest('.layer-item');
            if (!item) return;
            this.startLayerRename(parseInt(item.dataset.id, 10));
        }

        startLayerRename(id) {
            const obj = this.objects.find(o => o.id === id);
            if (!obj) return;
            // Collapsed strip has no visible name; rename through the object modal instead.
            if (this.dom.layersPanel && this.dom.layersPanel.classList.contains('collapsed')) {
                this.selectObject(id);
                this.openObjModal(obj);
                return;
            }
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
            if (type === 'outline') {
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
                    if (cmd.prop === 'text' || cmd.prop === 'fontSize') this.measureTextObject(obj);
                }
            } else if (type === 'unproperty') {
                const obj = this.objects.find(o => o.id === cmd.objId);
                if (obj) {
                    obj[cmd.prop] = cmd.newVal;
                    if (cmd.prop === 'text' || cmd.prop === 'fontSize') this.measureTextObject(obj);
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

        measureTextObject(obj) {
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
                }, true);
            }
            this.isPolylineDrawing = false;
            this.polylinePoints = [];
            this.renderObjects();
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
                    layers, ops: layers.map(L => defaultVectorOp(L.kind, L.color)),
                    warnings: parsed.warnings, mode: 'cut', power: 1, speed: 1
                });
                placed++;
            }
            if (placed) {
                this.propTab = 'laser';
                this.updatePropertiesPanel();
            }
        }

        // The panel, time estimate and export filters read obj.power/speed/mode:
        // keep them in step with the per-colour settings.
        syncVectorPower(obj) {
            const on = (obj.ops || []).filter(o => o.op !== 'off' && o.power > 0 && o.speed > 0);
            obj.power = on.length ? Math.max(...on.map(o => o.power)) : 0;
            obj.speed = on.length ? Math.max(...on.map(o => o.speed)) : 0;
            obj.mode = on.length && on.every(o => o.op === 'fill') ? 'engrave' : 'cut';
        }

        vectorLayersHTML(obj) {
            const rows = obj.layers.map((L, i) => {
                const op = obj.ops[i] || defaultVectorOp(L.kind, L.color);
                const count = L.shapes.reduce((n, s) => n + s.rings.length, 0);
                const choices = L.kind === 'fill' ? [['fill', 'Fill'], ['line', 'Outline'], ['off', 'Off']] : [['line', 'Line'], ['off', 'Off']];
                const presetMode = op.op === 'fill' ? 'engrave' : 'cut';
                const presetOpts = '<option value="">Custom</option>' + (this.presets[presetMode] || []).map((p, k) =>
                    `<option value="${presetMode}:${k}"${op.presetName === p.name ? ' selected' : ''}>${escapeHtml(p.name)}</option>`).join('');
                return `
                <div class="vec-layer${op.op === 'off' ? ' off' : ''}">
                    <div class="vec-layer-head">
                        <span class="vec-swatch" style="background:${L.color}"></span>
                        <strong>${escapeHtml(colorName(L.color))} ${L.kind === 'fill' ? 'filled shapes' : 'lines'}</strong>
                        <span class="vec-count" title="Shapes">${count}</span>
                    </div>
                    <div class="prop-mode-toggle">${choices.map(([v, t]) =>
                        `<button class="prop-mode-btn${op.op === v ? ' active' : ''}" data-vop="${v}" data-vl="${i}">${t}</button>`).join('')}</div>
                    ${op.op === 'off' ? '' : `
                    <div class="prop-row"><label>Preset</label><select data-vl="${i}" data-vk="preset">${presetOpts}</select></div>
                    <div class="vec-grid">
                        <div class="prop-row"><label>Power (%)</label><input type="number" min="0" max="100" step="0.1" data-vl="${i}" data-vk="power" value="${fmt(op.power)}"></div>
                        <div class="prop-row"><label>Speed (mm/min)</label><input type="number" min="1" step="1" data-vl="${i}" data-vk="speed" value="${fmt(op.speed)}"></div>
                        <div class="prop-row"><label>Passes</label><input type="number" min="1" step="1" data-vl="${i}" data-vk="passes" value="${op.passes || 1}"></div>
                        ${op.op === 'fill' ? `<div class="prop-row"><label>Line interval (mm)</label><input type="number" min="0.02" max="2" step="0.01" data-vl="${i}" data-vk="interval" value="${fmt(op.interval || 0.1)}"></div>` : ''}
                    </div>`}
                </div>`;
            }).join('');
            return `
                <div class="prop-section">
                    <p class="panel-hint">SVG colours don't store laser settings. Test on your own wood, then set each colour here. Runs fills first, then lines, with red lines last and inner shapes before outer ones.</p>
                    ${rows}
                </div>`;
        }

        onVectorLayerInput(obj, el) {
            const i = Number(el.dataset.vl), key = el.dataset.vk;
            if (!obj.ops[i]) return;
            if (key === 'preset') {
                if (!el.value) { this.setVectorOps(obj, i, { presetName: '' }, true); return; }
                const [mode, idx] = el.value.split(':');
                const p = (this.presets[mode] || [])[Number(idx)];
                if (p) this.setVectorOps(obj, i, { presetName: p.name, power: p.power, speed: p.speed, passes: p.passes || 1 });
                return;
            }
            const val = parseFloat(el.value);
            if (!isFinite(val)) return;
            const clamp = { power: [0, 100], speed: [1, 100000], passes: [1, 100], interval: [0.02, 2] }[key];
            if (!clamp) return;
            let v = Math.max(clamp[0], Math.min(clamp[1], val));
            if (key === 'passes') v = Math.floor(v);
            this.setVectorOps(obj, i, { [key]: v, presetName: '' }, true);
        }

        setVectorOps(obj, i, patch, keepPanel) {
            const oldVal = obj.ops;
            const ops = obj.ops.map(o => ({ ...o }));
            Object.assign(ops[i], patch);
            obj.ops = ops;
            this.pushUndo({ type: 'property', objId: obj.id, prop: 'ops', oldVal, newVal: ops });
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
            const sx = o.width / o.natW, sy = o.height / o.natH;
            const isSel = o.id === this.selectedId;
            let inner = `<rect x="0" y="0" width="${fmt(o.natW)}" height="${fmt(o.natH)}" fill="#efe2c8" fill-opacity="0.92" stroke="${isSel ? '#ffffff' : 'rgba(255,255,255,0.35)'}" stroke-width="1" vector-effect="non-scaling-stroke"/>`;
            o.layers.forEach((L, i) => {
                const op = (o.ops && o.ops[i]) || {};
                if (op.op === 'off') return;
                for (const [rule, d] of this.vectorPaths(L)) {
                    inner += op.op === 'fill'
                        ? `<path d="${d}" fill="${L.color}" fill-rule="${rule}" stroke="none"/>`
                        : `<path d="${d}" fill="none" stroke="${L.color === '#ffffff' ? '#999999' : L.color}" stroke-width="1.2" vector-effect="non-scaling-stroke"/>`;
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
            const rank = i => obj.ops[i].op === 'fill' ? 0 : obj.layers[i].color === '#ff0000' ? 2 : 1;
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
            const inBed = p => p.x >= -1e-6 && p.y >= -1e-6 && p.x <= this.bed.x + 1e-6 && p.y <= this.bed.y + 1e-6;
            for (const i of this.vectorOrder(obj)) {
                const L = obj.layers[i], op = obj.ops[i];
                const S = Math.round(op.power * 10), F = fmt(op.speed);
                const passes = Math.max(1, Math.floor(op.passes || 1));
                lines.push(`; ${colorName(L.color)} ${L.kind === 'fill' ? 'fill' : 'lines'}: ${op.op === 'fill' ? 'fill' : 'line'} ${fmt(op.power)}% ${fmt(op.speed)} mm/min, ${passes} pass${passes === 1 ? '' : 'es'}`);
                if (op.op === 'fill') {
                    const rows = V.scanFill(L.shapes, local, op.interval || 0.1);
                    for (let pass = 0; pass < passes; pass++) {
                        rows.forEach((row, ri) => {
                            const fwd = ri % 2 === 0, dir = fwd ? 1 : -1;
                            const spans = fwd ? row.spans : row.spans.map(s => [s[1], s[0]]).reverse();
                            for (let k = 0; k < spans.length;) {
                                let j = k;
                                while (j + 1 < spans.length && Math.abs(spans[j + 1][0] - spans[j][1]) <= 3) j++;
                                const a = spans[k][0], b = spans[j][1];
                                const leadIn = P(a - dir, row.y), leadOut = P(b + dir, row.y);
                                if (inBed(leadIn)) {
                                    lines.push(g('G0', leadIn, ' S0'));
                                    lines.push(g('G1', P(a, row.y), ` S0 F${F}`));
                                } else {
                                    lines.push(g('G0', P(a, row.y), ' S0'));
                                }
                                for (let m = k; m <= j; m++) {
                                    if (m > k) lines.push(g('G1', P(spans[m][0], row.y), ` S0 F${F}`));
                                    lines.push(g('G1', P(spans[m][1], row.y), ` S${S} F${F}`));
                                }
                                if (inBed(leadOut)) lines.push(g('G1', leadOut, ` S0 F${F}`));
                                k = j + 1;
                            }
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
                        // Mirrors generateVectorMoves: gaps over 3 mm are rapid moves, each run adds 2 mm of run-up.
                        row.spans.forEach((sp, k) => {
                            const gap = k ? sp[0] - row.spans[k - 1][1] : Infinity;
                            dist += sp[1] - sp[0] + (gap > 3 ? 2 : gap);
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
            return this.objects.filter(o => o.visible !== false).map(o => {
                if (o.type === 'vector' && o.geomBox) {
                    const sx = o.width / o.natW, sy = o.height / o.natH, g = o.geomBox;
                    const pts = [[g.x, g.y], [g.x + g.w, g.y], [g.x + g.w, g.y + g.h], [g.x, g.y + g.h]]
                        .map(([px, py]) => this.toWorld(o, o.x + px * sx, o.y + py * sy));
                    const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
                    return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
                }
                const b = this.rotatedBBox(o);
                return { x: b.x, y: b.y, w: b.w, h: b.h };
            }).filter(b => b.w > 0 || b.h > 0);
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
            const num = (key, label, attrs) => `<div class="prop-row"><label>${label}</label><input type="number" data-bj="${key}" value="${fmt(j[key])}" ${attrs || 'min="0" step="0.1"'}></div>`;
            const modes = `
                    <div class="prop-mode-toggle board-mode">
                        <button class="prop-mode-btn${plates ? ' active' : ''}" data-board-act="plates">Build plates</button>
                        <button class="prop-mode-btn${this.board && !plates ? ' active' : ''}" data-board-act="custom">Board of my own size</button>
                    </div>`;
            let html = plates ? `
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
                            <button class="prop-mode-btn" data-board-act="ends" data-n="${t.n}">Download 4 ends alignment</button>
                            ${t.n > 1 ? `<button class="prop-mode-btn" data-board-act="check" data-n="${t.n}">${plates ? 'Download seam alignment (where the last cuts ended)' : 'Download alignment check (4 points)'}</button>` : ''}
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
                            <button class="prop-mode-btn active" data-board-act="tile" data-n="${t.n}">Download position ${t.n} G-code</button>
                        </li>`;
                }
                html += `
                    </ol>
                    <p class="panel-hint" id="board-status" role="status"></p>
                </section>
                <section class="board-section">
                    <h3>How to run it</h3>
                    <ol class="board-steps">${plates ? `
                        <li>Clamp the wood flat so it can't move during a position.</li>
                        <li>Plate 1: place the laser and focus. Run its 4 ends alignment: the laser goes to the four outermost points of that plate's work, marks a faint cross and waits at each. Check the spot, then press the laser's button to go to the next. If one is off the wood, move the laser and run it again.</li>
                        <li>Run plate 1's G-code.</li>
                        <li>Move the laser to the next plate. Run its seam alignment and nudge the laser until the crosses sit where the last cuts ended, then run its 4 ends alignment to check the rest of the plate.</li>
                        <li>Run the plate's G-code. It visits the seam points again, then traces the bounding box and the cuts faintly before burning. Repeat for every plate in order, with the same settings and focus height.</li>` : `
                        <li>Clamp the wood flat so it can't move during the job. If you move the wood instead of the laser, the wood moves; the laser must not.</li>
                        <li>Position 1: place the laser as shown, focus, run its file. It burns its part and cuts the holes for position 2.</li>
                        <li>Move the laser to the next position. Run that position's alignment check: it goes to 4 points, two where the last position's cuts ended and two more (the holes, or a bit further back along those cuts), and marks a faint cross at each.${j.pause ? " It waits at each point until you press the laser's button." : ''} Nudge the laser until every cross sits on its point (or enter the measured hole positions, which corrects the file instead).</li>
                        <li>Run the position's G-code. It visits the same points, then traces the bounding box at 2% power and the shape it will cut with the faint check beam${j.pause ? ' and waits for the button again: press it to engrave and cut, or stop the job if the preview is in the wrong place' : ''}. Repeat for every position in order.</li>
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
            const v = parseFloat(el.value);
            if (!Number.isFinite(v) || v < 0) { el.value = fmt(this.boardJob[key]); return; }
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
            if (act === 'plates') {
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
            } else if (act === 'tile' || act === 'check' || act === 'ends') {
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
                const out = kind === 'ends' ? await this.boardEndsGcode(plan, tile) : kind === 'check' ? await this.boardCheckGcode(plan, tile) : await this.boardTileGcode(plan, tile);
                const base = plan.plates ? 'plate' : 'board-position';
                const name = kind === 'ends' ? `${base}-${n}-4-ends-alignment.gc` : kind === 'check' ? `${base}-${n}-alignment-check.gc` : `${base}-${n}-of-${plan.tiles.length}.gc`;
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
            const valid = this.objects.filter(o => o.visible !== false && o.power > 0 && o.speed > 0);
            if (!valid.length) throw new Error('Nothing to export: give your shapes laser power and speed first.');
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
            const split = await this.boardSplit(plan);
            const mine = split[tile.n - 1];
            const points = V.alignPoints(split, plan, tile.n - 1, { marginX: this.boardJob.marginX });
            const j = this.boardJob;
            const w = this.boardWriter(tile, plan);
            const out = [`; LaserEngraving board job: position ${tile.n} of ${plan.tiles.length} (${tile.name})`, ...w.header,
                tile.alignHoles.length ? `; Line up on holes ${tile.alignHoles.map(h => h.label).join(' and ')} before running this file` : (tile.n === 1 ? '; First position' : (plan.plates ? '; Line up on the ends of the last cuts before running this file' : '; No alignment holes: place the work area by the front-left corner given above')),
                'G21', 'G90', 'G17', 'G40', 'G54', 'M5', 'S0', 'M3', 'M8'];
            if (points.length) out.push(...this.boardPointMoves(points, w));
            const preview = [...this.boardFrameMoves(mine, tile, w), ...this.boardOutlineMoves(mine, split, w)];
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
