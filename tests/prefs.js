import Adw from 'gi://Adw?version=1';
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio.resources_register(Gio.Resource.load('/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource'));
const {default: Preferences} = await import('../prefs.js');
Adw.init();
const root = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent();
const [, bytes] = root.get_child('metadata.json').load_contents(null);
const metadata = {...JSON.parse(new TextDecoder().decode(bytes)), dir: root, path: root.get_path()};
const prefs = new Preferences(metadata);
const settings = prefs.getSettings();
// Remote desktop clients have default handle rules; test with an unconfigured app.
const remoteIds = new Set(Object.keys(settings.get_default_value('window-action-positions').deepUnpack())
    .map(id => id.toLowerCase()));
const installedApps = Gio.AppInfo.get_all().filter(info => info.should_show() && info.get_id()?.endsWith('.desktop') &&
    ![info.get_id().slice(0, -8), info.get_startup_wm_class?.()].some(id => id && remoteIds.has(id.toLowerCase())));
const appInfo = installedApps.find(info => info.get_startup_wm_class?.()) ?? installedApps[0];
if (!appInfo) throw new Error('No installed desktop application available for preferences test');
const appId = appInfo.get_id(), legacyId = appId.slice(0, -8);
const startupAlias = appInfo.get_startup_wm_class?.();
settings.set_strv('scaled-apps', [legacyId, appId, ...(startupAlias ? [startupAlias] : []), 'custom-test.window']);
const window = new Adw.PreferencesWindow();
{
    // Opening used to take ~10 s with 300 applications: the sort comparator
    // ranked both apps on every comparison and each rank unpacked both handle
    // dictionaries. Count the work instead of timing it.
    const appCount = Gio.AppInfo.get_all().length;
    const getValue = Gio.Settings.prototype.get_value;
    const wmClass = Gio.DesktopAppInfo.prototype.get_startup_wm_class;
    let mapReads = 0, wmClassReads = 0;
    Gio.Settings.prototype.get_value = function (key) {
        if (key === 'window-action-positions' || key === 'window-action-colors') mapReads++;
        return getValue.call(this, key);
    };
    Gio.DesktopAppInfo.prototype.get_startup_wm_class = function () {
        wmClassReads++;
        return wmClass.call(this);
    };
    try {
        prefs.fillPreferencesWindow(window);
    } finally {
        Gio.Settings.prototype.get_value = getValue;
        Gio.DesktopAppInfo.prototype.get_startup_wm_class = wmClass;
    }
    if (mapReads > 2)
        throw new Error(`Opening preferences read the handle rule dictionaries ${mapReads} times for ${appCount} apps`);
    if (wmClassReads > 3 * appCount)
        throw new Error(`Opening preferences ranked ${appCount} apps with ${wmClassReads} alias lookups`);
}
if (window.title !== 'SnapTess Preferences') throw new Error('Preferences window identity is missing');
const entries = [], apps = [], groups = [], rows = [], spins = [], previews = [], resetButtons = [], shortcutLabels = [], recordButtons = [], editButtons = [];
function visit(widget) {
    if (widget instanceof Adw.EntryRow) entries.push(widget);
    if (widget instanceof Adw.ExpanderRow) apps.push(widget);
    if (widget instanceof Adw.PreferencesGroup) groups.push(widget);
    if (widget instanceof Adw.ActionRow) rows.push(widget);
    if (widget instanceof Adw.SpinRow) spins.push(widget);
    if (widget instanceof Gtk.DrawingArea && widget.tooltip_text?.includes('Live layout of the active')) previews.push(widget);
    if (widget instanceof Gtk.Button && widget.tooltip_text?.startsWith('Reset ')) resetButtons.push(widget);
    if (widget instanceof Gtk.ShortcutLabel) shortcutLabels.push(widget);
    if (widget instanceof Gtk.Button && widget.tooltip_text?.startsWith('Record ')) recordButtons.push(widget);
    if (widget instanceof Gtk.MenuButton && widget.tooltip_text?.startsWith('Edit ')) editButtons.push(widget);
    for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) visit(child);
}
visit(window);
if (entries.length !== 1) throw new Error(`Only application search should be an entry row, got ${entries.length}`);
if (previews.length !== 1 || resetButtons.length !== 19 || shortcutLabels.length !== 15 || recordButtons.length !== 15 || editButtons.length !== 15)
    throw new Error(`Live layout preview or native shortcut controls are missing: ${[previews, resetButtons, shortcutLabels, recordButtons, editButtons].map(list => list.length)}`);
