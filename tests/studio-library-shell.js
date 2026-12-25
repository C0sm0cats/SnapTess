import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';
export const METRICS = {};
const assert = (ok, message) => { if (!ok) throw new Error(`Studio library: ${message}`); };
const pause = () => Scripting.sleep(300);
export async function run() {
    console.log('SNAPTESS_TEST_STARTED: studio-library-shell.js');
    await Scripting.sleep(1000); Main.overview.hide();
    const entry = Main.extensionManager.lookup('snaptess@c0sm0cats.github.io');
    for (let n = 0; n < 30 && !entry.stateObj?.runtime; n++) await Scripting.sleep(100);
    const app = entry.stateObj.runtime;
    await Scripting.createTestWindow({width: 320, height: 240});
    await Scripting.waitTestWindows(); await pause();
    const w = [...app.records.keys()][0], appId = app.appId(w);
    const preset = app.saveNewLayout('Alpha desk', '2x2', [appId, null, null, null], Array(4).fill(null));
    app.saveNewLayout('Beta desk', 'full', [null], [null]);
    app.openStudio(); await pause();
    const studio = app.studio;
    studio.openNewLayout(); studio.choosePreset('3x3');
    studio.newLayout.selected = 0; studio.assignNewApp(appId);
    studio.nameEntry.set_text('My unfinished creation');
    const history = studio.newUndoStack.length;
    studio.previewSavedId = preset; studio.editSavedLayout(); studio.choosePreset('focus');
    studio.openNewLayout();
    assert(studio.newLayout.preset === '3x3' && studio.newLayout.apps[0] === appId &&
        studio.nameEntry.get_text() === 'My unfinished creation' && studio.newUndoStack.length === history,
        'returning from a saved edit restores creation geometry, assignments, name and undo history');
    studio.previewSavedId = preset; studio.editSavedLayout();
    studio.nameEntry.set_text('Alpha desk'); studio.saveNamedLayout(); studio.openNewLayout();
    assert(studio.newLayout.preset === '3x3' && studio.newLayout.apps[0] === appId,
        'saving an edited template also preserves the independent creation draft');
    studio.showLibrary = true; studio.render();
    const catalog = studio.appCatalogSections;
    catalog.windows.header.emit('clicked', 1);
    assert(catalog.windows.rows.length === 1 && !catalog.installed.rows.length, 'catalog stays lazy');
    catalog.windows.search.set_text('not a matching title');
    await Scripting.createTestWindow({width: 330, height: 250});
    await Scripting.waitTestWindows(); await pause();
    assert(catalog.windows.rows.length === 2 && catalog.windows.search.get_text() === 'not a matching title' &&
        catalog.windows.empty.visible, 'live additions preserve the current search');
    w.delete(global.get_current_time()); await pause();
    assert(!app.records.has(w) && catalog.windows.rows.length === 1, 'closed windows disappear without reopening the picker');
    studio.creatingNew = false; studio.selected = 0;
    const undo = studio.undoStack.length; studio.assignWindow(w);
    assert(studio.undoStack.length === undo, 'a stale window cannot modify a draft');
    studio.showSavedChooser = true; studio.showLibrary = false; studio.render();
    studio.savedSearch.set_text('ALPHA');
    const namedRows = () => studio.savedChooserList.get_children().filter(actor => actor.accessible_name?.startsWith('Preview '));
    assert(namedRows().length === 1 && namedRows()[0].accessible_name === 'Preview Alpha desk', 'Studio filters names case-insensitively');
    studio.savedSearch.set_text('missing-name');
    assert(namedRows().length === 0 && studio.savedChooserList.get_first_child().text === 'No matching layouts.', 'Studio explains an empty search');
    studio.savedSearch.set_text(''); assert(namedRows().length === 2, 'clearing search restores every saved layout');
    // A 5 × 5 grid has tiles too short for the PINNED badge: nothing may leave
    // its tile, and a pin mark stands for the badge.
    const ids = Array.from({length: 25}, (_, i) => `snaptess-dense-${i}.desktop`);
    const dense = app.saveNewLayout('Dense desk', '5x5', ids, [...ids]);
    assert(dense, 'a fully pinned 5 × 5 layout is saved');
    const descendants = actor => actor.get_children().flatMap(child => [child, ...descendants(child)]);
    const checkDense = view => {
        const cards = studio.canvas.get_children().filter(actor => actor.has_style_class_name('snaptess-slot'));
        assert(cards.length === 25, `${view} shows the 25 tiles`);
        for (const card of cards) {
            const [cx, cy] = card.get_transformed_position(), [cw, ch] = card.get_transformed_size();
            const inside = descendants(card);
            assert(ch < 100, `${view} tiles are short enough to need the dense row (${ch})`);
            assert(inside.some(actor => actor.has_style_class_name?.('snaptess-pin-mark')) &&
                !inside.some(actor => actor.has_style_class_name?.('snaptess-pinned-badge')),
                `${view} marks a pinned dense tile with the pin mark`);
            for (const actor of inside) {
                const [x, y] = actor.get_transformed_position(), [width, height] = actor.get_transformed_size();
                assert(x >= cx - 0.5 && y >= cy - 0.5 && x + width <= cx + cw + 0.5 && y + height <= cy + ch + 0.5,
                    `${view} keeps tile content inside its tile`);
            }
        }
    };
    studio.showSavedChooser = false; studio.previewSavedId = dense; studio.render(); await pause();
    checkDense('the saved preview');
    studio.editSavedLayout(); await pause();
    checkDense('the saved layout editor');
    studio.creatingNew = false; studio.editingSavedId = null; studio.previewSavedId = null;
    app.deleteSavedLayout(dense); studio.render();
    studio.dialog.close(); await pause();
    app.openLayoutSwitcher(); await pause();
    const quick = app.layoutSwitcher;
    quick.savedSearch.set_text('beta');
    const visibleRows = () => quick.rows.filter(row => row !== quick.autoRow && row.visible);
    assert(visibleRows().length === 1 && visibleRows()[0]._savedName === 'beta desk' && quick.autoRow.visible,
        'quick search preserves Arrange open windows and filters saved names');
    quick.navigate({get_key_symbol: () => Clutter.KEY_Down}, quick.autoRow);
    assert(global.stage.get_key_focus() === visibleRows()[0], 'keyboard navigation skips filtered-out layouts');
    quick.savedSearch.set_text('missing-name');
    assert(quick.noMatches.visible && !visibleRows().length && quick.autoRow.visible, 'quick search explains no matches');
    quick.savedSearch.set_text(''); assert(visibleRows().length === 2, 'quick search can be cleared');
    quick.dialog.close(); await pause();
    // Apply only opens apps that a tile still waits for: never one whose
    // window is open, nor one whose window the user closed since.
    const launches = [], originalLaunch = app.launchLayoutApps;
    app.launchLayoutApps = (...args) => { launches.push(args); return true; };
    try {
        await Scripting.createTestWindow({width: 300, height: 220});
        await Scripting.createTestWindow({width: 310, height: 230});
        await Scripting.waitTestWindows(); await pause();
        app.setRunning(true); await pause();
        const applyStudio = async change => {
            app.openStudio(); await pause();
            change?.(app.studio); app.studio.apply(); await pause();
        };
        await applyStudio(s => { s.selected = s.draft.length - 1; s.clearTile(); });
        await applyStudio();
        assert(!launches.length, 'Apply never relaunches apps whose windows are open');
        const group = app.groups.get(app.key(Main.layoutManager.primaryIndex));
        const closed = group?.find(win => win && app.records.has(win));
        assert(closed, 'the arrangement holds a window to close');
        closed.delete(global.get_current_time()); await pause();
        await applyStudio();
        assert(!launches.length, 'Apply never reopens an app whose window was closed');
    } finally {
        app.launchLayoutApps = originalLaunch;
        app.setRunning(false); await pause();
    }
    console.log('SNAPTESS_STUDIO_LIBRARY_TESTS_PASSED');
}
