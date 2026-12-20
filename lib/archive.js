import {PRESETS, capacity, validCustomTiles} from './layout.js';

const FORMAT = 'snaptess-layouts';
const VERSION = 1;
const MAX_BYTES = 1024 * 1024;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const appId = value => value === null || (typeof value === 'string' && value.length > 0 && value.length <= 256);
const appList = (value, count) => Array.isArray(value) && value.length <= count && value.every(appId);

export function validSavedLayout(item) {
    return isObject(item) && typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 128 &&
        typeof item.name === 'string' && item.name.trim().length > 0 && item.name.length <= 60 &&
        (PRESETS.some(([id]) => id === item.preset) || item.preset === 'custom') &&
        Number.isInteger(item.slotCount) && item.slotCount >= 1 && item.slotCount <= 30 &&
        (item.preset === 'auto' || item.slotCount <= capacity(item.preset, item.tiles)) &&
        (item.preset !== 'custom' || (validCustomTiles(item.tiles) && item.slotCount === item.tiles.length)) &&
        appList(item.pinned, item.slotCount) &&
        (item.apps === undefined || appList(item.apps, item.slotCount));
}

const MAX_LAYOUTS = 500;
const content = item => JSON.stringify([item.preset, item.slotCount, item.apps ?? null, item.pinned ?? null, item.tiles ?? null]);

// Only the format, the version and the layouts are read: archives written by
// releases up to 0.2.83 also carry per-space profiles, which are tied to the
// displays of the computer that exported them and are no longer imported.
export function parseArchive(text) {
    if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_BYTES)
        throw new Error('The file is too large (maximum 1 MB).');
    let archive;
    try { archive = JSON.parse(text); } catch { throw new Error('The file is not valid JSON.'); }
    if (!isObject(archive) || archive.format !== FORMAT || archive.version !== VERSION || !Array.isArray(archive.layouts))
        throw new Error('This is not a SnapTess layouts file.');
    if (!archive.layouts.length) throw new Error('The file contains no layout.');
    if (archive.layouts.length > MAX_LAYOUTS) throw new Error(`The file contains more than ${MAX_LAYOUTS} layouts.`);
    if (!archive.layouts.every(validSavedLayout)) throw new Error('The file contains an invalid layout.');
    const names = new Set();
    for (const item of archive.layouts) {
        const name = item.name.toLowerCase();
        if (names.has(name)) throw new Error(`The file contains two layouts named “${item.name}”.`);
        names.add(name);
    }
    return {format: FORMAT, version: VERSION, layouts: archive.layouts};
}

// Exports every valid named layout; the runtime already hides invalid ones.
export function makeArchive(layouts) {
    layouts = (Array.isArray(layouts) ? layouts : []).filter(validSavedLayout);
    if (layouts.length > MAX_LAYOUTS) throw new Error(`There are more than ${MAX_LAYOUTS} layouts to export.`);
    return JSON.stringify({format: FORMAT, version: VERSION, layouts}, null, 2) + '\n';
}

// Import replaces every named layout with those of the file, ids and order
// included. deleted and changed name the local layouts the import would lose,
// so Preferences can confirm first; identical means there is nothing to write.
export function replaceArchive(text, currentLayouts, newId) {
    const ids = new Set();
    const layouts = parseArchive(text).layouts.map(item => {
        let id = item.id;
        if (ids.has(id)) { do { id = newId(); } while (ids.has(id)); }
        ids.add(id);
        return id === item.id ? item : {...item, id};
    });
    const current = (Array.isArray(currentLayouts) ? currentLayouts : []).filter(validSavedLayout);
    const incoming = new Map(layouts.map(item => [item.name.toLowerCase(), item]));
    const deleted = [], changed = [];
    for (const item of current) {
        const match = incoming.get(item.name.toLowerCase());
        if (!match) deleted.push(item.name);
        else if (content(match) !== content(item)) changed.push(item.name);
    }
    return {layouts, deleted, changed, identical: JSON.stringify(layouts) === JSON.stringify(currentLayouts)};
}