const edgeToggle = rows.find(row => row.title === 'Separate screen edges');
const commonMargin = spins.find(row => row.title === 'Screen edge spacing');
settings.set_int('padding', 23);
edgeToggle.active = true;
for (const edge of ['top', 'right', 'bottom', 'left']) {
    const row = spins.find(row => row.title === `${edge[0].toUpperCase()}${edge.slice(1)} edge spacing`);
    if (!row.visible || row.value !== 23) throw new Error('Independent margins did not inherit the common value');
    row.value = 17;
    if (settings.get_int(`padding-${edge}`) !== 17) throw new Error('Edge margin did not persist');
}
if (commonMargin.sensitive) throw new Error('Common margin should be disabled with separate edges');
edgeToggle.active = false;
edgeToggle.active = true;
if (settings.get_int('padding-top') !== 17) throw new Error('Toggling separate edges lost custom margins');
settings.reset('independent-padding'); settings.reset('padding');
for (const edge of ['top', 'right', 'bottom', 'left']) settings.reset(`padding-${edge}`);
const colorRow = rows.find(row => row.title === 'Focus color');
settings.set_boolean('border-custom-color', true);
if (!colorRow.sensitive) throw new Error('Custom color picker should be enabled');
settings.set_string('border-color', '#ff8800');
let picker;
function findPicker(widget) {
    if (widget instanceof Gtk.ColorDialogButton) picker = widget;
    for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) findPicker(child);
}
findPicker(colorRow);
if (!picker || Math.abs(picker.rgba.green - 136 / 255) > 0.01) throw new Error('Color picker did not follow settings');
const green = new Gdk.RGBA(); green.parse('#00ff00'); picker.rgba = green;
if (settings.get_string('border-color') !== '#00ff00') throw new Error('Color picker did not save RGB');
for (const key of ['border-custom-color', 'border-color']) settings.reset(key);
const thickness = spins.find(row => row.title === 'Outline thickness');
thickness.value = 6;
if (settings.get_int('border-width') !== 6) throw new Error('Outline thickness did not persist');
settings.reset('border-width');
const outlineStyle = rows.find(row => row.title === 'Outline style'); outlineStyle.selected = 1;
if (settings.get_string('border-style') !== 'halo') throw new Error('Halo selection did not persist');
settings.reset('border-style');
const speed = rows.find(row => row.title === 'Animation speed');
const duration = spins.find(row => row.title === 'Animation duration');
speed.selected = 3; duration.value = 320;
if (!duration.visible || settings.get_string('animation-speed') !== 'custom' || settings.get_int('animation-duration') !== 320)
    throw new Error('Custom animation duration did not persist');
const curve = rows.find(row => row.title === 'Animation curve'); curve.selected = 2;
if (settings.get_string('animation-curve') !== 'ease-in-out') throw new Error('Animation curve did not persist');
for (const key of ['animation-speed', 'animation-duration', 'animation-curve']) settings.reset(key);
if (duration.visible) throw new Error('Custom duration should be hidden in Normal mode');
function shortcutEditor(title) {
    const row = rows.find(item => item.title === title);
    const button = editButtons.find(item => item.tooltip_text === `Edit ${title.toLowerCase()}`);
    if (!row || row.subtitle || !button) throw new Error(`${title} must have a single title line and an edit button`);
    const box = button.get_popover().get_child();
    const entry = box.get_first_child(), apply = box.get_last_child();
    if (!(entry instanceof Gtk.Entry) || !(apply instanceof Gtk.Button)) throw new Error(`${title} editor is missing`);
    return {entry, apply};
}
const redoEditor = shortcutEditor('Redo');
if (redoEditor.entry.text !== '<Control><Alt>y') throw new Error('Redo default shortcut is missing');
redoEditor.entry.text = '<Control><Super>y'; redoEditor.apply.emit('clicked');
if (settings.get_strv('redo')[0] !== '<Control><Super>y') throw new Error('Redo could not be customized');
settings.reset('redo');
for (const [key, title, direction] of [['focus-left', 'Focus window to the left', 'Left'],
    ['focus-right', 'Focus window to the right', 'Right'], ['focus-up', 'Focus window above', 'Up'],
    ['focus-down', 'Focus window below', 'Down']]) {
    const {entry, apply} = shortcutEditor(title);
    if (entry.text !== `<Control><Super>${direction}`) throw new Error(`${key} default is missing`);
    entry.text = ''; apply.emit('clicked');
    if (settings.get_strv(key).length) throw new Error(`${key} could not be disabled`);
    entry.text = `<Control><Alt><Super>${direction}`; entry.emit('activate');
    if (settings.get_strv(key)[0] !== entry.text) throw new Error(`${key} could not be customized`);
    settings.reset(key);
    if (!shortcutLabels.some(label => label.accelerator === `<Control><Super>${direction}`))
        throw new Error(`${key} display did not follow an external reset`);
}
if (previews[0].get_content_width() !== 220 || previews[0].get_content_height() !== 116)
    throw new Error('Focus layout preview has no usable geometry');
