import {paddingOptions} from './lib/appearance.js';
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {layout, autoLayout, capacity, PRESETS} from './lib/layout.js';
import {makeArchive, replaceArchive, validSavedLayout} from './lib/archive.js';
import {appRuleValue, normalizeAppId, validColor, REMOTE_HANDLE_COLOR} from './lib/window-actions.js';
import {versionNotice, loaderVersionFromSource} from './lib/version-notice.js';

function appAliases(id, startupWmClass = null) {
    const aliases = [id];
    if (id.endsWith('.desktop')) aliases.push(id.slice(0, -8));
    if (startupWmClass && !aliases.includes(startupWmClass)) aliases.push(startupWmClass);
    return aliases;
}

function setAppRule(settings, key, ids, enabled) {
    const matching = new Set(ids.map(normalizeAppId));
    const values = settings.get_strv(key).filter(id => !matching.has(normalizeAppId(id)));
    if (enabled) values.push(ids[0]);
    settings.set_strv(key, values);
}

const HANDLE_POSITIONS = [['left', 'Left'], ['right', 'Right'], ['top', 'Top'], ['bottom', 'Bottom']];

// The README writes shortcuts as Ctrl+Alt+T; GTK only parses <Control><Alt>t.
const PLUS_MODIFIERS = {ctrl: 'Control', control: 'Control', alt: 'Alt', super: 'Super', shift: 'Shift'};

function parseShortcut(value) {
    const parsed = Gtk.accelerator_parse(value);
    if (parsed[0] || !value.includes('+')) return [...parsed, value];
    const parts = value.split('+').map(part => part.trim());
    const key = parts.pop();
    const mods = parts.map(part => PLUS_MODIFIERS[part.toLowerCase()]);
    if (!key || !mods.length || mods.some(mod => !mod)) return [...parsed, value];
    const [valid, keyval, modMask] = Gtk.accelerator_parse(mods.map(mod => `<${mod}>`).join('') + key);
    return [valid, keyval, modMask, valid ? Gtk.accelerator_name(keyval, modMask) : value];
}

// Unpacking these dictionaries for every application made the window take
// seconds to open, so each one is read once per settings change.
const appMapCache = new WeakMap();

function appMap(settings, key) {
    let cache = appMapCache.get(settings);
    if (!cache) {
        cache = new Map();
        appMapCache.set(settings, cache);
        settings.connect('changed', (_settings, changed) => cache.delete(changed));
    }
    if (!cache.has(key)) cache.set(key, settings.get_value(key).deepUnpack());
    return {...cache.get(key)};
}

// Replace every alias of an app with one canonical entry, or remove it.
function setAppMapValue(settings, key, ids, value) {
    const matching = new Set(ids.map(normalizeAppId));
    const map = Object.fromEntries(Object.entries(appMap(settings, key))
        .filter(([id]) => !matching.has(normalizeAppId(id))));
    if (value !== null) map[ids[0]] = value;
    settings.set_value(key, new GLib.Variant('a{ss}', map));
}

// Entries still equal to the shipped defaults (remote desktop clients) are not
// listed as saved app IDs when the application is not installed.
function customizedMapIds(settings, key) {
    const defaults = settings.get_default_value(key).deepUnpack();
    return Object.entries(appMap(settings, key)).filter(([id, value]) => defaults[id] !== value).map(([id]) => id);
}

