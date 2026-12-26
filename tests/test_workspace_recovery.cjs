'use strict';
// Test the real controller while stubbing only browser dialogs and its DOM boundary.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const C = require('../app/static/board-core.js');
const nodes = new Map();
const node = id => {
  if (!nodes.has(id)) nodes.set(id, {
    hidden: true, open: false, textContent: '', focus() {},
    close() { this.open = false; }, showModal() { this.open = true; }, replaceChildren() {},
  });
  return nodes.get(id);
};
const context = {
  window: { BoardCore: C }, document: { getElementById: node }, console, FormData,
  history: { replaceState() {} }, URLSearchParams, setTimeout, clearTimeout,
};
vm.createContext(context);
vm.runInContext(fs.readFileSync(require.resolve('../app/static/boards.js'), 'utf8').replace('window.boardWorkspace = new BoardWorkspace();', 'window.TestWorkspace = BoardWorkspace;'), context);
function workspace(drafts = new Map()) {
  nodes.clear();
  context.window.sessionStorage = {
    getItem: key => drafts.get(key) ?? null,
    setItem: (key, value) => drafts.set(key, value),
    removeItem: key => drafts.delete(key),
  };
  const w = Object.create(context.window.TestWorkspace.prototype);
  Object.assign(w, {
    itemId: 1,
    board: { id: 1, name: 'Local', revision: 1, objects: [{ id: 'label', type: 'text', text: 'Unsaved', x: 1, y: 2, width: 30, height: 20 }], view: { x: 0, y: 0, zoom: 1 }, assets: [] },
    boards: [], selected: new Set(['label']), readOnly: false,
    history: new C.History(), saveState: new C.SaveState(1), saving: false,
  });
  w.saveState.edit(); w.saveState.conflict = true;
  w.render = () => {}; w.renderList = () => {};
  w.loadCatalog = async () => {};
  w.accept = board => { w.accepted = board; }; w.comparison = () => ({});
  // Async dialogs are UI boundaries. Awaited test functions make an accidentally
  // unresolved dialog fail node:test instead of silently exiting with code zero.
  w.askName = async () => 'Local copy';
  w.askConfirm = async () => true;
  node('conflict').open = true;
  return w;
}

function reload(drafts, server, assets = [], readOnly = false) {
  const w = workspace(drafts);
  // Exercise the real open and accept paths after the simulated page reload.
  delete w.accept;
  w.board = null;
  w.saveState = null;
  w.uploads = [];
  w.loadVersion = 0;
  w.readOnly = readOnly;
  w.renderDeck = w.tools = w.fit = () => {};
  w.schedule = () => { w.scheduled = (w.scheduled || 0) + 1; };
  w.api = async path => {
    if (path.endsWith(`/boards/${server.id}`)) return C.clone(server);
    if (path.endsWith('/board-assets')) return assets;
    if (path.endsWith('/boards')) return [server];
    return { title: 'Owner' };
  };
  return w;
}

test('reload offers the complete tab draft before autosave and clears it after server acknowledgement', async () => {
  const drafts = new Map(), original = workspace(drafts);
  original.saveState.conflict = false;
  const server = C.clone(original.board);
  original.schedule = () => {};
  original.board.name = 'Updated board';
  original.board.view = { x: 25, y: -10, zoom: .8 };
  original.board.objects.push({ id: 'picture', type: 'image', asset_key: 'item:4', x: 60, y: 80, width: 30, height: 20 });
  original.board.objects.push({ id: 'swatch', type: 'swatch', color: '#446688', x: 20, y: 15, width: 30, height: 20 });
  original.mark();
  const key = original.draftKey();
  const expected = JSON.parse(drafts.get(key));
  assert.equal(expected.revision, 1);
  assert.deepEqual(expected.payload.objects.map(object => object.id), ['label', 'picture', 'swatch']);
  assert.equal(expected.payload.assets, undefined);

  const image = { key: 'item:4', file_url: '/uploads/test.png' };
  const w = reload(drafts, server, [image]);
  await w.open(server.id);
  assert.equal(node('draft-dialog').open, true);
  assert.equal(w.board.name, server.name);
  assert.equal(w.scheduled, undefined);
  w.resolveDraft(true);
  assert.deepEqual(C.clone(w.payload()), expected.payload);
  assert.equal(w.board.assets[0], image);
  assert.equal(w.saveState.conflict, false);
  assert.equal(w.scheduled, 1);

  w.api = async (_path, options) => {
    assert.deepEqual(JSON.parse(options.body), { ...expected.payload, revision: 1 });
    return { ...w.board, revision: 2 };
  };
  await w.save();
  assert.equal(w.saveState.dirty, false);
  assert.equal(drafts.has(key), false);
});