const previewRow = rows.find(row => row.title === 'Current space preview');
if (!previewRow) throw new Error('Current space preview row is missing');
if (!rows.some(row => row.title === 'Export layouts') ||
    !rows.some(row => row.title === 'Import layouts'))
    throw new Error('Layout archive actions are missing from preferences');
{
    // Export then import through the real buttons, with the file dialogs
    // answering at once with a file in a temporary directory.
    const archiveButton = label => {
        let found;
        const visitButtons = widget => {
            if (widget instanceof Gtk.Button && widget.label === label) found = widget;
            for (let child = widget.get_first_child(); child && !found; child = child.get_next_sibling()) visitButtons(child);
        };
        visitButtons(window);
        if (!found) throw new Error(`Preferences have no ${label} button`);
        return found;
    };
    const dir = Gio.File.new_for_path(GLib.dir_make_tmp('snaptess-prefs-XXXXXX'));
    const archiveFile = dir.get_child('snaptess-layouts.json');
    const dialog = Gtk.FileDialog.prototype;
    const originalDialog = {save: dialog.save, open: dialog.open, save_finish: dialog.save_finish, open_finish: dialog.open_finish};
    dialog.save = function (_parent, _cancellable, callback) { callback(this, null); };
    dialog.open = function (_parent, _cancellable, callback) { callback(this, null); };
    dialog.save_finish = () => archiveFile;
    dialog.open_finish = () => archiveFile;
    const archiveToasts = [];
    const addToast = window.add_toast;
    window.add_toast = toast => archiveToasts.push(toast.title);
    // The confirmation answers with the next queued response.
    const alert = Adw.AlertDialog.prototype, originalPresent = alert.present;
    const responses = [], alerts = [];
    alert.present = function () { alerts.push(this.body); this.emit('response', responses.shift() ?? 'cancel'); };
    const layout = {id: 'archive-test', name: 'Archive test', preset: 'split', slotCount: 2,
        pinned: [null, null], apps: ['org.example.Editor.desktop', null]};
    const other = {id: 'archive-other', name: 'Other', preset: 'auto', slotCount: 3, pinned: []};
    const profiles = JSON.stringify({'0:archive-test-display:1': {preset: 'master', apps: [], slotCount: 2}});
    const expectToasts = expected => {
        if (archiveToasts.join('|') !== expected.join('|'))
            throw new Error(`Archive actions reported ${archiveToasts.join('; ')} instead of ${expected.join('; ')}`);
        archiveToasts.length = 0;
    };
    try {
        settings.set_string('saved-layouts', '[]');
        archiveButton('Export…').emit('clicked');
        expectToasts(['There is no named layout to export. Save one in Layout Studio first.']);
        if (archiveFile.query_exists(null)) throw new Error('Export wrote a file without layouts');
        settings.set_string('saved-layouts', JSON.stringify([layout]));
        settings.set_string('profiles', profiles);
        archiveButton('Export…').emit('clicked');
        const [, exported] = archiveFile.load_contents(null);
        const archive = JSON.parse(new TextDecoder().decode(exported));
        if (JSON.stringify(archive.layouts) !== JSON.stringify([layout]) || 'profiles' in archive)
            throw new Error('Export did not write exactly the saved layouts');
        expectToasts(['Exported 1 layout']);
        archiveButton('Import…').emit('clicked');
        expectToasts(['Nothing to import: your layouts already match this file']);
        settings.set_string('saved-layouts', '[]');
        archiveButton('Import…').emit('clicked');
        if (settings.get_string('saved-layouts') !== JSON.stringify([layout]) || alerts.length)
            throw new Error('Import into an empty list did not store the file without confirmation');
        expectToasts(['Imported 1 layout']);
        settings.set_string('saved-layouts', JSON.stringify([{...layout, apps: [null, null]}, other]));
        archiveButton('Import…').emit('clicked');
        if (settings.get_string('saved-layouts') === JSON.stringify([layout]) ||
            alerts[0] !== 'Your 2 layouts will be replaced with the layout from this file.\n\nDeleted: “Other”\n\n' +
            'Changed: “Archive test”\n\nThis cannot be undone. Export your layouts first if you want to keep them.')
            throw new Error(`Cancel did not keep the layouts or the confirmation was wrong (${alerts[0]})`);
        expectToasts([]);
        responses.push('replace');
        archiveButton('Import…').emit('clicked');
        if (settings.get_string('saved-layouts') !== JSON.stringify([layout]))
            throw new Error('Replace did not store the file layouts');
        expectToasts(['Imported 1 layout']);
        if (settings.get_string('profiles') !== profiles) throw new Error('Import changed the profiles');
        // Layout Studio saves while the confirmation is open: nothing is imported.
        const saved = JSON.stringify([other]);
        settings.set_string('saved-layouts', JSON.stringify([{...layout, apps: [null, null]}]));
        const present = alert.present;
        alert.present = function () {
            settings.set_string('saved-layouts', saved);
            this.emit('response', 'replace');
        };
        try { archiveButton('Import…').emit('clicked'); } finally { alert.present = present; }
        if (settings.get_string('saved-layouts') !== saved) throw new Error('Import overwrote layouts saved during the confirmation');
        expectToasts(['Your layouts changed while the confirmation was open. Nothing was imported.']);
        // A layout saved while the file chooser is open is exported too.
        settings.set_string('saved-layouts', JSON.stringify([layout]));
        const save = dialog.save;
        dialog.save = function (parent, cancellable, callback) {
            settings.set_string('saved-layouts', JSON.stringify([layout, other]));
            save.call(this, parent, cancellable, callback);
        };
        try { archiveButton('Export…').emit('clicked'); } finally { dialog.save = save; }
        const [, reexported] = archiveFile.load_contents(null);
        if (JSON.stringify(JSON.parse(new TextDecoder().decode(reexported)).layouts) !== JSON.stringify([layout, other]))
            throw new Error('Export missed a layout saved while the file chooser was open');
        expectToasts(['Exported 2 layouts']);
        settings.set_string('saved-layouts', JSON.stringify([layout]));
        archiveFile.replace_contents(new TextEncoder().encode('{'), null, false, Gio.FileCreateFlags.NONE, null);
        archiveButton('Import…').emit('clicked');
        expectToasts(['Import failed, nothing was changed. The file is not valid JSON.']);
        if (settings.get_string('saved-layouts') !== JSON.stringify([layout])) throw new Error('A failed import changed the layouts');
    } finally {
        Object.assign(dialog, originalDialog);
        alert.present = originalPresent;
        window.add_toast = addToast;
        settings.reset('saved-layouts'); settings.reset('profiles');
        if (archiveFile.query_exists(null)) archiveFile.delete(null);
        dir.delete(null);
    }
}
settings.set_string('preview-state', JSON.stringify({running: true, workspace: 1, monitor: 0, space: 2,
    preset: 'auto', count: 3, occupied: [0, 2], focused: 0, width: 1920, height: 1080}));
