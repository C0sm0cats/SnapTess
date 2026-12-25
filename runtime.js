import {paddingOptions, animationDuration, borderOptions} from './lib/appearance.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {layout, autoLayout, PRESETS, capacity, fitMinimumSize, largerSize, frameScalePivot, nearestSlot, directionalFocusSlot, reconcileSlots,
    activePinnedSlots, reserveAppSlots, edgeNeighbors, swapNeighbor, advanceLinkedResize, resizedLayout, resizeOffsets, validCustomTiles, fitCustomSlots, floatingStack} from './lib/layout.js';
import {validSavedLayout} from './lib/archive.js';
import {Studio} from './lib/studio.js';
import {LayoutSwitcher} from './lib/layout-switcher.js';
import {WindowBorder} from './lib/window-border.js';
import {radiusFromPixels, radiusStyle, plausibleWindowRadius, visualFrameRect} from './lib/window-radius.js';
import {actionStyle, actionHandleSize, actionPaletteSize, actionHandleIcon, actionSlide, actionPlacement,
    actionTooltipPlacement, actionHandleStyle, actionPaletteStyle, horizontalActions} from './lib/window-actions.js';

const RUNTIME_REVISION = 117;
const RESTORE_STABILIZE_MS = 1400;
const RESTORE_QUIET_MS = 120;
const MAX_RESTORE_MOVES = 8;
const MAX_SIZE_REPAIRS = 2;
const MAX_KNOWN_FIT_REPAIRS = 8;
const SIZE_REJECTION_GRACE_MS = 1800;
const SIZE_MISMATCH_STABLE_MS = 600;
const RAPID_LAYOUT_WINDOW_MS = 5000;
const RAPID_LAYOUT_SETTLE_MS = 6000;
const LAUNCH_RELEASE_GRACE_MS = 5000;
// The action handle opens its palette only after the pointer rests on it, so
// a pointer passing over the window edge never leaves Close under it.
const ACTION_HANDLE_HOVER_MS = 300;
// A single-instance app with a window already open may never open another:
// a pinned tile then shows its card as ready to click again, and an unpinned
// tile, which waits longer, is released.
const PINNED_LAUNCH_EXPIRY_MS = 30000;
const UNPINNED_LAUNCH_EXPIRY_MS = 120000;
// Reserves a tile whose app is opening. It matches no window: only the window
// that claims the launch fills the tile.
const LAUNCHING = Symbol('launching');
const appKey = id => (id ?? '').toLowerCase().replace(/\.desktop$/i, '');
const MAX_LAUNCH_RELEASES = 3;
const copyPendingLaunches = pending => new Map([...(pending ?? [])].map(([id, requests]) => [id,
    requests.map(request => ({...request, targets: request.targets?.map(target => ({...target})),
        ...(request.known ? {known: new Set(request.known)} : {})}))]));
