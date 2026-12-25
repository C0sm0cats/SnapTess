import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as appearance from '../lib/appearance.js';
import {validSavedLayout} from '../lib/archive.js';
import * as geometry from '../lib/layout.js';
import {radiusStyle, radiusFromPixels, plausibleWindowRadius} from '../lib/window-radius.js';
import * as windowActions from '../lib/window-actions.js';

// Execute the actual runtime methods with asynchronous client commits and a
// deterministic clock. GI imports alone are replaced; no duplicate restore code.
const source = fs.readFileSync(new URL('../runtime.js', import.meta.url), 'utf8')
    .replace(/^import [^;]+;\n/gm, '')
    .replaceAll('import.meta.url', JSON.stringify(new URL('../runtime.js', import.meta.url).href))
    .replace('export default class SnapTess', 'class SnapTess') + '\nSnapTess;';
function harness(options = {}) {
    let now = 1000, nextId = 1, grabbed = false, monitor = 0, pointer = [150, 80];
    const timers = new Map(), signals = new Map(), actorSignals = new Map();
    const requests = [], scaleWrites = [], userOps = [], launches = [];
    let frame = {x: 100, y: 50, width: 600, height: 400};
    const slot = {...frame};
    const actor = {
        x: 90, y: 36, width: 620, height: 430, __animationInfo: null,
        scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0,
        connect(name, fn) { actorSignals.set(name, fn); return nextId++; },
        disconnect() {}, get_transition() { return null; },
        get_width() { return this.width; }, get_height() { return this.height; },
        set_pivot_point(x, y) { this.pivot = [x, y]; },
        set_scale(x, y) { scaleWrites.push([x, y]); this.scale_x = x; this.scale_y = y; },
    };
    const workspace = {get_work_area_for_monitor: () => ({x: 0, y: 0, width: 800, height: 600})};
    const shellMain = {layoutManager: {monitors: [{}]}, overview: {visible: false}, notify() {}};
    const shellDisplay = {is_grabbed: () => grabbed, get_current_monitor: () => monitor, focus_window: null,
        sort_windows_by_stacking: windows => [...windows]};
    const w = {
        fullscreen: false, flags: 0, minimized: false,
        get_frame_rect: () => ({...frame}),
        get_buffer_rect: () => ({x: frame.x - 10, y: frame.y - 14, width: frame.width + 20, height: frame.height + 30}),
        get_compositor_private: () => actor,
        get_maximize_flags() { return this.flags; },
        get_monitor: () => monitor, get_workspace: () => workspace,
        get_window_type: () => 0, is_override_redirect: () => false,
        is_on_all_workspaces: () => false, get_min_size: () => [false, 0, 0],
        connect(name, fn) { signals.set(name, fn); return nextId++; }, disconnect() {},
        move_resize_frame(user, x, y, width, height) {
            userOps.push(user);
            requests.push({type: 'resize', x, y, width, height});
        },
        move_frame(user, x, y) { userOps.push(user); requests.push({type: 'move', x, y}); },
    };
    const Runtime = vm.runInNewContext(source, {
        ...geometry, ...appearance, ...windowActions, validSavedLayout, radiusStyle, radiusFromPixels, plausibleWindowRadius, Extension: class {}, console, TextDecoder,
        Date: class extends Date { static now() { return now; } },
        GLib: {SOURCE_CONTINUE: true, SOURCE_REMOVE: false, file_get_contents(path) {
            if (path === `/proc/${options.launchPid ?? 979491}/environ` && options.launchEnvironment)
                return [true, new TextEncoder().encode(options.launchEnvironment)];
            throw new Error('trace disabled');
        },
            file_read_link(path) {
                if (path === `/proc/${options.launchPid ?? 979491}/exe` && options.executablePath)
                    return options.executablePath;
                throw new Error('executable unavailable');
            },
            path_get_basename: path => path.split('/').at(-1),
            uuid_string_random: () => 'saved-layout-id'},
        Main: shellMain,
        Gio: {MemoryOutputStream: {new_resizable: () => ({close() {}})}},
        Shell: {Screenshot: options.screenshot, AppSystem: {get_default: () => ({get_installed: () => options.installedApps ?? [], lookup_app: id =>
            id === 'test.desktop' || id === 'pdf4teachers.desktop'
                ? {get_name: () => id === 'pdf4teachers.desktop' ? 'PDF4Teachers' : 'Test',
                    get_app_info: () => ({launch: () => { launches.push(id); return true; }})} :
                options.installedApps?.find(info => info.get_id() === id)?.app ?? null})},
        WindowTracker: {get_default: () => ({get_window_app: () => options.trackedApp ?? null})}},
        Clutter: {AnimationMode: {LINEAR: 1, EASE_OUT_QUAD: 2, EASE_IN_OUT_QUAD: 3, EASE_OUT_BACK: 4},
            ModifierType: {BUTTON1_MASK: 256, BUTTON2_MASK: 512, BUTTON3_MASK: 1024}},
        Meta: {LaterType: {BEFORE_REDRAW: 0}, WindowType: {NORMAL: 0}, WindowClientType: {WAYLAND: 0, X11: 1}, GrabOp: {MOVING: 1, KEYBOARD_MOVING: 2,
            RESIZING_N: 3, RESIZING_S: 4, RESIZING_E: 5, RESIZING_W: 6,
            RESIZING_NE: 7, RESIZING_NW: 8, RESIZING_SE: 9, RESIZING_SW: 10}},
        Mtk: {Rectangle: class { constructor(rect) { Object.assign(this, rect); } }},
        global: {compositor: {get_laters: () => ({
            add(_phase, callback) {
                const id = nextId++;
                const fn = () => { if (callback()) timers.set(id, {at: now + 16, fn}); };
                timers.set(id, {at: now + 16, fn});
                return id;
            },
            remove(id) { timers.delete(id); },
        })}, display: shellDisplay, get_current_time: () => now, get_pointer: () => pointer,
            workspace_manager: {get_active_workspace: () => workspace, get_active_workspace_index: () => 0}, get_window_actors: () => [actor]},
    });
    const app = new Runtime();
    let previewState = '{}';
    Object.assign(app, {records: new Map(), spaces: new Map(), deferredRetile: new Set(), tiledAreas: new Map(), running: true, busy: false, drag: null,
        settings: {get_strv: () => [], get_boolean: () => false, get_int: () => 12, get_double: () => 0.6,
            get_string: () => previewState, set_string: (_key, value) => { previewState = value; }}});
    app.appId = () => 'test.desktop';
    app.later = (ms, fn) => { const id = nextId++; timers.set(id, {at: now + ms, fn}); return id; };
    app.cancel = id => timers.delete(id);
    app.schedule = () => { throw new Error('state notifications must not schedule a full retile'); };
    app.updateBorder = () => {};
    app.track(w);
    const record = app.records.get(w);
    function advance(ms) {
        const end = now + ms;
        let count = 0;
        for (;;) {
            const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            assert.ok(++count < 100, 'timer work remains bounded');
            now = next[1].at; timers.delete(next[0]); next[1].fn();
        }
        now = end;
    }
    function commit(rect) {
        const old = frame; frame = {...frame, ...rect};
        if (old.x !== frame.x || old.y !== frame.y) signals.get('position-changed')();
        if (old.width !== frame.width || old.height !== frame.height) signals.get('size-changed')();
        // Mutter syncs the actor after MetaWindow geometry signals.
        Object.assign(actor, {x: frame.x - 10, y: frame.y - 14, width: frame.width + 20, height: frame.height + 30});
    }
    function special(flags, fullscreen = false) {
        w.flags = flags; w.fullscreen = fullscreen;
        signals.get('notify::maximized-horizontally')();
        signals.get('notify::maximized-vertically')();
        signals.get('notify::fullscreen')();
    }
    function effectsDone() { actor.__animationInfo = null; actorSignals.get('effects-completed')(); }
    function settleInitial() {
        app.place(w, slot); advance(150);
        requests.length = 0; scaleWrites.length = 0;
    }
    return {app, w, actor, record, requests, scaleWrites, userOps, launches, slot, timers, advance, commit, special,
        shellMain, shellDisplay, notifyWindow: name => signals.get(name)?.(),
        effectsDone, settleInitial, frame: () => frame, actorSignal: name => actorSignals.get(name)?.(), grab: value => { grabbed = value; },
        monitor: value => { monitor = value; }, pointer: (x, y, mods = 0) => { pointer = [x, y, mods]; }};
}

test('directional focus skips unavailable windows without changing geometry, slots or undo', () => {
    const h = harness(), app = h.app;
    const names = ['empty', 'minimized', 'floating', 'parked', 'space', 'monitor', 'workspace', 'excluded', 'maximized', 'closed', 'target'];
    const activations = [];
    const candidates = names.map(name => name === 'empty' ? null : {
        ...h.w, name, minimized: name === 'minimized',
        get_monitor: () => name === 'monitor' ? 1 : 0,
        get_workspace: () => name === 'workspace' ? {} : h.w.get_workspace(),
        get_maximize_flags: () => name === 'maximized' ? 1 : 0,
        activate(time) { activations.push([this.name, time]); h.shellDisplay.focus_window = this; },
    });
    const slots = [h.w, ...candidates];
    for (const w of candidates.filter(w => w && w.name !== 'closed'))
        app.records.set(w, {space: w.name === 'space' ? 1 : 0, floating: w.name === 'floating', parked: w.name === 'parked'});
    app.groups = new Map([['active', slots]]);
    app.key = () => 'active'; app.activeSpace = () => 0;
    app.matchesAppRule = w => w.name === 'excluded';
    app.slotRects = (monitor, count) => {
        assert.equal(monitor, 0); assert.equal(count, slots.length);
        return slots.map((_, i) => ({x:i*110,y:0,width:100,height:100}));
    };
    app.history = [{before:true}];
    const order = [...slots], history = JSON.stringify(app.history);
    h.shellDisplay.focus_window = h.w;
    app.focusDirection('right');
    assert.deepEqual(activations, [['target', 1000]]);
    app.focusDirection('right');
    assert.equal(activations.length, 1, 'no wrap at the edge');
    assert.deepEqual(slots, order);
    assert.equal(JSON.stringify(app.history), history);
    assert.equal(h.requests.length, 0);
});

test('directional focus is inactive outside tiling and during modal interactions', () => {
    const h = harness(), app = h.app;
    // A real tiled neighbor to the right: each guard below is the only thing
    // keeping Ctrl+Super+Right from focusing it.
    const activations = [];
    const other = {...h.w, activate() { activations.push('other'); }};
    app.records.set(other, {space: 0, floating: false, parked: false});
    app.groups = new Map([['active', [h.w, other]]]);
    app.key = () => 'active'; app.activeSpace = () => 0;
    app.matchesAppRule = () => false;
    let inspected = 0;
    app.slotRects = () => { inspected++; return [{x: 0, y: 0, width: 100, height: 100}, {x: 110, y: 0, width: 100, height: 100}]; };
    const blocked = guard => {
        app.focusDirection('right');
        assert.deepEqual(activations, [], `${guard} keeps directional focus inactive`);
        assert.equal(inspected, 0, `${guard} does not inspect geometry`);
    };
    h.shellDisplay.focus_window = h.w;
    for (const [key, value] of [['running', false], ['busy', true], ['drag', {}], ['resizeGrab', {}],
        ['swapMode', true], ['studio', {}], ['layoutSwitcher', {}]]) {
        const previous = app[key]; app[key] = value;
        blocked(key); app[key] = previous;
    }
    h.shellMain.overview.visible = true; blocked('overview'); h.shellMain.overview.visible = false;
    h.grab(true); blocked('grab'); h.grab(false);
    h.w.flags = 1; blocked('maximized focus'); h.w.flags = 0;
    h.shellDisplay.focus_window = null; blocked('no focus');
    h.shellDisplay.focus_window = {}; blocked('untracked focus');
    h.shellDisplay.focus_window = h.w; app.focusDirection('right');
    assert.deepEqual(activations, ['other'], 'without a guard the same situation moves the focus');
    assert.equal(h.requests.length, 0);
});

test('resize grab moves its neighbor and persists only the active space', () => {
    const h = harness(), app = h.app;
    const otherActor = {get_width: () => 383, get_height: () => 576,
        set_pivot_point() {}, set_scale(x) { this.scale_x = x; }};
    const other = {get_frame_rect: () => ({x: 405, y: 12, width: 383, height: 576}),
        get_compositor_private: () => otherActor,
        move_resize_frame() { assert.fail('neighbors must not receive native resizes during the grab'); }};
    app.records.set(other, {floating: false});
    app.groups = new Map([['space-0', [h.w, other]]]);
    app.profiles = {};
    app.history = [];
    const setString = app.settings.set_string;
    app.settings.set_string = (key, value) => {
        setString(key, value);
        if (key === 'profiles') app.settingsChanged(key);
    };
    app.key = (_monitor, space = 0) => `space-${space}`;
    app.profileKey = (_monitor, space = 0) => `profile-${space}`;
    app.activeSpace = () => 0;
    app.isSpecialWindow = () => false;
    app.matchesAppRule = () => false;
    app.hideWindowActions = () => {};
    app.queueWindowActions = () => {};
    app.captureCheckpoint = () => ({before: true});
    app.tile = () => assert.fail('releasing a divider must not recalculate the layout');
    const placements = [];
    app.place = (w, rect, _restoring, _force, motionGuides) => {
        assert.equal(motionGuides, false);
        placements.push([w, rect]);
    };
    const base = app.slotRects(0, 2);
    h.commit(base[0]);
    h.grab(true);
    app.grabBegin(h.w, 5);
    assert.equal(app.resizeGrab.window, h.w);
    h.pointer(210, 80); h.advance(32);
    assert.equal(h.frame().width, base[0].width, 'the pointer drives the divider before the client responds');
    assert.equal(otherActor.translation_x, base[1].x + 60 - 405);
    assert.ok(otherActor.scale_x < 1);
    const preview = app.resizeGrab.updated.map(rect => ({...rect}));
    h.pointer(240, 80); // No new preview tick: release must save the last visible geometry.
    h.grab(false);
    app.grabEnd();
    assert.equal(app.history.length, 1);
    assert.deepEqual(placements.map(([, rect]) => rect), preview);
    assert.equal(app.slotRects(0, 2)[0].width, base[0].width + 60);
    assert.deepEqual(app.slotRects(0, 2, 1), base);
    assert.equal(app.profiles['profile-0'].apps.length, 2);
});

// Preferences (Import…) writes saved-layouts from its own process while Shell runs;
// profiles can also change from outside, through dconf or a settings reset.
function preferencesStore(app) {
    const store = {profiles: '{}', 'saved-layouts': '[]'};
    app.settings.get_string = key => store[key] ?? '';
    app.settings.set_string = (key, value) => { store[key] = value; app.settingsChanged(key); };
    return {store, write(key, value) { store[key] = value; app.settingsChanged(key); }};
}

test('layouts and profiles written from outside reach the running runtime', () => {
    const {app} = harness(), prefs = preferencesStore(app);
    app.schedule = () => {};
    app.loadSavedLayouts(); app.loadProfiles();
    prefs.write('saved-layouts', JSON.stringify([{id: 'imported', name: 'Imported', preset: 'split',
        slotCount: 2, pinned: [null, null]}]));
    assert.deepEqual(Array.from(app.savedLayouts, layout => layout.id), ['imported']);
    prefs.write('profiles', JSON.stringify({'0:HDMI-A-1:1': {preset: 'split', apps: ['a.desktop'], pinned: []}}));
    assert.equal(app.profiles['0:HDMI-A-1:1']?.preset, 'split');
});

test('an import replacing every layout reloads them without rearranging or touching profiles', () => {
    const {app} = harness(), prefs = preferencesStore(app), scheduled = [];
    app.schedule = compact => scheduled.push(compact);
    app.loadSavedLayouts(); app.loadProfiles();
    prefs.write('saved-layouts', JSON.stringify([{id: 'old', name: 'Old', preset: 'split', slotCount: 2, pinned: [null, null]}]));
    const profiles = prefs.store.profiles;
    prefs.write('saved-layouts', JSON.stringify([{id: 'new', name: 'New', preset: 'auto', slotCount: 4, pinned: []}]));
    assert.deepEqual(Array.from(app.savedLayouts, layout => layout.id), ['new']);
    assert.equal(prefs.store.profiles, profiles);
    assert.deepEqual(scheduled, []);
});

test('a profile write by the runtime retiles; an outside write does not', () => {
    const {app} = harness(), prefs = preferencesStore(app), scheduled = [];
    app.schedule = compact => scheduled.push(compact);
    app.updateMenuSensitivity = () => {};
    app.loadProfiles();
    app.profiles['0:DP-1:0'] = {preset: 'full', apps: ['test.desktop'], pinned: []};
    app.settings.set_string('profiles', JSON.stringify(app.profiles));
    assert.deepEqual(scheduled, [true], 'a runtime write still applies at once');
    const imported = {...JSON.parse(prefs.store.profiles),
        '0:HDMI-A-1:1': {preset: 'custom', slotCount: 2, apps: [], pinned: [],
            tiles: [{x: 0, y: 0, width: 0.5, height: 1}, {x: 0.5, y: 0, width: 0.5, height: 1}]}};
    prefs.write('profiles', JSON.stringify(imported));
    assert.equal(app.profiles['0:HDMI-A-1:1']?.preset, 'custom');
    assert.deepEqual(scheduled, [true], 'an outside write does not rearrange the desktop');
});

test('profiles written from outside survive Undo and Redo', () => {
    const {app, w} = harness(), prefs = preferencesStore(app);
    app.schedule = () => {};
    app.running = true; app.history = []; app.redoHistory = [];
    app.groups = new Map([['a', [w]]]); app.spaces = new Map();
    app.snapshot = () => ({}); app.restore = () => {}; app.updateMenuSensitivity = () => {}; app.publishPreviewState = () => {};
    app.loadProfiles();
    app.profiles['0:DP-1:0'] = {preset: 'full', apps: ['test.desktop'], pinned: []};
    app.checkpoint();
    app.profiles['0:DP-1:0'].preset = 'split';
    app.settings.set_string('profiles', JSON.stringify(app.profiles));
    app.undo(); app.redo();
    assert.equal(app.profiles['0:DP-1:0'].preset, 'split', 'runtime Undo and Redo still travel');
    prefs.write('profiles', JSON.stringify({...JSON.parse(prefs.store.profiles),
        '0:HDMI-A-1:1': {preset: 'split', apps: ['a.desktop', 'b.desktop'], pinned: []}}));
    app.undo(); app.redo(); app.undo();
    assert.ok(JSON.parse(prefs.store.profiles)['0:HDMI-A-1:1'], 'the outside profile stays saved');
    assert.ok(app.profiles['0:HDMI-A-1:1'], 'the outside profile stays loaded');
    assert.equal(app.profiles['0:DP-1:0'].preset, 'split');
});

test('a growing neighbor receives native geometry during the grab', () => {
    const h = harness(), app = h.app;
    app.profileKey = () => 'profile';
    app.profiles = {};
    const base = app.slotRects(0, 2);
    let neighborFrame = {...base[1]};
    const nativeRequests = [], nativeMoves = [];
    const actor = {get_width: () => neighborFrame.width, get_height: () => neighborFrame.height,
        set_pivot_point() {}, set_scale(x, y) { this.scale_x = x; this.scale_y = y; }};
    const neighbor = {get_frame_rect: () => ({...neighborFrame}), get_compositor_private: () => actor,
        move_frame(_user, x, y) { nativeMoves.push({x, y}); },
        move_resize_frame(_user, x, y, width, height) {
            nativeRequests.push({x, y, width, height});
        }};
    app.records.set(neighbor, {floating: false, placing: false, traceUntil: 0, requestSequence: 0,
        backingRect: {...base[1]}});
    app.groups = new Map([['space', [h.w, neighbor]]]);
    app.key = () => 'space'; app.activeSpace = () => 0;
    app.isSpecialWindow = () => false; app.matchesAppRule = () => false;
    app.hideWindowActions = () => {}; app.captureCheckpoint = () => ({});
    let guideDestroyed = false;
    app.motionGuides = new Set([{destroy: () => { guideDestroyed = true; }}]);
    h.commit(base[0]); h.grab(true);
    app.grabBegin(h.w, 5);
    assert.equal(guideDestroyed, true);
    h.pointer(90, 80); h.advance(32);
    assert.equal(nativeRequests.length, 1);
    assert.equal(nativeRequests[0].x, base[1].x - 60);
    assert.deepEqual(nativeMoves, [{x: nativeRequests[0].x, y: nativeRequests[0].y}],
        'native neighbors move before resizing even during a grab');
    assert.equal(nativeRequests[0].width, base[1].width + 60);
    assert.equal(actor.scale_x * neighborFrame.width, nativeRequests[0].width,
        'preview fills the tile before the asynchronous client commits its new width');
    neighborFrame = {...nativeRequests[0]};
    app.updateLinkedResize();
    assert.equal(actor.scale_x, 1);
    h.advance(32);
    assert.equal(nativeRequests.length, 1, 'an unchanged target is not requested again');
    h.pointer(150, 80); h.advance(32); h.grab(false);
    app.tile = () => assert.fail('releasing a divider must not recalculate the layout');
    const place = app.place.bind(app);
    let restoredNeighbor = false;
    app.place = (w, rect, ...args) => {
        if (w === neighbor) {
            assert.equal(app.records.get(neighbor).backingRect, null,
                'returning to the original divider must request native placement again');
            restoredNeighbor = true;
        }
        return place(w, rect, ...args);
    };
    app.endLinkedResize();
    assert.equal(restoredNeighbor, true);
    assert.equal(app.records.get(neighbor).linkedResizePending, true);
    assert.equal(app.records.get(neighbor).linkedResizeEligible, true,
        'a neighbor touched by live resizing keeps the late-response fallback');
});

test('returning a resize divider to its start does not save a stale change', () => {
    const h = harness(), app = h.app;
    const otherActor = {get_width: () => 383, get_height: () => 576,
        set_pivot_point() {}, set_scale() {}};
    const other = {get_frame_rect: () => ({x: 405, y: 12, width: 383, height: 576}),
        get_compositor_private: () => otherActor};
    app.records.set(other, {floating: false});
    app.groups = new Map([['space-0', [h.w, other]]]);
    app.profiles = {}; app.history = [];
    app.key = () => 'space-0'; app.profileKey = () => 'profile-0';
    app.isSpecialWindow = () => false; app.matchesAppRule = () => false;
    app.hideWindowActions = () => {}; app.queueWindowActions = () => {};
    app.captureCheckpoint = () => ({}); app.tile = () => {};
    const base = app.slotRects(0, 2);
    other.get_frame_rect = () => ({...base[1]});
    h.commit(base[0]); h.grab(true);
    app.grabBegin(h.w, 5);
    h.pointer(190, 80); h.advance(32);
    h.pointer(150, 80); h.advance(32); h.grab(false);
    app.grabEnd();
    assert.equal(app.history.length, 0);
    assert.equal(app.profiles['profile-0'], undefined);
    assert.equal(otherActor.translation_x, 0);
});

test('releasing a blocked exterior border restores native geometry even without a layout change', () => {
    const h = harness(), app = h.app;
    app.groups = new Map([['space-0', [h.w]]]);
    app.profiles = {}; app.history = [];
    app.key = () => 'space-0'; app.profileKey = () => 'profile-0';
    app.isSpecialWindow = () => false; app.matchesAppRule = () => false;
    app.hideWindowActions = () => {}; app.queueWindowActions = () => {};
    app.captureCheckpoint = () => ({});
    const original = app.slotRects(0, 1)[0];
    h.commit(original); h.grab(true);
    app.grabBegin(h.w, 6);
    h.pointer(100, 80);
    h.commit({...original, x: original.x - 50, width: original.width + 50});
    h.advance(16);
    assert.equal(app.resizeGrab.updated, null);
    h.grab(false); app.endLinkedResize();
    assert.equal(h.record.linkedResizeEligible, true);
    assert.equal(h.requests.at(-1).width, original.width);
    assert.equal(h.requests.at(-1).x, original.x);
    assert.equal(h.actor.scale_x * h.frame().width, original.width);
    assert.equal(app.profiles['profile-0'], undefined, 'a blocked drag does not save false proportions');
});

test('a client rejecting a linked resize remains tiled with a visual fit', () => {
    const h = harness(); h.settleInitial();
    const target = {...h.slot, width: 300, height: 250};
    h.record.linkedResizePending = true;
    h.record.visualScale = 0.5;
    h.app.place(h.w, target);
    h.advance(8000);
    assert.equal(h.record.floating, false);
    assert.equal(h.record.linkedResizeScale, true);
    assert.equal(h.record.tileRect.width, target.width);
    assert.ok(h.actor.scale_x < 1);
});

test('release keeps the live linked fit until the native frame arrives', () => {
    for (const targetOf of [
        slot => ({...slot, x: slot.x + 80, width: 300, height: 250}),
        slot => ({...slot, x: slot.x + 80, width: 700, height: 450}),
    ]) {
        const h = harness(); h.settleInitial();
        const target = targetOf(h.slot);
        h.record.linkedResizePending = true;
        h.record.linkedResizeEligible = true;
        h.app.fitLinkedResize(h.w, h.actor, target);
        assert.equal(h.actor.scale_x * h.w.get_frame_rect().width, target.width);
        assert.equal(h.actor.scale_y * h.w.get_frame_rect().height, target.height);
        const visible = {scaleX: h.actor.scale_x, scaleY: h.actor.scale_y,
            x: h.actor.translation_x, y: h.actor.translation_y};
        h.app.place(h.w, target, false, false, false);
        assert.deepEqual({scaleX: h.actor.scale_x, scaleY: h.actor.scale_y,
            x: h.actor.translation_x, y: h.actor.translation_y}, visible);
        h.advance(100);
        assert.deepEqual({scaleX: h.actor.scale_x, scaleY: h.actor.scale_y,
            x: h.actor.translation_x, y: h.actor.translation_y}, visible,
        'asynchronous clients keep their live preview while placement settles');
        h.commit(target); h.advance(16);
        assert.equal(h.actor.scale_x, 1, 'native commits are fitted before the next rendered frame');
        assert.equal(h.actor.scale_y, 1);
        assert.equal(h.actor.translation_x, 0);
    }
});

test('a late resize response cannot float a previously linked neighbor', () => {
    const h = harness(); h.settleInitial();
    h.record.linkedResizeEligible = true;
    h.record.linkedResizePending = true;
    h.app.correctWindowScale(h.w);
    assert.equal(h.record.linkedResizePending, false,
        'a first accepted frame clears the short-lived pending flag');
    h.commit({...h.slot, width: h.slot.width + 100});
    h.advance(8000);
    assert.equal(h.record.floating, false);
    assert.equal(h.record.linkedResizeScale, true);
    assert.ok(h.actor.scale_x < 1);
});

test('dragging past the last available column never shrinks the visible grabbed tile', () => {
    const h = harness(), app = h.app;
    const others = Array.from({length: 3}, () => ({}));
    for (const w of others) app.records.set(w, {floating: false});
    app.groups = new Map([['space', [h.w, ...others]]]);
    app.profiles = {profile: {preset: '4x3', apps: []}};
    app.key = () => 'space'; app.profileKey = () => 'profile';
    app.isSpecialWindow = () => false; app.matchesAppRule = () => false;
    app.hideWindowActions = () => {}; app.captureCheckpoint = () => ({});
    const base = app.slotRects(0, 4), original = base[0];
    h.commit(original); h.grab(true);
    app.grabBegin(h.w, 5);
    h.pointer(1150, 80);
    h.commit({...original, width: original.width + 1000, height: original.height + 150});
    h.advance(16);
    const target = app.resizeGrab.updated[0];
    const firstVisibleWidth = h.frame().width * h.actor.scale_x;
    assert.equal(Math.round(firstVisibleWidth), target.width);
    h.pointer(1350, 80);
    h.commit({...original, width: original.width + 1200, height: original.height + 350});
    h.advance(16);
    assert.equal(app.resizeGrab.updated[0].width, target.width);
    assert.equal(Math.round(h.frame().width * h.actor.scale_x), target.width);
    assert.equal(Math.round(h.frame().height * h.actor.scale_y), target.height);
});