if (!previewRow.subtitle.includes('Workspace 2 · Display 1 · Space 3 · Focus'))
    throw new Error('Preview did not follow the active space and layout');
const focusRatio = spins.find(row => row.title === 'Focus layout: large tile width');
if (!focusRatio.visible) throw new Error('Focus width should appear for Auto with three tiles');
for (const [preset, count, visible] of [['auto', 4, false], ['master', 2, true],
    ['master', 4, false], ['split', 2, false], ['5x3', 15, false]]) {
    settings.set_string('preview-state', JSON.stringify({running: true, workspace: 0, monitor: 0, space: 0,
        preset, count, width: 1920, height: 1080}));
    if (focusRatio.visible !== visible) throw new Error(`Focus width visibility is wrong for ${preset}/${count}`);
}
settings.set_string('preview-state', JSON.stringify({running: true, workspace: 0, monitor: 0, space: 0,
    preset: 'custom', count: 3, tiles: [{x: 0, y: 0, width: .6, height: 1},
        {x: .6, y: 0, width: .4, height: .5}, {x: .6, y: .5, width: .4, height: .5}],
    width: 1920, height: 1080}));
if (focusRatio.visible || !previewRow.subtitle.includes('Custom'))
    throw new Error('Custom geometry should not be mistaken for Auto/Focus');
settings.reset('preview-state');
if (focusRatio.visible) throw new Error('Focus width should be hidden when tiling is paused');
if (!previewRow.subtitle.includes('Start arranging windows')) throw new Error('Paused preview remained visible');
for (const [key, title, changed] of [['gap', 'Window spacing', 19], ['padding', 'Screen edge spacing', 21]]) {
    const button = resetButtons.find(item => item.tooltip_text === `Reset ${title} to default`);
    if (!button.visible) throw new Error('Reset buttons must reserve their position before editing');
    settings.set_int(key, changed);
    if (!button.sensitive) throw new Error(`${title} reset did not appear`);
    button.emit('clicked');
    if (settings.get_int(key) !== settings.get_default_value(key).get_int32() || button.sensitive)
        throw new Error(`${title} did not reset independently`);
}
for (const [key, title] of [['active-border', 'Highlight the focused window'],
    ['animations', 'Animate placement guides'], ['compact-minimize', 'Close gaps when minimizing'],
    ['compact-close', 'Close gaps when closing']]) {
    const button = resetButtons.find(item => item.tooltip_text === `Reset ${title} to default`);
    settings.set_boolean(key, !settings.get_default_value(key).get_boolean());
    if (!button.sensitive) throw new Error(`${title} reset did not appear`);
    button.emit('clicked');
    if (settings.get_boolean(key) !== settings.get_default_value(key).get_boolean() || button.sensitive)
        throw new Error(`${title} did not reset independently`);
}
const ratio = spins.find(row => row.title === 'Focus layout: large tile width');
if (!ratio || ratio.value !== Math.round(settings.get_double('master-ratio') * 100))
    throw new Error('Focus ratio is not presented as a percentage');
const originalRatio = settings.get_double('master-ratio');
ratio.value = 65;
if (Math.abs(settings.get_double('master-ratio') - 0.65) > 0.001)
    throw new Error('Focus ratio percentage was not saved as a fraction');
settings.set_double('master-ratio', 0.55);
if (ratio.value !== 55) throw new Error('Focus ratio did not follow an external settings change');
const ratioReset = resetButtons.find(button => button.tooltip_text === 'Reset Focus layout: large tile width to default');
if (!ratioReset.sensitive) throw new Error('Focus ratio reset did not appear');
ratioReset.emit('clicked');
if (Math.abs(settings.get_double('master-ratio') - settings.get_default_value('master-ratio').get_double()) > 0.001 || ratioReset.sensitive)
    throw new Error('Focus ratio did not reset to its default');
settings.set_double('master-ratio', originalRatio);
const toggle = shortcutEditor('Start or stop tiling');
const search = entries.find(row => row.title === 'Search applications');
const appRow = apps.find(row => row.subtitle === appId);
if (!appRow) throw new Error(`Installed application ${appId} is missing from selector`);
const configuredGroup = groups.find(group => group.title.startsWith('Configured applications ·'));
const availableGroup = groups.find(group => group.title.startsWith('Other applications ·'));
const belongsTo = (widget, group) => {
    for (let parent = widget.get_parent(); parent; parent = parent.get_parent()) if (parent === group) return true;
    return false;
};
if (!configuredGroup || !availableGroup || !belongsTo(appRow, configuredGroup))
    throw new Error('Configured applications are not visually separated');
