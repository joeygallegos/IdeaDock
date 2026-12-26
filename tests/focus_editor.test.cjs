'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const controller = readFileSync(require.resolve('../app/static/app.js'), 'utf8');
const markup = readFileSync(require.resolve('../app/static/index.html'), 'utf8');
const item = { id: 1, title: 'First item', item_type: 'task', status: 'inbox' };
const other = { id: 2, title: 'Other item', item_type: 'task', status: 'inbox' };

function editor() {
  const document = { activeElement: null };
  const control = () => ({
    isConnected: true,
    getClientRects: () => [{}],
    focus() { document.activeElement = this; },
  });
  const title = control();
  const keepEditing = control();
  const dialog = (initialFocus) => ({
    open: false,
    showModal() {
      this.previousFocus = document.activeElement;
      this.open = true;
      initialFocus.focus();
    },
    close() {
      if (!this.open) return;
      this.open = false;
      this.previousFocus?.focus();
    },
    contains(element) { return this.open && element === initialFocus; },
    querySelector() { return initialFocus; },
  });
  const context = { window: {}, document, URLSearchParams };
  vm.runInNewContext(controller, context);
  const app = context.window.ideaDockApp();
  app.$nextTick = async () => {};
  app.$refs = {
    focusEditor: dialog(title),
    unsavedEdits: dialog(keepEditing),
    imageAttachments: dialog(control()),
    imageLightbox: dialog(control()),
    focusReturn: control(),
  };
  app.loadItemBoards = app.loadLookups = app.loadProjectOverview = app.loadSummary = async () => {};
  app.fetchJson = async (url, options) => {
    if (options?.method === 'PATCH') return { ...item, ...JSON.parse(options.body) };
    if (url === '/api/items/1') return { ...item };
    if (url.startsWith('/api/items?')) return [other];
    throw new Error(`Unexpected request: ${url}`);
  };
  const opener = control();
  opener.focus();
  return { app, document, opener, title, keepEditing };
}

test('dirty close offers a choice and canceling preserves edits and editor focus', async () => {
  const { app, document, opener, title, keepEditing } = editor();
  await app.openFocusModeForItem(1, opener);
  assert.equal(document.activeElement, title);
  app.focusDraft.title = 'Unsaved';
  app.closeFocusMode();
  assert.equal(app.$refs.focusEditor.open, true);
  assert.equal(document.activeElement, keepEditing);
  app.$refs.unsavedEdits.close();
  assert.equal(app.focusDraft.title, 'Unsaved');
  assert.equal(document.activeElement, title);
  app.closeFocusMode();
  app.finishClosingFocusMode();
  assert.equal(app.focusDraft, null);
  assert.equal(document.activeElement, opener);
});

test('saving or marking done keeps the same item open when the filters exclude it', async () => {
  for (const complete of [false, true]) {
    const { app, document, opener } = editor();
    await app.openFocusModeForItem(1, opener);
    app.focusDraft.title = 'Edited';
    if (complete) await app.completeFocusItem();
    else await app.saveFocusItem();
    assert.equal(app.items[0].id, 2);
    assert.equal(app.selectedItem.id, 1);
    assert.equal(app.focusDraft.id, 1);
    assert.equal(app.focusDraft.title, 'Edited');
    assert.equal(app.focusDraft.status, complete ? 'done' : 'inbox');
    assert.equal(app.hasUnsavedFocusEdits(), false);
    assert.match(app.focusSaveNotice, /outside the current list filters/);
    opener.isConnected = false;
    app.closeFocusMode();
    assert.equal(document.activeElement, app.$refs.focusReturn);
  }
});