test('a newer server revision routes the restored draft through comparison and confirmed replacement', async () => {
  const drafts = new Map(), original = workspace(drafts);
  original.mark();
  const key = original.draftKey(), server = { ...original.board, name: 'Saved elsewhere', revision: 4, objects: [] };
  const w = reload(drafts, server);
  w.comparison = (_board, title) => title;
  await w.open(server.id);
  w.resolveDraft(true);
  assert.equal(w.saveState.revision, 1);
  assert.equal(w.saveState.conflict, true);
  assert.equal(w.scheduled, undefined);
  assert.equal(node('conflict').open, true);
  assert.equal(node('replace').hidden, true);
  assert.equal(w.board.objects[0].text, 'Unsaved');

  const calls = [];
  w.api = async (_path, options) => {
    calls.push(options?.method || 'GET');
    if (!options) return server;
    const payload = JSON.parse(options.body);
    assert.equal(payload.revision, 4);
    assert.equal(payload.objects[0].text, 'Unsaved');
    return { ...w.board, revision: 5 };
  };
  await w.save();
  await w.recover('replace');
  assert.deepEqual(calls, []);
  await w.recover('compare');
  await w.recover('replace');
  assert.deepEqual(calls, ['GET', 'PUT']);
  assert.equal(w.board.revision, 5);
  assert.equal(drafts.has(key), false);
});

test('keeping a recovered copy or opening latest clears only the original draft on success', async () => {
  for (const choice of ['copy', 'latest']) {
    const drafts = new Map(), original = workspace(drafts);
    original.mark();
    const key = original.draftKey(), otherKey = original.draftKey(2);
    drafts.set(otherKey, 'other board draft');
    const server = { ...original.board, name: 'New server name', revision: 2 };
    const w = reload(drafts, server);
    await w.open(server.id);
    w.resolveDraft(true);
    const api = w.api;
    w.api = async (path, options) => {
      if (!options) return api(path);
      assert.equal(options.method, 'POST');
      const payload = JSON.parse(options.body);
      assert.equal(payload.objects[0].text, 'Unsaved');
      return { ...w.board, id: 3, revision: 1, name: payload.name };
    };
    await w.recover(choice);
    assert.equal(w.board.id, choice === 'copy' ? 3 : 1);
    assert.equal(drafts.has(key), false);
    assert.equal(drafts.get(otherKey), 'other board draft');
  }
});

test('a failed save and a save acknowledged before newer edits preserve the latest draft', async () => {
  const drafts = new Map(), w = workspace(drafts);
  w.saveState.conflict = false;
  w.schedule = () => {};
  w.mark();
  const key = w.draftKey();
  w.api = async () => { throw new Error('Offline'); };
  await w.save();
  assert.equal(JSON.parse(drafts.get(key)).revision, 1);
  let acknowledge;
  w.api = () => new Promise(resolve => { acknowledge = resolve; });
  const saving = w.save();
  w.board.objects[0].text = 'Newer edit';
  w.mark();
  acknowledge({ ...w.board, revision: 2 });
  await saving;
  const draft = JSON.parse(drafts.get(key));
  assert.equal(draft.revision, 2);
  assert.equal(draft.payload.objects[0].text, 'Newer edit');
  assert.equal(w.saveState.dirty, true);
});

test('a late acknowledgement clears its own snapshot without clearing drafts with further edits', async () => {
  for (const furtherEdits of [false, true]) {
    const drafts = new Map(), w = workspace(drafts);
    w.saveState.conflict = false;
    w.schedule = () => {};
    w.mark();
    const old = w.board, oldKey = w.draftKey();
    let acknowledge;
    w.api = () => new Promise(resolve => { acknowledge = resolve; });
    const saving = w.save();
    if (furtherEdits) {
      old.objects[0].text = 'Still unsaved';
      w.mark();
    }
    w.itemId = 2;
    w.board = { ...C.clone(old), id: 2, revision: 1 };
    w.saveState = new C.SaveState(1);
    w.mark();
    const newKey = w.draftKey();
    acknowledge({ ...old, revision: 2 });
    await saving;
    assert.equal(w.saveState.revision, 1);
    assert.equal(drafts.has(newKey), true);
    assert.equal(drafts.has(oldKey), furtherEdits);
  }
});

test('drafts are scoped to the owner, board, and tab; discarding leaves the saved board open', async () => {
  const drafts = new Map(), original = workspace(drafts);
  original.mark();
  const server = { ...original.board, objects: [] };
  const separateTab = reload(new Map(), server);
  await separateTab.open(server.id);
  assert.equal(node('draft-dialog').open, false);
  const w = reload(drafts, server);
  await w.open(server.id, 2);
  assert.equal(node('draft-dialog').open, false);
  await w.open(server.id, 1);
  assert.equal(node('draft-dialog').open, true);
  w.accept({ ...server, id: 2 });
  w.resolveDraft(true);
  assert.equal(w.board.id, 2);
  assert.equal(drafts.has(original.draftKey()), true);
  await w.open(server.id, 1);
  w.resolveDraft(false);
  assert.equal(w.board.objects.length, 0);
  assert.equal(w.saveState.dirty, false);
  assert.equal(drafts.size, 0);
});

