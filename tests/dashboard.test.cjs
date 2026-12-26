'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const controller = readFileSync(require.resolve('../app/static/app.js'), 'utf8');
const markup = readFileSync(require.resolve('../app/static/index.html'), 'utf8');

function dashboard(timers = { setTimeout, clearTimeout }) {
  const window = timers;
  const document = { activeElement: null };
  vm.runInNewContext(controller, { window, document, URLSearchParams });
  const app = window.ideaDockApp();
  app.loadLookups = app.loadSummary = app.loadProjectOverview = app.loadItemBoards = async () => {};
  app.$nextTick = async () => {};
  app.$refs = {
    focusEditor: {
      showModal() { this.open = true; },
      close() { this.open = false; },
      contains() { return true; },
    },
    unsavedEdits: { close() {} },
    focusReturn: { focus() {} },
  };
  return app;
}

test('quick views replace status and due filters and preserve project, search, and priority', async () => {
  const app = dashboard();
  let params;
  app.fetchJson = async (url) => {
    params = new URL(url, 'http://localhost').searchParams;
    return [];
  };
  app.epics = [{ id: 7, name: 'Home' }];
  Object.assign(app.filters, { epic_id: '7', priority: 'high', q: 'paint' });
  for (const [view, status, due, active] of [
    ['inbox', 'inbox', null, null],
    ['overdue', null, 'overdue', 'true'],
    ['done', 'done', null, null],
    ['active', null, null, 'true'],
  ]) {
    await app.applyReviewPreset(view);
    assert.equal(app.currentQuickView(), view);
    assert.equal(params.get('status_filter'), status);
    assert.equal(params.get('due_state'), due);
    assert.equal(params.get('active_only'), active);
    assert.equal(params.get('epic_id'), '7');
    assert.equal(params.get('priority'), 'high');
    assert.equal(params.get('q'), 'paint');
  }
  await app.applyReviewPreset('overdue');
  await app.selectStatus('done');
  assert.equal(params.get('due_state'), null);
  assert.equal(app.currentQuickView(), 'done');
  await app.selectProject('12');
  assert.equal(params.get('status_filter'), 'done');
  assert.equal(params.get('epic_id'), '12');
});

test('visible filters describe the current query and clearing returns to all active items', async () => {
  const app = dashboard();
  app.epics = [{ id: 7, name: 'Home' }];
  Object.assign(app.filters, { epic_id: '7', priority: 'high', q: 'paint', due_state: 'overdue' });
  assert.deepEqual(Array.from(app.activeFilterLabels()), [
    'Project: Home', 'Search: paint', 'Priority: high', 'Due date: overdue',
  ]);
  app.fetchJson = async (url) => {
    assert.equal(url, '/api/items?active_only=true');
    return [];
  };
  await app.resetFilters();
  assert.equal(app.activeFilterLabels().length, 0);
  assert.equal(app.currentQuickView(), 'active');
});

test('a late search response cannot overwrite the latest results or selected item', async () => {
  const app = dashboard();
  let resolveFirst;
  const current = { id: 2, title: 'Current match' };
  app.fetchJson = async (url) => {
    if (url.includes('q=old')) return new Promise((resolve) => { resolveFirst = resolve; });
    if (url.includes('q=new')) return [current];
    assert.equal(url, '/api/items/2');
    return current;
  };
  app.filters.q = 'old';
  const first = app.loadItems();
  app.filters.q = 'new';
  await app.loadItems();
  resolveFirst([{ id: 1, title: 'Stale match' }]);
  await first;
  assert.equal(app.items[0], current);
  assert.equal(app.selectedItem, current);
  assert.equal(app.itemsLoading, false);
});

test('new search text invalidates a response before the debounce starts the next request', async () => {
  let runNext;
  const app = dashboard({
    setTimeout(callback) { runNext = callback; return 1; },
    clearTimeout() {},
  });
  let resolveOld;
  const urls = [];
  app.fetchJson = (url) => {
    urls.push(url);
    if (url.includes('q=old')) return new Promise(resolve => { resolveOld = resolve; });
    return Promise.resolve([]);
  };
  app.filters.q = 'old';
  const oldRequest = app.loadItems();
  app.filters.q = 'new';
  app.queueItemSearch();
  resolveOld([{ id: 1 }]);
  await oldRequest;
  assert.equal(urls.length, 1);
  assert.equal(app.items.length, 0);
  assert.equal(app.itemsLoading, true);
  await runNext();
  assert.match(urls[1], /q=new/);
  assert.equal(app.itemsLoading, false);
});