test('Arrange again clears only the focused space resize and keeps its preset', () => {
    const h = harness(), app = h.app;
    app.groups = new Map(); app.history = [];
    app.currentMonitor = () => 0;
    app.profileKey = (_monitor, space = 0) => `profile-${space}`;
    app.profiles = {
        'profile-0': {preset: '2x2', apps: ['test.desktop'], resize: {preset: '2x2', count: 4, offsets: []}},
        'profile-1': {preset: 'split', apps: [], resize: {preset: 'split', count: 2, offsets: []}},
    };
    let tiles = 0;
    app.tile = compact => { assert.equal(compact, true); tiles++; };
    app.arrangeAgain();
    assert.equal(tiles, 1);
    assert.equal(app.profiles['profile-0'].preset, '2x2');
    assert.equal(app.profiles['profile-0'].resize, undefined);
    assert.ok(app.profiles['profile-1'].resize);
    assert.ok(JSON.parse(app.history[0].profiles)['profile-0'].resize, 'Undo retains the prior proportions');
});

test('Arrange again without a change keeps Redo and adds no Undo step', () => {
    const h = harness(); h.settleInitial();
    const app = h.app, w = h.w;
    app.groups = new Map([['0:0:0', [w]]]); app.profiles = {'profile-0': {preset: 'full', apps: ['test.desktop'], pinned: []}};
    app.keyboardMonitor = () => 0;
    app.profileKey = () => 'profile-0';
    app.writeProfiles = () => {};
    const redo = {redo: true};
    app.history = []; app.redoHistory = [redo];
    let tiles = 0;
    app.tile = () => { tiles++; };
    app.arrangeAgain();
    assert.equal(tiles, 1);
    assert.equal(app.history.length, 0, 'an unchanged arrangement adds no Undo step');
    assert.deepEqual(app.redoHistory, [redo], 'Redo survives');
    app.tile = () => { app.groups.set('0:0:0', [null, w]); };
    app.arrangeAgain();
    assert.equal(app.history.length, 1, 'a changed arrangement is undoable');
    assert.deepEqual(Array.from(app.history[0].groups.get('0:0:0')), [w]);
    assert.equal(app.redoHistory.length, 0);
    app.redoHistory = [redo];
    app.tile = () => { app.records.get(w).tileRect = {x: 0, y: 0, width: 10, height: 10}; };
    app.arrangeAgain();
    assert.equal(app.history.length, 2, 'a moved tile is undoable');
});

test('a titlebar click leaves drag feedback hidden and does not retile', () => {
    const h = harness(); h.settleInitial(); h.grab(true);
    h.app.captureCheckpoint = () => ({});
    let borderHides = 0, actionHides = 0, tiles = 0, borders = 0;
    h.app.border = {hide() { borderHides++; }};
    h.app.hideWindowActions = () => actionHides++;
    h.app.hideDragGuides = () => {};
    h.app.preview = {hide() {}};
    h.app.previewLabel = {hide() {}};
    h.app.tile = () => tiles++;
    h.app.updateBorder = () => borders++;
    h.app.queueWindowActions = () => {};
    h.app.grabBegin(h.w, 1);
    h.pointer(157, 80); h.advance(64);
    assert.equal(h.app.drag.started, false);
    assert.equal(borderHides, 0);
    assert.equal(actionHides, 0);
    h.grab(false); h.app.grabEnd();
    assert.equal(tiles, 0);
    assert.equal(borders, 1);
});

test('drag feedback starts only after pointer movement crosses the threshold', () => {
    const h = harness(); h.settleInitial(); h.grab(true);
    h.app.captureCheckpoint = () => ({});
    let borderHides = 0, actionHides = 0;
    h.app.border = {hide() { borderHides++; }};
    h.app.hideWindowActions = () => actionHides++;
    h.app.hideDragGuides = () => {};
    h.app.preview = {hide() {}};
    h.app.previewLabel = {hide() {}};
    h.app.grabBegin(h.w, 1);
    h.pointer(159, 80); h.advance(32);
    assert.equal(h.app.drag.started, true);
    assert.equal(borderHides, 1);
    assert.equal(actionHides, 1);
});

test('always-floating applications never start tile drag feedback', () => {
    const h = harness(); h.settleInitial(); h.grab(true);
    h.app.appId = () => 'org.gnucash.GnuCash.desktop';
    h.app.settings.get_strv = key => key === 'excluded-apps' ? ['org.gnucash.GnuCash'] : [];
    h.app.grabBegin(h.w, 1);
    h.pointer(200, 140); h.advance(64);
    assert.equal(h.app.drag, null);
    assert.equal(h.timers.size, 0);
});

test('changing a tile invalidates a radius captured for its previous geometry', () => {
    const h = harness(); h.settleInitial();
    h.record.windowRadius = {top: 7, bottom: 7};
    h.record.radiusDirty = false;
    const generation = h.record.radiusGeneration;
    h.app.place(h.w, {...h.slot, width: h.slot.width - 100});
    assert.equal(h.record.radiusGeneration, generation + 1);
    assert.equal(h.record.radiusDirty, true);
});

test('dragging over a vacant pinned tile keeps its card and rejects the drop', () => {
    const h = harness(), app = h.app; h.settleInitial(); h.grab(true);
    h.shellMain.layoutManager.monitors[0] = {x: 0, y: 0, width: 800, height: 600};
    app.key = () => 'workspace'; app.profileKey = () => 'profile';
    app.groups = new Map([['workspace', [h.w, null]]]);
    app.profiles = {profile: {pinned: [null, 'reserved.desktop']}};
    app.windows = () => [h.w];
    app.area = () => ({x: 0, y: 0, width: 800, height: 600});
    app.options = () => ({preset: 'split', gap: 0, padding: 0});
    app.captureCheckpoint = () => ({});
    let clears = 0, placements = 0, previews = 0;
    app.pinnedPlaceholders = new Map([['0:1', {button: {destroy() { clears++; }}}]]);
    app.border = {hide() {}}; app.hideWindowActions = () => {};
    app.hideDragGuides = () => {};
    app.preview = {hide() {}, show() { previews++; }};
    app.previewLabel = {hide() {}};
    app.queueWindowActions = () => {};
    app.pushCheckpoint = () => assert.fail('reserved drop must not create undo history');
    app.place = (w, rect) => { assert.equal(w, h.w); assert.deepEqual(rect, h.record.tileRect); placements++; };
    const rects = geometry.layout(app.area(), 2, app.options());
    const target = rects[1];
    app.grabBegin(h.w, 1);
    h.pointer(target.x + target.width / 2, target.y + target.height / 2); h.advance(32);
    assert.equal(app.drag.blocked, true);
    assert.equal(app.drag.target, null);
    assert.equal(clears, 0);
    assert.equal(app.pinnedPlaceholders.size, 1);
    assert.equal(previews, 0);
    app.updatePinnedPlaceholders();
    assert.equal(app.pinnedPlaceholders.size, 1);
    app.updatePinnedPlaceholders = () => {};
    h.grab(false); app.grabEnd();
    assert.equal(placements, 1);
    assert.equal(app.groups.get('workspace')[1], null);
});

test('dragging over a maximized window shows no tile and keeps the hidden order', () => {
    const h = harness(), app = h.app; h.settleInitial(); h.grab(true);
    h.shellMain.layoutManager.monitors[0] = {x: 0, y: 0, width: 800, height: 600};
    const maximized = {get_maximize_flags: () => 3, fullscreen: false};
    const other = {get_maximize_flags: () => 0, fullscreen: false};
    app.records.set(maximized, {floating: false}); app.records.set(other, {floating: false});
    app.key = () => 'workspace'; app.profileKey = () => 'profile';
    app.groups = new Map([['workspace', [maximized, other, h.w]]]);
    app.profiles = {};
    app.windows = () => [maximized, other, h.w];
    app.area = () => ({x: 0, y: 0, width: 800, height: 600});
    app.options = () => ({preset: 'split', gap: 0, padding: 0});
    app.captureCheckpoint = () => ({});
    let previews = 0, labels = 0;
    app.border = {hide() {}}; app.hideWindowActions = () => {};
    app.preview = {hide() {}, show() { previews++; }};
    app.previewLabel = {hide() {}, show() { labels++; }, set_position() {}};
    app.showRect = () => previews++;
    app.queueWindowActions = () => {};
    app.tile = () => {};
    app.pushCheckpoint = () => assert.fail('a drop over a maximized window must not create undo history');
    const target = geometry.layout(app.area(), 3, app.options())[1];
    app.grabBegin(h.w, 1);
    h.pointer(target.x + target.width / 2, target.y + target.height / 2); h.advance(32);
    assert.equal(app.drag.target, null);
    assert.equal(previews, 0);
    assert.equal(labels, 0);
    h.grab(false); app.grabEnd();
    assert.deepEqual(app.groups.get('workspace'), [maximized, other, h.w]);
});

test('keyboard swap does not enter a vacant pinned tile', () => {
    const h = harness(), app = h.app;
    app.key = () => 'workspace'; app.profileKey = () => 'profile';
    app.groups = new Map([['workspace', [h.w, null]]]);
    app.profiles = {profile: {pinned: [null, 'reserved.desktop']}};
    app.area = () => ({x: 0, y: 0, width: 800, height: 600});
    app.options = () => ({preset: 'split', gap: 0, padding: 0});
    app.swapWindow = h.w; app.swapKey = 'workspace'; app.swapChanged = false;
    app.showSwapGuides = () => assert.fail('reserved slot must not show swap feedback');
    app.checkpoint = () => assert.fail('reserved slot must not create undo history');
    const rects = geometry.layout(app.area(), 2, app.options());
    const direction = rects[1].x > rects[0].x ? 'right' : 'down';
    app.swapDirection(direction);
    assert.deepEqual(app.groups.get('workspace'), [h.w, null]);
    assert.equal(app.swapChanged, false);
    app.profiles.profile.pinned[1] = null;
    let guides = 0, checkpoints = 0, tiles = 0;
    app.showSwapGuides = () => guides++;
    app.checkpoint = () => checkpoints++;
    app.tile = () => tiles++;
    app.swapDirection(direction);
    assert.deepEqual(app.groups.get('workspace'), [null, h.w]);
    assert.equal(guides, 1);
    assert.equal(checkpoints, 1);
    assert.equal(tiles, 1);
});

test('automatic reflow omits motion guides while explicit tiling keeps them', () => {
    const h = harness(), app = h.app, guides = [];
    app.groups = new Map(); app.profiles = {};
    app.windows = () => [h.w];
    app.key = () => '0:0:0'; app.profileKey = () => '0:0:0';
    app.options = () => ({preset: 'auto', gap: 0, padding: 0});
    app.area = () => ({x: 0, y: 0, width: 800, height: 600});
    app.place = (_w, _rect, _restoring, _force, motionGuides) => guides.push(motionGuides);
    app.updateBorder = () => {};
    Object.getPrototypeOf(app).schedule.call(app, true);
    h.advance(110);
    app.tile(true);
    assert.deepEqual(guides, [false, true]);
});

test('placement keeps automatic motion guides hidden without disabling explicit guides', () => {
    const h = harness(); h.settleInitial();
    let guides = 0;
    h.app.animatePlacement = () => guides++;
    h.app.place(h.w, {...h.slot, x: 120}, false, false, false);
    assert.equal(guides, 0);
    h.app.place(h.w, {...h.slot, x: 140});
    assert.equal(guides, 1);
});

test('excluded applications match desktop IDs, aliases, and WM_CLASS', () => {
    const h = harness();
    h.w.get_wm_class = () => 'LegacyEditor';
    h.app.appId = () => 'org.example.Editor.desktop';
    const cases = [
        ['org.example.Editor.desktop', 'desktop ID'],
        ['org.example.Editor', 'non-desktop alias'],
        ['legacyeditor.desktop', 'WM_CLASS alias'],
        ['LEGACYEDITOR', 'legacy WM_CLASS value'],
    ];
    for (const [value, label] of cases) {
        h.app.settings.get_strv = key => key === 'excluded-apps' ? [value] : [];
        assert.equal(h.app.windows(0).length, 0, label);
    }
    h.app.settings.get_strv = () => ['unrelated.desktop'];
    assert.equal(h.app.windows(0)[0], h.w);
});

test('scaled applications use the same identifier matching without changing saved rules', () => {
    const h = harness();
    h.w.get_wm_class = () => 'ONLYOFFICE';
    h.app.appId = () => 'org.example.Editor.desktop';
    const cases = ['ORG.EXAMPLE.EDITOR', 'onlyoffice.desktop', 'ONLYOFFICE'];
    for (const value of cases) {
        h.app.settings.get_strv = key => key === 'scaled-apps' ? [value] : [];
        assert.equal(h.app.scalesApp(h.w), true, value);
        assert.equal(h.app.settings.get_strv('scaled-apps')[0], value);
    }
    h.app.settings.get_strv = () => ['unrelated.desktop'];
    assert.equal(h.app.scalesApp(h.w), false);
});

test('closing a window whose actor is already disposed does not touch the actor', () => {
    const h = harness();
    h.app.schedule = () => {};
    h.actorSignal('destroy');
    h.actor.disconnect = () => { throw new Error('disposed actor accessed'); };
    h.notifyWindow('unmanaged');
    assert.equal(h.app.records.has(h.w), false);
});

test('closing a window leaves compaction to the close setting', () => {
    for (const compactClose of [false, true]) {
        const h = harness(), calls = [];
        h.app.schedule = compact => calls.push(compact);
        h.app.settings.get_boolean = key => key === 'compact-close' ? compactClose : false;
        // Mutter takes a closing window off its workspace before unmanaged.
        h.w.get_workspace = () => null;
        h.notifyWindow('workspace-changed');
        h.notifyWindow('unmanaged');
        assert.deepEqual(calls, [compactClose]);
        assert.equal(h.app.records.has(h.w), false);
    }
});

test('a window sent to another workspace joins its active Space', () => {
    const h = harness(), calls = [];
    h.app.schedule = compact => calls.push(compact);
    h.app.activeSpace = () => 2;
    h.record.space = 1; h.record.spaces = new Set([0, 1]);
    h.notifyWindow('workspace-changed');
    assert.equal(h.record.space, 2);
    assert.equal(h.record.spaces, null);
    assert.deepEqual(calls, [true]);
});

test('a parked window recalled from the dock joins the active Space', () => {
    const h = harness(), calls = [];
    h.app.schedule = compact => calls.push(compact);
    h.app.groups = new Map();
    h.app.activeSpace = () => 1;
    h.record.space = 0; h.record.parked = true; h.record.spaces = new Set([0, 2]);
    // The dock and Alt+Tab only unminimize the parked window.
    h.w.minimized = false;
    h.notifyWindow('notify::minimized');
    assert.equal(h.record.parked, false);
    assert.equal(h.record.space, 1);
    assert.ok(h.record.spaces.has(1));
    assert.equal(calls.length, 1);
});

test('closing a window with a live actor disconnects every actor handler once', () => {
    const h = harness();
    h.app.schedule = () => {};
    const disconnected = [];
    h.actor.disconnect = id => disconnected.push(id);
    const borderSignals = h.record.borderActorSignals.length;
    h.notifyWindow('unmanaged');
    // first-frame + border properties + destroy, plus effects-completed
    assert.equal(disconnected.length, borderSignals + 3);
    assert.equal(new Set(disconnected).size, disconnected.length);
    assert.equal(h.app.records.has(h.w), false);
});

test('window action style follows per-app position and color rules', () => {
    const h = harness();
    h.w.get_wm_class = () => 'xfreerdp';
    h.app.appId = () => 'window:42';
    const maps = {'window-action-positions': {xfreerdp: 'right', 'org.example.Editor': 'bottom'},
        'window-action-colors': {XFREERDP: '#112233'}};
    h.app.settings.get_value = key => ({deepUnpack: () => maps[key] ?? {}});
    assert.deepEqual(h.app.windowActionStyle(h.w), {position: 'right', color: '#112233'});
    h.w.get_wm_class = () => 'Editor';
    h.app.appId = () => 'org.example.Editor.desktop';
    assert.deepEqual(h.app.windowActionStyle(h.w), {position: 'bottom', color: null});
    h.app.settings.get_value = () => { throw new Error('missing key'); };
    assert.deepEqual(h.app.windowActionStyle(h.w), {position: 'left', color: null});
});

test('a window-backed app uses its verified desktop launch for application rules', () => {
    const environment = 'GIO_LAUNCHED_DESKTOP_FILE=/home/user/.local/share/applications/pdf4teachers.desktop\0' +
        'GIO_LAUNCHED_DESKTOP_FILE_PID=979491\0';
    const h = harness({launchEnvironment: environment,
        trackedApp: {is_window_backed: () => true, get_id: () => 'window:42'}});
    delete h.app.appId;
    h.w.get_wm_class = () => 'fr.clementgre.pdf4teachers.Main';
    h.w.get_pid = () => 0;
    assert.equal(h.app.appId(h.w), 'fr.clementgre.pdf4teachers.Main');
    h.w.get_pid = () => 979491;
    assert.equal(h.app.appId(h.w), 'pdf4teachers.desktop');
    assert.equal(h.app.windowApp(h.w).get_name(), 'PDF4Teachers');
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['pdf4teachers.desktop'] : [];
    assert.equal(h.app.scalesApp(h.w), true);
    h.app.settings.get_strv = key => key === 'excluded-apps' ? ['pdf4teachers.desktop'] : [];
    assert.equal(h.app.windows(0).length, 0);

    const mismatched = harness({launchEnvironment: environment.replace('PID=979491', 'PID=1'),
        trackedApp: {is_window_backed: () => true, get_id: () => 'window:43'}});
    delete mismatched.app.appId;
    mismatched.w.get_pid = () => 979491;
    mismatched.w.get_wm_class = () => 'fr.clementgre.pdf4teachers.Main';
    assert.equal(mismatched.app.appId(mismatched.w), 'fr.clementgre.pdf4teachers.Main');

    const recognized = harness({launchEnvironment: environment,
        trackedApp: {is_window_backed: () => false, get_id: () => 'other.desktop'}});
    delete recognized.app.appId;
    recognized.w.get_pid = () => 979491;
    assert.equal(recognized.app.appId(recognized.w), 'other.desktop');
});

test('a Wayland app ID resolves through a unique matching desktop executable', () => {
    const info = {get_id: () => 'hermes.desktop',
        get_executable: () => '/home/user/.venv/bin/hermes',
        app: {get_name: () => 'Hermes'}};
    const h = harness({launchPid: 2895620,
        launchEnvironment: 'GIO_LAUNCHED_DESKTOP_FILE=/usr/share/applications/kitty.desktop\0' +
            'GIO_LAUNCHED_DESKTOP_FILE_PID=2733261\0',
        executablePath: '/home/user/apps/Hermes', installedApps: [info],
        trackedApp: {is_window_backed: () => true, get_id: () => 'window:51'}});
    delete h.app.appId;
    h.w.get_pid = () => 2895620;
    h.w.get_wm_class = () => 'com.nousresearch.hermes';
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['hermes.desktop'] : [];
    assert.equal(h.app.appId(h.w), 'hermes.desktop');
    assert.equal(h.app.windowApp(h.w).get_name(), 'Hermes');
    assert.equal(h.app.scalesApp(h.w), true);

    const ambiguous = harness({launchPid: 2895620, executablePath: '/home/user/apps/Hermes',
        installedApps: [info, {get_id: () => 'another.desktop', get_executable: () => 'hermes'}],
        trackedApp: {is_window_backed: () => true, get_id: () => 'window:52'}});
    delete ambiguous.app.appId;
    ambiguous.w.get_pid = () => 2895620;
    ambiguous.w.get_wm_class = () => 'com.nousresearch.hermes';
    assert.equal(ambiguous.app.appId(ambiguous.w), 'com.nousresearch.hermes');
});

test('applying multiple Studio contexts creates one undo checkpoint and preserves every profile', () => {
    const h = harness(), app = h.app;
    let monitor = 0, tileCalls = 0;
    const first = h.w, second = {...h.w, id: 'second.desktop', minimized: true};
    first.id = 'first.desktop';
    first.get_monitor = () => monitor;
    first.move_to_monitor = value => { monitor = value; };
    first.minimize = () => { first.minimized = true; };
    first.unminimize = () => { first.minimized = false; };
    second.get_monitor = () => 0;
    second.move_to_monitor = () => {};
    second.minimize = () => { second.minimized = true; };
    second.unminimize = () => { second.minimized = false; };
    app.appId = w => w.id;
    app.records = new Map([[first, {original: null, floating: false, space: 0, parked: false, monitor: 0}],
        [second, {original: null, floating: false, space: 1, parked: true, monitor: 0}]]);
    app.groups = new Map([['0:0:0', [first]], ['0:0:1', [second]]]);
    app.history = []; app.profiles = {};
    app.deletedLayouts = [{layout: {id: 'old', name: 'Old layout'}, index: 0}];
    app.snapshot = () => ({});
    app.restore = () => {};
    app.workspaceIndex = () => 0;
    app.key = (display, space) => `0:${display}:${space}`;
    app.profileKey = (display, space) => `${display}:${space}`;
    app.activeSpace = () => 0;
    app.switchSpace = () => {};
    app.tile = () => { tileCalls++; };
    app.updatePanelStatus = () => {};
    app.notifyStatus = () => {};
    app.settings.set_string = () => {};

    app.applyProfiles([
        {monitor: 0, space: 0, preset: 'split', windows: [second], pinned: ['second.desktop']},
        {monitor: 0, space: 1, preset: 'full', windows: [first], pinned: []},
    ], {monitor: 0, space: 0});
    assert.equal(app.history.length, 1);
    assert.equal(app.deletedLayouts.length, 0, 'Apply retires an obsolete Undo delete');
    assert.equal(tileCalls, 1);
    assert.equal(app.groups.get('0:0:0')[0], second);
    assert.equal(app.groups.get('0:0:1')[0], first);
    assert.equal(app.profiles['0:0'].pinned[0], 'second.desktop');
    assert.equal(app.profiles['0:1'].preset, 'full');
    assert.equal(app.records.get(first).parked, true);
    assert.equal(app.records.get(second).parked, false);

    app.undo();
    assert.equal(app.history.length, 0);
    assert.equal(app.groups.get('0:0:0')[0], first);
    assert.equal(app.groups.get('0:0:1')[0], second);
    assert.equal(Object.keys(app.profiles).length, 0);
});

test('a profile arranged from many or unidentified windows remains exportable', () => {
    const h = harness(), app = h.app;
    const make = id => ({...h.w, id, get_monitor: () => 0, move_to_monitor() {}, minimize() {}, unminimize() {}});
    const many = Array.from({length: 31}, (_, i) => make(`app${i}.desktop`));
    const unnamed = [make(''), make('editor.desktop')];
    app.appId = w => w.id;
    app.records = new Map([...many, ...unnamed].map(w => [w, {original: null, floating: false, space: 0, parked: false, monitor: 0}]));
    app.groups = new Map();
    app.history = []; app.profiles = {};
    Object.assign(app, {snapshot: () => ({}), restore() {}, workspaceIndex: () => 0, activeSpace: () => 0,
        key: (display, space) => `0:${display}:${space}`, profileKey: (display, space) => `0:DP-1:${space}`,
        switchSpace() {}, tile() {}, updatePanelStatus() {}, notifyStatus() {}});
    app.settings.set_string = () => {};
    app.applyProfiles([{monitor: 0, space: 0, preset: 'auto', windows: many, pinned: []},
        {monitor: 0, space: 1, preset: 'split', windows: unnamed, pinned: []}], {monitor: 0, space: 0});
    assert.equal(app.profiles['0:DP-1:0'].apps.length, 31);
    assert.deepEqual(app.profiles['0:DP-1:1'].apps, [null, 'editor.desktop']);
});

test('a custom space with more windows than tiles can be applied and saved', () => {
    const h = harness(), app = h.app;
    const make = id => ({...h.w, id, get_monitor: () => 0, move_to_monitor() {}, minimize() {}, unminimize() {}});
    const quad = [{x: 0, y: 0, width: .5, height: .5}, {x: .5, y: 0, width: .5, height: .5},
        {x: 0, y: .5, width: .5, height: .5}, {x: .5, y: .5, width: .5, height: .5}];
    const five = Array.from({length: 5}, (_, i) => make(`app${i}.desktop`));
    app.appId = w => w.id;
    app.records = new Map(five.map(w => [w, {original: null, floating: false, space: 0, parked: false, monitor: 0}]));
    app.groups = new Map([['0:0:0', [...five]]]);
    app.history = []; app.profiles = {}; app.savedLayouts = []; app.deletedLayouts = [];
    let tiled = 0;
    Object.assign(app, {snapshot: () => ({}), restore() {}, workspaceIndex: () => 0, activeSpace: () => 0,
        key: (display, space) => `0:${display}:${space}`, profileKey: (display, space) => `0:DP-1:${space}`,
        switchSpace() {}, tile() { tiled++; }, updatePanelStatus() {}, notifyStatus() {}});
    app.settings.set_string = () => {};
    // Studio sends every window of the space, fallback windows included.
    const order = [five[1], five[0], ...five.slice(2)];
    assert.notEqual(app.applyProfiles([{monitor: 0, space: 0, preset: 'custom', windows: order,
        pinned: [null, null, null, null], tiles: quad}], {monitor: 0, space: 0}), false);
    assert.equal(tiled, 1);
    assert.equal(app.history.length, 1);
    assert.deepEqual(app.groups.get('0:0:0'), order);
    assert.equal(app.profiles['0:DP-1:0'].preset, 'custom');
    assert.equal(app.applyProfiles([{monitor: 0, space: 0, preset: 'custom', windows: order,
        pinned: [], tiles: [{x: 0, y: 0, width: .5, height: 1}]}]), false, 'invalid tiles are still refused');

    // The space shows the Auto grid of its five windows: that is what is saved.
    const id = app.saveLayout('Quad work', 'custom', order, [null, 'app0.desktop', null, null, 'app4.desktop'], null, quad);
    assert.equal(id, 'saved-layout-id');
    assert.deepEqual(Array.from(app.savedLayouts[0].apps),
        ['app1.desktop', 'app0.desktop', 'app2.desktop', 'app3.desktop', 'app4.desktop']);
    assert.deepEqual(Array.from(app.savedLayouts[0].pinned), [null, 'app0.desktop', null, null, 'app4.desktop']);
    assert.equal(app.savedLayouts[0].preset, 'auto');
    assert.equal(app.savedLayouts[0].slotCount, 5);
    assert.equal(app.savedLayouts[0].tiles, undefined);
    assert.ok(validSavedLayout(app.savedLayouts[0]));
    assert.equal(app.saveLayout('Grid', '2x2', order, []), 'saved-layout-id', 'a fixed preset saves the shown grid too');
    assert.equal(app.savedLayouts[1].preset, 'auto');
    assert.equal(app.savedLayouts[1].slotCount, 5);
    // Empty tiles past the last window are not windows beyond the tiles.
    assert.equal(app.saveLayout('Quad fits', 'custom', [...order.slice(0, 3), null, null, null], [], null, quad), 'saved-layout-id');
    assert.equal(app.savedLayouts[2].preset, 'custom');
    assert.equal(app.savedLayouts[2].slotCount, 4);
    assert.equal(app.savedLayouts[2].tiles.length, 4);
    assert.equal(app.saveLayout('No tiles', 'custom', order, [], null, [{x: 0, y: 0, width: .5, height: 1}]), false,
        'invalid tiles are not saved as Auto');
    const crowd = Array.from({length: 31}, (_, i) => make(`crowd${i}.desktop`));
    assert.equal(app.saveLayout('Crowd', 'custom', crowd, [], null, quad), false, 'the shown grid holds at most 30 windows too');
    const many = Array.from({length: 31}, (_, i) => make(`many${i}.desktop`));
    assert.equal(app.saveLayout('Everything', 'auto', many, []), false, 'Auto still holds at most 30 windows');
});

test('global redo restores all Studio contexts and a new manual checkpoint clears redo', () => {
    const {app, w} = harness();
    app.running = true; app.history = []; app.redoHistory = [];
    app.groups = new Map([['a', [w]]]); app.spaces = new Map(); app.profiles = {a: {preset: 'full'}};
    app.snapshot = () => ({}); app.restore = () => {}; app.updateMenuSensitivity = () => {}; app.publishPreviewState = () => {};
    app.checkpoint();
    app.profiles = {a: {preset: 'custom', tiles: [{x: 0, y: 0, width: 1, height: 1}], resize: [0.6]},
        b: {preset: 'master', pinned: ['test.desktop']}};
    app.records.get(w).spaces = new Set([0, 1]);
    app.records.get(w).floating = true;
    app.groups = new Map([['a', [null]], ['b', [w]]]);
    app.undo();
    assert.equal(app.profiles.a.preset, 'full');
    assert.equal(app.redoHistory.length, 1);
    app.redo();
    assert.equal(app.profiles.a.preset, 'custom');
    assert.equal(app.profiles.a.resize[0], 0.6);
    assert.equal(app.profiles.b.pinned[0], 'test.desktop');
    assert.equal(app.groups.get('b')[0], w);
    assert.equal(app.records.get(w).spaces.has(1), true);
    assert.equal(app.records.get(w).floating, true);
    app.undo(); app.redo(); app.undo();
    app.checkpoint();
    assert.equal(app.redoHistory.length, 0);
    const before = JSON.stringify(app.profiles);
    app.redo(); assert.equal(JSON.stringify(app.profiles), before);
});

