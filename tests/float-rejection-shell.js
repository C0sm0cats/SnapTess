import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

export const METRICS = {};
const assert = (condition, message) => { if (!condition) throw new Error(`Float rejection: ${message}`); };
const TESTS = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
// Two windows whose minimum size fits a 5x4 tile but not a 5x5 one. When a 21st
// window turns the grid into 5x5, both refuse their tile and float: centred and
// cascaded, never back on the tile they held, even when that is their original
// geometry (as after a SnapTess reload). Every floating window of a display
// forms one stack: one shared size, a centred 40 px staircase.
export async function run() {
    console.log('SNAPTESS_TEST_STARTED: float-rejection-shell.js');
    await Scripting.sleep(1200);
    Main.overview.hide();
    const entry = Main.extensionManager.lookup('snaptess@c0sm0cats.github.io');
    for (let n = 0; n < 30 && !entry?.stateObj?.runtime; n++) await Scripting.sleep(100);
    const app = entry?.stateObj?.runtime;
    assert(app, 'runtime loaded');
    for (let i = 0; i < 18; i++) await Scripting.createTestWindow({width: 200, height: 120});
    await Scripting.waitTestWindows(); await Scripting.sleep(400);
    const {layout} = await import(`${GLib.filename_to_uri(GLib.path_get_dirname(TESTS), null)}/lib/layout.js`);
    const area = app.area(0), options = app.options(0);
    const big = layout(area, 20, options)[0], small = layout(area, 21, options)[0];
    const minWidth = Math.min(big.width, small.width) - 10;
    const minHeight = Math.round((big.height + small.height) / 2);
    assert(minHeight > small.height && minHeight < big.height, 'the minimum fits a 5x4 tile only');
    for (const name of ['First', 'Second'])
        Gio.Subprocess.new(['gjs', '-m', `${TESTS}/min-size-window.js`, String(minWidth), String(minHeight), name],
            Gio.SubprocessFlags.NONE);
    let constrained = [];
    for (let n = 0; n < 50 && constrained.length < 2; n++) {
        await Scripting.sleep(100);
        constrained = [...app.records.keys()].filter(w => ['First', 'Second'].includes(w.get_title()));
    }
    assert(constrained.length === 2, 'both constrained windows are managed');
    app.setRunning(true); await Scripting.sleep(3000);
    const tiles = new Map(constrained.map(w => { const {x, y} = w.get_frame_rect(); return [w, {x, y}]; }));
    for (const w of constrained) {
        assert(!app.records.get(w).floating, 'a constrained window accepts its 5x4 tile');
        // As after a reload: the geometry saved before tiling is the tile itself.
        app.records.get(w).original = app.snapshot(w);
    }
    await Scripting.createTestWindow({width: 200, height: 120}); await Scripting.waitTestWindows();
    for (let n = 0; n < 120 && !constrained.every(w => app.records.get(w).floating); n++) await Scripting.sleep(100);
    await Scripting.sleep(500);
    assert(constrained.every(w => app.records.get(w).floating), 'both windows float once their 5x5 tile is too small');
    const frames = constrained.map(w => w.get_frame_rect());
    for (const [i, w] of constrained.entries()) {
        const tile = tiles.get(w), frame = frames[i];
        assert(frame.x !== tile.x || frame.y !== tile.y, `window ${i} leaves the tile it held`);
    }
    // The floating windows of a display form one stack: one shared size, a
    // centred staircase of 40 px steps, the last one floated bottom-right.
    const checkStack = (windows, label) => {
        const rects = windows.map(w => w.get_frame_rect());
        const shown = JSON.stringify(rects.map(r => [r.x, r.y, r.width, r.height]));
        assert(rects.every(r => r.width === rects[0].width && r.height === rects[0].height), `${label}: one shared size ${shown}`);
        for (let i = 1; i < rects.length; i++)
            assert(rects[i].x - rects[i - 1].x === 40 && rects[i].y - rects[i - 1].y === 40, `${label}: 40 px steps ${shown}`);
        const last = rects.at(-1), steps = 40 * (rects.length - 1);
        assert(Math.abs(rects[0].x - area.x - (area.width - rects[0].width - steps) / 2) <= 1 &&
            Math.abs(rects[0].y - area.y - (area.height - rects[0].height - steps) / 2) <= 1 &&
            last.x + last.width <= area.x + area.width && last.y + last.height <= area.y + area.height,
            `${label}: the staircase is centred on the work area ${shown}`);
    };
    const byOrder = windows => [...windows].sort((a, b) => app.records.get(a).stackOrder - app.records.get(b).stackOrder);
    checkStack(byOrder(constrained), 'windows that refused their tile');
    // Two windows floated by hand, well apart in time, join the same stack.
    const tiled = app.groups.get(app.key(0)).filter(Boolean).slice(0, 2);
    for (const w of tiled) {
        w.activate(global.get_current_time()); await Scripting.sleep(200);
        app.toggleFloating(); await Scripting.sleep(1500);
        assert(app.records.get(w).floating, 'Float puts the focused window in floating mode');
    }
    const stack = byOrder([...constrained, ...tiled]);
    assert(stack.at(-1) === tiled[1], 'the last window floated is last in the stack');
    checkStack(stack, 'four floating windows');
    // A click on a title bar is a grab without a move: the stack stays as it is.
    const clicked = stack[2], orders = stack.map(w => app.records.get(w).stackOrder);
    app.grabBegin(clicked, Meta.GrabOp.MOVING); app.grabEnd(); await Scripting.sleep(1500);
    assert(JSON.stringify(stack.map(w => app.records.get(w).stackOrder)) === JSON.stringify(orders),
        'a click on a title bar keeps the window in the stack');
    checkStack(stack, 'the stack after a click on a title bar');
    // A window moved by hand leaves the stack where it is; the others close up.
    const moved = stack[1], start = moved.get_frame_rect();
    app.grabBegin(moved, Meta.GrabOp.MOVING);
    moved.move_frame(true, start.x + 100, start.y + 60); await Scripting.sleep(500);
    const {x: movedX, y: movedY} = moved.get_frame_rect(), movedFrame = {x: movedX, y: movedY};
    assert(movedFrame.x !== start.x || movedFrame.y !== start.y, 'the test window moved');
    app.grabEnd(); await Scripting.sleep(1500);
    assert(app.records.get(moved).stackOrder == null, 'a window moved by hand leaves the stack');
    const after = moved.get_frame_rect();
    assert(after.x === movedFrame.x && after.y === movedFrame.y, `SnapTess no longer places a window moved by hand: ${JSON.stringify([movedFrame.x, movedFrame.y, after.x, after.y, after.width, after.height])}`);
    checkStack(stack.filter(w => w !== moved), 'the stack closes up');
    console.log('SNAPTESS_FLOAT_REJECTION_TESTS_PASSED');
}