export default class SnapTessPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_title('SnapTess Preferences');
        window.set_default_size(660, 720);
        const [, packageBytes] = this.dir.get_child('package.json').load_contents(null);
        const releaseVersion = JSON.parse(new TextDecoder().decode(packageBytes)).version;
        // package.json is what is installed; runtime-status.json is what runs.
        const readText = file => {
            try { return new TextDecoder().decode(file.load_contents(null)[1]); } catch { return null; }
        };
        let status = null;
        try {
            status = JSON.parse(readText(Gio.File.new_for_path(GLib.build_filenamev([
                GLib.get_user_runtime_dir(), 'snaptess', 'runtime-status.json']))));
        } catch { /* not running */ }
        // The loader deletes the runtime copy on disable: a status left behind
        // (disabled extension, earlier session) does not describe a running SnapTess.
        if (status?.runtime_uri && !Gio.File.new_for_uri(status.runtime_uri).query_exists(null)) status = null;
        const running = versionNotice(releaseVersion,
            loaderVersionFromSource(readText(this.dir.get_child('extension.js'))), status,
            this.dir.get_child('scripts').get_child('install.sh').query_exists(null));
        const page = new Adw.PreferencesPage({title: `SnapTess v${running.version}`, icon_name: 'view-grid-symbolic'});
        window.add(page);
        if (running.notice) page.add(new Adw.PreferencesGroup({title: 'Version status', description: GLib.markup_escape_text(running.notice, -1)}));
        const appearance = new Adw.PreferencesGroup({title: 'Make room', description: 'Fine-tune the space around your windows.'});
        page.add(appearance);
        const addReset = (row, key) => {
            const button = new Gtk.Button({icon_name: 'edit-undo-symbolic', valign: Gtk.Align.CENTER,
                tooltip_text: `Reset ${row.title} to default`});
            button.add_css_class('flat');
            button.connect('clicked', () => settings.reset(key));
            const update = () => { button.sensitive = !settings.get_value(key).equal(settings.get_default_value(key)); };
            const changed = settings.connect(`changed::${key}`, update);
            window.connect('destroy', () => settings.disconnect(changed));
            row.add_prefix(button);
            update();
        };
        const watch = (key, callback) => {
            const id = settings.connect(`changed::${key}`, callback);
            window.connect('destroy', () => settings.disconnect(id));
            callback();
        };
        const addSwitch = (group, key, title, subtitle = '') => {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            addReset(row, key); group.add(row); return row;
        };
        const addSpin = (group, key, title, lower, upper, subtitle = '') => {
            const row = new Adw.SpinRow({title, subtitle,
                adjustment: new Gtk.Adjustment({lower, upper, step_increment: 1, page_increment: 4})});
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            addReset(row, key); group.add(row); return row;
        };
        const addChoice = (group, key, title, choices) => {
            const row = new Adw.ComboRow({title,
                model: Gtk.StringList.new(choices.map(([, label]) => label))});
            watch(key, () => { row.selected = Math.max(0, choices.findIndex(([value]) => value === settings.get_string(key))); });
            row.connect('notify::selected', () => {
                if (choices[row.selected]) settings.set_string(key, choices[row.selected][0]);
            });
            addReset(row, key); group.add(row); return row;
        };
        let commonPaddingRow;
        for (const [key, title] of [['gap', 'Window spacing'], ['padding', 'Screen edge spacing']]) {
            const row = new Adw.SpinRow({title, adjustment: new Gtk.Adjustment({lower: 0, upper: 64, step_increment: 1, page_increment: 4})});
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT); addReset(row, key); appearance.add(row);
            if (key === 'padding') commonPaddingRow = row;
        }
        addSwitch(appearance, 'independent-padding', 'Separate screen edges',
            'Set a different margin on each side');
        const edgeRows = ['top', 'right', 'bottom', 'left'].map(edge =>
            addSpin(appearance, `padding-${edge}`, `${edge[0].toUpperCase()}${edge.slice(1)} edge spacing`, 0, 64));
        watch('independent-padding', () => {
            const enabled = settings.get_boolean('independent-padding');
            if (enabled) for (const edge of ['top', 'right', 'bottom', 'left']) {
                if (settings.get_user_value(`padding-${edge}`) === null)
                    settings.set_int(`padding-${edge}`, settings.get_int('padding'));
            }
            edgeRows.forEach(row => { row.visible = enabled; });
            // The common margin is retained when switching back.
            commonPaddingRow.sensitive = !enabled;
        });
        const ratio = new Adw.SpinRow({title: 'Focus layout: large tile width', subtitle: 'Percentage of the available width reserved for the left tile', digits: 0,
            adjustment: new Gtk.Adjustment({lower: 25, upper: 75, step_increment: 5, page_increment: 5}),
            value: Math.round(settings.get_double('master-ratio') * 100)});
        ratio.connect('notify::value', () => settings.set_double('master-ratio', ratio.value / 100));
        const ratioChanged = settings.connect('changed::master-ratio', () => {
            const value = Math.round(settings.get_double('master-ratio') * 100);
            if (Math.abs(ratio.value - value) > 0.01) ratio.value = value;
        });
        window.connect('destroy', () => settings.disconnect(ratioChanged));
        addReset(ratio, 'master-ratio');
        appearance.add(ratio);
        const previewRow = new Adw.ActionRow({title: 'Current space preview'});
        const preview = new Gtk.DrawingArea({valign: Gtk.Align.CENTER});
        preview.set_content_width(220);
        preview.set_content_height(116);
        preview.set_tooltip_text('Live layout of the active workspace, display and SnapTess space');
        const currentPreview = () => {
            try { return JSON.parse(settings.get_string('preview-state')); } catch { return {}; }
        };
        const updatePreview = () => {
            const state = currentPreview();
            const preset = state.preset === 'auto' || capacity(state.preset, state.tiles) < state.count
                ? autoLayout(state.count) : state.preset;
            ratio.visible = !!state.running && state.count > 0 && preset === 'master';
            if (state.running) {
                const name = state.count ? PRESETS.find(([id]) => id === preset)?.[1] ?? (preset === 'custom' ? 'Custom' : preset) : 'No tiled windows';
                previewRow.subtitle = `Workspace ${state.workspace + 1} · Display ${state.monitor + 1} · Space ${state.space + 1} · ${name}`;
            } else previewRow.subtitle = 'Start arranging windows to see the current layout';
            preview.queue_draw();
        };
        preview.set_draw_func((_area, cr, width, height) => {
            const dark = Adw.StyleManager.get_default().dark;
            cr.setSourceRGBA(...(dark ? [0.12, 0.16, 0.19, 1] : [0.90, 0.93, 0.95, 1]));
            cr.rectangle(0, 0, width, height); cr.fill();
            const state = currentPreview();
            if (!state.running || !state.count || !state.width || !state.height) return;
            const factor = Math.min(width / state.width, height / state.height);
            const scaledWidth = state.width * factor, scaledHeight = state.height * factor;
            const x = Math.round((width - scaledWidth) / 2), y = Math.round((height - scaledHeight) / 2);
            const rects = layout({x, y, width: scaledWidth, height: scaledHeight}, state.count, {
                preset: state.preset, tiles: state.tiles, gap: settings.get_int('gap') * factor,
                padding: paddingOptions(settings, factor),
                ratio: settings.get_double('master-ratio')});
            rects.forEach((rect, index) => {
                const occupied = state.occupied?.includes(index);
                const focused = index === state.focused;
                cr.setSourceRGBA(...(dark
                    ? focused ? [0.29, 0.51, 0.75, 1] : occupied ? [0.37, 0.43, 0.48, 1] : [0.23, 0.27, 0.30, 1]
                    : focused ? [0.26, 0.48, 0.70, 1] : occupied ? [0.68, 0.75, 0.80, 1] : [0.79, 0.83, 0.86, 1]));
                cr.rectangle(rect.x, rect.y, rect.width, rect.height); cr.fill();
            });
        });
        previewRow.add_suffix(preview);
        appearance.add(previewRow);
        const previewChanged = settings.connect('changed', (_s, key) => {
            if (key === 'preview-state') updatePreview();
            else if ((['gap', 'padding', 'independent-padding', 'master-ratio'].includes(key) || key.startsWith('padding-'))) preview.queue_draw();
        });
        updatePreview();
        const styleManager = Adw.StyleManager.get_default();
        const themeChanged = styleManager.connect('notify::dark', () => preview.queue_draw());
        window.connect('destroy', () => {
            settings.disconnect(previewChanged);
            styleManager.disconnect(themeChanged);
        });
        const behavior = new Adw.PreferencesGroup({title: 'Keep your flow'}); page.add(behavior);
        for (const [key, title] of [['active-border', 'Highlight the focused window'], ['animations', 'Animate placement guides'],
            ['compact-minimize', 'Close gaps when minimizing'], ['compact-close', 'Close gaps when closing']]) {
            const row = new Adw.SwitchRow({title});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            addReset(row, key);
            behavior.add(row);
        }
        const focusGroup = new Adw.PreferencesGroup({title: 'Focus outline',
            description: 'Customize the outline around the focused tiled window.'});
        page.add(focusGroup);
        addSwitch(focusGroup, 'border-custom-color', 'Custom focus color', 'Off: follow the GNOME accent color');
        const colorRow = new Adw.ActionRow({title: 'Focus color'});
        const picker = new Gtk.ColorDialogButton({valign: Gtk.Align.CENTER,
            dialog: new Gtk.ColorDialog({with_alpha: false})});
        let syncingColor = false;
        watch('border-color', () => {
            const rgba = new Gdk.RGBA();
            if (!rgba.parse(settings.get_string('border-color'))) rgba.parse('#3584e4');
            syncingColor = true; picker.rgba = rgba; syncingColor = false;
        });
        picker.connect('notify::rgba', () => {
            if (syncingColor) return;
            const rgba = picker.rgba;
            const hex = [rgba.red, rgba.green, rgba.blue].map(value =>
                Math.round(value * 255).toString(16).padStart(2, '0')).join('');
            settings.set_string('border-color', `#${hex}`);
        });
        colorRow.add_suffix(picker); addReset(colorRow, 'border-color'); focusGroup.add(colorRow);
        watch('border-custom-color', () => { colorRow.sensitive = settings.get_boolean('border-custom-color'); });
        addSpin(focusGroup, 'border-width', 'Outline thickness', 1, 6, 'Pixels');
        addChoice(focusGroup, 'border-style', 'Outline style', [['outline', 'Outline'], ['halo', 'Subtle halo']]);
        watch('active-border', () => { focusGroup.sensitive = settings.get_boolean('active-border'); });
        const animationGroup = new Adw.PreferencesGroup({title: 'Animations',
            description: 'Adjust guides, focus effects and space transitions. Window placement stays immediate.'});
        page.add(animationGroup);
        addChoice(animationGroup, 'animation-speed', 'Animation speed',
            [['fast', 'Fast'], ['normal', 'Normal'], ['slow', 'Slow'], ['custom', 'Custom']]);
        const durationRow = addSpin(animationGroup, 'animation-duration', 'Animation duration', 40, 500,
            'Base duration in milliseconds; longer transitions scale proportionally');
        watch('animation-speed', () => { durationRow.visible = settings.get_string('animation-speed') === 'custom'; });
        addChoice(animationGroup, 'animation-curve', 'Animation curve',
            [['ease-out', 'Ease out'], ['linear', 'Linear'], ['ease-in-out', 'Ease in and out'], ['spring', 'Spring']]);
        watch('animations', () => { animationGroup.sensitive = settings.get_boolean('animations'); });
        const archiveGroup = new Adw.PreferencesGroup({title: 'Back up and share',
            description: 'Export your named layouts to a JSON file. Importing a file replaces all your named layouts with the ones it contains.'});
        page.add(archiveGroup);
        const archiveAction = (title, subtitle, buttonLabel, callback) => {
            const row = new Adw.ActionRow({title, subtitle});
            const action = new Gtk.Button({label: buttonLabel, valign: Gtk.Align.CENTER});
            action.connect('clicked', callback);
            row.add_suffix(action);
            row.activatable_widget = action;
            archiveGroup.add(row);
        };
        const cancelled = error => error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED) ||
            error.matches?.(Gtk.dialog_error_quark(), Gtk.DialogError.DISMISSED);
        const toast = title => window.add_toast(new Adw.Toast({title}));
        const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
        const readLayouts = () => {
            try {
                const layouts = JSON.parse(settings.get_string('saved-layouts'));
                return Array.isArray(layouts) ? layouts : [];
            } catch { return []; }
        };
        const nameList = names => {
            const quoted = names.slice(0, 10).map(name => `“${name}”`);
            if (names.length > 10) return `${quoted.join(', ')} and ${names.length - 10} more`;
            return quoted.length > 1 ? `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}` : quoted[0];
        };
        archiveAction('Export layouts', 'Save every named layout to a JSON file', 'Export…', () => {
            // The list is read again once the file is chosen: Layout Studio can
            // save while the file chooser is open.
            const archive = () => {
                const text = makeArchive(readLayouts());
                return {text, count: JSON.parse(text).layouts.length};
            };
            try {
                if (!archive().count) { toast('There is no named layout to export. Save one in Layout Studio first.'); return; }
            } catch (error) { toast(`Export failed. ${error.message || error}`); return; }
            const chooser = new Gtk.FileDialog({title: 'Export SnapTess layouts',
                initial_name: 'snaptess-layouts.json'});
            chooser.save(window, null, (_chooser, result) => {
                try {
                    const file = chooser.save_finish(result);
                    const {text, count} = archive();
                    if (!count) { toast('There is no named layout to export. Save one in Layout Studio first.'); return; }
                    file.replace_contents(new TextEncoder().encode(text), null, false, Gio.FileCreateFlags.NONE, null);
                    toast(`Exported ${plural(count, 'layout')}`);
                } catch (error) {
                    if (!cancelled(error)) toast(`Export failed. ${error.message || error}`);
                }
            });
        });
        archiveAction('Import layouts', 'Replace all your named layouts with those of a file', 'Import…', () => {
            const chooser = new Gtk.FileDialog({title: 'Import SnapTess layouts'});
            const filter = new Gtk.FileFilter();
            filter.set_name('JSON files'); filter.add_pattern('*.json');
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter); chooser.set_filters(filters);
            chooser.open(window, null, (_chooser, result) => {
                let replaced, before;
                try {
                    const file = chooser.open_finish(result);
                    const size = file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
                    if (size > 1024 * 1024) throw new Error('The file is too large (maximum 1 MB).');
                    const [, bytes] = file.load_contents(null);
                    let text;
                    try { text = new TextDecoder('utf-8', {fatal: true}).decode(bytes); } catch { throw new Error('The file is not valid JSON.'); }
                    before = settings.get_string('saved-layouts');
                    replaced = replaceArchive(text, readLayouts(), () => GLib.uuid_string_random());
                } catch (error) {
                    if (!cancelled(error)) toast(`Import failed, nothing was changed. ${error.message || error}`);
                    return;
                }
                if (replaced.identical) { toast('Nothing to import: your layouts already match this file'); return; }
                const apply = () => {
                    // Layout Studio can save while the confirmation is open.
                    if (settings.get_string('saved-layouts') !== before) {
                        toast('Your layouts changed while the confirmation was open. Nothing was imported.');
                        return;
                    }
                    settings.set_string('saved-layouts', JSON.stringify(replaced.layouts));
                    toast(`Imported ${plural(replaced.layouts.length, 'layout')}`);
                };
                if (!replaced.deleted.length && !replaced.changed.length) { apply(); return; }
                const current = readLayouts().filter(item => validSavedLayout(item)).length;
                const incoming = replaced.layouts.length;
                const lines = [`${current === 1 ? 'Your layout' : `Your ${current} layouts`} will be replaced with ` +
                    `${incoming === 1 ? 'the layout' : `the ${incoming}`} from this file.`];
                if (replaced.deleted.length) lines.push(`Deleted: ${nameList(replaced.deleted)}`);
                if (replaced.changed.length) lines.push(`Changed: ${nameList(replaced.changed)}`);
                lines.push('This cannot be undone. Export your layouts first if you want to keep them.');
                const confirm = new Adw.AlertDialog({heading: 'Replace your layouts?', body: lines.join('\n\n')});
                confirm.add_response('cancel', 'Cancel');
                confirm.add_response('replace', 'Replace');
                confirm.set_response_appearance('replace', Adw.ResponseAppearance.DESTRUCTIVE);
                confirm.default_response = 'cancel';
                confirm.close_response = 'cancel';
                confirm.connect('response', (_dialog, response) => { if (response === 'replace') apply(); });
                confirm.present(window);
            });
        });
        const applications = new Adw.PreferencesPage({title: 'Applications', icon_name: 'application-x-executable-symbolic'});
        window.add(applications);
        const appGroup = new Adw.PreferencesGroup({title: 'Application rules',
            description: 'Search an application, then choose how SnapTess handles its windows.'});
        applications.add(appGroup);
        const search = new Adw.EntryRow({title: 'Search applications'});
        appGroup.add(search);
        const configuredGroup = new Adw.PreferencesGroup({title: 'Configured applications',
            description: 'Applications with at least one SnapTess rule enabled.'});
        const availableGroup = new Adw.PreferencesGroup({title: 'Other applications'});
        applications.add(configuredGroup);
        applications.add(availableGroup);
        // The runtime matches rules case-insensitively, without .desktop: so does the page.
        const hasAppRule = (key, ids) => {
            const matching = new Set(ids.map(normalizeAppId));
            return settings.get_strv(key).some(id => matching.has(normalizeAppId(id)));
        };
        const isConfigured = ids => hasAppRule('excluded-apps', ids) || hasAppRule('scaled-apps', ids) ||
            (appRuleValue(appMap(settings, 'window-action-positions'), ids) ?? 'left') !== 'left' ||
            appRuleValue(appMap(settings, 'window-action-colors'), ids) !== null;
        const selected = new Set([...settings.get_strv('excluded-apps'), ...settings.get_strv('scaled-apps'),
            ...customizedMapIds(settings, 'window-action-positions'), ...customizedMapIds(settings, 'window-action-colors')]);
        const selectedKeys = new Set([...selected].map(normalizeAppId));
        const appInfos = Gio.AppInfo.get_all().filter(info => {
            const id = info.get_id();
            return id && (info.should_show() ||
                appAliases(id, info.get_startup_wm_class?.()).some(alias => selectedKeys.has(normalizeAppId(alias))));
        });
        // Rank each application once: the comparator runs n log n times.
        const chosen = new Map(appInfos.map(info =>
            [info, isConfigured(appAliases(info.get_id(), info.get_startup_wm_class?.()))]));
        appInfos.sort((a, b) =>
            Number(chosen.get(b)) - Number(chosen.get(a)) || a.get_display_name().localeCompare(b.get_display_name()));
        const listed = new Set();
        const searchable = [];
        const refreshGroups = () => {
            const configuredCount = searchable.filter(item => item.configured).length;
            configuredGroup.title = `Configured applications · ${configuredCount}`;
            availableGroup.title = `Other applications · ${searchable.length - configuredCount}`;
            configuredGroup.visible = searchable.some(item => item.group === configuredGroup && item.row.visible);
            availableGroup.visible = searchable.some(item => item.group === availableGroup && item.row.visible);
        };
        // Rows of each group in display order: installed apps by name, then saved app IDs.
        const members = new Map([[configuredGroup, []], [availableGroup, []]]);
        const sortsBefore = (a, b) => Number(a.custom) - Number(b.custom) || a.name.localeCompare(b.name);
        const append = (item, group) => {
            members.get(group).push(item);
            group.add(item.row);
            item.group = group;
        };
        const unplace = item => {
            const list = members.get(item.group);
            list.splice(list.indexOf(item), 1);
            item.group.remove(item.row);
            item.group = null;
        };
        // Preferences groups only append: re-add the rows that follow the new one.
        const place = (item, group) => {
            const list = members.get(group);
            const index = list.findIndex(other => sortsBefore(item, other) < 0);
            const after = index < 0 ? [] : list.splice(index);
            for (const other of after) group.remove(other.row);
            append(item, group);
            for (const other of after) append(other, group);
        };
        const holdsFocus = row => {
            const focus = window.get_focus();
            return !!focus && (focus === row || focus.is_ancestor(row));
        };
        // Move a row whose rule changed to its group, keeping keyboard focus on it.
        const settle = item => {
            const target = item.configured ? configuredGroup : availableGroup;
            if (!item.group || item.group === target || item.moving) return;
            const focused = holdsFocus(item.row);
            item.moving = true;
            try {
                unplace(item);
                place(item, target);
            } finally {
                item.moving = false;
            }
            if (focused) item.row.grab_focus();
            refreshGroups();
        };
        const addApp = (id, name, icon = null, custom = false, startupWmClass = null) => {
            const ids = custom ? [id] : appAliases(id, startupWmClass);
            ids.forEach(alias => listed.add(normalizeAppId(alias)));
            const row = new Adw.ExpanderRow({title: name, subtitle: custom ? `${id} · Saved app ID` : id});
            if (icon) row.add_prefix(new Gtk.Image({gicon: icon, pixel_size: 32}));
            let item, clearing = false;
            const toggles = [];
            const removeButton = new Gtk.Button({icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER,
                tooltip_text: `Remove ${name} configuration`});
            removeButton.add_css_class('flat');
            row.add_suffix(removeButton);
            // While the row is open or holds the keyboard focus, the counts
            // follow at once but the row stays put; it moves once collapsed,
            // left, or when the search changes.
            const ruleChanged = () => {
                if (clearing) return;
                item.configured = isConfigured(ids);
                removeButton.visible = item.configured;
                if (!row.expanded && !holdsFocus(row)) settle(item);
                refreshGroups();
            };
            row.connect('notify::expanded', () => { if (!row.expanded) settle(item); });
            const focusController = new Gtk.EventControllerFocus();
            focusController.connect('leave', () => { if (!row.expanded) settle(item); });
            row.add_controller(focusController);
            for (const [key, title, subtitle] of [
                ['excluded-apps', 'Always floating', 'Keep its windows outside the tiled grid'],
                ['scaled-apps', 'Allow scale-to-fit', 'Fit constrained windows; XWayland clicks may be offset'],
            ]) {
                const toggle = new Adw.SwitchRow({title, subtitle});
                toggle.active = hasAppRule(key, ids);
                toggle.connect('notify::active', () => {
                    if (clearing) return;
                    setAppRule(settings, key, ids, toggle.active);
                    ruleChanged();
                });
                toggles.push([key, toggle]);
                row.add_row(toggle);
            }
            const position = new Adw.ComboRow({title: 'Handle position',
                subtitle: 'Edge of the window where its action handle appears',
                model: Gtk.StringList.new(HANDLE_POSITIONS.map(([, label]) => label))});
            position.selected = Math.max(0, HANDLE_POSITIONS.findIndex(([value]) =>
                value === appRuleValue(appMap(settings, 'window-action-positions'), ids)));
            position.connect('notify::selected', () => {
                if (clearing) return;
                const value = HANDLE_POSITIONS[position.selected]?.[0] ?? 'left';
                setAppMapValue(settings, 'window-action-positions', ids, value === 'left' ? null : value);
                ruleChanged();
            });
            row.add_row(position);
            const savedColor = validColor(appRuleValue(appMap(settings, 'window-action-colors'), ids));
            const colorRow = new Adw.ActionRow({title: 'Custom handle color',
                subtitle: 'Off: default handle style'});
            const colorSwitch = new Gtk.Switch({valign: Gtk.Align.CENTER, active: savedColor !== null});
            const colorPicker = new Gtk.ColorDialogButton({valign: Gtk.Align.CENTER,
                dialog: new Gtk.ColorDialog({with_alpha: false}), sensitive: savedColor !== null});
            const rgba = new Gdk.RGBA(); rgba.parse(savedColor ?? REMOTE_HANDLE_COLOR); colorPicker.rgba = rgba;
            const pickedColor = () => `#${[colorPicker.rgba.red, colorPicker.rgba.green, colorPicker.rgba.blue]
                .map(value => Math.round(value * 255).toString(16).padStart(2, '0')).join('')}`;
            const saveColor = () => {
                if (clearing) return;
                colorPicker.sensitive = colorSwitch.active;
                setAppMapValue(settings, 'window-action-colors', ids, colorSwitch.active ? pickedColor() : null);
                ruleChanged();
            };
            colorSwitch.connect('notify::active', saveColor);
            colorPicker.connect('notify::rgba', () => { if (colorSwitch.active) saveColor(); });
            colorRow.add_suffix(colorPicker); colorRow.add_suffix(colorSwitch);
            colorRow.activatable_widget = colorSwitch;
            row.add_row(colorRow);
            item = {row, name, custom, text: `${name} ${id}`.toLocaleLowerCase(), configured: isConfigured(ids)};
            removeButton.visible = item.configured;
            // Clear every rule of this app under all its identifiers, including
            // shipped defaults and rules copied from another computer.
            const matching = new Set(ids.map(normalizeAppId));
            const matches = value => matching.has(normalizeAppId(value));
            const syncControls = () => {
                clearing = true;
                for (const [key, toggle] of toggles) toggle.active = settings.get_strv(key).some(matches);
                position.selected = Math.max(0, HANDLE_POSITIONS.findIndex(([value]) =>
                    value === appRuleValue(appMap(settings, 'window-action-positions'), ids)));
                const color = validColor(appRuleValue(appMap(settings, 'window-action-colors'), ids));
                if (color) { const restored = new Gdk.RGBA(); restored.parse(color); colorPicker.rgba = restored; }
                colorSwitch.active = color !== null; colorPicker.sensitive = color !== null;
                clearing = false;
            };
            removeButton.connect('clicked', () => {
                const removed = {};
                for (const key of ['excluded-apps', 'scaled-apps']) {
                    const values = settings.get_strv(key);
                    removed[key] = values.filter(matches);
                    settings.set_strv(key, values.filter(value => !matches(value)));
                }
                for (const key of ['window-action-positions', 'window-action-colors']) {
                    removed[key] = Object.entries(appMap(settings, key)).filter(([alias]) => matches(alias));
                    setAppMapValue(settings, key, ids, null);
                }
                syncControls();
                const toast = new Adw.Toast({title: `Removed ${name} configuration`, button_label: 'Undo', timeout: 5});
                // Undo restores exactly the removed entries; other apps keep any later edits.
                toast.connect('button-clicked', () => {
                    for (const key of ['excluded-apps', 'scaled-apps']) {
                        const values = settings.get_strv(key);
                        settings.set_strv(key, [...values, ...removed[key].filter(value => !values.includes(value))]);
                    }
                    for (const key of ['window-action-positions', 'window-action-colors'])
                        settings.set_value(key, new GLib.Variant('a{ss}',
                            {...appMap(settings, key), ...Object.fromEntries(removed[key])}));
                    syncControls();
                    if (custom && !searchable.includes(item)) {
                        item.configured = true;
                        place(item, configuredGroup);
                        searchable.push(item);
                    }
                    ruleChanged();
                });
                item.toast = toast;
                window.add_toast(toast);
                if (custom) {
                    item.configured = false;
                    unplace(item);
                    searchable.splice(searchable.indexOf(item), 1);
                    refreshGroups();
                    return;
                }
                ruleChanged();
            });
            append(item, item.configured ? configuredGroup : availableGroup);
            searchable.push(item);
        };
        for (const info of appInfos) addApp(info.get_id(), info.get_display_name(), info.get_icon(),
            false, info.get_startup_wm_class?.());
        for (const id of [...selected].sort((a, b) => a.localeCompare(b))) if (!listed.has(normalizeAppId(id))) {
            listed.add(normalizeAppId(id));
            addApp(id, id, null, true);
        }
        const noResults = new Adw.ActionRow({title: 'No matching applications', visible: searchable.length === 0});
        appGroup.add(noResults);
        refreshGroups();
        search.connect('notify::text', () => {
            for (const item of searchable) settle(item);
            const query = search.text.trim().toLocaleLowerCase();
            let matches = 0;
            for (const item of searchable) {
                item.row.visible = !query || item.text.includes(query);
                if (item.row.visible) matches++;
            }
            noResults.visible = matches === 0;
            refreshGroups();
        });
        const shortcuts = new Adw.PreferencesGroup({title: 'Keyboard shortcuts',
            description: 'Record a combination or use the pencil to edit it. Clear it to disable.'});
        page.add(shortcuts);
        const shortcutActions = [['toggle', 'Start or stop tiling'], ['retile', 'Arrange again'], ['studio', 'Open Layout Studio'],
            ['layout-switcher', 'Change layout'],
            ['floating', 'Float focused window'], ['swap', 'Swap mode'], ['undo', 'Undo'], ['redo', 'Redo'],
            ['focus-left', 'Focus window to the left'], ['focus-right', 'Focus window to the right'],
            ['focus-up', 'Focus window above'], ['focus-down', 'Focus window below'],
            ['space-1', 'Monitor space 1'], ['space-2', 'Monitor space 2'], ['space-3', 'Monitor space 3']];
        // Two actions on one combination leave one of them dead: name the
        // action that already holds it. GNOME's own shortcuts are not checked.
        const sameShortcut = (keyval, mods, accelerator) => {
            const [valid, otherKeyval, otherMods] = Gtk.accelerator_parse(accelerator);
            const mask = Gtk.accelerator_get_default_mod_mask();
            return valid && Gdk.keyval_to_lower(otherKeyval) === Gdk.keyval_to_lower(keyval) &&
                (otherMods & mask) === (mods & mask);
        };
        const setShortcutRecording = value => {
            settings.set_boolean('shortcut-recording', value);
            Gio.Settings.sync();
        };
        const shortcutOwner = (key, keyval, mods) => shortcutActions.find(([otherKey]) => otherKey !== key &&
            settings.get_strv(otherKey).some(accelerator => sameShortcut(keyval, mods, accelerator)))?.[1];
        // In a narrow window (SnapTess may tile Preferences into a ~360 px
        // tile) the key caps leave the action name too little room and it
        // breaks mid-word: show the combination as the row subtitle instead.
        const narrowShortcuts = new Adw.Breakpoint({condition: Adw.BreakpointCondition.parse('max-width: 480sp')});
        const shortcutLayouts = [];
        let narrow = false;
        const setNarrow = value => { narrow = value; for (const update of shortcutLayouts) update(); };
        narrowShortcuts.connect('apply', () => setNarrow(true));
        narrowShortcuts.connect('unapply', () => setNarrow(false));
        window.add_breakpoint(narrowShortcuts);
        const shortcutText = accelerator => {
            const [valid, keyval, mods] = Gtk.accelerator_parse(accelerator);
            return accelerator && valid ? Gtk.accelerator_get_label(keyval, mods) : 'Off';
        };
        for (const [key, title] of shortcutActions) {
            const row = new Adw.ActionRow({title});
            const shortcutLabel = new Gtk.ShortcutLabel({accelerator: settings.get_strv(key)[0] ?? '', disabled_text: 'Off',
                valign: Gtk.Align.CENTER});
            row.add_suffix(shortcutLabel);
            const updateLayout = () => {
                shortcutLabel.visible = !narrow;
                row.subtitle = narrow ? GLib.markup_escape_text(shortcutText(shortcutLabel.accelerator), -1) : '';
            };
            shortcutLayouts.push(updateLayout);
            shortcutLabel.connect('notify::accelerator', updateLayout);
            const entry = new Gtk.Entry({text: shortcutLabel.accelerator, width_chars: 28,
                placeholder_text: 'Ctrl+Alt+T · empty disables', hexpand: true});
            const applyButton = new Gtk.Button({icon_name: 'object-select-symbolic', tooltip_text: 'Apply shortcut'});
            const editor = new Gtk.Box({spacing: 6, margin_top: 12, margin_bottom: 12, margin_start: 12, margin_end: 12});
            editor.append(entry); editor.append(applyButton);
            const popover = new Gtk.Popover({child: editor});
            const editButton = new Gtk.MenuButton({icon_name: 'document-edit-symbolic',
                valign: Gtk.Align.CENTER, tooltip_text: `Edit ${title.toLowerCase()}`, popover});
            row.add_suffix(editButton);
            const recordButton = new Gtk.Button({icon_name: 'media-record-symbolic',
                valign: Gtk.Align.CENTER, tooltip_text: `Record ${title.toLowerCase()}`});
            row.add_suffix(recordButton);
            const applyShortcut = value => {
                const [valid, keyval, mods, parsedValue] = parseShortcut(value.trim());
                value = parsedValue;
                if (value && (!valid || !Gtk.accelerator_valid(keyval, mods) || !(mods &
                    (Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.ALT_MASK | Gdk.ModifierType.SUPER_MASK)))) {
                    entry.add_css_class('error'); window.add_toast(new Adw.Toast({title: 'Use a shortcut with Ctrl, Alt or Super, like Ctrl+Alt+T.'})); return false;
                }
                const owner = value && shortcutOwner(key, keyval, mods);
                if (owner) {
                    entry.add_css_class('error'); window.add_toast(new Adw.Toast({title: `Already used by ${owner}.`})); return false;
                }
                entry.remove_css_class('error'); settings.set_strv(key, value ? [value] : []);
                shortcutLabel.accelerator = value;
                entry.text = value;
                return true;
            };
            const applyEdit = () => { if (applyShortcut(entry.text)) popover.popdown(); };
            entry.connect('activate', applyEdit);
            applyButton.connect('clicked', applyEdit);
            const changed = settings.connect(`changed::${key}`, () => {
                shortcutLabel.accelerator = settings.get_strv(key)[0] ?? '';
            });
            window.connect('destroy', () => settings.disconnect(changed));
            // While recording, SnapTess suspends its own shortcuts so the
            // combination reaches the recorder instead of running its action.
            let recording = false;
            const recordTooltip = recordButton.tooltip_text;
            const finishRecording = () => {
                if (recording) setShortcutRecording(false);
                recording = false;
                recordButton.icon_name = 'media-record-symbolic';
                recordButton.tooltip_text = recordTooltip;
            };
            window.connect('close-request', () => { finishRecording(); return false; });
            window.connect('destroy', finishRecording);
            popover.connect('notify::visible', () => {
                if (!popover.visible) return;
                finishRecording();
                entry.text = settings.get_strv(key)[0] ?? '';
                entry.remove_css_class('error');
                entry.grab_focus();
            });
            recordButton.connect('clicked', () => {
                if (recording) { finishRecording(); return; }
                recordButton.grab_focus();
                recording = true;
                setShortcutRecording(true);
                recordButton.icon_name = 'media-playback-stop-symbolic';
                recordButton.tooltip_text = 'Stop recording';
                window.add_toast(new Adw.Toast({title: 'Press a shortcut · Esc cancels · Backspace disables'}));
            });
            const focusController = new Gtk.EventControllerFocus();
            focusController.connect('leave', finishRecording);
            recordButton.add_controller(focusController);
            const controller = new Gtk.EventControllerKey();
            controller.connect('key-pressed', (_controller, keyval, _keycode, state) => {
                if (!recording) return false;
                if (keyval === Gdk.KEY_Tab || keyval === Gdk.KEY_ISO_Left_Tab) return false;
                if (keyval === Gdk.KEY_Escape) { finishRecording(); return true; }
                if (keyval === Gdk.KEY_BackSpace || keyval === Gdk.KEY_Delete) {
                    applyShortcut(''); finishRecording(); return true;
                }
                const mods = state & (Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.ALT_MASK |
                    Gdk.ModifierType.SUPER_MASK | Gdk.ModifierType.SHIFT_MASK);
                if (!Gtk.accelerator_valid(keyval, mods) || !(mods &
                    (Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.ALT_MASK | Gdk.ModifierType.SUPER_MASK)))
                    return true;
                applyShortcut(Gtk.accelerator_name(keyval, mods));
                finishRecording(); return true;
            });
            recordButton.add_controller(controller);
            shortcuts.add(row);
        }
        const info = new Adw.PreferencesGroup({title: 'Three spaces, per display',
            description: 'SnapTess parks inactive-space windows by minimizing them. Stopping restores your windows. GNOME workspaces remain separate. Configure other tilers to avoid competing shortcuts and placements.'});
        page.add(info);
    }
}