test('global history is bounded and skips windows closed between undo and redo', () => {
    const {app, w} = harness();
    app.running = true; app.history = []; app.redoHistory = [];
    app.groups = new Map([['a', [w]]]); app.spaces = new Map(); app.profiles = {};
    const restored = [];
    app.snapshot = () => ({}); app.updateMenuSensitivity = () => {}; app.publishPreviewState = () => {};
    // Restoring a closed MetaWindow crashes GNOME Shell, so a closed window is never restored.
    app.restore = win => { assert.ok(app.records.has(win), 'a closed window is never restored'); restored.push(win); };
    for (let i = 0; i < 12; i++) { app.checkpoint(); app.profiles = {step: i}; }
    assert.equal(app.history.length, 10);
    for (let i = 0; i < 10; i++) app.undo();
    assert.equal(app.redoHistory.length, 10);
    assert.equal(app.profiles.step, 1);
    assert.equal(restored.length, 10, 'undo restores the open window');
    app.records.delete(w);
    for (let i = 0; i < 10; i++) app.redo();
    assert.equal(restored.length, 10, 'redo skips the closed window');
    assert.equal(app.profiles.step, 11);
    assert.equal(app.groups.get('a')[0], null);
    assert.equal(app.history.length, 10);
    app.undo();
    const redo = app.redoHistory.length;
    app.running = false; app.redo();
    assert.equal(app.redoHistory.length, redo, 'paused redo does not consume history');
});

test('undo cancels a pending destination and redo reuses its arriving window without relaunching', () => {
    const h = sharingHarness(), {app, w, launches} = h, arrive = opensLater(h);
    app.history = []; app.redoHistory = [];
    app.pendingLayoutApps = new Map(); app.snapshot = () => ({}); app.restore = () => {};
    app.updatePinnedPlaceholders = () => {}; app.updateMenuSensitivity = () => {};
    app.applyProfiles([{monitor: 0, space: 1, preset: 'master', windows: [null, null, null],
        apps: [null, null, 'test.desktop'], pinned: [], preserveSlots: true}]);
    assert.equal(app.pendingLayoutApps.size, 1);
    app.undo(); assert.equal(app.pendingLayoutApps.size, 0);
    app.eligible = () => true; app.schedule = () => {};
    arrive();
    app.redo();
    assert.equal(app.groups.get('0:0:1')[2], w);
    assert.equal(app.windowInSpace(w, 1), true);
    assert.equal(app.pendingLayoutApps.size, 0);
    assert.equal(launches.length, 1);
});

test('a saved app slot returns after close without undoing a live manual swap', () => {
    const h = harness(), app = h.app;
    const window = id => ({id, get_maximize_flags: () => 0});
    const pinned = window('editor.desktop'), other = window('browser.desktop'), reopened = window('editor.desktop');
    let live = [pinned, other];
    app.appId = w => w.id;
    app.windows = () => live;
    app.key = () => '0:0:0';
    app.profileKey = () => '0:0:0';
    app.profiles = {'0:0:0': {preset: 'split', apps: ['editor.desktop', 'browser.desktop'],
        pinned: ['editor.desktop']}};
    app.groups = new Map([['0:0:0', [other, pinned]]]);
    app.options = () => ({preset: 'split'});
    app.area = () => ({x: 0, y: 0, width: 800, height: 600});
    app.place = () => {};
    app.updateBorder = () => {};
    app.records = new Map([[pinned, {original: {}}], [other, {original: {}}], [reopened, {original: {}}]]);
    app.tile(true);
    assert.equal(app.groups.get('0:0:0')[0], other, 'manual swap remains visible');
    assert.equal(app.groups.get('0:0:0')[1], pinned);
    live = [other];
    app.tile(true);
    assert.equal(app.groups.get('0:0:0')[0], null, 'saved slot remains vacant after close');
    assert.equal(app.groups.get('0:0:0')[1], other);
    live = [other, reopened];
    app.tile(true);
    assert.equal(app.groups.get('0:0:0')[0], reopened, 'reopened app returns to its saved slot');
    assert.equal(app.groups.get('0:0:0')[1], other);
});

test('explicit saved-layout restore launches a missing app once and claims its window', () => {
    const h = sharingHarness(), app = h.app, arrive = opensLater(h);
    app.savedLayouts = [{id: 'pair', name: 'Pair', preset: 'split', slotCount: 2,
        pinned: ['test.desktop', null]}];
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    app.savedLayoutPlan = () => ({slots: [null, null], missing: ['test.desktop'], extras: []});
    let applied = 0, scheduled = 0;
    const applyProfiles = app.applyProfiles.bind(app);
    app.applyProfiles = (...args) => { applied++; return applyProfiles(...args); };
    app.eligible = () => true;
    app.schedule = () => { scheduled++; };
    assert.equal(app.restoreSavedLayout('pair', 0, 0), true);
    assert.equal(app.restoreSavedLayout('pair', 0, 0), true);
    assert.equal(applied, 2, 'each explicit restore applies its template');
    assert.deepEqual(h.launches, ['test.desktop'], 'an in-flight app is not launched twice');
    arrive();
    assert.equal(app.claimLayoutWindow(h.w), true);
    assert.equal(app.pendingLayoutApps.size, 0);
    assert.equal(h.record.space, 0);
    assert.equal(scheduled, 1);
});

test('saved layouts keep app placement separate from explicit pins and read legacy templates', () => {
    const h = harness(), app = h.app;
    const other = {id: 'other.desktop'};
    app.appId = w => w === h.w ? 'test.desktop' : w.id;
    app.savedLayouts = [];
    app.deletedLayouts = [];
    let stored;
    app.settings.set_string = (key, value) => { stored = JSON.parse(value); };
    app.layoutCandidates = () => [h.w, other];
    const id = app.saveLayout('Pair', 'split', [h.w, other], ['test.desktop', null]);
    assert.equal(id, 'saved-layout-id');
    const saved = app.savedLayouts[0];
    assert.deepEqual(Array.from(saved.apps), ['test.desktop', 'other.desktop']);
    assert.deepEqual(Array.from(saved.pinned), ['test.desktop', null]);
    assert.deepEqual(Array.from(stored[0].pinned), ['test.desktop', null]);
    app.settings.get_string = () => JSON.stringify(stored);
    app.loadSavedLayouts();
    assert.deepEqual(Array.from(app.savedLayouts[0].pinned), ['test.desktop', null]);
    const plan = app.savedLayoutPlan(saved, 0, 0);
    assert.deepEqual(Array.from(plan.slots), [h.w, other]);
    assert.deepEqual(Array.from(plan.missing), []);
    app.layoutCandidates = () => [h.w];
    assert.deepEqual(Array.from(app.savedLayoutPlan(saved, 0, 0).missing), ['other.desktop']);
    const legacy = {slotCount: 2, pinned: ['test.desktop', 'other.desktop']};
    app.layoutCandidates = () => [h.w, other];
    assert.deepEqual(Array.from(app.savedLayoutPlan(legacy, 0, 0).slots), [h.w, other]);
});

test('a blank fixed-preset layout saves app IDs and pins without changing the current arrangement', () => {
    const h = harness(), app = h.app;
    app.savedLayouts = []; app.deletedLayouts = [];
    let stored;
    app.settings.set_string = (_key, value) => { stored = JSON.parse(value); };
    const before = h.frame();
    const apps = ['test.desktop', null, 'other.desktop', null];
    const pins = [null, null, 'other.desktop', null];
    assert.equal(app.saveNewLayout('Blank four', '2x2', apps, pins), 'saved-layout-id');
    assert.deepEqual(Array.from(stored[0].apps), apps);
    assert.deepEqual(Array.from(stored[0].pinned), pins);
    assert.deepEqual(h.frame(), before);
    app.settings.get_string = () => JSON.stringify(stored);
    app.loadSavedLayouts();
    assert.deepEqual(Array.from(app.savedLayouts[0].apps), apps);
    assert.equal(app.saveNewLayout('Auto', 'auto', apps, pins), false);
    assert.equal(app.saveNewLayout('Duplicate', '2x2',
        ['test.desktop', 'test.desktop', null, null], ['test.desktop', 'test.desktop', null, null]), 'saved-layout-id');
    assert.deepEqual(Array.from(stored.at(-1).apps), ['test.desktop', 'test.desktop', null, null],
        'the same app may fill and pin several tiles');
    assert.equal(app.saveNewLayout('Invalid pin', '2x2', apps,
        ['other.desktop', null, null, null]), false);
});

test('editing a saved Auto layout preserves its slot count and saves changed apps and pins', () => {
    const h = harness(), app = h.app;
    app.savedLayouts = [{id: 'auto-edit', name: 'Auto saved', preset: 'auto', slotCount: 3,
        apps: ['test.desktop', 'test.desktop', null], pinned: [null, null, null]}];
    app.deletedLayouts = [];
    let stored;
    app.settings.set_string = (_key, value) => { stored = JSON.parse(value); };
    const before = h.frame();
    assert.equal(app.saveNewLayout('Auto saved', 'auto',
        ['other.desktop', 'legacy-app-id', null], ['other.desktop', null, null], 'auto-edit'), 'auto-edit');
    assert.equal(stored[0].preset, 'auto');
    assert.equal(stored[0].slotCount, 3);
    assert.deepEqual(Array.from(stored[0].apps), ['other.desktop', 'legacy-app-id', null]);
    assert.deepEqual(Array.from(stored[0].pinned), ['other.desktop', null, null]);
    assert.deepEqual(h.frame(), before);
});

test('replacing a saved layout requires its ID and preserves its position', () => {
    const h = harness(), app = h.app;
    app.savedLayouts = [
        {id: 'first', name: 'Work', preset: 'split', slotCount: 2,
            apps: ['old.desktop', null], pinned: [null, null]},
        {id: 'second', name: 'Other', preset: 'full', slotCount: 1,
            apps: [null], pinned: [null]},
    ];
    app.deletedLayouts = [];
    let stored;
    app.settings.set_string = (_key, value) => { stored = JSON.parse(value); };
    assert.equal(app.saveNewLayout('work', '2x2', ['test.desktop', null, null, null],
        [null, null, null, null]), false);
    assert.equal(app.saveNewLayout('work', '2x2', ['test.desktop', null, null, null],
        [null, null, null, null], 'second'), false);
    assert.equal(app.saveNewLayout('work', '2x2', ['test.desktop', null, null, null],
        [null, null, null, null], 'first'), 'first');
    assert.deepEqual(app.savedLayouts.map(item => item.id), ['first', 'second']);
    assert.equal(stored[0].name, 'work');
    assert.equal(stored[0].preset, '2x2');
    assert.deepEqual(Array.from(stored[0].apps), ['test.desktop', null, null, null]);
    assert.equal(app.saveLayout('Other', 'full', [h.w], [], 'second'), 'second');
    assert.deepEqual(app.savedLayouts.map(item => item.id), ['first', 'second']);
});

test('renaming a saved layout changes only its name and persists it', () => {
    const h = harness(), app = h.app;
    app.savedLayouts = [
        {id: 'first', name: 'Work', preset: 'split', slotCount: 2,
            apps: ['test.desktop', null], pinned: ['test.desktop', null]},
        {id: 'second', name: 'Other', preset: 'full', slotCount: 1,
            apps: [null], pinned: [null]},
    ];
    const before = JSON.parse(JSON.stringify(app.savedLayouts));
    const frame = h.frame();
    let writes = 0, stored;
    app.settings.set_string = (key, value) => {
        assert.equal(key, 'saved-layouts');
        writes++;
        stored = JSON.parse(value);
    };
    assert.equal(app.renameSavedLayout('missing', 'New'), false);
    assert.equal(app.renameSavedLayout('first', '  '), false);
    assert.equal(app.renameSavedLayout('first', 'other'), false);
    assert.equal(writes, 0);
    assert.equal(app.renameSavedLayout('first', 'Renamed work'), true);
    assert.equal(writes, 1);
    assert.deepEqual(stored, [{...before[0], name: 'Renamed work'}, before[1]]);
    assert.deepEqual(h.frame(), frame);
    assert.equal(app.renameSavedLayout('first', 'Renamed work'), true);
    assert.equal(writes, 1);
});

test('deleting a saved layout and undoing it persist each step', () => {
    const {app} = harness();
    app.savedLayouts = [
        {id: 'first', name: 'Work', preset: 'split', slotCount: 2, apps: [null, null], pinned: [null, null]},
        {id: 'second', name: 'Other', preset: 'full', slotCount: 1, apps: [null], pinned: [null]},
    ];
    app.deletedLayouts = [];
    const writes = [];
    app.settings.set_string = (key, value) => writes.push([key, JSON.parse(value).map(item => item.id)]);
    assert.equal(app.deleteSavedLayout('first'), true);
    assert.deepEqual(writes, [['saved-layouts', ['second']]]);
    assert.equal(app.undoDeletedSavedLayout()?.id, 'first');
    assert.deepEqual(writes, [['saved-layouts', ['second']], ['saved-layouts', ['first', 'second']]]);
});

test('undoing a delete keeps a long restored name within the saved layout limit', () => {
    const {app} = harness(), prefs = preferencesStore(app);
    const long = 'Daily development workspace with browser and docs';
    app.updateMenuSensitivity = () => {};
    prefs.store['saved-layouts'] = JSON.stringify(['a', 'b', 'c'].map(key => ({id: key,
        name: key === 'a' ? long : key.toUpperCase(), preset: 'full', slotCount: 1, apps: [null], pinned: [null]})));
    app.loadSavedLayouts(); app.deletedLayouts = [];
    // Each round deletes the layout named `long`, gives that name to another one
    // and undoes the delete, so the restored name needs a larger suffix each time.
    for (const [round, [victim, other]] of [['a', 'b'], ['b', 'c'], ['c', 'a'], ['a', 'b']].entries()) {
        assert.equal(app.deleteSavedLayout(victim), true);
        assert.equal(app.renameSavedLayout(other, long), true);
        const restored = app.undoDeletedSavedLayout();
        assert.ok(restored.name.length <= 60, `round ${round}: ${restored.name}`);
        assert.equal(app.savedLayouts.length, 3, `round ${round}: restored layout kept after reload`);
        const stored = JSON.parse(prefs.store['saved-layouts']);
        assert.equal(stored.length, 3);
        assert.ok(stored.every(validSavedLayout), `round ${round}: stored layouts stay valid`);
    }
});

test('quick presets recover windows hidden by a saved layout without reviving manual minimization', () => {
    const h = harness(), app = h.app;
    app.key = () => 'workspace'; app.profileKey = () => 'profile';
    app.groups = new Map();
    app.profiles = {[app.profileKey(0, 0)]: {preset: 'full', pinned: []}};
    app.groups.set(app.key(0, 0), [null]);
    h.w.minimized = true;
    h.record.restoreParked = true;
    assert.deepEqual(Array.from(app.quickPresetPlan(0, 0, 'auto').windows), [h.w]);
    h.record.restoreParked = false;
    assert.deepEqual(Array.from(app.quickPresetPlan(0, 0, 'auto').windows), []);
    h.w.minimized = false;
    assert.equal(app.quickPresetPlan(0, 0, 'full').windows[0], h.w);
});

test('a saved layout is active only while its slots and pins still match', () => {
    const h = harness(), app = h.app;
    app.key = () => 'workspace'; app.profileKey = () => 'profile';
    app.groups = new Map();
    app.profiles = {[app.profileKey(0, 0)]: {preset: 'full', pinned: [null]}};
    app.groups.set(app.key(0, 0), [h.w]);
    const saved = {preset: 'full', slotCount: 1, apps: ['test.desktop'], pinned: [null]};
    assert.equal(app.savedLayoutActive(saved, 0, 0), true);
    app.groups.set(app.key(0, 0), [null]);
    assert.equal(app.savedLayoutActive(saved, 0, 0), false);
    app.groups.set(app.key(0, 0), [h.w]);
    app.profiles[app.profileKey(0, 0)].pinned = ['test.desktop'];
    assert.equal(app.savedLayoutActive(saved, 0, 0), false);
});

test('disable tolerates enable failing before settings are acquired', () => {
    const {app} = harness();
    delete app.settings;
    app.getSettings = () => { throw new Error('schema unavailable'); };
    assert.throws(() => app.enable(), /schema unavailable/);
    assert.doesNotThrow(() => app.disable());
});

test('closed pinned cards use the window grid despite trailing unpinned profile entries', () => {
    const h = harness(), app = h.app;
    h.shellMain.overview = {visible: false};
    app.spaceTransitions = new Set();
    app.key = () => 'workspace'; app.profileKey = () => 'profile'; app.activeSpace = () => 0;
    app.windows = () => [h.w];
    const pinned = Array.from({length: 16}, (_, i) => i < 15 ? `app-${i}.desktop` : null);
    app.profiles = {profile: {preset: 'auto', pinned}};
    app.pinnedSlotState = () => ({window: null, state: 'CLOSED'});
    const button = {
        set_size(width, height) { this.width = width; this.height = height; },
        set_position(x, y) { this.x = x; this.y = y; },
        set_style() {}, add_style_class_name() {}, remove_style_class_name() {},
        destroy() { assert.fail('the closed card should be reused'); },
    };
    app.pinnedPlaceholders = new Map([['0:8', {id: pinned[8], window: null, state: 'CLOSED',
        button, title: {set_width() {}}}]]);
    app.stackPinnedPlaceholders = () => {};
    const windows = pinned.slice(0, 15).map((id, i) => i === 8 ? null : {id}).filter(Boolean);
    const slots = geometry.reserveAppSlots(windows, pinned, w => w.id);
    assert.equal(slots.length, 15);
    app.groups = new Map([['workspace', slots]]);
    app.windows = () => app.groups.get('workspace').filter(Boolean);
    for (const [preset, count] of [['auto', 15], ['4x4', 15], ['auto', 15], ['4x3', 12], ['auto', 15]]) {
        app.profiles.profile.preset = preset;
        app.profiles.profile.pinned = pinned.map((id, i) => i < count ? id : null);
        app.groups.set('workspace', slots.slice(0, count));
        const tile = app.slotRects(0, count)[8];
        app.updatePinnedPlaceholders();
        assert.equal(button.x, tile.x + 7, `${preset}: the card belongs in tile 9`);
        assert.equal(button.y, tile.y + 7);
        assert.equal(button.width, tile.width - 14);
        assert.equal(button.height, tile.height - 14);
    }
});

test('a window restored maximized keeps the empty slots and the cards under it', () => {
    const h = harness(), app = h.app;
    app.schedule = () => {};
    app.spaceTransitions = new Set();
    app.key = () => 'workspace'; app.profileKey = () => 'profile'; app.activeSpace = () => 0;
    const other = {get_maximize_flags: () => 0, fullscreen: false};
    app.records.set(other, {});
    const pinned = [null, 'app-1.desktop', null];
    app.profiles = {profile: {preset: 'auto', pinned}};
    app.pinnedSlotState = () => ({window: null, state: 'CLOSED'});
    app.groups = new Map([['workspace', [other, null, h.w]]]);
    h.w.minimized = true;
    h.notifyWindow('notify::minimized');
    // The window comes back maximized, so the retile that would rebuild the grid is deferred.
    h.w.minimized = false; h.w.flags = 3;
    app.windows = () => [other, h.w];
    h.notifyWindow('notify::minimized');
    assert.deepEqual([...app.groups.get('workspace')], [other, null, h.w]);
    const button = {
        set_size() {}, set_position() {}, set_style() {}, add_style_class_name() {}, remove_style_class_name() {},
        destroy() { assert.fail('the card must survive the window restored maximized'); },
    };
    app.pinnedPlaceholders = new Map([['0:1', {id: pinned[1], window: null, state: 'CLOSED',
        button, title: {set_width() {}}}]]);
    app.stackPinnedPlaceholders = () => {};
    app.updatePinnedPlaceholders();
    assert.equal(app.pinnedPlaceholders.get('0:1')?.button, button);
});

test('a pinned window minimized or closed under a maximized one shows its card at once', () => {
    for (const state of ['MINIMIZED', 'CLOSED']) {
        const h = harness(), app = h.app;
        h.shellMain.overview = {visible: false};
        app.spaceTransitions = new Set();
        app.key = () => 'workspace'; app.profileKey = () => 'profile'; app.activeSpace = () => 0;
        const maximized = {get_maximize_flags: () => 3, fullscreen: false};
        app.records.set(maximized, {});
        const pinned = [null, 'app-1.desktop'];
        app.profiles = {profile: {preset: 'auto', pinned}};
        app.pinnedSlotState = () => ({window: state === 'MINIMIZED' ? h.w : null, state});
        // The retile is deferred by the maximized window, so the group still holds the pinned window.
        app.groups = new Map([['workspace', [maximized, h.w]]]);
        app.windows = () => [maximized];
        app.schedule = () => {};
        const button = {
            set_size() {}, set_position() {}, set_style() {}, add_style_class_name() {}, remove_style_class_name() {},
            destroy() { assert.fail(`${state}: the card must stay while the retile is deferred`); },
        };
        app.pinnedPlaceholders = new Map([['0:1', {id: pinned[1], window: state === 'MINIMIZED' ? h.w : null,
            state, button, title: {set_width() {}}}]]);
        app.stackPinnedPlaceholders = () => {};
        const updates = [];
        const update = app.updatePinnedPlaceholders.bind(app);
        app.updatePinnedPlaceholders = () => { updates.push(state); update(); };
        if (state === 'MINIMIZED') { h.w.minimized = true; h.notifyWindow('notify::minimized'); }
        else { app.records.delete(h.w); h.notifyWindow('unmanaged'); }
        assert.equal(updates.length, 1, `${state}: cards update without waiting for the retile`);
        assert.equal(app.pinnedPlaceholders.get('0:1')?.button, button, state);
    }
});

test('reserved slot cards stay under a maximized window instead of popping in after it', () => {
    const h = harness(), app = h.app;
    h.shellMain.overview = {visible: false};
    app.spaceTransitions = new Set();
    app.key = () => 'workspace'; app.profileKey = () => 'profile'; app.activeSpace = () => 0;
    const maximized = {get_maximize_flags: () => 3, fullscreen: false};
    let covering = true;
    app.windows = () => covering ? [h.w, maximized] : [h.w];
    const pinned = [null, 'app-1.desktop', null];
    app.profiles = {profile: {preset: 'auto', pinned}};
    app.pinnedSlotState = () => ({window: null, state: 'CLOSED'});
    const button = {
        set_size(width, height) { this.width = width; this.height = height; },
        set_position(x, y) { this.x = x; this.y = y; },
        set_style() {}, add_style_class_name() {}, remove_style_class_name() {},
        destroy() { assert.fail('the card must survive the maximized window'); },
    };
    app.pinnedPlaceholders = new Map([['0:1', {id: pinned[1], window: null, state: 'CLOSED',
        button, title: {set_width() {}}}]]);
    app.stackPinnedPlaceholders = () => {};
    app.groups = new Map([['workspace', [h.w, null, maximized]]]);
    app.updatePinnedPlaceholders();
    assert.equal(app.pinnedPlaceholders.get('0:1')?.button, button);
    const tile = app.slotRects(0, 3)[1];
    assert.equal(button.x, tile.x + 7);
    maximized.get_maximize_flags = () => 0; maximized.fullscreen = true;
    app.updatePinnedPlaceholders();
    assert.equal(app.pinnedPlaceholders.get('0:1')?.button, button, 'a fullscreen window keeps it too');
    covering = false;
    app.updatePinnedPlaceholders();
    assert.equal(app.pinnedPlaceholders.get('0:1')?.button, button, 'the same card, not a new one');
});

test('reserved slot cards follow the grid when the work area changes', () => {
    const h = harness(), app = h.app;
    h.shellMain.overview = {visible: false};
    app.spaceTransitions = new Set();
    app.key = () => 'workspace'; app.profileKey = () => 'profile'; app.activeSpace = () => 0;
    app.windows = () => [h.w];
    const pinned = [null, 'app-1.desktop', null, null];
    app.profiles = {profile: {preset: 'auto', pinned}};
    app.pinnedSlotState = () => ({window: null, state: 'CLOSED'});
    const button = {
        set_size(width, height) { this.width = width; this.height = height; },
        set_position(x, y) { this.x = x; this.y = y; },
        set_style() {}, add_style_class_name() {}, remove_style_class_name() {},
        destroy() { assert.fail('the card should be reused'); },
    };
    app.pinnedPlaceholders = new Map([['0:1', {id: pinned[1], window: null, state: 'CLOSED',
        button, title: {set_width() {}}}]]);
    app.stackPinnedPlaceholders = () => {};
    app.groups = new Map([['workspace', [h.w, null, h.w, h.w]]]);
    let area = {x: 0, y: 30, width: 1920, height: 1050};
    app.area = () => ({...area});
    app.updatePinnedPlaceholders();
    const before = {...app.slotRects(0, 4)[1]};
    assert.equal(button.height, before.height - 14);
    area = {x: 0, y: 30, width: 1920, height: 1000};
    app.workareasChanged();
    const after = app.slotRects(0, 4)[1];
    assert.notEqual(after.height, before.height);
    assert.equal(button.y, after.y + 7);
    assert.equal(button.height, after.height - 14);
    assert.match(fs.readFileSync(new URL('../runtime.js', import.meta.url), 'utf8'),
        /connect\(global\.display, 'workareas-changed'/);
});

test('pinned slot state distinguishes minimized, floating, elsewhere, opening, and closed apps', () => {
    const h = harness(), app = h.app, record = h.record;
    app.pendingLayoutApps = new Map();
    h.w.minimized = true;
    assert.equal(app.pinnedSlotState('TEST', 0, 0, 0).state, 'MINIMIZED');
    record.space = 1;
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 0).state, 'OPEN ELSEWHERE');
    record.space = 0;
    record.floating = true;
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 0).state, 'FLOATING');
    record.space = 1;
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 0).state, 'OPEN ELSEWHERE');
    app.records.delete(h.w);
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 0).state, 'CLOSED');
    app.pendingLayoutApps.set('test', [{monitor: 0, space: 0, workspace: h.w.get_workspace()}]);
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 0).state, 'OPENING');
});

test('deleted named layouts undo in reverse order without touching space profiles', () => {
    const h = harness(), app = h.app;
    const first = {id: 'one', name: 'One'}, second = {id: 'two', name: 'Two'};
    app.savedLayouts = [first, second];
    app.deletedLayouts = [];
    app.profiles = {space: {preset: 'split'}};
    app.settings.set_string = () => {};
    assert.equal(app.deleteSavedLayout('one'), true);
    assert.equal(app.deleteSavedLayout('two'), true);
    assert.equal(app.undoDeletedSavedLayout().id, 'two');
    assert.equal(app.undoDeletedSavedLayout().id, 'one');
    assert.deepEqual(app.savedLayouts.map(layout => layout.id), ['one', 'two']);
    assert.equal(app.deletedLayouts.length, 0);
    assert.equal(app.profiles.space.preset, 'split');
});

test('a persistently rejected size gets bounded retries then leaves tiling', () => {
    const h = harness();
    h.app.schedule = () => {};
    h.app.place(h.w, h.slot);
    h.commit({...h.slot, width: 800, height: 600});
    h.advance(100);
    assert.equal(h.requests.filter(r => r.type === 'resize').length, 2, 'first bounded size repair');
    for (let i = 0; i < 15; i++) {
        h.commit({width: 810 + i * 3, height: 550 + i * 2});
        h.advance(200);
    }
    assert.equal(h.requests.filter(r => r.type === 'resize').length, 3, 'no resize feedback loop');
    assert.equal(h.record.floating, false, 'size changes defer rejection while the client is settling');
    h.advance(1000);
    assert.equal(h.record.floating, true);
    assert.equal(h.actor.scale_x, 1);
    assert.equal(h.actor.scale_y, 1);
    // The floating stack checks the size the client took once, then stops.
    h.advance(1600);
    assert.equal(h.timers.size, 0);
});