if (!/· \d+$/.test(configuredGroup.title) || !/· \d+$/.test(availableGroup.title))
    throw new Error('Application section counts are missing');
if (!apps.some(row => row.subtitle.includes('custom-test.window')))
    throw new Error('Previously configured custom app ID was lost');
const switches = [];
for (let child = appRow.get_first_child(); child; child = child.get_next_sibling()) {
    const visitSwitches = widget => {
        if (widget instanceof Adw.SwitchRow) switches.push(widget);
        for (let nested = widget.get_first_child(); nested; nested = nested.get_next_sibling()) visitSwitches(nested);
    };
    visitSwitches(child);
}
const scaled = switches.find(row => row.title === 'Allow scale-to-fit');
const floating = switches.find(row => row.title === 'Always floating');
if (!scaled?.active || !floating) throw new Error('Application rules are missing or did not load');
scaled.active = false;
if (settings.get_strv('scaled-apps').join(',') !== 'custom-test.window')
    throw new Error('Disabling scale-to-fit did not clear both app ID aliases');
if (!belongsTo(appRow, availableGroup)) throw new Error('Cleared application did not move to Other applications');
scaled.active = true;
if (settings.get_strv('scaled-apps').join(',') !== `custom-test.window,${appId}`)
    throw new Error('Enabling scale-to-fit did not save the canonical app ID');
if (!belongsTo(appRow, configuredGroup)) throw new Error('Configured application did not return to its section');
floating.active = true;
if (!settings.get_strv('excluded-apps').includes(appId)) throw new Error('Always floating was not saved');
floating.active = false;
if (settings.get_strv('excluded-apps').includes(appId)) throw new Error('Always floating was not cleared');
const appRows = [];
const visitAppRows = widget => {
    if (widget instanceof Adw.ActionRow) appRows.push(widget);
    for (let nested = widget.get_first_child(); nested; nested = nested.get_next_sibling()) visitAppRows(nested);
};
visitAppRows(appRow);
const handlePosition = appRows.find(row => row.title === 'Handle position');
const handleColor = appRows.find(row => row.title === 'Custom handle color');
if (!handlePosition || handlePosition.selected !== 0 || !handleColor) throw new Error('Handle rules are missing');
scaled.active = false;
handlePosition.selected = 1;
if (settings.get_value('window-action-positions').deepUnpack()[appId] !== 'right')
    throw new Error('Handle position was not saved');
if (!belongsTo(appRow, configuredGroup)) throw new Error('A handle position did not configure the application');
handlePosition.selected = 0;
if (appId in settings.get_value('window-action-positions').deepUnpack()) throw new Error('Left handle position was not cleared');
if (!belongsTo(appRow, availableGroup)) throw new Error('Clearing the handle position left the app configured');
let colorSwitch, handlePicker;
const findColorControls = widget => {
    if (widget instanceof Gtk.Switch) colorSwitch = widget;
    if (widget instanceof Gtk.ColorDialogButton) handlePicker = widget;
    for (let nested = widget.get_first_child(); nested; nested = nested.get_next_sibling()) findColorControls(nested);
};
findColorControls(handleColor);
if (!colorSwitch || colorSwitch.active || handlePicker.sensitive) throw new Error('Handle color should default to off');
colorSwitch.active = true;
if (settings.get_value('window-action-colors').deepUnpack()[appId] !== '#ed5b00' || !belongsTo(appRow, configuredGroup))
    throw new Error('Enabling a handle color did not save the default orange');
const blue = new Gdk.RGBA(); blue.parse('#1155aa'); handlePicker.rgba = blue;
if (settings.get_value('window-action-colors').deepUnpack()[appId] !== '#1155aa') throw new Error('Handle color did not save');
colorSwitch.active = false;
if (appId in settings.get_value('window-action-colors').deepUnpack()) throw new Error('Handle color was not cleared');
if (settings.get_value('window-action-colors').deepUnpack()['org.remmina.Remmina'] !== '#ed5b00')
    throw new Error('Editing one app changed remote desktop defaults');
scaled.active = true;
for (const key of ['window-action-positions', 'window-action-colors']) settings.reset(key);
const removeButtonOf = row => {
    let found;
    const visitButtons = widget => {
        if (widget instanceof Gtk.Button && widget.tooltip_text?.startsWith('Remove ')) found = widget;
        for (let nested = widget.get_first_child(); nested && !found; nested = nested.get_next_sibling()) visitButtons(nested);
    };
    visitButtons(row);
    return found;
};
const toasts = [];
const showToast = window.add_toast.bind(window);
window.add_toast = toast => { toasts.push(toast); showToast(toast); };
const removeApp = removeButtonOf(appRow);
if (!removeApp?.visible) throw new Error('Configured application has no remove button');
floating.active = true; handlePosition.selected = 2; colorSwitch.active = true;
removeApp.emit('clicked');
const remaining = [...settings.get_strv('excluded-apps'), ...settings.get_strv('scaled-apps')];
if (remaining.some(id => [appId, legacyId, startupAlias].includes(id)) ||
    appId in settings.get_value('window-action-positions').deepUnpack() ||
    appId in settings.get_value('window-action-colors').deepUnpack())
    throw new Error('Removing an application configuration left a rule behind');