test('a list error is visible until the current query succeeds on retry', async () => {
  const app = dashboard();
  app.fetchJson = async () => { throw new Error('Offline'); };
  await app.loadItems();
  assert.equal(app.itemsError, 'Offline');
  assert.equal(app.itemsLoading, false);
  app.fetchJson = async () => [];
  await app.loadItems();
  assert.equal(app.itemsError, '');
});

test('capture outside the current project can be opened, completed, and found in Done', async () => {
  const app = dashboard();
  let saved;
  app.fetchJson = async (url, options) => {
    if (url === '/api/items' && options?.method === 'POST') {
      assert.equal(JSON.parse(options.body).raw_input, 'Paint fence #yard -task');
      saved = { id: 9, title: 'Paint fence', status: 'inbox', item_type: 'task', project: '2' };
      return saved;
    }
    if (url === '/api/items/9') {
      if (options?.method === 'PATCH') saved = { ...saved, ...JSON.parse(options.body) };
      return saved;
    }
    const params = new URL(url, 'http://localhost').searchParams;
    if (params.get('epic_id') !== saved.project || params.get('status_filter') !== saved.status) return [];
    return [saved];
  };
  app.filters.epic_id = '1';
  app.captureText = 'Paint fence #yard -task';
  await app.submitCapture();
  assert.equal(app.captureText, '');
  assert.equal(app.captureResult.title, 'Paint fence');
  assert.equal(app.items.length, 0);
  await app.openFocusModeForItem(app.captureResult.id);
  assert.equal(app.focusDraft.id, 9);
  await app.completeFocusItem();
  assert.equal(app.focusDraft.status, 'done');
  app.closeFocusMode();
  await app.applyReviewPreset('done');
  assert.equal(app.filters.epic_id, '1');
  assert.equal(app.items.length, 0);
  await app.selectProject('2');
  assert.equal(app.items[0].id, 9);
  assert.equal(app.currentQuickView(), 'done');
});

test('capture rejects duplicate submits, preserves a failed draft, and leaves newer typing intact', async () => {
  const app = dashboard();
  let posts = 0;
  let resolveSave;
  app.fetchJson = async () => { throw new Error('Could not save'); };
  app.captureText = 'First item';
  await app.submitCapture();
  assert.equal(app.captureText, 'First item');
  assert.equal(app.captureError, 'Could not save');
  app.fetchJson = async (_url, options) => {
    if (options?.method !== 'POST') return [];
    posts++;
    return new Promise((resolve) => { resolveSave = resolve; });
  };
  const retry = app.submitCapture();
  await app.submitCapture();
  app.captureText = 'Second item';
  resolveSave({ id: 1, title: 'First item' });
  await retry;
  assert.equal(posts, 1);
  assert.equal(app.captureError, '');
  assert.equal(app.captureResult.title, 'First item');
  assert.equal(app.captureText, 'Second item');
});

test('parser warnings from old text cannot replace the current preview or reappear after clearing', async () => {
  const app = dashboard();
  const requests = [];
  app.fetchJson = async () => new Promise((resolve) => requests.push(resolve));
  app.captureText = 'First due:bad';
  const oldPreview = app.loadPreview(app.captureText, ++app.previewRequest);
  app.captureText = 'Second due:nope';
  const newPreview = app.loadPreview(app.captureText, ++app.previewRequest);
  requests[1]({ warnings: ['Second warning'] });
  await newPreview;
  requests[0]({ warnings: ['Old warning'] });
  await oldPreview;
  assert.deepEqual(app.preview.warnings, ['Second warning']);
  const pendingPreview = app.loadPreview(app.captureText, ++app.previewRequest);
  app.captureText = '';
  app.queuePreview();
  requests[2]({ warnings: ['Late warning'] });
  await pendingPreview;
  assert.equal(app.preview, null);
});

test('dashboard exposes view state, filter clearing, warnings, and the capture open action', () => {
  assert.match(markup, /aria-label="Quick views"[\s\S]*?:aria-pressed="currentQuickView\(\) === view.id"/);
  assert.match(markup, /aria-label="Active filters"[\s\S]*?resetFilters\(\)[^>]*>Clear filters/);
  assert.match(markup, /preview\?\.warnings/);
  assert.match(markup, /openFocusModeForItem\(captureResult.id, \$event.currentTarget\)">Open item/);
});

test('the Alpine root relies on the automatic init hook', () => {
  assert.match(markup, /<main x-data="ideaDockApp\(\)"[^>]*>/);
  assert.doesNotMatch(markup, /x-init="init\(\)"/);
});