test('unmaximize preserves the backing plan across several size/position commits and duplicate notifications', () => {
    const h = harness(); h.app.schedule = () => {}; h.settleInitial();
    const backing = {...h.record.backingRect};
    h.special(3); h.commit({x: 0, y: 0, width: 1920, height: 1080});
    h.actor.__animationInfo = {}; h.special(0); h.advance(250);
    assert.equal(h.requests.length, 0, 'no writes during the compositor effect');
    h.effectsDone(); h.advance(1);
    assert.equal(h.requests.length, 2);
    assert.deepEqual(h.requests[1], {type: 'resize', ...backing});
    h.commit(backing); h.advance(150);
    for (let i = 1; i <= 4; i++) {
        h.commit({x: h.slot.x + i * 22, y: h.slot.y + i * 15,
            width: h.slot.width + i * 10, height: h.slot.height + i * 8});
        h.advance(170);
        const correction = h.requests.at(-1);
        assert.equal(correction.type, 'move', 'late restoration repairs position without renegotiating size');
        h.commit({x: correction.x, y: correction.y});
    }
    h.advance(1600);
    assert.equal(h.record.restorePending, false);
    assert.equal(h.requests.filter(r => r.type === 'resize').length, 4,
        'restoration stays position-only, then ordinary containment gets bounded retries before one centred float');
    assert.equal(h.frame().x, h.slot.x); assert.equal(h.frame().y, h.slot.y);
    const resizes = () => h.requests.filter(r => r.type === 'resize').length, before = resizes();
    for (let i = 0; i < 10; i++) { h.commit({width: 800 + i, height: 550 + i}); h.advance(200); }
    h.advance(1600);
    assert.ok(resizes() <= before + 1,
        'a floating client never creates a resize feedback loop: one stack correction at most');
    assert.equal(h.record.floating, true);
    assert.equal(h.timers.size, 0);
});

test('long compositor effects resume restoration without polling or corrupting the animation', () => {
    const h = harness(); h.settleInitial();
    h.actor.__animationInfo = {}; h.special(3); h.special(0); h.advance(2000);
    assert.equal(h.requests.length, 0); assert.equal(h.scaleWrites.length, 0);
    assert.equal(h.timers.size, 0, 'waits on effects-completed, not retry timeouts');
    h.effectsDone(); h.advance(1);
    assert.equal(h.requests.length, 2); assert.equal(h.record.restorePending, false);
});

test('fullscreen nested within maximize restores only when all special flags clear', () => {
    const h = harness(); h.settleInitial();
    h.special(3); h.special(3, true); h.special(3, false); h.advance(400);
    assert.equal(h.requests.length, 0);
    h.special(0); h.advance(250);
    assert.equal(h.requests.filter(r => r.type === 'resize').length, 1);
});

test('windows follow a work area that changed after they were tiled', () => {
    const h = harness(), app = h.app;
    h.settleInitial();
    app.groups = new Map([['0:0:0', [h.w]]]);
    app.profiles = {};
    app.windows = () => [h.w];
    app.key = () => '0:0:0';
    app.profileKey = () => '0:0:0';
    app.options = () => ({preset: 'auto', gap: 0, padding: 0});
    let area = {x: 0, y: 0, width: 800, height: 600};
    // Like Mtk.Rectangle, the fields are accessors that an object spread does not copy.
    class Rectangle { get x() { return area.x; } get y() { return area.y; }
        get width() { return area.width; } get height() { return area.height; } }
    app.area = () => new Rectangle();
    const placed = [];
    app.place = (w, rect) => placed.push(rect);
    app.schedule = compact => Object.getPrototypeOf(app).schedule.call(app, compact);
    // A fixed dock is rebuilt after a monitor change: the windows were tiled
    // while its space was free, then it reserves that space again.
    app.tile(true);
    assert.equal(placed.at(-1).height, 600);
    area = {x: 0, y: 0, width: 800, height: 550};
    app.workareasChanged();
    h.advance(200);
    assert.equal(placed.length, 2);
    assert.equal(placed.at(-1).height, 550);
    // An unchanged work area, as with an autohide dock, moves nothing.
    app.workareasChanged();
    h.advance(200);
    assert.equal(placed.length, 2);
    // The lock screen drops the dock's space: nothing moves until unlock.
    area = {x: 0, y: 0, width: 800, height: 600};
    app.locked = true;
    app.workareasChanged();
    h.advance(200);
    assert.equal(placed.length, 2);
    app.locked = false;
    app.workareasChanged();
    h.advance(200);
    assert.equal(placed.length, 3);
    assert.equal(placed.at(-1).height, 600);
    // A maximized window defers the retile instead of moving the others under it.
    area = {x: 0, y: 0, width: 800, height: 500};
    h.special(3);
    app.workareasChanged();
    h.advance(200);
    assert.equal(placed.length, 3);
    assert.equal(app.deferredRetile.has('0:0:0'), true);
});

test('all windows opened during fullscreen reflow together after fullscreen exit', () => {
    const h = harness(), app = h.app;
    h.settleInitial();
    const opened = Array.from({length: 3}, (_, index) => ({id: index, fullscreen: false,
        get_maximize_flags: () => 0}));
    for (const w of opened) app.records.set(w, {original: {}});
    app.groups = new Map([['0:0:0', [h.w]]]);
    app.profiles = {};
    app.windows = () => [h.w, ...opened];
    app.key = () => '0:0:0';
    app.profileKey = () => '0:0:0';
    app.options = () => ({preset: 'auto', gap: 0, padding: 0});
    app.area = () => ({x: 0, y: 0, width: 800, height: 600});
    const placed = [];
    app.place = (w, rect) => placed.push([w, rect]);
    app.schedule = compact => Object.getPrototypeOf(app).schedule.call(app, compact);
    h.special(0, true);
    app.tile(true);
    assert.equal(app.groups.get('0:0:0').length, 1);
    assert.equal(app.deferredRetile.has('0:0:0'), true);
    h.special(0, false);
    h.advance(1399);
    assert.equal(app.groups.get('0:0:0').length, 1, 'reflow waits for fullscreen restoration');
    h.advance(112);
    assert.equal(app.groups.get('0:0:0').length, 4);
    assert.deepEqual(placed.slice(-4).map(([w]) => w), [h.w, ...opened]);
    assert.equal(app.deferredRetile.has('0:0:0'), false);
});

test('synchronous geometry signals see the new target and cannot reenter placement', () => {
    const h = harness(); h.settleInitial();
    h.w.move_resize_frame = (_user, x, y, width, height) => {
        assert.equal(h.record.tileRect.x, 250);
        assert.equal(h.record.placing, true);
        h.commit({x, y, width, height});
        h.app.correctWindowScale(h.w);
    };
    h.app.place(h.w, {...h.slot, x: 250}); h.advance(300);
    assert.equal(h.record.placing, false);
    assert.equal(h.timers.size, 0);
});

test('a client rejecting every position correction has a finite request budget', () => {
    const h = harness(); h.settleInitial(); h.special(3); h.special(0); h.advance(200);
    h.requests.length = 0;
    for (let i = 1; i <= 30; i++) {
        h.commit({x: 100 + i, y: 50 + i});
        h.app.restoreWindowPlacement(h.w);
    }
    assert.equal(h.requests.filter(r => r.type === 'move').length, 8);
    h.advance(2000);
    assert.equal(h.requests.filter(r => r.type === 'move').length, 8);
    assert.equal(h.timers.size, 0);
});

test('grabs and stopped tiling suppress delayed scale and geometry writes', () => {
    const h = harness(); h.settleInitial(); h.grab(true);
    h.commit({width: 800}); h.advance(300);
    assert.equal(h.requests.length, 0); assert.equal(h.scaleWrites.length, 0);
    h.grab(false); h.app.running = false; h.app.scheduleWindowScale(h.w, 0); h.advance(1);
    assert.equal(h.requests.length, 0); assert.equal(h.scaleWrites.length, 0);
});

test('an explicit manual placement cancels the old restore transaction', () => {
    const h = harness(); h.settleInitial(); h.special(3); h.special(0);
    const manualSlot = {...h.slot, x: 700};
    h.app.place(h.w, manualSlot); h.commit(manualSlot); h.advance(2000);
    assert.equal(h.record.restorePending, false);
    assert.equal(h.requests.length, 2);
    assert.equal(h.record.tileRect.x, manualSlot.x);
    assert.equal(h.timers.size, 0);
});


test('ordinary delayed position drift is repaired without a resize', () => {
    const h = harness(); h.settleInitial();
    h.commit({x: h.slot.x + 80, y: h.slot.y + 50}); h.advance(200);
    assert.deepEqual(h.requests, [{type: 'move', x: h.slot.x, y: h.slot.y}]);
    h.commit({x: h.slot.x, y: h.slot.y}); h.advance(200);
    assert.equal(h.requests.length, 1);
});

test('an unlisted client rejecting its tile floats without compositor scaling', () => {
    const h = harness();
    let reflows = 0;
    h.app.schedule = compact => { assert.equal(compact, true); reflows++; };
    h.w.unmaximize = () => {};
    h.w.move_to_monitor = () => {};
    h.w.unminimize = () => {};
    h.record.original = h.app.snapshot(h.w);
    const target = {...h.slot, x: 1200, y: 700, width: 400, height: 300};
    h.app.place(h.w, target);
    h.commit({x: 800, y: 500, width: 800, height: 600});
    h.advance(800);
    assert.equal(h.record.floating, false, 'a slow resize remains tiled during the grace period');
    h.advance(1500);
    assert.equal(h.record.floating, true);
    assert.equal(h.record.tileRect, null);
    assert.equal(h.record.visualScale, 1);
    assert.equal(h.actor.scale_x, 1);
    assert.equal(h.actor.translation_x, 0);
    assert.equal(h.actor.translation_y, 0);
    // Centred like Float, at the stack size, not sent back to its original geometry,
    // which may be an old tile.
    assert.deepEqual(h.requests.at(-1), {type: 'resize', x: 160, y: 120, width: 480, height: 360});
    assert.equal(reflows, 1);
});

test('an unlisted client accepting a delayed resize remains tiled at native scale', () => {
    const h = harness();
    const target = {...h.slot, width: 400, height: 300};
    h.app.place(h.w, target);
    h.commit({width: 800, height: 600});
    h.advance(850);
    assert.equal(h.record.floating, false);
    h.commit(target);
    h.advance(1800);
    assert.equal(h.record.floating, false);
    assert.equal(h.actor.scale_x, 1);
    assert.equal(h.record.visualScale, 1);
    assert.equal(h.timers.size, 0);
});

test('rapid layout changes do not classify delayed native resizes as floating', () => {
    const h = harness();
    const medium = {...h.slot, width: 500, height: 350};
    const final = {...h.slot, width: 625, height: 337};
    h.app.place(h.w, h.slot);
    h.advance(100);
    h.app.place(h.w, medium);
    h.advance(2200);
    h.app.place(h.w, final);
    h.commit(medium); // a response to the earlier layout arrives after the final request
    h.advance(2500);
    assert.equal(h.record.floating, false);
    h.commit(final);
    h.advance(1000);
    assert.equal(h.record.floating, false);
    assert.equal(h.record.visualScale, 1);
});

test('a resize still rejected after rapid-layout settling can float', () => {
    const h = harness();
    let reflows = 0;
    h.app.schedule = () => { reflows++; };
    h.app.place(h.w, h.slot);
    h.advance(100);
    h.app.place(h.w, {...h.slot, width: 500, height: 350});
    h.advance(100);
    h.app.place(h.w, {...h.slot, width: 625, height: 337});
    h.commit({width: 500, height: 350});
    h.advance(6500);
    assert.equal(h.record.floating, true);
    assert.equal(reflows, 1);
});

test('a newly accepted tile stays managed when an older layout commits afterward', () => {
    const h = harness();
    h.app.place(h.w, h.slot);
    h.advance(200);
    assert.equal(h.record.nativeFitSizes.length, 1);
    const intermediate = {...h.slot, width: 500, height: 350};
    const final = {...h.slot, width: 625, height: 337};
    h.app.place(h.w, intermediate);
    h.advance(100);
    h.app.place(h.w, final);
    h.commit(final);
    h.advance(200); // the current tile matches before the old configure arrives
    assert.equal(h.record.nativeFitSizes.length, 2);
    h.commit(intermediate);
    h.advance(7500);
    assert.equal(h.record.floating, false);
    assert.ok(h.requests.some(request => request.type === 'resize' &&
        request.width === final.width && request.height === final.height));
    h.commit(final);
    h.advance(1200);
    assert.equal(h.record.floating, false);
    assert.equal(h.record.visualScale, 1);
});

test('scale-to-fit includes X11 titlebar extents in the minimum frame size', () => {
    const h = harness();
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['test.desktop'] : [];
    h.w.get_min_size = () => [true, 700, 356];
    h.w.client_rect_to_frame_rect = rect => ({...rect, height: rect.height + 37});
    const target = {...h.slot, width: 625, height: 337};
    h.app.place(h.w, target);
    const minimum = h.app.minimumSize(h.w);
    assert.equal(minimum.width, 700);
    assert.equal(minimum.height, 393);
    assert.deepEqual(h.requests.at(-1),
        {type: 'resize', x: target.x, y: target.y, width: 729, height: 393});
    h.commit({width: 729, height: 393}); h.advance(200);
    assert.ok(Math.abs(h.record.visualScale * 729 - target.width) < 1);
    assert.ok(Math.abs(h.record.visualScale * 393 - target.height) < 1);
});

test('a scale-to-fit client refusing a narrow backing size learns its minimum and fills the tile', () => {
    const h = harness();
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['test.desktop'] : [];
    h.w.get_min_size = () => [true, 532, 300];
    const target = {...h.slot, width: 498, height: 413};
    h.app.place(h.w, target);
    assert.deepEqual(h.requests.at(-1), {type: 'resize', x: target.x, y: target.y, width: 532, height: 442});
    // The client keeps a wider real minimum than it reports.
    h.commit({x: target.x, y: target.y, width: 646, height: 442});
    h.advance(300);
    assert.ok(Math.abs(h.actor.scale_x - 498 / 646) < 0.001, 'letterboxed while the refusal settles');
    assert.ok(!h.requests.some(request => request.width === 646), 'a transient size is not learned early');
    h.advance(2000);
    assert.deepEqual(h.requests.at(-1), {type: 'resize', x: target.x, y: target.y, width: 532, height: 442},
        'the refused size is requested once more before learning a minimum');
    assert.equal(h.record.learnedMinimum, null);
    h.advance(1000);
    assert.deepEqual(h.requests.at(-1), {type: 'resize', x: target.x, y: target.y, width: 646, height: 536});
    assert.deepEqual(h.record.learnedMinimum, {width: 646, height: 0});
    h.commit({width: 646, height: 536});
    h.advance(300);
    assert.ok(Math.abs(h.actor.scale_x * 646 - target.width) < 1);
    assert.ok(Math.abs(h.actor.scale_y * 536 - target.height) < 1, 'the scaled image fills the tile height');
    // Another layout reuses the learned minimum immediately.
    const second = {...target, width: 400, height: 500};
    h.app.place(h.w, second);
    assert.equal(h.requests.at(-1).width, 646);
    assert.equal(h.requests.at(-1).height, Math.ceil(500 / (400 / 646)));
});

test('a scale-to-fit window resized externally accepts the repeated request without learning a minimum', () => {
    const h = harness();
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['test.desktop'] : [];
    h.w.get_min_size = () => [true, 300, 200];
    const target = {...h.slot, width: 498, height: 413};
    h.app.place(h.w, target);
    h.commit({x: target.x, y: target.y, width: 498, height: 413}); h.advance(300);
    h.commit({width: 678, height: 553}); h.advance(2500);
    assert.deepEqual(h.requests.at(-1), {type: 'resize', x: target.x, y: target.y, width: 498, height: 413});
    h.commit({width: 498, height: 413}); h.advance(2000);
    assert.equal(h.record.learnedMinimum, null);
    assert.equal(h.actor.scale_x, 1);
});

test('a scale-to-fit client refusing every size stays tiled with bounded requests', () => {
    const h = harness();
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['test.desktop'] : [];
    h.w.get_min_size = () => [true, 532, 300];
    const target = {...h.slot, width: 498, height: 413};
    h.app.place(h.w, target);
    const stubborn = () => { if (h.frame().width !== 1000 || h.frame().height !== 700) h.commit({width: 1000, height: 700}); };
    stubborn();
    for (let i = 0; i < 40; i++) { h.advance(250); stubborn(); }
    assert.equal(h.record.floating, false);
    assert.ok(h.requests.filter(request => request.type === 'resize').length <= 6);
    assert.ok(h.actor.scale_x < 1);
});

test('only configured applications use scale-to-fit fallback', () => {
    const h = harness();
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['test.desktop'] : [];
    h.w.get_min_size = () => [true, 800, 600];
    const target = {...h.slot, width: 400, height: 300};
    h.app.place(h.w, target);
    assert.deepEqual(h.requests.at(-1), {type: 'resize', x: target.x, y: target.y, width: 800, height: 600});
    h.commit({x: target.x, y: target.y, width: 800, height: 600});
    h.advance(200);
    assert.equal(h.actor.scale_x, 0.5);
    assert.equal(h.actor.scale_y, 0.5);
});

test('scaled backing size does not accumulate across tile aspect changes', () => {
    const h = harness();
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['test.desktop'] : [];
    const first = {...h.slot, width: 400, height: 300};
    h.app.place(h.w, first);
    h.commit({width: 800, height: 500}); h.advance(100);
    assert.equal(h.record.scaleMinimum.width, 800);
    assert.equal(h.record.scaleMinimum.height, 500);
    h.commit({width: 800, height: 600}); h.advance(200);
    assert.equal(h.record.visualScale, 0.5);

    const second = {...first, width: 300, height: 300};
    h.app.place(h.w, second);
    assert.equal(h.record.backingRect.width, 800);
    assert.equal(h.record.backingRect.height, 800);
    h.commit({width: 800, height: 800}); h.advance(200);
    assert.equal(h.record.visualScale, 0.375);

    h.app.place(h.w, first);
    assert.equal(h.record.backingRect.width, 800);
    assert.equal(h.record.backingRect.height, 600);
    assert.equal(h.record.visualScale, 0.375, 'old backing frame remains contained until resize commits');
    h.commit({width: 800, height: 600}); h.advance(200);
    assert.equal(h.record.visualScale, 0.5);
    assert.equal(h.record.scaleMinimum.width, 800);
    assert.equal(h.record.scaleMinimum.height, 500);
});

test('moving a scaled exception keeps its fitted size during placement', () => {
    const h = harness();
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['test.desktop'] : [];
    h.w.get_min_size = () => [true, 800, 600];
    const first = {...h.slot, width: 400, height: 300};
    h.app.place(h.w, first);
    h.commit({x: first.x, y: first.y, width: 800, height: 600});
    h.advance(200);
    assert.equal(h.actor.scale_x, 0.5);
    h.scaleWrites.length = 0;
    const second = {...first, x: 900, y: 500};
    h.app.place(h.w, second);
    assert.equal(h.actor.scale_x, 0.5);
    assert.equal(h.actor.scale_y, 0.5);
    assert.ok(h.scaleWrites.every(([x, y]) => x === 0.5 && y === 0.5));
    assert.equal(h.actor.translation_x, second.x - first.x);
    assert.equal(h.actor.translation_y, second.y - first.y);
    assert.deepEqual(h.requests.at(-1), {type: 'move', x: second.x, y: second.y});
});

test('resetting a scaled window clears its visual translation', () => {
    const h = harness(); h.settleInitial();
    h.actor.translation_x = 250; h.actor.translation_y = 120;
    h.app.resetWindowScale(h.w);
    assert.equal(h.actor.translation_x, 0);
    assert.equal(h.actor.translation_y, 0);
});

test('placing an unchanged constrained tile preserves native scale', () => {
    const h = harness();
    const target = {...h.slot, x: 1200, y: 700, width: 400, height: 300};
    h.app.place(h.w, target);
    h.commit({x: 800, y: 500, width: 800, height: 600});
    h.advance(200);
    h.requests.length = 0; h.scaleWrites.length = 0;
    h.app.place(h.w, {...target});
    assert.equal(h.actor.scale_x, 1);
    assert.equal(h.actor.translation_x, 0);
    assert.equal(h.requests.length, 0);
    h.advance(1);
    assert.ok(h.scaleWrites.every(([x, y]) => x === 1 && y === 1));
});

test('moving a constrained window between equal slots keeps native scale', () => {
    const h = harness();
    const first = {...h.slot, x: 1200, y: 700, width: 400, height: 300};
    h.app.place(h.w, first);
    h.commit({x: 800, y: 500, width: 800, height: 600});
    h.advance(200);
    h.requests.length = 0; h.scaleWrites.length = 0;
    const second = {...first, x: 200, y: 100};
    h.app.place(h.w, second);
    assert.equal(h.actor.scale_x, 1);
    assert.ok(h.scaleWrites.every(([x, y]) => x === 1 && y === 1));
    assert.equal(h.actor.translation_x, 0);
    assert.equal(h.actor.translation_y, 0);
    assert.deepEqual(h.requests, [
        {type: 'move', x: second.x, y: second.y},
        {type: 'resize', ...second},
    ]);
});

test('post-grab validation restores allowlisted scale-to-fit transforms', () => {
    const h = harness();
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['test.desktop'] : [];
    const target = {...h.slot, width: 400, height: 300};
    h.app.place(h.w, target);
    h.commit({...target, width: 800, height: 600});
    h.advance(200);
    assert.equal(h.actor.scale_x, 0.5);
    h.app.validateTransformsAfterGrab();
    h.advance(300);
    h.actor.set_scale(1, 1);
    h.actor.translation_x = 90;
    h.actor.translation_y = 60;
    h.advance(400);
    assert.equal(h.actor.scale_x, 0.5);
    assert.equal(h.actor.scale_y, 0.5);
    assert.equal(h.actor.translation_x, target.x - h.frame().x);
    assert.equal(h.actor.translation_y, target.y - h.frame().y);
});

test('a managed asynchronous monitor drift keeps ownership of its target monitor', () => {
    const h = harness(); h.settleInitial();
    h.monitor(1);
    h.commit({x: h.slot.x + 900});
    h.advance(200);
    assert.equal(h.record.monitor, 0);
    assert.deepEqual(h.requests, [{type: 'move', x: h.slot.x, y: h.slot.y}]);
});

test('same-slot drop reapplies a scaled transform synchronously', () => {
    const h = harness();
    h.app.settings.get_strv = key => key === 'scaled-apps' ? ['test.desktop'] : [];
    h.w.get_min_size = () => [true, 800, 600];
    const target = {...h.slot, width: 400, height: 300};
    h.app.place(h.w, target);
    h.commit({width: 800, height: 600}); h.advance(200);
    h.actor.set_scale(1, 1);
    h.app.place(h.w, {...target});
    assert.equal(h.actor.scale_x, 0.5);
    assert.equal(h.actor.scale_y, 0.5);
});

test('ordinary position repairs have a finite budget reset by explicit placement', () => {
    const h = harness(); h.settleInitial();
    for (let i = 1; i <= 20; i++) {
        h.commit({x: h.slot.x + i * 3}); h.advance(200);
    }
    assert.equal(h.requests.length, 8);
    assert.ok(h.requests.every(r => r.type === 'move'));
    h.app.place(h.w, h.slot); h.commit(h.slot); h.advance(300);
    h.requests.length = 0;
    h.commit({x: h.slot.x + 30}); h.advance(200);
    assert.equal(h.requests.length, 1);
});

test('ordinary position repair respects grabs, floating and stopped tiling', () => {
    for (const mode of ['grab', 'floating', 'stopped']) {
        const h = harness(); h.settleInitial();
        if (mode === 'grab') h.grab(true);
        if (mode === 'floating') h.record.floating = true;
        if (mode === 'stopped') h.app.running = false;
        h.commit({x: h.slot.x + 80}); h.advance(300);
        assert.equal(h.requests.length, 0, mode);
    }
});

test('dropping a window back into its own slot does not retile other windows', () => {
    const h = harness(); h.settleInitial();
    h.app.key = () => 'workspace';
    h.app.groups = new Map([['workspace', [h.w]]]);
    let labelHidden = 0;
    h.app.preview = {hide() {}};
    h.app.previewLabel = {hide() { labelHidden++; }};
    const checkpoint = {before: true};
    h.app.drag = {window: h.w, monitor: 0, target: {monitor: 0, index: 0}, checkpoint};
    let placements = 0, tiles = 0, borders = 0;
    h.app.pushCheckpoint = () => assert.fail('same-slot drop must not create an undo checkpoint');
    h.app.place = (w, rect) => {
        assert.equal(w, h.w); assert.deepEqual(rect, h.record.tileRect); placements++;
    };
    h.app.tile = () => tiles++;
    h.app.updateBorder = () => borders++;
    h.app.grabEnd();
    assert.equal(placements, 1);
    assert.equal(tiles, 0);
    assert.equal(borders, 1);
    assert.equal(labelHidden, 1);
});

test('moving to another slot commits the checkpoint captured before dragging', () => {
    const h = harness(); h.settleInitial();
    const other = {};
    h.app.key = () => 'workspace';
    h.app.groups = new Map([['workspace', [h.w, null, other]]]);
    h.app.preview = {hide() {}};
    h.app.previewLabel = {hide() {}};
    const checkpoint = {before: true};
    h.app.drag = {window: h.w, monitor: 0, target: {monitor: 0, index: 1, window: other}, checkpoint};
    const pushed = [];
    h.app.pushCheckpoint = state => pushed.push(state);
    let tiles = 0; h.app.tile = () => tiles++;
    h.app.grabEnd();
    assert.deepEqual(pushed, [checkpoint]);
    assert.equal(h.app.groups.get('workspace')[0], other);
    assert.equal(h.app.groups.get('workspace')[1], null);
    assert.equal(h.app.groups.get('workspace')[2], h.w);
    assert.equal(tiles, 1);
});

test('Escape during a move or a linked resize applies nothing', () => {
    // Escape ends a pointer grab with the button still held; a keyboard move
    // ends with the frame back where it started.
    for (const keyboard of [false, true]) {
        const h = harness(); h.settleInitial();
        const other = {}, frame = h.frame();
        h.app.key = () => 'workspace';
        h.app.groups = new Map([['workspace', [h.w, other]]]);
        h.app.preview = {hide() {}};
        h.app.previewLabel = {hide() {}};
        h.app.drag = {window: h.w, monitor: 0, target: {monitor: 0, index: 1, window: other},
            checkpoint: {before: true}, started: true,
            startFrame: keyboard ? {x: frame.x, y: frame.y, width: frame.width, height: frame.height} : null};
        if (!keyboard) h.pointer(500, 80, 256);
        const pushed = [], placed = [];
        h.app.pushCheckpoint = state => pushed.push(state);
        h.app.tile = () => assert.fail('a cancelled move must not retile');
        h.app.place = (w, rect) => placed.push([w, rect]);
        h.app.grabEnd();
        assert.deepEqual(pushed, [], keyboard ? 'keyboard' : 'pointer');
        assert.deepEqual(h.app.groups.get('workspace'), [h.w, other]);
        assert.deepEqual(placed, [[h.w, h.record.tileRect]]);
    }

    const h = harness(), app = h.app;
    const otherActor = {get_width: () => 383, get_height: () => 576,
        set_pivot_point() {}, set_scale(x) { this.scale_x = x; }};
    const other = {get_frame_rect: () => ({x: 405, y: 12, width: 383, height: 576}),
        get_compositor_private: () => otherActor, move_resize_frame() {}};
    app.records.set(other, {floating: false});
    app.groups = new Map([['space-0', [h.w, other]]]);
    app.profiles = {};
    app.history = [];
    let writes = 0;
    app.writeProfiles = () => writes++;
    app.key = (_monitor, space = 0) => `space-${space}`;
    app.profileKey = (_monitor, space = 0) => `profile-${space}`;
    app.activeSpace = () => 0;
    app.isSpecialWindow = () => false;
    app.matchesAppRule = () => false;
    app.hideWindowActions = () => {};
    app.queueWindowActions = () => {};
    app.captureCheckpoint = () => ({before: true});
    const placements = [];
    app.place = (w, rect) => placements.push([w, rect]);
    const base = app.slotRects(0, 2);
    h.commit(base[0]);
    h.grab(true);
    app.grabBegin(h.w, 5);
    h.pointer(210, 80, 256); h.advance(32);
    assert.ok(app.resizeGrab.updated, 'the divider moved during the grab');
    h.grab(false);
    app.grabEnd();
    assert.equal(app.history.length, 0);
    assert.equal(writes, 0);
    assert.deepEqual(app.profiles, {});
    assert.deepEqual(app.slotRects(0, 2), base);
    assert.ok(placements.length, 'the moved tiles are placed again');
    for (const [w, rect] of placements) assert.deepEqual(rect, base[[h.w, other].indexOf(w)]);
});

