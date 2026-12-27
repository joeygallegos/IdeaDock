'use strict';

// This page owns only board presentation. Source uploads and item records stay
// on their existing API paths; placements carry asset keys, never file copies.
const C = window.BoardCore;
const $ = id => document.getElementById(id);
const el = (tag, text, className) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (className) n.className = className;
  return n;
};
const action = (text, fn, className) => {
  const n = el('button', text, className);
  n.type = 'button';
  n.addEventListener('click', fn);
  return n;
};
// Some imports retain a storage name. Keep the recorded filename in the
// preview and search, and omit the UUID suffix from compact image labels.
const imageLabel = asset => asset.original_filename.replace(
  /-[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}(?=\.[^.]+$)/i, ''
);
const imageLabels = assets => {
  const labels = new Map();
  const counts = new Map();
  for (const asset of assets) {
    const label = imageLabel(asset);
    labels.set(asset.key, label);
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  // Use the recorded names when shortening would make distinct images look alike.
  for (const asset of assets) {
    if (counts.get(labels.get(asset.key)) > 1) labels.set(asset.key, asset.original_filename);
  }
  return labels;
};
const setActionMenu = (menu, open, restoreFocus = false) => {
  menu.firstElementChild.setAttribute('aria-expanded', String(open));
  if (restoreFocus) menu.firstElementChild.focus();
  menu.lastElementChild.hidden = !open;
};
const uid = () => window.crypto?.randomUUID?.() || `o-${Date.now()}-${Math.random().toString(36).slice(2)}`;

class BoardWorkspace {
  constructor() {
    this.itemId = null;
    this.board = null;
    this.boards = [];
    this.assets = [];
    this.selected = new Set();
    this.asset = null;
    this.history = new C.History();
    this.saveState = null;
    this.draftSnapshot = null;
    this.pendingDraft = null;
    this.saving = false;
    this.timer = null;
    this.tool = 'select';
    this.snapEnabled = true;
    this.space = false;
    this.readOnly = matchMedia('(max-width: 899px)').matches;
    this.uploads = [];
    this.gesture = null;
    this.pointers = new Map();
    this.loadVersion = 0;
    this.catalogVersion = 0;
    this.catalog = [];
    this.ownerTitle = "";
    this.bind();
    this.mode();
    this.start();
  }

  async api(path, options = {}) {
    const response = await fetch(path, {
      ...options,
      headers: {
        ...(options.body && !(options.body instanceof FormData)
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...options.headers
      }
    });
    const data = response.status === 204 ? null : await response.json();
    if (!response.ok) {
      const error = new Error(typeof data?.detail === 'string' ? data.detail : data?.detail?.message || 'The request could not be completed.');
      error.status = response.status;
      error.detail = data?.detail;
      throw error;
    }
    return data;
  }

  path(suffix = '') {
    return `/api/items/${this.itemId}${suffix}`;
  }

  notice(text) {
    $('message').textContent = text;
    $('message').hidden = !text;
  }

  askName(title, initial = '') {
    $('name-title').textContent = title;
    $('name-value').value = initial;
    $('name-dialog').showModal();
    $('name-value').focus();
    $('name-value').select();
    return new Promise(resolve => {
      const finish = value => {
        $('name-form').onsubmit = null;
        $('name-cancel').onclick = null;
        $('name-dialog').oncancel = null;
        $('name-dialog').close();
        resolve(value);
      };
      $('name-form').onsubmit = event => {
        event.preventDefault();
        const value = $('name-value').value.trim();
        if (value) finish(value);
      };
      $('name-cancel').onclick = () => finish(null);
      $('name-dialog').oncancel = event => {
        event.preventDefault();
        finish(null);
      };
    });
  }

  askConfirm(message, label = 'Continue') {
    $('confirm-message').textContent = message;
    $('confirm-proceed').textContent = label;
    $('confirm-dialog').showModal();
    $('confirm-cancel').focus();
    return new Promise(resolve => {
      const finish = confirmed => {
        $('confirm-cancel').onclick = null;
        $('confirm-proceed').onclick = null;
        $('confirm-dialog').oncancel = null;
        $('confirm-dialog').close();
        resolve(confirmed);
      };
      $('confirm-cancel').onclick = () => finish(false);
      $('confirm-proceed').onclick = () => finish(true);
      $('confirm-dialog').oncancel = event => {
        event.preventDefault();
        finish(false);
      };
    });
  }

  editable() {
    return !!this.board && !this.readOnly;
  }

  payload(board = this.board) {
    return {
      name: board.name, objects: C.clone(board.objects), view: C.clone(board.view)
    };
  }

  draftKey(boardId = this.board.id) {
    return `ideadock:board-draft:v1:${this.itemId}:${boardId}`;
  }

  draftWarning(text) {
    $('draft-warning').textContent = text;
    $('draft-warning').hidden = !text;
  }

  storeDraft(draft, key = this.draftKey()) {
    try {
      // Tab-scoped storage survives reloads without sharing unsaved work across tabs.
      if (draft) window.sessionStorage.setItem(key, JSON.stringify(draft));
      else window.sessionStorage.removeItem(key);
      this.draftWarning('');
    } catch {
      this.draftWarning(draft
        ? 'The latest edits could not be stored locally. Keep this tab open until they are saved.'
        : 'The browser could not remove the local draft.');
    }
  }

  offerDraft() {
    try {
      const stored = window.sessionStorage.getItem(this.draftKey());
      if (!stored) return;
      const draft = JSON.parse(stored);
      const payload = draft?.payload;
      const view = payload?.view;
      if (!Number.isInteger(draft?.revision) || draft.revision < 1 || typeof payload?.name !== 'string'
        || !view || ![view.x, view.y, view.zoom].every(Number.isFinite) || view.zoom <= 0
        || !Array.isArray(payload.objects) || !payload.objects.every(object =>
          object && typeof object.id === 'string' && ['image', 'text', 'swatch'].includes(object.type)
          && [object.x, object.y, object.width, object.height].every(Number.isFinite)
        )) {
        throw new Error('Invalid draft');
      }
      // Only editable board fields may come from storage; identity comes from the API.
      this.pendingDraft = {
        board: this.board,
        snapshot: { revision: draft.revision, payload: this.payload(payload) },
      };
      if (draft.capture === true) this.pendingDraft.snapshot.capture = true;
      $('draft-dialog').showModal();
    } catch {
      this.draftWarning('The browser could not read the local draft for this board.');
    }
  }

  resolveDraft(restore) {
    const pending = this.pendingDraft;
    if (!pending) return;
    this.pendingDraft = null;
    $('draft-dialog').close();
    // A board request already in flight can finish while the prompt is open.
    if (pending.board !== this.board) return;
    if (!restore) {
      this.storeDraft(null);
      return;
    }

    const { board: latest, snapshot: draft } = pending;
    const payload = C.clone(draft.payload);
    // The current item deck includes assets placed locally since the last save.
    const assets = [...new Map([...latest.assets, ...this.assets].map(asset => [asset.key, asset])).values()];
    this.accept({ ...latest, ...payload, assets, revision: draft.revision });
    this.draftSnapshot = draft;
    this.saveState.edit();
    if (draft.revision !== latest.revision) {
      this.saveState.conflict = true;
      this.latest = latest;
      this.status('Saved version changed — local edits retained');
      this.showRecovery();
    } else {
      this.status('Draft restored — unsaved changes');
      if (!this.readOnly || draft.capture) this.schedule();
    }
  }

  async loadCatalog() {
    // Search requests may finish out of order; only the latest result is selectable.
    const version = this.catalogVersion = (this.catalogVersion || 0) + 1;
    $('board-results').disabled = true;
    $('board-search-status').textContent = 'Loading boards…';
    $('board-search-retry').hidden = true;
    try {
      const catalog = await this.api(`/api/boards?exclude_archived=true&q=${encodeURIComponent($('board-search').value || '')}`);
      if (version !== this.catalogVersion) return;
      this.catalog = catalog;
      $('board-results').replaceChildren(el('option', 'Choose a visual board'));
      $('board-results').firstChild.value = '';
      catalog.forEach(board => {
        const option = el('option', `${board.name} — ${board.item_title}`);
        option.value = board.id;
        $('board-results').append(option);
      });
      $('board-results').value = this.board?.id || '';
      $('board-results').disabled = !catalog.length;
      $('board-search-status').textContent = catalog.length ? '' : 'No matching visual boards.';
    } catch (error) {
      if (version !== this.catalogVersion) return;
      this.catalog = [];
      $('board-search-status').textContent = error.message;
      $('board-search-retry').hidden = false;
    }
  }

  async loadBoardIndex() {
    const results = $('board-index-results');
    const status = $('board-index-status');
    const retry = $('board-index-retry');
    $('board-index').hidden = false;
    results.replaceChildren();
    status.textContent = 'Loading boards…';
    retry.hidden = true;
    try {
      const boards = await this.api('/api/boards?exclude_archived=true');
      for (const board of boards) {
        const row = el('li');
        const link = el('a', board.name);
        // Use normal navigation so Back returns to the full list.
        link.href = `?item=${encodeURIComponent(board.item_id)}&board=${encodeURIComponent(board.id)}`;
        link.append(el('span', board.item_title));
        row.append(link);
        results.append(row);
      }
      status.textContent = boards.length ? '' : 'No visual boards on unarchived items.';
    } catch {
      status.textContent = 'Could not load boards.';
      retry.hidden = false;
    }
  }

  async start() {
    const catalog = this.loadCatalog();
    const params = new URLSearchParams(location.search);
    // Legacy Epic links cannot safely be interpreted as item IDs.
    if (params.has('project')) {
      await catalog;
      this.notice('This board link uses the old Epic ownership. Open the board by name above.');
      return;
    }
    this.itemId = params.get('item') || '';
    if (!this.itemId) {
      await Promise.all([catalog, this.loadBoardIndex()]);
      return;
    }
    await catalog;
    try {
      // Keep the board URL intact if fetching the saved version fails on reload.
      if (params.get('board') && params.get('create') !== '1') {
        await this.open(params.get('board'));
        return;
      }
      const loaded = await this.loadItemBoards();
      if (!loaded) return;
      if (params.get('create') === '1') await this.create();
    } catch (error) {
      this.notice(error.message + ' Reload this page to retry.');
    }
  }

  async loadItemBoards() {
    const version = ++this.loadVersion, path = this.path();
    this.board = null;
    this.saveState = null;
    this.draftSnapshot = null;
    this.draftWarning('');
    this.selected.clear();
    this.asset = null;
    this.uploads = [];
    if (!$('add-object-actions').hidden) setActionMenu($('add-object'), false);
    $('workspace').hidden = true;
    $('list').hidden = false;
    this.boards = [];
    this.assets = [];
    this.renderList();
    $('new-board').disabled = !this.itemId || this.readOnly;
    $('item-back').href = this.itemId ? `/?item=${encodeURIComponent(this.itemId)}` : '/';
    // Search can open an item workspace from the global index in this tab.
    $('board-index').hidden = true;
    $('item-list-heading').hidden = false;
    this.status('Loading…');
    try {
      const [boards, assets, owner] = await Promise.all([this.api(`${path}/boards`), this.api(`${path}/board-assets`), this.api(path)]);
      if (version !== this.loadVersion) return;
      this.boards = boards;
      this.assets = assets;
      this.ownerTitle = owner.title;
      $('board-owner').textContent = owner.title;
      this.renderList();
      this.status('');
      if (!this.readOnly) this.notice('');
      history.replaceState(null, '', `?item=${encodeURIComponent(this.itemId)}`);
      return true;
    } catch (error) {
      this.status('Could not load boards');
      this.notice(error.message + ' Reload to retry.');
    }
  }

  status(text) {
    $('status').textContent = text;
    $('retry').hidden = !(text.startsWith("Couldn't save") && (!this.readOnly || this.draftSnapshot?.capture));
    $('recovery').hidden = !this.saveState?.conflict;
    $('quick-capture').disabled = !!(this.saveState?.dirty || this.capturing);
  }

  async canLeave() {
    if (this.capturing) return false;
    return !(this.saveState?.dirty || this.uploads.some(u => u.state === 'uploading'))
      || await this.askConfirm(
        'Unsaved changes or uploads are still here. Leave this board anyway?',
        'Leave board'
      );
  }

  renderList() {
    $('boards').replaceChildren();
    $('switcher').replaceChildren();
    if (!this.boards.length && this.itemId) $('boards').append(el('p', 'No visual boards for this item yet.'));
    this.boards.forEach(board => {
      const option = el('option', board.name);
      option.value = board.id;
      $('switcher').append(option);
      const card = el('article', undefined, 'board-card');
      const open = action('', () => this.open(board.id), 'board-open');
      open.setAttribute('aria-label', `Open ${board.name}`);
      const preview = el('div', undefined, 'board-preview');
      for (const o of board.objects.slice(-3)) {
        if (o.type === 'image') {
          const a = board.assets.find(a => a.key === o.asset_key);
          if (a) {
            const img = el('img');
            img.src = a.file_url;
            img.alt = '';
            preview.append(img);
          }
        } else {
          const sample = el('span', o.type === 'text' ? o.text : o.color);
          if (o.type === 'swatch') {
            sample.style.backgroundColor = o.color;
            sample.style.padding = '24px';
          }
          preview.append(sample);
        }
      }
      open.append(preview, el('h2', board.name), el('p', `${board.objects.length} objects · ${new Date(board.updated_at).toLocaleDateString()}`));
      card.append(open);
      const menu = el('div', undefined, 'board-menu action-disclosure edit');
      const choices = el('div', undefined, 'popover');
      choices.id = `board-actions-${board.id}`;
      choices.hidden = true;
      const toggle = action('•••', () => setActionMenu(menu, choices.hidden));
      toggle.setAttribute('aria-label', `Manage ${board.name}`);
      toggle.setAttribute('aria-expanded', 'false');
      toggle.setAttribute('aria-controls', choices.id);
      toggle.title = `Manage ${board.name}`;
      for (const verb of ['Rename', 'Duplicate', 'Delete']) {
        const choice = action(verb, () => {
          setActionMenu(menu, false, true);
          this.manage(board, verb);
        });
        choices.append(choice);
      }
      menu.append(toggle, choices);
      card.append(menu);
      $('boards').append(card);
    });
  }

  async manage(board, verb) {
    if (this.readOnly) return;
    try {
      if (verb === 'Delete') {
        if (!(await this.askConfirm(`Delete “${board.name}”? Source images will be kept.`, 'Delete board')) || this.readOnly) return;
        await this.api(this.path(`/boards/${board.id}?revision=${board.revision}`), {
          method: 'DELETE'
        });
        this.storeDraft(null, this.draftKey(board.id));
      } else {
        const name = await this.askName(verb === 'Rename' ? 'Board name' : 'Name for the board copy', verb === 'Rename' ? board.name : `${board.name} copy`);
        if (!name?.trim() || this.readOnly) return;
        const payload = {
          ...this.payload(board), name: name.trim()
        };
        if (verb === 'Rename') payload.revision = board.revision;
        await this.api(this.path(`/boards/${board.id}${verb === 'Duplicate' ? '/copy' : ''}`), {
          method: verb === 'Duplicate' ? 'POST' : 'PUT', body: JSON.stringify(payload)
        });
      }
      await this.loadItemBoards();
      await this.loadCatalog();
    } catch (error) {
      this.notice(error.status === 409 ? 'This board changed elsewhere. Reload the list before managing it; no changes were overwritten.' : error.message);
    }
  }

  async create() {
    if (this.readOnly || !this.itemId || !(await this.canLeave())) return;
    const name = await this.askName('Name your visual board');
    if (!name?.trim() || this.readOnly) return;
    try {
      const board = await this.api(this.path('/boards'), {
        method: 'POST', body: JSON.stringify({
          name: name.trim()
        })
      });
      if (window.BroadcastChannel) {
        try {
          // Notify other tabs only after the server has confirmed creation.
          const channel = new window.BroadcastChannel('ideadock:board-created');
          channel.postMessage(board.item_id);
          channel.close();
        } catch {
          // Notification is optional. Other tabs refresh on focus or visibility as well.
        }
      }
      this.boards.push(board);
      this.renderList();
      this.accept(board);
      await this.loadCatalog();
    }
    catch (error) {
      this.notice(error.message);
    }
  }

  async open(id, itemId = this.itemId) {
    if (!(await this.canLeave())) {
      $('switcher').value = this.board?.id;
      $('board-results').value = this.board?.id || '';
      return;
    }
    clearTimeout(this.timer);
    const version = ++this.loadVersion;
    try {
      const path = `/api/items/${encodeURIComponent(itemId)}`;
      const [board, assets, boards, owner] = await Promise.all([this.api(`${path}/boards/${encodeURIComponent(id)}`), this.api(`${path}/board-assets`), this.api(`${path}/boards`), this.api(path)]);
      if (version === this.loadVersion) {
        // Commit the new owner only after every request succeeds, keeping local
        // work and upload ownership intact when navigation fails.
        this.itemId = String(itemId);
        this.assets = assets;
        this.boards = boards;
        this.ownerTitle = owner.title;
        $('board-owner').textContent = owner.title;
        $('item-back').href = `/?item=${encodeURIComponent(itemId)}`;
        this.uploads = [];
        this.renderList();
        this.accept(board);
        this.offerDraft();
      }
    }
    catch (error) {
      if (version !== this.loadVersion) return;
      $('board-results').value = this.board?.id || '';
      $('switcher').value = this.board?.id || '';
      this.notice(error.message);
      if (this.saveState?.dirty && !this.saveState.conflict) this.schedule();
    }
  }

  accept(board) {
    if ($('capture-dialog').open) $('capture-dialog').close();
    this.board = board;
    this.saveState = new C.SaveState(board.revision);
    this.draftSnapshot = null;
    this.draftWarning('');
    this.history = new C.History();
    this.selected.clear();
    this.latest = null;
    this.tool = 'select';
    this.sampling = false;
    this.space = false;
    this.gesture = null;
    this.showSnapGuides();
    $('object-search').value = '';
    if (!$('add-object-actions').hidden) setActionMenu($('add-object'), false);
    $('list').hidden = true;
    $('workspace').hidden = false;
    $('switcher').value = board.id;
    history.replaceState(null, '', `?item=${encodeURIComponent(this.itemId)}&board=${board.id}`);
    $('board-results').value = board.id;
    $('new-board').disabled = this.readOnly;
    this.status('Saved');
    this.renderDeck();
    this.render();
    this.tools();
    if (this.readOnly) {
      this.editView = C.clone(board.view);
      this.fit(false);
    }
  }

  mode() {
    const viewOnlyNotice = 'Use Quick capture on an open board to add a photo or note.';
    document.body.classList.toggle('view-only', this.readOnly);
    $('view-only').hidden = !this.readOnly;
    $('quick-capture').hidden = !this.readOnly;
    $('keep-copy').hidden = this.readOnly && !this.draftSnapshot?.capture;
    this.status($('status').textContent);
    $('new-board').disabled = !this.itemId || this.readOnly;
    if (this.readOnly) {
      // Browsing uses a temporary camera. Shrinking the window must not save
      // a fit/pan/zoom operation over the last editable canvas view.
      if (this.board) this.editView = C.clone(this.board.view);
      if (this.gesture?.objects) this.board.objects = this.gesture.objects;
      if ($('name-dialog').open) $('name-cancel').click();
      if ($('confirm-dialog').open) $('confirm-cancel').click();
      this.sampling = false;
      this.gesture = null;
      this.showSnapGuides();
      $('deck').hidden = true;
      $('editor').close();
      this.notice(viewOnlyNotice);
      if (this.board) this.fit(false);
    } else if (this.board && this.editView) {
      if ($('capture-dialog').open && !this.capturing) $('capture-dialog').close();
      this.board.view = this.editView;
      this.editView = null;
      this.view();
      if (this.saveState?.dirty) this.schedule();
    }
    if (!this.readOnly && $('message').textContent === viewOnlyNotice) this.notice('');
    $('deck-toggle').setAttribute('aria-expanded', String(!$('deck').hidden));
    $('canvas').setAttribute('aria-label', this.readOnly
      ? 'Canvas. View only. Drag to pan; use zoom controls to inspect.'
      : 'Canvas. Arrow keys move selected objects; Space-drag pans.');
    this.tools();
  }

  mark(capture = false) {
    this.saveState.edit();
    // Capture completed edits immediately, before the autosave delay or any reload.
    this.draftSnapshot = { revision: this.saveState.revision, payload: this.payload() };
    if (capture) {
      this.draftSnapshot.capture = true;
      // Browsing on a phone uses a temporary view. A capture saves objects only
      // against the previous desktop camera, even if the phone has panned.
      this.draftSnapshot.payload.view = C.clone(this.editView || this.board.view);
    }
    this.storeDraft(this.draftSnapshot);
    this.status('Unsaved changes');
    this.schedule();
  }

  schedule() {
    clearTimeout(this.timer);
    if (!this.saveState.conflict) this.timer = setTimeout(() => this.save(), 650);
    else this.status('Saved version changed — local edits retained');
  }

  change(fn) {
    if (!this.editable()) return;
    this.history.push(this.board.objects);
    fn();
    this.mark();
    this.render();
  }

  async save() {
    if (!this.board || (this.readOnly && !this.draftSnapshot?.capture)
      || !this.saveState?.dirty || this.saveState.conflict || this.saving) return;
    // Capture identity and generation: late responses from a previous board
    // must never overwrite the current workspace or acknowledge newer edits.
    const board = this.board, state = this.saveState, generation = state.generation;
    const draft = this.draftSnapshot, draftKey = this.draftKey(board.id);
    this.saving = true;
    this.status('Saving…');
    try {
      const saved = await this.api(this.path(`/boards/${board.id}`), {
        method: 'PUT', body: JSON.stringify({
          ...(draft?.payload || this.payload(board)), revision: state.revision
        })
      });
      if (this.board !== board) {
        // An acknowledgement may clean up its own stored snapshot, never a newer
        // draft or a draft the user is currently reviewing for the same board.
        if (draft && (!this.board || this.draftKey() !== draftKey)) {
          try {
            const storage = window.sessionStorage;
            if (storage.getItem(draftKey) === JSON.stringify(draft)) storage.removeItem(draftKey);
          } catch {
            // Preserve the stored draft if the browser denies access.
          }
        }
        return;
      }
      state.acknowledge(generation, saved.revision);
      board.revision = saved.revision;
      if (this.draftSnapshot) {
        // A response for older edits advances the base revision of the newer draft.
        this.draftSnapshot = state.dirty
          ? { ...this.draftSnapshot, revision: saved.revision }
          : null;
        this.storeDraft(this.draftSnapshot);
      }
      const index = this.boards.findIndex(b => b.id === board.id);
      if (index >= 0) this.boards[index] = saved;
      this.status(state.dirty ? 'Unsaved changes' : 'Saved');
    } catch (error) {
      if (this.board !== board) return;
      if (error.status === 409) {
        state.conflict = true;
        this.latest = error.detail.latest;
        this.status('Saved version changed — local edits retained');
        this.showRecovery();
      } else this.status("Couldn't save — your changes are still here");
    } finally {
      this.saving = false;
      // A different board may have become dirty while this request held the
      // single save slot; its expired timer must not strand those edits.
      if (this.saveState?.dirty && !this.saveState.conflict && (this.board !== board || $('status').textContent === 'Unsaved changes')) this.schedule();
    }
  }

  showRecovery() {
    if (!this.saveState?.conflict) return;
    $('comparison').hidden = true;
    $('replace').hidden = true;
    $('keep-copy').hidden = this.readOnly && !this.draftSnapshot?.capture;
    $('recovery-error').textContent = '';
    if (!$('conflict').open) $('conflict').showModal();
    $($('keep-copy').hidden ? 'open-latest' : 'keep-copy').focus();
  }

  async recover(choice) {
    const canCopyCapture = choice === 'copy' && this.draftSnapshot?.capture;
    if (!this.saveState?.conflict || (this.readOnly && !canCopyCapture && !['latest', 'compare'].includes(choice))) return;
    const local = this.board, generation = this.saveState.generation, wasOpen = $('conflict').open;
    const draftKey = this.draftKey(local.id);
    // A recovery request may finish after its dialog was dismissed. Preserve
    // the workspace if the user has resumed editing or left that recovery UI.
    const stillCurrent = () => this.board === local && this.saveState.generation === generation && (!wasOpen || $('conflict').open);
    try {
      if (choice === 'copy') {
        const name = await this.askName('Name for your local board copy', `${local.name} copy`);
        if (!name?.trim() || (this.readOnly && !canCopyCapture) || !stillCurrent()) return;
        const copied = await this.api(this.path(`/boards/${local.id}/copy`), {
          method: 'POST', body: JSON.stringify({
            ...(canCopyCapture ? this.draftSnapshot.payload : this.payload()), name: name.trim()
          })
        });
        if (!stillCurrent()) {
          this.notice('Your copy was saved. Local edits remain here; reopen recovery when ready.');
          await this.loadCatalog();
          return;
        }
        this.boards.push(copied);
        this.renderList();
        $('conflict').close();
        this.accept(copied);
        this.storeDraft(null, draftKey);
        await this.loadCatalog();
      } else if (choice === 'latest') {
        if (!(await this.askConfirm('Discard your local edits and open the latest saved board?', 'Open latest'))) return;
        // Refresh the reusable library with the recovered composition. Commit
        // neither result until both reads succeed and recovery is still active.
        const [latest, assets] = await Promise.all([
          this.api(this.path(`/boards/${local.id}`)),
          this.api(this.path('/board-assets'))
        ]);
        if (!stillCurrent()) return;
        this.assets = assets;
        this.boards = this.boards.map(board => board.id === latest.id ? latest : board);
        this.renderList();
        $('conflict').close();
        this.accept(latest);
        this.storeDraft(null, draftKey);
        await this.loadCatalog();
      } else if (choice === 'compare') {
        this.latest = await this.api(this.path(`/boards/${local.id}`));
        $('comparison').replaceChildren(
          this.comparison(local, 'Your local version'),
          this.comparison(this.latest, `Latest saved · revision ${this.latest.revision}`)
        );
        $('comparison').hidden = false;
        $('replace').hidden = this.readOnly;
      } else if (choice === 'replace' && !$('comparison').hidden) {
        if (!(await this.askConfirm(
          `Replace saved revision ${this.latest.revision} of “${this.latest.name}” with your local version?`,
          'Replace latest'
        )) || this.readOnly) return;
        const saved = await this.api(this.path(`/boards/${local.id}`), {
          method: 'PUT', body: JSON.stringify({
            ...this.payload(), revision: this.latest.revision
          })
        });
        if (!stillCurrent()) {
          this.notice('The confirmed version was saved. Your current local edits remain here. Compare again before replacing.');
          await this.loadCatalog();
          return;
        }
        this.boards = this.boards.map(board => board.id === saved.id ? saved : board);
        this.renderList();
        $('conflict').close();
        this.accept(saved);
        this.storeDraft(null, draftKey);
        // Recovery can create or rename a board; refresh the global chooser too.
        await this.loadCatalog();
      }
    } catch (error) {
      // Failed recovery retains the entire local board and conflict pause. A
      // further concurrent edit requires a fresh comparison before replacement.
      $('recovery-error').textContent = `${error.message} Your local edits are still here. Try again.`;
      if (error.status === 409) {
        this.latest = error.detail.latest;
        $('replace').hidden = true;
        $('comparison').hidden = true;
      }
    }
  }

  comparison(board, title) {
    const section = el('section');
    section.append(el('h3', title), el('p', board.name));
    const preview = el('div', undefined, 'compare-preview'), view = C.fit(board.objects, 250, 160);
    board.objects.forEach(o => {
      const n = this.objectNode(o, board.assets);
      n.style.transformOrigin = '0 0';
      n.style.left = `${o.x * view.zoom + view.x}px`;
      n.style.top = `${o.y * view.zoom + view.y}px`;
      n.style.transform = `scale(${view.zoom})`;
      n.removeAttribute('tabindex');
      preview.append(n);
    });
    section.append(preview, el('p', `${board.objects.length} objects · view ${Math.round(board.view.zoom * 100)}%`));
    const details = el('details'), summary = el('summary', 'Inspect object positions and content');
    details.append(summary);
    board.objects.forEach(o => details.append(el(
      'p',
      `${o.type}: ${o.text || o.color || o.asset_key} · x ${o.x.toFixed(1)}, y ${o.y.toFixed(1)} · ${o.width.toFixed(1)} × ${o.height.toFixed(1)}`
    )));
    section.append(details);
    return section;
  }

  renderDeck() {
    const focusedAsset = document.activeElement?.dataset.assetKey;
    const focusedAdd = document.activeElement?.classList.contains('asset-add');
    const scroll = $('deck').scrollTop, query = $('search').value.toLowerCase();
    const grid = $('asset-grid');
    const labels = imageLabels(this.assets);
    const matches = this.assets.filter(a =>
      [a.original_filename, imageLabel(a), a.caption || '', a.source_name].join(' ').toLowerCase().includes(query)
    );
    // Reconcile the preview after filtering or replacing the owner's library.
    const preview = matches.find(a => a.key === this.asset?.key) || null;
    this.asset = preview;
    grid.replaceChildren();
    matches.forEach(a => {
      const tile = el('div', undefined, 'asset-tile');
      const label = labels.get(a.key);
      const button = action('', () => {
        this.asset = a;
        this.renderDeck();
      });
      button.setAttribute('aria-pressed', String(a.key === preview?.key));
      button.dataset.assetKey = a.key;
      if (label !== a.original_filename) button.title = a.original_filename;
      const img = el('img');
      img.src = a.file_url;
      img.alt = '';
      button.append(img, el('span', label));
      button.draggable = !this.readOnly;
      button.addEventListener('dragstart', event => {
        if (this.readOnly) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.setData('application/x-ideadock-asset', a.key);
      });
      // The preview and placement controls are siblings so both work by keyboard.
      const add = action('Add', () => this.place(a.key), 'asset-add edit');
      add.setAttribute('aria-label', `Add ${label} to board`);
      add.dataset.assetKey = a.key;
      tile.append(button, add);
      grid.append(tile);
    });
    if (!this.assets.length) grid.append(el('p', 'No item images yet. Upload an image, drop one on the canvas, or paste from your clipboard.'));
    else if (!grid.childElementCount) grid.append(el('p', 'No images match your search.'));
    $('asset-preview').replaceChildren();
    if (preview) {
      const img = el('img');
      img.src = preview.file_url;
      img.alt = preview.caption || preview.original_filename;
      $('asset-preview').append(
        img,
        el('p', preview.original_filename)
      );
      if (preview.caption) $('asset-preview').append(el('p', preview.caption));
      $('asset-preview').append(el('p', preview.source_name),
        action('Add to board', () => {
          if (this.asset === preview) this.place(preview.key);
        }, 'primary edit'));
    }
    if (focusedAsset) [...grid.querySelectorAll('[data-asset-key]')].find(n =>
      n.dataset.assetKey === focusedAsset && n.classList.contains('asset-add') === focusedAdd
    )?.focus({
      preventScroll: true
    });
    $('deck').scrollTop = scroll;
  }

  center() {
    const r = $('canvas').getBoundingClientRect();
    return C.point(r.width / 2, r.height / 2, this.board.view);
  }

  async place(key, position = null) {
    if (!this.editable()) return;
    const asset = this.assets.find(a => a.key === key);
    if (!asset) return;
    const board = this.board, p = position || this.center();
    const object = await this.imagePlacement(asset, p);
    // The image may finish decoding after a board or library change.
    if (!this.editable() || this.board !== board || !this.assets.some(a => a.key === key)) return;
    if (!board.assets.some(a => a.key === asset.key)) board.assets.push(asset);
    this.change(() => {
      board.objects.push(object);
      this.selected = new Set([object.id]);
    });
  }

  async imagePlacement(asset, center) {
    const img = new Image();
    try {
      img.src = asset.file_url;
      await img.decode();
    } catch {
      /* Missing images keep a useful placement and can recover on reload. */
    }
    const ratio = img.naturalWidth && img.naturalHeight ? img.naturalHeight / img.naturalWidth : .75;
    const width = Math.min(280, 400 / ratio), height = width * ratio;
    return {
      id: uid(), type: 'image', asset_key: asset.key, x: center.x - width / 2, y: center.y - height / 2, width, height
    };
  }

  async capture(file, text) {
    if (!this.readOnly || !this.board || this.saveState.dirty || this.capturing) return;
    if (!file && !text) {
      $('capture-status').textContent = 'Choose a photo or write a note.';
      return;
    }
    const board = this.board, loadVersion = this.loadVersion;
    const uploadPath = this.path('/board-assets');
    this.capturing = true;
    $('capture-submit').disabled = true;
    $('capture-cancel').disabled = true;
    $('capture-status').textContent = file ? 'Uploading photo…' : '';
    try {
      const box = C.bounds(board.objects);
      const x = box?.x ?? 0;
      let y = box ? box.bottom + 24 : 0;
      const additions = [];
      let asset;
      if (file) {
        const body = new FormData();
        body.append('file', file);
        asset = await this.api(uploadPath, { method: 'POST', body });
        const image = await this.imagePlacement(asset, { x: 0, y: 0 });
        additions.push({ ...image, x, y });
        y += image.height + 16;
      }
      // A late upload belongs to its original item and can never place into a
      // different board, even when a navigation was already in flight.
      if (this.board !== board || this.loadVersion !== loadVersion) return;
      if (text) additions.push({ id: uid(), type: 'text', text, x, y, width: 280, height: 320 });
      if (asset) {
        this.assets.push(asset);
        board.assets.push(asset);
        this.renderDeck();
      }
      this.history.push(board.objects);
      board.objects.push(...additions);
      this.selected = new Set(additions.map(object => object.id));
      this.mark(true);
      $('capture-dialog').close();
      // Reveal the new content even when it was appended to a large board. The
      // draft already holds the desktop view and Fit board still shows everything.
      if (this.readOnly) {
        const { width, height } = $('canvas').getBoundingClientRect();
        board.view = C.fit(additions, width, height);
      }
      this.render();
    } catch (error) {
      $('capture-status').textContent = error.message || 'Could not add this capture.';
    } finally {
      this.capturing = false;
      $('capture-submit').disabled = false;
      $('capture-cancel').disabled = false;
      this.status($('status').textContent);
    }
  }

  objectNode(o, assets, labels = null) {
    const asset = o.type === 'image' ? assets.find(a => a.key === o.asset_key) : null;
    const n = el('div', undefined, `object ${o.type}${labels && this.selected.has(o.id) ? ' selected' : ''}`);
    n.dataset.id = o.id;
    Object.assign(n.style, {
      left: `${o.x}px`, top: `${o.y}px`, width: `${o.width}px`, height: `${o.height}px`
    });
    if (labels) {
      n.tabIndex = 0;
      n.setAttribute('role', 'button');
      n.setAttribute('aria-pressed', String(this.selected.has(o.id)));
      const label = asset && labels.get(asset.key);
      n.setAttribute('aria-label', `${o.type}: ${o.text || o.color || label || 'Missing image'}`);
      if (asset && label !== asset.original_filename) n.title = asset.original_filename;
    }
    if (o.type === 'image') {
      const img = el('img');
      img.alt = asset?.caption || asset?.original_filename || 'Missing source image';
      const missing = () => {
        img.remove();
        n.prepend(el('span', 'Image unavailable — placement preserved', 'missing'));
      };
      img.addEventListener('error', missing);
      if (asset) {
        img.src = asset.file_url;
        n.append(img);
      } else missing();
    } else if (o.type === 'text') n.textContent = o.text;
    else {
      n.style.backgroundColor = o.color;
      n.title = o.color;
    }
    return n;
  }

  render() {
    if (!this.board) return;
    const activeId = document.activeElement?.closest('.object')?.dataset.id, handleActive = document.activeElement?.classList.contains('resize');
    const labels = imageLabels(this.board.assets);
    $('world').replaceChildren();
    this.board.objects.forEach(o => {
      const n = this.objectNode(o, this.board.assets, labels);
      if (!this.readOnly && this.selected.size === 1 && this.selected.has(o.id)) {
        const handle = action('↘', () => {}, 'resize');
        handle.setAttribute('aria-label', 'Resize proportionally with arrow keys or drag');
        handle.dataset.tip = 'Resize proportionally (Arrow keys; Shift for 10)';
        // Handles are compensated for zoom so their hit area remains 44 CSS px.
        handle.style.transform = `scale(${1 / this.board.view.zoom})`;
        n.append(handle);
      }
      $('world').append(n);
    });
    if (this.selected.size > 1) {
      const b = C.bounds(this.board.objects.filter(o => this.selected.has(o.id)));
      if (b) {
        const boundary = el('div', undefined, 'group-boundary');
        Object.assign(boundary.style, {
          left: `${b.x - 4}px`, top: `${b.y - 4}px`, width: `${b.right - b.x + 8}px`, height: `${b.bottom - b.y + 8}px`
        });
        $('world').append(boundary);
      }
      if (!this.hintDismissed) $('hint').hidden = false;
    }
    this.view();
    $('empty').hidden = !!this.board.objects.length;
    $('selection-tools').hidden = !this.selected.size;
    $('selection-count').textContent = `${this.selected.size} selected`;
    $('arrange').hidden = this.selected.size < 2;
    if (this.selected.size < 2) $('arrange-actions').hidePopover?.();
    for (const button of $('arrange-actions').querySelectorAll('[data-arrange$="-space"]')) {
      button.disabled = this.selected.size < 3;
    }
    $('edit-object').disabled = this.selected.size !== 1 || this.board.objects.find(o => this.selected.has(o.id))?.type === 'image';
    $('undo').disabled = !this.history.past.length;
    $('redo').disabled = !this.history.future.length;
    this.renderDetails(labels);
    if (activeId) {
      const n = [...$('world').children].find(n => n.dataset.id === activeId);
      (handleActive ? n?.querySelector('.resize') : n)?.focus({
        preventScroll: true
      });
    }
  }

  renderDetails(labels) {
    $('object-list').replaceChildren();
    if (!this.board) return;
    const query = ($('object-search').value || '').trim().toLowerCase();
    let matches = 0;
    this.board.objects.forEach(o => {
      const asset = this.board.assets.find(a => a.key === o.asset_key);
      const name = o.type === 'image'
        ? (asset ? labels.get(asset.key) : 'Unavailable image')
        : `${o.type}: ${o.text || o.color}`;
      const searchable = [name, asset?.original_filename, asset?.caption].join(' ').toLowerCase();
      if (!searchable.includes(query)) return;
      matches++;
      const b = action(name, () => this.revealObject(o.id));
      if (asset && b.textContent !== asset.original_filename) b.title = asset.original_filename;
      b.setAttribute('aria-pressed', String(this.selected.has(o.id)));
      $('object-list').append(b);
      if (this.selected.has(o.id)) {
        $('object-list').append(el(
          'p',
          `${Math.round(o.width)} × ${Math.round(o.height)} · ${asset?.source_name || 'Board object'}`
        ));
      }
    });
    if (!matches) $('object-list').append(el('p', query ? 'No matching objects.' : 'No objects on this board.'));
  }

  view() {
    if (!this.board) return;
    const v = this.board.view;
    $('world').style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.zoom})`;
    $('zoom').textContent = `${Math.round(v.zoom * 100)}%`;
    $('world').querySelectorAll('.resize').forEach(h => h.style.transform = `scale(${1 / v.zoom})`);
    this.renderMap();
  }

  revealObject(id) {
    const object = this.board?.objects.find(o => o.id === id);
    if (!object) return;
    this.centerView(object.x + object.width / 2, object.y + object.height / 2);
    this.selected = new Set([id]);
    this.render();
    if (this.readOnly) this.showDetails(false);
    const node = [...$('world').children].find(n => n.dataset.id === id);
    node?.focus({ preventScroll: true });
  }

  showDetails(open) {
    $('details').hidden = !open;
    $('objects-toggle').setAttribute('aria-expanded', String(open));
    if (open) $('object-search').focus();
  }

  centerView(x, y) {
    const { width, height } = $('canvas').getBoundingClientRect();
    const zoom = this.board.view.zoom;
    this.board.view = { x: width / 2 - x * zoom, y: height / 2 - y * zoom, zoom };
    this.view();
    if (!this.readOnly) this.mark();
  }

  renderMap() {
    if (!this.board || $('board-map').hidden) return;
    const canvas = $('map-image');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const map = C.mapView(this.board.objects, canvas.width, canvas.height);
    this.mapView = map;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    $('board-map').disabled = !map;
    if (!map) return;
    for (const o of this.board.objects) {
      ctx.fillStyle = o.type === 'swatch' ? o.color : this.selected.has(o.id) ? '#5347d4' : '#8893a5';
      ctx.fillRect(o.x * map.zoom + map.x, o.y * map.zoom + map.y,
        Math.max(2, o.width * map.zoom), Math.max(2, o.height * map.zoom));
    }
    // Transform the main viewport into minimap pixels using the same world coordinates.
    const { width, height } = $('canvas').getBoundingClientRect();
    const view = this.board.view, corner = C.point(0, 0, view), ratio = map.zoom / view.zoom;
    ctx.strokeStyle = '#5347d4';
    ctx.lineWidth = 3;
    const left = corner.x * map.zoom + map.x, top = corner.y * map.zoom + map.y;
    // Clip the camera outline inside the minimap so it stays visible when zoomed out.
    const x1 = Math.max(2, left), y1 = Math.max(2, top);
    const x2 = Math.min(canvas.width - 2, left + width * ratio), y2 = Math.min(canvas.height - 2, top + height * ratio);
    if (x2 >= x1 && y2 >= y1) ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
  }

  jumpOnMap(event) {
    if (!this.mapView) return;
    if (event.detail === 0) {
      this.fit();
      return;
    }
    const canvas = $('map-image'), rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) * canvas.width / rect.width;
    const y = (event.clientY - rect.top) * canvas.height / rect.height;
    const point = C.point(x, y, this.mapView);
    this.centerView(point.x, point.y);
  }

  panFromMap(event) {
    const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const direction = arrows[event.key];
    if (!this.mapView || !Array.isArray(direction)) return;
    event.preventDefault();
    event.stopPropagation();
    const { width, height } = $('canvas').getBoundingClientRect();
    const center = this.center(), zoom = this.board.view.zoom;
    this.centerView(center.x + direction[0] * width / (4 * zoom), center.y + direction[1] * height / (4 * zoom));
  }

  tools() {
    $('select').setAttribute('aria-pressed', String(this.tool === 'select'));
    $('hand').setAttribute('aria-pressed', String(this.tool === 'hand'));
    $('canvas').classList.toggle('hand', this.readOnly || this.space || this.tool === 'hand');
    $('sampling').hidden = !this.sampling;
  }

  fit(save = true) {
    if (!this.board) return;
    const r = $('canvas').getBoundingClientRect();
    this.board.view = C.fit(this.board.objects, r.width, r.height);
    this.view();
    if (save && !this.readOnly) this.mark();
  }

  zoom(factor, x, y) {
    if (!this.board) return;
    const r = $('canvas').getBoundingClientRect();
    this.board.view = C.zoomAt(this.board.view, factor, x ?? r.width / 2, y ?? r.height / 2);
    this.view();
    if (!this.readOnly) this.mark();
  }

  select(id, shift) {
    if (shift) {
      this.selected.has(id) ? this.selected.delete(id) : this.selected.add(id);
    } else this.selected = new Set([id]);
    this.render();
  }

  remove() {
    this.change(() => {
      this.board.objects = this.board.objects.filter(o => !this.selected.has(o.id));
      this.selected.clear();
    });
  }

  duplicate() {
    this.change(() => {
      const copies = this.board.objects.filter(o => this.selected.has(o.id)).map(o => ({
        ...C.clone(o), id: uid(), x: o.x + 24, y: o.y + 24
      }));
      this.board.objects.push(...copies);
      this.selected = new Set(copies.map(o => o.id));
    });
  }

  layer(front) {
    this.change(() => {
      const yes = this.board.objects.filter(o => this.selected.has(o.id)), no = this.board.objects.filter(o => !this.selected.has(o.id));
      this.board.objects = front ? [...no, ...yes] : [...yes, ...no];
    });
  }

  arrange(command) {
    if (!this.editable() || this.selected.size < 2) return;
    const selected = this.board.objects.filter(o => this.selected.has(o.id));
    const arranged = C.arrange(selected, command);
    if (!arranged.some((o, i) => o.x !== selected[i].x || o.y !== selected[i].y)) return;
    const changes = new Map(arranged.map(o => [o.id, o]));
    this.change(() => {
      this.board.objects = this.board.objects.map(o => changes.get(o.id) || o);
    });
  }

  showSnapGuides(x = null, y = null) {
    const view = this.board?.view;
    $('snap-x').hidden = x === null;
    $('snap-y').hidden = y === null;
    if (x !== null) $('snap-x').style.left = `${x * view.zoom + view.x}px`;
    if (y !== null) $('snap-y').style.top = `${y * view.zoom + view.y}px`;
  }

  async exportBoard(format) {
    if (!this.board || this.exporting) return;
    const current = this.board;
    this.exporting = true;
    $('export').disabled = true;
    $('export').textContent = 'Exporting…';
    $('export-actions').hidePopover();
    try {
      // Freeze the composition now so edits or navigation during image decoding
      // cannot mix objects and assets from different snapshots.
      const { blob, missing } = await window.BoardExport.create(C.clone(current), format);
      const url = URL.createObjectURL(blob);
      const link = el('a');
      link.href = url;
      link.download = `${current.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').trim() || 'Board'}.${format}`;
      link.hidden = true;
      document.body.append(link);
      link.click();
      link.remove();
      // Give mobile download handlers time to read the generated object URL.
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      if (this.board === current && missing) this.notice('Export ready. Unavailable images were included as placeholders.');
    } catch (error) {
      if (this.board === current) this.notice(error.message || 'Could not export this board.');
    } finally {
      this.exporting = false;
      $('export').disabled = false;
      $('export').textContent = 'Export';
    }
  }

  undo(redo = false) {
    if (!this.editable()) return;
    this.board.objects = redo ? this.history.redo(this.board.objects) : this.history.undo(this.board.objects);
    this.selected.clear();
    this.mark();
    this.render();
  }

  edit(type) {
    if (!this.editable()) return;
    this.editing = type ? null : this.board.objects.find(o => this.selected.has(o.id));
    this.editType = type || this.editing?.type;
    if (!['text', 'swatch'].includes(this.editType)) return;
    const menu = $('add-object');
    if (!$('add-object-actions').hidden) setActionMenu(menu, false, true);
    $('editor-title').textContent = this.editType === 'text' ? 'Text label' : 'Color swatch';
    $('text-field').hidden = this.editType !== 'text';
    $('color-field').hidden = this.editType !== 'swatch';
    $('text-value').value = this.editing?.text || '';
    $('hex-value').value = this.editing?.color || '#635BFF';
    $('color-value').value = $('hex-value').value;
    $('color-error').textContent = '';
    $('editor').showModal();
    (this.editType === 'text' ? $('text-value') : $('hex-value')).focus();
  }

  commitEditor() {
    if (!this.editable()) return;
    const color = C.hex($('hex-value').value.trim());
    if (this.editType === 'swatch' && !color) {
      $('color-error').textContent = 'Enter a valid six-digit hex color, such as #635BFF. Previous color kept.';
      return;
    }
    const p = this.center(), object = this.editing || {
      id: uid(), type: this.editType, x: p.x - 100, y: p.y - 50, width: this.editType === 'text' ? 280 : 140, height: this.editType === 'text' ? 100 : 140
    };
    this.change(() => {
      if (this.editType === 'text') object.text = $('text-value').value;
      else object.color = color;
      if (!this.editing) this.board.objects.push(object);
      this.selected = new Set([object.id]);
    });
    $('editor').close();
  }

  sample(event, node) {
    if (!this.editable()) return;
    const image = node?.querySelector('img');
    if (!image?.naturalWidth) {
      this.notice('Choose a loaded image to sample a color.');
      return;
    }
    try {
      const r = image.getBoundingClientRect(), canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const pixel = ctx.getImageData(
        Math.min(canvas.width - 1, Math.max(0, Math.floor((event.clientX - r.left) / r.width * canvas.width))),
        Math.min(canvas.height - 1, Math.max(0, Math.floor((event.clientY - r.top) / r.height * canvas.height))),
        1,
        1
      ).data;
      const color = '#' + [...pixel].slice(0, 3).map(n => n.toString(16).padStart(2, '0')).join('').toUpperCase();
      const p = this.center();
      this.change(() => this.board.objects.push({
        id: uid(), type: 'swatch', color, x: p.x, y: p.y, width: 140, height: 140
      }));
      this.sampling = false;
      this.tools();
    }
    catch {
      this.notice('Could not sample this image. You can enter a color manually.');
    }
  }

  pointerDown(event) {
    if (!this.board) return;
    // Native canvas controls need their click target and default focus behavior.
    // Capturing their pointer retargets the click to the canvas. Resize handles
    // are buttons too, but deliberately participate in canvas gestures.
    if (event.target.closest('button:not(.resize), a, input, textarea, select')) return;
    if (event.pointerType === 'touch') {
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      // Keep two-finger navigation available on iPads in both responsive
      // modes. Their CSS viewport can exceed the small-screen breakpoint, but
      // pinch and two-finger pan remain navigation rather than board edits.
      if (this.pointers.size >= 2) {
        if (this.gesture?.objects) this.board.objects = this.gesture.objects;
        const points = [...this.pointers.values()].slice(0, 2);
        this.gesture = {
          kind: 'touch-navigation',
          midpoint: this.midpoint(points[0], points[1]),
          distance: this.distance(points[0], points[1]),
          view: C.clone(this.board.view)
        };
        event.preventDefault();
        return;
      }
      // On touch screens the first finger pans in browse mode. A second finger
      // upgrades that gesture to pinch navigation without ever editing objects.
      if (this.readOnly && this.pointers.size === 1) {
        this.gesture = {
          kind: 'pan',
          start: { x: event.clientX - $('canvas').getBoundingClientRect().left, y: event.clientY - $('canvas').getBoundingClientRect().top },
          view: C.clone(this.board.view)
        };
        event.preventDefault();
        return;
      }
      if (this.gesture?.kind === 'touch-navigation') this.gesture = null;
      if (this.readOnly) return;
    }
    if (![0, 1].includes(event.button)) return;
    const node = event.target.closest('.object'), r = $('canvas').getBoundingClientRect(), start = {
      x: event.clientX - r.left, y: event.clientY - r.top
    };
    if (this.sampling && !this.readOnly) {
      this.sample(event, node);
      return;
    }
    const pan = this.readOnly || event.button === 1 || this.space || this.tool === 'hand';
    if (pan) this.gesture = {
      kind: 'pan', start, view: C.clone(this.board.view)
    };
    else if (node) {
      const id = node.dataset.id;
      if (event.shiftKey) {
        this.select(id, true);
        return;
      }
      if (!this.selected.has(id)) this.select(id, false);
      this.gesture = {
        kind: event.target.closest('.resize') ? 'resize' : 'move', id, start, objects: C.clone(this.board.objects)
      };
    } else {
      this.gesture = {
        kind: 'marquee', start, previous: event.shiftKey ? [...this.selected] : []
      };
      if (!event.shiftKey) {
        this.selected.clear();
        this.render();
      }
    }
    event.preventDefault();
    $('canvas').setPointerCapture(event.pointerId);
    $('canvas').focus({
      preventScroll: true
    });
  }

  pointerMove(event) {
    const g = this.gesture;
    if (!g || !this.board) return;
    if (event.pointerType === 'touch' && this.pointers.has(event.pointerId)) {
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (g.kind === 'touch-navigation' && this.pointers.size >= 2) {
        const points = [...this.pointers.values()].slice(0, 2), r = $('canvas').getBoundingClientRect();
        const midpoint = this.midpoint(points[0], points[1]);
        const localMidpoint = { x: midpoint.x - r.left, y: midpoint.y - r.top };
        const startMidpoint = { x: g.midpoint.x - r.left, y: g.midpoint.y - r.top };
        const scale = Math.max(.05, Math.min(5, g.view.zoom * this.distance(points[0], points[1]) / g.distance)) / g.view.zoom;
        const anchored = C.zoomAt(g.view, scale, startMidpoint.x, startMidpoint.y);
        this.board.view = {
          ...anchored,
          x: anchored.x + localMidpoint.x - startMidpoint.x,
          y: anchored.y + localMidpoint.y - startMidpoint.y
        };
        this.view();
        return;
      }
      if (g.kind === 'pan' && this.readOnly && this.pointers.size === 1) {
        const r = $('canvas').getBoundingClientRect();
        this.board.view = {
          ...g.view,
          x: g.view.x + event.clientX - r.left - g.start.x,
          y: g.view.y + event.clientY - r.top - g.start.y
        };
        this.view();
        return;
      }
    }
    const r = $('canvas').getBoundingClientRect(), now = {
      x: event.clientX - r.left, y: event.clientY - r.top
    }, dx = now.x - g.start.x, dy = now.y - g.start.y;
    g.moved = g.moved || Math.abs(dx) + Math.abs(dy) > 2;
    if (!g.moved) return;
    if (g.kind === 'pan') {
      this.board.view = {
        ...g.view, x: g.view.x + dx, y: g.view.y + dy
      };
      this.view();
    } else if (!this.editable()) return;
    else if (g.kind === 'marquee') {
      Object.assign($('marquee').style, {
        left: `${Math.min(g.start.x, now.x)}px`, top: `${Math.min(g.start.y, now.y)}px`, width: `${Math.abs(dx)}px`, height: `${Math.abs(dy)}px`
      });
      $('marquee').hidden = false;
      this.selected = new Set(C.marquee(
        this.board.objects,
        C.point(g.start.x, g.start.y, this.board.view),
        C.point(now.x, now.y, this.board.view),
        g.previous
      ));
      this.render();
    } else {
      const zoom = this.board.view.zoom;
      let move = { dx: dx / zoom, dy: dy / zoom, x: null, y: null };
      if (g.kind === 'move' && this.snapEnabled && !event.altKey) {
        const moving = g.objects.filter(o => this.selected.has(o.id));
        const stationary = g.objects.filter(o => !this.selected.has(o.id));
        // Keep the snap distance constant on screen at every zoom level.
        move = C.snapMove(moving, stationary, move.dx, move.dy, 6 / zoom);
      }
      this.showSnapGuides(move.x, move.y);
      this.board.objects = g.objects.map(o =>
        g.kind === 'resize' && o.id === g.id
          ? C.resize(o, move.dx)
          : g.kind === 'move' && this.selected.has(o.id)
            ? {
              ...o,
              x: o.x + move.dx,
              y: o.y + move.dy
            }
            : o
      );
      this.render();
    }
  }

  midpoint(a, b) {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  pointerUp(event) {
    if (event?.pointerType === 'touch') {
      if (event.type === 'pointercancel') {
        this.pointers.clear();
        this.gesture = null;
        $('marquee').hidden = true;
        return;
      }
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.gesture?.kind === 'touch-navigation' && this.pointers.size >= 2) {
        const points = [...this.pointers.values()].slice(0, 2), r = $('canvas').getBoundingClientRect();
        const midpoint = this.midpoint(points[0], points[1]);
        const localMidpoint = { x: midpoint.x - r.left, y: midpoint.y - r.top };
        const startMidpoint = { x: this.gesture.midpoint.x - r.left, y: this.gesture.midpoint.y - r.top };
        const end = this.gesture;
        const pinchZoom = Math.max(.05, Math.min(5, end.view.zoom * this.distance(points[0], points[1]) / end.distance));
        const view = C.zoomAt(end.view, pinchZoom / end.view.zoom, startMidpoint.x, startMidpoint.y);
        this.board.view = {
          ...view,
          x: view.x + localMidpoint.x - startMidpoint.x,
          y: view.y + localMidpoint.y - startMidpoint.y
        };
        this.view();
      }
      this.pointers.delete(event.pointerId);
      if (this.gesture?.kind === 'touch-navigation') {
        if (this.readOnly && this.pointers.size === 1) {
          const [pointer] = this.pointers.values();
          const r = $('canvas').getBoundingClientRect();
          this.gesture = {
            kind: 'pan', start: { x: pointer.x - r.left, y: pointer.y - r.top },
            view: C.clone(this.board.view)
          };
        } else this.gesture = null;
        $('marquee').hidden = true;
        return;
      }
    }
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    $('marquee').hidden = true;
    this.showSnapGuides();
    if (g.moved && !this.readOnly && g.kind !== 'marquee') {
      if (g.objects) {
        // A snapped drag can land exactly where it started. Leave undo and the
        // saved revision alone unless the resulting geometry really changed.
        const moved = this.board.objects.some((o, i) => {
          const previous = g.objects[i];
          return o.x !== previous.x || o.y !== previous.y || o.width !== previous.width || o.height !== previous.height;
        });
        if (!moved) return;
        this.history.push(g.objects);
      }
      this.mark();
      this.render();
    }
  }

  key(event) {
    const disclosure = event.target.closest('.action-disclosure');
    if (disclosure) {
      // Keep workspace shortcuts out of the menu and return focus on dismissal.
      if (event.key === 'Escape' && !disclosure.lastElementChild.hidden) {
        event.preventDefault();
        setActionMenu(disclosure, false, true);
      }
      return;
    }
    if (event.key === 'Escape') {
      this.sampling = false;
      this.space = false;
      this.tools();
      return;
    }
    // Native controls in search, menus and dialogs must not trigger canvas edits.
    if (event.target.closest('#board-finder') || event.target.closest('.board-actions')
      || C.typing(event.target) || $('draft-dialog').open || $('conflict').open
      || $('editor').open || $('confirm-dialog').open || $('name-dialog').open
      || $('capture-dialog').open || !this.board) return;
    if (event.code === 'Space' && (
      event.target === $('canvas')
      || event.target === document.body
      || (event.target.closest('.object') && !event.target.closest('.resize'))
    )) {
      event.preventDefault();
      this.space = true;
      this.tools();
      return;
    }
    const object = event.target.closest('.object');
    if ((event.key === 'Enter' || event.key === ' ') && object && !event.target.closest('.resize')) {
      event.preventDefault();
      this.select(object.dataset.id, event.shiftKey);
      return;
    }
    if (!this.editable()) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      this.undo(event.shiftKey);
      return;
    }
    // After Add, focus stays in the library so users can add another image.
    if (!this.selected.size || event.target.closest('#deck')) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      this.remove();
    }
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1, delta = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -step : step;
      this.change(() => {
        this.board.objects = this.board.objects.map(o => !this.selected.has(o.id) ? o : event.target.closest('.resize') ? C.resize(o, delta) : {
          ...o,
          x: o.x + (event.key.includes('Left') || event.key.includes('Right') ? delta : 0),
          y: o.y + (event.key.includes('Up') || event.key.includes('Down') ? delta : 0)
        });
      });
    }
  }

  async upload(files, position = null) {
    if (!this.editable()) return;
    const board = this.board, itemId = this.itemId;
    for (const file of files) {
      if (!this.editable() || this.board !== board) break;
      const record = {
        file, position, name: file.name, state: 'uploading', progress: 0, itemId, board
      };
      this.uploads.push(record);
      this.renderUploads();
      await this.uploadOne(record);
    }
  }

  async uploadOne(record) {
    if (!this.editable() || this.board !== record.board || this.itemId !== record.itemId) return;
    record.state = 'uploading';
    record.progress = 0;
    this.renderUploads();
    try {
      const asset = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest(), body = new FormData();
        body.append('file', record.file);
        xhr.open('POST', `/api/items/${record.itemId}/board-assets`);
        xhr.responseType = 'json';
        xhr.timeout = 120000;
        xhr.upload.onprogress = event => {
          if (event.lengthComputable) record.progress = Math.round(event.loaded / event.total * 100);
          this.renderUploads();
        };
        xhr.onload = () => xhr.status >= 200 && xhr.status < 300
          ? resolve(xhr.response)
          : reject(new Error(typeof xhr.response?.detail === 'string' ? xhr.response.detail : 'Upload failed.'));
        xhr.onerror = xhr.ontimeout = () => reject(new Error('Upload failed. Check your connection and retry.'));
        xhr.send(body);
      });
      record.state = 'done';
      record.progress = 100;
      if (this.itemId === record.itemId) {
        if (!this.assets.some(a => a.key === asset.key)) this.assets.push(asset);
        this.renderDeck();
      }
      if (record.position && this.board === record.board) await this.place(asset.key, record.position);
    } catch (error) {
      record.state = 'error';
      record.error = error.message;
    }
    this.renderUploads();
  }

  renderUploads() {
    $('uploads').replaceChildren();
    this.uploads.forEach(record => {
      const n = el('div', undefined, 'upload-row');
      n.append(el('span', `${record.name}: ${
        record.state === 'done'
          ? 'Uploaded'
          : record.state === 'error'
            ? record.error
            : record.progress === 100
              ? 'Processing…'
              : `${record.progress}%`
      }`));
      if (record.state === 'uploading') {
        const progress = el('progress');
        progress.max = 100;
        progress.value = record.progress;
        progress.setAttribute('aria-label', `Uploading ${record.name}`);
        n.append(progress);
      }
      if (record.state === 'error') n.append(action('Retry upload', () => this.uploadOne(record), 'edit'));
      $('uploads').append(n);
    });
  }

  bind() {
    const bind = (id, fn) => $(id).addEventListener('click', fn);
    bind('new-board', () => this.create());
    bind('workspace-new', () => this.create());
    bind('retry', () => this.save());
    bind('recovery', () => this.showRecovery());
    bind('restore-draft', () => this.resolveDraft(true));
    bind('discard-draft', () => this.resolveDraft(false));
    $('draft-dialog').addEventListener('cancel', event => event.preventDefault());
    $('board-search').addEventListener('input', () => this.loadCatalog());
    bind('board-search-retry', () => this.loadCatalog());
    bind('board-index-retry', () => this.loadBoardIndex());
    $('board-results').addEventListener('change', async () => {
      const board = this.catalog.find(board => String(board.id) === $('board-results').value);
      if (!board) return;
      await this.open(board.id, board.item_id);
      // Failed or cancelled navigation keeps search available for another choice.
      if (this.board?.id === board.id && String(this.itemId) === String(board.item_id)) $('board-finder').hidePopover?.();
    });
    $('switcher').addEventListener('change', () => this.open($('switcher').value));
    bind('back', async () => {
      if (!(await this.canLeave())) return;
      clearTimeout(this.timer);
      await this.loadItemBoards();
    });
    bind('deck-toggle', () => {
      $('deck').hidden = !$('deck').hidden;
      $('deck-toggle').setAttribute('aria-expanded', String(!$('deck').hidden));
    });
    bind('add-image', () => {
      if (!this.editable()) return;
      $('deck').hidden = false;
      $('deck-toggle').setAttribute('aria-expanded', 'true');
      $(this.assets.length ? 'search' : 'upload').focus();
    });
    bind('add-object-toggle', () => setActionMenu($('add-object'), $('add-object-actions').hidden));
    bind('objects-toggle', () => this.showDetails($('details').hidden));
    $('object-search').addEventListener('input', () => this.renderDetails(imageLabels(this.board.assets)));
    $('object-search').addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      $('object-list').querySelector('button')?.click();
    });
    bind('export-png', () => this.exportBoard('png'));
    bind('export-pdf', () => this.exportBoard('pdf'));
    bind('quick-capture', () => {
      if (!this.readOnly || !this.board || this.saveState.dirty) return;
      $('capture-form').reset();
      $('capture-status').textContent = '';
      $('capture-dialog').showModal();
    });
    bind('capture-cancel', () => $('capture-dialog').close());
    $('capture-dialog').addEventListener('cancel', event => {
      if (this.capturing) event.preventDefault();
    });
    $('capture-form').addEventListener('submit', event => {
      event.preventDefault();
      this.capture($('capture-photo').files[0], $('capture-note').value.trim());
    });
    bind('details-close', () => {
      this.showDetails(false);
      $('objects-toggle').focus();
    });
    $('search').addEventListener('input', () => this.renderDeck());
    ['upload', 'empty-upload'].forEach(id => bind(id, () => {
      if (this.editable()) $('files').click();
    }));
    $('files').addEventListener('change', () => {
      this.upload([...$('files').files]);
      $('files').value = '';
    });
    ['text', 'empty-text'].forEach(id => bind(id, () => this.edit('text')));
    ['swatch', 'empty-swatch'].forEach(id => bind(id, () => this.edit('swatch')));
    bind('edit-object', () => this.edit());
    bind('editor-save', () => this.commitEditor());
    $('color-value').addEventListener('input', () => {
      $('hex-value').value = $('color-value').value;
    });
    bind('select', () => {
      this.tool = 'select';
      this.tools();
    });
    bind('hand', () => {
      this.tool = 'hand';
      this.tools();
    });
    bind('snap', () => {
      this.snapEnabled = !this.snapEnabled;
      $('snap').setAttribute('aria-pressed', String(this.snapEnabled));
    });
    $('arrange-actions').addEventListener('click', event => {
      const command = event.target.closest('[data-arrange]')?.dataset.arrange;
      if (!command) return;
      this.arrange(command);
      $('arrange-actions').hidePopover();
      $('arrange').focus();
    });
    bind('sample', () => {
      if (this.editable()) {
        this.sampling = true;
        this.tools();
        $('canvas').focus();
      }
    });
    bind('remove', () => this.remove());
    bind('duplicate', () => this.duplicate());
    bind('front-layer', () => this.layer(true));
    bind('back-layer', () => this.layer(false));
    bind('undo', () => this.undo());
    bind('redo', () => this.undo(true));
    bind('dismiss-hint', () => {
      this.hintDismissed = true;
      $('hint').hidden = true;
    });
    bind('zoom-in', () => this.zoom(1.2));
    bind('zoom-out', () => this.zoom(1 / 1.2));
    bind('fit', () => this.fit());
    bind('map-toggle', () => {
      $('board-map').hidden = !$('board-map').hidden;
      $('map-toggle').setAttribute('aria-expanded', String(!$('board-map').hidden));
      this.renderMap();
    });
    bind('board-map', event => this.jumpOnMap(event));
    $('board-map').addEventListener('keydown', event => this.panFromMap(event));
    // The viewport outline also changes when a sidebar opens or the window resizes.
    if (typeof ResizeObserver === 'function') {
      this.mapResize = new ResizeObserver(() => this.renderMap());
      this.mapResize.observe($('canvas'));
    }
    bind('keep-copy', () => this.recover('copy'));
    bind('open-latest', () => this.recover('latest'));
    bind('compare', () => this.recover('compare'));
    bind('replace', () => this.recover('replace'));
    bind('dismiss-conflict', () => $('conflict').close());
    $('canvas').addEventListener('pointerdown', e => this.pointerDown(e));
    $('canvas').addEventListener('pointermove', e => this.pointerMove(e));
    $('canvas').addEventListener('pointerup', e => this.pointerUp(e));
    $('canvas').addEventListener('pointercancel', e => this.pointerUp(e));
    $('canvas').addEventListener('wheel', event => {
      if (!this.board) return;
      event.preventDefault();
      const r = $('canvas').getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) this.zoom(Math.exp(-event.deltaY * .01), event.clientX - r.left, event.clientY - r.top);
      else {
        this.board.view.x -= event.deltaX;
        this.board.view.y -= event.deltaY;
        this.view();
        if (!this.readOnly) this.mark();
      }
    }, {
      passive: false
    });
    $('canvas').addEventListener('dragover', e => {
      if (this.editable()) e.preventDefault();
    });
    $('canvas').addEventListener('drop', e => {
      e.preventDefault();
      if (!this.editable()) return;
      const r = $('canvas').getBoundingClientRect(),
        p = C.point(e.clientX - r.left, e.clientY - r.top, this.board.view),
        key = e.dataTransfer.getData('application/x-ideadock-asset');
      if (key) this.place(key, p);
      else this.upload([...e.dataTransfer.files], p);
    });
    document.addEventListener('paste', e => {
      // Dialog input and ordinary text editing retain their native paste path.
      if (!this.editable() || C.typing(e.target) || document.querySelector('dialog[open]')) return;
      const files = [...(e.clipboardData?.items || [])]
      .filter(i => i.kind === 'file' && i.type.startsWith('image/'))
      .map(i => i.getAsFile()).filter(Boolean);
      if (files.length) {
        e.preventDefault();
        this.upload(files, this.center());
      }
    });
    document.addEventListener('keydown', e => this.key(e));
    document.addEventListener('focusout', event => {
      const menu = event.target.closest('.action-disclosure');
      // A missing destination can occur during a pointer click or window blur.
      // Close on a known focus transition without redirecting that focus.
      if (menu && !menu.lastElementChild.hidden && event.relatedTarget && !menu.contains(event.relatedTarget)) {
        setActionMenu(menu, false);
      }
    });
    document.addEventListener('keyup', e => {
      if (e.code === 'Space') {
        this.space = false;
        this.tools();
      }
    });
    window.addEventListener('blur', () => {
      this.space = false;
      this.pointers.clear();
      this.pointerUp();
      this.tools();
    });
    window.addEventListener('beforeunload', e => {
      if (this.capturing || this.saveState?.dirty || this.uploads.some(u => u.state === 'uploading')) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    matchMedia('(max-width: 899px)').addEventListener('change', e => {
      this.readOnly = e.matches;
      this.mode();
      this.render();
      this.renderDeck();
    });
  }
}
window.boardWorkspace = new BoardWorkspace();