if (floating.active || scaled.active || handlePosition.selected !== 0 || colorSwitch.active)
    throw new Error('Removing a configuration did not reset its controls');
if (!belongsTo(appRow, availableGroup) || removeApp.visible)
    throw new Error('A cleared installed application did not return to Other applications');
if (settings.get_value('window-action-colors').deepUnpack()['org.remmina.Remmina'] !== '#ed5b00')
    throw new Error('Removing one application changed remote desktop defaults');
const undoRemoval = () => {
    const toast = toasts.at(-1);
    if (toast?.button_label !== 'Undo') throw new Error('Removal toast has no Undo');
    toast.emit('button-clicked');
};
undoRemoval();
if (!settings.get_strv('excluded-apps').includes(appId) || !scaled.active || !floating.active ||
    settings.get_value('window-action-positions').deepUnpack()[appId] !== 'top' || !colorSwitch.active ||
    !belongsTo(appRow, configuredGroup) || !removeApp.visible)
    throw new Error('Undo did not restore the removed application rules');
removeApp.emit('clicked');
if (floating.active || !belongsTo(appRow, availableGroup)) throw new Error('Removing again after Undo failed');
const customRow = apps.find(row => row.subtitle.includes('custom-test.window'));
removeButtonOf(customRow).emit('clicked');
if (settings.get_strv('scaled-apps').includes('custom-test.window') || belongsTo(customRow, configuredGroup) ||
    belongsTo(customRow, availableGroup))
    throw new Error('Removing an uninstalled saved app ID did not remove its row');
undoRemoval();
if (!settings.get_strv('scaled-apps').includes('custom-test.window') || !belongsTo(customRow, configuredGroup))
    throw new Error('Undo did not restore an uninstalled saved app ID');
if (!/· \d+$/.test(configuredGroup.title)) throw new Error('Application counts were not refreshed');
for (const key of ['excluded-apps', 'scaled-apps', 'window-action-positions', 'window-action-colors']) settings.reset(key);
{
    // An open row whose rule changes stays in view: the counts follow at once,
    // the row moves when collapsed or when the search changes, and lands at
    // its alphabetical place.
    const rowsIn = group => {
        const found = [];
        const walk = widget => {
            if (widget instanceof Adw.ExpanderRow) found.push(widget);
            else for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) walk(child);
        };
        walk(group);
        return found.filter(row => !row.subtitle.includes('Saved app ID'));
    };
    const alphabetical = group => rowsIn(group).every((row, i, all) => !i || all[i - 1].title.localeCompare(row.title) <= 0);
    const count = group => Number(group.title.match(/· (\d+)$/)[1]);
    if (!belongsTo(appRow, availableGroup)) throw new Error('Rule move test needs an unconfigured application');
    const configuredBefore = count(configuredGroup);
    appRow.expanded = true;
    floating.active = true;
    if (!belongsTo(appRow, availableGroup) || count(configuredGroup) !== configuredBefore + 1)
        throw new Error('Enabling a rule moved the open row away or left the counts stale');
    appRow.expanded = false;
    if (!belongsTo(appRow, configuredGroup) || !alphabetical(configuredGroup))
        throw new Error('A collapsed configured row did not move to its alphabetical place');
    appRow.expanded = true;
    removeApp.emit('clicked');
    if (!belongsTo(appRow, configuredGroup) || count(configuredGroup) !== configuredBefore)
        throw new Error('Removing a rule moved the open row away or left the counts stale');
    appRow.expanded = false;
    if (!belongsTo(appRow, availableGroup) || !alphabetical(availableGroup))
        throw new Error('A removed application did not return to its alphabetical place');
    appRow.expanded = true;
    floating.active = true;
    search.text = appInfo.get_display_name();
    if (!belongsTo(appRow, configuredGroup)) throw new Error('A search change did not regroup the edited row');
    search.text = '';
    floating.active = false;
    appRow.expanded = false;
    if (!belongsTo(appRow, availableGroup) || !alphabetical(availableGroup))
        throw new Error('Clearing the last rule did not return the row to its place');
}
search.text = 'not-an-installed-app';
if (appRow.visible) throw new Error('Application search did not filter rows');
search.text = appInfo.get_display_name();
if (!appRow.visible) throw new Error('Application search did not restore matching row');
const original = settings.get_strv('toggle')[0];
toggle.entry.text = 'invalid-shortcut'; toggle.apply.emit('clicked');
if (settings.get_strv('toggle')[0] !== original) throw new Error('Invalid accelerator was saved');
toggle.entry.text = '<Super>t'; toggle.apply.emit('clicked');
if (settings.get_strv('toggle')[0] !== '<Super>t') throw new Error('Valid accelerator was not saved');
if (!shortcutLabels.some(label => label.accelerator === '<Super>t'))
    throw new Error('Shortcut display did not follow an edited accelerator');
toggle.entry.text = ''; toggle.apply.emit('clicked');
if (settings.get_strv('toggle').length !== 0) throw new Error('Shortcut could not be disabled');
recordButtons[0].emit('clicked');
if (recordButtons[0].icon_name !== 'media-playback-stop-symbolic')
    throw new Error('Shortcut recorder did not enter capture mode');