test('a failed board load leaves the reload URL and stored draft available for retry', async () => {
  const drafts = new Map(), original = workspace(drafts);
  original.mark();
  const key = original.draftKey();
  const w = reload(drafts, original.board);
  const api = w.api;
  let replacedUrl;
  context.location = { search: '?item=1&board=1' };
  context.history.replaceState = (_state, _title, url) => { replacedUrl = url; };
  w.api = async path => {
    if (path.endsWith('/boards/1')) throw new Error('Offline');
    return api(path);
  };
  try {
    await w.start();
    assert.equal(replacedUrl, undefined);
    assert.equal(drafts.has(key), true);
    assert.match(node('message').textContent, /Offline/);
    w.api = api;
    await w.start();
    assert.equal(replacedUrl, '?item=1&board=1');
    assert.equal(node('draft-dialog').open, true);
  } finally {
    context.history.replaceState = () => {};
    delete context.location;
  }
});

test('corrupt or inaccessible storage does not prevent opening and saving boards', async () => {
  const drafts = new Map(), original = workspace(drafts);
  drafts.set(original.draftKey(), JSON.stringify({ revision: 1, payload: { name: 'Broken', objects: [null] } }));
  const w = reload(drafts, original.board);
  await w.open(w.itemId);
  assert.equal(node('draft-dialog').open, false);
  assert.match(node('draft-warning').textContent, /could not read/);

  context.window.sessionStorage.setItem = () => { throw new Error('Quota exceeded'); };
  w.board.name = 'Still editable';
  w.mark();
  assert.match(node('draft-warning').textContent, /could not be stored/);
  w.api = async () => ({ ...w.board, revision: 2 });
  await w.save();
  assert.equal(node('status').textContent, 'Saved');
  assert.equal(node('draft-warning').hidden, true);
});

test('a view-only reload preserves restored edits without attempting to save', async () => {
  const drafts = new Map(), original = workspace(drafts);
  original.mark();
  const w = reload(drafts, original.board, [], true);
  await w.open(original.board.id);
  w.resolveDraft(true);
  w.api = async () => assert.fail('A view-only draft must not send a write');
  await w.save();
  assert.equal(w.saveState.dirty, true);
  assert.equal(w.scheduled, undefined);
  assert.equal(drafts.has(w.draftKey()), true);
});

test('failed copy retains the complete local board and conflict', async () => {
  const w = workspace(), local = JSON.stringify(w.board);
  let calls = 0;
  w.api = async () => { calls++; throw new Error('offline'); };
  await w.recover('copy');
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(w.board), local);
  assert.equal(w.saveState.conflict, true);
  assert.match(node('recovery-error').textContent, /local edits are still here/);
});

test('canceling Open latest makes no request and preserves local edits', async () => {
  const w = workspace(), local = JSON.stringify(w.board);
  let calls = 0, confirmations = 0;
  w.askConfirm = async () => { confirmations++; return false; };
  w.api = async () => { calls++; };
  await w.recover('latest');
  assert.equal(confirmations, 1);
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(w.board), local);
});

test('Replace latest is unavailable before comparison', async () => {
  const w = workspace();
  let calls = 0, confirmations = 0;
  w.askConfirm = async () => { confirmations++; return true; };
  w.api = async () => { calls++; };
  await w.recover('replace');
  assert.equal(calls, 0);
  assert.equal(confirmations, 0);
});

test('second conflict during confirmed replacement preserves edits and requires fresh comparison', async () => {
  const w = workspace(), local = JSON.stringify(w.board);
  w.api = async () => ({ ...w.board, name: 'Latest', revision: 4 });
  await w.recover('compare');
  assert.equal(node('comparison').hidden, false);
  assert.equal(node('replace').hidden, false);
  let calls = 0;
  w.api = async () => {
    calls++;
    const error = new Error('New conflict');
    error.status = 409; error.detail = { latest: { revision: 5 } }; throw error;
  };
  await w.recover('replace');
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(w.board), local);
  assert.equal(w.saveState.conflict, true);
  assert.equal(node('replace').hidden, true);
});

test('read-only mutation calls do not change data or make requests', async () => {
  const w = workspace(); w.readOnly = true;
  const local = JSON.stringify(w.board);
  let calls = 0;
  w.api = async () => { calls++; };
  w.remove(); w.duplicate(); w.layer(true); w.undo(); w.edit('text');
  await w.recover('copy');
  assert.equal(JSON.stringify(w.board), local);
  assert.equal(calls, 0);
});

test('failed save retains dirty local edits and reports failure', async () => {
  const w = workspace(); w.saveState.conflict = false;
  w.api = async () => { throw new Error('offline'); };
  await w.save();
  assert.equal(w.saveState.dirty, true);
  assert.match(node('status').textContent, /Couldn't save/);
  assert.equal(w.board.objects[0].text, 'Unsaved');
});