test('save and close retains the draft on failure and closes only after a retry succeeds', async () => {
  const { app, opener, document } = editor();
  await app.openFocusModeForItem(1, opener);
  const request = app.fetchJson;
  app.fetchJson = async () => { throw new Error('Offline'); };
  app.focusDraft.title = 'Unsaved';
  await app.completeFocusItem();
  assert.equal(app.focusDraft.status, 'inbox');
  app.closeFocusMode();
  await app.saveAndCloseFocusMode();
  assert.equal(app.focusSaveError, 'Offline');
  assert.equal(app.focusDraft.title, 'Unsaved');
  assert.equal(app.$refs.focusEditor.open, true);
  app.fetchJson = request;
  app.closeFocusMode();
  await app.saveAndCloseFocusMode();
  assert.equal(app.$refs.focusEditor.open, false);
  assert.equal(document.activeElement, opener);
});

test('list and attachment refreshes preserve unsaved editor fields', async () => {
  const { app, opener } = editor();
  await app.openFocusModeForItem(1, opener);
  const request = app.fetchJson;
  app.fetchJson = (url, options) => url === '/api/items/1'
    ? Promise.resolve({ ...item, mood_board_assets: [{ id: 8 }] })
    : request(url, options);
  app.focusDraft.details = 'Keep this';
  await app.refreshItemAfterAssetChange(1);
  assert.equal(app.focusDraft.details, 'Keep this');
  assert.equal(app.selectedItem.mood_board_assets[0].id, 8);
  assert.equal(app.hasUnsavedFocusEdits(), true);
});

test('a background detail request that started before opening cannot switch the editor item', async () => {
  const { app, opener } = editor();
  const request = app.fetchJson;
  let resolveDetail;
  app.fetchJson = (url, options) => url === '/api/items/2'
    ? new Promise((resolve) => { resolveDetail = resolve; })
    : request(url, options);
  const listRefresh = app.loadItems();
  await Promise.resolve();
  await app.openFocusModeForItem(1, opener);
  assert.ok(resolveDetail);
  resolveDetail(other);
  await listRefresh;
  assert.equal(app.selectedItem.id, 1);
  assert.equal(app.focusDraft.id, 1);
});

test('the image preview and gallery return focus to the editor in order', async () => {
  const { app, document, opener, title } = editor();
  await app.openFocusModeForItem(1, opener);
  await app.openImageDialog('imageAttachments');
  const galleryControl = document.activeElement;
  await app.openImageDialog('imageLightbox', { id: 1 });
  app.closeImageDialog('imageLightbox');
  assert.equal(document.activeElement, galleryControl);
  app.closeImageDialog('imageAttachments');
  assert.equal(document.activeElement, title);
  assert.equal(app.$refs.focusEditor.open, true);
});

test('Tab and Shift+Tab wrap within the active dialog and skip unavailable controls', () => {
  const { app } = editor();
  let focused;
  const control = (name, { disabled = false, visible = true } = {}) => ({
    tabIndex: 0,
    matches: () => disabled,
    getClientRects: () => visible ? [{}] : [],
    focus() { focused = name; },
    closest: () => dialog,
  });
  const first = control('first');
  const last = control('last');
  const dialog = {
    querySelectorAll: () => [control('disabled', { disabled: true }), first, last, control('hidden', { visible: false })],
  };
  for (const [target, shiftKey, destination] of [[last, false, 'first'], [first, true, 'last']]) {
    let prevented = false;
    app.wrapDialogTab({ target, shiftKey, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(focused, destination);
  }
});

test('markup delegates focus containment and Escape handling to native dialogs', () => {
  assert.match(markup, /<dialog x-ref="focusEditor"[^>]*@cancel\.prevent="closeFocusMode\(\)"/);
  assert.match(markup, /<input x-model="focusDraft\.title"[^>]*autofocus/);
  assert.match(markup, /<dialog x-ref="unsavedEdits"/);
  assert.match(markup, /<dialog x-ref="imageAttachments"[^>]*@cancel\.prevent=/);
  assert.match(markup, /<dialog x-ref="imageLightbox"[^>]*@cancel\.prevent=/);
});