const controllers = recordButtons[0].observe_controllers();
const recorder = Array.from({length: controllers.get_n_items()}, (_, i) => controllers.get_item(i))
    .find(controller => controller instanceof Gtk.EventControllerKey);
if (!recorder) throw new Error('Shortcut recorder has no keyboard controller');
recorder.emit('key-pressed', Gdk.KEY_t, 0, Gdk.ModifierType.CONTROL_MASK);
if (settings.get_strv('toggle')[0] !== '<Control>t')
    throw new Error('Recorded shortcut was not saved');
recordButtons[0].emit('clicked');
recorder.emit('key-pressed', Gdk.KEY_Escape, 0, 0);
if (settings.get_strv('toggle')[0] !== '<Control>t')
    throw new Error('Cancelling shortcut capture changed the saved shortcut');
recordButtons[0].emit('clicked');
recorder.emit('key-pressed', Gdk.KEY_BackSpace, 0, 0);
if (settings.get_strv('toggle').length !== 0)
    throw new Error('Shortcut capture could not disable a binding');
{
    // The stop icon stops capture; Tab and leaving the button stop it too, and
    // SnapTess shortcuts stay suspended only while a capture runs.
    settings.set_strv('toggle', ['<Control><Alt>t']);
    const button = recordButtons[0], tooltip = button.tooltip_text;
    const focus = Array.from({length: controllers.get_n_items()}, (_, i) => controllers.get_item(i))
        .find(controller => controller instanceof Gtk.EventControllerFocus);
    button.emit('clicked');
    button.emit('clicked');
    if (button.icon_name !== 'media-record-symbolic')
        throw new Error('Clicking the stop icon did not stop shortcut capture');
    recorder.emit('key-pressed', Gdk.KEY_q, 0, Gdk.ModifierType.CONTROL_MASK);
    if (settings.get_strv('toggle')[0] !== '<Control><Alt>t')
        throw new Error('A shortcut was recorded after the stop icon was clicked');
    if (button.tooltip_text !== tooltip || settings.get_boolean('shortcut-recording'))
        throw new Error('Stopping shortcut capture did not restore the recorder');
    button.emit('clicked');
    if (button.tooltip_text !== 'Stop recording' || !settings.get_boolean('shortcut-recording'))
        throw new Error('Shortcut capture did not offer to stop or did not suspend SnapTess shortcuts');
    if (recorder.emit('key-pressed', Gdk.KEY_Tab, 0, 0) ||
        recorder.emit('key-pressed', Gdk.KEY_ISO_Left_Tab, 0, Gdk.ModifierType.SHIFT_MASK))
        throw new Error('Tab was swallowed by the shortcut recorder');
    if (!focus) throw new Error('Shortcut recorder does not follow the keyboard focus');
    focus.emit('leave');
    if (button.icon_name !== 'media-record-symbolic' || settings.get_boolean('shortcut-recording'))
        throw new Error('Leaving the recorder did not stop shortcut capture');
    recorder.emit('key-pressed', Gdk.KEY_f, 0, Gdk.ModifierType.CONTROL_MASK);
    if (settings.get_strv('toggle')[0] !== '<Control><Alt>t')
        throw new Error('A shortcut was recorded after the focus left the recorder');
    button.emit('clicked');
    recorder.emit('key-pressed', Gdk.KEY_t, 0, Gdk.ModifierType.CONTROL_MASK);
    if (settings.get_boolean('shortcut-recording'))
        throw new Error('SnapTess shortcuts stayed suspended after a recorded shortcut');
    settings.reset('toggle');
}
{
    // A combination another action already uses would leave this one dead:
    // refuse it, typed or recorded, and name the action that keeps it.
    const toasts = [];
    const addToast = window.add_toast;
    window.add_toast = toast => { toasts.push(toast.title); return addToast.call(window, toast); };
    const studio = shortcutEditor('Open Layout Studio');
    const studioDefault = settings.get_strv('studio')[0];
    studio.entry.text = '<Control><Alt>S'; studio.apply.emit('clicked');
    if (settings.get_strv('studio')[0] !== studioDefault || settings.get_strv('swap')[0] !== '<Control><Alt>s')
        throw new Error('A typed shortcut already used by Swap mode was saved');
    if (!studio.entry.has_css_class('error') || toasts.at(-1) !== 'Already used by Swap mode.')
        throw new Error(`A typed duplicate shortcut was not explained: ${JSON.stringify(toasts)}`);
    const studioRecord = recordButtons.find(button => button.tooltip_text === 'Record open layout studio');
    const studioControllers = studioRecord.observe_controllers();
    const studioRecorder = Array.from({length: studioControllers.get_n_items()}, (_, i) => studioControllers.get_item(i))
        .find(controller => controller instanceof Gtk.EventControllerKey);
    studioRecord.emit('clicked');
    studioRecorder.emit('key-pressed', Gdk.KEY_f, 0, Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.ALT_MASK);
    if (settings.get_strv('studio')[0] !== studioDefault)
        throw new Error('A recorded shortcut already used by Float focused window was saved');
    if (toasts.at(-1) !== 'Already used by Float focused window.')
        throw new Error(`A recorded duplicate shortcut was not explained: ${JSON.stringify(toasts)}`);
    studio.entry.text = studioDefault; studio.apply.emit('clicked');
    if (studio.entry.has_css_class('error')) throw new Error('Re-applying the current shortcut was refused');
    studio.entry.text = '<Control><Alt>k'; studio.apply.emit('clicked');
    if (settings.get_strv('studio')[0] !== '<Control><Alt>k' || studio.entry.has_css_class('error'))
        throw new Error('A free shortcut was refused');
    // A disabled action frees its combination.
    settings.set_strv('swap', []);
    studio.entry.text = '<Control><Alt>s'; studio.apply.emit('clicked');
    if (settings.get_strv('studio')[0] !== '<Control><Alt>s') throw new Error('The shortcut of a disabled action stayed taken');
    for (const key of ['studio', 'swap']) settings.reset(key);
    delete window.add_toast;
}
{
    // The README writes shortcuts as Ctrl+Alt+T: typing that form used to be
    // refused with "Use a valid shortcut with Ctrl, Alt or Super."
    const toasts = [];
    const addToast = window.add_toast;
    window.add_toast = toast => { toasts.push(toast.title); return addToast.call(window, toast); };
    const studio = shortcutEditor('Open Layout Studio');
    for (const [typed, saved] of [['Ctrl+Alt+K', '<Control><Alt>k'], ['super + shift + Left', '<Shift><Super>Left']]) {
        studio.entry.text = typed; studio.entry.emit('activate');
        if (settings.get_strv('studio')[0] !== saved || studio.entry.has_css_class('error') || studio.entry.text !== saved)
            throw new Error(`Typed ${typed} was not saved as ${saved}: ${JSON.stringify([settings.get_strv('studio'), toasts])}`);
    }
    studio.entry.text = 'Ctrl+Alt'; studio.apply.emit('clicked');
    if (settings.get_strv('studio')[0] !== '<Shift><Super>Left' || !studio.entry.has_css_class('error') ||
        !toasts.at(-1)?.includes('Ctrl+Alt+T'))
        throw new Error(`An incomplete shortcut was not explained with the expected form: ${JSON.stringify(toasts)}`);
    settings.reset('studio');
    delete window.add_toast;
}
{
    // The page title names the version that runs and a "Version status" group
    // says when it is not the installed one, or when SnapTess is stopped.
    const readRoot = name => new TextDecoder().decode(root.get_child(name).load_contents(null)[1]);
    const releaseVersion = JSON.parse(readRoot('package.json')).version;
    const {loaderVersionFromSource} = await import('../lib/version-notice.js');
    const loaderVersion = loaderVersionFromSource(readRoot('extension.js'));
    const statusDir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'snaptess']);
    const statusFile = Gio.File.new_for_path(GLib.build_filenamev([statusDir, 'runtime-status.json']));
    let savedStatus = null;
    try { savedStatus = statusFile.load_contents(null)[1]; } catch { /* no status yet */ }
    GLib.mkdir_with_parents(statusDir, 0o700);
    const readPage = status => {
        statusFile.replace_contents(new TextEncoder().encode(JSON.stringify(status)), null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        const other = new Adw.PreferencesWindow();
        try {
            prefs.fillPreferencesWindow(other);
            const found = [];
            const walk = widget => {
                if (widget instanceof Adw.PreferencesPage || widget instanceof Adw.PreferencesGroup) found.push(widget);
                for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) walk(child);
            };
            walk(other);
            return {page: found.find(item => item instanceof Adw.PreferencesPage)?.title,
                notice: found.find(item => item instanceof Adw.PreferencesGroup && item.title === 'Version status')?.description ?? null};
        } finally {
            other.destroy();
        }
    };
    const runningUri = root.get_child('metadata.json').get_uri();
    try {
        // The loader deletes its runtime copy on disable; the status it leaves
        // behind must read as a stopped SnapTess.
        const stopped = readPage({loader_version: loaderVersion, release_version: releaseVersion,
            runtime_uri: root.get_child('missing-runtime-copy.js').get_uri()});
        if (stopped.page !== `SnapTess v${releaseVersion}` || stopped.notice !== 'SnapTess is not running.')
            throw new Error(`A stale runtime status was not reported as stopped: ${JSON.stringify(stopped)}`);
        const current = readPage({loader_version: loaderVersion, release_version: releaseVersion, runtime_uri: runningUri});
        if (current.page !== `SnapTess v${releaseVersion}` || current.notice !== null)
            throw new Error(`The running installed version showed a notice: ${JSON.stringify(current)}`);
        const older = readPage({loader_version: loaderVersion, release_version: '0.2.60', runtime_uri: runningUri});
        if (older.page !== 'SnapTess v0.2.60' ||
            older.notice !== `v${releaseVersion} is installed. Run ./scripts/install.sh or log out and back in to activate it.`)
            throw new Error(`An older running version was not reported: ${JSON.stringify(older)}`);
    } finally {
        if (savedStatus) statusFile.replace_contents(savedStatus, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        else statusFile.delete(null);
    }
}
// Closing Preferences mid-capture gives SnapTess its shortcuts back.
recordButtons[0].emit('clicked');
window.emit('close-request');
if (settings.get_boolean('shortcut-recording'))
    throw new Error('Closing Preferences while recording left SnapTess shortcuts suspended');
window.destroy();
print('SNAPTESS_PREFS_TESTS_PASSED');