test('dropping on another display inserts the window in that display active Space', () => {
    const h = harness(); h.settleInitial();
    const other = {}, moves = [];
    h.w.move_to_monitor = monitor => moves.push(monitor);
    h.app.key = monitor => 'k' + monitor;
    h.app.activeSpace = monitor => monitor === 1 ? 2 : 0;
    h.record.space = 0; h.record.spaces = new Set([0, 1]);
    h.app.groups = new Map([['k0', [h.w]], ['k1', [other]]]);
    h.app.preview = {hide() {}};
    h.app.previewLabel = {hide() {}};
    const checkpoint = {before: true};
    h.app.drag = {window: h.w, monitor: 0, target: {monitor: 1, index: 0, window: other}, checkpoint, started: true};
    const pushed = [];
    h.app.pushCheckpoint = state => pushed.push(state);
    h.app.tile = () => {};
    h.app.grabEnd();
    assert.deepEqual(moves, [1], 'the window is moved to the display it was dropped on');
    const target = h.app.groups.get('k1');
    assert.equal(target.length, 2);
    assert.equal(target[0], h.w, 'the window is inserted at the aimed tile');
    assert.equal(target[1], other, 'the window already there is kept, not swapped');
    assert.equal(h.record.monitor, 1);
    assert.equal(h.record.space, 2, 'the window joins the active Space of the target display');
    assert.equal(h.record.spaces, null);
    assert.deepEqual(pushed, [checkpoint]);
});

test('appearance changes update the border without rearranging windows', () => {
    const {app} = harness();
    let borders = 0, arrangements = 0;
    app.updateBorder = () => borders++;
    app.schedule = () => arrangements++;
    for (const key of ['active-border', 'border-color', 'border-width', 'border-style', 'border-custom-color']) app.settingsChanged(key);
    for (const key of ['animations', 'animation-speed', 'animation-duration', 'animation-curve']) app.settingsChanged(key);
    assert.equal(borders, 5);
    assert.equal(arrangements, 0);
    app.settingsChanged('padding-left');
    assert.equal(arrangements, 1);
});

test('window radius reads both HiDPI edges from one full window render', async () => {
    const calls = [], width = 512, height = 800, stride = width * 4;
    const pixels = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        if (y < 24 && (x < 24 || x >= width - 24)) continue;
        pixels[y * stride + x * 4 + 3] = 255;
    }
    const pixbuf = {get_pixels: () => pixels, get_rowstride: () => stride,
        get_n_channels: () => 4, get_width: () => width, get_height: () => height, get_has_alpha: () => true};
    const {app, actor, w} = harness({screenshot: {async composite_to_stream(...args) { calls.push(args); return pixbuf; }}});
    actor.visible = true;
    actor.get_scale = () => [1, 1];
    actor.get_resource_scale = () => 2;
    let renders = 0;
    actor.paint_to_content = () => { renders++; return {get_texture: () => ({get_width: () => 1200, get_height: () => 800})}; };
    app.windowEffectActive = () => false;
    app.visualWindowRect = () => ({x: 100, y: 50, width: 600, height: 400});
    app.radiusReadbackReady = true;
    const radius = await app.measureWindowRadius(w);
    assert.deepEqual({...radius}, {top: 12, bottom: 0, topRight: 12, bottomRight: 0});
    assert.equal(calls.length, 2);
    assert.equal(renders, 1);
    assert(calls.every(args => args[3] === 512 && args[4] === 800));
    assert.equal(calls[0][1], 0); assert.equal(calls[1][1], 688);
});

test('focus refreshes cached corner geometry after the client decoration repaint', () => {
    const {app, w, record, advance, shellDisplay} = harness();
    let refreshes = 0;
    app.running = true;
    app.hideWindowActions = () => {};
    app.updateBorder = () => {};
    app.queueWindowActions = () => {};
    app.publishPreviewState = () => {};
    app.invalidateWindowRadius = target => { assert.equal(target, w); refreshes++; };
    record.windowRadius = {top: 4, topRight: 0, bottom: 0, bottomRight: 0};
    shellDisplay.focus_window = w;
    app.focusChanged();
    advance(15); assert.equal(refreshes, 0);
    advance(1); assert.equal(refreshes, 1);
    app.focusChanged();
    advance(8);
    app.focusChanged();
    advance(15); assert.equal(refreshes, 1);
    advance(1); assert.equal(refreshes, 2);
});

function focusBorderHarness({visible = true, animations = true} = {}) {
    const h = harness(), {app, w, record, actor, shellDisplay} = h;
    app.cancel(record.radiusTimer); record.radiusTimer = 0;
    record.windowRadius = {top: 4, topRight: 0, bottom: 0, bottomRight: 0};
    record.radiusDirty = false;
    const outlines = [], frames = [], fades = [], opacityWrites = [];
    const previousWindow = {};
    let opacity = 205, hides = 0;
    app.border = {
        visible,
        get opacity() { return opacity; },
        set opacity(value) { opacityWrites.push(value); opacity = value; },
        hide() { hides++; this.visible = false; },
        setOutline(_color, radius) { outlines.push(radius); },
        setFrame(rect) { frames.push(rect); this.visible = true; },
        ease(options) { fades.push(options); this.opacity = options.opacity; },
        remove_all_transitions() {},
    };
    app.borderFocusWindow = visible ? previousWindow : null;
    app.borderSwapActive = false;
    app.swapMode = false;
    actor.get_scale = () => [1, 1];
    app.settings.get_boolean = key => key === 'active-border' || (key === 'animations' && animations);
    app.updateSwapHints = () => {};
    app.hideWindowActions = () => {};
    app.queueWindowActions = () => {};
    app.publishPreviewState = () => {};
    app.accentColor = () => '#3584e4';
    app.visualWindowRect = () => h.frame();
    app.borderMonitorScale = () => 1;
    app.stackWindowOverlays = () => {};
    app.visualMode = () => 0;
    app.visualDuration = () => 140;
    app.windows = () => [w];
    app.key = () => 'space-0';
    app.groups = new Map([['space-0', [w]]]);
    app.updateBorder = Object.getPrototypeOf(app).updateBorder;
    shellDisplay.focus_window = w;
    return {...h, outlines, frames, fades, opacityWrites, previousWindow, hides: () => hides};
}

test('a window waiting for a deferred tiling gets no border until it is placed', async () => {
    const h = focusBorderHarness({visible: false}), {app, w} = h;
    app.measureWindowRadius = async () => ({top: 12, topRight: 12, bottom: 0, bottomRight: 0});
    const maximized = {};
    app.groups = new Map([['space-0', [maximized]]]);
    app.deferredRetile = new Set(['space-0']);
    app.updateBorder();
    assert.equal(h.hides(), 1);
    assert.equal(app.borderFocusWindow, null);
    assert.equal(h.frames.length, 0);
    app.groups = new Map([['space-0', [maximized, w]]]);
    const tileRect = h.record.tileRect; h.record.tileRect = null;
    app.updateBorder();
    assert.equal(h.hides(), 2, 'a slot claimed for a launch is not a tile yet');
    h.record.tileRect = tileRect;
    app.deferredRetile.clear();
    app.updateBorder();
    assert.equal(h.hides(), 2, 'once placed, the window is outlined again');
    assert.notEqual(app.borderFocusWindow, null);
    app.groups = new Map();
    app.updateBorder();
    assert.equal(h.hides(), 2, 'a group being rebuilt without deferral keeps the border, no blink');
    const covering = {fullscreen: false, get_maximize_flags: () => 3};
    app.windows = () => [covering, w];
    app.updateBorder();
    assert.equal(h.hides(), 3, 'a maximized window defers the display before tile() has run');
});

test('focus transfers the border with final corners without hiding it or resetting its opacity', async () => {
    for (const animations of [true, false]) {
        const h = focusBorderHarness({animations}), {app, w, record, advance} = h;
        let resolve, captures = 0;
        app.measureWindowRadius = () => { captures++; return new Promise(done => { resolve = done; }); };
        app.focusChanged(); advance(15); app.updateBorder();
        assert.equal(captures, 0);
        assert.equal(app.borderFocusWindow, h.previousWindow);
        assert.equal(app.border.visible, true);
        assert.equal(h.outlines.length, 0);
        advance(1);
        assert.equal(captures, 1, 'readback starts at the next compositor frame without an arbitrary timeout');
        advance(1500); app.updateBorder();
        assert.equal(h.hides(), 0, 'keep the previous border during even a slow capture');
        assert.equal(h.frames.length, 0);
        assert.deepEqual(h.opacityWrites, []);
        const radius = {top: 12, topRight: 12, bottom: 0, bottomRight: 0};
        resolve(radius); await new Promise(setImmediate);
        assert.deepEqual(h.outlines, [radius], 'never draw provisional corners on the target');
        assert.equal(h.frames.length, 1);
        assert.equal(record.windowRadius, radius);
        assert.equal(app.borderFocusWindow, w);
        assert.equal(app.focusRadiusWindow, null);
        assert.equal(h.hides(), 0);
        assert.deepEqual(h.opacityWrites, [205], 'no transparent frame or brightness pulse');
        assert.deepEqual(h.fades, []);
        assert.equal(captures, 1);
    }
});

test('first border appearance fades directly to its final opacity with final corners', async () => {
    const h = focusBorderHarness({visible: false}), {app, advance} = h;
    const radius = {top: 12, topRight: 12, bottom: 0, bottomRight: 0};
    app.measureWindowRadius = async () => radius;
    app.focusChanged(); advance(15);
    assert.equal(app.border.visible, false);
    assert.equal(h.outlines.length, 0);
    advance(1); await new Promise(setImmediate);
    assert.deepEqual(h.outlines, [radius]);
    assert.equal(app.border.visible, true);
    assert.deepEqual(h.opacityWrites, [0, 205]);
    assert.equal(h.fades.length, 1);
    assert.equal(h.fades[0].opacity, 205);
    assert.equal(h.fades[0].onComplete, undefined, 'no second phase that dims the border');
});

test('repeated clicks on the active window retain its border throughout the fresh readback', async () => {
    const h = focusBorderHarness(), {app, w, advance} = h;
    app.borderFocusWindow = w;
    let captures = 0;
    const radius = {...h.record.windowRadius};
    app.measureWindowRadius = async () => { captures++; return radius; };
    app.focusChanged(); advance(8); app.focusChanged(); advance(15);
    assert.equal(captures, 0);
    assert.equal(app.borderFocusWindow, w);
    assert.equal(h.hides(), 0);
    assert.deepEqual(h.opacityWrites, []);
    advance(1); await new Promise(setImmediate);
    assert.equal(captures, 1);
    assert.equal(h.hides(), 0);
    assert.deepEqual(h.opacityWrites, [205]);
    assert.deepEqual(h.fades, []);
});

test('failed focus readbacks keep the old border until the bounded retries finish', async () => {
    const h = focusBorderHarness(), {app, advance} = h;
    let captures = 0;
    app.measureWindowRadius = async () => { captures++; return null; };
    app.focusChanged();
    for (const delay of [16, 500]) {
        advance(delay); await new Promise(setImmediate);
        assert.equal(h.outlines.length, 0);
        assert.equal(app.borderFocusWindow, h.previousWindow);
        assert.equal(h.hides(), 0);
    }
    advance(500); await new Promise(setImmediate);
    assert.equal(captures, 3);
    assert.deepEqual(h.outlines, [null]);
    assert.equal(app.focusRadiusWindow, null);
    assert.equal(h.hides(), 0);
    assert.deepEqual(h.opacityWrites, [205]);
});

test('rapid navigation immediately outlines every window using its measured active corners', async () => {
    const h = focusBorderHarness(), {app, w, record, shellDisplay, advance} = h;
    const windows = [w, {...w}, {...w}];
    const radii = windows.map((_, i) => ({top: 10 + i, topRight: 10 + i, bottom: i, bottomRight: i}));
    for (const other of windows.slice(1)) app.records.set(other, {...record});
    app.windows = () => windows;
    app.groups = new Map([['space-0', windows]]);
    app.visualWindowRect = target => ({...h.frame(), x: windows.indexOf(target) * 700});
    let captures = 0;
    app.measureWindowRadius = async target => { captures++; return radii[windows.indexOf(target)]; };
    // Learn actual active corners once for each window.
    for (const target of windows) {
        shellDisplay.focus_window = target; app.focusChanged(); advance(16);
        await new Promise(setImmediate);
        assert.equal(app.records.get(target).activeWindowRadius, radii[windows.indexOf(target)]);
    }
    h.outlines.length = 0; h.frames.length = 0; h.opacityWrites.length = 0;
    for (const target of [windows[0], windows[1], windows[2], windows[1], windows[0]]) {
        shellDisplay.focus_window = target; app.focusChanged();
        assert.equal(app.borderFocusWindow, target, 'each activation is reflected synchronously');
        assert.equal(h.outlines.at(-1), radii[windows.indexOf(target)]);
        assert.equal(app.focusRadiusLater, 0);
        advance(20);
    }
    advance(1000); await new Promise(setImmediate);
    assert.equal(h.frames.length, 5);
    assert.equal(captures, 3, 'fast navigation needs no additional readbacks');
    assert.equal(h.hides(), 0);
    assert(h.opacityWrites.every(opacity => opacity === 205));
    assert.equal(h.fades.length, 0);
});

test('the first rapid pass measures each window on its next frame without waiting 250 ms', async () => {
    const h = focusBorderHarness(), {app, w, record, shellDisplay, advance} = h;
    const windows = [w, {...w}, {...w}];
    const radius = {top: 12, topRight: 12, bottom: 0, bottomRight: 0};
    for (const target of windows.slice(1)) app.records.set(target, {...record});
    app.windows = () => windows;
    app.groups = new Map([['space-0', windows]]);
    let captures = 0;
    app.measureWindowRadius = async () => { captures++; return radius; };
    for (const target of windows) {
        shellDisplay.focus_window = target; app.focusChanged();
        advance(16); await new Promise(setImmediate);
        assert.equal(app.borderFocusWindow, target);
        assert.equal(app.records.get(target).activeWindowRadius, radius);
        advance(34); // Navigate again after only 50 ms on this window.
    }
    assert.equal(captures, windows.length);
    assert.equal(h.frames.length, windows.length);
    assert.equal(h.hides(), 0);
    assert(h.opacityWrites.every(opacity => opacity === 205));
});

test('geometry invalidation discards active corners before the next focus transfer', async () => {
    const h = focusBorderHarness(), {app, record, w, advance} = h;
    const oldRadius = {...record.windowRadius};
    record.activeWindowRadius = oldRadius;
    app.invalidateWindowRadius(w, true);
    assert.equal(record.activeWindowRadius, null);
    let resolve;
    app.measureWindowRadius = () => new Promise(done => { resolve = done; });
    h.outlines.length = 0;
    app.focusChanged(); advance(15);
    assert.equal(h.outlines.length, 0);
    advance(1);
    const fresh = {top: 16, topRight: 16, bottom: 0, bottomRight: 0};
    resolve(fresh); await new Promise(setImmediate);
    assert.deepEqual(h.outlines, [fresh]);
    assert.equal(record.activeWindowRadius, fresh);
});

test('corner sampling waits for pending native fit checks without consuming attempts', async () => {
    const h = focusBorderHarness(), {app, w, record, advance} = h;
    const radius = {top: 5, topRight: 5, bottom: 0, bottomRight: 0};
    let checks = 0, captures = 0;
    app.correctWindowScale = target => {
        assert.equal(target, w);
        if (++checks === 1) app.scheduleWindowScale(w, 60);
    };
    app.measureWindowRadius = async () => {
        assert.equal(record.scaleTimer, 0);
        captures++;
        return radius;
    };
    app.scheduleWindowScale(w, 60);
    app.focusChanged(); advance(16);
    assert.equal(record.radiusDirty, true);
    assert.equal(record.radiusPending, false);
    assert.equal(record.radiusAttempts, 0);
    assert.equal(record.radiusTimer, 0);
    assert.equal(record.activeWindowRadius, null);
    advance(44);
    assert.equal(checks, 1);
    assert.equal(captures, 0);
    advance(60); await new Promise(setImmediate);
    assert.equal(checks, 2);
    assert.equal(captures, 1);
    assert.equal(record.activeWindowRadius, radius);
    assert.deepEqual(h.outlines, [radius]);
    assert.equal(h.hides(), 0);
});

test('a window losing focus during native fitting cannot seed the active corner cache', async () => {
    const h = focusBorderHarness(), {app, w, record, shellDisplay, advance} = h;
    const radius = {top: 5, topRight: 5, bottom: 0, bottomRight: 0};
    app.correctWindowScale = () => {};
    app.measureWindowRadius = async () => radius;
    app.scheduleWindowScale(w, 60);
    app.focusChanged(); advance(16);
    shellDisplay.focus_window = null; app.focusChanged();
    advance(44); await new Promise(setImmediate);
    assert.equal(record.windowRadius, radius);
    assert.equal(record.activeWindowRadius, null);
    assert.equal(h.outlines.length, 0);
});

test('removing a window while its corner readback waits for fitting cancels the work', () => {
    const h = focusBorderHarness(), {app, w, advance} = h;
    app.correctWindowScale = () => assert.fail('a removed window must not be fitted');
    app.measureWindowRadius = () => assert.fail('a removed window must not be captured');
    app.scheduleWindowScale(w, 60);
    app.focusChanged(); advance(16);
    app.records.delete(w); advance(100);
    assert.equal(h.outlines.length, 0);
});

test('an inactive readback cannot replace the active corner cache used on fast focus', async () => {
    const h = focusBorderHarness(), {app, record, w, shellDisplay, advance} = h;
    const active = {...record.windowRadius}, inactive = {top: 0, topRight: 0, bottom: 0, bottomRight: 0};
    record.activeWindowRadius = active;
    record.radiusDirty = true;
    shellDisplay.focus_window = null;
    app.measureWindowRadius = async () => inactive;
    app.queueWindowRadius(w); advance(0); await new Promise(setImmediate);
    assert.equal(record.windowRadius, inactive);
    assert.equal(record.activeWindowRadius, active);
    h.outlines.length = 0;
    shellDisplay.focus_window = w; app.focusChanged();
    assert.equal(app.borderFocusWindow, w);
    assert.deepEqual(h.outlines, [active]);
    assert.equal(app.focusRadiusLater, 0);
});

test('a readback spanning multiple focus changes cannot seed the active corner cache', async () => {
    const h = focusBorderHarness(), {app, record, w, shellDisplay, advance} = h;
    let resolve;
    app.measureWindowRadius = () => new Promise(done => { resolve = done; });
    app.focusChanged(); advance(16);
    shellDisplay.focus_window = null; app.focusChanged();
    shellDisplay.focus_window = w; app.focusChanged();
    resolve({top: 5, topRight: 5, bottom: 0, bottomRight: 0});
    await new Promise(setImmediate);
    assert.equal(record.activeWindowRadius, null);
    assert.equal(app.borderFocusWindow, null);
    assert.equal(app.focusRadiusWindow, w);
});

test('SnapTess preferences are never tiled or treated as a tile drag or resize', () => {
    for (const title of ['SnapTess', 'SnapTess Preferences']) {
        const h = harness();
        h.w.get_title = () => title;
        h.w.get_gtk_application_id = () => 'org.gnome.Shell.Extensions';
        assert.equal(h.app.eligible(h.w), false);
        assert.equal(h.app.windows(0).length, 0);
        let linkedResizeAttempts = 0;
        h.app.beginLinkedResize = () => linkedResizeAttempts++;
        for (const op of [1, 5]) h.app.grabBegin(h.w, op);
        assert.equal(linkedResizeAttempts, 0);
        assert.equal(h.app.drag, null);
    }
});

test('preferences exclusion also recognizes WM_CLASS without excluding other extension preferences', () => {
    const {app, w} = harness();
    w.get_title = () => 'SnapTess Preferences';
    w.get_wm_class = () => 'org.gnome.Shell.Extensions';
    assert.equal(app.eligible(w), false);
    w.get_title = () => 'Other Extension';
    assert.equal(app.eligible(w), true);
    w.get_title = () => 'SnapTess Preferences';
    w.get_wm_class = () => 'org.example.Editor';
    assert.equal(app.eligible(w), true);
});

test('preferences are released when Wayland supplies their identity after creation', () => {
    const {app, w, notifyWindow} = harness();
    let retile = 0;
    app.schedule = () => retile++;
    app.hideWindowActions = () => {};
    w.get_title = () => 'SnapTess Preferences';
    w.get_wm_class = () => 'org.gnome.Shell.Extensions';
    assert(app.records.has(w));
    notifyWindow('notify::wm-class');
    assert.equal(app.records.has(w), false);
    assert.equal(retile, 1);
});

test('custom templates preserve geometry on save, reload, replacement and restore', () => {
    const h = harness(), app = h.app;
    const tiles = [{x: 0, y: 0, width: .6, height: 1}, {x: .6, y: 0, width: .4, height: 1}];
    app.savedLayouts = []; app.deletedLayouts = [];
    let stored;
    app.settings.set_string = (_key, value) => { stored = value; };
    assert.equal(app.saveNewLayout('Custom pair', 'custom', ['test.desktop', null],
        ['test.desktop', null], null, tiles), 'saved-layout-id');
    assert.deepEqual(JSON.parse(stored)[0].tiles, tiles);
    tiles[0].width = .5;
    assert.equal(app.savedLayouts[0].tiles[0].width, .6); // No mutable draft references.
    app.settings.get_string = () => stored;
    app.loadSavedLayouts();
    assert.equal(app.savedLayouts.length, 1);
    assert.equal(app.saveNewLayout('Invalid', 'custom', ['test.desktop', null], [null, null], null, tiles), false);
    let restored;
    app.layoutCandidates = () => [h.w]; app.appId = () => 'test.desktop';
    app.applyProfiles = changes => { restored = changes[0]; };
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    app.restoreSavedLayout('saved-layout-id', 0, 0);
    assert.equal(restored.preset, 'custom');
    assert.equal(restored.tiles.length, 2); assert.equal(restored.slotCount, 2);
    assert.equal(restored.tiles[0].width, .6);
});

test('Arrange again resets custom resize offsets while keeping the saved custom preset', () => {
    const h = harness(), app = h.app;
    const tiles = [{x: 0, y: 0, width: .65, height: 1}, {x: .65, y: 0, width: .35, height: 1}];
    app.profileKey = () => '0:0:0'; app.activeSpace = () => 0;
    const key = app.profileKey(0, 0);
    app.profiles = {[key]: {preset: 'custom', tiles, slotCount: 2, apps: [], pinned: [],
        resize: {preset: 'custom', count: 2, offsets: [[0,0,.05,0],[.05,0,-.05,0]]}}};
    app.history = []; app.groups = new Map(); app.spaces = new Map(); app.settings.set_string = () => {};
    let placed;
    app.tile = () => { placed = app.slotRects(0, 2); };
    app.arrangeAgain();
    assert.equal(app.profiles[key].resize, undefined);
    assert.deepEqual(app.profiles[key].tiles, tiles);
    const base = geometry.layout(app.area(0), 2, app.options(0, 0));
    assert.deepEqual(placed, base);
    assert.equal(JSON.parse(app.history[0].profiles)[key].resize.count, 2);
});

// The harness window is not open yet: it appears, when the returned function is
// called, after its app was launched. A window that exists at the launch is
// never taken for the launched one.
function opensLater(h) {
    h.app.records.delete(h.w); h.app.groups?.clear();
    return () => h.app.records.set(h.w, h.record);
}

function sharingHarness() {
    const h = harness(), app = h.app;
    app.groups = new Map([['0:0:0', [h.w]]]); app.profiles = {}; app.history = [];
    app.workspaceIndex = () => 0;
    app.key = (monitor, space = app.activeSpace(monitor)) => `0:${monitor}:${space}`;
    app.profileKey = (monitor, space = app.activeSpace(monitor)) => `${monitor}:${space}`;
    app.snapshot = () => ({}); app.restore = () => {};
    app.tile = () => {}; app.updatePanelStatus = () => {}; app.notifyStatus = () => {};
    app.exitSwap = () => {}; app.hideGuides = () => {};
    app.createSpaceTransition = () => null; app.playSpaceTransition = () => {};
    h.w.move_to_monitor = value => h.monitor(value);
    h.w.minimize = () => { h.w.minimized = true; };
    h.w.unminimize = () => { h.w.minimized = false; };
    h.w.get_stable_sequence = () => 42; h.w.get_pid = () => 1234;
    h.w.activate = () => { h.shellDisplay.focus_window = h.w; };
    return h;
}

test('sharing preserves source slots and geometry, switches visibility and supports Undo', () => {
    const {app, w} = sharingHarness();
    const source = {preset: 'custom', apps: ['test.desktop'], pinned: [],
        tiles: [{x: 0, y: 0, width: 1, height: 1}], resize: {marker: 'source'}};
    app.profiles['0:0'] = source;
    app.applyProfiles([{monitor: 0, space: 1, preset: 'full', windows: [w]}]);
    assert.equal(app.groups.get('0:0:0')[0], w);
    assert.equal(app.groups.get('0:0:1')[0], w);
    assert.equal(app.profiles['0:0'], source);
    assert.equal(app.profiles['0:0'].resize.marker, 'source');
    assert.deepEqual([...app.windowSpaces(w)], [0, 1]);
    assert.equal(w.minimized, false);
    app.switchSpace(0, 0);
    assert.equal(w.minimized, false);
    app.switchSpace(2, 0);
    assert.equal(w.minimized, true);
    app.switchSpace(1, 0);
    assert.equal(w.minimized, false);
    app.undo();
    assert.equal(app.windowInSpace(w, 0), true);
    assert.equal(app.windowInSpace(w, 1), false);
    assert.equal(app.groups.has('0:0:1'), false);
});

test('saved layouts reuse a window from another Space without launching or parking source extras', () => {
    const {app, w} = sharingHarness();
    app.layoutCandidates = () => [];
    const plan = app.savedLayoutPlan({apps: ['test.desktop'], pinned: [], slotCount: 1}, 0, 1);
    assert.equal(plan.slots[0], w);
    assert.equal(plan.missing.length, 0);
    assert.equal(plan.extras.length, 0);
});

test('live identity restores memberships after reload but never matches another process', () => {
    const {app, w, record} = sharingHarness();
    app.applyProfiles([{monitor: 0, space: 1, preset: 'full', windows: [w]}]);
    record.spaces = null; record.space = 0;
    app.restoreWindowSharing(w, record);
    assert.deepEqual([...record.spaces], [0, 1]);
    record.spaces = null; w.get_pid = () => 9999;
    app.restoreWindowSharing(w, record);
    assert.equal(record.spaces, null);
});

test('removing a shared window from one layout preserves its other assignment', () => {
    const {app, w} = sharingHarness();
    app.applyProfiles([{monitor: 0, space: 1, preset: 'full', windows: [w]}]);
    app.applyProfiles([{monitor: 0, space: 1, preset: 'full', windows: [], parkUnused: [w]}]);
    assert.equal(app.windowInSpace(w, 0), true);
    assert.equal(app.windowInSpace(w, 1), false);
    assert.equal(app.records.get(w).parked, true);
    app.switchSpace(0, 0);
    assert.equal(w.minimized, false);
    assert.equal(app.groups.get('0:0:0')[0], w);
});

test('one native window can occupy multiple Space plans but never two slots in one plan', () => {
    const {app, w} = sharingHarness();
    app.applyProfiles([
        {monitor: 0, space: 0, preset: 'split', windows: [w, w]},
        {monitor: 0, space: 1, preset: 'full', windows: [w]},
    ]);
    assert.equal(app.groups.get('0:0:0')[0], w);
    assert.equal(app.groups.get('0:0:0')[1], null);
    assert.equal(app.groups.get('0:0:1')[0], w);
    assert.deepEqual([...app.windowSpaces(w)], [0, 1]);
});