// Deep equality of checkpoint values: maps, sets, arrays and plain objects by
// content, windows and other objects by identity.
const sameState = (a, b) => {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const tag = Object.prototype.toString.call(a);
    if (tag !== Object.prototype.toString.call(b)) return false;
    if (tag === '[object Map]') return a.size === b.size &&
        [...a].every(([key, value]) => b.has(key) && sameState(value, b.get(key)));
    if (tag === '[object Set]') return a.size === b.size && [...a].every(value => b.has(value));
    if (Array.isArray(a)) return a.length === b.length && a.every((value, i) => sameState(value, b[i]));
    const plain = value => { const proto = Object.getPrototypeOf(value); return !proto || !Object.getPrototypeOf(proto); };
    if (!plain(a) || !plain(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
        keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && sameState(a[key], b[key]));
};
// Whether two checkpoints hold the same arrangement, so that a step between
// them would undo nothing.
const sameCheckpoint = (a, b) => Boolean(a && b) && a.profiles !== undefined && b.profiles !== undefined &&
    sameState({...a, profiles: JSON.parse(a.profiles)}, {...b, profiles: JSON.parse(b.profiles)});
const VISUAL = Object.freeze({quick: 140, move: 210, space: 230, osd: 1300, inset: 7});

export default class SnapTess extends Extension {
    enable() {
        try {
            const [, bytes] = this.dir.get_child('package.json').load_contents(null);
            this.releaseVersion = JSON.parse(new TextDecoder().decode(bytes)).version ?? null;
        } catch {
            this.releaseVersion = null;
        }
        this.settings = this.getSettings();
        this.settings.reset('preview-state');
        // A Preferences window that closed mid-recording cannot leave the shortcuts off.
        this.settings.reset('shortcut-recording');
        this.shortcutsSuspended = false;
        this.running = false;
        this.records = new Map();
        this.groups = new Map();
        this.spaces = new Map();
        this.connections = [];
        this.sources = new Set();
        this.history = [];
        this.redoHistory = [];
        this.pendingCompact = false;
        this.deferredRetile = new Set();
        this.tiledAreas = new Map();
        this.busy = false;
        this.radiusReadbackReady = false;
        this.focusRadiusGeneration = 0;
        this.focusRadiusLater = 0;
        this.drag = null;
        this.resizeGrab = null;
        this.resizeLater = 0;
        this.linkedFitLater = 0;
        this.linkedResizeProfileWrite = null;
        this.swapMode = false;
        this.borderSwapActive = false;
        this.loadProfiles();
        this.loadSavedLayouts();
        this.deletedLayouts = [];
        this.restorePendingLaunches();
        this.pinnedPlaceholders = new Map();
        this.indicator = new PanelMenu.Button(0.0, 'SnapTess');
        this.icon = new Gio.FileIcon({file: this.dir.get_child('icons/snaptess-symbolic.svg')});
        this.indicator.add_child(new St.Icon({gicon: this.icon, style_class: 'system-status-icon'}));
        Main.panel.addToStatusArea(this.uuid, this.indicator);
        this.statusItem = new PopupMenu.PopupMenuItem('', {reactive: false, style_class: 'snaptess-panel-status'});
        this.indicator.menu.addMenuItem(this.statusItem);
        this.switchItem = new PopupMenu.PopupSwitchMenuItem('Tiling', false);
        this.switchItem.connect('toggled', (_item, value) => this.setRunning(value));
        this.indicator.menu.addMenuItem(this.switchItem);
        this.indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.monitorSection = new PopupMenu.PopupMenuSection();
        this.monitorMenus = [];
        this.indicator.menu.addMenuItem(this.monitorSection);
        this.rebuildMonitorMenus();
        this.indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.focusHeading = new PopupMenu.PopupMenuItem('Focused window', {reactive: false,
            style_class: 'snaptess-menu-heading'});
        this.indicator.menu.addMenuItem(this.focusHeading);
        this.floatItem = this.indicator.menu.addAction('Float / tile focused window', () => this.toggleFloating());
        this.swapItem = this.indicator.menu.addAction('Swap focused window', () => this.toggleSwap());
        this.swapItem.accessible_name = 'Swap focused window. Arrows move, Enter accepts, Escape cancels.';
        this.undoItem = this.indicator.menu.addAction('Undo last arrangement', () => this.undo());
        this.redoItem = this.indicator.menu.addAction('Redo last arrangement', () => this.redo());
        this.indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.arrangeItem = this.indicator.menu.addAction('Arrange again', () => this.arrangeAgain());
        this.layoutSwitcherItem = this.indicator.menu.addAction('Change layout…', () => this.openLayoutSwitcher());
        this.studioItem = this.indicator.menu.addAction('Layout Studio…', () => this.openStudio());
        this.indicator.menu.addAction('Preferences', () => this.openPreferences());
        this.indicator.menu.connect('open-state-changed', (_menu, open) => { if (open) this.updateMenuSensitivity(); });
        this.border = new WindowBorder();
        this.previewContent = new St.BoxLayout({style_class: 'snaptess-target-content'});
        this.preview = new St.Bin({style_class: 'snaptess-target-ghost', reactive: false,
            visible: false, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
            child: this.previewContent});
        this.previewLabel = new St.Label({style_class: 'snaptess-preview-label', reactive: false, visible: false});
        this.swapFromGuide = new St.Widget({style_class: 'snaptess-source-ghost', reactive: false, visible: false});
        this.swapToGuide = new St.Widget({style_class: 'snaptess-target-ghost', reactive: false, visible: false});
        this.swapArrow = new St.Label({style_class: 'snaptess-swap-arrow', reactive: false, visible: false});
        // Swap mode arrows, one per neighboring window; created on demand.
        this.swapHints = new Map([['left', []], ['right', []], ['up', []], ['down', []]]);
        this.windowActions = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
            style_class: 'snaptess-window-actions', reactive: true, visible: false,
            ...actionPaletteSize('left')});
        this.windowActionTooltip = new St.Label({style_class: 'snaptess-window-action-tooltip',
            reactive: false, visible: false});
        this.windowActionHandle = new St.Button({style_class: 'snaptess-window-action-handle',
            accessible_name: 'Show window actions', reactive: true, can_focus: true,
            visible: false, ...actionHandleSize('left'),
            child: new St.Icon({icon_name: actionHandleIcon('left'), icon_size: 12})});
        this.actionPosition = 'left';
        this.windowActionHandle.connect('enter-event', () => this.scheduleWindowActionsReveal());
        this.windowActionHandle.connect('leave-event', () => this.cancelWindowActionsReveal());
        this.windowActionHandle.connect('clicked', () => this.showWindowActions());
        const actionButton = (name, icon, callback, style = '') => {
            const actor = new St.Button({style_class: `snaptess-window-action ${style}`.trim(),
                accessible_name: name, can_focus: true, reactive: true, width: 36, height: 36,
                child: new St.Icon({icon_name: icon, icon_size: 17})});
            actor.connect('clicked', callback);
            actor._snaptessTooltip = name;
            actor.connect('enter-event', () => this.showWindowActionTooltip(actor));
            actor.connect('leave-event', () => this.windowActionTooltip.hide());
            this.windowActions.add_child(actor);
            return actor;
        };
        this.floatAction = actionButton('Float or tile window', 'window-pop-out-symbolic', () => {
            this.toggleFloating();
        });
        this.minimizeAction = actionButton('Minimize window', 'window-minimize-symbolic', () => {
            const w = global.display.focus_window;
            if (this.records.has(w)) w.minimize();
            this.hideWindowActions();
        });
        this.maximizeAction = actionButton('Maximize or restore window', 'window-maximize-symbolic', () => {
            const w = global.display.focus_window;
            if (!this.records.has(w)) return;
            this.toggleMaximize(w);
            this.hideWindowActions();
            if (global.display.focus_window === w) this.queueWindowActions(w, 180);
        });
        this.closeAction = actionButton('Close window', 'window-close-symbolic', () => {
            const w = global.display.focus_window;
            if (this.records.has(w)) w.delete(global.get_current_time());
            this.hideWindowActions();
        }, 'danger');
        this.windowActions.connect('enter-event', () => { this.cancel(this.actionsTimer); this.actionsTimer = 0; });
        this.windowActions.connect('leave-event', () => this.scheduleWindowActionsHide(350));
        // Keep the focus outline with window content. Shell chrome (panel,
        // Dash-to-Dock, OSDs) must always paint above it.
        global.window_group.add_child(this.border);
        global.window_group.add_child(this.windowActionHandle);
        global.window_group.add_child(this.windowActions);
        global.window_group.add_child(this.windowActionTooltip);
        this.motionGuides = new Set();
        this.spaceTransitions = new Set();
        this.spaceDots = new Set();
        Main.layoutManager.addChrome(this.preview);
        Main.layoutManager.addChrome(this.previewLabel);
        Main.layoutManager.addChrome(this.swapFromGuide);
        Main.layoutManager.addChrome(this.swapToGuide);
        Main.layoutManager.addChrome(this.swapArrow);
        try {
            this.interfaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            this.connect(this.interfaceSettings, 'changed::accent-color', () => this.refreshAccentStyles());
        } catch { this.interfaceSettings = null; }
        try {
            // Also emitted once the Shell has recomputed its accent color.
            this.connect(St.ThemeContext.get_for_stage(global.stage), 'changed', () => {
                for (const w of this.records.keys()) this.invalidateWindowRadius(w, true);
                this.refreshAccentStyles();
            });
        } catch { /* theme context may not expose a change signal */ }
        this.bindings = {
            toggle: () => this.setRunning(!this.running), retile: () => this.arrangeAgain(),
            studio: () => this.openStudio(), 'layout-switcher': () => this.openLayoutSwitcher(),
            floating: () => this.toggleFloating(),
            'focus-left': () => this.focusDirection('left'), 'focus-right': () => this.focusDirection('right'),
            'focus-up': () => this.focusDirection('up'), 'focus-down': () => this.focusDirection('down'),
            swap: () => this.toggleSwap(), undo: () => this.undo(), redo: () => this.redo(),
            'space-1': () => this.switchSpace(0, this.keyboardMonitor()),
            'space-2': () => this.switchSpace(1, this.keyboardMonitor()),
            'space-3': () => this.switchSpace(2, this.keyboardMonitor()),
        };
        this.addKeybindings();
        this.connect(global.display, 'window-created', (_d, w) => {
            this.track(w, true);
            for (const delay of [160, 500, 1200]) this.later(delay, () => {
                if (!this.records.has(w) || this.awaitingShow(w)) return;
                if (!this.claimLayoutWindow(w) && !this.floatCancelledLaunch(w)) this.schedule(true);
            });
        });
        this.connect(global.display, 'notify::focus-window', () => this.focusChanged());
        this.connect(global.display, 'restacked', () => this.windowsRestacked());
        this.connect(global.display, 'grab-op-begin', (_d, w, op) => this.grabBegin(w, op));
        this.connect(global.display, 'grab-op-end', () => this.grabEnd());
        this.connect(global.display, 'workareas-changed', () => this.workareasChanged());
        this.connect(global.workspace_manager, 'active-workspace-changed', () => {
            this.expirePendingLaunches();
            this.exitSwap(); this.hideGuides(); this.clearPinnedPlaceholders(); this.schedule(true);
        });
        this.connect(Main.layoutManager, 'monitors-changed', () => this.monitorsChanged());
        // Swap mode holds a modal grab that would sit under the overview and keep the keyboard.
        this.connect(Main.overview, 'showing', () => { this.exitSwap(); this.hideGuides(); this.clearPinnedPlaceholders(); });
        this.connect(Main.overview, 'hidden', () => { this.schedule(false); this.updateBorder(); this.resumeWindowActions(); });
        this.connect(this.settings, 'changed', (_s, key) => this.settingsChanged(key));
        // metadata.json keeps SnapTess enabled on the lock screen, so locking
        // keeps the arrangement and its Spaces; only the UI is put away.
        this.locked = false;
        this.connect(Main.sessionMode, 'updated', () => this.sessionModeChanged());
        for (const actor of global.get_window_actors()) {
            this.track(actor.meta_window);
            if (this.records.has(actor.meta_window)) this.claimLayoutWindow(actor.meta_window);
        }
        this.updatePanelStatus();
        this.refreshAccentStyles();
        this.sessionModeChanged();
        this.writeRuntimeStatus();
    }

    sessionModeChanged() {
        const locked = Boolean(Main.sessionMode.isLocked);
        if (locked === this.locked) return;
        this.locked = locked;
        this.indicator.container.visible = !locked;
        if (locked) {
            this.indicator.menu.close();
            this.layoutSwitcher?.dialog.destroy(); this.layoutSwitcher = null;
            this.studio?.dialog.destroy(); this.studio = null;
            this.exitSwap(false);
            this.hideGuides(); this.clearPinnedPlaceholders();
            this.clearMotionGuides();
            return;
        }
        this.updateBorder();
        this.resumeWindowActions();
        this.updatePinnedPlaceholders();
        // A fixed dock gives its space back at unlock; windows tiled while it
        // was gone, e.g. after a screen wake, follow it now.
        this.workareasChanged();
    }

    connect(object, signal, callback) {
        const id = object.connect(signal, callback);
        this.connections.push([object, id]);
        return id;
    }

    addKeybindings() {
        for (const [name, callback] of Object.entries(this.bindings))
            Main.wm.addKeybinding(name, this.settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL, callback);
    }

    // Preferences records a shortcut: let the combination reach it instead of
    // running the action. The focus leaving the recording window resumes them.
    syncShortcutRecording() {
        const recording = this.settings.get_boolean('shortcut-recording');
        if (recording === this.shortcutsSuspended) return;
        this.shortcutsSuspended = recording;
        if (recording) {
            this.recordingWindow = global.display.focus_window;
            for (const name of Object.keys(this.bindings)) Main.wm.removeKeybinding(name);
        } else {
            this.recordingWindow = null;
            this.addKeybindings();
        }
    }

    settingsChanged(key) {
        if (key === 'preview-state') return;
        if (key === 'shortcut-recording') { this.syncShortcutRecording(); return; }
        if (key === 'active-border' || key.startsWith('border-')) { this.updateBorder(); return; }
        if (key === 'animations' || key.startsWith('animation-')) return;
        if (key === 'profiles') {
            const value = this.settings.get_string('profiles');
            // dconf or a settings reset can write this key from outside. Undo and Redo
            // would write back the profiles of their checkpoints and erase the outside
            // ones, so an outside write clears both histories, as stopping tiling does.
            // An outside write never rearranges the desktop: it applies at the next arrangement.
            const external = value !== this.profilesWrite && value !== JSON.stringify(this.profiles);
            this.loadProfiles();
            const linkedResizeWrite = value === this.linkedResizeProfileWrite;
            this.linkedResizeProfileWrite = null;
            if (external) {
                this.history = []; this.redoHistory = [];
                this.updateMenuSensitivity();
                return;
            }
            if (linkedResizeWrite) return;
        }
        if (key === 'saved-layouts') { this.loadSavedLayouts(); return; }
        if (key.startsWith('window-action-')) { this.refreshWindowActions(); return; }
        this.schedule(true);
    }

    visualDuration(base = VISUAL.quick) { return animationDuration(this.settings, base); }

    visualMode() {
        return ({linear: Clutter.AnimationMode.LINEAR,
            'ease-in-out': Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            spring: Clutter.AnimationMode.EASE_OUT_BACK})[this.settings.get_string('animation-curve')]
            ?? Clutter.AnimationMode.EASE_OUT_QUAD;
    }

    // Opacity wraps around as an 8-bit value: an overshooting curve (spring)
    // would flash a fading actor, so fades never overshoot. Motion keeps it.
    fadeMode() {
        const mode = this.visualMode();
        return mode === Clutter.AnimationMode.EASE_OUT_BACK ? Clutter.AnimationMode.EASE_OUT_QUAD : mode;
    }

    later(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this.sources.delete(id);
            try { callback(); } catch (error) { console.error(`[SnapTess] ${error.stack}`); }
            return GLib.SOURCE_REMOVE;
        });
        this.sources.add(id);
        return id;
    }

    cancel(id) {
        if (id && this.sources.delete(id)) GLib.Source.remove(id);
    }

    writeRuntimeStatus() {
        try {
            const dir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'snaptess']);
            GLib.mkdir_with_parents(dir, 0o700);
            GLib.file_set_contents(GLib.build_filenamev([dir, 'runtime-status.json']), JSON.stringify({
                release_version: this.releaseVersion ?? null,
                extension_version: this.metadata.version ?? null,
                loader_version: this.loaderVersion ?? null,
                runtime_revision: RUNTIME_REVISION,
                runtime_uri: import.meta.url,
                loaded_at: new Date().toISOString(),
            }, null, 2));
        } catch (error) {
            console.error(`[SnapTess] cannot write runtime status: ${error.stack ?? error}`);
        }
    }

    isOwnPreferences(w) {
        if (!['SnapTess', 'SnapTess Preferences'].includes(w?.get_title?.())) return false;
        return [w.get_gtk_application_id?.(), w.get_wm_class?.()].some(id =>
            id?.replace(/\.desktop$/i, '').toLowerCase() === 'org.gnome.shell.extensions');
    }

    eligible(w) {
        // GNOME marks windows on secondary displays as spanning workspaces when
        // workspaces are primary-display-only; they are still ordinary windows.
        return w && !this.isOwnPreferences(w) && w.get_window_type() === Meta.WindowType.NORMAL && !w.is_override_redirect() &&
            !w.skip_taskbar && (!w.is_on_all_workspaces() ||
                w.get_monitor() !== Main.layoutManager.primaryIndex);
    }

    appId(w) {
        const app = Shell.WindowTracker.get_default().get_window_app(w);
        if (app && !app.is_window_backed()) return app.get_id();
        return this.launchedDesktopId(w) ?? this.executableDesktopId(w) ?? w.get_wm_class() ?? '';
    }

    windowApp(w) {
        const tracked = Shell.WindowTracker.get_default().get_window_app(w);
        if (tracked && !tracked.is_window_backed()) return tracked;
        const id = this.launchedDesktopId(w) ?? this.executableDesktopId(w);
        return id ? Shell.AppSystem.get_default().lookup_app(id) ?? tracked : tracked;
    }

    // The app of a saved or pinned ID: its desktop entry, or else the app of an
    // open window with that ID, so a window without one keeps its icon and name.
    appForId(id) {
        if (!id || typeof id !== 'string') return null;
        const appSystem = Shell.AppSystem.get_default();
        const app = appSystem.lookup_app(id) ?? (id.endsWith('.desktop') ? null : appSystem.lookup_app(`${id}.desktop`));
        if (app) return app;
        const normalize = value => (value ?? '').replace(/\.desktop$/i, '').toLowerCase();
        const w = [...(this.records?.keys() ?? [])].find(item => normalize(this.appId(item)) === normalize(id));
        return w ? this.windowApp(w) : null;
    }

    launchedDesktopId(w) {
        this.desktopIdByWindow ??= new WeakMap();
        if (this.desktopIdByWindow.has(w)) return this.desktopIdByWindow.get(w);
        let id = null;
        const pid = w.get_pid?.();
        if (!(pid > 0)) return null;
        try {
            const [ok, bytes] = GLib.file_get_contents(`/proc/${pid}/environ`);
            if (ok) {
                const entries = new TextDecoder().decode(bytes).split('\0');
                const launchedPid = entries.find(entry => entry.startsWith('GIO_LAUNCHED_DESKTOP_FILE_PID='))
                    ?.slice('GIO_LAUNCHED_DESKTOP_FILE_PID='.length);
                const path = entries.find(entry => entry.startsWith('GIO_LAUNCHED_DESKTOP_FILE='))
                    ?.slice('GIO_LAUNCHED_DESKTOP_FILE='.length);
                const candidate = path?.split('/').at(-1);
                if (launchedPid === String(pid) && path?.startsWith('/') &&
                    candidate?.endsWith('.desktop') && Shell.AppSystem.get_default().lookup_app(candidate))
                    id = candidate;
            }
        } catch { /* Some clients do not expose their launch environment. */ }
        this.desktopIdByWindow.set(w, id);
        return id;
    }

    executableDesktopId(w) {
        this.executableIdByWindow ??= new WeakMap();
        if (this.executableIdByWindow.has(w)) return this.executableIdByWindow.get(w);
        let id = null;
        const pid = w.get_pid?.();
        const wmClass = w.get_wm_class?.()?.toLowerCase().split('.').at(-1);
        if (pid > 0 && wmClass) {
            try {
                const executable = GLib.path_get_basename(GLib.file_read_link(`/proc/${pid}/exe`)).toLowerCase();
                if (executable === wmClass) {
                    const matches = Shell.AppSystem.get_default().get_installed().filter(info =>
                        GLib.path_get_basename(info.get_executable?.() ?? '').toLowerCase() === executable);
                    if (matches.length === 1) id = matches[0].get_id();
                }
            } catch { /* Process or desktop entry may have disappeared. */ }
        }
        this.executableIdByWindow.set(w, id);
        return id;
    }

    matchesAppRule(w, key) {
        const normalize = value => typeof value === 'string'
            ? value.trim().replace(/\.desktop$/i, '').toLowerCase() : '';
        const identifiers = new Set([this.appId(w), w.get_wm_class?.()].map(normalize).filter(Boolean));
        return this.settings.get_strv(key).some(value => identifiers.has(normalize(value)));
    }

    isSpecialWindow(w) {
        return Boolean(w?.fullscreen || w?.get_maximize_flags?.());
    }

    // A Wayland window configured before its initial commit is never made
    // ready by Mutter, which then ignores every later maximize. A new window
    // without a frame waits for its initial configure or its first show.
    awaitingShow(w, record = this.records.get(w)) {
        if (!record?.unshown) return false;
        const frame = w.get_frame_rect();
        if (frame.width > 0 && frame.height > 0) record.unshown = false;
        return record.unshown;
    }

    track(w, created = false) {
        if (!this.eligible(w) || this.records.has(w)) return;
        const frame = w.get_frame_rect();
        const record = {original: null, floating: false, space: this.activeSpace(w.get_monitor(), w.get_workspace()),
            parked: false, restoreParked: false, signals: [], monitor: w.get_monitor(), tileRect: null,
            visualScale: 1, scaleTimer: 0, linkedResizePending: false,
            linkedResizeEligible: false, linkedResizeScale: false,
            backingRect: null, scaleMinimum: null, learnedMinimum: null, backingRepairSent: false, scaleNegotiated: false, placementMoves: 0, placing: false, restoreStarted: false, restoreMoves: 0, userSpecial: false,
            unshown: created && !(frame.width > 0 && frame.height > 0),
            sizeRepairs: 0, sizeRejectUntil: 0, mismatchSize: null, mismatchSince: 0, repairResetTimer: 0,
            lastTileChangeAt: 0, rapidLayoutRecovery: false, nativeFitSizes: [],
            windowRadius: null, activeWindowRadius: null, radiusDirty: true, radiusAttempts: 0, radiusPending: false,
            radiusTimer: 0, radiusTimerDelay: 0,
            radiusFallbackTimer: 0, radiusFallbackReady: false,
            radiusMonitor: w.get_monitor(), radiusGeneration: 0, radiusActorSignal: 0, actorDestroySignal: 0,
            borderActorSignals: [],
            traceUntil: 0, traceSignals: [], traceTimer: 0, requestSequence: 0, effectActor: null, effectSignal: 0, specialState: this.isSpecialWindow(w),
            restorePending: false, restoreTimer: 0, settleTimer: 0, restoreUntil: 0, restoreQuietUntil: 0};
        this.records.set(w, record);
        this.restoreWindowSharing(w, record);
        this.watchWindowEffects(w);
        const actor = this.windowActor(w);
        if (actor) {
            try { record.radiusActorSignal = actor.connect('first-frame', () => this.invalidateWindowRadius(w, true)); }
            catch { /* existing actors may not expose first-frame */ }
            for (const property of ['x', 'y', 'width', 'height', 'scale-x', 'scale-y',
                'translation-x', 'translation-y'])
                record.borderActorSignals.push(actor.connect(`notify::${property}`, () => {
                    if (global.display.focus_window === w) {
                        this.updateBorder(); this.updateWindowActionsPosition(w);
                    }
                }));
            // GNOME may dispose the actor before the window is unmanaged; its
            // handlers are then already gone and must not be disconnected again.
            record.actorDestroySignal = actor.connect('destroy', () => this.forgetWindowActor(record, actor));
        }
        const watch = (signal, fn) => record.signals.push(w.connect(signal, fn));
        const untrack = () => {
            this.stopWindowTrace(record);
            this.cancel(record.scaleTimer); record.scaleTimer = 0;
            this.cancel(record.repairResetTimer); record.repairResetTimer = 0;
            this.cancel(record.restoreTimer); record.restoreTimer = 0;
            this.cancel(record.settleTimer); record.settleTimer = 0;
            this.cancel(record.radiusTimer); record.radiusTimer = 0;
            this.cancel(record.radiusFallbackTimer); record.radiusFallbackTimer = 0;
            this.disconnectWindowActor(record, actor);
            this.disconnectWindowEffects(record);
            if (record.motionGuide) { this.motionGuides.delete(record.motionGuide); record.motionGuide.destroy(); }
            for (const id of record.signals) w.disconnect(id);
            this.records.delete(w);
            this.studio?.refreshWindowCatalog();
            if (this.drag?.window === w) this.drag = null;
            if (this.resizeGrab?.window === w) {
                this.cancelLinkedResizeFrame();
                this.resizeGrab = null;
            }
            if (this.swapWindow === w) this.exitSwap(false);
            this.updatePinnedPlaceholders();
            this.schedule(this.settings.get_boolean('compact-close'));
        };
        watch('unmanaged', untrack);
        const shown = () => {
            if (!record.unshown) return;
            record.unshown = false;
            if (!this.claimLayoutWindow(w) && !this.floatCancelledLaunch(w)) this.schedule(true);
        };
        watch('shown', shown);
        // Mutter makes the window ready right after its initial configure; a
        // client may attach its first buffer much later.
        if (record.unshown) {
            try {
                watch('configure', (_w, config) => {
                    if (config?.get_is_initial?.() === false) return;
                    this.later(0, () => { if (this.records.get(w) === record) shown(); });
                });
            } catch { /* no configure signal: the first show releases it */ }
        }
        // Wayland may publish the title/app identity after window-created.
        const identityChanged = () => {
            if (!this.isOwnPreferences(w) || !this.records.has(w)) return;
            if (record.original) this.restore(w, this.originalState(w, record));
            untrack();
            this.updateBorder(); this.hideWindowActions();
        };
        for (const property of ['title', 'wm-class', 'gtk-application-id'])
            watch(`notify::${property}`, identityChanged);
        watch('notify::minimized', () => {
            if (this.busy) return;
            if (record.restoreParked && !w.minimized) record.restoreParked = false;
            if (w.minimized && !record.parked) record.minimizeSlots = [...(this.groups.get(this.key(w.get_monitor())) ?? [])];
            else if (!w.minimized && record.minimizeSlots) {
                // Empty slots stay in place: dropping them shrinks the grid while a
                // maximized window defers the retile, and every pinned card is lost.
                const restored = record.minimizeSlots.map(item => item && this.records.has(item) ? item : null);
                const before = restored.filter(Boolean);
                const current = this.windows(w.get_monitor());
                if (before.length === current.length && before.every(item => current.includes(item)))
                    this.groups.set(this.key(w.get_monitor()), restored);
                record.minimizeSlots = null;
            }
            if (record.parked && !w.minimized) {
                record.parked = false;
                record.space = this.activeSpace(w.get_monitor());
                if (record.spaces) record.spaces.add(record.space);
            }
            this.updatePinnedPlaceholders();
            this.schedule(this.settings.get_boolean('compact-minimize'));
        });
        for (const signal of ['notify::maximized-horizontally', 'notify::maximized-vertically',
            'notify::fullscreen']) watch(signal, () => {
                this.startWindowTrace(w, record);
                this.traceWindow(w, signal);
                this.specialWindowChanged(w, record);
            });
        // Mutter takes a closing window off its workspace before unmanaged;
        // untrack then applies the close setting instead of a forced compact.
        watch('workspace-changed', () => {
            if (!this.busy && w.get_workspace()) {
                record.space = this.activeSpace(w.get_monitor(), w.get_workspace());
                record.spaces = null;
                this.schedule(true);
            }
        });
        watch('position-changed', () => {
            this.traceWindow(w, 'position-changed');
            if (record.linkedResizePending || record.linkedResizeEligible) this.queueLinkedResizeFit();
            if (record.placementMoves) this.scheduleRepairBudgetReset(w);
            const monitor = w.get_monitor();
            if (!this.busy && !this.drag && !record.placing && !record.restorePending &&
                (!this.running || record.floating || !record.tileRect) && record.monitor !== monitor) {
                record.monitor = monitor;
                record.space = this.activeSpace(monitor);
                record.spaces = null;
                this.schedule(true);
            }
            if (record.restorePending && Date.now() >= record.restoreQuietUntil && !record.placing && !this.busy && !this.drag)
                this.queueWindowRestore(w, 80);
            if (this.running && record.tileRect && !record.floating && !record.placing && !this.busy && !this.drag)
                this.scheduleWindowScale(w);
            if (record.radiusMonitor !== monitor) this.invalidateWindowRadius(w, true);
            else if (record.radiusAttempts >= 3 && !record.radiusPending && !record.radiusTimer)
                this.invalidateWindowRadius(w);
            if (global.display.focus_window === w) {
                this.updateBorder(); this.updateWindowActionsPosition(w);
            }
        });
        watch('size-changed', () => {
            this.traceWindow(w, 'size-changed');
            if (record.linkedResizePending || record.linkedResizeEligible) this.queueLinkedResizeFit();
            this.invalidateWindowRadius(w, true);
            if (record.restorePending && Date.now() >= record.restoreQuietUntil && !record.placing && !this.busy && !this.drag)
                this.queueWindowRestore(w, 80);
            if (this.running && record.tileRect && !record.floating) this.scheduleWindowScale(w);
            if (global.display.focus_window === w) {
                this.updateBorder(); this.updateWindowActionsPosition(w);
            }
        });
        if (actor?.visible && !w.minimized)
            this.queueWindowRadius(w, Math.min(1200, 240 + (this.records.size - 1) * 80));
        this.studio?.refreshWindowCatalog();
    }

    specialWindowChanged(w, record) {
        const special = this.isSpecialWindow(w);
        if (special) {
            if (w.fullscreen && (global.display.focus_window === w || this.actionWindow === w))
                this.hideWindowActions();
            record.specialState = true;
            record.restorePending = false;
            record.restoreUntil = 0;
            record.restoreQuietUntil = 0;
            this.cancel(record.restoreTimer); record.restoreTimer = 0;
            this.cancel(record.settleTimer); record.settleTimer = 0;
            this.resetWindowScale(w);
            if (!w.fullscreen && global.display.focus_window === w) {
                this.updateWindowActionsPosition(w);
                if (!this.windowActions.visible && !this.windowActionHandle.visible)
                    this.queueWindowActions(w);
            }
            // An app launched by a layout that restores its own maximized or
            // fullscreen state belongs in its tile. Released outside this handler.
            if (Date.now() < (record.launchReleaseUntil ?? 0) && !record.launchReleaseTimer)
                record.launchReleaseTimer = this.later(0, () => {
                    record.launchReleaseTimer = 0;
                    if (this.records.get(w) === record && Date.now() < record.launchReleaseUntil)
                        this.releaseLaunchedSpecial(w, record);
                });
            return;
        }
        record.userSpecial = false;
        if (record.specialState && !record.tileRect && Date.now() < (record.launchReleaseUntil ?? 0)) {
            // A released launch has no tile to restore yet: tile it directly
            // instead of holding its display for the restore transaction.
            record.specialState = false;
            this.schedule(true);
            return;
        }
        if (record.specialState) {
            record.specialState = false;
            record.restorePending = true;
            record.restoreStarted = false;
            record.restoreMoves = 0;
            record.restoreUntil = Date.now() + RESTORE_STABILIZE_MS;
            record.restoreQuietUntil = 0;
            // The grid kept its slots while the window was maximized; show the
            // reserved slots now instead of after the restore transaction.
            this.updatePinnedPlaceholders();
            this.cancel(record.settleTimer);
            record.settleTimer = this.later(RESTORE_STABILIZE_MS, () => {
                record.settleTimer = 0;
                this.finishWindowRestore(w);
            });
            this.queueWindowRestore(w, 180);
            if (global.display.focus_window === w) this.queueWindowActions(w, 180);
            return;
        }
        // Both maximize properties notify for one transition. The second
        // notification must not schedule a full tile()/place() during restore.
    }

    releaseLaunchedSpecial(w, record) {
        if (!this.running || !this.isSpecialWindow(w) || record.floating || record.userSpecial ||
            (record.launchReleases ?? 0) >= MAX_LAUNCH_RELEASES ||
            this.matchesAppRule(w, 'excluded-apps')) return false;
        record.launchReleases = (record.launchReleases ?? 0) + 1;
        if (w.fullscreen) w.unmake_fullscreen();
        else w.unmaximize();
        return true;
    }

    queueWindowRestore(w, delay = 120) {
        const record = this.records.get(w);
        if (!record?.restorePending) return;
        this.cancel(record.restoreTimer);
        record.restoreTimer = this.later(delay, () => {
            if (!this.records.has(w)) return;
            record.restoreTimer = 0;
            this.restoreWindowPlacement(w);
        });
    }

    restoreWindowPlacement(w) {
        const record = this.records.get(w);
        if (!this.running || !record?.restorePending || !record.tileRect || record.floating || w.minimized ||
            this.isSpecialWindow(w)) return;
        if (Date.now() > record.restoreUntil) {
            this.finishWindowRestore(w);
            return;
        }
        if (this.drag?.window === w || global.display.is_grabbed()) {
            this.queueWindowRestore(w, 120);
            return;
        }
        if (this.windowEffectActive(this.windowActor(w))) return;
        record.restoreQuietUntil = Date.now() + RESTORE_QUIET_MS;
        if (!record.restoreStarted) {
            record.restoreStarted = true;
            // Reuse the pre-maximize backing size, never the transient maximized
            // frame. Later commits may update the visual fit, not this request.
            this.place(w, record.tileRect, true);
        } else {
            this.restoreWindowPosition(w, record);
            this.scheduleWindowScale(w, 0);
        }
    }

    finishWindowRestore(w) {
        const record = this.records.get(w);
        if (!record?.restorePending) return;
        this.cancel(record.restoreTimer); record.restoreTimer = 0;
        this.cancel(record.settleTimer); record.settleTimer = 0;
        if (!this.running || !record.tileRect || record.floating || w.minimized || this.isSpecialWindow(w) ||
            this.drag?.window === w || global.display.is_grabbed()) {
            record.restorePending = false;
            this.resumeDeferredRetile(w);
            return;
        }
        // Completion resumes through effects-completed, even for long effects.
        if (this.windowEffectActive(this.windowActor(w))) return;
        // Never end the transaction by restarting size negotiation.
        if (!record.restoreStarted) {
            record.restoreStarted = true;
            this.place(w, record.tileRect, true);
        } else {
            this.restoreWindowPosition(w, record);
        }
        record.restorePending = false;
        record.restoreUntil = 0;
        record.restoreQuietUntil = 0;
        this.traceWindow(w, 'restore-finished');
        this.scheduleWindowScale(w, 0);
        this.updateWindowActionsPosition(w);
        this.resumeDeferredRetile(w);
    }

    resumeDeferredRetile(w) {
        if (!this.running || this.isSpecialWindow(w) ||
            w.get_workspace() !== global.workspace_manager.get_active_workspace()) return;
        if (this.deferredRetile.has(this.key(w.get_monitor()))) this.schedule(true);
    }

    restoreWindowPosition(w, record) {
        const frame = w.get_frame_rect(), target = record.tileRect;
        if (Math.abs(frame.x - target.x) <= 1 && Math.abs(frame.y - target.y) <= 1) return;
        // Keep position repair separate from backing-size negotiation.
        // A client that also rejects moves must not create an unlimited echo loop.
        if (record.restoreMoves >= MAX_RESTORE_MOVES) return;
        record.restoreMoves++;
        this.requestWindowGeometry(w, 'restore-position', target, true);
    }

    windowEffectActive(actor) {
        // GNOME Shell 50 freezes the actor before installing transitions. Its
        // animation info covers that gap; effects-completed follows its cleanup.
        return Boolean(actor && (actor.__animationInfo ||
            ['scale-x', 'scale-y', 'translation-x', 'translation-y', 'x', 'y']
                .some(name => actor.get_transition?.(name))));
    }

    requestWindowGeometry(w, reason, rect, positionOnly = false) {
        const record = this.records.get(w);
        if (!record || this.awaitingShow(w, record)) return;
        record.requestSequence++;
        record.placing = true;
        this.traceWindow(w, `request:${reason}`, {requested: {...rect}, positionOnly});
        try {
            if (positionOnly) {
                w.move_frame(true, rect.x, rect.y);
            } else {
                // Match Tiling Assistant's native Wayland placement path. A user
                // operation avoids Mutter's monitor clamping; moving first also
                // handles clients that otherwise resize without changing origin.
                w.move_frame(true, rect.x, rect.y);
                w.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
            }
        } finally {
            record.placing = false;
            this.traceWindow(w, `returned:${reason}`);
        }
    }

    startWindowTrace(w, record) {
        // Opt in for one WM_CLASS (or '*') at runtime; no filesystem polling.
        // Checked only on maximize/fullscreen notifications, before handling them.
        try {
            const path = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'snaptess', 'trace-restore']);
            const [ok, data] = GLib.file_get_contents(path);
            const filter = ok ? new TextDecoder().decode(data).trim() : '';
            if (filter !== '*' && filter !== w.get_wm_class()) return;
        } catch { return; }
        record.traceUntil = Date.now() + 10000;
        this.cancel(record.traceTimer);
        record.traceTimer = this.later(10000, () => this.stopWindowTrace(record));
        const actor = this.windowActor(w);
        if (!actor || record.traceSignals.length) return;
        for (const property of ['x', 'y', 'width', 'height', 'scale-x', 'scale-y',
            'translation-x', 'translation-y', 'pivot-point']) {
            const id = actor.connect(`notify::${property}`, () => this.traceWindow(w, `actor:${property}`));
            record.traceSignals.push([actor, id]);
        }
    }

    stopWindowTrace(record) {
        this.cancel(record.traceTimer); record.traceTimer = 0;
        record.traceUntil = 0;
        for (const [actor, id] of record.traceSignals) {
            try { actor.disconnect(id); } catch { /* actor disposed */ }
        }
        record.traceSignals = [];
    }

    traceWindow(w, event, detail = {}) {
        const r = this.records.get(w);
        if (!r || Date.now() >= r.traceUntil) return;
        const actor = this.windowActor(w);
        const rect = value => value ? {x: value.x, y: value.y, width: value.width, height: value.height} : null;
        console.log(`[SnapTess:restore] ${JSON.stringify({
            timestamp: new Date().toISOString(), monotonic_us: GLib.get_monotonic_time(),
            window: w.get_stable_sequence(), wmClass: w.get_wm_class(), clientType: w.get_client_type?.(),
            event, frame_rect: rect(w.get_frame_rect()), buffer_rect: rect(w.get_buffer_rect?.()),
            tileRect: r.tileRect, backingRect: r.backingRect,
            actor: actor ? {x: actor.x, y: actor.y, width: actor.width, height: actor.height,
                scale: actor.get_scale(), translation: [actor.translation_x, actor.translation_y],
                pivot: actor.get_pivot_point(), effectActive: this.windowEffectActive(actor)} : null,
            fullscreen: w.fullscreen, maximize_flags: w.get_maximize_flags(),
            is_grabbed: global.display.is_grabbed(), restorePending: r.restorePending,
            stabilization: {started: r.restoreStarted, until: r.restoreUntil,
                quietUntil: r.restoreQuietUntil, moves: r.restoreMoves},
            scaleNegotiated: r.scaleNegotiated, inSnapTessRequest: r.placing,
            requestSequence: r.requestSequence, ...detail,
        })}`);
    }

    activeSpace(monitor, workspace = global.workspace_manager.get_active_workspace()) {
        return this.spaces.get(workspace)?.get(monitor) ?? 0;
    }
    workspaceIndex() { return global.workspace_manager.get_active_workspace_index(); }
    key(monitor, space = this.activeSpace(monitor)) { return `${this.workspaceIndex()}:${monitor}:${space}`; }
    profileKey(monitor, space = this.activeSpace(monitor)) {
        const logical = global.backend.get_monitor_manager().get_logical_monitors().find(m => m.get_number() === monitor);
        const connector = logical?.get_monitors().map(m => m.get_connector()).sort().join('+');
        return `${this.workspaceIndex()}:${connector ?? monitor}:${space}`;
    }
    loadProfiles() {
        try {
            const value = JSON.parse(this.settings.get_string('profiles'));
            this.profiles = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        } catch { this.profiles = {}; }
        // Earlier revisions listed launching apps here; pending requests hold them now.
        for (const profile of Object.values(this.profiles))
            if (profile && typeof profile === 'object') delete profile.pendingApps;
    }
    // Every runtime write goes through here, so settingsChanged can tell it from
    // a write made by Preferences.
    writeProfiles(value = JSON.stringify(this.profiles)) {
        this.profilesWrite = value;
        this.settings.set_string('profiles', value);
    }
    windowSpaces(w) {
        const r = this.records.get(w);
        return r?.spaces ?? new Set(r ? [r.space] : []);
    }
    windowInSpace(w, space) { return this.windowSpaces(w).has(space); }
    windowIdentity(w) {
        const sequence = w.get_stable_sequence?.(), pid = w.get_pid?.();
        return Number.isInteger(sequence) && Number.isInteger(pid)
            ? {sequence, pid, appId: this.appId(w)} : null;
    }
    restoreWindowSharing(w, record) {
        const identity = this.windowIdentity(w);
        if (!identity || w.get_workspace() !== global.workspace_manager.get_active_workspace()) return;
        const spaces = [0, 1, 2].filter(space => {
            const saved = this.profiles[this.profileKey(w.get_monitor(), space)]?.sharedWindows;
            return Array.isArray(saved) && saved.some(item => item?.sequence === identity.sequence &&
                item.pid === identity.pid && item.appId === identity.appId);
        });
        if (spaces.length > 1) {
            record.spaces = new Set(spaces);
            record.space = spaces.includes(this.activeSpace(w.get_monitor())) ? this.activeSpace(w.get_monitor()) : spaces[0];
        }
    }
    persistWindowSharing() {
        for (let monitor = 0; monitor < Main.layoutManager.monitors.length; monitor++) {
            for (let space = 0; space < 3; space++) {
                const sharedWindows = [...this.records].filter(([w, r]) =>
                    w.get_workspace() === global.workspace_manager.get_active_workspace() && w.get_monitor() === monitor &&
                    r.spaces?.size > 1 && r.spaces.has(space)).map(([w]) => this.windowIdentity(w)).filter(Boolean);
                const key = this.profileKey(monitor, space);
                let profile = this.profiles[key];
                if (!profile && sharedWindows.length) {
                    const slots = this.groups.get(this.key(monitor, space)) ?? [];
                    profile = this.profiles[key] = {preset: 'auto', apps: slots.filter(Boolean).map(w => this.appId(w) || null), pinned: []};
                }
                if (!profile) continue;
                if (sharedWindows.length) profile.sharedWindows = sharedWindows;
                else delete profile.sharedWindows;
            }
        }
    }
    loadSavedLayouts() {
        try {
            const layouts = JSON.parse(this.settings.get_string('saved-layouts'));
            this.savedLayouts = Array.isArray(layouts) ? layouts.filter(validSavedLayout) : [];
        } catch { this.savedLayouts = []; }
    }
    saveLayout(name, preset, windows, pins, replaceId = null, tiles = undefined) {
        name = name.trim().slice(0, 60);
        const existing = this.savedLayouts.find(layout => layout.name.toLowerCase() === name.toLowerCase());
        if (!name || (replaceId ? existing?.id !== replaceId : Boolean(existing))) return false;
        // A space that holds more windows than its fixed or custom tiles shows
        // the Auto grid: save that grid with every window, not tiles the
        // space no longer shows.
        if (preset !== 'auto') {
            const tileCount = capacity(preset, tiles);
            const used = Math.max(windows.findLastIndex(Boolean), pins.findLastIndex(Boolean)) + 1;
            if (!tileCount) return false;
            if (used > tileCount) { preset = 'auto'; tiles = undefined; }
            windows = windows.slice(0, Math.max(used, tileCount));
            pins = pins.slice(0, Math.max(used, tileCount));
        }
        const slotCount = Math.max(windows.length, pins.length, capacity(preset, tiles), 1);
        if (slotCount > 30 || (preset !== 'auto' && slotCount > capacity(preset, tiles))) return false;
        const apps = Array.from({length: slotCount}, (_, i) =>
            (typeof windows[i] === 'string' ? windows[i] : windows[i] && this.appId(windows[i])) || pins[i] || null);
        const pinned = Array.from({length: slotCount}, (_, i) => pins[i] || null);
        const id = existing?.id ?? GLib.uuid_string_random();
        const saved = {id, name, preset, slotCount, apps, pinned,
            ...(preset === 'custom' ? {tiles: tiles.map(t => ({...t}))} : {})};
        if (!validSavedLayout(saved)) return false;
        if (existing) this.savedLayouts[this.savedLayouts.indexOf(existing)] = saved;
        else this.savedLayouts.push(saved);
        this.settings.set_string('saved-layouts', JSON.stringify(this.savedLayouts));
        this.deletedLayouts?.splice(0);
        return id;
    }
    saveNewLayout(name, preset, apps, pinned, replaceId = null, tiles = undefined) {
        const count = preset === 'auto' && Array.isArray(apps) ? apps.length : capacity(preset, tiles);
        const editingExisting = this.savedLayouts.some(item => item.id === replaceId);
        const editingAuto = preset === 'auto' && this.savedLayouts.some(item => item.id === replaceId && item.preset === 'auto');
        if ((preset === 'auto' && !editingAuto) || count < 1 || count > 30 ||
            !(PRESETS.some(([id]) => id === preset) || (preset === 'custom' && validCustomTiles(tiles))) ||
            !Array.isArray(apps) || !Array.isArray(pinned) || apps.length !== count ||
            pinned.length !== count || apps.some(id => id !== null &&
                (typeof id !== 'string' || !id.length || id.length > 256 ||
                    (!editingExisting && !id.endsWith('.desktop') &&
                        ![...this.records.keys()].some(w => this.appId(w) === id)))) ||
            pinned.some((id, index) => id !== null && id !== apps[index])) return false;
        return this.saveLayout(name, preset, apps, pinned, replaceId, tiles);
    }
    renameSavedLayout(id, name) {
        const saved = this.savedLayouts.find(item => item.id === id);
        name = name.trim().slice(0, 60);
        if (!saved || !name || this.savedLayouts.some(item => item.id !== id &&
            item.name.toLowerCase() === name.toLowerCase())) return false;
        if (saved.name === name) return true;
        saved.name = name;
        this.settings.set_string('saved-layouts', JSON.stringify(this.savedLayouts));
        return true;
    }
    deleteSavedLayout(id) {
        const index = this.savedLayouts.findIndex(layout => layout.id === id);
        if (index < 0) return false;
        const [layout] = this.savedLayouts.splice(index, 1);
        this.deletedLayouts.push({layout, index});
        if (this.deletedLayouts.length > 10) this.deletedLayouts.shift();
        this.settings.set_string('saved-layouts', JSON.stringify(this.savedLayouts));
        return true;
    }
    undoDeletedSavedLayout() {
        const deleted = this.deletedLayouts.pop();
        if (!deleted) return null;
        const layout = {...deleted.layout};
        if (this.savedLayouts.some(item => item.id === layout.id)) layout.id = GLib.uuid_string_random();
        if (this.savedLayouts.some(item => item.name.toLowerCase() === layout.name.toLowerCase())) {
            // Shorten the name by the suffix length so that it stays within the
            // 60 characters validSavedLayout accepts when the layouts reload.
            const named = tail => `${layout.name.slice(0, 60 - tail.length)}${tail}`;
            let name = named(' (restored)'), suffix = 2;
            while (this.savedLayouts.some(item => item.name.toLowerCase() === name.toLowerCase()))
                name = named(` (restored ${suffix++})`);
            layout.name = name;
        }
        this.savedLayouts.splice(Math.min(deleted.index, this.savedLayouts.length), 0, layout);
        this.settings.set_string('saved-layouts', JSON.stringify(this.savedLayouts));
        return layout;
    }
    layoutCandidates(monitor, space) {
        return this.windows(monitor, space, true);
    }
    savedLayoutPlan(layout, monitor, space) {
        const candidates = this.layoutCandidates(monitor, space), used = new Set();
        const elsewhere = [...this.records].filter(([w, r]) => w.get_monitor() === monitor &&
            w.get_workspace() === global.workspace_manager.get_active_workspace() && this.eligible(w) &&
            !r.floating && !this.matchesAppRule(w, 'excluded-apps') && !candidates.includes(w)).map(([w]) => w);
        const normalize = id => (id ?? '').replace(/\.desktop$/i, '').toLowerCase();
        // Older templates used pinned for every saved app; keep their restore behavior.
        const apps = layout.apps ?? layout.pinned;
        const slots = apps.map(id => {
            if (!id) return null;
            const found = [...candidates, ...elsewhere].find(w => !used.has(w) && normalize(this.appId(w)) === normalize(id));
            if (found) used.add(found);
            return found ?? null;
        });
        while (slots.length < layout.slotCount) slots.push(null);
        // One launch per empty tile: the same app may fill several tiles.
        const missing = apps.filter((id, i) => id && !slots[i]);
        // Restore keeps a launch in progress instead of opening the app again.
        const waiting = new Map();
        for (const [key, requests] of this.pendingLayoutApps ?? [])
            waiting.set(key, requests.filter(request => !request.expired && !this.launchOverdue(request)).length);
        const open = missing.filter(id => {
            const count = waiting.get(normalize(id)) ?? 0;
            if (count) waiting.set(normalize(id), count - 1);
            return !count;
        });
        return {slots, missing, open, extras: candidates.filter(w => !used.has(w) &&
            (!w.minimized || this.records.get(w)?.parked || this.records.get(w)?.restoreParked))};
    }
    savedLayoutActive(layout, monitor, space) {
        if (!this.running || this.activeSpace(monitor) !== space) return false;
        const slots = this.groups.get(this.key(monitor, space));
        const profile = this.profiles[this.profileKey(monitor, space)];
        if (!slots || slots.length !== layout.slotCount || profile?.preset !== layout.preset) return false;
        if (layout.preset === 'custom' && JSON.stringify(profile.tiles) !== JSON.stringify(layout.tiles)) return false;
        const normalize = id => (id ?? '').replace(/\.desktop$/i, '').toLowerCase();
        for (let i = 0; i < layout.slotCount; i++) {
            if (normalize(profile.pinned?.[i]) !== normalize(layout.pinned?.[i])) return false;
            const id = (layout.apps ?? layout.pinned)[i];
            if (normalize(id) !== normalize(slots[i] && this.appId(slots[i]))) return false;
        }
        return !this.windows(monitor, space).some(w => !slots.includes(w));
    }
    quickPresetPlan(monitor, space, preset) {
        if (!PRESETS.some(([id]) => id === preset)) return null;
        const key = this.key(monitor, space);
        const slots = this.groups.get(key) ?? [];
        const candidates = this.windows(monitor, space, true).filter(w =>
            !w.minimized || this.records.get(w)?.restoreParked);
        const pins = this.profiles[this.profileKey(monitor, space)]?.pinned ?? [];
        const windows = Array.from({length: pins.length}, () => null);
        for (let i = 0; i < pins.length; i++)
            if (pins[i] && candidates.includes(slots[i])) windows[i] = slots[i];
        for (const w of [...slots, ...candidates]) {
            if (!w || !candidates.includes(w) || windows.includes(w)) continue;
            const index = windows.findIndex((item, i) => !item && !pins[i]);
            if (index < 0) windows.push(w); else windows[index] = w;
        }
        while (windows.length && !windows.at(-1) && !pins[windows.length - 1]) windows.pop();
        const count = Math.max(windows.length, pins.length);
        if (preset !== 'auto' && count > capacity(preset)) return null;
        return {windows, pinned: Array.from({length: count}, (_, i) => pins[i] ?? null)};
    }
    applyQuickPreset(monitor, space, preset) {
        const plan = this.quickPresetPlan(monitor, space, preset);
        if (!plan) return false;
        this.applyProfiles([{monitor, space, preset, windows: plan.windows, pinned: plan.pinned}], {monitor, space});
        return true;
    }
    restoreSavedLayout(id, monitor, space) {
        const layout = this.savedLayouts.find(item => item.id === id);
        if (!layout) return false;
        const {slots, extras} = this.savedLayoutPlan(layout, monitor, space);
        // applyProfiles opens the app of each tile left without a window.
        const launching = (layout.apps ?? layout.pinned).map((id, i) => id && !slots[i] ? id : null);
        this.applyProfiles([{monitor, space, preset: layout.preset, windows: slots,
            pinned: [...layout.pinned], slotCount: layout.slotCount, tiles: layout.tiles, parkUnused: extras,
            launching}], {monitor, space});
        return true;
    }
    restorePendingLaunches() {
        // Shell's global survives extension reloads, but belongs only to this
        // Shell process. Keep workspace identities without persisting launches
        // across login sessions or including them in exported profiles.
        this.pendingLayoutApps = global._snaptessPendingLayoutApps ?? new Map();
        // Earlier revisions kept a single request per app.
        for (const [key, value] of this.pendingLayoutApps)
            if (!Array.isArray(value)) this.pendingLayoutApps.set(key, [value]);
        global._snaptessPendingLayoutApps = this.pendingLayoutApps;
        this.cancelledLaunches = [];
        this.schedulePendingExpiry();
    }
    // The launch of a tile that an arrangement cleared, replaced or reset: its
    // window still opens, and stays out of the arrangement.
    cancelLaunch(key, request) {
        (this.cancelledLaunches ??= []).push({key, workspace: request.workspace, createdAt: request.createdAt,
            known: new Set(request.known)});
    }
    // A new window of an app whose launch was cancelled less than two minutes
    // after it started is left floating, even when the user opened it by hand.
    floatCancelledLaunch(w) {
        const now = Date.now(), record = this.records.get(w);
        this.cancelledLaunches = (this.cancelledLaunches ?? []).filter(launch =>
            now - launch.createdAt <= UNPINNED_LAUNCH_EXPIRY_MS);
        if (!record || record.floating || !this.eligible(w)) return false;
        const key = appKey(this.appId(w));
        const index = this.cancelledLaunches.findIndex(launch => launch.key === key &&
            launch.workspace === w.get_workspace() && !launch.known.has(w));
        if (index < 0) return false;
        this.cancelledLaunches.splice(index, 1);
        // An arrangement may already have placed it: give its own geometry back.
        const state = record.original && this.originalState(w, record);
        record.floating = true; record.parked = false; record.restoreParked = false;
        if (state) this.restore(w, state);
        record.tileRect = null;
        this.schedule(true);
        return true;
    }
    // A launch follows its tile when a window is dragged onto it: the tile the
    // window leaves now waits for the app.
    moveTileLaunch(monitor, space, index, to) {
        const workspace = global.workspace_manager.get_active_workspace();
        for (const requests of this.pendingLayoutApps?.values() ?? []) {
            for (const request of requests) {
                if (request.workspace !== workspace) continue;
                const targets = this.pendingTargets(request);
                if (!targets.some(target => target.monitor === monitor && target.space === space && target.index === index)) continue;
                request.targets = targets.map(target => target.monitor === monitor && target.space === space &&
                    target.index === index ? {...target, index: to} : target);
                Object.assign(request, request.targets[0]);
            }
        }
        const apps = this.profiles?.[this.profileKey(monitor, space)]?.apps;
        if (!apps) return;
        for (let i = 0; i <= Math.max(index, to); i++) apps[i] ??= null;
        [apps[index], apps[to]] = [apps[to], apps[index]];
        this.writeProfiles();
    }
    // Which window each tile holds and which Space each display shows, for this
    // Shell session only: after a restart the windows that stayed open return to
    // their own tiles and Spaces. Nothing is written to the settings or exported.
    rememberTiles() {
        global._snaptessTiles = {
            groups: new Map([...this.groups].map(([key, slots]) => [key,
                slots.map(w => w && this.records.has(w) ? this.windowIdentity(w) : null)])),
            spaces: new Map([...this.spaces].map(([workspace, spaces]) => [workspace, new Map(spaces)])),
        };
    }
    restoreTiles() {
        const saved = global._snaptessTiles;
        if (!saved) return;
        const name = identity => `${identity.sequence}:${identity.pid}:${identity.appId}`;
        const live = new Map();
        for (const w of this.records.keys()) {
            const identity = this.windowIdentity(w);
            if (identity) live.set(name(identity), w);
        }
        this.spaces = new Map([...saved.spaces].map(([workspace, spaces]) => [workspace, new Map(spaces)]));
        for (const [key, identities] of saved.groups) {
            const [workspaceIndex, monitor, space] = key.split(':').map(Number);
            // A window that moved to another display or workspace follows the usual rule.
            const slots = identities.map(identity => {
                const w = identity && live.get(name(identity));
                return w && w.get_monitor() === monitor &&
                    (w.get_workspace()?.index?.() ?? this.workspaceIndex()) === workspaceIndex ? w : null;
            });
            if (!slots.some(Boolean)) continue;
            this.groups.set(key, slots);
            for (const w of slots) if (w) this.records.get(w).space = space;
        }
    }
    // Each pending request is one launch, headed to one tile per Space.
    pendingTargets(request) {
        return request.targets ?? [{monitor: request.monitor, space: request.space, index: request.index}];
    }
    removePendingRequest(key, request) {
        const requests = this.pendingLayoutApps.get(key);
        const index = requests?.indexOf(request) ?? -1;
        if (index >= 0) requests.splice(index, 1);
        if (requests && !requests.length) this.pendingLayoutApps.delete(key);
    }
    // A request without a tile left to fill is forgotten.
    setPendingTargets(key, request, targets) {
        if (!targets.length) this.removePendingRequest(key, request);
        else { request.targets = targets; Object.assign(request, targets[0]); }
    }
    // A tile filled by hand no longer waits for the window of its launch.
    forgetTileLaunch(monitor, space, index) {
        const workspace = global.workspace_manager.get_active_workspace();
        for (const [key, requests] of [...(this.pendingLayoutApps ?? [])]) {
            for (const request of [...requests]) {
                if (request.workspace !== workspace) continue;
                const targets = this.pendingTargets(request);
                const others = targets.filter(target =>
                    target.monitor !== monitor || target.space !== space || target.index !== index);
                if (others.length !== targets.length) this.setPendingTargets(key, request, others);
            }
        }
        this.schedulePendingExpiry();
    }
    // An unpinned tile waits longer than a pinned one, which stays reserved anyway.
    launchWait(request, key) {
        return this.pendingTargets(request).every(target => !(target.index >= 0) ||
            appKey(this.profiles?.[this.profileKey(target.monitor, target.space)]?.pinned?.[target.index]) === key)
            ? PINNED_LAUNCH_EXPIRY_MS : UNPINNED_LAUNCH_EXPIRY_MS;
    }
    // An app without any window that still has not opened one: asking for its
    // tile again launches it again.
    launchOverdue(request) {
        return !request.expired && !request.expiresAt &&
            Date.now() - request.createdAt >= UNPINNED_LAUNCH_EXPIRY_MS;
    }
    // Tiles of a Space whose app is opening, by index, with the key of that app.
    launchingTiles(monitor, space, workspace = global.workspace_manager.get_active_workspace()) {
        const tiles = new Map();
        for (const [key, requests] of this.pendingLayoutApps ?? []) {
            for (const request of requests) {
                if (request.expired || request.workspace !== workspace) continue;
                for (const target of this.pendingTargets(request))
                    if (target.monitor === monitor && target.space === space && target.index >= 0) tiles.set(target.index, key);
            }
        }
        return tiles;
    }
    // The apps an arrangement keeps a tile for while they open, by tile index.
    launchingApps(monitor, space) {
        const apps = this.profiles?.[this.profileKey(monitor, space)]?.apps ?? [], result = [];
        for (const [index, key] of this.launchingTiles(monitor, space))
            if (appKey(apps[index]) === key) result[index] = apps[index];
        return result;
    }
    // Empty tiles of a Studio draft whose app is already opening: the launch of
    // a moved tile follows it, as it does on Apply.
    openingSlots(monitor, space, apps, pins = []) {
        const launches = [...this.launchingTiles(monitor, space)].sort(([a], [b]) => a - b);
        const slots = new Set(), followers = [];
        for (const [index, key] of launches) {
            if (appKey(apps[index] ?? pins[index]) === key) slots.add(index);
            else followers.push(key);
        }
        for (const key of followers) {
            const index = apps.findIndex((id, i) => id && appKey(id) === key && !slots.has(i));
            if (index >= 0) slots.add(index);
        }
        return slots;
    }
    // Windows that arrived in a Space while Studio was editing it go to the
    // tiles the draft still keeps for their app, their own first, so that Apply
    // does not open the app again. Windows the edit started from, and those it
    // released, are left alone.
    adoptArrivedWindows(monitor, space, draft, apps, before, released = new Set()) {
        const live = this.groups?.get(this.key(monitor, space)) ?? [];
        const launching = [...this.launchingTiles(monitor, space).values()];
        const waiting = key => apps.map((id, i) => id && !draft[i] && appKey(id) === key ? i : -1).filter(i => i >= 0);
        for (const own of [true, false]) {
            live.forEach((w, index) => {
                if (!w || !this.records.has(w) || before.has(w) || released.has(w) || draft.includes(w)) return;
                const key = appKey(this.appId(w)), slots = waiting(key);
                if (slots.length <= launching.filter(id => id === key).length || (own && !slots.includes(index))) return;
                const slot = own ? index : slots[0];
                draft[slot] = w; apps[slot] = null;
            });
        }
    }
    pendingTileOpening(id, monitor, space, index, workspace = global.workspace_manager.get_active_workspace()) {
        const key = (id ?? '').toLowerCase().replace(/\.desktop$/i, '');
        return (this.pendingLayoutApps?.get(key) ?? []).some(request => !request.expired &&
            request.workspace === workspace && this.pendingTargets(request).some(target =>
                target.monitor === monitor && target.space === space && (target.index === index || !(target.index >= 0))));
    }
    // Windows of the app that exist when it is launched are not the launched
    // one, wherever they are; nor are those of a Space the launch is sent to later.
    rememberLaunchWindows(request, key, monitor, space, existing = false) {
        request.known ??= new Set();
        for (const w of existing ? this.records.keys() : this.groups?.get(this.key(monitor, space)) ?? [])
            if (w && appKey(this.appId(w)) === key) request.known.add(w);
    }
    schedulePendingExpiry() {
        this.cancel(this.pendingExpiry);
        this.pendingExpiry = 0;
        const times = [...(this.pendingLayoutApps?.values() ?? [])].flat()
            .filter(request => !request.expired && request.expiresAt).map(request => request.expiresAt);
        if (!times.length) return;
        this.pendingExpiry = this.later(Math.max(0, Math.min(...times) - Date.now()), () => {
            this.pendingExpiry = 0;
            this.expirePendingLaunches();
        });
    }
    // An expired request no longer shows its tile as opening. A pinned tile
    // stays reserved and a later window of the app still fills it; an unpinned
    // tile is released, and a later window is tiled like any new one.
    expirePendingLaunches() {
        const now = Date.now(), workspace = global.workspace_manager.get_active_workspace();
        let released = false;
        for (const [key, requests] of [...this.pendingLayoutApps]) {
            for (const request of [...requests]) {
                if (!request.expired && request.expiresAt <= now) request.expired = true;
                // Tiles of another workspace are released when it is shown again.
                if (!request.expired || request.workspace !== workspace) continue;
                const targets = this.pendingTargets(request);
                const kept = targets.filter(target => {
                    if (!(target.index >= 0)) return true;
                    const profile = this.profiles?.[this.profileKey(target.monitor, target.space)];
                    if (appKey(profile?.pinned?.[target.index]) === key) return true;
                    if (appKey(profile?.apps?.[target.index]) === key &&
                        !this.groups?.get(this.key(target.monitor, target.space))?.[target.index]) profile.apps[target.index] = null;
                    return false;
                });
                if (kept.length === targets.length) continue;
                released = true;
                this.setPendingTargets(key, request, kept);
            }
        }
        if (released) {
            this.writeProfiles();
            this.schedule(true);
        }
        this.updatePinnedPlaceholders();
        this.schedulePendingExpiry();
    }
    launchLayoutApps(missing, monitor, space, workspace, assignments = []) {
        const appSystem = Shell.AppSystem.get_default();
        const normalize = id => (id ?? '').toLowerCase().replace(/\.desktop$/i, '');
        const unavailable = [], reserved = [], seen = new Map(), handled = new Set();
        // Only a pinned tile, or any tile of a custom layout, stays in place
        // without its app; other empty tiles collapse.
        const profile = this.profiles?.[this.profileKey(monitor, space)];
        const keepsTile = item => profile?.preset === 'custom' ||
            (item.index >= 0 && normalize(profile?.pinned?.[item.index]) === item.key);
        const fail = item => { unavailable.push(item.appId); if (keepsTile(item)) reserved.push(item.appId); };
        // The nth launch of an app goes to the nth tile that app holds here.
        const items = missing.map(appId => {
            const key = normalize(appId), occurrence = seen.get(key) ?? 0;
            seen.set(key, occurrence + 1);
            const indexes = assignments.map((id, i) => normalize(id) === key ? i : -1).filter(i => i >= 0);
            return {appId, key, index: indexes[occurrence] ?? -1, request: null};
        });
        const requests = key => (this.pendingLayoutApps.get(key) ?? []).filter(request => !handled.has(request));
        const local = request => request.workspace === workspace && request.monitor === monitor;
        const target = (item, request) => {
            handled.add(request); item.request = request;
            request.targets = this.pendingTargets(request).filter(other => other.space !== space);
            request.targets.push({monitor, space, index: item.index});
            this.rememberLaunchWindows(request, item.key, monitor, space);
        };
        // A repeated Apply or Restore keeps the request already headed to each tile.
        for (const item of items) {
            const request = requests(item.key).find(request => local(request) &&
                this.pendingTargets(request).some(other => other.space === space && other.index === item.index));
            if (request) target(item, request);
        }
        const launch = [];
        for (const item of items) {
            if (item.request) {
                // Asking again for an expired tile, or for an app that never
                // came, launches the app again.
                if (item.request.expired || this.launchOverdue(item.request)) launch.push(item);
                continue;
            }
            // One launching window can be shared by tiles in several Spaces.
            const shared = requests(item.key).find(request => local(request) && !request.expired &&
                !this.pendingTargets(request).some(other => other.space === space && other.index >= 0));
            if (shared) { target(item, shared); continue; }
            const moved = requests(item.key).find(request => !local(request) && !request.expired);
            if (moved) {
                handled.add(moved); item.request = moved;
                Object.assign(moved, {monitor, space, workspace, index: item.index});
                delete moved.targets; moved.known = new Set();
                this.rememberLaunchWindows(moved, item.key, monitor, space);
                continue;
            }
            launch.push(item);
        }
        for (const item of launch) {
            const app = appSystem.lookup_app(item.appId) ?? appSystem.lookup_app(`${item.appId}.desktop`);
            const info = app?.get_app_info?.();
            if (!info) {
                if (item.request) this.removePendingRequest(item.key, item.request);
                fail(item);
                continue;
            }
            const request = item.request ?? {monitor, space, workspace, index: item.index};
            const createdAt = Date.now();
            Object.assign(request, {createdAt, expired: false});
            delete request.expiresAt;
            if ([...this.records.keys()].some(w => normalize(this.appId(w)) === item.key))
                request.expiresAt = createdAt + this.launchWait(request, item.key);
            this.rememberLaunchWindows(request, item.key, monitor, space, true);
            if (!item.request) {
                // Keep the requested destination until the window arrives or a
                // later Studio Apply clears, replaces or resets its assignment.
                if (!this.pendingLayoutApps.has(item.key)) this.pendingLayoutApps.set(item.key, []);
                this.pendingLayoutApps.get(item.key).push(request);
            }
            try {
                if (!info.launch([], null)) {
                    this.removePendingRequest(item.key, request); fail(item);
                }
            } catch (error) {
                this.removePendingRequest(item.key, request); fail(item);
                console.warn(`[SnapTess] Could not launch ${item.appId}: ${error}`);
            }
        }
        this.schedulePendingExpiry();
        this.updatePinnedPlaceholders();
        if (unavailable.length) {
            const names = [...new Set(unavailable)], kept = [...new Set(reserved)];
            const note = !kept.length ? '' : kept.length === names.length ? ' Their tiles remain reserved.'
                : ` Tiles remain reserved for: ${kept.join(', ')}.`;
            Main.notify('SnapTess', `Could not open: ${names.join(', ')}.${note}`);
        }
        return true;
    }
    claimLayoutWindow(w) {
        const normalize = id => (id ?? '').toLowerCase().replace(/\.desktop$/i, '');
        const key = normalize(this.appId(w));
        const requests = this.pendingLayoutApps?.get(key);
        if (!requests?.length || !this.eligible(w) || this.awaitingShow(w)) return false;
        const filled = target => target.index >= 0 && this.groups?.get(this.key(target.monitor, target.space))?.[target.index];
        // An expired request whose tiles were filled meanwhile has nothing left to open.
        for (const request of [...requests])
            if (request.expired && this.pendingTargets(request).every(filled)) this.removePendingRequest(key, request);
        // One window claims one request: the oldest still opening, then an expired one.
        const remaining = this.pendingLayoutApps.get(key) ?? [];
        const pending = [...remaining.filter(request => !request.expired), ...remaining.filter(request => request.expired)]
            .find(request => request.workspace === w.get_workspace() && !request.known?.has(w));
        if (!pending) return false;
        this.removePendingRequest(key, pending);
        // The app now has a window: give its other launches a bounded wait.
        for (const other of this.pendingLayoutApps.get(key) ?? []) {
            (other.known ??= new Set()).add(w);
            if (!other.expired) other.expiresAt = Math.max(other.expiresAt ?? 0, Date.now() + this.launchWait(other, key));
        }
        this.schedulePendingExpiry();
        const r = this.records.get(w);
        r.space = pending.space; r.floating = false; r.restoreParked = false;
        if (w.get_monitor() !== pending.monitor) w.move_to_monitor(pending.monitor);
        r.parked = this.running && this.activeSpace(pending.monitor) !== pending.space;
        if (r.parked) w.minimize();
        const targets = this.pendingTargets(pending);
        if (targets.length > 1) {
            r.spaces = new Set(targets.map(target => target.space));
            r.space = r.spaces.has(this.activeSpace(pending.monitor)) ? this.activeSpace(pending.monitor) : pending.space;
            r.parked = this.running && !r.spaces.has(this.activeSpace(pending.monitor));
            if (!r.parked && w.minimized) w.unminimize();
        }
        let assigned = false;
        for (const target of targets) {
            if (!(target.index >= 0) || !this.groups) continue;
            assigned = true;
            const groupKey = this.key(target.monitor, target.space);
            let slots = this.groups.get(groupKey);
            const profile = this.profiles[this.profileKey(target.monitor, target.space)];
            if (normalize(profile?.apps?.[target.index]) === key || normalize(profile?.pinned?.[target.index]) === key) {
                if (!slots) {
                    slots = Array(Math.max(profile.apps?.length ?? 0, target.index + 1)).fill(null);
                    this.groups.set(groupKey, slots);
                }
                slots[target.index] = w;
            }
        }
        if (assigned) {
            this.persistWindowSharing();
            this.writeProfiles();
        }
        r.launchReleaseUntil = Date.now() + LAUNCH_RELEASE_GRACE_MS;
        r.launchReleases = 0;
        this.releaseLaunchedSpecial(w, r);
        this.schedule(true);
        return true;
    }
    options(monitor, space = this.activeSpace(monitor)) {
        const profile = this.profiles[this.profileKey(monitor, space)];
        return {preset: profile?.preset ?? 'auto', tiles: profile?.tiles, adaptive: profile?.preset !== 'custom',
            gap: this.settings.get_int('gap'), padding: paddingOptions(this.settings),
            ratio: this.settings.get_double('master-ratio')};
    }
    slotRects(monitor, count, space = this.activeSpace(monitor)) {
        const area = this.area(monitor), options = this.options(monitor, space);
        const base = layout(area, count, options);
        const saved = this.profiles[this.profileKey(monitor, space)]?.resize;
        return saved?.preset === options.preset && saved.count === count
            ? resizedLayout(base, area, saved) : base;
    }
    area(monitor) { return global.workspace_manager.get_active_workspace().get_work_area_for_monitor(monitor); }
    currentMonitor() { return global.display.focus_window?.get_monitor() ?? global.display.get_current_monitor(); }
    // The display the keyboard shortcuts act on. After a Space switch empties
    // the focused display, GNOME moves the focus to a window of another
    // display; that display is not the one the user is working on, so the
    // shortcuts keep the emptied display until the user focuses another window.
    keyboardMonitor() {
        const target = this.spaceTarget, focus = global.display.focus_window;
        if (target && target.monitor < Main.layoutManager.monitors.length &&
            target.workspace === global.workspace_manager.get_active_workspace() &&
            (!focus || focus === target.focus)) return target.monitor;
        this.spaceTarget = null;
        return this.currentMonitor();
    }

    windows(monitor, space = this.activeSpace(monitor), includeMinimized = false) {
        const workspace = global.workspace_manager.get_active_workspace();
        return [...this.records].filter(([w, r]) => this.eligible(w) && w.get_monitor() === monitor &&
            w.get_workspace() === workspace && this.windowInSpace(w, space) && !r.floating &&
            !this.matchesAppRule(w, 'excluded-apps') && (includeMinimized || !w.minimized)).map(([w]) => w);
    }

    snapshot(w) {
        const r = w.get_frame_rect();
        const tileRect = this.records.get(w)?.tileRect;
        return {x: r.x, y: r.y, width: r.width, height: r.height, monitor: w.get_monitor(),
            maximized: w.get_maximize_flags(), minimized: w.minimized,
            tileRect: tileRect ? {...tileRect} : null};
    }
    captureCheckpoint() {
        if (!this.running) return;
        return {windows: new Map([...this.records.keys()].map(w => [w, this.snapshot(w)])),
            groups: new Map([...this.groups].map(([k, g]) => [k, [...g]])),
            records: new Map([...this.records].map(([w, r]) => [w, {floating: r.floating, space: r.space,
                spaces: r.spaces ? new Set(r.spaces) : null,
                parked: r.parked, restoreParked: r.restoreParked, stackOrder: r.stackOrder ?? null}])),
            spaces: new Map([...this.spaces].map(([w, m]) => [w, new Map(m)])),
            pending: copyPendingLaunches(this.pendingLayoutApps),
            cancelled: (this.cancelledLaunches ?? []).map(launch => ({...launch})),
            profiles: JSON.stringify(this.profiles)};
    }
    pushCheckpoint(state) {
        if (!state) return;
        this.history.push(state);
        if (this.history.length > 10) this.history.shift();
        this.redoHistory = [];
        this.undoItem?.setSensitive(this.running);
        this.redoItem?.setSensitive(false);
    }
    checkpoint() { this.pushCheckpoint(this.captureCheckpoint()); }
    // Pushes the state from before an explicit arrangement only when it changed
    // something: an empty step would erase Redo and undo nothing.
    pushCheckpointIfChanged(state) {
        if (state && !sameCheckpoint(state, this.captureCheckpoint())) this.pushCheckpoint(state);
    }
    arrangeAgain() {
        if (!this.running || this.resizeGrab) return;
        const profile = this.profiles[this.profileKey(this.keyboardMonitor())];
        const before = this.captureCheckpoint();
        if (profile?.resize) {
            delete profile.resize;
            this.writeProfiles();
        }
        this.tile(true);
        this.pushCheckpointIfChanged(before);
    }
    // The original geometry with the window's current minimized state, so a window
    // the user minimized stays minimized; windows SnapTess hid for a Space are shown.
    originalState(w, record) {
        return {...record.original, minimized: w.minimized && !record.parked && !record.restoreParked};
    }
    restore(w, state) {
        if (w.fullscreen || this.awaitingShow(w)) return;
        this.resetWindowScale(w, true);
        w.unmaximize();
        if (state.monitor < Main.layoutManager.monitors.length) w.move_to_monitor(state.monitor);
        if (state.tileRect && !state.maximized) this.place(w, state.tileRect);
        else this.requestWindowGeometry(w, 'original-state', state);
        if (state.maximized) w.set_maximize_flags(state.maximized);
        if (state.minimized) w.minimize(); else w.unminimize();
    }
    undo() { this.travelHistory(this.history, this.redoHistory ??= []); }
    redo() { this.travelHistory(this.redoHistory, this.history); }
    travelHistory(from, to) {
        if (!this.running || this.drag || this.resizeGrab || this.swapMode || !from?.length) return;
        const current = this.captureCheckpoint(), state = from.pop();
        to.push(current);
        if (to.length > 10) to.shift();
        this.busy = true;
        try {
            this.groups = new Map([...state.groups].map(([key, slots]) => [key,
                slots.map(w => w && this.records.has(w) ? w : null)]));
            this.spaces = new Map([...state.spaces].map(([w, spaces]) => [w, new Map(spaces)]));
            for (const [w, record] of state.records) if (this.records.has(w))
                Object.assign(this.records.get(w), record, {spaces: record.spaces ? new Set(record.spaces) : null});
            this.profiles = JSON.parse(state.profiles);
            this.writeProfiles(state.profiles);
            this.pendingLayoutApps ??= new Map();
            this.pendingLayoutApps.clear();
            for (const [id, requests] of copyPendingLaunches(state.pending)) this.pendingLayoutApps.set(id, requests);
            global._snaptessPendingLayoutApps = this.pendingLayoutApps;
            this.cancelledLaunches = (state.cancelled ?? []).map(launch => ({...launch}));
            this.schedulePendingExpiry();
            for (const [w, rect] of state.windows) if (this.records.has(w)) this.restore(w, rect);
            // An app may have finished opening between Undo and Redo. Reuse its
            // existing window for a restored pending destination without launching again.
            for (const w of this.records.keys()) if (this.pendingLayoutApps.size) this.claimLayoutWindow(w);
        } finally { this.busy = false; }
        // The restored geometry is the stacks' as they were: place them from it again.
        this.floatingStackSignatures?.clear();
        this.syncFloatingStacks(true);
        this.updateBorder();
        this.updatePinnedPlaceholders();
        this.updateMenuSensitivity();
        this.publishPreviewState();
    }

    setRunning(value) {
        if (this.running === value) return;
        this.running = value;
        this.switchItem.setToggleState(value);
        this.indicator[value ? 'add_style_class_name' : 'remove_style_class_name']('snaptess-on');
        if (value) {
            this.busy = true;
            try {
                this.restoreTiles();
                for (const [w, r] of this.records) {
                    r.original = this.snapshot(w);
                    this.restoreWindowSharing(w, r);
                    // Windows of a Space that is not shown are put aside again.
                    if (!this.windowInSpace(w, this.activeSpace(w.get_monitor(), w.get_workspace()))) {
                        r.parked = true; w.minimize();
                    }
                }
            } finally { this.busy = false; }
            this.tile(true, true);
            this.resumeWindowActions();
        } else {
            this.cancel(this.pending); this.pending = 0;
            this.cancel(this.floatingStackCheck); this.floatingStackCheck = 0;
            this.stackGrab = null;
            this.exitSwap(false); this.drag = null; this.resizeGrab = null;
            this.cancelLinkedResizeFrame();
            this.hideGuides(); this.clearPinnedPlaceholders();
            this.tiledAreas?.clear();
            this.clearMotionGuides();
            this.clearSpaceTransitions();
            this.busy = true;
            try {
                for (const [w, r] of this.records) {
                    this.cancel(r.restoreTimer); r.restoreTimer = 0;
                    this.cancel(r.settleTimer); r.settleTimer = 0;
                    r.restorePending = false; r.restoreUntil = 0; r.restoreQuietUntil = 0;
                    // Stopping leaves every window where it is: visible windows stay
                    // in their tiles and windows parked for a hidden Space stay
                    // minimized. Only a scaled window gets its original geometry
                    // back, since nothing keeps its scale once stopped.
                    r.parked = false; r.restoreParked = false;
                    if (r.original && r.visualScale < 0.999) this.restore(w, {...r.original, minimized: w.minimized});
                    else this.resetWindowScale(w, true);
                    r.scaleMinimum = null; r.learnedMinimum = null;
                    r.linkedResizePending = false;
                    r.linkedResizeEligible = false;
                    r.linkedResizeScale = false;
                    r.original = null; r.space = 0; r.spaces = null;
                }
            } finally { this.busy = false; }
            this.groups.clear(); this.spaces.clear(); this.history = []; this.redoHistory = [];
            this.deferredRetile.clear();
        }
        this.updatePanelStatus();
        this.publishPreviewState();
    }

    publishPreviewState() {
        if (!this.settings) return;
        let state = {};
        if (this.running && Main.layoutManager.monitors.length) {
            const monitor = Math.max(0, Math.min(this.currentMonitor(), Main.layoutManager.monitors.length - 1));
            const space = this.activeSpace(monitor);
            const slots = this.groups.get(this.key(monitor, space)) ?? [];
            const area = this.area(monitor);
            state = {running: true, monitor, workspace: this.workspaceIndex(), space,
                preset: this.options(monitor, space).preset === 'custom' ? 'custom' : autoLayout(Math.max(1, slots.length)),
                tiles: this.options(monitor, space).tiles, count: slots.length,
                occupied: slots.map((w, index) => w ? index : -1).filter(index => index >= 0),
                focused: slots.indexOf(global.display.focus_window), width: area.width, height: area.height};
        }
        const value = JSON.stringify(state);
        if (this.settings.get_string('preview-state') !== value) this.settings.set_string('preview-state', value);
    }

    schedule(compact) {
        if (!this.running || this.busy) return;
        this.pendingCompact ||= compact;
        this.cancel(this.pending);
        this.pending = this.later(110, () => {
            this.pending = 0;
            const value = this.pendingCompact; this.pendingCompact = false;
            this.tile(value, false, false);
        });
    }

    tile(compact = true, releaseMaximized = false, motionGuides = true) {
        if (!this.running || this.busy || this.drag || this.resizeGrab) return;
        this.busy = true;
        try {
            for (let monitor = 0; monitor < Main.layoutManager.monitors.length; monitor++) {
                const windows = this.windows(monitor);
                const key = this.key(monitor);
                // Reflow the entire display after fullscreen exit has restored its window.
                if (!releaseMaximized && (windows.some(w => this.isSpecialWindow(w)) ||
                    !motionGuides && windows.some(w => this.records.get(w)?.restorePending))) {
                    this.deferredRetile.add(key);
                    continue;
                }
                this.deferredRetile.delete(key);
                const existingGroup = this.groups.get(key);
                let previous = existingGroup;
                if (!previous) {
                    const order = this.profiles[this.profileKey(monitor)]?.apps ?? [];
                    previous = [...windows].sort((a, b) => {
                        const rank = w => { const i = order.indexOf(this.appId(w)); return i < 0 ? 999 : i; };
                        return rank(a) - rank(b);
                    });
                }
                const profile = this.profiles[this.profileKey(monitor)];
                const savedPins = profile?.pinned;
                // An explicit drag/swap may temporarily move a live pinned window.
                // Reserve its saved slot again only when that window is absent or reopens.
                let pinned = activePinnedSlots(existingGroup, windows, savedPins ? [...savedPins] : [], w => this.appId(w));
                // A tile whose app is opening waits for the window of that launch
                // alone; the other tiles of the app are not reserved with it.
                const launching = this.launchReservedTiles(monitor, existingGroup);
                if (launching.size) {
                    pinned = [...pinned];
                    for (const index of launching) pinned[index] = LAUNCHING;
                }
                let slots = reserveAppSlots(reconcileSlots(previous, windows, compact && profile?.preset !== 'custom'), pinned,
                    w => this.appId(w), compact && profile?.preset !== 'custom', previous);
                if (profile?.preset === 'custom')
                    slots = fitCustomSlots(slots, profile.slotCount ?? profile.tiles?.length, pinned);
                this.groups.set(key, slots);
                // The work area is a GObject: its fields are accessors, so spreading it copies nothing.
                const tiledArea = this.area(monitor);
                this.tiledAreas?.set(monitor, {x: tiledArea.x, y: tiledArea.y,
                    width: tiledArea.width, height: tiledArea.height});
                const rects = this.slotRects(monitor, slots.length);
                slots.forEach((w, i) => {
                    if (!w || w.fullscreen || this.awaitingShow(w)) return;
                    const record = this.records.get(w);
                    record.original ??= this.snapshot(w);
                    if (releaseMaximized) w.unmaximize();
                    this.place(w, rects[i], false, false, motionGuides);
                });
            }
        } finally { this.busy = false; }
        this.rememberTiles();
        this.syncFloatingStacks();
        this.updateBorder();
        this.updatePinnedPlaceholders();
        this.publishPreviewState();
    }

    // A dock or panel that reserves or releases space changes the grid. The
    // reserved slots follow at once; the windows are tiled again when the area
    // differs from the one they were placed on, e.g. a fixed dock rebuilt after
    // a monitor change. An autohide dock reserves no space and moves nothing.
    workareasChanged() {
        if (this.pinnedPlaceholders?.size) this.updatePinnedPlaceholders();
        if (this.running) this.syncFloatingStacks();
        if (!this.running || this.locked || !this.tiledAreas?.size) return;
        const moved = [...this.tiledAreas].some(([monitor, tiled]) => {
            if (monitor >= Main.layoutManager.monitors.length) return false;
            const area = this.area(monitor);
            return ['x', 'y', 'width', 'height'].some(side => Math.abs(area[side] - tiled[side]) > 1);
        });
        if (moved) this.schedule(false);
    }

    clearPinnedPlaceholders() {
        if (!this.pinnedPlaceholders) return;
        for (const {button} of this.pinnedPlaceholders.values()) button.destroy();
        this.pinnedPlaceholders.clear();
    }

    pinnedSlotState(id, monitor, space, index, used = new Set()) {
        const normalize = value => (value ?? '').replace(/\.desktop$/i, '').toLowerCase();
        const workspace = global.workspace_manager.get_active_workspace();
        const matches = [...this.records].filter(([w]) => normalize(this.appId(w)) === normalize(id));
        const minimized = matches.filter(([w, record]) => !used.has(w) && w.minimized &&
            !record.parked && !record.restoreParked && !record.floating && this.windowInSpace(w, space) &&
            w.get_monitor() === monitor && w.get_workspace() === workspace);
        const window = minimized.find(([w, record]) => record.minimizeSlots?.[index] === w)?.[0] ??
            minimized[0]?.[0] ?? null;
        if (window) return {window, state: 'MINIMIZED'};
        const floating = matches.find(([w, record]) => !used.has(w) && record.floating &&
            this.windowInSpace(w, space) && w.get_monitor() === monitor && w.get_workspace() === workspace)?.[0];
        if (floating) return {window: floating, state: 'FLOATING'};
        if (this.pendingTileOpening(id, monitor, space, index, workspace)) return {window: null, state: 'OPENING'};
        // Windows of the app already tiled in this Space are not the pinned one.
        const here = new Set(this.groups?.get(this.key(monitor, space)) ?? []);
        const elsewhere = matches.some(([w]) => !here.has(w) && !used.has(w));
        // NO WINDOW: the app is open here, without a window for this tile.
        return {window: null, state: elsewhere ? 'OPEN ELSEWHERE' : matches.length ? 'NO WINDOW' : 'CLOSED'};
    }

    // Empty tiles of the active Space that the arrangement keeps for a launch.
    launchReservedTiles(monitor, slots = this.groups.get(this.key(monitor)) ?? []) {
        const space = this.activeSpace(monitor);
        return new Set(this.launchingApps(monitor, space).map((id, index) => id && !slots?.[index] ? index : -1)
            .filter(index => index >= 0));
    }
    // An empty tile kept for a pinned app or for an app that is opening.
    reservedPinnedSlot(monitor, index, slots = this.groups.get(this.key(monitor)) ?? []) {
        return Boolean(!slots[index] && (this.profiles?.[this.profileKey(monitor)]?.pinned?.[index] ||
            this.launchReservedTiles(monitor, slots).has(index)));
    }
    // The empty tile a dragged window fills, instead of swapping or being
    // inserted: the tile pinned for its app that it is aimed at. From another
    // display also the free tile aimed at, or the one that waits for its app,
    // and otherwise the first empty tile pinned for its app.
    dropFillSlot(monitor, w, x, y, crossing = false) {
        const slots = this.groups.get(this.key(monitor)) ?? [];
        if (!slots.length) return null;
        const pins = this.profiles?.[this.profileKey(monitor)]?.pinned ?? [], id = this.appId(w);
        const rects = this.slotRects(monitor, slots.length), aimed = nearestSlot(rects, x, y);
        const own = index => !slots[index] && Boolean(pins[index]) && pins[index] === id;
        const free = index => {
            if (slots[index] || pins[index]) return false;
            const launching = this.launchReservedTiles(monitor, slots).has(index) &&
                this.launchingTiles(monitor, this.activeSpace(monitor)).get(index);
            return !launching || launching === appKey(id);
        };
        const index = aimed >= 0 && (own(aimed) || (crossing && free(aimed))) ? aimed
            : crossing ? slots.findIndex((_item, i) => own(i)) : -1;
        return index >= 0 ? {index, rect: rects[index]} : null;
    }
    // A window of the app on this display that the Space of a tile does not show.
    freeAppWindow(id, monitor, space, workspace) {
        const windows = [...this.records].filter(([w, r]) => appKey(this.appId(w)) === appKey(id) &&
            w.get_workspace() === workspace && w.get_monitor() === monitor && this.eligible(w) && !r.floating &&
            !this.matchesAppRule(w, 'excluded-apps') && !this.windowInSpace(w, space));
        return (windows.find(([, r]) => r.parked) ?? windows[0])?.[0] ?? null;
    }
    // Shows in a tile a window that belongs to another Space of the display:
    // both Spaces share it from then on.
    showWindowInTile(w, monitor, space, index) {
        this.checkpoint();
        const record = this.records.get(w), key = this.key(monitor, space);
        const slots = [...(this.groups.get(key) ?? [])];
        for (let i = 0; i <= index; i++) slots[i] ??= null;
        record.spaces = new Set([...this.windowSpaces(w), space]); record.space = space;
        record.parked = false; record.restoreParked = false; record.minimizeSlots = null;
        this.busy = true;
        try { if (w.minimized) w.unminimize(); } finally { this.busy = false; }
        slots[index] = w;
        this.groups.set(key, slots);
        this.persistWindowSharing();
        this.writeProfiles();
        this.tile(true);
        w.activate(global.get_current_time());
    }

    updatePinnedPlaceholders() {
        if (!this.pinnedPlaceholders) return;
        if (this.drag?.started) return;
        if (!this.running || this.locked || this.studio || this.layoutSwitcher || Main.overview.visible ||
            this.spaceTransitions.size) {
            this.clearPinnedPlaceholders();
            return;
        }
        const desired = new Map(), workspace = global.workspace_manager.get_active_workspace();
        const used = new Set();
        for (let monitor = 0; monitor < Main.layoutManager.monitors.length; monitor++) {
            const space = this.activeSpace(monitor), pins = this.profiles[this.profileKey(monitor, space)]?.pinned;
            // Cards stay below a maximized or fullscreen window instead of being
            // removed, so they are already in place when it leaves, not popping in.
            if (!Array.isArray(pins) || !pins.some(Boolean)) continue;
            const slots = this.groups.get(this.key(monitor, space)) ?? [];
            // Trailing unpinned entries must not select a larger grid than the windows use.
            const rects = this.slotRects(monitor, slots.length, space);
            // A window minimized or closed while a maximized one defers the retile
            // still holds its slot: its card must show now, not after the retile.
            const live = new Set(this.windows(monitor, space));
            for (let index = 0; index < pins.length; index++) {
                const id = pins[index], rect = rects[index];
                if (!id || live.has(slots[index]) || !rect) continue;
                const {window, state} = this.pinnedSlotState(id, monitor, space, index, used);
                if (window) used.add(window);
                desired.set(`${monitor}:${index}`, {id, rect, monitor, space, index, window, state});
            }
        }
        for (const [key, current] of this.pinnedPlaceholders) {
            const next = desired.get(key);
            if (next && current.id === next.id && current.window === next.window && current.state === next.state)
                continue;
            current.button.destroy();
            this.pinnedPlaceholders.delete(key);
        }
        for (const [key, entry] of desired) {
            let current = this.pinnedPlaceholders.get(key);
            if (!current) {
                const app = this.appForId(entry.id);
                const name = app?.get_name() ?? entry.id.replace(/\.desktop$/i, '');
                const available = Boolean(entry.window || app?.get_app_info?.());
                const unavailable = entry.state === 'CLOSED' && !available;
                const content = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
                    style_class: 'snaptess-pin-placeholder-content',
                    x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
                content.add_child(app?.create_icon_texture(32) ??
                    new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 32}));
                const labels = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
                    style_class: 'snaptess-pin-placeholder-labels', x_align: Clutter.ActorAlign.CENTER});
                const title = new St.Label({text: name, style_class: 'snaptess-pin-placeholder-name'});
                title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                title.clutter_text.single_line_mode = true;
                labels.add_child(title);
                labels.add_child(new St.Label({text: `PINNED · ${unavailable ? 'UNAVAILABLE' : entry.state}`,
                    style_class: 'snaptess-pin-placeholder-state'}));
                content.add_child(labels);
                const actionable = entry.state === 'MINIMIZED' || entry.state === 'FLOATING' ||
                    (['CLOSED', 'NO WINDOW', 'OPEN ELSEWHERE'].includes(entry.state) && available);
                const button = new St.Button({style_class: `snaptess-pin-placeholder${unavailable ? ' unavailable' : ''}`,
                    accessible_name: `${entry.state === 'FLOATING' ? 'Tile floating window' :
                        entry.window ? 'Restore window' : !actionable ? entry.state :
                        entry.state === 'OPEN ELSEWHERE' ? 'Open a window here' :
                        entry.state === 'NO WINDOW' ? 'Open a window' : 'Open application'}: ${name}`,
                    reactive: actionable, can_focus: actionable,
                    child: content});
                button.connect('clicked', () => {
                    if (this.pinnedPlaceholders.get(key)?.button !== button || !this.running || this.studio || this.layoutSwitcher) return;
                    this.activatePinnedPlaceholder(entry, workspace);
                });
                // Keep the card above the desktop background and below real windows.
                global.window_group.add_child(button);
                current = {...entry, button, title};
                this.pinnedPlaceholders.set(key, current);
            }
            const width = Math.max(1, entry.rect.width - VISUAL.inset * 2);
            const height = Math.max(1, entry.rect.height - VISUAL.inset * 2);
            current.title.set_width(Math.max(24, width - 32));
            current.button.set_size(width, height);
            current.button.set_position(Math.round(entry.rect.x + (entry.rect.width - width) / 2),
                Math.round(entry.rect.y + (entry.rect.height - height) / 2));
            current.button.set_style(`border-radius: ${radiusStyle(
                this.records.get(entry.window)?.windowRadius, 12,
                this.records.get(entry.window)?.visualScale ?? 1)};`);
            if (width < 150 || height < 125) current.button.add_style_class_name('compact');
            else current.button.remove_style_class_name('compact');
        }
        this.stackPinnedPlaceholders();
    }

    activatePinnedPlaceholder(entry, workspace = global.workspace_manager.get_active_workspace()) {
        if (entry.state === 'FLOATING' && this.records.get(entry.window)?.floating) {
            this.checkpoint();
            this.records.get(entry.window).floating = false;
            if (entry.window.minimized) entry.window.unminimize();
            this.tile(true);
            entry.window.activate(global.get_current_time());
        } else if (entry.window && this.records.has(entry.window) && entry.window.minimized) {
            entry.window.unminimize();
            entry.window.activate(global.get_current_time());
        } else if (['CLOSED', 'NO WINDOW', 'OPEN ELSEWHERE'].includes(entry.state) &&
            !this.pendingTileOpening(entry.id, entry.monitor, entry.space, entry.index, workspace)) {
            // OPEN ELSEWHERE: a window in another Space of this display is shown
            // here at once; otherwise the app opens a window for this tile.
            const free = entry.state === 'OPEN ELSEWHERE' &&
                this.freeAppWindow(entry.id, entry.monitor, entry.space, workspace);
            if (free) { this.showWindowInTile(free, entry.monitor, entry.space, entry.index); return; }
            const tiles = Array.from({length: entry.index + 1}, (_, i) => i === entry.index ? entry.id : null);
            this.launchLayoutApps([entry.id], entry.monitor, entry.space, workspace, tiles);
        }
    }

    stackPinnedPlaceholders() {
        if (!this.pinnedPlaceholders?.size) return;
        const bottomWindow = global.window_group.get_children().find(actor => actor.meta_window);
        if (!bottomWindow) return;
        for (const {button} of this.pinnedPlaceholders.values())
            global.window_group.set_child_below_sibling(button, bottomWindow);
    }

    windowActor(w) {
        try {
            return w?.get_compositor_private?.() ??
                global.get_window_actors().find(actor => actor.meta_window === w) ?? null;
        } catch {
            return global.get_window_actors().find(actor => actor.meta_window === w) ?? null;
        }
    }
    forgetWindowActor(record, actor) {
        record.actorDestroySignal = 0;
        record.radiusActorSignal = 0;
        record.borderActorSignals = [];
        if (record.effectActor === actor) { record.effectActor = null; record.effectSignal = 0; }
        record.traceSignals = record.traceSignals.filter(([traced]) => traced !== actor);
    }
    disconnectWindowActor(record, actor) {
        if (!actor || !record.actorDestroySignal) return;
        for (const id of [record.radiusActorSignal, ...record.borderActorSignals, record.actorDestroySignal])
            if (id) actor.disconnect(id);
        record.actorDestroySignal = 0;
        record.radiusActorSignal = 0;
        record.borderActorSignals = [];
    }
    disconnectWindowEffects(record) {
        if (!record) return;
        const actor = record.effectActor, id = record.effectSignal;
        record.effectActor = null;
        record.effectSignal = 0;
        if (actor && id) {
            try { actor.disconnect(id); } catch { /* actor may already be disposed */ }
        }
    }
    watchWindowEffects(w) {
        const record = this.records.get(w);
        if (!record || record.effectSignal) return;
        const actor = this.windowActor(w);
        if (!actor) return;
        try {
            record.effectActor = actor;
            record.effectSignal = actor.connect('effects-completed', () => {
                this.traceWindow(w, 'effects-completed');
                if (!record.windowRadius && global.display.focus_window === w) this.invalidateWindowRadius(w, true);
                if (global.display.focus_window === w) {
                    this.updateBorder(); this.updateWindowActionsPosition(w);
                }
                if (!this.running || this.records.get(w) !== record || !record.tileRect || record.floating) return;
                if (record.restorePending && !this.isSpecialWindow(w)) this.queueWindowRestore(w, 0);
                else this.scheduleWindowScale(w, 0);
            });
        } catch {
            record.effectActor = null;
            record.effectSignal = 0;
        }
    }
    resetWindowScale(w, clearTarget = false) {
        const actor = this.windowActor(w);
        const record = this.records.get(w);
        if (record) {
            this.cancel(record.scaleTimer); record.scaleTimer = 0;
        }
        if (actor && !this.windowEffectActive(actor)) {
            actor.set_pivot_point(0, 0);
            actor.set_scale(1, 1);
            actor.translation_x = 0;
            actor.translation_y = 0;
        }
        if (record) {
            record.visualScale = 1;
            if (clearTarget) {
                record.tileRect = null;
                record.backingRect = null;
                record.scaleNegotiated = false;
                record.linkedResizeEligible = false;
            }
            this.traceWindow(w, 'reset-scale');
        }
    }
    scalesApp(w) {
        return this.matchesAppRule(w, 'scaled-apps');
    }
    scalesWindow(w) {
        return this.scalesApp(w) || Boolean(this.records.get(w)?.linkedResizeScale);
    }
    scheduleRepairBudgetReset(w) {
        const record = this.records.get(w);
        if (!record) return;
        this.cancel(record.repairResetTimer);
        record.repairResetTimer = this.later(RESTORE_STABILIZE_MS, () => {
            record.repairResetTimer = 0;
            record.placementMoves = 0;
        });
    }
    minimumSize(w) {
        if (typeof w.get_min_size !== 'function') return {width: 0, height: 0};
        try {
            const [known, width, height] = w.get_min_size();
            if (!known) return {width: 0, height: 0};
            const minimum = {width: Math.max(0, width), height: Math.max(0, height)};
            if (typeof w.client_rect_to_frame_rect === 'function') {
                try {
                    const frame = w.client_rect_to_frame_rect(new Mtk.Rectangle({x: 0, y: 0,
                        ...minimum}));
                    return {width: Math.max(minimum.width, frame.width),
                        height: Math.max(minimum.height, frame.height)};
                } catch { /* fall back to the client minimum */ }
            }
            return minimum;
        } catch { return {width: 0, height: 0}; }
    }
    applyWindowScale(w, actor, scale, target, scaleY = scale) {
        const frame = w.get_frame_rect();
        const buffer = typeof w.get_buffer_rect === 'function' ? w.get_buffer_rect() : frame;
        const pivot = frameScalePivot(frame, buffer, actor.get_width?.(), actor.get_height?.());
        actor.set_pivot_point(pivot.x, pivot.y);
        actor.set_scale(scale, scaleY);
        actor.translation_x = target.x - frame.x;
        actor.translation_y = target.y - frame.y;
    }
    fitLinkedResize(w, actor, target) {
        const frame = w.get_frame_rect();
        const scaleX = target.width / Math.max(1, frame.width);
        const scaleY = target.height / Math.max(1, frame.height);
        this.applyWindowScale(w, actor, scaleX, target, scaleY);
        const record = this.records.get(w);
        if (record) record.visualScale = Math.min(scaleX, scaleY);
    }
    correctWindowScale(w) {
        const record = this.records.get(w), actor = this.windowActor(w);
        if (!record?.tileRect || !actor || record.floating || w.minimized || w.fullscreen || w.get_maximize_flags()) return;
        if (!this.running || this.busy || record.placing || this.drag || global.display.is_grabbed()) return;
        if (this.windowEffectActive(actor)) return; // effects-completed resumes us
        if (record.restorePending && !record.restoreStarted) return;
        const frame = w.get_frame_rect(), target = record.tileRect;
        const scaled = this.scalesWindow(w);
        if (scaled && !record.scaleNegotiated) {
            const reported = this.minimumSize(w);
            if (reported?.width || reported?.height) record.scaleMinimum = reported;
            else record.scaleMinimum ??= {width: frame.width, height: frame.height};
            record.scaleMinimum = largerSize(record.scaleMinimum, record.learnedMinimum);
            const fitted = fitMinimumSize(target, record.scaleMinimum.width, record.scaleMinimum.height);
            record.scaleNegotiated = fitted.scale < 0.999;
            record.backingRect = {...fitted.frame};
            if (fitted.scale < 0.999 &&
                (Math.abs(frame.width - fitted.frame.width) > 1 || Math.abs(frame.height - fitted.frame.height) > 1)) {
                this.requestWindowGeometry(w, 'backing-fit', fitted.frame);
                this.scheduleWindowScale(w, 120);
                return;
            }
        }
        // Ordinary client commits may move a window after its initial configure.
        // Repair position without renegotiating size, with a finite per-placement budget.
        if (!record.restorePending && record.restoreMoves < MAX_RESTORE_MOVES &&
            record.placementMoves < MAX_RESTORE_MOVES &&
            (Math.abs(frame.x - target.x) > 1 || Math.abs(frame.y - target.y) > 1)) {
            record.placementMoves++;
            this.requestWindowGeometry(w, 'tile-position', target, true);
            this.scheduleRepairBudgetReset(w);
        }
        const actual = w.get_frame_rect();
        const sizeMismatch = Math.abs(actual.width - record.backingRect.width) > 1 ||
            Math.abs(actual.height - record.backingRect.height) > 1;
        const positionMismatch = Math.abs(actual.x - target.x) > 1 || Math.abs(actual.y - target.y) > 1;
        const linkedPreview = record.linkedResizePending || record.linkedResizeEligible;
        if (linkedPreview && (sizeMismatch || positionMismatch)) this.fitLinkedResize(w, actor, target);
        if (!record.restorePending && scaled && !linkedPreview && sizeMismatch &&
            record.sizeRepairs < MAX_SIZE_REPAIRS) {
            // A scale-to-fit client that stays larger than its backing size may
            // have a higher real minimum than reported. Once the size has
            // settled, repeat the request once; if it is refused again, learn
            // that minimum and request a backing size with the tile's
            // proportions, so the scaled image fills the tile instead of being
            // letterboxed. A window merely resized externally accepts the repeat.
            const refusedWidth = actual.width > record.backingRect.width + 1;
            const refusedHeight = actual.height > record.backingRect.height + 1;
            if (refusedWidth || refusedHeight) {
                const size = `${actual.width}:${actual.height}`;
                if (record.mismatchSize !== size) {
                    record.mismatchSize = size;
                    record.mismatchSince = Date.now();
                }
                const settleAt = Math.max(record.sizeRejectUntil, record.mismatchSince + SIZE_MISMATCH_STABLE_MS);
                if (Date.now() >= settleAt && !record.backingRepairSent) {
                    record.backingRepairSent = true;
                    record.sizeRepairs++;
                    record.mismatchSize = null; record.mismatchSince = 0;
                    this.requestWindowGeometry(w, 'tile-size', record.backingRect);
                    this.scheduleWindowScale(w, SIZE_MISMATCH_STABLE_MS);
                } else if (Date.now() >= settleAt) {
                    record.learnedMinimum = largerSize(record.learnedMinimum, {
                        width: refusedWidth ? actual.width : 0, height: refusedHeight ? actual.height : 0});
                    record.scaleMinimum = largerSize(record.scaleMinimum, record.learnedMinimum);
                    const fitted = fitMinimumSize(target, record.scaleMinimum.width, record.scaleMinimum.height);
                    if (Math.abs(fitted.frame.width - record.backingRect.width) > 1 ||
                        Math.abs(fitted.frame.height - record.backingRect.height) > 1) {
                        record.sizeRepairs++;
                        record.backingRect = {...fitted.frame};
                        this.traceWindow(w, 'learn-minimum', {learnedMinimum: record.learnedMinimum});
                        this.requestWindowGeometry(w, 'backing-fit', fitted.frame);
                        this.scheduleWindowScale(w, 120);
                        return;
                    }
                } else {
                    this.scheduleWindowScale(w, Math.max(50, settleAt - Date.now()));
                }
            }
        }
        if (!record.restorePending && !scaled && sizeMismatch) {
            const size = `${actual.width}:${actual.height}`;
            if (record.mismatchSize !== size) {
                record.mismatchSize = size;
                record.mismatchSince = Date.now();
            }
            if (record.sizeRepairs < MAX_SIZE_REPAIRS) {
                record.sizeRepairs++;
                this.requestWindowGeometry(w, 'tile-size', record.backingRect);
                this.scheduleWindowScale(w, record.sizeRepairs === 1 ? 400 : 120);
                return;
            }
            if (Date.now() < record.sizeRejectUntil ||
                Date.now() - record.mismatchSince < SIZE_MISMATCH_STABLE_MS) {
                this.scheduleWindowScale(w, 250);
                return;
            }
            const nativeFit = record.nativeFitSizes.some(size =>
                target.width + 1 >= size.width && target.height + 1 >= size.height);
            const minimum = nativeFit ? this.minimumSize(w) : null;
            if (record.rapidLayoutRecovery && nativeFit &&
                minimum.width <= target.width + 1 && minimum.height <= target.height + 1) {
                // The client has already accepted a tile no larger than this one.
                // A late configure from a previous layout is not a size refusal.
                if (record.sizeRepairs < MAX_KNOWN_FIT_REPAIRS) {
                    record.sizeRepairs++;
                    this.requestWindowGeometry(w, 'known-fit', record.backingRect);
                    this.scheduleWindowScale(w, 1000);
                }
                return;
            }
            if (record.linkedResizePending || record.linkedResizeEligible) {
                // The client accepted the old size but rejected this divider position.
                // Keep the user's explicit resize tiled with a local scale fallback.
                record.linkedResizePending = false;
                record.linkedResizeScale = true;
                record.scaleMinimum = this.minimumSize(w);
                this.place(w, target, false, true, false);
                return;
            }
            // An ordinary unlisted client rejected its tile. Centre it, as Float
            // does: its original geometry may be the tile it held before this
            // layout, where it would look tiled and cover its neighbors.
            record.floating = true;
            this.busy = true;
            try { this.placeFloating(w); }
            finally { this.busy = false; }
            this.schedule(true);
            return;
        }
        if (!sizeMismatch && !positionMismatch) {
            record.linkedResizePending = false;
            if (record.linkedResizeScale && Math.abs(actual.width - target.width) <= 1 &&
                Math.abs(actual.height - target.height) <= 1) record.linkedResizeScale = false;
            record.mismatchSize = null; record.mismatchSince = 0;
            if (!scaled && !record.nativeFitSizes.some(size =>
                Math.abs(size.width - target.width) <= 1 && Math.abs(size.height - target.height) <= 1)) {
                record.nativeFitSizes.push({width: target.width, height: target.height});
                if (record.nativeFitSizes.length > 12) record.nativeFitSizes.shift();
            }
        }
        if (scaled) {
            if (linkedPreview) this.fitLinkedResize(w, actor, target);
            else {
                const scale = Math.max(0.05, Math.min(1,
                    target.width / Math.max(1, actual.width), target.height / Math.max(1, actual.height)));
                this.applyWindowScale(w, actor, scale, target);
                record.visualScale = scale;
            }
            this.traceWindow(w, 'apply-exception-scale');
        } else if (!linkedPreview || (!positionMismatch && !sizeMismatch)) {
            actor.set_pivot_point(0, 0);
            actor.set_scale(1, 1);
            actor.translation_x = 0;
            actor.translation_y = 0;
            record.visualScale = 1;
            this.traceWindow(w, 'enforce-native-scale');
        }
        if (global.display.focus_window === w) this.updateBorder();
    }
    scheduleWindowScale(w, delay = 90) {
        const record = this.records.get(w);
        if (!record) return;
        this.cancel(record.scaleTimer);
        record.scaleTimer = this.later(delay, () => {
            if (!this.records.has(w)) return;
            record.scaleTimer = 0;
            this.correctWindowScale(w);
            // Resume corner sampling after the pending native fit check, not
            // while its client buffer may still represent the previous size.
            if (this.records.get(w) === record && !record.scaleTimer && record.radiusDirty)
                this.queueWindowRadius(w);
        });
    }
    validateTransformsAfterGrab() {
        // Mutter can finish a grab after the geometry signals and leave an old
        // actor transform behind. Recheck after its short and long effects settle.
        for (const delay of [180, 650, 1400]) this.later(delay, () => {
            if (!this.running || this.drag || global.display.is_grabbed()) return;
            for (const [w, record] of this.records) {
                if (record.tileRect && !record.floating && !w.minimized && !this.isSpecialWindow(w))
                    this.scheduleWindowScale(w, 0);
            }
        });
    }
    place(w, rect, restoring = false, force = false, motionGuides = true) {
        if (!rect || this.isSpecialWindow(w) || this.awaitingShow(w)) return;
        this.watchWindowEffects(w);
        const actor = this.windowActor(w), record = this.records.get(w);
        if (!record) return;
        const previousTile = record.tileRect ? {...record.tileRect} : null;
        const targetChanged = !previousTile ||
            ['x', 'y', 'width', 'height'].some(key => Math.abs(previousTile[key] - rect[key]) > 1);
        if (previousTile && targetChanged) this.invalidateWindowRadius(w, true);
        const reusable = !force && !restoring && !record.restorePending && !record.specialState &&
            record.tileRect && record.backingRect &&
            ['x', 'y', 'width', 'height'].every(key => Math.abs(record.tileRect[key] - rect[key]) <= 1);
        if (!restoring) {
            const now = Date.now();
            if (targetChanged) {
                const rapid = record.lastTileChangeAt && now - record.lastTileChangeAt < RAPID_LAYOUT_WINDOW_MS;
                record.sizeRejectUntil = now + (rapid ? RAPID_LAYOUT_SETTLE_MS : SIZE_REJECTION_GRACE_MS);
                record.rapidLayoutRecovery = Boolean(rapid);
                record.lastTileChangeAt = now;
            }
            record.placementMoves = 0;
            record.restoreMoves = 0;
            record.sizeRepairs = 0;
            record.backingRepairSent = false;
            record.mismatchSize = null;
            record.mismatchSince = 0;
            this.cancel(record.repairResetTimer); record.repairResetTimer = 0;
            // Explicit arrangement (including a manual drop) owns a new target.
            this.cancel(record.restoreTimer); record.restoreTimer = 0;
            this.cancel(record.settleTimer); record.settleTimer = 0;
            record.restorePending = false;
            record.restoreUntil = 0;
            record.restoreQuietUntil = 0;
        }
        if (reusable) {
            if (actor) {
                if (record.linkedResizePending || record.linkedResizeEligible)
                    this.fitLinkedResize(w, actor, rect);
                else if (this.scalesApp(w) && record.visualScale < 0.999)
                    this.applyWindowScale(w, actor, record.visualScale, rect);
                this.scheduleWindowScale(w, 0);
            }
            return;
        }
        if (motionGuides && !restoring && previousTile) this.animatePlacement(w, previousTile, rect);
        const scaled = this.scalesWindow(w);
        const linkedPreview = Boolean(actor && (record.linkedResizePending || record.linkedResizeEligible));
        const preserveScale = linkedPreview || Boolean(scaled && actor && record.visualScale < 0.999);
        if (!preserveScale) this.resetWindowScale(w);
        record.tileRect = {...rect};
        const configuredMinimum = scaled ? this.minimumSize(w) : null;
        const minimum = largerSize(configuredMinimum?.width || configuredMinimum?.height
            ? configuredMinimum : record.scaleMinimum ?? {width: 0, height: 0}, record.learnedMinimum);
        const fitted = scaled ? fitMinimumSize(rect, minimum.width, minimum.height) : {frame: rect, scale: 1};
        record.backingRect = {...fitted.frame};
        record.scaleNegotiated = !scaled;
        const currentFrame = w.get_frame_rect();
        const interimScale = preserveScale ? Math.max(0.05, Math.min(fitted.scale,
            rect.width / Math.max(1, currentFrame.width), rect.height / Math.max(1, currentFrame.height))) : 1;
        if (linkedPreview) this.fitLinkedResize(w, actor, rect);
        else if (preserveScale) {
            this.applyWindowScale(w, actor, interimScale, rect);
            record.visualScale = interimScale;
        }
        const sameBackingSize = preserveScale &&
            Math.abs(currentFrame.width - record.backingRect.width) <= 1 &&
            Math.abs(currentFrame.height - record.backingRect.height) <= 1;
        this.requestWindowGeometry(w, restoring ? 'restore' : 'place', record.backingRect, sameBackingSize);
        if (linkedPreview) this.fitLinkedResize(w, actor, rect);
        else if (preserveScale) this.applyWindowScale(w, actor, interimScale, rect);
        if (actor) this.scheduleWindowScale(w);
    }
    // The Shell's own accent and accent text colors, which follow the style and
    // stay readable; the pale palette is only a fallback.
    accentColors() {
        const hex = c => `#${[c.red, c.green, c.blue].map(v => v.toString(16).padStart(2, '0')).join('')}`;
        try {
            const [accent, text] = St.ThemeContext.get_for_stage(global.stage).get_accent_color();
            return {accent: hex(accent), text: hex(text)};
        } catch {
            const colors = {blue: '#62a0ea', teal: '#5bc8af', green: '#57e389', yellow: '#f8e45c',
                orange: '#ffbe6f', red: '#ed333b', pink: '#f66151', purple: '#c061cb', slate: '#99c1f1'};
            let accent = '#3584e4';
            try { accent = colors[this.interfaceSettings?.get_string('accent-color')] ?? accent; } catch { /* default */ }
            return {accent, text: '#ffffff'};
        }
    }
    accentColor() {
        return this.accentColors().accent;
    }
    accentFill(alpha = 0.12) {
        const hex = this.accentColor();
        const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
        return `rgba(${rgb.join(',')},${alpha})`;
    }
    refreshAccentStyles() {
        const accent = this.accentColor();
        for (const guide of [this.preview, this.swapToGuide])
            if (guide?.visible) this.setGuideRadius(guide,
                guide === this.preview ? this.previewWindow : this.swapToWindow,
                guide === this.preview ? 16 : 14);
        this.swapArrow?.set_style(`border-color: ${accent};`);
        this.updateSwapHints();
        this.previewLabel?.set_style(`border-color: ${accent};`);
        this.indicator?.set_style(this.running ? `color: ${accent};` : null);
        for (const dot of this.spaceDots ?? []) dot.set_style(`background-color: ${accent};`);
        if (this.floatAction?.has_style_class_name('selected'))
            this.floatAction.set_style(`background-color: ${this.accentFill(0.24)};`);
        this.updateBorder();
    }
    rebuildMonitorMenus() {
        for (const {menu} of this.monitorMenus) menu.destroy();
        this.monitorMenus = [];
        Main.layoutManager.monitors.forEach((_geometry, monitor) => {
            const menu = new PopupMenu.PopupSubMenuMenuItem(`Display ${monitor + 1}`);
            const spaces = Array.from({length: 3}, (_, space) =>
                menu.menu.addAction(`Space ${space + 1}`, () => this.switchSpace(space, monitor)));
            this.monitorSection.addMenuItem(menu);
            this.monitorMenus.push({menu, spaces});
        });
        this.spaceMenu = this.monitorMenus[0]?.menu ?? null;
    }
    updateMenuSensitivity() {
        const w = global.display.focus_window, record = this.records.get(w);
        const usable = Boolean(this.running && record && !w.minimized && !this.isSpecialWindow(w));
        this.arrangeItem?.setSensitive(this.running);
        this.floatItem?.setSensitive(usable && !this.matchesAppRule(w, 'excluded-apps'));
        const slots = usable && !record.floating ? this.groups.get(this.key(w.get_monitor())) ?? [] : [];
        this.swapItem?.setSensitive(slots.filter(Boolean).length > 1);
        this.undoItem?.setSensitive(this.running && this.history.length > 0);
        this.redoItem?.setSensitive(this.running && (this.redoHistory?.length ?? 0) > 0);
        for (const {menu} of this.monitorMenus ?? []) menu.setSensitive(this.running);
    }
    updatePanelStatus() {
        if (!this.statusItem) return;
        this.statusItem.label.text = `SnapTess  ·  ${this.running ? 'ON' : 'OFF'}`;
        for (const [monitor, {menu, spaces}] of (this.monitorMenus ?? []).entries()) {
            const space = this.activeSpace(monitor);
            const displayed = this.options(monitor, space).preset === 'custom' ? 'custom' :
                autoLayout(Math.max(1, this.groups.get(this.key(monitor, space))?.length ?? 1));
            const preset = PRESETS.find(([id]) => id === displayed)?.[1] ?? (displayed === 'custom' ? 'Custom' : displayed);
            menu.label.text = `Display ${monitor + 1}  ·  ${preset}  ·  Space ${space + 1}`;
            spaces.forEach((item, index) => item.setOrnament(index === space
                ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE));
        }
        this.indicator.set_style(this.running ? `color: ${this.accentColor()};` : null);
        this.updateMenuSensitivity();
    }
    hideSwapGuides() {
        this.cancel(this.swapGuideTimer); this.swapGuideTimer = 0;
        for (const actor of [this.swapFromGuide, this.swapToGuide, this.swapArrow]) {
            actor.remove_all_transitions(); actor.hide(); actor.opacity = 255;
        }
        this.swapFromWindow = null; this.swapToWindow = null;
    }
    hideSwapHints() {
        for (const hints of this.swapHints?.values() ?? []) for (const hint of hints) hint.hide();
    }
    swapHint(direction, n) {
        const hints = this.swapHints.get(direction);
        while (hints.length <= n) {
            const symbol = {left: '←', right: '→', up: '↑', down: '↓'}[direction];
            const hint = new St.Bin({style_class: 'snaptess-swap-hint', reactive: false,
                visible: false, width: 26, height: 26,
                child: new St.Label({text: symbol, x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER})});
            hints.push(hint);
            Main.layoutManager.addChrome(hint);
        }
        return hints[n];
    }
    swapTarget(w, slots, index) {
        return !this.reservedPinnedSlot(w.get_monitor(), index, slots);
    }
    updateSwapHints() {
        const w = this.swapWindow, record = this.records.get(w);
        if (!this.swapMode || !this.running || !record || record.floating || w.minimized || w.fullscreen ||
            w.get_maximize_flags() || this.drag?.started || this.studio || this.layoutSwitcher || Main.overview.visible) {
            this.hideSwapHints(); return;
        }
        const slots = this.groups.get(this.swapKey) ?? [];
        const from = slots.indexOf(w);
        if (from < 0) { this.hideSwapHints(); return; }
        const rects = this.slotRects(w.get_monitor(), slots.length);
        const source = rects[from], frame = this.visualWindowRect(w);
        if (!source || !frame) { this.hideSwapHints(); return; }
        // Filled: the window the arrow key swaps with; outlined: other neighbors on that side.
        const {accent, text: accentText} = this.accentColors(), available = i => this.swapTarget(w, slots, i);
        for (const [direction, hints] of this.swapHints) {
            const horizontal = direction === 'left' || direction === 'right';
            const neighbors = edgeNeighbors(rects, from, direction, available);
            const primary = swapNeighbor(rects, from, direction, available);
            neighbors.forEach(({index, center}, n) => {
                const hint = this.swapHint(direction, n);
                const along = Math.max(horizontal ? frame.y + 13 : frame.x + 13,
                    Math.min(center, horizontal ? frame.y + frame.height - 13 : frame.x + frame.width - 13));
                const x = horizontal ? (direction === 'left' ? frame.x : frame.x + frame.width) : along;
                const y = horizontal ? along : (direction === 'up' ? frame.y : frame.y + frame.height);
                hint.set_style(index === primary
                    ? `color: ${accentText}; background-color: ${accent}; border-color: ${accent};`
                    : `color: ${accent}; border-color: ${accent};`);
                hint.set_position(Math.round(x - 13), Math.round(y - 13));
                if (!hint.visible) hint.show();
            });
            for (const hint of hints.slice(neighbors.length)) hint.hide();
        }
    }
    hideGuides() {
        this.border.hide(); this.preview.hide(); this.previewLabel.hide(); this.hideSwapGuides(); this.hideSwapHints();
        this.previewWindow = null;
        this.hideWindowActions();
    }
    setPreviewApp(w) {
        if (!this.previewContent) return;
        this.previewContent.destroy_all_children();
        const app = this.windowApp(w);
        this.previewContent.add_child(app?.create_icon_texture(24) ??
            new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 24}));
        this.previewContent.add_child(new St.Label({text: app?.get_name() ?? 'Window'}));
    }
    showSwapGuides(from, to, sourceWindow = null, targetWindow = null) {
        this.hideSwapGuides();
        this.showRect(this.swapFromGuide, from); this.showRect(this.swapToGuide, to);
        this.swapFromWindow = sourceWindow; this.swapToWindow = sourceWindow;
        this.setGuideRadius(this.swapFromGuide, sourceWindow, 14);
        this.setGuideRadius(this.swapToGuide, sourceWindow, 14);
        this.swapArrow.text = targetWindow
            ? `Swap · ${this.appId(targetWindow).replace(/\.desktop$/i, '')}` : 'Move here';
        this.swapArrow.set_position(Math.round(to.x + 12), Math.round(to.y + 12));
        this.swapArrow.show();
        this.swapGuideTimer = this.later(360, () => {
            this.swapGuideTimer = 0;
            for (const actor of [this.swapFromGuide, this.swapToGuide, this.swapArrow]) {
                if (this.settings.get_boolean('animations'))
                    actor.ease({opacity: 0, duration: this.visualDuration(VISUAL.quick), mode: this.fadeMode(), onComplete: () => { actor.hide(); actor.opacity = 255; }});
                else actor.hide();
            }
        });
    }
    showRect(actor, rect) {
        const appearing = !actor.visible;
        actor.set_position(rect.x, rect.y); actor.set_size(rect.width, rect.height); actor.show();
        if (appearing && this.settings.get_boolean('animations')) {
            actor.opacity = 0;
            actor.ease({opacity: 255, duration: this.visualDuration(VISUAL.quick), mode: this.fadeMode()});
        } else if (appearing) actor.opacity = 255;
    }
    invalidateWindowRadius(w, retry = false, {focusOnly = false} = {}) {
        const record = this.records.get(w);
        if (!record) return;
        if (!focusOnly) record.activeWindowRadius = null;
        const hadRadius = Boolean(record.windowRadius);
        this.cancel(record.radiusTimer); record.radiusTimer = 0;
        record.radiusGeneration++;
        record.radiusDirty = true;
        // Keep failed attempts across repeated geometry notifications, or a
        // client that never yields pixels can postpone the fallback forever.
        if (hadRadius || retry) record.radiusAttempts = 0;
        if (hadRadius) {
            record.radiusFallbackReady = false;
            this.cancel(record.radiusFallbackTimer); record.radiusFallbackTimer = 0;
        }
        record.radiusPending = false;
        record.radiusMonitor = w.get_monitor();
        if (this.running && !w.minimized && global.display.focus_window !== w)
            this.queueWindowRadius(w, hadRadius ? 120 : 240);
        if (this.running && global.display.focus_window === w) this.updateBorder();
    }
    queueWindowRadius(w, delay = 0) {
        const record = this.records.get(w);
        if (!record || !record.radiusDirty || record.radiusPending || record.radiusAttempts >= 3) return;
        if (record.radiusTimer) {
            if (record.radiusTimerDelay <= delay) return;
            this.cancel(record.radiusTimer);
            record.radiusTimer = 0;
        }
        const generation = record.radiusGeneration;
        record.radiusTimerDelay = delay;
        record.radiusTimer = this.later(delay, () => {
            record.radiusTimer = 0;
            if (this.records.get(w) !== record || generation !== record.radiusGeneration) return;
            // scheduleWindowScale resumes this dirty measurement once the
            // outstanding placement check completes, without polling or retry.
            if (record.scaleTimer) return;
            record.radiusPending = true;
            record.radiusAttempts++;
            const focusGeneration = this.focusRadiusGeneration;
            const activeSample = global.display.focus_window === w && !this.focusRadiusLater;
            this.measureWindowRadius(w).then(radius => {
                if (this.records.get(w) !== record || generation !== record.radiusGeneration) return;
                record.radiusPending = false;
                if (radius) {
                    record.windowRadius = radius;
                    // Cache the active decoration separately: inactive client
                    // repaints must never replace the shape used on activation.
                    if (activeSample && global.display.focus_window === w &&
                        focusGeneration === this.focusRadiusGeneration)
                        record.activeWindowRadius = radius;
                    record.radiusDirty = false;
                    this.cancel(record.radiusFallbackTimer); record.radiusFallbackTimer = 0;
                    record.radiusFallbackReady = false;
                    this.updateBorder();
                    for (const [guide, window, fallback] of [
                        [this.swapFromGuide, this.swapFromWindow, 14],
                        [this.swapToGuide, this.swapToWindow, 14],
                        [this.preview, this.previewWindow, 16],
                    ]) if (window === w && guide.visible) this.setGuideRadius(guide, w, fallback);
                } else {
                    this.queueWindowRadius(w, 500);
                    if (record.radiusAttempts >= 3) {
                        record.windowRadius = null;
                        record.radiusDirty = false;
                        this.updateBorder();
                    }
                }
            }).catch(error => {
                if (this.records.get(w) !== record || generation !== record.radiusGeneration) return;
                record.radiusPending = false;
                console.debug(`[SnapTess] window radius fallback: ${error.message ?? error}`);
                this.queueWindowRadius(w, 500);
                if (record.radiusAttempts >= 3) {
                    record.windowRadius = null;
                    record.radiusDirty = false;
                    this.updateBorder();
                }
            });
        });
    }
    async measureWindowRadius(w) {
        const actor = this.windowActor(w), frame = this.visualWindowRect(w);
        if (!actor?.visible || frame.width < 3 || frame.height < 2 || this.windowEffectActive(actor)) return null;
        if (!this.radiusReadbackReady) {
            Gio._promisify(Shell.Screenshot, 'composite_to_stream');
            this.radiusReadbackReady = true;
        }
        // Render once before extracting either side. Separate narrow renders
        // can inherit different clipping/culling state and disagree at corners.
        const content = actor.paint_to_content(new Mtk.Rectangle({
            x: Math.round(frame.x), y: Math.round(frame.y),
            width: Math.round(frame.width), height: Math.round(frame.height),
        }));
        const texture = content?.get_texture?.();
        if (!texture) return null;
        const pixelScale = actor.get_resource_scale();
        const textureWidth = texture.get_width(), textureHeight = texture.get_height();
        const stripWidth = Math.min(Math.round(256 * pixelScale), Math.floor(textureWidth / 2));
        if (stripWidth < 3 || textureHeight < 2) return null;
        const measureSide = async side => {
            const stream = Gio.MemoryOutputStream.new_resizable();
            try {
                const pixbuf = await Shell.Screenshot.composite_to_stream(
                    texture, side === 'right' ? textureWidth - stripWidth : 0, 0,
                    stripWidth, textureHeight, 1, null, 0, 0, 1, stream);
                return plausibleWindowRadius(radiusFromPixels(pixbuf.get_pixels(), pixbuf.get_rowstride(),
                    pixbuf.get_n_channels(), pixbuf.get_width(), pixbuf.get_height(),
                    pixbuf.get_has_alpha(), side, pixelScale));
            } finally { stream.close(null); }
        };
        const left = await measureSide('left');
        const right = await measureSide('right');
        const currentFrame = this.visualWindowRect(w);
        if (this.windowActor(w) !== actor || this.windowEffectActive(actor) ||
            ['x', 'y', 'width', 'height'].some(key => Math.abs(currentFrame[key] - frame[key]) > 1))
            return null;
        if (!left && !right) return null;
        const scale = actor.get_scale()[0] || 1;
        return {top: (left?.top ?? 0) / scale, bottom: (left?.bottom ?? 0) / scale,
            topRight: (right?.top ?? 0) / scale, bottomRight: (right?.bottom ?? 0) / scale};
    }
    setGuideRadius(guide, w, fallback) {
        const record = this.records.get(w);
        if (record && !record.windowRadius) this.queueWindowRadius(w);
        const accent = guide === this.preview || guide === this.swapToGuide;
        guide.set_style(`border-radius: ${radiusStyle(record?.windowRadius, fallback,
            record?.visualScale ?? 1)};${accent ? `border-color: ${this.accentColor()}; background-color: ${this.accentFill()};` : ''}`);
    }
    visualWindowRect(w) {
        const frame = w.get_frame_rect(), actor = this.windowActor(w);
        if (!actor) return frame;
        const [scaleX, scaleY] = actor.get_scale();
        const pivot = actor.get_pivot_point();
        return visualFrameRect(frame, {x: actor.x, y: actor.y, width: actor.width, height: actor.height,
            scaleX, scaleY, pivotX: Array.isArray(pivot) ? pivot[0] : pivot.x,
            pivotY: Array.isArray(pivot) ? pivot[1] : pivot.y,
            translationX: actor.translation_x, translationY: actor.translation_y});
    }
    borderMonitorScale(w) {
        const themeScale = St.ThemeContext.get_for_stage(global.stage).get_scale_factor();
        return themeScale === 1 ? global.display.get_monitor_scale(w.get_monitor()) : themeScale;
    }
    animatePlacement(w, from, to) {
        if (!this.settings.get_boolean('animations') ||
            ['x', 'y', 'width', 'height'].every(key => Math.abs(from[key] - to[key]) <= 2)) return;
        const record = this.records.get(w);
        if (record?.motionGuide) { this.motionGuides.delete(record.motionGuide); record.motionGuide.destroy(); }
        const actor = this.windowActor(w);
        let guide = null;
        if (actor?.visible && !w.minimized && !this.windowEffectActive(actor) &&
            !global.display.is_grabbed() && (record?.visualScale ?? 1) >= 0.999) {
            try { guide = new Clutter.Clone({source: actor, reactive: false}); }
            catch { /* An unavailable texture falls back to the application footprint. */ }
        }
        if (!guide) {
            const app = this.windowApp(w);
            guide = new St.BoxLayout({style_class: 'snaptess-placement-ghost', reactive: false,
                x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
            this.setGuideRadius(guide, w, 12);
            guide.add_child(app?.create_icon_texture(24) ??
                new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 24}));
            guide.add_child(new St.Label({text: app?.get_name() ?? 'Window'}));
        }
        guide.set_position(from.x, from.y); guide.set_size(from.width, from.height);
        guide.opacity = 145;
        global.window_group.add_child(guide);
        this.motionGuides.add(guide);
        if (record) record.motionGuide = guide;
        guide.ease({x: to.x, y: to.y, width: to.width, height: to.height,
            duration: this.visualDuration(VISUAL.move), mode: this.visualMode()});
        guide.ease({opacity: 0, duration: this.visualDuration(VISUAL.move), mode: this.fadeMode(), onComplete: () => {
                this.motionGuides.delete(guide);
                if (record?.motionGuide === guide) record.motionGuide = null;
                guide.destroy();
            }});
    }
    clearMotionGuides() {
        for (const guide of this.motionGuides) guide.destroy();
        this.motionGuides.clear();
        for (const record of this.records.values()) record.motionGuide = null;
    }
    // A window waiting while a maximized or fullscreen window holds its
    // display's tiling has no tile yet: swap and directional focus need one,
    // so its border would promise nothing.
    awaitingDeferredTile(w, record) {
        const monitor = w.get_monitor(), key = this.key(monitor);
        // Checked like tile() does: the first tile() after the launch may not have run yet.
        const deferred = this.deferredRetile.has(key) ||
            this.windows(monitor).some(other => other !== w && this.isSpecialWindow(other));
        return deferred && (!record.tileRect || !this.groups.get(key)?.includes(w));
    }
    updateBorder() {
        const w = this.swapMode ? this.swapWindow : global.display.focus_window;
        const record = this.records.get(w);
        this.updateSwapHints();
        if (!this.running || this.locked || this.drag?.started || this.studio || this.layoutSwitcher || Main.overview.visible ||
            !record || record.floating ||
            w.minimized || w.fullscreen || w.get_maximize_flags() || (!this.swapMode && !this.settings.get_boolean('active-border')) ||
            !this.windows(w.get_monitor()).includes(w) || this.awaitingDeferredTile(w, record)) {
            this.border.hide(); this.borderFocusWindow = null; return;
        }
        // Keep the previous outline intact while the newly focused client's
        // decorations settle. Transfer it only once the final corners are ready.
        if (this.focusRadiusWindow === w && this.focusRadiusLater) return;
        if (this.focusRadiusWindow === w && !record.radiusDirty) this.focusRadiusWindow = null;
        const focusRefresh = this.focusRadiusWindow === w;
        if (record.radiusDirty) this.queueWindowRadius(w, !focusRefresh && record.windowRadius ? 120 : 0);
        if (focusRefresh) return;
        if (!record.windowRadius) {
            if (record.radiusAttempts < 3 && !record.radiusFallbackReady && !record.radiusFallbackTimer) {
                record.radiusFallbackTimer = this.later(1400, () => {
                    record.radiusFallbackTimer = 0;
                    record.radiusFallbackReady = true;
                    this.updateBorder();
                });
            }
            if (!record.radiusFallbackReady &&
                (record.radiusPending || record.radiusTimer || record.radiusAttempts < 3)) {
                this.border.hide(); this.borderFocusWindow = null;
                return;
            }
        }
        const outline = borderOptions(this.settings, this.accentColor());
        const swapping = this.swapMode && this.swapWindow === w;
        const scale = this.windowActor(w)?.get_scale()?.[0] ?? 1;
        const newFocus = this.borderFocusWindow !== w;
        const modeChanged = this.borderSwapActive !== swapping;
        const fadeIn = newFocus && !this.border.visible;
        if (newFocus || modeChanged) {
            this.border.remove_all_transitions();
            if (fadeIn) this.border.opacity = this.settings.get_boolean('animations') ? 0 : swapping ? 255 : 205;
        }
        const radius = global.display.focus_window === w
            ? record.activeWindowRadius ?? record.windowRadius : record.windowRadius;
        this.border.setOutline(outline.color, radius, scale);
        this.border.setFrame(this.visualWindowRect(w), this.borderMonitorScale(w), swapping, outline);
        this.borderFocusWindow = w;
        this.borderSwapActive = swapping;
        if ((fadeIn || modeChanged) && this.settings.get_boolean('animations'))
            this.border.ease({opacity: swapping ? 255 : 205, duration: this.visualDuration(VISUAL.quick),
                mode: this.fadeMode()});
        else this.border.opacity = swapping ? 255 : 205;
        this.stackWindowOverlays(w);
    }
    stackWindowOverlays(w) {
        const windowActor = this.windowActor(w);
        if (windowActor?.get_parent() !== global.window_group) return;
        global.window_group.set_child_above_sibling(this.border, windowActor);
        global.window_group.set_child_above_sibling(this.windowActionHandle, this.border);
        global.window_group.set_child_above_sibling(this.windowActions, this.windowActionHandle);
        global.window_group.set_child_above_sibling(this.windowActionTooltip, this.windowActions);
    }
    windowsRestacked() {
        const w = global.display.focus_window;
        this.updateBorder(); this.stackWindowOverlays(w);
        this.stackPinnedPlaceholders();
        // Some Qt and terminal clients raise their actor without producing the
        // focus notification used by the normal path.
        if (w && w !== this.actionWindow && !this.windowActions.visible && !this.windowActionHandle.visible)
            this.queueWindowActions(w);
    }
    scheduleWindowActionsReveal() {
        this.cancelWindowActionsReveal();
        this.actionsRevealTimer = this.later(ACTION_HANDLE_HOVER_MS, () => {
            this.actionsRevealTimer = 0;
            if (this.windowActionHandle.visible) this.showWindowActions();
        });
    }
    cancelWindowActionsReveal() {
        this.cancel(this.actionsRevealTimer); this.actionsRevealTimer = 0;
    }
    scheduleWindowActionsHide(delay = 1600) {
        this.cancel(this.actionsTimer);
        this.actionsTimer = this.later(delay, () => {
            this.actionsTimer = 0; this.transitionWindowActionsToHandle();
        });
    }
    fadeWindowActions() {
        return this.settings.get_boolean('animations');
    }
    transitionWindowActionsToHandle() {
        this.windowActionTooltip.hide();
        this.windowActions.remove_all_transitions();
        if (!this.windowActions.visible || !this.fadeWindowActions()) {
            this.windowActions.hide(); this.showWindowActionHandle(); return;
        }
        const slide = actionSlide(this.actionPosition);
        this.windowActions.ease({translation_x: slide.x, translation_y: slide.y, duration: this.visualDuration(120),
            mode: this.visualMode()});
        this.windowActions.ease({opacity: 0, duration: this.visualDuration(120), mode: this.fadeMode(), onComplete: () => {
                this.windowActions.hide(); this.windowActions.opacity = 255;
                this.windowActions.translation_x = 0; this.windowActions.translation_y = 0;
                this.showWindowActionHandle(true);
            }});
    }
    // The border comes back with the focused window after anything that hid
    // it; its handle comes back with it instead of waiting for a focus change.
    resumeWindowActions() {
        const w = global.display.focus_window;
        if (w && this.records.has(w)) this.queueWindowActions(w);
    }

    queueWindowActions(w, delay = 140) {
        if (this.actionsShowTimer && this.pendingActionWindow === w) return;
        this.cancel(this.actionsShowTimer);
        this.pendingActionWindow = w;
        this.actionsShowTimer = this.later(delay, () => {
            this.actionsShowTimer = 0;
            this.pendingActionWindow = null;
            if (global.display.focus_window === w) this.showWindowActionHandle();
        });
    }
    hideWindowActions() {
        this.cancelWindowActionsReveal();
        this.cancel(this.actionsShowTimer); this.actionsShowTimer = 0;
        this.pendingActionWindow = null;
        this.cancel(this.actionsTimer); this.actionsTimer = 0;
        this.windowActions.remove_all_transitions(); this.windowActionHandle.remove_all_transitions();
        this.windowActions.hide(); this.windowActions.opacity = 255;
        this.windowActions.translation_x = 0; this.windowActions.translation_y = 0;
        this.windowActionHandle.hide(); this.windowActionTooltip.hide();
    }
    windowActionsRect(w, record) {
        return record.floating || record.restorePending || w.get_maximize_flags()
            ? this.visualWindowRect(w) : record.tileRect ?? w.get_frame_rect();
    }
    windowActionPosition(w, rect, size) {
        return actionPlacement(this.actionPosition, rect, this.area(w.get_monitor()), size);
    }
    windowActionStyle(w) {
        const map = key => {
            try { return this.settings.get_value(key).deepUnpack(); } catch { return {}; }
        };
        return actionStyle([this.appId(w), w.get_wm_class?.()],
            map('window-action-positions'), map('window-action-colors'));
    }
    // Orient and color the handle and palette for the window they serve.
    applyWindowActionStyle(w) {
        const {position, color} = this.windowActionStyle(w);
        this.actionPosition = position;
        const handle = actionHandleSize(position), palette = actionPaletteSize(position);
        this.windowActionHandle.set_size(handle.width, handle.height);
        this.windowActionHandle.child.icon_name = actionHandleIcon(position);
        this.windowActionHandle.set_style(actionHandleStyle(color));
        this.windowActions.orientation = horizontalActions(position)
            ? Clutter.Orientation.HORIZONTAL : Clutter.Orientation.VERTICAL;
        this.windowActions[horizontalActions(position) ? 'add_style_class_name' : 'remove_style_class_name']('horizontal');
        this.windowActions.set_size(palette.width, palette.height);
        this.windowActions.set_style(actionPaletteStyle(color));
    }
    refreshWindowActions() {
        const w = global.display.focus_window;
        if (!w || w !== this.actionWindow) return;
        if (this.windowActions.visible) this.showWindowActions();
        else if (this.windowActionHandle.visible) this.showWindowActionHandle();
    }
    updateWindowActionsPosition(w) {
        if (global.display.focus_window !== w || this.actionWindow !== w) return;
        if (!this.windowActions.visible && !this.windowActionHandle.visible) return;
        const record = this.records.get(w);
        if (!record) return;
        const rect = this.windowActionsRect(w, record);
        if (this.windowActions.visible) {
            const {x, y} = this.windowActionPosition(w, rect, actionPaletteSize(this.actionPosition));
            this.windowActions.set_position(x, y);
            this.windowActionTooltip.hide();
        }
        if (this.windowActionHandle.visible) {
            const {x, y} = this.windowActionPosition(w, rect, actionHandleSize(this.actionPosition));
            this.windowActionHandle.set_position(x, y);
        }
    }
    showWindowActionHandle(animate = false) {
        const w = global.display.focus_window, record = this.records.get(w);
        if (!this.running || this.locked || !record || this.drag || this.swapMode || this.studio || this.layoutSwitcher || Main.overview.visible || w.minimized ||
            w.fullscreen) {
            this.windowActionHandle.hide(); return;
        }
        const rect = this.windowActionsRect(w, record);
        this.actionWindow = w;
        this.applyWindowActionStyle(w);
        const {x, y} = this.windowActionPosition(w, rect, actionHandleSize(this.actionPosition));
        this.windowActionHandle.set_position(x, y);
        this.stackWindowOverlays(w);
        this.windowActionHandle.show();
        if (animate && this.fadeWindowActions()) {
            this.windowActionHandle.opacity = 0;
            this.windowActionHandle.ease({opacity: 255, duration: this.visualDuration(120), mode: this.fadeMode()});
        } else this.windowActionHandle.opacity = 255;
    }
    showWindowActionTooltip(button) {
        this.cancel(this.actionsTimer); this.actionsTimer = 0;
        const text = button._snaptessTooltip;
        if (!text || !this.windowActions.visible) return;
        this.windowActionTooltip.text = text;
        this.windowActionTooltip.show();
        const [, width] = this.windowActionTooltip.get_preferred_width(-1);
        const [, height] = this.windowActionTooltip.get_preferred_height(width);
        let [x, y] = button.get_transformed_position();
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
            const index = Math.max(0, this.windowActions.get_children().indexOf(button));
            const step = index * ((horizontalActions(this.actionPosition) ? button.width : button.height) + 3);
            x = this.windowActions.x + 8 + (horizontalActions(this.actionPosition) ? step : 0);
            y = this.windowActions.y + 8 + (horizontalActions(this.actionPosition) ? 0 : step);
        }
        const w = global.display.focus_window;
        if (!w) return;
        const placement = actionTooltipPlacement(this.actionPosition,
            {x, y, width: button.width, height: button.height}, {width, height}, this.area(w.get_monitor()));
        this.windowActionTooltip.set_position(placement.x, placement.y);
        this.stackWindowOverlays(global.display.focus_window);
    }
    showWindowActions() {
        const w = global.display.focus_window, record = this.records.get(w);
        if (!this.running || this.locked || !record || this.drag || this.swapMode || this.studio || this.layoutSwitcher || Main.overview.visible || w.minimized ||
            w.fullscreen) {
            this.hideWindowActions(); return;
        }
        this.cancelWindowActionsReveal();
        const rect = this.windowActionsRect(w, record);
        this.actionWindow = w;
        this.windowActionHandle.remove_all_transitions();
        this.windowActionHandle.hide();
        this.applyWindowActionStyle(w);
        const {x, y} = this.windowActionPosition(w, rect, actionPaletteSize(this.actionPosition));
        this.windowActions.set_position(x, y);
        // An app ruled "Always floating" shows the button pressed and dimmed: it
        // keeps its tooltip, but a click changes nothing.
        const ruled = this.matchesAppRule(w, 'excluded-apps'), floating = record.floating || ruled;
        this.floatAction[floating ? 'add_style_class_name' : 'remove_style_class_name']('selected');
        this.floatAction.set_style(floating ? `background-color: ${this.accentFill(0.24)};` : null);
        this.floatAction.opacity = ruled ? 128 : 255;
        this.floatAction.child.icon_name = floating ? 'view-grid-symbolic' : 'window-pop-out-symbolic';
        this.floatAction._snaptessTooltip = ruled ? 'Always floating (app rule)'
            : record.floating ? 'Tile window' : 'Float window';
        this.floatAction.accessible_name = ruled ? 'Always floating (app rule)' : 'Float or tile window';
        this.maximizeAction.child.icon_name = w.get_maximize_flags() ? 'window-restore-symbolic' : 'window-maximize-symbolic';
        this.maximizeAction._snaptessTooltip = w.get_maximize_flags() ? 'Restore window' : 'Maximize window';
        this.stackWindowOverlays(w);
        const appearing = !this.windowActions.visible;
        this.windowActions.remove_all_transitions();
        this.windowActions.show();
        if (appearing && this.fadeWindowActions()) {
            const slide = actionSlide(this.actionPosition);
            this.windowActions.opacity = 0;
            this.windowActions.translation_x = slide.x; this.windowActions.translation_y = slide.y;
            this.windowActions.ease({translation_x: 0, translation_y: 0, duration: this.visualDuration(140),
                mode: this.visualMode()});
            this.windowActions.ease({opacity: 255, duration: this.visualDuration(140), mode: this.fadeMode()});
        }
        this.scheduleWindowActionsHide();
    }
    focusDirection(direction) {
        if (!this.running || this.busy || this.drag || this.resizeGrab || this.swapMode ||
            this.studio || this.layoutSwitcher || Main.overview.visible || global.display.is_grabbed()) return;
        const w = global.display.focus_window;
        if (!w || !this.records.has(w) || this.isSpecialWindow(w)) return;
        const monitor = w.get_monitor();
        const slots = this.groups.get(this.key(monitor)) ?? [];
        const from = slots.indexOf(w);
        const available = new Set(this.windows(monitor).filter(candidate =>
            !this.records.get(candidate)?.parked && !this.isSpecialWindow(candidate)));
        if (from < 0 || !available.has(w)) return;
        const rects = this.slotRects(monitor, slots.length).map((rect, i) =>
            available.has(slots[i]) ? rect : null);
        const to = directionalFocusSlot(rects, from, direction);
        if (to >= 0) slots[to].activate(global.get_current_time());
    }

    focusChanged() {
        // The first window GNOME focuses after a Space switch empties a
        // display keeps that display as the shortcut target; any other
        // window focused afterwards ends it.
        const focused = global.display.focus_window;
        if (this.shortcutsSuspended && focused !== this.recordingWindow)
            this.settings.set_boolean('shortcut-recording', false);
        if (this.spaceTarget && focused) {
            if (this.spaceTarget.focus === undefined) this.spaceTarget.focus = focused;
            else if (this.spaceTarget.focus !== focused) this.spaceTarget = null;
        }
        if (this.focusRadiusLater) global.compositor.get_laters().remove(this.focusRadiusLater);
        this.focusRadiusLater = 0;
        this.focusRadiusWindow = null;
        this.focusRadiusGeneration = (this.focusRadiusGeneration ?? 0) + 1;
        if (this.drag && !global.display.is_grabbed()) this.grabEnd();
        else {
            const w = global.display.focus_window;
            const record = this.records.get(w);
            // A previously measured active decoration can be shown immediately,
            // even when keyboard focus moves faster than the settle interval.
            // Geometry, monitor and theme changes invalidate this cache.
            if (this.running && record && !record.activeWindowRadius) {
                this.focusRadiusWindow = w;
                // Read the newly focused frame after this frame's layout work,
                // rather than debouncing every first activation for 250 ms.
                this.focusRadiusLater = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                    this.focusRadiusLater = 0;
                    if (this.running && global.display.focus_window === w)
                        this.invalidateWindowRadius(w, true, {focusOnly: true});
                    return GLib.SOURCE_REMOVE;
                });
            }
            this.hideWindowActions();
            this.updateBorder();
            if (w) this.queueWindowActions(w);
        }
        this.publishPreviewState();
    }

    toggleMaximize(w) {
        if (w.get_maximize_flags()) {
            w.unmaximize();
            return;
        }
        // A maximize the user asked for is never a launch restoring its own
        // state, even within the launch grace or before the layout claim.
        const record = this.records.get(w);
        if (record) record.userSpecial = true;
        w.maximize();
        // A request that is not applied never notifies: no flag left behind.
        if (record && !w.get_maximize_flags()) {
            record.userSpecial = false;
            if (!record.maximizeWarned)
                console.warn(`[SnapTess] Maximize was not applied to ${w.get_wm_class?.() ?? 'a window'}`);
            record.maximizeWarned = true;
        }
    }

    toggleFloating() {
        const w = global.display.focus_window, record = this.records.get(w);
        // An "Always floating" app rule decides for this window: toggling would
        // only recentre it and add an Undo step that does nothing.
        if (!record || !this.running || this.matchesAppRule(w, 'excluded-apps')) return;
        this.checkpoint(); record.floating = !record.floating;
        if (record.floating) {
            this.busy = true;
            try { this.placeFloating(w); } finally { this.busy = false; }
        }
        this.tile(true);
        this.validateTransformsAfterGrab();
        this.hideWindowActions();
        if (global.display.focus_window === w) this.showWindowActionHandle();
    }

    // A window going floating joins the stack of its display and workspace;
    // floatingStack() then places the whole stack, so none hides another.
    placeFloating(w) {
        const record = this.records.get(w);
        if (!record || w.fullscreen) return;
        this.resetWindowScale(w, true);
        if (w.get_maximize_flags()) w.unmaximize();
        record.stackOrder = this.floatSequence = (this.floatSequence ?? 0) + 1;
        record.stackLearned = null; record.stackChecked = false;
        this.syncFloatingStacks(true);
        // Shown on every workspace of the primary display, it belongs to no
        // stack: centred alone, at the stack size.
        if (w.is_on_all_workspaces?.() && w.get_monitor() === Main.layoutManager.primaryIndex) {
            const area = this.area(w.get_monitor());
            this.requestWindowGeometry(w, 'floating-centered', floatingStack(area, 1, this.minimumSize(w))[0]);
        }
    }

    floatingStackKey(w) {
        return `${w.get_monitor()}:${w.get_workspace()?.index?.() ?? -1}`;
    }

    // The windows of each stack: floating windows SnapTess placed and the user
    // has not moved or resized since. A maximized or fullscreen one steps out
    // while it is; a minimized one keeps its step. A stack is placed again only
    // when its members or its work area change.
    syncFloatingStacks(force = false) {
        const stacks = new Map();
        for (const [w, record] of this.records) {
            // An "Always floating" app is the user's to place.
            if (!record.floating || this.matchesAppRule(w, 'excluded-apps')) { record.stackOrder = null; continue; }
            // A window of a hidden Space, maximized or fullscreen keeps its step
            // without holding it; one shown on every workspace of the primary
            // display is not stacked. (Secondary displays show every workspace.)
            if (record.stackOrder == null || w.fullscreen || w.get_maximize_flags() ||
                record.parked || record.restoreParked ||
                (w.is_on_all_workspaces?.() && w.get_monitor() === Main.layoutManager.primaryIndex)) continue;
            const key = this.floatingStackKey(w);
            if (!stacks.has(key)) stacks.set(key, []);
            stacks.get(key).push(w);
        }
        this.floatingStackSignatures ??= new Map();
        for (const key of [...this.floatingStackSignatures.keys()])
            if (!stacks.has(key)) this.floatingStackSignatures.delete(key);
        let placed = false;
        for (const [key, members] of stacks) {
            members.sort((a, b) => this.records.get(a).stackOrder - this.records.get(b).stackOrder);
            const area = this.area(members[0].get_monitor());
            const signature = JSON.stringify([members.map(w => this.records.get(w).stackOrder),
                [area.x, area.y, area.width, area.height]]);
            if (!force && this.floatingStackSignatures.get(key) === signature) continue;
            this.floatingStackSignatures.set(key, signature);
            this.layoutFloatingStack(members, area);
            placed = true;
        }
        if (placed) this.scheduleFloatingStackCheck();
    }

    // A client that stays larger than asked has a higher minimum than it
    // reports: take its real size as its minimum and place the stacks once more.
    scheduleFloatingStackCheck() {
        this.cancel(this.floatingStackCheck);
        this.floatingStackCheck = this.later(700, () => {
            this.floatingStackCheck = 0;
            if (!this.running) return;
            let learned = false;
            for (const [w, record] of this.records) {
                if (!record.floating || record.stackOrder == null || record.stackChecked || !record.floatTarget ||
                    w.minimized || this.isSpecialWindow(w) || record.parked || record.restoreParked ||
                    this.stackGrab?.window === w) continue;
                const frame = w.get_frame_rect(), target = record.floatTarget;
                if (frame.width > target.width + 1 || frame.height > target.height + 1) {
                    record.stackChecked = true;
                    record.stackLearned = {width: frame.width, height: frame.height};
                    learned = true;
                }
            }
            if (learned) this.syncFloatingStacks(true);
        });
    }

    layoutFloatingStack(members, area) {
        const minimum = members.reduce((size, w) => largerSize(size,
            largerSize(this.minimumSize(w), this.records.get(w).stackLearned)), {width: 0, height: 0});
        const rects = floatingStack(area, members.length, minimum);
        const busy = this.busy;
        this.busy = true;
        try {
            members.forEach((w, i) => {
                const record = this.records.get(w), rect = rects[i], frame = w.get_frame_rect();
                record.floatTarget = {...rect};
                // The window the user holds is not moved under the pointer; it
                // takes its step on release if it stays in the stack.
                if (this.stackGrab?.window === w) { this.stackGrab.deferred = true; return; }
                if (['x', 'y', 'width', 'height'].some(k => Math.abs(frame[k] - rect[k]) > 1))
                    this.requestWindowGeometry(w, 'floating-stack', rect);
            });
        } finally { this.busy = busy; }
    }

    toggleSwap() {
        if (this.swapMode) { this.exitSwap(true); return; }
        const w = global.display.focus_window, record = this.records.get(w);
        if (!this.running || !record || record.floating || w.minimized || w.fullscreen || w.get_maximize_flags()) return;
        const key = this.key(w.get_monitor());
        const slots = this.groups.get(key) ?? [];
        if (!slots.includes(w) || slots.filter(Boolean).length < 2) return;

        this.swapMode = true;
        this.swapWindow = w;
        this.swapKey = key;
        this.swapOriginal = [...slots];
        this.swapHistory = [...this.history];
        this.swapRedoHistory = [...(this.redoHistory ?? [])];
        this.swapChanged = false;
        this.hideWindowActions();
        this.swapActor = new St.Widget({reactive: true, can_focus: true, width: 1, height: 1});
        Main.uiGroup.add_child(this.swapActor);
        this.swapGrab = Main.pushModal(this.swapActor, {actionMode: Shell.ActionMode.NORMAL});
        this.swapActor.grab_key_focus();
        this.swapActor.connect('key-press-event', (_a, e) => {
            const keySymbol = e.get_key_symbol();
            if (keySymbol === Clutter.KEY_Escape) {
                this.exitSwap(false);
                return Clutter.EVENT_STOP;
            }
            if (keySymbol === Clutter.KEY_Return || keySymbol === Clutter.KEY_KP_Enter) {
                this.exitSwap(true);
                return Clutter.EVENT_STOP;
            }
            const direction = new Map([[Clutter.KEY_Left, 'left'], [Clutter.KEY_Right, 'right'],
                [Clutter.KEY_Up, 'up'], [Clutter.KEY_Down, 'down']]).get(keySymbol);
            if (direction) this.swapDirection(direction);
            return Clutter.EVENT_STOP;
        });
        this.updateBorder();
    }
    exitSwap(commit = true) {
        const w = this.swapWindow;
        if (!commit && this.swapMode && this.swapChanged && this.swapKey) {
            const original = (this.swapOriginal ?? []).map(w => w && this.records.has(w) ? w : null);
            this.groups.set(this.swapKey, original);
            this.history = this.swapHistory ?? this.history;
            this.redoHistory = this.swapRedoHistory ?? this.redoHistory;
            this.tile(false);
        }
        this.hideSwapGuides();
        this.hideSwapHints();
        if (this.swapGrab) Main.popModal(this.swapGrab);
        this.swapGrab = null;
        this.swapActor?.destroy();
        this.swapActor = null;
        this.swapMode = false;
        this.swapWindow = null;
        this.swapKey = null;
        this.swapOriginal = null;
        this.swapHistory = null;
        this.swapRedoHistory = null;
        this.swapChanged = false;
        this.updateBorder();
        this.updateMenuSensitivity();
        if (this.running && global.display.focus_window === w) this.queueWindowActions(w);
    }
    swapDirection(direction) {
        const w = this.swapWindow;
        if (!this.records.has(w) || !this.swapKey) { this.exitSwap(false); return; }
        const slots = this.groups.get(this.swapKey) ?? [];
        const from = slots.indexOf(w);
        if (from < 0) { this.exitSwap(false); return; }
        const rects = this.slotRects(w.get_monitor(), slots.length);
        const to = swapNeighbor(rects, from, direction, i => this.swapTarget(w, slots, i));
        if (to < 0) return;
        this.showSwapGuides(rects[from], rects[to], w, slots[to]);
        if (!this.swapChanged) {
            this.checkpoint();
            this.swapChanged = true;
        }
        [slots[from], slots[to]] = [slots[to], slots[from]];
        this.tile(false);
    }

    createSpaceTransition(monitor, oldSpace, newSpace, outgoing, incoming) {
        const geometry = Main.layoutManager.monitors[monitor];
        if (!geometry) return null;
        for (const previous of this.spaceTransitions) if (previous._snaptessMonitor === monitor) {
            this.spaceDots.delete(previous._snaptessDot);
            this.spaceTransitions.delete(previous);
            previous.destroy();
        }
        const layer = new St.Widget({layout_manager: new Clutter.FixedLayout(), reactive: false,
            width: global.stage.width, height: global.stage.height});
        layer._snaptessMonitor = monitor;
        const backdrop = new St.Widget({style_class: 'snaptess-space-backdrop', reactive: false});
        backdrop.set_position(geometry.x, geometry.y); backdrop.set_size(geometry.width, geometry.height);
        layer.add_child(backdrop);
        const direction = newSpace > oldSpace ? 1 : -1;
        const shift = Math.round(geometry.width * 0.09);
        const clones = [];
        const addClone = (w, entering) => {
            const actor = this.windowActor(w), record = this.records.get(w);
            if (!actor || !record) return;
            const rect = record.tileRect ?? w.get_frame_rect();
            let clone = null;
            if (actor.visible) {
                try {
                    const frame = this.visualWindowRect(w);
                    const content = actor.paint_to_content(new Mtk.Rectangle({
                        x: Math.round(frame.x), y: Math.round(frame.y),
                        width: Math.max(1, Math.round(frame.width)),
                        height: Math.max(1, Math.round(frame.height)),
                    }));
                    if (content?.get_texture?.()) clone = new Clutter.Actor({content, reactive: false});
                } catch { /* A client without a paintable frame uses its icon instead. */ }
            }
            if (!clone) {
                const app = this.windowApp(w);
                clone = new St.BoxLayout({style_class: 'snaptess-placement-ghost', reactive: false,
                    x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
                clone.add_child(app?.create_icon_texture(32) ??
                    new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 32}));
                clone.add_child(new St.Label({text: app?.get_name() ?? 'Window'}));
            }
            clone.set_position(rect.x + (entering ? direction * shift : 0), rect.y);
            clone.set_size(rect.width, rect.height);
            clone.opacity = entering ? 0 : 255;
            layer.add_child(clone);
            clones.push({clone, rect, entering});
        };
        outgoing.forEach(w => addClone(w, false));
        incoming.forEach(w => addClone(w, true));
        const osdContent = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
            style_class: 'snaptess-space-osd-content', x_align: Clutter.ActorAlign.CENTER});
        const dots = new St.BoxLayout({style_class: 'snaptess-space-dots', x_align: Clutter.ActorAlign.CENTER});
        for (let i = 0; i < 3; i++) {
            const dot = new St.Widget({style_class: `snaptess-space-dot${i === newSpace ? ' active' : ''}`,
                width: 8, height: 8});
            if (i === newSpace) { layer._snaptessDot = dot; this.spaceDots.add(dot); }
            dots.add_child(dot);
        }
        osdContent.add_child(dots);
        osdContent.add_child(new St.Label({text: `Space ${newSpace + 1} · Display ${monitor + 1}`,
            style_class: 'snaptess-space-osd-label'}));
        const osd = new St.Bin({style_class: 'snaptess-space-osd', reactive: false,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
            child: osdContent});
        osd.set_position(Math.round(geometry.x + geometry.width / 2 - 90), geometry.y + 72);
        osd.set_size(180, 64); layer.add_child(osd);
        global.window_group.add_child(layer);
        this.spaceTransitions.add(layer);
        layer._snaptessDot?.set_style(`background-color: ${this.accentColor()};`);
        return {layer, backdrop, osd, clones, direction, shift};
    }
    playSpaceTransition(transition) {
        if (!transition) return;
        const {layer, backdrop, osd, clones, direction, shift} = transition;
        const animated = this.settings.get_boolean('animations');
        const duration = animated ? this.visualDuration(VISUAL.space) : 0;
        if (animated) {
            backdrop.opacity = 0;
            backdrop.ease({opacity: 150, duration: this.visualDuration(90), mode: this.fadeMode()});
            osd.opacity = 0;
            osd.ease({opacity: 255, duration: this.visualDuration(VISUAL.quick),
                mode: this.fadeMode()});
        } else { backdrop.opacity = 0; for (const {clone} of clones) clone.opacity = 0; }
        if (animated) for (const {clone, rect, entering} of clones) {
            clone.ease({x: entering ? rect.x : rect.x - direction * shift, duration, mode: this.visualMode()});
            clone.ease({opacity: entering ? 255 : 0, duration, mode: this.fadeMode()});
        }
        if (animated) this.later(duration, () => {
            if (!this.spaceTransitions.has(layer)) return;
            backdrop.ease({opacity: 0, duration: this.visualDuration(110), mode: this.fadeMode()});
            for (const {clone} of clones) clone.ease({opacity: 0, duration: this.visualDuration(110),
                mode: this.fadeMode()});
        });
        this.later(VISUAL.osd, () => {
            if (!this.spaceTransitions.has(layer)) return;
            const finish = () => {
                this.spaceTransitions.delete(layer);
                this.spaceDots.delete(layer._snaptessDot);
                layer.destroy(); this.updatePinnedPlaceholders();
            };
            if (animated) osd.ease({opacity: 0, duration: this.visualDuration(100),
                mode: this.fadeMode(), onComplete: finish});
            else finish();
        });
    }
    clearSpaceTransitions() {
        for (const layer of this.spaceTransitions) layer.destroy();
        this.spaceTransitions.clear();
        this.spaceDots.clear();
    }

    switchSpace(space, monitor = this.currentMonitor()) {
        if (!this.running || space === this.activeSpace(monitor)) return;
        this.exitSwap(); this.hideGuides();
        const old = this.activeSpace(monitor), workspace = global.workspace_manager.get_active_workspace();
        const outgoing = [], incoming = [];
        for (const [w, r] of this.records) {
            if (w.get_monitor() !== monitor || w.get_workspace() !== workspace) continue;
            if (this.windowInSpace(w, old) && !this.windowInSpace(w, space) && !w.minimized) outgoing.push(w);
            if (this.windowInSpace(w, space) && r.parked) incoming.push(w);
        }
        const transition = this.createSpaceTransition(monitor, old, space, outgoing, incoming);
        // Parking the focused window lets GNOME focus a window of another
        // display; when the focus was on this display, keep it the target.
        const focusHere = !global.display.focus_window || this.keyboardMonitor() === monitor;
        if (focusHere) this.spaceTarget = {monitor, workspace, focus: undefined};
        this.busy = true;
        try {
            for (const [w, r] of this.records) {
                if (w.get_monitor() !== monitor || w.get_workspace() !== workspace) continue;
                if (this.windowInSpace(w, space)) {
                    r.space = space;
                    if (r.parked) { r.parked = false; w.unminimize(); }
                } else if (this.windowInSpace(w, old) && !w.minimized) { r.parked = true; w.minimize(); }
            }
            if (!this.spaces.has(workspace)) this.spaces.set(workspace, new Map());
            this.spaces.get(workspace).set(monitor, space);
        } finally { this.busy = false; }
        this.tile(false);
        if (focusHere) {
            // Give the focus to the topmost window of the new Space, so that
            // the focus stays on this display instead of on another one.
            const visible = [...this.records.keys()].filter(w => w.get_monitor() === monitor &&
                w.get_workspace() === workspace && !w.minimized && this.eligible(w));
            const top = visible.length ? global.display.sort_windows_by_stacking(visible).at(-1) : null;
            if (top) {
                this.spaceTarget = null;
                if (global.display.focus_window !== top) top.activate(global.get_current_time());
            }
        }
        this.updatePanelStatus();
        this.playSpaceTransition(transition);
    }

    beginLinkedResize(w, op) {
        const edges = new Map([
            [Meta.GrabOp.RESIZING_N, ['N']], [Meta.GrabOp.RESIZING_S, ['S']],
            [Meta.GrabOp.RESIZING_E, ['E']], [Meta.GrabOp.RESIZING_W, ['W']],
            [Meta.GrabOp.RESIZING_NE, ['N', 'E']], [Meta.GrabOp.RESIZING_NW, ['N', 'W']],
            [Meta.GrabOp.RESIZING_SE, ['S', 'E']], [Meta.GrabOp.RESIZING_SW, ['S', 'W']],
        ]).get(op);
        if (!edges || !this.running || this.busy || this.drag || !this.records.has(w) ||
            this.records.get(w).floating || this.isSpecialWindow(w) || w.minimized ||
            this.matchesAppRule(w, 'excluded-apps')) return false;
        const monitor = w.get_monitor(), space = this.activeSpace(monitor);
        const slots = this.groups.get(this.key(monitor, space)) ?? [];
        const index = slots.indexOf(w);
        if (index < 0) return false;
        const record = this.records.get(w);
        this.cancel(record.restoreTimer); record.restoreTimer = 0;
        this.cancel(record.settleTimer); record.settleTimer = 0;
        record.restorePending = false;
        if (this.motionGuides?.size) this.clearMotionGuides();
        this.resizeGrab = {window: w, monitor, space, slots: [...slots], index, edges,
            rects: this.slotRects(monitor, slots.length, space),
            pointer: global.get_pointer(), checkpoint: this.captureCheckpoint(), updated: null};
        this.hideWindowActions();
        this.resizeLater = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            if (!this.resizeGrab) { this.resizeLater = 0; return GLib.SOURCE_REMOVE; }
            if (!global.display.is_grabbed()) { this.endLinkedResize(); return GLib.SOURCE_REMOVE; }
            this.updateLinkedResize();
            return GLib.SOURCE_CONTINUE;
        });
        return true;
    }

    cancelLinkedResizeFrame() {
        for (const key of ['resizeLater', 'linkedFitLater']) {
            if (this[key]) global.compositor.get_laters().remove(this[key]);
            this[key] = 0;
        }
    }

    queueLinkedResizeFit() {
        if (!this.running || this.resizeGrab || this.linkedFitLater) return;
        this.linkedFitLater = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this.linkedFitLater = 0;
            if (!this.running || this.busy || this.drag || global.display.is_grabbed()) return GLib.SOURCE_REMOVE;
            for (const [w, record] of this.records) {
                if ((!record.linkedResizePending && !record.linkedResizeEligible) || !record.tileRect ||
                    record.floating || w.minimized || this.isSpecialWindow(w)) continue;
                const actor = this.windowActor(w);
                if (actor && !this.windowEffectActive(actor)) this.fitLinkedResize(w, actor, record.tileRect);
            }
            this.updateBorder();
            return GLib.SOURCE_REMOVE;
        });
    }

    updateLinkedResize() {
        const grab = this.resizeGrab;
        if (!grab || !this.running || this.busy || grab.updating) return;
        grab.updating = true;
        try {
            const rects = advanceLinkedResize(grab, global.get_pointer());
            const changed = rects.some((r, i) =>
                ['x', 'y', 'width', 'height'].some(key => r[key] !== grab.rects[i][key]));
            const previous = grab.updated ?? grab.rects;
            grab.updated = changed ? rects : null;
            grab.slots.forEach((w, i) => {
                if (!w || !this.records.has(w) || w.minimized || this.isSpecialWindow(w)) return;
                const actor = this.windowActor(w);
                if (!actor) return;
                const frame = w.get_frame_rect(), target = rects[i];
                const lastFrame = grab.previewFrames?.get(w);
                if (w !== grab.window && lastFrame &&
                    ['x', 'y', 'width', 'height'].every(key => target[key] === previous[i][key] &&
                        frame[key] === lastFrame[key])) return;
                grab.previewFrames ??= new Map();
                grab.previewFrames.set(w, frame);
                if (w !== grab.window &&
                    (target.width > frame.width + 1 || target.height > frame.height + 1)) {
                    const native = {x: target.x, y: target.y,
                        width: Math.max(frame.width, target.width),
                        height: Math.max(frame.height, target.height)};
                    const last = grab.nativeRequests?.get(w);
                    if (!last || ['x', 'y', 'width', 'height'].some(key => last[key] !== native[key])) {
                        grab.nativeRequests ??= new Map();
                        grab.nativeRequests.set(w, native);
                        this.requestWindowGeometry(w, 'linked-resize-live', native);
                    }
                }
                // During a grab Mutter can keep changing the native frame after the
                // divider reaches its limit. Fit each axis independently so the
                // visible tile stays at that limit instead of shrinking backward.
                this.fitLinkedResize(w, actor, target);
            });
            this.updateBorder();
        } finally { grab.updating = false; }
    }

    // Escape (GNOME's cancel) ends a pointer grab while the button is still
    // held and Mutter puts the window back; a release ends it with no button
    // down. A keyboard grab has no button, so a frame back where the grab
    // started means it was cancelled.
    grabCancelled(w, startFrame = null) {
        const buttons = Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK |
            Clutter.ModifierType.BUTTON3_MASK;
        if (global.get_pointer()[2] & buttons) return true;
        if (!startFrame || typeof w?.get_frame_rect !== 'function') return false;
        const frame = w.get_frame_rect();
        return ['x', 'y', 'width', 'height'].every(key => frame[key] === startFrame[key]);
    }

    endLinkedResize() {
        const grab = this.resizeGrab;
        if (!grab) return;
        this.cancelLinkedResizeFrame();
        this.resizeGrab = null;
        if (grab.updated && this.grabCancelled(grab.window)) grab.updated = null;
        const rects = grab.updated ?? grab.rects;
        const settleWindows = new Set(grab.nativeRequests?.keys() ?? []);
        // Mutter can resize the grabbed window even when the divider is blocked,
        // or while the pointer returns to its start. Restore its displayed slot
        // on release even if the geometry solver made no layout change.
        grab.slots.forEach((w, i) => {
            if (!w || !this.records.has(w) || typeof w.get_frame_rect !== 'function') return;
            const frame = w.get_frame_rect();
            if (['x', 'y', 'width', 'height'].some(key => frame[key] !== rects[i][key])) settleWindows.add(w);
        });
        for (const w of settleWindows) {
            const record = this.records.get(w);
            if (record) {
                record.backingRect = null;
                record.linkedResizePending = true;
                record.linkedResizeEligible = true;
            }
        }
        grab.slots.forEach((w, i) => {
            if (w && this.records.has(w) && grab.updated && ['x', 'y', 'width', 'height'].some(key =>
                grab.updated[i][key] !== grab.rects[i][key]))
                this.records.get(w).linkedResizeEligible = true;
        });
        if (grab.updated && this.running && this.records.has(grab.window) &&
            this.groups.get(this.key(grab.monitor, grab.space))?.length === grab.slots.length) {
            this.pushCheckpoint(grab.checkpoint);
            grab.slots.forEach((w, i) => {
                if (w && this.records.has(w) && ['x', 'y', 'width', 'height'].some(key =>
                    grab.updated[i][key] !== grab.rects[i][key]))
                    this.records.get(w).linkedResizePending = true;
            });
            const profileKey = this.profileKey(grab.monitor, grab.space);
            const profile = this.profiles[profileKey] ??= {preset: this.options(grab.monitor, grab.space).preset,
                apps: grab.slots.filter(Boolean).map(w => this.appId(w) || null)};
            profile.resize = {preset: this.options(grab.monitor, grab.space).preset,
                count: grab.rects.length,
                offsets: resizeOffsets(layout(this.area(grab.monitor), grab.rects.length,
                    this.options(grab.monitor, grab.space)), grab.updated, this.area(grab.monitor))};
            const value = JSON.stringify(this.profiles);
            this.linkedResizeProfileWrite = value;
            this.writeProfiles(value);
        }
        if (this.running && (grab.updated || settleWindows.size)) {
            this.busy = true;
            try {
                grab.slots.forEach((w, i) => {
                    if (w && this.records.has(w) && !w.minimized &&
                        (grab.updated || settleWindows.has(w)))
                        this.place(w, rects[i], false, false, false);
                });
            } finally { this.busy = false; }
            this.updateBorder();
            this.publishPreviewState();
        }
        if (this.records.has(grab.window)) this.queueWindowActions(grab.window);
    }

    grabBegin(w, op) {
        if (!this.eligible(w)) return;
        // A click on a title bar is a grab too: only the frame at the end of
        // the grab tells whether the window was moved or resized by hand.
        this.endStackGrab();
        const grabbed = this.records.get(w);
        if (grabbed?.floating && grabbed.stackOrder != null) {
            const {x, y, width, height} = w.get_frame_rect();
            this.stackGrab = {window: w, frame: {x, y, width, height}};
        }
        if (this.beginLinkedResize(w, op)) return;
        if (!this.running || !this.records.has(w) || this.records.get(w).floating ||
            this.matchesAppRule(w, 'excluded-apps') ||
            ![Meta.GrabOp.MOVING, Meta.GrabOp.KEYBOARD_MOVING].includes(op)) return;
        const record = this.records.get(w);
        this.cancel(record.restoreTimer); record.restoreTimer = 0;
        this.cancel(record.settleTimer); record.settleTimer = 0;
        record.restorePending = false;
        this.traceWindow(w, 'grab-begin');
        const [startX, startY] = global.get_pointer();
        const keyboard = op === Meta.GrabOp.KEYBOARD_MOVING;
        const frame = keyboard ? w.get_frame_rect() : null;
        this.drag = {window: w, monitor: w.get_monitor(), target: null,
            checkpoint: this.captureCheckpoint(), startX, startY,
            startFrame: frame && {x: frame.x, y: frame.y, width: frame.width, height: frame.height},
            started: keyboard, blocked: false};
        if (this.drag.started) this.setPreviewApp(w);
        const tick = () => {
            if (!this.drag) return;
            if (!global.display.is_grabbed()) {
                this.grabEnd();
                return;
            }
            const [x, y] = global.get_pointer();
            if (!this.drag.started) {
                if ((x - startX) ** 2 + (y - startY) ** 2 < 64) {
                    this.dragTimer = this.later(32, tick);
                    return;
                }
                this.drag.started = true;
                this.setPreviewApp(w);
            }
            this.border.hide(); this.hideWindowActions();
            const monitor = Main.layoutManager.monitors.findIndex(m => x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height);
            // A maximized or fullscreen window hides the layout and holds its
            // tiling, so a drag over it offers no tile and changes no order.
            const covered = monitor >= 0 &&
                this.windows(monitor).some(candidate => candidate !== w && this.isSpecialWindow(candidate));
            if (monitor >= 0 && !covered) {
                let slots = [...(this.groups.get(this.key(monitor)) ?? this.windows(monitor))];
                if (!slots.includes(w)) slots.push(w);
                const rects = this.slotRects(monitor, slots.length);
                const index = nearestSlot(rects, x, y);
                const fill = this.dropFillSlot(monitor, w, x, y, monitor !== this.drag.monitor);
                // On its own display a window swaps with a tile that waits for a
                // launch, and the launch follows to the tile the window leaves.
                const follows = !fill && index >= 0 && monitor === this.drag.monitor &&
                    !this.profiles?.[this.profileKey(monitor)]?.pinned?.[index] &&
                    this.launchReservedTiles(monitor, slots).has(index);
                if (fill) {
                    // The window takes an empty tile without moving the others.
                    this.drag.blocked = false;
                    this.drag.target = {monitor, index: fill.index, window: null, fill: true};
                    this.showRect(this.preview, fill.rect);
                    this.previewWindow = w;
                    this.setGuideRadius(this.preview, w, 16);
                    this.previewLabel.text = 'Move here';
                    this.previewLabel.set_position(fill.rect.x + 12, fill.rect.y + 12);
                    this.previewLabel.show();
                } else if (index >= 0) {
                    if (!follows && this.reservedPinnedSlot(monitor, index, slots)) {
                        this.drag.target = null;
                        this.drag.blocked = true;
                        this.preview.hide(); this.previewLabel.hide();
                        this.dragTimer = this.later(32, tick);
                        return;
                    }
                    this.drag.blocked = false;
                    const destination = rects[index];
                    const visualWindow = this.windows(monitor).find(candidate => {
                        if (candidate === w) return false;
                        const tile = this.records.get(candidate)?.tileRect;
                        return tile && ['x', 'y', 'width', 'height'].every(key => Math.abs(tile[key] - destination[key]) <= 2);
                    });
                    const targetWindow = visualWindow ?? slots[index];
                    this.drag.target = {monitor, index, window: targetWindow, ...(follows ? {follow: true} : {})};
                    this.showRect(this.preview, rects[index]);
                    this.previewWindow = w;
                    this.setGuideRadius(this.preview, w, 16);
                    if (targetWindow === w) {
                        this.previewLabel.hide();
                    } else {
                        // From another display the window is inserted, nothing is swapped.
                        const action = !targetWindow ? 'Move here' : monitor !== this.drag.monitor ? 'Insert'
                            : `Swap · ${this.appId(targetWindow).replace(/\.desktop$/i, '')}`;
                        this.previewLabel.text = action;
                        this.previewLabel.set_position(rects[index].x + 12, rects[index].y + 12);
                        this.previewLabel.show();
                    }
                }
            } else {
                this.drag.blocked = false;
                this.drag.target = null; this.preview.hide(); this.previewLabel.hide();
            }
            this.dragTimer = this.later(32, tick);
        };
        tick();
    }
    // Moved or resized by hand, a floating window leaves its stack and the
    // rest closes up; grabbed and released where it was, it keeps its step.
    endStackGrab() {
        const grab = this.stackGrab;
        this.stackGrab = null;
        const record = grab && this.records.get(grab.window);
        if (!record?.floating || record.stackOrder == null) return;
        const frame = grab.window.get_frame_rect();
        const at = rect => rect && !['x', 'y', 'width', 'height'].some(k => Math.abs(frame[k] - rect[k]) > 1);
        // Where it was, or the step a request still in flight sent it to: not the user's move.
        if (at(grab.frame) || at(record.floatTarget)) {
            if (!this.running) return;
            if (grab.deferred) this.syncFloatingStacks(true);
            // The size check skipped it while it was held: check it now.
            else if (!record.stackChecked) this.scheduleFloatingStackCheck();
            return;
        }
        record.stackOrder = null;
        if (this.running) this.syncFloatingStacks();
    }

    grabEnd() {
        this.endStackGrab();
        if (this.resizeGrab) { this.endLinkedResize(); return; }
        if (!this.drag) return;
        this.cancel(this.dragTimer); this.dragTimer = 0;
        const {window: w, target, monitor: source, checkpoint, startX, startY, started, blocked, startFrame} = this.drag;
        this.drag = null; this.preview.hide(); this.previewLabel.hide();
        if (!this.records.has(w)) { this.updatePinnedPlaceholders(); return; }
        if (this.grabCancelled(w, startFrame)) {
            // A cancelled move changes nothing: the window goes back to its tile.
            if (this.records.get(w).tileRect) this.place(w, this.records.get(w).tileRect);
            this.updateBorder();
            this.updatePinnedPlaceholders();
            this.queueWindowActions(w);
            return;
        }
        if (started === false) {
            const [x, y] = global.get_pointer();
            if ((x - startX) ** 2 + (y - startY) ** 2 >= 64) this.tile(true);
            else this.updateBorder();
            this.queueWindowActions(w);
            return;
        }
        const fill = Boolean(target?.fill) && !(this.groups.get(this.key(target.monitor)) ?? [])[target.index];
        const follow = Boolean(target?.follow) && this.launchReservedTiles(target.monitor).has(target.index);
        if (blocked || target && (target.fill ? !fill : !follow && this.reservedPinnedSlot(target.monitor, target.index))) {
            this.place(w, this.records.get(w).tileRect);
            this.updateBorder();
            this.updatePinnedPlaceholders();
            this.queueWindowActions(w);
            return;
        }
        if (target) {
            const key = this.key(target.monitor);
            const slots = [...(this.groups.get(key) ?? this.windows(target.monitor))];
            if (source === target.monitor) {
                const from = slots.indexOf(w);
                const visualIndex = target.window ? slots.indexOf(target.window) : -1;
                const destinationIndex = visualIndex >= 0 ? visualIndex : target.index;
                if (from === destinationIndex) {
                    this.place(w, this.records.get(w).tileRect);
                    this.updateBorder();
                    this.updatePinnedPlaceholders();
                    this.queueWindowActions(w);
                    return;
                }
                if (from >= 0) {
                    this.pushCheckpoint(checkpoint);
                    [slots[from], slots[destinationIndex]] = [slots[destinationIndex], slots[from]];
                    if (follow) this.moveTileLaunch(target.monitor, this.activeSpace(target.monitor), destinationIndex, from);
                }
            } else {
                this.pushCheckpoint(checkpoint);
                this.busy = true;
                try { w.move_to_monitor(target.monitor); } finally { this.busy = false; }
                const r = this.records.get(w); r.monitor = target.monitor; r.space = this.activeSpace(target.monitor); r.spaces = null;
                const clean = slots.filter(item => item !== w);
                if (fill) clean[target.index] = w;
                else clean.splice(target.index, 0, w);
                slots.splice(0, slots.length, ...clean);
            }
            this.groups.set(key, slots);
            if (fill) this.forgetTileLaunch(target.monitor, this.activeSpace(target.monitor), target.index);
        }
        this.tile(true);
        this.queueWindowActions(w);
    }

    monitorsChanged() {
        this.cancelLinkedResizeFrame();
        this.resizeGrab = null;
        this.rebuildMonitorMenus();
        this.updatePanelStatus();
        if (!this.running) return;
        this.exitSwap(false);
        this.clearPinnedPlaceholders();
        this.busy = true;
        try {
            for (const [w, r] of this.records) {
                if (r.parked) { r.parked = false; w.unminimize(); }
                r.monitor = w.get_monitor(); r.space = 0; r.spaces = null;
            }
            this.spaces.clear(); this.groups.clear();
            this.deferredRetile.clear(); this.tiledAreas?.clear();
        } finally { this.busy = false; }
        this.schedule(true);
    }

    openStudio() {
        this.exitSwap();
        if (this.studio || this.layoutSwitcher) return;
        this.clearPinnedPlaceholders();
        this.studio = new Studio(this);
        this.studio.dialog.connect('destroy', () => {
            this.studio = null; this.updateBorder(); this.resumeWindowActions(); this.updatePinnedPlaceholders();
        });
        this.hideGuides(); this.studio.dialog.open();
    }
    openLayoutSwitcher() {
        if (this.studio) return;
        if (this.layoutSwitcher) { this.layoutSwitcher.dialog.close(); return; }
        const monitor = this.keyboardMonitor(), space = this.activeSpace(monitor);
        this.exitSwap(); this.hideGuides(); this.hideWindowActions(); this.clearPinnedPlaceholders();
        const switcher = new LayoutSwitcher(this, monitor, space);
        this.layoutSwitcher = switcher;
        switcher.dialog.connect('destroy', () => {
            if (this.layoutSwitcher !== switcher) return;
            this.layoutSwitcher = null; this.updateBorder(); this.resumeWindowActions(); this.updatePinnedPlaceholders();
        });
        this.updateBorder();
        switcher.open();
    }
    applyProfile(monitor, space, preset, windows) {
        this.applyProfiles([{monitor, space, preset, windows}]);
    }

    applyProfiles(changes, focus = changes.at(-1)) {
        // Windows beyond the custom tiles follow the Auto fallback of layout(),
        // as in tile(); only invalid tiles refuse the change.
        if (!changes.length || changes.some(c => c.preset === 'custom' && !validCustomTiles(c.tiles))) return false;
        if (!this.running) this.setRunning(true);
        const before = this.captureCheckpoint();
        // An error part way leaves windows minimized and the new profiles in
        // place: keep an Undo step back to the arrangement before it.
        try {
            this.switchSpace(focus.space, focus.monitor);
            const workspace = global.workspace_manager.get_active_workspace();
            const claimed = new Map();
            const plans = changes.map(change => {
                const local = new Set();
                const slots = change.windows.map(w => {
                    if (!w || !this.records.has(w) || w.get_workspace() !== workspace || local.has(w) ||
                        (claimed.has(w) && claimed.get(w) !== change.monitor)) return null;
                    local.add(w); claimed.set(w, change.monitor); return w;
                });
                // A tile that already holds a window has nothing to open.
                return {...change, slots, opening: change.apps?.map((id, i) => slots[i] ? null : id)};
            });
            // An app already launching must not reclaim a tile cleared by a later
            // Apply or Reset. Keep its requests in other Spaces intact.
            const normalize = id => id?.toLowerCase().replace(/\.desktop$/i, '');
            for (const [id, requests] of [...(this.pendingLayoutApps ?? [])]) {
                const kept = new Map(requests.filter(pending => pending.workspace === workspace).map(pending => [pending, []]));
                const taken = new Map(plans.map(plan => [plan, new Set()])), moving = [];
                for (const [pending, targets] of kept) {
                    for (const target of this.pendingTargets(pending)) {
                        const plan = plans.find(item => item.monitor === target.monitor && item.space === target.space);
                        if (!plan) targets.push(target);
                        else if (plan.reset) continue;
                        else if (!(target.index >= 0)) {
                            if ([...(plan.apps ?? []), ...(plan.pinned ?? [])].some(appId => normalize(appId) === id)) targets.push(target);
                        } else if (!plan.slots[target.index] && !taken.get(plan).has(target.index) &&
                            [plan.apps, plan.pinned, plan.launching].some(apps => normalize(apps?.[target.index]) === id)) {
                            taken.get(plan).add(target.index); targets.push(target);
                        } else if (!pending.expired) moving.push([pending, target, plan]);
                    }
                }
                // A launch whose tile was moved follows it to a tile the new
                // arrangement still opens for its app; otherwise it is cancelled.
                for (const [pending, target, plan] of moving) {
                    const index = (plan.opening ?? plan.launching ?? []).findIndex((appId, i) =>
                        normalize(appId) === id && !plan.slots[i] && !taken.get(plan).has(i));
                    if (index < 0) continue;
                    taken.get(plan).add(index); kept.get(pending).push({...target, index});
                }
                for (const [pending, targets] of kept) {
                    if (!targets.length && !pending.expired) this.cancelLaunch(id, pending);
                    this.setPendingTargets(id, pending, targets);
                }
            }
            this.busy = true;
            try {
                for (const [key, group] of this.groups)
                    if (key.startsWith(`${this.workspaceIndex()}:`))
                        this.groups.set(key, group.filter(w => !claimed.has(w) || claimed.get(w) === Number(key.split(':')[1])));
                for (const {monitor, space, slots, reset, releaseWindows = []} of plans) {
                    for (const [w, r] of this.records) {
                        if (w.get_monitor() !== monitor || w.get_workspace() !== workspace || !this.windowInSpace(w, space) ||
                            slots.includes(w) || (!reset && !releaseWindows.includes(w) && !claimed.has(w) && !(r.spaces?.size > 1))) continue;
                        if (reset && r.floating) continue;
                        if ((reset || releaseWindows.includes(w)) && !claimed.has(w) && this.windowSpaces(w).size === 1) {
                            // A local window has no other Space to return to. Untile it
                            // without closing it or assigning it to another Space.
                            const state = r.original && this.originalState(w, r);
                            r.floating = true; r.parked = false; r.restoreParked = false;
                            if (state) this.restore(w, state);
                            r.tileRect = null;
                            continue;
                        }
                        r.spaces = new Set(this.windowSpaces(w)); r.spaces.delete(space);
                        if (r.spaces.size && r.space === space) r.space = [...r.spaces][0];
                    }
                }
                for (const {monitor, space, preset, slots, pinned = [], slotCount, tiles, parkUnused = [], apps, opening, launching, preserveSlots} of plans) {
                    for (const w of parkUnused) {
                        if (!this.records.has(w)) continue;
                        const r = this.records.get(w);
                        if (r.spaces?.size > 1 || (r.spaces?.size === 1 && !r.spaces.has(space))) {
                            r.spaces.delete(space); r.space = [...r.spaces][0];
                            r.restoreParked = false; r.parked = !r.spaces.has(this.activeSpace(monitor));
                        } else r.restoreParked = true;
                        if ((r.restoreParked || r.parked) && !w.minimized) w.minimize();
                    }
                    for (const w of slots) {
                        if (!w) continue;
                        const r = this.records.get(w); r.original ??= this.snapshot(w);
                        const spaces = w.get_monitor() === monitor && !r.floating ? new Set(this.windowSpaces(w)) : new Set();
                        spaces.add(space); r.spaces = spaces.size > 1 || r.spaces ? spaces : null;
                        r.floating = false; r.space = spaces.has(this.activeSpace(monitor)) ? this.activeSpace(monitor) : space;
                        r.monitor = monitor; r.restoreParked = false;
                        w.move_to_monitor(monitor);
                        if (w.get_monitor() !== monitor) {
                            // A secondary-display window may be workspace-sticky, so
                            // Mutter can ignore move_to_monitor until its frame moves.
                            const area = this.area(monitor);
                            w.move_frame(true, area.x + 12, area.y + 12);
                        }
                        r.parked = !this.windowInSpace(w, this.activeSpace(monitor));
                        if (r.parked) w.minimize(); else w.unminimize();
                    }
                    this.groups.set(this.key(monitor, space), slots);
                    this.profiles[this.profileKey(monitor, space)] = {
                        preset,
                        // Tiles that wait for an app keep it by index, so that each
                        // window of a restored layout reaches its own tile.
                        apps: apps || preserveSlots || launching?.some(Boolean)
                            ? slots.map((w, i) => w ? this.appId(w) || null : (apps ?? launching)?.[i] ?? null)
                            : slots.filter(Boolean).map(w => this.appId(w) || null), pinned,
                        ...(preserveSlots ? {preserveSlots: true, ...(slots.length ? {slotCount: slots.length} : {})} : {}),
                        ...(slotCount ? {slotCount} : {}),
                        ...(preset === 'custom' ? {tiles: tiles.map(t => ({...t})), slotCount: tiles.length} : {}),
                    };
                }
                // Removing a shared assignment must also update its visibility, even
                // when the Studio plan has no explicit parkUnused list.
                for (const [w, r] of this.records) {
                    if (w.get_workspace() !== workspace || !r.spaces?.size || r.floating || r.restoreParked) continue;
                    const parked = !this.windowInSpace(w, this.activeSpace(w.get_monitor()));
                    if (parked && !w.minimized) w.minimize();
                    else if (!parked && r.parked) w.unminimize();
                    r.parked = parked;
                }
            } finally { this.busy = false; }
            this.persistWindowSharing();
            this.writeProfiles();
            // Launch before tiling: the arrangement then keeps the tiles that wait.
            for (const {monitor, space, opening, launching} of plans) {
                const tiles = opening ?? launching ?? [];
                if (tiles.some(Boolean)) this.launchLayoutApps(tiles.filter(Boolean), monitor, space, workspace, tiles);
            }
            this.tile(true, true);
        } catch (e) {
            try { this.pushCheckpointIfChanged(before); this.updatePanelStatus(); } catch { /* Keep the first error. */ }
            throw e;
        }
        this.pushCheckpointIfChanged(before);
        this.updatePanelStatus();
        this.deletedLayouts?.splice(0);
    }

    disable() {
        // getSettings() can fail before enable() initializes any runtime resources.
        if (!this.settings) return;
        if (this.focusRadiusLater) global.compositor.get_laters().remove(this.focusRadiusLater);
        this.focusRadiusLater = 0;
        this.layoutSwitcher?.dialog.destroy(); this.layoutSwitcher = null;
        this.studio?.dialog.destroy(); this.studio = null;
        this.setRunning(false);
        this.clearPinnedPlaceholders();
        this.exitSwap();
        if (!this.shortcutsSuspended) for (const name of Object.keys(this.bindings)) Main.wm.removeKeybinding(name);
        this.shortcutsSuspended = false; this.recordingWindow = null;
        for (const id of this.sources) GLib.Source.remove(id);
        this.sources.clear();
        for (const [object, id] of this.connections) object.disconnect(id);
        for (const [w, r] of this.records) {
            this.stopWindowTrace(r);
            this.disconnectWindowEffects(r);
            this.cancel(r.radiusTimer);
            this.cancel(r.radiusFallbackTimer);
            const actor = this.windowActor(w);
            if (actor && r.radiusActorSignal) actor.disconnect(r.radiusActorSignal);
            if (actor) for (const id of r.borderActorSignals) actor.disconnect(id);
            for (const id of r.signals) w.disconnect(id);
        }
        this.records.clear();
        this.clearMotionGuides();
        this.clearSpaceTransitions();
        this.border.destroy();
        this.windowActionHandle.destroy();
        this.windowActions.destroy();
        this.windowActionTooltip.destroy();
        Main.layoutManager.removeChrome(this.preview); this.preview.destroy();
        Main.layoutManager.removeChrome(this.previewLabel); this.previewLabel.destroy();
        Main.layoutManager.removeChrome(this.swapFromGuide); this.swapFromGuide.destroy();
        Main.layoutManager.removeChrome(this.swapToGuide); this.swapToGuide.destroy();
        Main.layoutManager.removeChrome(this.swapArrow); this.swapArrow.destroy();
        for (const hints of this.swapHints.values())
            for (const hint of hints) { Main.layoutManager.removeChrome(hint); hint.destroy(); }
        this.swapHints.clear();
        this.indicator.destroy();
        this.settings.reset('preview-state');
        this.settings.reset('shortcut-recording');
        this.settings = null;
    }
}
