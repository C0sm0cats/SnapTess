import test from 'node:test';
import assert from 'node:assert/strict';
import {makeArchive, parseArchive, replaceArchive, validSavedLayout} from '../lib/archive.js';

const layout = {id: 'pair', name: 'Pair', preset: 'split', slotCount: 2,
    apps: ['editor.desktop', 'browser.desktop'], pinned: [null, 'browser.desktop']};
const tiles = [{x: 0, y: 0, width: .6, height: 1}, {x: .6, y: 0, width: .4, height: 1}];
const custom = {id: 'joplin', name: 'Joplin', preset: 'custom', slotCount: 2, tiles, pinned: [null, null]};
const legacy = (layouts, profiles) => JSON.stringify({format: 'snaptess-layouts', version: 1, layouts, profiles});
const unused = () => assert.fail('no new id expected');

test('an export holds every valid named layout and no profiles', () => {
    const text = makeArchive([layout, custom, {...layout, id: 'bad', name: 'Bad', slotCount: 3}]);
    const archive = JSON.parse(text);
    assert.deepEqual(Object.keys(archive), ['format', 'version', 'layouts']);
    assert.deepEqual(archive.layouts, [layout, custom], 'an invalid local layout is left out');
    assert.deepEqual(parseArchive(text).layouts, [layout, custom]);
    assert.equal(JSON.parse(makeArchive([])).layouts.length, 0);
    assert.equal(JSON.parse(makeArchive('broken')).layouts.length, 0);
});

test('archives from earlier releases import their layouts whatever their profiles hold', () => {
    for (const profiles of [{'0:DP-3:0': {preset: 'auto', apps: [], slotCount: 20}}, {'0:DP-3:0': {preset: 'bogus'}}, 'x', null, undefined])
        assert.deepEqual(replaceArchive(legacy([layout], profiles), [], unused).layouts, [layout]);
    const withoutOptional = {...layout};
    delete withoutOptional.apps;
    assert.deepEqual(parseArchive(legacy([withoutOptional])).layouts, [withoutOptional]);
});

test('import replaces the whole list with the file, ids and order included', () => {
    const work = {...layout, id: 'work', name: 'Work'};
    const result = replaceArchive(makeArchive([work, layout]), [layout, custom], unused);
    assert.deepEqual(result.layouts, [work, layout]);
    assert.deepEqual(result.deleted, ['Joplin']);
    assert.deepEqual(result.changed, []);
    assert.equal(result.identical, false);
});

test('the hermes case names the deleted and the changed layouts', () => {
    const cosmo20 = {id: 'cosmo20', name: 'All20', preset: 'auto', slotCount: 20, pinned: []};
    const hermes20 = {id: 'hermes20', name: 'All20', preset: 'auto', slotCount: 18, pinned: []};
    const three = {...custom, id: 'three', name: '3', slotCount: 2};
    const result = replaceArchive(makeArchive([layout, cosmo20]), [layout, custom, three, hermes20], unused);
    assert.deepEqual(result.deleted, ['Joplin', '3']);
    assert.deepEqual(result.changed, ['All20']);
    assert.deepEqual(result.layouts, [layout, cosmo20]);
});

test('an identical list needs no write; a superset needs no confirmation', () => {
    const text = makeArchive([layout, custom]);
    assert.equal(replaceArchive(text, [layout, custom], unused).identical, true);
    const superset = replaceArchive(text, [custom], unused);
    assert.deepEqual([superset.deleted, superset.changed, superset.identical], [[], [], false]);
    const reordered = replaceArchive(text, [custom, layout], unused);
    assert.deepEqual([reordered.deleted, reordered.changed, reordered.identical], [[], [], false]);
    const empty = replaceArchive(text, [], unused);
    assert.deepEqual([empty.deleted, empty.changed], [[], []]);
});

test('a name differing only by case is a change, not a deletion', () => {
    const result = replaceArchive(makeArchive([{...layout, name: 'PAIR', apps: [null, null]}]), [layout], unused);
    assert.deepEqual([result.deleted, result.changed], [[], ['Pair']]);
    const renamedOnly = replaceArchive(makeArchive([{...layout, name: 'PAIR'}]), [layout], unused);
    assert.deepEqual([renamedOnly.deleted, renamedOnly.changed, renamedOnly.identical], [[], [], false]);
});

test('files without layouts, with duplicate names, too many or invalid layouts are refused', () => {
    const cases = [
        [legacy([], {'0:DP-3:0': {preset: 'auto', apps: []}}), 'The file contains no layout.'],
        [makeArchive([layout, {...layout, id: 'other', name: 'pair'}]), 'The file contains two layouts named “pair”.'],
        [legacy(Array.from({length: 501}, (_, i) => ({...layout, id: `l${i}`, name: `L${i}`}))), 'The file contains more than 500 layouts.'],
        [legacy([{...layout, slotCount: 3}]), 'The file contains an invalid layout.'],
        ['{', 'The file is not valid JSON.'],
        ['{}', 'This is not a SnapTess layouts file.'],
        [JSON.stringify({format: 'snaptess-layouts', version: 2, layouts: [layout]}), 'This is not a SnapTess layouts file.'],
        [' '.repeat(1024 * 1024 + 1), 'The file is too large (maximum 1 MB).'],
    ];
    for (const [text, message] of cases)
        assert.throws(() => replaceArchive(text, [layout], unused), {message});
});

test('a duplicate id in the file gets a new one', () => {
    const result = replaceArchive(legacy([layout, {...layout, name: 'Other'}]), [], () => 'fresh');
    assert.deepEqual(result.layouts.map(item => item.id), ['pair', 'fresh']);
    assert.ok(result.layouts.every(validSavedLayout));
});

test('unreadable or invalid local layouts neither throw nor count as losses', () => {
    const text = makeArchive([layout]);
    for (const current of [null, 'broken', {}, [null, {name: 'Broken'}, {...layout, id: 'x', name: 'Bad', slotCount: 3}]]) {
        const result = replaceArchive(text, current, unused);
        assert.deepEqual([result.deleted, result.changed, result.layouts], [[], [], [layout]]);
    }
});

test('export then import on the same computer changes nothing', () => {
    const repeated = {id: 'orca', name: 'Orca', preset: 'split', slotCount: 2,
        apps: ['orca.desktop', 'orca.desktop'], pinned: ['orca.desktop', 'orca.desktop']};
    const list = [layout, custom, repeated];
    assert.equal(replaceArchive(makeArchive(list), list, unused).identical, true);
});