test('surplus windows retain their sole membership so Auto can restore them', () => {
    const {app, w} = sharingHarness();
    app.applyProfiles([{monitor: 0, space: 0, preset: 'full', windows: [], parkUnused: [w]}]);
    assert.equal(app.records.get(w).restoreParked, true);
    assert.equal(app.windowInSpace(w, 0), true);
    assert.equal(app.windows(0, 0, true)[0], w);
});

test('removing a shared assignment without parkUnused hides it only in the removed Space', () => {
    const {app, w} = sharingHarness();
    app.applyProfiles([{monitor: 0, space: 1, preset: 'full', windows: [w]}]);
    app.applyProfiles([{monitor: 0, space: 1, preset: 'auto', windows: [], pinned: []}]);
    assert.equal(app.windowInSpace(w, 1), false);
    assert.equal(app.windowInSpace(w, 0), true);
    assert.equal(w.minimized, true);
    assert.equal(app.records.get(w).parked, true);
    app.switchSpace(0, 0);
    assert.equal(w.minimized, false);
    assert.equal(app.groups.get('0:0:0')[0], w);
});

test('resetting one shared Space preserves both other profiles, memberships and slots', () => {
    const {app, w} = sharingHarness();
    app.applyProfiles([
        {monitor: 0, space: 0, preset: '4x4', windows: [w], pinned: ['test.desktop']},
        {monitor: 0, space: 1, preset: 'master', windows: [w], pinned: ['test.desktop']},
        {monitor: 0, space: 2, preset: 'split', windows: [w], pinned: ['test.desktop']},
    ]);
    const source = JSON.stringify(app.profiles['0:0']), third = JSON.stringify(app.profiles['0:2']);
    const sourceSlots = [...app.groups.get('0:0:0')], thirdSlots = [...app.groups.get('0:0:2')];
    app.applyProfiles([{monitor: 0, space: 1, preset: 'auto', windows: [], pinned: [], reset: true}]);
    assert.equal(JSON.stringify(app.profiles['0:0']), source);
    assert.equal(JSON.stringify(app.profiles['0:2']), third);
    assert.deepEqual([...app.groups.get('0:0:0')], sourceSlots);
    assert.deepEqual([...app.groups.get('0:0:2')], thirdSlots);
    assert.deepEqual([...app.windowSpaces(w)], [0, 2]);
    assert.equal(app.profiles['0:1'].preset, 'auto');
    assert.equal(app.profiles['0:1'].pinned.length, 0);
});

test('Reset empties the selected tile group and floats local windows without changing other Spaces', () => {
    const {app, w} = sharingHarness();
    const shared = {...w, minimized: false, get_stable_sequence: () => 43};
    shared.minimize = () => { shared.minimized = true; };
    shared.unminimize = () => { shared.minimized = false; };
    app.records.set(shared, {space: 1, spaces: new Set([0, 1]), floating: false, parked: false});
    app.records.get(w).space = 1;
    app.groups = new Map([['0:0:0', [shared]], ['0:0:1', [shared, w]]]);
    app.profiles = {'0:0': {preset: '4x4', apps: ['test.desktop'], pinned: [], resize: {count: 1}}};
    const original = JSON.stringify(app.profiles['0:0']);
    app.applyProfiles([{monitor: 0, space: 1, preset: 'auto', windows: [], pinned: [], reset: true}]);
    assert.equal(app.groups.get('0:0:1').length, 0);
    assert.equal(app.records.get(w).floating, true);
    assert.equal(app.records.has(w), true, 'local window remains open');
    assert.equal(app.windowInSpace(shared, 0), true);
    assert.equal(app.windowInSpace(shared, 1), false);
    assert.equal(shared.minimized, true);
    assert.equal(app.groups.get('0:0:0')[0], shared);
    assert.equal(JSON.stringify(app.profiles['0:0']), original);
    app.undo();
    assert.equal(app.records.get(w).floating, false);
    assert.equal(app.windowInSpace(shared, 1), true);
    assert.equal(app.groups.get('0:0:1').length, 2);
});

function stopHarness() {
    const h = sharingHarness(), app = h.app, restored = [];
    app.restore = (w, state) => { restored.push([w, state]); if (state.minimized) w.minimize(); else w.unminimize(); };
    app.switchItem = {setToggleState() {}}; app.indicator = {remove_style_class_name() {}};
    for (const name of ['cancelLinkedResizeFrame', 'clearPinnedPlaceholders', 'clearMotionGuides',
        'clearSpaceTransitions', 'publishPreviewState']) app[name] = () => {};
    h.record.original = {x: 1, y: 2, width: 300, height: 200, monitor: 0, maximized: 0, minimized: false, tileRect: null};
    return {...h, restored};
}

test('stopping keeps a window the user minimized minimized and in place', () => {
    const {app, w, restored} = stopHarness();
    app.resetWindowScale = () => {};
    w.minimize();
    app.setRunning(false);
    assert.equal(w.minimized, true);
    assert.equal(restored.length, 0, 'no window goes back to its original geometry');
});

test('stopping leaves visible windows in their tiles', () => {
    const {app, w, record, restored} = stopHarness();
    const resets = [];
    app.resetWindowScale = (win, clear) => resets.push([win, clear]);
    record.original = {...record.original, maximized: 3, minimized: true};
    app.setRunning(false);
    assert.equal(app.running, false);
    assert.equal(restored.length, 0, 'neither the original geometry nor its maximized state comes back');
    assert.deepEqual(resets, [[w, true]]);
    assert.equal(w.minimized, false);
    assert.equal(record.original, null);
});

test('stopping keeps windows of a hidden Space minimized', () => {
    for (const flag of ['parked', 'restoreParked']) {
        const {app, w, record, restored} = stopHarness();
        app.resetWindowScale = () => {};
        w.minimize(); record[flag] = true;
        app.setRunning(false);
        assert.equal(w.minimized, true, flag);
        assert.equal(record.parked || record.restoreParked, false, flag);
        assert.equal(restored.length, 0, flag);
    }
});

test('a window minimized by the user stays minimized across a Space round trip', () => {
    const {app, w, record} = stopHarness();
    w.minimize();
    app.switchSpace(1, 0);
    assert.equal(record.parked, false, 'leaving the Space does not park a user-minimized window');
    app.switchSpace(0, 0);
    assert.equal(w.minimized, true);
    assert.equal(record.parked, false);
});

test('restoring a saved layout never hides a user-minimized surplus window', () => {
    const {app, w, record} = stopHarness();
    const layout = {id: 'x', name: 'Other', preset: 'full', apps: ['other.desktop'], pinned: [], slotCount: 1};
    app.savedLayouts = [layout];
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    w.minimize();
    assert.equal(app.savedLayoutPlan(layout, 0, 0).extras.includes(w), false);
    assert.equal(app.restoreSavedLayout('x', 0, 0), true);
    assert.equal(record.restoreParked || record.parked, false);
    app.setRunning(false);
    assert.equal(w.minimized, true);
});


test('stopping restores a scaled window, minimized if its Space is hidden', () => {
    for (const hidden of [false, true]) {
        const {app, w, record, restored} = stopHarness();
        record.visualScale = 0.8;
        if (hidden) { w.minimize(); record.parked = true; }
        app.setRunning(false);
        assert.equal(restored.length, 1, 'the scaled window gets its original geometry back');
        assert.equal(restored[0][1].width, 300);
        assert.equal(restored[0][1].minimized, hidden);
        assert.equal(w.minimized, hidden);
    }
});

test('the tray has a single Tiling switch and no separate stop action', () => {
    const {app} = stopHarness();
    const source = app.enable.toString();
    assert.match(source, /PopupSwitchMenuItem\('Tiling'/);
    assert.match(source, /'toggled', \(_item, value\) => this\.setRunning\(value\)\)/);
    assert.doesNotMatch(source, /stopItem|stop: \(\)/);
});

test('starting after stopping parks windows of hidden Spaces again', () => {
    const {app, w, record} = stopHarness();
    app.resetWindowScale = () => {};
    w.minimize(); record.parked = true;
    app.setRunning(false);
    app.indicator.add_style_class_name = () => {};
    app.restoreTiles = () => {}; app.restoreWindowSharing = () => {};
    app.snapshot = () => ({x: 0, y: 0, width: 10, height: 10, monitor: 0});
    app.activeSpace = () => 0; app.windowInSpace = () => false;
    app.tile = () => {}; app.resumeWindowActions = () => {};
    app.setRunning(true);
    assert.equal(record.parked, true);
    assert.equal(w.minimized, true);
});

test('starting again shows the handle of the focused tiled window with its border', () => {
    for (const tracked of [true, false]) {
        const {app, w, shellDisplay} = stopHarness();
        app.indicator.add_style_class_name = () => {};
        app.restoreTiles = () => {}; app.restoreWindowSharing = () => {};
        app.activeSpace = () => 0; app.windowInSpace = () => true;
        app.tile = () => {};
        const queued = [];
        app.queueWindowActions = win => queued.push(win);
        const other = {};
        shellDisplay.focus_window = tracked ? w : other;
        app.running = false;
        app.setRunning(true);
        assert.deepEqual(queued, tracked ? [w] : [], tracked ? 'tracked focus' : 'untracked focus');
    }
});

test('unlocking shows the handle of the focused tiled window again', () => {
    const {app, w, shellDisplay, shellMain} = stopHarness();
    app.indicator.container = {visible: true}; app.indicator.menu = {close() {}};
    for (const name of ['exitSwap', 'hideGuides', 'updateBorder', 'updatePinnedPlaceholders', 'workareasChanged'])
        app[name] = () => {};
    const queued = [];
    app.queueWindowActions = win => queued.push(win);
    shellDisplay.focus_window = w;
    shellMain.sessionMode = {isLocked: true};
    app.sessionModeChanged();
    assert.deepEqual(queued, []);
    shellMain.sessionMode = {isLocked: false};
    app.sessionModeChanged();
    assert.deepEqual(queued, [w]);
});

test('starting parks a shared window whose Spaces exclude the active one', () => {
    for (const [spaces, parked] of [[[1, 2], true], [[0, 2], false]]) {
        const {app, w, record} = stopHarness();
        app.indicator.add_style_class_name = () => {};
        app.restoreTiles = () => {}; app.restoreWindowSharing = () => {};
        app.activeSpace = () => 0;
        app.running = false; record.space = spaces[0]; record.spaces = new Set(spaces);
        app.setRunning(true);
        assert.equal(record.parked, parked, `spaces ${spaces}`);
        assert.equal(w.minimized, parked, `spaces ${spaces}`);
    }
});

test('Reset keeps a user-minimized local window minimized while floating it', () => {
    const {app, w, record} = stopHarness();
    record.space = 1;
    app.groups = new Map([['0:0:1', [w]]]);
    app.profiles = {};
    w.minimize();
    app.applyProfiles([{monitor: 0, space: 1, preset: 'auto', windows: [], pinned: [], reset: true}]);
    assert.equal(record.floating, true);
    assert.equal(w.minimized, true);
});

test('Clear tile floats only the removed local window and preserves neighboring slots', () => {
    const {app, w} = sharingHarness();
    const other = {...w, minimized: false, get_stable_sequence: () => 44};
    other.minimize = () => { other.minimized = true; };
    other.unminimize = () => { other.minimized = false; };
    app.records.set(other, {space: 0, floating: false, parked: false});
    app.applyProfiles([{monitor: 0, space: 0, preset: 'split', windows: [null, other],
        pinned: [], releaseWindows: [w], preserveSlots: true}]);
    assert.equal(app.records.get(w).floating, true);
    assert.equal(app.records.get(other).floating, false);
    assert.equal(app.records.has(w), true);
    assert.equal(app.groups.get('0:0:0')[1], other);
    assert.equal(app.groups.get('0:0:0')[0], null);
    assert.equal(app.profiles['0:0'].slotCount, 2);
});

test('Apply opens an assigned app and claims its exact unpinned tile', () => {
    const h = sharingHarness(), {app, w, launches} = h, arrive = opensLater(h);
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    app.applyProfiles([{monitor: 0, space: 1, preset: 'master', windows: [null, null, null],
        apps: [null, null, 'test.desktop'], pinned: [], preserveSlots: true}]);
    assert.deepEqual(launches, ['test.desktop']);
    assert.equal(app.pendingLayoutApps.get('test')[0].index, 2);
    assert.equal(app.profiles['0:1'].pinned.length, 0, 'assignment does not implicitly pin the app');
    assert.deepEqual([...app.launchingTiles(0, 1).keys()], [2]);
    assert.equal(app.profiles['0:1'].pendingApps, undefined, 'the profile keeps no list of launching apps');
    app.eligible = () => true; app.schedule = () => {};
    arrive();
    assert.equal(app.claimLayoutWindow(w), true);
    assert.equal(app.groups.get('0:0:1')[2], w);
    assert.equal(app.groups.get('0:0:1')[0], null);
    assert.equal(app.launchingTiles(0, 1).size, 0);
});

test('a launch for an inactive Space arrives parked', () => {
    const h = sharingHarness(), {app, w, launches} = h, arrive = opensLater(h);
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    app.running = true; app.activeSpace = () => 0;
    app.applyProfiles([{monitor: 0, space: 1, preset: 'master', windows: [null, null, null],
        apps: [null, null, 'test.desktop'], pinned: [], preserveSlots: true}]);
    assert.deepEqual(launches, ['test.desktop']);
    app.eligible = () => true; app.schedule = () => {};
    w.minimized = false;
    arrive();
    assert.equal(app.claimLayoutWindow(w), true);
    assert.equal(app.records.get(w).space, 1);
    assert.equal(app.records.get(w).parked, true, 'parked flag');
    assert.equal(w.minimized, true, 'the window stays hidden behind the active Space');
    assert.equal(app.groups.get('0:0:1')[2], w);
});

test('a pending launch ignores a window on another workspace', () => {
    const h = sharingHarness(), {app, w} = h, arrive = opensLater(h);
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    const otherWorkspace = {};
    assert.notEqual(otherWorkspace, w.get_workspace());
    app.launchLayoutApps(['test.desktop'], 0, 1, otherWorkspace);
    app.eligible = () => true; app.schedule = () => {};
    arrive();
    assert.equal(app.claimLayoutWindow(w), false);
    assert.equal(app.pendingLayoutApps.get('test')?.length, 1, 'the request keeps waiting for its own workspace');
    assert.equal(app.pendingLayoutApps.get('test')[0].workspace, otherWorkspace);
    assert.equal(app.records.get(w).space, 0);
});

test('a missing app is announced as keeping its tile only when the tile is pinned or custom', () => {
    const h = sharingHarness(), {app, w, shellMain} = h;
    const notifications = [];
    shellMain.notify = (_title, body) => notifications.push(body);
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    const restore = (preset, pinned, extra = {}) => app.applyProfiles([{monitor: 0, space: 0, preset,
        windows: [w, null, null, null], pinned, launching: [null, 'org.example.Gone', 'org.example.Pinned', null],
        ...extra}]);
    restore('2x2', []);
    assert.equal(notifications.pop(), 'Could not open: org.example.Gone, org.example.Pinned.',
        'empty unpinned preset tiles collapse, so nothing is announced as reserved');
    restore('2x2', [null, null, 'org.example.Pinned', null]);
    assert.equal(notifications.pop(), 'Could not open: org.example.Gone, org.example.Pinned. Tiles remain reserved for: org.example.Pinned.');
    restore('2x2', [null, 'org.example.Gone', 'org.example.Pinned', null]);
    assert.equal(notifications.pop(), 'Could not open: org.example.Gone, org.example.Pinned. Their tiles remain reserved.');
    const tiles = [0, 1, 2, 3].map(i => ({x: (i % 2) / 2, y: Math.floor(i / 2) / 2, width: 0.5, height: 0.5}));
    restore('custom', [], {tiles});
    assert.equal(notifications.pop(), 'Could not open: org.example.Gone, org.example.Pinned. Their tiles remain reserved.',
        'a custom layout keeps the geometry of its empty tiles');
    assert.equal(notifications.length, 0);
});

test('a launch appearing after a minute retains its exact Space and tile without a timeout notification', () => {
    const h = sharingHarness(), {app, w, advance, timers, shellMain, launches} = h, arrive = opensLater(h);
    timers.clear();
    const notifications = [];
    shellMain.notify = (...args) => notifications.push(args);
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    app.applyProfiles([{monitor: 0, space: 1, preset: 'master', windows: [null, null, null],
        apps: [null, null, 'test.desktop'], pinned: [], preserveSlots: true}]);
    advance(60000);
    assert.equal(app.pendingLayoutApps.get('test')[0].index, 2);
    assert.equal(notifications.length, 0);
    app.eligible = () => true; app.schedule = () => {};
    arrive();
    assert.equal(app.claimLayoutWindow(w), true);
    assert.equal(app.groups.get('0:0:1')[2], w);
    assert.equal(app.windowInSpace(w, 1), true);
    assert.equal(app.pendingLayoutApps.size, 0);
    assert.deepEqual(launches, ['test.desktop']);
});

test('a pinned-card launch remains pending until its window appears or its tile is cleared', () => {
    const {app, w, advance, timers} = sharingHarness();
    timers.clear();
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    app.launchLayoutApps(['test.desktop'], 0, 1, w.get_workspace());
    advance(60000);
    assert.equal(app.pendingLayoutApps.has('test'), true);
    app.applyProfiles([{monitor: 0, space: 1, preset: 'full', windows: [null],
        apps: [], pinned: ['test.desktop'], preserveSlots: true}]);
    assert.equal(app.pendingLayoutApps.has('test'), true, 'keeping the pin keeps the launch request');
    app.applyProfiles([{monitor: 0, space: 1, preset: 'full', windows: [null],
        apps: [], pinned: [], preserveSlots: true}]);
    assert.equal(app.pendingLayoutApps.size, 0, 'clearing the tile cancels the launch request');
    assert.equal(app.claimLayoutWindow(w), false);
});

test('pending destinations survive a runtime reload and claim a window opened while disabled', () => {
    const h = sharingHarness(), {app, w, advance, timers} = h, arrive = opensLater(h);
    timers.clear(); app.restorePendingLaunches(); app.updatePinnedPlaceholders = () => {};
    app.applyProfiles([0, 1].map(space => ({monitor: 0, space, preset: 'master',
        windows: [null, null, null], apps: space === 0 ? ['test.desktop', null, null] : [null, null, 'test.desktop'],
        pinned: [], preserveSlots: true})));
    const pending = app.pendingLayoutApps;
    advance(60000);
    app.pendingLayoutApps = new Map(); app.restorePendingLaunches();
    assert.equal(app.pendingLayoutApps, pending, 'the same session owns the pending request');
    app.groups.clear(); // Fresh runtime groups have not been tiled yet.
    app.eligible = () => true; app.schedule = () => {}; app.running = false;
    arrive();
    assert.equal(app.claimLayoutWindow(w), true);
    assert.equal(app.groups.get('0:0:0')[0], w);
    assert.equal(app.groups.get('0:0:1')[2], w);
    assert.equal(app.windowInSpace(w, 0), true);
    assert.equal(app.windowInSpace(w, 1), true);
    assert.equal(app.launchingTiles(0, 1).size, 0);
    assert.equal(w.minimized, false, 'reloading a paused extension does not hide the arriving window');
    assert.equal(pending.size, 0);
});

test('one pending installed app can be assigned to two Spaces without launching twice', () => {
    const h = sharingHarness(), {app, w, launches} = h, arrive = opensLater(h);
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    app.applyProfiles([0, 1].map(space => ({monitor: 0, space, preset: 'split',
        windows: [null, null], apps: space === 0 ? ['test.desktop', null] : [null, 'test.desktop'],
        pinned: [], preserveSlots: true})));
    assert.deepEqual(launches, ['test.desktop']);
    app.eligible = () => true; app.schedule = () => {};
    arrive();
    assert.equal(app.claimLayoutWindow(w), true);
    assert.equal(app.windowInSpace(w, 0), true);
    assert.equal(app.windowInSpace(w, 1), true);
    assert.equal(app.groups.get('0:0:0')[0], w);
    assert.equal(app.groups.get('0:0:1')[1], w);
});

test('clearing a launching app in one Space keeps its pending assignment in another', () => {
    const h = sharingHarness(), {app, w, launches} = h, arrive = opensLater(h);
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    app.applyProfiles([0, 1].map(space => ({monitor: 0, space, preset: 'full',
        windows: [null], apps: ['test.desktop'], pinned: [], preserveSlots: true})));
    app.applyProfiles([{monitor: 0, space: 1, preset: 'full', windows: [null],
        apps: [], pinned: [], preserveSlots: true}]);
    assert.deepEqual(launches, ['test.desktop']);
    app.eligible = () => true; app.schedule = () => {};
    arrive();
    assert.equal(app.claimLayoutWindow(w), true);
    assert.equal(app.groups.get('0:0:0')[0], w);
    assert.equal(app.groups.get('0:0:1')[0], null);
    assert.equal(app.windowInSpace(w, 1), false);
});

// A new window of the harness app, created after its launch was requested.
function arrivingWindow(h, sequence) {
    const w = {...h.w, minimized: false, get_stable_sequence: () => sequence};
    w.minimize = () => { w.minimized = true; };
    w.unminimize = () => { w.minimized = false; };
    h.app.records.set(w, {space: 0, floating: false, parked: false});
    return w;
}

function twoTileHarness({pinned = [], withoutWindows = true} = {}) {
    const h = sharingHarness(), {app, w} = h;
    h.timers.clear();
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    if (withoutWindows) { app.records.delete(w); app.groups.clear(); }
    app.applyProfiles([{monitor: 0, space: 0, preset: 'split', windows: [null, null],
        apps: ['test.desktop', 'test.desktop'], pinned, preserveSlots: true}]);
    app.eligible = () => true; app.schedule = () => {};
    return h;
}

test('the same app on two tiles launches twice and each window fills its own tile', () => {
    const h = twoTileHarness(), {app, launches} = h;
    assert.deepEqual(launches, ['test.desktop', 'test.desktop']);
    assert.deepEqual(Array.from(app.pendingLayoutApps.get('test'), request => request.index), [0, 1]);
    const first = arrivingWindow(h, 50), second = arrivingWindow(h, 51);
    assert.equal(app.claimLayoutWindow(first), true);
    assert.equal(app.claimLayoutWindow(first), false, 'a window claims a single tile');
    assert.deepEqual([...app.launchingTiles(0, 0).keys()], [1], 'only the tile still waiting stays reserved');
    assert.equal(app.claimLayoutWindow(second), true);
    assert.equal(app.groups.get('0:0:0')[0], first);
    assert.equal(app.groups.get('0:0:0')[1], second);
    assert.equal(app.launchingTiles(0, 0).size, 0);
    assert.equal(app.pendingLayoutApps.size, 0);
});

test('a pinned tile whose window never arrives shows NO WINDOW, then fills with a later window', () => {
    const h = twoTileHarness({pinned: ['test.desktop', 'test.desktop']}), {app, advance} = h;
    const first = arrivingWindow(h, 50);
    assert.equal(app.claimLayoutWindow(first), true);
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 1).state, 'OPENING');
    advance(29000);
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 1).state, 'OPENING');
    advance(1500);
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 1).state, 'NO WINDOW',
        'a single-instance app that opened no second window frees its card');
    const later = arrivingWindow(h, 60);
    assert.equal(app.claimLayoutWindow(later), true);
    assert.equal(app.groups.get('0:0:0')[0], first);
    assert.equal(app.groups.get('0:0:0')[1], later);
    assert.equal(app.pendingLayoutApps.size, 0);
});

test('an app with no window at all keeps every launching tile opening past the expiry', () => {
    const h = twoTileHarness({pinned: ['test.desktop', 'test.desktop']}), {app, advance, launches} = h;
    assert.equal(launches.length, 2);
    advance(60000);
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 0).state, 'OPENING');
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 1).state, 'OPENING');
    assert.equal(app.pendingLayoutApps.get('test').filter(request => !request.expired).length, 2);
});

test('a NO WINDOW pinned card launches for its tile while another window of the app is tiled here', () => {
    const h = sharingHarness(), {app, w, launches, advance} = h;
    h.timers.clear();
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    app.eligible = () => true; app.schedule = () => {};
    app.profiles['0:0'] = {preset: 'split', apps: ['test.desktop', null], pinned: ['test.desktop', 'test.desktop']};
    app.groups.set('0:0:0', [w, null]);
    const workspace = w.get_workspace();
    const entry = () => ({id: 'test.desktop', monitor: 0, space: 0, index: 1, window: null,
        state: app.pinnedSlotState('test.desktop', 0, 0, 1).state});
    assert.equal(entry().state, 'NO WINDOW', 'the tiled window of the same app is not open elsewhere');
    app.activatePinnedPlaceholder(entry(), workspace);
    assert.deepEqual(launches, ['test.desktop']);
    assert.equal(entry().state, 'OPENING');
    app.activatePinnedPlaceholder({...entry(), state: 'NO WINDOW'}, workspace);
    assert.equal(launches.length, 1, 'an opening tile does not launch twice');
    assert.equal(app.claimLayoutWindow(w), false, 'the window already tiled here is not the launched one');
    advance(30100);
    assert.equal(entry().state, 'NO WINDOW');
    app.activatePinnedPlaceholder(entry(), workspace);
    assert.equal(launches.length, 2, 'the card stays clickable after the expiry');
    const arriving = arrivingWindow(h, 50);
    assert.equal(app.claimLayoutWindow(arriving), true);
    assert.equal(app.groups.get('0:0:0')[0], w);
    assert.equal(app.groups.get('0:0:0')[1], arriving);
});

// A second tile for an app whose only window is already tiled in the first.
function secondTileHarness({pinned = []} = {}) {
    const h = sharingHarness(), {app, w} = h;
    h.timers.clear();
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    h.scheduled = [];
    app.schedule = compact => h.scheduled.push(compact);
    app.applyProfiles([{monitor: 0, space: 0, preset: 'split', windows: [w, null],
        apps: [null, 'test.desktop'], pinned, preserveSlots: true}]);
    app.eligible = () => true;
    return h;
}

test('an unpinned tile of a single-instance app is released after two minutes, not before', () => {
    const h = secondTileHarness(), {app, w, advance, launches, scheduled} = h;
    assert.deepEqual(launches, ['test.desktop']);
    assert.equal(app.claimLayoutWindow(w), false, 'the window already open is not the launched one');
    advance(119000);
    assert.deepEqual([...app.launchingTiles(0, 0).keys()], [1], 'the tile still waits after 30 seconds');
    assert.equal(app.profiles['0:0'].apps[1], 'test.desktop');
    assert.equal(scheduled.length, 0);
    advance(1500);
    assert.equal(app.pendingLayoutApps.size, 0, 'the launch is given up');
    assert.equal(app.profiles['0:0'].apps[1], null, 'the tile is no longer kept for the app');
    assert.deepEqual(scheduled, [true], 'the arrangement closes the hole');
    assert.equal(app.launchReservedTiles(0).size, 0);
    const later = arrivingWindow(h, 60);
    assert.equal(app.claimLayoutWindow(later), false, 'a later window is tiled like any new one');
});

test('a pinned tile of a single-instance app stays reserved and waits 30 seconds only', () => {
    const h = secondTileHarness({pinned: ['test.desktop', 'test.desktop']}), {app, advance} = h;
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 1).state, 'OPENING');
    advance(30100);
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 1).state, 'NO WINDOW');
    advance(120000);
    assert.equal(app.pendingLayoutApps.get('test').length, 1, 'the expired launch still waits for a later window');
    assert.equal(app.profiles['0:0'].pinned[1], 'test.desktop');
    const later = arrivingWindow(h, 60);
    assert.equal(app.claimLayoutWindow(later), true);
    assert.equal(app.groups.get('0:0:0')[1], later);
});

test('Apply after an expired launch opens nothing again, a click on the card does', () => {
    const h = secondTileHarness({pinned: ['test.desktop', 'test.desktop']}), {app, w, advance, launches} = h;
    advance(30100);
    assert.equal(app.launchingApps(0, 0).length, 0, 'Studio no longer lists the tile as opening');
    for (let n = 0; n < 3; n++)
        app.applyProfiles([{monitor: 0, space: 0, preset: 'split', windows: [w, null],
            apps: Array.from(app.launchingApps(0, 0)), pinned: ['test.desktop', 'test.desktop'], preserveSlots: true}]);
    assert.equal(launches.length, 1, 'a single-instance app is not brought forward by every Apply');
    assert.equal(app.pendingLayoutApps.get('test').length, 1);
    app.activatePinnedPlaceholder({id: 'test.desktop', monitor: 0, space: 0, index: 1, window: null,
        state: app.pinnedSlotState('test.desktop', 0, 0, 1).state}, w.get_workspace());
    assert.equal(launches.length, 2);
});

test('asking again for an app that never came launches it again after two minutes only', () => {
    const h = twoTileHarness(), {app, advance, launches} = h;
    const again = () => app.applyProfiles([{monitor: 0, space: 0, preset: 'split', windows: [null, null],
        apps: ['test.desktop', 'test.desktop'], pinned: [], preserveSlots: true}]);
    advance(60000); again();
    assert.equal(launches.length, 2);
    advance(61000); again();
    assert.equal(launches.length, 4);
    assert.equal(app.pendingLayoutApps.get('test').length, 2, 'the same requests wait for the new launches');
});

test('only the tile that waits for a launch is reserved when the other window of the app closes', () => {
    const h = harness(), app = h.app, workspace = h.w.get_workspace();
    const window = id => ({id, get_maximize_flags: () => 0});
    const first = window('editor.desktop'), other = window('browser.desktop');
    let live = [first];
    app.appId = w => w.id; app.windows = () => live;
    app.key = () => '0:0:0'; app.profileKey = () => '0:0:0';
    app.profiles = {'0:0:0': {preset: 'auto', apps: ['editor.desktop', 'editor.desktop'], pinned: [], preserveSlots: true}};
    app.groups = new Map([['0:0:0', [first, null]]]);
    app.pendingLayoutApps = new Map([['editor', [{monitor: 0, space: 0, workspace, index: 1}]]]);
    app.options = () => ({preset: 'auto'}); app.area = () => ({x: 0, y: 0, width: 800, height: 600});
    app.place = () => {}; app.updateBorder = () => {};
    app.records = new Map([[first, {original: {}}], [other, {original: {}}]]);
    app.tile(true);
    assert.deepEqual(app.groups.get('0:0:0'), [first, null], 'the open window is not moved to the waiting tile');
    live = [];
    app.tile(true);
    assert.deepEqual(app.groups.get('0:0:0'), [null, null]);
    live = [other];
    app.tile(true);
    assert.deepEqual(app.groups.get('0:0:0'), [other, null], 'the tile of the closed window is free for another app');
    app.pendingLayoutApps.clear();
    app.tile(true);
    assert.deepEqual(app.groups.get('0:0:0'), [other], 'without a launch nothing is reserved');
});

test('profiles written by earlier versions lose their list of launching apps', () => {
    const {app} = harness();
    app.settings.get_string = () => JSON.stringify({'0:0': {preset: 'auto', apps: ['a.desktop'], pinned: [], pendingApps: ['a.desktop']}});
    app.loadProfiles();
    assert.equal('pendingApps' in app.profiles['0:0'], false);
    assert.deepEqual(Array.from(app.profiles['0:0'].apps), ['a.desktop']);
});

test('a launch follows its tile when Apply or Restore moves it, and is cancelled when the tile is cleared', () => {
    const h = twoTileHarness(), {app, launches} = h;
    const apply = apps => app.applyProfiles([{monitor: 0, space: 0, preset: 'master', windows: [null, null, null],
        apps, pinned: [], preserveSlots: true}]);
    apply([null, 'test.desktop', 'test.desktop']);
    assert.equal(launches.length, 2, 'the tiles were moved: nothing is opened again');
    assert.deepEqual(Array.from(app.pendingLayoutApps.get('test'), request => request.index).sort(), [1, 2]);
    app.savedLayouts = [{id: 'saved', name: 'Saved', preset: 'master', slotCount: 3,
        apps: ['test.desktop', null, 'test.desktop'], pinned: [null, null, null]}];
    app.layoutCandidates = () => [];
    const plan = app.savedLayoutPlan(app.savedLayouts[0], 0, 0);
    assert.equal(plan.missing.length, 2);
    assert.equal(plan.open.length, 0, 'the preview does not count the apps already opening');
    assert.equal(app.restoreSavedLayout('saved', 0, 0), true);
    assert.equal(launches.length, 2, 'restoring another layout keeps the launches');
    assert.deepEqual(Array.from(app.pendingLayoutApps.get('test'), request => request.index).sort(), [0, 2]);
    apply([null, null, 'test.desktop']);
    assert.equal(app.pendingLayoutApps.get('test').length, 1, 'the launch of the cleared tile is cancelled');
    assert.equal(launches.length, 2);
    apply([null, 'test.desktop', 'test.desktop']);
    assert.equal(launches.length, 3, 'a tile added afterwards opens its app');
    const first = arrivingWindow(h, 50), second = arrivingWindow(h, 51);
    assert.equal(app.claimLayoutWindow(first), true);
    assert.equal(app.claimLayoutWindow(second), true);
    assert.deepEqual(app.groups.get('0:0:0'), [null, second, first]);
});

test('a window that arrives during a Studio edit keeps its tile and its app is not opened again', () => {
    const h = twoTileHarness(), {app, launches} = h;
    app.applyProfiles([{monitor: 0, space: 0, preset: 'split', windows: [null, null],
        apps: ['test.desktop', null], pinned: [], preserveSlots: true}]);
    assert.equal(launches.length, 2);
    // Studio opens: its draft starts from the windows of that moment.
    const before = new Set(app.records.keys());
    const draft = [null, null], apps = Array.from(app.launchingApps(0, 0), id => id ?? null);
    assert.deepEqual(apps, ['test.desktop']);
    const arrived = arrivingWindow(h, 50);
    assert.equal(app.claimLayoutWindow(arrived), true);
    app.adoptArrivedWindows(0, 0, draft, apps, before);
    assert.deepEqual(draft, [arrived, null]);
    assert.deepEqual(apps, [null]);
    app.applyProfiles([{monitor: 0, space: 0, preset: 'split', windows: draft, apps, pinned: [], preserveSlots: true}]);
    assert.equal(launches.length, 2);
    assert.equal(app.groups.get('0:0:0')[0], arrived);
    assert.equal(app.records.get(arrived).floating, false);
});

test('a window cleared in Studio stays out when the tile awaited by its app is moved', () => {
    const h = secondTileHarness(), {app, w, launches} = h;
    const before = new Set(app.records.keys());
    // The window of tile 1 is cleared and the awaited tile 2 is moved to tile 3.
    const draft = [null, null, null], apps = [null, null, 'test.desktop'], released = new Set([w]);
    const arrived = arrivingWindow(h, 50);
    assert.equal(app.claimLayoutWindow(arrived), true);
    assert.deepEqual(app.groups.get('0:0:0'), [w, arrived]);
    app.adoptArrivedWindows(0, 0, draft, apps, before, released);
    assert.deepEqual(draft, [null, null, arrived], 'only the window that arrived takes the awaited tile');
    assert.deepEqual(apps, [null, null, null]);
    assert.equal(launches.length, 1);
    // Without a tile kept for its app, an arrived window is not placed by the edit.
    const unwanted = [null, null];
    app.adoptArrivedWindows(0, 0, unwanted, [null, null], before, released);
    assert.deepEqual(unwanted, [null, null]);
});

test('Studio tells which empty tiles are already opening, even moved before Apply', () => {
    const h = secondTileHarness(), {app, advance} = h;
    assert.deepEqual([...app.openingSlots(0, 0, [null, 'test.desktop'])], [1]);
    assert.deepEqual([...app.openingSlots(0, 0, [null, null, 'test.desktop'])], [2], 'the launch follows the moved tile');
    assert.deepEqual([...app.openingSlots(0, 0, [null, 'other.desktop', 'test.desktop', 'test.desktop'])], [2],
        'one launch opens one tile');
    assert.deepEqual([...app.openingSlots(0, 0, [null, null], [null, 'test.desktop'])], [1], 'a pinned tile opens in place');
    assert.equal(app.openingSlots(0, 0, [null, null]).size, 0);
    advance(121000);
    assert.equal(app.openingSlots(0, 0, [null, 'test.desktop']).size, 0, 'a launch given up is not opening');
});

test('a window open in another Space is not taken for the launched one', () => {
    const {app, w, launches} = sharingHarness();
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    app.history = []; app.redoHistory = []; app.updateMenuSensitivity = () => {};
    app.applyProfiles([{monitor: 0, space: 1, preset: 'full', windows: [null],
        apps: ['test.desktop'], pinned: [], preserveSlots: true}]);
    assert.deepEqual(launches, ['test.desktop']);
    app.eligible = () => true; app.schedule = () => {};
    assert.equal(app.claimLayoutWindow(w), false, 'as after an extension reload');
    app.undo(); app.redo();
    assert.equal(app.pendingLayoutApps.get('test').length, 1, 'nor by Undo and Redo');
    assert.equal(app.windowInSpace(w, 1), false);
    assert.equal(app.groups.get('0:0:0')[0], w);
});

// A drag of the harness window over a split arrangement of one display.
function dragHarness(profile, slots) {
    const h = harness(), app = h.app; h.settleInitial(); h.grab(true);
    h.shellMain.layoutManager.monitors[0] = {x: 0, y: 0, width: 800, height: 600};
    app.key = () => 'workspace'; app.profileKey = () => 'profile';
    app.groups = new Map([['workspace', slots(h.w)]]);
    app.profiles = {profile};
    app.pendingLayoutApps = new Map();
    app.windows = () => app.groups.get('workspace').filter(Boolean);
    app.area = () => ({x: 0, y: 0, width: 800, height: 600});
    app.options = () => ({preset: 'split', gap: 0, padding: 0});
    app.captureCheckpoint = () => ({}); app.pushCheckpoint = () => { h.checkpoints = (h.checkpoints ?? 0) + 1; };
    app.pinnedPlaceholders = new Map(); app.updatePinnedPlaceholders = () => {};
    app.border = {hide() {}}; app.hideWindowActions = () => {}; app.queueWindowActions = () => {};
    app.preview = {hide() {}, show() {}, set_position() {}, set_size() {}, set_style() {}};
    app.showRect = (_actor, rect) => { h.shown = rect; };
    app.setGuideRadius = () => {};
    app.previewLabel = {hide() { this.visible = false; }, show() { this.visible = true; }, set_position() {}, text: ''};
    app.place = () => { h.placements = (h.placements ?? 0) + 1; };
    app.tile = () => { h.tiled = (h.tiled ?? 0) + 1; };
    h.rects = count => geometry.layout(app.area(), count, app.options());
    h.aim = rect => { h.pointer(rect.x + rect.width / 2, rect.y + rect.height / 2); h.advance(32); };
    return h;
}

test('a window dropped on the empty tile pinned for its own app takes it', () => {
    const h = dragHarness({pinned: [null, 'test.desktop']}, w => [w, null]), app = h.app;
    app.pendingLayoutApps.set('test', [{monitor: 0, space: 0, workspace: h.w.get_workspace(), index: 1, expired: true}]);
    app.grabBegin(h.w, 1);
    h.aim(h.rects(2)[1]);
    assert.equal(app.drag.blocked, false);
    assert.deepEqual({...app.drag.target}, {monitor: 0, index: 1, window: null, fill: true});
    assert.equal(app.previewLabel.text, 'Move here');
    assert.deepEqual(h.shown, h.rects(2)[1]);
    h.grab(false); app.grabEnd();
    assert.deepEqual(Array.from(app.groups.get('workspace')), [null, h.w]);
    assert.equal(h.checkpoints, 1);
    assert.equal(app.pendingLayoutApps.size, 0, 'the launch that waited for the tile is forgotten');
});

// Restore of a saved layout with the real tile(): windows open one by one.
function restoreHarness(preset, apps, tiles) {
    const h = sharingHarness(), {app, w} = h;
    h.timers.clear(); app.records.delete(w); app.groups.clear();
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    delete app.tile;
    app.appId = win => win.id;
    app.eligible = () => true; app.matchesAppRule = () => false; app.isSpecialWindow = () => false;
    app.place = () => {}; app.publishPreviewState = () => {};
    app.area = () => ({x: 0, y: 0, width: 1200, height: 600});
    app.schedule = () => app.tile(true, false, false);
    app.layoutCandidates = () => app.windows(0, 0, true);
    app.savedLayouts = [{id: 'saved', name: 'Saved', preset, slotCount: apps.length, apps,
        pinned: apps.map(() => null), ...(tiles ? {tiles} : {})}];
    let sequence = 100;
    h.open = (id, name) => {
        const stable = sequence++;
        const win = {...w, id, name, minimized: false, get_stable_sequence: () => stable,
            minimize() {}, unminimize() {}, unmaximize() {}, move_to_monitor() {}};
        app.records.set(win, {space: 0, floating: false, parked: false, original: {}});
        if (!app.claimLayoutWindow(win)) app.tile(true);
        return win;
    };
    h.names = () => Array.from(app.groups.get('0:0:0') ?? [], win => win?.name ?? null);
    return h;
}
const thirds = [0, 1, 2].map(i => ({x: i === 0 ? 0 : 0.34 + (i - 1) * 0.33, y: 0, width: i === 0 ? 0.34 : 0.33, height: 1}));
const slowSecond = ['test.desktop', 'pdf4teachers.desktop', 'test.desktop'];

for (const [label, preset, tiles] of [['custom', 'custom', thirds], ['classic', 'master', undefined]]) {
    test(`a restored ${label} layout keeps the tile of a slow app for its own window`, () => {
        const h = restoreHarness(preset, slowSecond, tiles), {app, launches} = h;
        assert.equal(app.restoreSavedLayout('saved', 0, 0), true);
        assert.equal(launches.length, 3);
        assert.deepEqual(Array.from(app.profiles['0:0'].apps), slowSecond);
        h.open('test.desktop', 'X1');
        assert.deepEqual(h.names(), ['X1', null, null]);
        h.open('test.desktop', 'X2');
        assert.deepEqual(h.names(), ['X1', null, 'X2'], 'the second window does not take the tile of the slow app');
        h.open('pdf4teachers.desktop', 'Y');
        assert.deepEqual(h.names(), ['X1', 'Y', 'X2']);
        assert.equal(app.pendingLayoutApps.size, 0);
    });
}

test('a restored classic layout still closes a tile saved without an app', () => {
    const h = restoreHarness('master', ['test.desktop', null, 'test.desktop']), {app, launches} = h;
    assert.equal(app.restoreSavedLayout('saved', 0, 0), true);
    assert.equal(launches.length, 2);
    h.open('test.desktop', 'X1'); h.open('test.desktop', 'X2');
    assert.deepEqual(h.names(), ['X1', 'X2']);
});

test('a restored unpinned tile of a single-instance app is released after two minutes', () => {
    const h = restoreHarness('master', ['test.desktop', 'test.desktop']), {app, launches, advance} = h;
    const only = h.open('test.desktop', 'X1');
    assert.equal(app.restoreSavedLayout('saved', 0, 0), true);
    assert.equal(launches.length, 1, 'the open window is reused for the first tile');
    assert.deepEqual(h.names(), ['X1', null]);
    advance(119000);
    assert.deepEqual(h.names(), ['X1', null]);
    advance(1500);
    assert.deepEqual(h.names(), ['X1'], 'the arrangement closes the gap');
    assert.equal(app.profiles['0:0'].apps[1], null);
    assert.equal(app.pendingLayoutApps.size, 0);
    assert.equal(app.records.has(only), true);
});

test('Apply shows the tile of an app that opens from its first arrangement', () => {
    const h = restoreHarness('master', []), {app, launches} = h;
    const open = h.open('test.desktop', 'X1');
    app.applyProfiles([{monitor: 0, space: 0, preset: 'master', windows: [open, null],
        apps: [null, 'test.desktop'], pinned: [], preserveSlots: true}]);
    assert.equal(launches.length, 1);
    assert.deepEqual(h.names(), ['X1', null], 'the waiting tile is reserved without a later retile');
});

// Stop then Start, as an extension reload does, with the real tile().
test('Space shortcuts keep the display a switch emptied when GNOME focuses another display', () => {
    const h = sharingHarness(), {app} = h, display = h.shellDisplay;
    h.shellMain.layoutManager.monitors = [{}, {}];
    app.hideWindowActions = () => {}; app.queueWindowActions = () => {}; app.publishPreviewState = () => {};
    app.records.clear();
    const make = (name, monitor) => {
        const win = {...h.w, name, minimized: false, get_monitor: () => monitor,
            minimize() { win.minimized = true; }, unminimize() { win.minimized = false; },
            activate() { display.focus_window = win; app.focusChanged(); }};
        app.records.set(win, {space: 0});
        return win;
    };
    const left = make('left', 0), right = make('right', 1), other = make('other', 0);
    // GNOME focuses a window of display 1 once the focused window of display 2 is parked.
    right.minimize = () => { right.minimized = true; display.focus_window = left; app.focusChanged(); };
    right.activate();
    assert.equal(app.keyboardMonitor(), 1);
    app.switchSpace(1, app.keyboardMonitor());
    assert.equal(right.minimized, true);
    assert.equal(display.focus_window, left);
    assert.equal(app.keyboardMonitor(), 1, 'the emptied display stays the shortcut target');
    assert.equal(app.keyboardMonitor(), 1, 'asking again keeps it');
    app.switchSpace(0, app.keyboardMonitor());
    assert.equal(app.activeSpace(1), 0, 'the reverse shortcut returns display 2');
    assert.equal(left.minimized, false, 'display 1 keeps its windows');
    assert.equal(display.focus_window, right, 'the returning window takes the focus back');
    assert.equal(app.keyboardMonitor(), 1);
    app.switchSpace(1, app.keyboardMonitor());
    other.activate();
    assert.equal(app.keyboardMonitor(), 0, 'focusing another window makes its display the target');
});

function restartHarness() {
    const h = restoreHarness('master', []), {app} = h;
    app.switchItem = {setToggleState() {}};
    app.indicator = {add_style_class_name() {}, remove_style_class_name() {}};
    app.clearPinnedPlaceholders = () => {}; app.clearMotionGuides = () => {}; app.clearSpaceTransitions = () => {};
    app.cancelLinkedResizeFrame = () => {}; app.resetWindowScale = () => {};
    const open = h.open;
    h.open = (id, name) => {
        const win = open(id, name);
        win.minimized = false;
        win.minimize = () => { win.minimized = true; }; win.unminimize = () => { win.minimized = false; };
        win.activate = () => { h.shellDisplay.focus_window = win; };
        return win;
    };
    h.restart = () => { app.setRunning(false, true); app.setRunning(true, true); };
    return h;
}

test('windows of one app return to their own tiles after a restart', () => {
    const h = restartHarness(), {app} = h;
    const first = h.open('test.desktop', 'X1'), second = h.open('test.desktop', 'X2');
    app.groups.set('0:0:0', [second, first]); app.tile(true);
    assert.deepEqual(h.names(), ['X2', 'X1']);
    h.restart();
    assert.deepEqual(h.names(), ['X2', 'X1'], 'the windows do not change places');
    app.records.delete(second); app.tile(true);
    h.restart();
    assert.deepEqual(h.names(), ['X1'], 'a window closed meanwhile does not move the other');
    const other = h.open('test.desktop', 'X3');
    app.groups.set('0:0:0', [other, first]); app.tile(true);
    other.get_pid = () => 5000;
    app.setRunning(false, true); app.restoreTiles();
    assert.deepEqual(h.names(), [null, 'X1'], 'another window with the same number is not taken for it');
    other.get_monitor = () => 1; other.get_pid = () => 1234;
    app.groups.clear(); app.restoreTiles();
    assert.deepEqual(h.names(), [null, 'X1'], 'a window moved to another display is not brought back');
});

test('windows of a hidden Space are put aside again after a restart', () => {
    const h = restartHarness(), {app} = h;
    const shown = h.open('test.desktop', 'X1'), hidden = h.open('test.desktop', 'X2');
    app.switchSpace(1, 0);
    assert.equal(shown.minimized, true);
    Object.assign(app.records.get(hidden), {space: 1, parked: false}); hidden.minimized = false;
    app.groups.set('0:0:0', [shown]); app.groups.set('0:0:1', [hidden]); app.tile(true);
    app.switchSpace(0, 0);
    assert.equal(hidden.minimized, true);
    assert.equal(shown.minimized, false);
    app.setRunning(false, true);
    assert.equal(hidden.minimized, true, 'stopping keeps the hidden Space minimized');
    app.setRunning(true, true);
    assert.deepEqual(h.names(), ['X1']);
    assert.equal(hidden.minimized, true);
    assert.equal(app.records.get(hidden).space, 1);
    assert.deepEqual(Array.from(app.groups.get('0:0:1'), win => win.name), ['X2']);
    app.switchSpace(1, 0);
    assert.equal(hidden.minimized, false);
    assert.equal(shown.minimized, true);
});

test('a window from another display fills the empty tile of a custom layout it is aimed at', () => {
    const a = {id: 'a.desktop'}, b = {id: 'b.desktop'};
    const h = dragHarness({preset: 'custom', tiles: thirds, slotCount: 3, pinned: []}, () => [a, null, b]), app = h.app;
    h.shellMain.layoutManager.monitors[1] = {x: 800, y: 0, width: 800, height: 600};
    app.options = () => ({preset: 'custom', tiles: thirds, gap: 0, padding: 0});
    app.appId = w => w.id ?? 'test.desktop';
    app.records.set(a, {floating: false, space: 0}); app.records.set(b, {floating: false, space: 0});
    app.activeSpace = () => 0;
    h.w.move_to_monitor = value => h.monitor(value);
    h.monitor(1);
    app.grabBegin(h.w, 1);
    h.aim(h.rects(3)[1]);
    assert.equal(app.drag.target?.fill, true);
    assert.equal(app.previewLabel.text, 'Move here');
    assert.deepEqual(h.shown, h.rects(3)[1], 'the guide shows the tile that is filled');
    h.grab(false); app.grabEnd();
    assert.deepEqual(Array.from(app.groups.get('workspace')), [a, h.w, b], 'the custom layout keeps its three tiles');
});

// A drag of the harness window from a second display onto the first one.
function crossDisplayDrag(profile, slots, others = []) {
    const h = dragHarness(profile, slots), app = h.app;
    h.shellMain.layoutManager.monitors[1] = {x: 800, y: 0, width: 800, height: 600};
    app.appId = w => w.id ?? 'test.desktop';
    for (const other of others) app.records.set(other, {floating: false, space: 0});
    app.activeSpace = () => 0;
    h.w.move_to_monitor = value => h.monitor(value);
    h.monitor(1);
    app.grabBegin(h.w, 1);
    return h;
}

test('a window from another display takes the empty tile pinned for its app, even aimed elsewhere', () => {
    const other = {id: 'other.desktop'};
    const h = crossDisplayDrag({pinned: [null, 'test.desktop']}, () => [other, null], [other]), app = h.app;
    assert.equal(app.drag.monitor, 1);
    h.aim(h.rects(2)[1]);
    assert.equal(app.drag.target.fill, true);
    assert.equal(app.drag.target.index, 1);
    h.aim(h.rects(3)[0]);
    assert.equal(app.drag.target.fill, true, 'the first empty tile pinned for its app is chosen');
    assert.equal(app.drag.target.index, 1);
    assert.equal(app.previewLabel.text, 'Move here');
    assert.deepEqual(h.shown, h.rects(2)[1], 'the guide shows the tile that is filled');
    h.grab(false); app.grabEnd();
    assert.deepEqual(Array.from(app.groups.get('workspace')), [other, h.w]);
    assert.equal(h.record.monitor, 0);
});

test('a window from another display is announced as inserted, and a tile reserved for another app is not taken', () => {
    const other = {id: 'other.desktop'};
    const h = crossDisplayDrag({pinned: [null, 'reserved.desktop']}, () => [other, null], [other]), app = h.app;
    h.aim(h.rects(3)[0]);
    assert.equal(app.drag.target.window, other);
    assert.equal(app.drag.target.fill, undefined);
    assert.equal(app.previewLabel.text, 'Insert', 'nothing is swapped between displays');
    h.aim(h.rects(3)[1]);
    assert.equal(app.drag.blocked, true);
    assert.equal(app.drag.target, null);
    h.aim(h.rects(3)[0]);
    h.grab(false); app.grabEnd();
    assert.deepEqual(Array.from(app.groups.get('workspace')), [h.w, other, null]);
});

test('a window dropped on a tile that waits for a launch swaps with it and the launch follows', () => {
    const h = dragHarness({pinned: [], apps: ['test.desktop', 'other.desktop']}, w => [w, null]), app = h.app;
    const request = {monitor: 0, space: 0, workspace: h.w.get_workspace(), index: 1};
    app.pendingLayoutApps.set('other', [request]);
    app.activeSpace = () => 0;
    assert.equal(app.reservedPinnedSlot(0, 1), true, 'the keyboard swap still skips the waiting tile');
    app.grabBegin(h.w, 1);
    h.aim(h.rects(2)[1]);
    assert.equal(app.drag.blocked, false);
    assert.deepEqual({...app.drag.target}, {monitor: 0, index: 1, window: null, follow: true});
    assert.equal(app.previewLabel.text, 'Move here');
    h.grab(false); app.grabEnd();
    assert.deepEqual(Array.from(app.groups.get('workspace')), [null, h.w]);
    assert.equal(h.checkpoints, 1);
    assert.equal(request.index, 0, 'the launch waits in the tile the window left');
    assert.deepEqual(Array.from(app.profiles.profile.apps), ['other.desktop', 'test.desktop']);
    assert.deepEqual([...app.launchReservedTiles(0)], [0]);
    request.expired = true;
    assert.equal(app.reservedPinnedSlot(0, 0), false, 'the tile is free once the launch is given up');
});

test('from another display a tile that waits for a launch takes only a window of its app', () => {
    const profile = {pinned: [], apps: ['other.desktop', 'test.desktop']};
    const other = {id: 'other.desktop'};
    const h = crossDisplayDrag(profile, () => [other, null], [other]), app = h.app;
    const request = {monitor: 0, space: 0, workspace: h.w.get_workspace(), index: 1};
    app.pendingLayoutApps.set('test', [request]);
    const [x, y] = [h.rects(2)[1].x + 10, h.rects(2)[1].y + 10];
    assert.equal(app.dropFillSlot(0, h.w, x, y, true)?.index, 1);
    assert.equal(app.dropFillSlot(0, h.w, x, y, false), null, 'on its own display the launch follows instead');
    profile.apps[1] = 'third.desktop';
    app.pendingLayoutApps = new Map([['third', [request]]]);
    assert.equal(app.dropFillSlot(0, h.w, x, y, true), null);
    profile.apps[1] = 'test.desktop';
    app.pendingLayoutApps = new Map([['test', [request]]]);
    h.aim(h.rects(2)[1]);
    assert.equal(app.drag.target.fill, true);
    h.grab(false); app.grabEnd();
    assert.deepEqual(Array.from(app.groups.get('workspace')), [other, h.w]);
    assert.equal(app.pendingLayoutApps.size, 0, 'the launch of the filled tile is forgotten');
});

test('an OPEN ELSEWHERE card shows at once a window of another Space of its display', () => {
    const h = sharingHarness(), {app, w, record, launches} = h;
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    let activated = 0;
    w.activate = () => { activated++; };
    Object.assign(record, {space: 1, parked: true}); w.minimized = true;
    app.groups = new Map([['0:0:0', [null, null]], ['0:0:1', [w]]]);
    app.profiles['0:0'] = {preset: 'split', apps: [], pinned: [null, 'test.desktop']};
    app.profiles['0:1'] = {preset: 'full', apps: ['test.desktop'], pinned: []};
    const state = app.pinnedSlotState('test.desktop', 0, 0, 1).state;
    assert.equal(state, 'OPEN ELSEWHERE');
    app.activatePinnedPlaceholder({id: 'test.desktop', monitor: 0, space: 0, index: 1, window: null, state}, w.get_workspace());
    assert.equal(launches.length, 0, 'the app is not opened again');
    assert.equal(app.groups.get('0:0:0')[1], w);
    assert.equal(app.groups.get('0:0:1')[0], w, 'its other Space keeps it');
    assert.deepEqual([...app.windowSpaces(w)].sort(), [0, 1]);
    assert.equal(w.minimized, false);
    assert.equal(record.parked, false);
    assert.equal(activated, 1);
    assert.equal(app.history.length, 1, 'Undo takes it back');
});

test('an OPEN ELSEWHERE card opens a window for its tile when the app is on another display', () => {
    const h = sharingHarness(), {app, w, launches} = h;
    h.timers.clear();
    app.pendingLayoutApps = new Map(); app.updatePinnedPlaceholders = () => {};
    h.monitor(1);
    app.groups = new Map([['0:0:0', [null]]]);
    app.profiles['0:0'] = {preset: 'full', apps: [], pinned: ['test.desktop']};
    const entry = () => ({id: 'test.desktop', monitor: 0, space: 0, index: 0, window: null,
        state: app.pinnedSlotState('test.desktop', 0, 0, 0).state});
    assert.equal(entry().state, 'OPEN ELSEWHERE');
    app.activatePinnedPlaceholder(entry(), w.get_workspace());
    assert.deepEqual(launches, ['test.desktop']);
    assert.equal(entry().state, 'OPENING');
    assert.equal(app.groups.get('0:0:0')[0], null, 'the window of the other display is not moved');
    app.activatePinnedPlaceholder({...entry(), state: 'OPEN ELSEWHERE'}, w.get_workspace());
    assert.equal(launches.length, 1);
});

test('the window of a cancelled launch stays floating, for two minutes after the launch', () => {
    const cancelled = () => {
        const h = sharingHarness(), {app} = h, arrive = opensLater(h);
        h.timers.clear();
        app.pendingLayoutApps = new Map(); app.cancelledLaunches = []; app.updatePinnedPlaceholders = () => {};
        const apply = apps => app.applyProfiles([{monitor: 0, space: 0, preset: 'full', windows: [null],
            apps, pinned: [], preserveSlots: true}]);
        apply(['test.desktop']); apply([]);
        assert.equal(app.pendingLayoutApps.size, 0);
        assert.equal(app.cancelledLaunches.length, 1);
        const scheduled = [];
        app.eligible = () => true; app.schedule = compact => scheduled.push(compact);
        return {...h, arrive, scheduled};
    };
    let h = cancelled();
    h.arrive();
    assert.equal(h.app.claimLayoutWindow(h.w), false);
    assert.equal(h.app.floatCancelledLaunch(h.w), true);
    assert.equal(h.record.floating, true);
    assert.equal(h.scheduled.length, 1, 'the other windows are arranged without it');
    h.record.floating = false;
    assert.equal(h.app.floatCancelledLaunch(h.w), false, 'one window per cancelled launch');
    h = cancelled();
    h.app.appId = () => 'other.desktop';
    h.arrive();
    assert.equal(h.app.floatCancelledLaunch(h.w), false, 'a window of another app is tiled');
    h = cancelled();
    h.advance(121000); h.arrive();
    assert.equal(h.app.floatCancelledLaunch(h.w), false, 'after two minutes a window is tiled like any new one');
    assert.equal(h.record.floating, false);
});

test('a launch that follows its tile or gives up is not a cancelled one', () => {
    const h = secondTileHarness(), {app, w, advance} = h;
    app.applyProfiles([{monitor: 0, space: 0, preset: 'master', windows: [w, null, null],
        apps: [null, null, 'test.desktop'], pinned: [], preserveSlots: true}]);
    assert.equal((app.cancelledLaunches ?? []).length, 0);
    advance(121000);
    assert.equal(app.pendingLayoutApps.size, 0);
    assert.equal((app.cancelledLaunches ?? []).length, 0);
    const later = arrivingWindow(h, 60);
    assert.equal(app.floatCancelledLaunch(later), false);
});

test('a window answers for one pinned tile only, in Studio as on the cards', () => {
    const h = harness(), app = h.app;
    app.pendingLayoutApps = new Map();
    h.w.minimized = true;
    const used = new Set();
    const first = app.pinnedSlotState('test.desktop', 0, 0, 0, used);
    assert.equal(first.state, 'MINIMIZED');
    used.add(first.window);
    assert.equal(app.pinnedSlotState('test.desktop', 0, 0, 1, used).state, 'NO WINDOW');
    assert.match(fs.readFileSync(new URL('../lib/studio.js', import.meta.url), 'utf8'),
        /pinnedSlotState\(id, this\.monitor, this\.space, index, stateWindows\)/);
});

test('a New layout can save the app identity selected from an open window', () => {
    const {app} = harness();
    app.appId = () => 'WindowBackedApp'; app.savedLayouts = [];
    const id = app.saveNewLayout('Open window template', 'full', ['WindowBackedApp'], [null]);
    assert.equal(id, 'saved-layout-id');
    assert.equal(app.savedLayouts[0].apps[0], 'WindowBackedApp');
    assert.equal(app.saveNewLayout('Unknown identity', 'full', ['NotAnOpenApp'], [null]), false);
});

test('a window made floating takes the stack size, centred on its display, never maximized', () => {
    const h = harness(), app = h.app;
    let unmaximized = 0;
    h.w.unmaximize = () => { unmaximized++; h.w.flags = 0; };
    app.resetWindowScale = () => {};
    h.record.floating = true;
    // Alone in its stack: 60 % of the work area, centred, whatever its earlier size.
    app.placeFloating(h.w);
    assert.deepEqual(h.requests.at(-1), {type: 'resize', x: 160, y: 120, width: 480, height: 360});
    h.w.flags = 3;
    app.placeFloating(h.w);
    assert.equal(unmaximized, 1);
    assert.deepEqual(h.requests.at(-1), {type: 'resize', x: 160, y: 120, width: 480, height: 360});
});

test('a floating window of a secondary display, shown on every workspace, is still placed', () => {
    const h = harness(), app = h.app;
    app.resetWindowScale = () => {};
    // GNOME shows every workspace on secondary displays: such windows are stacked there.
    h.shellMain.layoutManager.primaryIndex = 1;
    h.w.is_on_all_workspaces = () => true;
    h.record.floating = true;
    app.placeFloating(h.w);
    assert.deepEqual(h.requests.at(-1), {type: 'resize', x: 160, y: 120, width: 480, height: 360});
    // On the primary display, a window shown on every workspace is not stacked,
    // but still centred alone at the stack size.
    h.shellMain.layoutManager.primaryIndex = 0;
    h.requests.length = 0;
    app.placeFloating(h.w);
    assert.deepEqual(h.requests.at(-1), {type: 'resize', x: 160, y: 120, width: 480, height: 360});
    assert.equal(app.floatingStackSignatures.size, 0);
});

test('floating stacks skip "Always floating" apps and hidden Spaces, and stop with tiling', () => {
    const h = harness(), app = h.app;
    app.resetWindowScale = () => {};
    h.record.floating = true;
    h.record.parked = true;
    app.placeFloating(h.w);
    assert.equal(h.requests.length, 0, 'a window of a hidden Space holds no step');
    h.record.parked = false;
    app.settings.get_strv = key => key === 'excluded-apps' ? ['test.desktop'] : [];
    app.syncFloatingStacks(true);
    assert.equal(h.record.stackOrder, null, 'an Always floating app leaves its stack');
    app.settings.get_strv = () => [];
    app.placeFloating(h.w);
    assert.ok(app.floatingStackCheck, 'the size check waits');
    let checked = false;
    app.syncFloatingStacks = () => { checked = true; };
    app.running = false;
    h.advance(800);
    assert.equal(checked, false, 'a size check after tiling stopped moves nothing');
});

test('a click on a title bar keeps a floating window in its stack', () => {
    const h = harness(), app = h.app;
    app.resetWindowScale = () => {};
    h.record.floating = true;
    app.placeFloating(h.w);
    h.commit(h.requests.at(-1));
    const order = h.record.stackOrder, before = h.requests.length;
    let synced = 0;
    const sync = app.syncFloatingStacks.bind(app);
    app.syncFloatingStacks = (...args) => { synced++; return sync(...args); };
    // GNOME starts a move grab on a plain click, and a keyboard one from the menu.
    for (const op of [1, 2]) {
        h.grab(true); app.grabBegin(h.w, op);
        h.grab(false); app.grabEnd();
    }
    assert.equal(h.record.stackOrder, order, 'the window keeps its step');
    assert.equal(synced, 0, 'no stack is placed again');
    assert.equal(h.requests.length, before);
    assert.equal(app.stackGrab, null);
    // A grab end that follows no grab changes nothing either.
    app.grabEnd();
    assert.equal(h.record.stackOrder, order);
});

test('a floating window moved or resized by hand leaves its stack', () => {
    for (const change of [{x: 260, y: 180}, {width: 400}]) {
        const h = harness(), app = h.app;
        app.resetWindowScale = () => {};
        h.record.floating = true;
        app.placeFloating(h.w);
        h.commit(h.requests.at(-1));
        let synced = 0;
        const sync = app.syncFloatingStacks.bind(app);
        app.syncFloatingStacks = (...args) => { synced++; return sync(...args); };
        const before = h.requests.length;
        h.grab(true); app.grabBegin(h.w, 1);
        h.commit(change);
        // A second grab beginning before the first one ended settles the first.
        if (change.width) app.grabBegin(h.w, 1);
        else { h.grab(false); app.grabEnd(); }
        assert.equal(h.record.stackOrder, null, 'the window leaves the stack');
        assert.equal(synced, 1, 'the rest of the stack closes up');
        assert.equal(h.requests.length, before, 'SnapTess no longer places it');
        assert.equal(app.stackGrab, null);
    }
});

test('the floating window the user holds is never moved or measured by its stack', () => {
    const h = harness(), app = h.app;
    app.resetWindowScale = () => {};
    h.record.floating = true;
    app.placeFloating(h.w);
    h.commit(h.requests.at(-1));
    const before = h.requests.length, rect = {...h.record.floatTarget};
    h.grab(true); app.grabBegin(h.w, 1);
    // The stack is placed again while the window is held: no request for it.
    app.syncFloatingStacks(true);
    assert.equal(h.requests.length, before, 'no request for the held window');
    // A resize by hand within the size check is not taken for a minimum.
    h.commit({width: rect.width + 200, height: rect.height + 100});
    h.advance(800);
    assert.equal(h.record.stackLearned, null, 'the held window is not measured');
    // Released where it was after a click: it takes its step then.
    h.commit(rect);
    h.grab(false); app.grabEnd();
    assert.equal(h.record.stackOrder != null, true, 'a click keeps it in the stack');
    // A request still in flight when the click began lands on its step: not a move by hand.
    const step = {...h.record.floatTarget};
    h.commit({x: step.x + 300, y: step.y + 200});
    h.grab(true); app.grabBegin(h.w, 1);
    h.commit(step);
    h.grab(false); app.grabEnd();
    assert.equal(h.record.stackOrder != null, true, 'landing on its step keeps it in the stack');
});

// A layout-launched app that restores its own maximized/fullscreen state.
function launchHarness({excluded = false} = {}) {
    const h = harness(), {app, w} = h;
    const calls = {unmaximize: 0, unfullscreen: 0, scheduled: 0};
    w.maximize = () => h.special(3, w.fullscreen);
    w.can_maximize = () => true;
    w.unmaximize = () => { calls.unmaximize++; h.special(0, w.fullscreen); };
    w.unmake_fullscreen = () => { calls.unfullscreen++; h.special(w.flags, false); };
    app.groups = new Map(); app.profiles = {}; app.pendingLayoutApps = new Map();
    app.updatePinnedPlaceholders = () => {}; app.publishPreviewState = () => {};
    app.persistWindowSharing = () => {}; app.profileKey = (monitor, space = 0) => `${monitor}:${space}`;
    if (excluded) app.settings.get_strv = key => key === 'excluded-apps' ? ['test.desktop'] : [];
    app.schedule = compact => {
        calls.scheduled++;
        app.cancel(app.pending);
        app.pending = app.later(110, () => { app.pending = 0; app.tile(compact, false, false); });
    };
    const pend = () => app.pendingLayoutApps.set('test', [{monitor: 0, space: 0, workspace: w.get_workspace()}]);
    return {...h, calls, pend};
}

test('a layout-launched window that starts maximized is released and tiled', () => {
    const h = launchHarness(), {app, w, record, calls} = h;
    h.special(3); h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    assert.equal(calls.unmaximize, 1);
    assert.equal(w.get_maximize_flags(), 0);
    h.advance(150);
    assert.equal(app.deferredRetile.size, 0, 'its display is tiled without waiting for a restore');
    assert.ok(record.tileRect, 'the released window is placed in a tile');
    assert.equal(record.restorePending, false);
    assert.ok(h.requests.some(request => request.type === 'resize'));
});

test('a layout-launched window that maximizes itself during the grace returns to its tile', () => {
    const h = launchHarness(), {app, w, record, calls} = h;
    h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    assert.equal(calls.unmaximize, 0);
    h.advance(150);
    const tile = {...record.tileRect};
    h.commit(tile);
    h.advance(1000);
    w.maximize();
    assert.equal(calls.unmaximize, 0, 'the release never runs inside the notify handler');
    h.advance(1);
    assert.equal(calls.unmaximize, 1, 'both maximize notifications cause one release');
    assert.equal(w.get_maximize_flags(), 0);
    h.advance(2000);
    assert.equal(record.restorePending, false);
    assert.deepEqual({...record.tileRect}, tile);
    assert.equal(app.deferredRetile.size, 0);
});

test('a handle maximize during the launch grace is kept on the first click', () => {
    const h = launchHarness(), {app, w, record, calls} = h;
    h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    h.advance(150);
    h.commit(record.tileRect);
    h.advance(500);
    app.toggleMaximize(w);
    h.advance(2000);
    assert.equal(calls.unmaximize, 0);
    assert.equal(w.get_maximize_flags(), 3);
    app.toggleMaximize(w);
    assert.equal(calls.unmaximize, 1, 'the handle restores it');
    assert.equal(record.userSpecial, false);
    w.maximize();
    h.advance(1);
    assert.equal(calls.unmaximize, 2, 'a later self-maximize within the grace is still released');
});

test('a handle maximize before the layout claim survives the claim', () => {
    const h = launchHarness(), {app, w, calls} = h;
    app.toggleMaximize(w);
    h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    h.advance(2000);
    assert.equal(calls.unmaximize, 0);
    assert.equal(w.get_maximize_flags(), 3);
});

test('a handle maximize that is not applied leaves the launch grace intact', () => {
    const h = launchHarness(), {app, w, record, calls} = h;
    h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    h.advance(150);
    h.commit(record.tileRect);
    const maximize = w.maximize, warn = console.warn, warnings = [];
    w.maximize = () => {};
    w.get_wm_class = () => 'test-app';
    console.warn = message => warnings.push(message);
    try {
        app.toggleMaximize(w);
        assert.equal(record.userSpecial, false);
        app.toggleMaximize(w);
    } finally { console.warn = warn; }
    assert.equal(warnings.length, 1, 'reported once per window');
    assert.match(warnings[0], /test-app/);
    w.maximize = maximize;
    w.maximize();
    h.advance(1);
    assert.equal(calls.unmaximize, 1, 'a later self-maximize within the grace is still released');
});

test('a handle maximize is kept even when the window reports it cannot maximize', () => {
    const h = launchHarness(), {app, w, record, calls} = h;
    h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    h.advance(150);
    h.commit(record.tileRect);
    w.can_maximize = () => false;
    app.toggleMaximize(w);
    h.advance(2000);
    assert.equal(calls.unmaximize, 0);
    assert.equal(w.get_maximize_flags(), 3);
});

// Mutter never makes a Wayland window ready once it is configured before its
// initial commit; such a window has no frame yet.
function unshownHarness() {
    const h = launchHarness(), {app, w} = h;
    const frameRect = w.get_frame_rect;
    w.get_frame_rect = () => ({x: 0, y: 0, width: 0, height: 0});
    app.records.delete(w);
    app.track(w, true);
    return {...h, record: app.records.get(w), show: () => { w.get_frame_rect = frameRect; h.notifyWindow('shown'); }};
}

test('a window that is not shown yet gets no geometry request and keeps its slot', () => {
    const h = unshownHarness(), {app, w, record, calls} = h;
    let moved = 0;
    w.move_to_monitor = () => { moved++; };
    assert.equal(record.unshown, true);
    app.tile(true, false, false);
    app.place(w, h.slot);
    app.requestWindowGeometry(w, 'test', h.slot);
    app.restore(w, {...h.slot, monitor: 0, maximized: 0, minimized: false});
    assert.deepEqual(h.requests, []);
    assert.equal(moved, 0);
    assert.equal(record.tileRect, null);
    assert.equal(record.original, null);
    assert.ok(app.groups.get(app.key(0)).includes(w), 'its slot is reserved');
    h.show();
    assert.equal(record.unshown, false);
    assert.equal(calls.scheduled, 1);
    h.advance(150);
    assert.ok(record.tileRect, 'placed once shown');
    assert.ok(h.requests.some(request => request.type === 'resize'));
    h.requests.length = 0; calls.scheduled = 0;
    h.notifyWindow('shown');
    assert.equal(calls.scheduled, 0, 'a later show does not retile');
});

test('a layout launch is claimed only once its window is shown', () => {
    const h = unshownHarness(), {app, w, record} = h;
    h.pend();
    assert.equal(app.claimLayoutWindow(w), false);
    assert.equal(app.pendingLayoutApps.get('test').length, 1, 'its destination stays reserved');
    h.show();
    assert.equal(app.pendingLayoutApps.has('test') && app.pendingLayoutApps.get('test').length > 0, false);
    assert.ok(record.launchReleaseUntil);
    h.advance(150);
    assert.ok(h.requests.some(request => request.type === 'resize'));
});

test('a window whose frame arrives before the show signal is placed without it', () => {
    const h = unshownHarness(), {app, w, record} = h;
    w.get_frame_rect = () => ({x: 10, y: 10, width: 300, height: 200});
    app.tile(true, false, false);
    assert.equal(record.unshown, false);
    assert.ok(h.requests.some(request => request.type === 'resize'));
});

test('a new window is released by its initial configure, before any frame', () => {
    const h = unshownHarness(), {app, w, record, calls} = h;
    h.pend();
    h.notifyWindow('configure');
    assert.equal(record.unshown, true, 'Mutter makes it ready only after the signal');
    assert.equal(app.claimLayoutWindow(w), false);
    h.advance(0);
    assert.equal(record.unshown, false);
    assert.ok(record.launchReleaseUntil, 'its layout launch is claimed');
    h.advance(150);
    assert.ok(h.requests.some(request => request.type === 'resize'));
    calls.scheduled = 0;
    h.notifyWindow('shown');
    assert.equal(calls.scheduled, 0);
});

test('a window that already exists when the extension loads is claimed without a frame', () => {
    const h = launchHarness(), {app, w} = h;
    w.get_frame_rect = () => ({x: 0, y: 0, width: 0, height: 0});
    app.records.delete(w);
    app.track(w);
    assert.equal(app.records.get(w).unshown, false);
    h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    assert.equal(app.pendingLayoutApps.has('test') && app.pendingLayoutApps.get('test').length > 0, false);
});

test('a window already shown when tracked is placed immediately', () => {
    const h = launchHarness(), {app, record} = h;
    assert.equal(record.unshown, false);
    app.tile(true, false, false);
    assert.ok(record.tileRect);
    assert.ok(h.requests.some(request => request.type === 'resize'));
});

test('a maximize after the launch grace is the user\'s and is kept', () => {
    const h = launchHarness(), {app, w, record, calls} = h;
    h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    h.advance(150);
    h.commit(record.tileRect);
    h.advance(4850);
    w.maximize();
    h.advance(2000);
    assert.equal(calls.unmaximize, 0);
    assert.equal(w.get_maximize_flags(), 3);
    app.tile(true, false, false);
    assert.equal(app.deferredRetile.has(app.key(0)), true, 'a user-maximized window still defers its display');
});

test('reserved slots come back as soon as a window leaves maximized', () => {
    const h = launchHarness(), {app, w, record} = h;
    let updates = 0;
    app.updatePinnedPlaceholders = () => { updates++; };
    h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    h.advance(150);
    h.commit(record.tileRect);
    h.advance(5000);
    w.maximize();
    h.advance(2000);
    updates = 0;
    h.special(0);
    assert.equal(record.restorePending, true, 'the restore transaction still runs');
    assert.ok(updates > 0, 'placeholders refresh without waiting for the restore');
});

test('a window not launched by a layout keeps its maximized state', () => {
    const h = launchHarness(), {w, calls} = h;
    w.maximize();
    h.advance(2000);
    assert.equal(calls.unmaximize, 0);
    assert.equal(w.get_maximize_flags(), 3);
});

test('a layout-launched fullscreen window leaves fullscreen and is tiled', () => {
    const h = launchHarness(), {app, w, record, calls} = h;
    h.special(0, true); h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    assert.equal(calls.unfullscreen, 1);
    assert.equal(calls.unmaximize, 0);
    assert.equal(w.fullscreen, false);
    h.advance(150);
    assert.ok(record.tileRect);
    assert.equal(app.deferredRetile.size, 0);
});

test('an excluded or floating layout-launched window is never released', () => {
    const h = launchHarness({excluded: true}), {app, w, calls} = h;
    h.special(3); h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    h.advance(1000);
    w.unmaximize(); calls.unmaximize = 0;
    w.maximize();
    h.advance(1000);
    assert.equal(calls.unmaximize, 0);
    assert.equal(w.get_maximize_flags(), 3);

    const f = launchHarness();
    f.pend();
    assert.equal(f.app.claimLayoutWindow(f.w), true);
    f.advance(150);
    f.record.floating = true;
    f.w.maximize();
    f.advance(1000);
    assert.equal(f.calls.unmaximize, 0);
    assert.equal(f.w.get_maximize_flags(), 3);
});

test('a layout-launched window is released at most three times', () => {
    const h = launchHarness(), {app, w, calls} = h;
    h.special(3); h.pend();
    assert.equal(app.claimLayoutWindow(w), true);
    for (let i = 0; i < 5; i++) { h.advance(300); w.maximize(); h.advance(1); }
    assert.equal(calls.unmaximize, 3);
    assert.equal(w.get_maximize_flags(), 3, 'an app that insists keeps its state');
});

function actionActor(name, eases) {
    return {name, visible: false, opacity: 255, translation_x: 0, translation_y: 0,
        show() { this.visible = true; }, hide() { this.visible = false; },
        remove_all_transitions() {}, ease(params) { eases.push([name, params]); },
        add_style_class_name() {}, remove_style_class_name() {}, set_style() {}, set_position() {}};
}

function windowActionsHarness(clientType) {
    const h = harness(), app = h.app, eases = [];
    h.w.get_client_type = () => clientType;
    h.shellDisplay.focus_window = h.w;
    app.settings.get_boolean = key => key === 'animations';
    app.visualDuration = base => base; app.visualMode = () => 0;
    app.windowActionHandle = actionActor('handle', eases);
    app.windowActions = actionActor('palette', eases);
    app.windowActionTooltip = actionActor('tooltip', eases);
    app.floatAction = {...actionActor('float', eases), child: {}};
    app.maximizeAction = {child: {}};
    app.applyWindowActionStyle = () => { app.actionPosition = 'left'; };
    app.stackWindowOverlays = () => {}; app.scheduleWindowActionsHide = () => {};
    app.windowActionsRect = () => ({x: 0, y: 0, width: 400, height: 300});
    app.windowActionPosition = () => ({x: 0, y: 0});
    return {...h, eases};
}

test('an X11 window fades its handle and palette like any other window', () => {
    const names = clientType => {
        const {app, eases} = windowActionsHarness(clientType);
        app.showWindowActionHandle(true); app.showWindowActions(); app.transitionWindowActionsToHandle();
        return eases.map(([name, params]) => [name, Object.keys(params).sort().join()]);
    };
    assert.deepEqual(names(1), names(0));
    assert.ok(names(1).length > 0);
});

test('an always-floating app offers no Float or Tile toggle and adds no Undo step', () => {
    const run = ruled => {
        const {app, record, requests} = windowActionsHarness(0);
        app.settings.get_strv = key => key === 'excluded-apps' && ruled ? ['test.desktop'] : [];
        let checkpoints = 0, sensitive = null;
        app.checkpoint = () => { checkpoints++; };
        app.tile = () => {}; app.validateTransformsAfterGrab = () => {};
        app.hideWindowActions = () => {}; app.showWindowActionHandle = () => {};
        app.groups = new Map(); app.history = []; app.redoHistory = [];
        app.floatItem = {setSensitive(value) { sensitive = value; }};
        app.showWindowActions();
        const palette = {tooltip: app.floatAction._snaptessTooltip, name: app.floatAction.accessible_name,
            opacity: app.floatAction.opacity, icon: app.floatAction.child.icon_name};
        app.updateMenuSensitivity();
        app.toggleFloating();
        return {palette, sensitive, checkpoints, floating: record.floating, moved: requests.length};
    };
    assert.deepEqual(run(true), {palette: {tooltip: 'Always floating (app rule)', name: 'Always floating (app rule)',
        opacity: 128, icon: 'view-grid-symbolic'}, sensitive: false, checkpoints: 0, floating: false, moved: 0});
    const plain = run(false);
    assert.deepEqual(plain.palette, {tooltip: 'Float window', name: 'Float or tile window', opacity: 255,
        icon: 'window-pop-out-symbolic'});
    assert.equal(plain.sensitive, true);
    assert.equal(plain.checkpoints, 1);
    assert.equal(plain.floating, true);
});

test('fadeWindowActions and setRunning are called with the arguments they read', () => {
    // fadeWindowActions no longer depends on the window, and setRunning has no
    // silent mode: a leftover argument would suggest a rule that does not exist.
    const text = fs.readFileSync(new URL('../runtime.js', import.meta.url), 'utf8');
    assert.match(text, /^ {4}fadeWindowActions\(\) \{$/m, 'fadeWindowActions takes no argument');
    assert.match(text, /^ {4}setRunning\(value\) \{$/m, 'setRunning takes only value');
    const fades = [...text.matchAll(/this\.fadeWindowActions\(([^)]*)\)/g)];
    assert.ok(fades.length >= 3);
    for (const [call, args] of fades) assert.equal(args, '', call);
    const runs = [...text.matchAll(/\.setRunning\(([^()]*(?:\([^()]*\))?[^()]*)\)/g)];
    assert.ok(runs.length > 0);
    for (const [call, args] of runs) assert.doesNotMatch(args, /,/, call);
});

test('the spring curve never drives an opacity fade but keeps the palette slide', () => {
    const {app, eases} = windowActionsHarness(0);
    delete app.visualMode;
    app.settings.get_string = key => key === 'animation-curve' ? 'spring' : '';
    app.showWindowActionHandle(true); app.showWindowActions(); app.transitionWindowActionsToHandle();
    const fades = eases.filter(([, params]) => 'opacity' in params);
    assert.equal(fades.length, 3);
    for (const [name, params] of fades)
        assert.equal(params.mode, 2, `${name} fades without overshoot`);
    const slides = eases.filter(([, params]) => 'translation_x' in params);
    assert.equal(slides.length, 2);
    for (const [, params] of slides) {
        assert.equal(params.mode, 4, 'the slide keeps the spring');
        assert.equal('opacity' in params, false);
    }
    app.settings.get_string = key => key === 'animation-curve' ? 'linear' : '';
    assert.equal(app.fadeMode(), app.visualMode());
});

test('every opacity ease uses the non-overshooting fade curve', () => {
    // Guards the fades the window action test cannot reach (Space transition,
    // move guide, border, swap guides, Studio): a spring overshoots 255.
    for (const file of ['../runtime.js', '../lib/studio.js']) {
        const text = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
        let fades = 0;
        for (let start = text.indexOf('.ease({'); start >= 0; start = text.indexOf('.ease({', start + 1)) {
            let depth = 0, end = start + '.ease('.length;
            for (; end < text.length; end++) {
                if (text[end] === '{') depth++;
                else if (text[end] === '}' && --depth === 0) break;
            }
            const params = text.slice(start, end + 1);
            if (!/\bopacity\s*:/.test(params)) continue;
            fades++;
            const line = text.slice(0, start).split('\n').length;
            assert.match(params, /\bmode:\s*this\.(?:extension\.)?fadeMode\(\)/,
                `${file}:${line} fades with the non-overshooting curve`);
        }
        assert.ok(fades > 0, `${file} has opacity fades`);
    }
});

test('a Wayland window keeps its handle and palette fades', () => {
    const {app, eases} = windowActionsHarness(0);
    app.showWindowActionHandle(true);
    assert.deepEqual(eases.map(([name, params]) => [name, params.opacity]), [['handle', 255]]);
    app.showWindowActions();
    assert.equal(app.windowActions.opacity, 0, 'palette fades in');
    assert.deepEqual(eases.at(-1)[0], 'palette');
    app.transitionWindowActionsToHandle();
    assert.equal(app.windowActions.visible, true, 'palette fades out before hiding');
    assert.equal(eases.at(-1)[1].opacity, 0);
});
