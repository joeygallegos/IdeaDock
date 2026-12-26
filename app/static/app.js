window.__ideaDockDebug = window.__ideaDockDebug || {
  seq: 0,
  instances: 0,
  events: [],
  pasteHandler: null,
  pasteListenerInstanceId: null,
  lastGlobalPasteFingerprint: "",
  lastGlobalPasteAt: 0,
};

window.ideaDockDebugDump = function ideaDockDebugDump() {
  return JSON.stringify(window.__ideaDockDebug.events.slice(-250), null, 2);
};

window.ideaDockDebugReset = function ideaDockDebugReset() {
  window.__ideaDockDebug.events = [];
  window.__ideaDockDebug.seq = 0;
  return "IdeaDock debug log cleared.";
};

const CAPTURE_DRAFT_KEY = "ideadock:capture-draft:v1";
// Match Item.title storage on MySQL, where SQLite would accept longer values.
const CAPTURE_TITLE_LIMIT = 255;

window.ideaDockApp = function ideaDockApp() {
  return {
    instanceId: null,
    captureText: "",
    captureEditVersion: 0,
    captureDraftWarning: "",
    captureLineTemplate: "Title text #epic1 #epic2 -type @entity !priority due:YYYY-MM-DD",
    captureAssistantPrompt: `Summarize this idea in one line like this:

Title text #epic1 #epic2 -type @entity !priority due:YYYY-MM-DD

RULES:
- Put the plain-English title first.
- Use only tokens that clearly apply.
- Valid types: -task, -idea, -note, -someday.
- Valid priorities: !low, !med, !high.
- Use one or more #epic tokens when the life areas are obvious.
- Use @entity for a person, company, vendor, service, or other external actor when mentioned.
- Use due:YYYY-MM-DD only if there is a real explicit date.
- Return only the final one-line capture string and nothing else.

EXAMPLE:
Call bank about payoff #money #house -task @chase !high due:2026-04-20`,
    preview: null,
    previewRequest: 0,
    captureResult: null,
    captureError: "",
    review: {
      inbox_count: 0,
      waiting_count: 0,
      overdue_count: 0,
      unassigned_count: 0,
      stale_count: 0,
      mood_board_item_count: 0,
    },
    items: [],
    itemsRequest: 0,
    itemSearchTimer: null,
    itemsLoading: false,
    itemsError: "",
    projectItems: [],
    itemBoards: [],
    itemBoardsLoading: false,
    itemBoardsError: "",
    itemBoardsRequest: 0,
    boardCreatedChannel: null,
    boardQuery: "",
    boardResults: [],
    boardSearchLoading: false,
    boardSearchError: "",
    boardSearchRequest: 0,
    epics: [],
    entities: [],
    selectedItem: null,
    focusMode: false,
    focusDraft: null,
    focusBaseline: "",
    focusOpener: null,
    focusSaveNotice: "",
    focusSaveError: "",
    lightboxAsset: null,
    isSaving: false,
    isFocusSaving: false,
    previewTimer: null,
    flashTimer: null,
    dragTargetItemId: null,
    uploadQueue: [],
    nextUploadId: 1,
    pasteHandler: null,
    recentPasteFingerprint: "",
    recentPasteAt: 0,
    statuses: ["inbox", "next", "doing", "waiting", "done"],
    itemTypes: ["task", "idea", "note", "someday"],
    priorities: ["low", "med", "high"],
    quickViews: [
      { id: "active", label: "Active" },
      { id: "inbox", label: "Inbox" },
      { id: "overdue", label: "Overdue" },
      { id: "done", label: "Done" },
    ],
    filters: {
      q: "",
      status_filter: "",
      item_type: "",
      priority: "",
      epic_id: "",
      entity_id: "",
      has_mood_board: "",
      due_state: "",
    },
    flash: {
      message: "",
      type: "success",
    },

    globalDebugState() {
      return window.__ideaDockDebug;
    },

    debugLog(label, payload = {}) {
      const debug = this.globalDebugState();
      const entry = {
        seq: ++debug.seq,
        at: new Date().toISOString(),
        label,
        instanceId: this.instanceId,
        payload,
      };
      debug.events.push(entry);
      if (debug.events.length > 400) {
        debug.events.shift();
      }
      console.debug("[IdeaDock]", label, entry);
      return entry;
    },

    async init() {
      this.filters.epic_id = new URLSearchParams(location.search).get("project") || "";
      this.restoreCaptureDraft();
      const debug = this.globalDebugState();
      this.instanceId = ++debug.instances;
      this.debugLog("init:start", {
        readyState: document.readyState,
        existingPasteListenerInstanceId: debug.pasteListenerInstanceId,
      });

      if (debug.pasteHandler) {
        document.removeEventListener("paste", debug.pasteHandler);
        this.debugLog("init:paste-listener-removed", {
          previousInstanceId: debug.pasteListenerInstanceId,
        });
      }

      this.pasteHandler = this.handlePasteEvent.bind(this);
      document.addEventListener("paste", this.pasteHandler);
      debug.pasteHandler = this.pasteHandler;
      debug.pasteListenerInstanceId = this.instanceId;
      this.debugLog("init:paste-listener-attached", {
        currentInstanceId: this.instanceId,
      });

      if (window.BroadcastChannel) {
        try {
          // The board tab uses noopener. A same-origin message refreshes the list
          // even if the dashboard has not received a window focus event.
          this.boardCreatedChannel = new window.BroadcastChannel("ideadock:board-created");
          this.boardCreatedChannel.onmessage = (event) => this.refreshBoardLists(event.data);
        } catch {
          // Window focus and visibility events also refresh the lists.
        }
      }
      await Promise.all([this.loadLookups(), this.loadSummary(), this.loadProjectOverview(), this.loadItems(), this.searchBoards()]);
      const itemId = new URLSearchParams(location.search).get("item");
      if (itemId) await this.openFocusModeForItem(itemId);
    },

    destroy() {
      this.boardCreatedChannel?.close();
    },

    async fetchJson(url, options = {}) {
      const response = await fetch(url, options);
      if (!response.ok) {
        let detail = "Request failed.";
        try {
          const body = await response.json();
          // Source-image safeguards return structured board references; keep the
          // affected names visible rather than displaying "[object Object]".
          if (typeof body.detail === "string") detail = body.detail;
          else if (body.detail?.message) {
            detail = body.detail.message;
            if (body.detail.boards?.length) detail += ` Used by: ${body.detail.boards.map(board => board.name).join(", ")}.`;
          }
        } catch (_error) {
          detail = response.statusText || detail;
        }
        throw new Error(detail);
      }

      if (response.status === 204) {
        return null;
      }
      return response.json();
    },

    async loadLookups() {
      try {
        const [epics, entities] = await Promise.all([
          this.fetchJson("/api/epics"),
          this.fetchJson("/api/entities"),
        ]);
        this.epics = epics;
        this.entities = entities;
      } catch (error) {
        this.showFlash(error.message, "error");
      }
    },

    async loadSummary() {
      try {
        this.review = await this.fetchJson("/api/review-summary");
      } catch (error) {
        this.showFlash(error.message, "error");
      }
    },

    async loadProjectOverview() {
      try {
        this.projectItems = await this.fetchJson("/api/items");
      } catch (error) {
        this.showFlash(error.message, "error");
      }
    },

    selectProject(epicId) {
      this.filters.epic_id = epicId ? String(epicId) : "";
      return this.loadItems();
    },

    currentQuickView() {
      const { status_filter, due_state } = this.filters;
      if (due_state) return due_state === "overdue" && !status_filter ? "overdue" : "";
      return status_filter || "active";
    },

    activeFilterLabels() {
      const { q, epic_id, status_filter, priority, item_type, entity_id, has_mood_board, due_state } = this.filters;
      const project = this.epics.find((epic) => String(epic.id) === epic_id);
      const entity = this.entities.find((entry) => String(entry.id) === entity_id);
      return [
        epic_id && `Project: ${project?.name || epic_id}`,
        q && `Search: ${q}`,
        status_filter && `Status: ${this.labelize(status_filter)}`,
        priority && `Priority: ${this.labelize(priority)}`,
        due_state && `Due date: ${this.labelize(due_state)}`,
        item_type && `Type: ${this.labelize(item_type)}`,
        entity_id && `Entity: ${entity?.name || entity_id}`,
        has_mood_board && (has_mood_board === "true" ? "Has images" : "No images"),
      ].filter(Boolean);
    },

    selectStatus(status) {
      // Done and overdue are mutually exclusive in the items API.
      if (status === "done" && this.filters.due_state === "overdue") this.filters.due_state = "";
      this.filters.status_filter = status;
      return this.loadItems();
    },

    async refreshBoardLists(createdForItem = null) {
      const catalog = this.searchBoards();
      const itemId = this.focusDraft?.id;
      if (this.focusMode && itemId && (createdForItem === null || String(itemId) === String(createdForItem))) {
        await this.loadItemBoards(itemId, true);
      }
      await catalog;
    },

    async loadItemBoards(itemId, keepExisting = false) {
      // Both tab activation and creation can start a refresh. Only the newest
      // request can update the list, and a same-item refresh keeps its current links.
      const request = ++this.itemBoardsRequest;
      if (!keepExisting) this.itemBoards = [];
      this.itemBoardsError = "";
      this.itemBoardsLoading = Boolean(itemId);
      if (!itemId) return;
      try {
        const boards = await this.fetchJson(`/api/items/${encodeURIComponent(itemId)}/boards`);
        if (request === this.itemBoardsRequest) this.itemBoards = boards;
      } catch (error) {
        if (request === this.itemBoardsRequest) this.itemBoardsError = error.message;
      } finally {
        if (request === this.itemBoardsRequest) this.itemBoardsLoading = false;
      }
    },

    async searchBoards() {
      const request = ++this.boardSearchRequest;
      this.boardResults = [];
      this.boardSearchLoading = true;
      this.boardSearchError = "";
      try {
        const boards = await this.fetchJson(`/api/boards?q=${encodeURIComponent(this.boardQuery)}`);
        if (request === this.boardSearchRequest) this.boardResults = boards;
      } catch (error) {
        if (request === this.boardSearchRequest) this.boardSearchError = error.message;
      } finally {
        if (request === this.boardSearchRequest) this.boardSearchLoading = false;
      }
    },

    openBoardResult(boardId) {
      const board = this.boardResults.find(board => String(board.id) === String(boardId));
      if (board) location.assign(this.boardUrl(board.item_id, board.id));
    },

    boardUrl(itemId, boardId) {
      if (!itemId || !boardId) return "#";
      return `/static/boards.html?item=${encodeURIComponent(itemId)}&board=${encodeURIComponent(boardId)}`;
    },

    boardCreateUrl(itemId) {
      // Alpine evaluates hidden editor bindings before an item is selected.
      if (!itemId) return "#";
      return `/static/boards.html?item=${encodeURIComponent(itemId)}&create=1`;
    },

    projectOpenCount(epicId) {
      return this.projectItems.filter((item) =>
        item.status !== "done" && this.itemEpics(item).some((epic) => epic.id === epicId)
      ).length;
    },

    activeEpics() {
      return this.epics.filter((epic) => this.projectOpenCount(epic.id) > 0);
    },

    projectOptionLabel(epic) {
      const openCount = this.projectOpenCount(epic.id);
      const highCount = this.projectHighCount(epic.id);
      return `${epic.name} — ${openCount} open${highCount ? `, ${highCount} high priority` : ""}`;
    },

    projectHighCount(epicId) {
      return this.projectItems.filter((item) =>
        item.status !== "done" && item.priority === "high" && this.itemEpics(item).some((epic) => epic.id === epicId)
      ).length;
    },

    queueItemSearch() {
      // Invalidate an active request as soon as the text changes, before the debounce starts another.
      this.itemsRequest++;
      this.itemsLoading = true;
      this.itemsError = "";
      window.clearTimeout(this.itemSearchTimer);
      this.itemSearchTimer = window.setTimeout(() => this.loadItems(), 250);
    },

    async loadItems(preferredItemId = null, preserveSelectionWhenMissing = false) {
      // An explicit filter change already includes the latest search text.
      if (this.itemSearchTimer !== null) {
        window.clearTimeout(this.itemSearchTimer);
        this.itemSearchTimer = null;
      }
      const request = ++this.itemsRequest;
      this.itemsLoading = true;
      this.itemsError = "";
      try {
        const params = new URLSearchParams();
        Object.entries(this.filters).forEach(([key, value]) => {
          if (value !== "" && value !== null && value !== undefined) {
            params.set(key, value);
          }
        });
        // The default report is active work. Selecting a specific status, including
        // Done, intentionally switches to that status instead.
        if (!this.filters.status_filter) {
          params.set("active_only", "true");
        }

        const url = params.toString() ? `/api/items?${params}` : "/api/items";
        const items = await this.fetchJson(url);
        // Search and view changes can complete in a different order than they started.
        if (request !== this.itemsRequest) return;
        this.items = items;

        // Refresh the report without changing the item bound to the editor.
        if (this.focusMode) return true;

        const currentId = preferredItemId || this.selectedItem?.id;
        if (currentId) {
          const match = this.items.find((item) => item.id === currentId);
          if (match) {
            await this.loadItem(match.id, true, request);
            return;
          }
          if (preserveSelectionWhenMissing) {
            return;
          }
        }

        if (!this.items.length) {
          this.selectedItem = null;
          return;
        }

        await this.loadItem(this.items[0].id, true, request);
      } catch (error) {
        if (request === this.itemsRequest) this.itemsError = error.message;
      } finally {
        if (request === this.itemsRequest) this.itemsLoading = false;
      }
    },

    async loadItem(itemId, preserveEditorSelection = false, listRequest = null) {
      try {
        const item = await this.fetchJson(`/api/items/${itemId}`);
        // A list request may have started before the editor opened.
        if (!preserveEditorSelection || (!this.focusMode && (listRequest === null || listRequest === this.itemsRequest))) {
          this.selectedItem = item;
        }
        return item;
      } catch (error) {
        if (listRequest === null || listRequest === this.itemsRequest) this.showFlash(error.message, "error");
        return null;
      }
    },

    restoreCaptureDraft() {
      try {
        this.captureText = window.sessionStorage?.getItem(CAPTURE_DRAFT_KEY) ?? "";
      } catch {
        // Storage can be blocked by browser settings. Capture still works in memory.
      }
      this.queuePreview();
    },

    storeCaptureDraft() {
      try {
        // Session storage recovers input after reload without sharing it across tabs.
        if (this.captureText) window.sessionStorage.setItem(CAPTURE_DRAFT_KEY, this.captureText);
        else window.sessionStorage.removeItem(CAPTURE_DRAFT_KEY);
        this.captureDraftWarning = "";
      } catch {
        this.captureDraftWarning = this.captureText
          ? "This draft could not be stored in your browser. Keep this tab open until you save it."
          : "Your browser could not remove the stored draft.";
      }
    },

    captureEdited() {
      this.captureEditVersion++;
      this.captureResult = null;
      this.captureError = "";
      this.storeCaptureDraft();
      this.queuePreview();
    },

    queuePreview() {
      window.clearTimeout(this.previewTimer);
      const request = ++this.previewRequest;
      const text = this.captureText;
      this.preview = null;
      if (!text.trim()) return;

      this.previewTimer = window.setTimeout(() => {
        this.loadPreview(text, request);
      }, 160);
    },

    fetchCapturePreview(text) {
      return this.fetchJson("/api/parser/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw_input: text }),
      });
    },

    async loadPreview(text, request) {
      try {
        const preview = await this.fetchCapturePreview(text);
        if (request === this.previewRequest && text === this.captureText) this.preview = preview;
      } catch {
        // Preview is optional while typing. Submission reports any connection failure.
      }
    },

    async submitCapture() {
      const text = this.captureText;
      if (this.isSaving || !text.trim()) {
        return;
      }

      this.isSaving = true;
      this.captureError = "";
      const editVersion = this.captureEditVersion;
      try {
        // The debounced preview may not have arrived. The server recognizes due
        // tokens and strips metadata before we check the database's title length.
        if (text.length > CAPTURE_TITLE_LIMIT || /(?:^|[\s\u001c-\u001f\u0085])due:/i.test(text)) {
          const preview = await this.fetchCapturePreview(text);
          // MySQL counts characters, so an emoji must count once.
          const validationError = preview.invalid_due_date
            ? "Enter a valid date using due:YYYY-MM-DD, or remove the due: token."
            : [...preview.title].length > CAPTURE_TITLE_LIMIT
              ? `Shorten the title to ${CAPTURE_TITLE_LIMIT} characters or fewer.`
              : "";
          if (validationError) {
            // A validation result belongs only to the version that was submitted.
            if (this.captureEditVersion === editVersion && this.captureText === text) {
              this.preview = preview;
              this.captureError = validationError;
            }
            return;
          }
        }
        const item = await this.fetchJson("/api/items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ raw_input: text }),
        });
        this.captureResult = { id: item.id, title: item.title };
        // Preserve newer typing, even if the user has reentered the same text.
        if (this.captureEditVersion === editVersion && this.captureText === text) {
          this.captureText = "";
          this.storeCaptureDraft();
          this.queuePreview();
        }
        await Promise.all([this.loadLookups(), this.loadSummary(), this.loadProjectOverview(), this.loadItems(item.id)]);
      } catch (error) {
        if (this.captureEditVersion !== editVersion || this.captureText !== text) {
          this.captureError = "Could not save the previous item. Your current draft is still here.";
        } else {
          this.captureError = error.name === "TypeError"
            ? "Could not save. Your draft is still here. Try Add item again when the connection returns."
            : error.message;
        }
      } finally {
        this.isSaving = false;
      }
    },

    async copyCapturePrompt() {
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(this.captureAssistantPrompt);
        } else {
          this.copyTextFallback(this.captureAssistantPrompt);
        }
        this.showFlash("GPT capture prompt copied to clipboard.", "success");
      } catch (_error) {
        this.showFlash("Could not copy the GPT prompt.", "error");
      }
    },

    async setStatus(statusName) {
      if (!this.selectedItem || this.selectedItem.status === statusName) {
        return;
      }
      await this.patchSelectedItem({ status: statusName });
    },

    async completeItem(item) {
      if (!item || item.status === "done") {
        return;
      }

      this.selectedItem = item;
      const completed = await this.patchSelectedItem({ status: "done" });
      if (completed) {
        this.showFlash(`Marked “${item.title}” done.`, "success");
      }
    },

    async togglePinned() {
      if (!this.selectedItem) {
        return;
      }
      await this.patchSelectedItem({ is_pinned: !this.selectedItem.is_pinned });
    },

    async patchSelectedItem(payload) {
      if (!this.selectedItem) {
        return;
      }

      try {
        this.selectedItem = await this.fetchJson(`/api/items/${this.selectedItem.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        await Promise.all([
          this.loadSummary(),
          this.loadProjectOverview(),
          this.loadItems(this.selectedItem.id, payload.status === "done"),
        ]);
        return true;
      } catch (error) {
        this.showFlash(error.message, "error");
        return false;
      }
    },

    async openFocusModeForItem(itemId, opener = null) {
      if (this.focusMode) return;
      const item = await this.loadItem(itemId, true);
      if (!item || this.focusMode) return;
      this.selectedItem = item;
      this.focusOpener = opener;
      this.focusDraft = this.createFocusDraft(item);
      this.focusBaseline = JSON.stringify(this.focusDraft);
      this.focusSaveError = "";
      this.focusSaveNotice = "";
      this.focusMode = true;
      this.loadItemBoards(item.id);
      await this.$nextTick();
      this.$refs.focusEditor.showModal();
    },

    hasUnsavedFocusEdits() {
      return this.focusDraft !== null && JSON.stringify(this.focusDraft) !== this.focusBaseline;
    },

    closeFocusMode() {
      if (this.isFocusSaving) return;
      if (this.hasUnsavedFocusEdits()) {
        this.$refs.unsavedEdits.showModal();
        return;
      }
      this.finishClosingFocusMode();
    },

    finishClosingFocusMode() {
      this.$refs.unsavedEdits.close();
      this.$refs.focusEditor.close();
      this.focusMode = false;
      this.focusDraft = null;
      this.focusBaseline = "";
      this.focusSaveError = "";
      this.focusSaveNotice = "";
      // If the item left the list, return to quick capture in the dashboard.
      const opener = this.focusOpener;
      this.focusOpener = null;
      const target = opener?.isConnected && opener.getClientRects().length ? opener : this.$refs.focusReturn;
      target.focus();
    },

    async saveAndCloseFocusMode() {
      this.$refs.unsavedEdits.close();
      if (await this.saveFocusItem()) this.finishClosingFocusMode();
    },

    async openImageDialog(ref, asset = null) {
      if (asset) this.lightboxAsset = asset;
      await this.$nextTick();
      this.$refs[ref].showModal();
    },

    closeImageDialog(ref) {
      this.$refs[ref].close();
      if (ref === "imageLightbox") this.lightboxAsset = null;
    },

    wrapDialogTab(event) {
      const dialog = event.target.closest("dialog[open]");
      if (!dialog) return;
      // Native dialogs make the dashboard inert, but Tab can still reach browser chrome.
      const controls = [...dialog.querySelectorAll("a[href], button, input, select, textarea, [tabindex]")]
        .filter((control) => control.tabIndex >= 0 && !control.matches(":disabled") && control.getClientRects().length);
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && event.target === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && event.target === last) {
        event.preventDefault();
        first.focus();
      }
    },

    createFocusDraft(item) {
      return {
        id: item.id,
        title: item.title || "",
        details: item.details || "",
        item_type: item.item_type || "idea",
        status: item.status || "inbox",
        priority: item.priority || "",
        due_date: item.due_date || "",
        epic_input: this.itemEpics(item).map((epic) => epic.name).join(", "),
        tag_input: (item.tags || []).map((tag) => tag.name).join(", "),
        is_pinned: Boolean(item.is_pinned),
      };
    },

    async saveFocusItem(status = this.focusDraft?.status) {
      if (!this.focusDraft || this.isFocusSaving) {
        return;
      }

      const title = this.trimText(this.focusDraft.title);
      if (!title) {
        this.focusSaveError = "Title is required.";
        return;
      }

      this.isFocusSaving = true;
      this.focusSaveError = "";
      this.focusSaveNotice = "";
      try {
        const updated = await this.fetchJson(`/api/items/${this.focusDraft.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title,
            details: this.trimMultiline(this.focusDraft.details),
            item_type: this.focusDraft.item_type,
            status,
            priority: this.focusDraft.priority || null,
            due_date: this.focusDraft.due_date || null,
            epic_names: this.parseEpicInput(this.focusDraft.epic_input),
            tag_names: this.parseNameList(this.focusDraft.tag_input),
            is_pinned: Boolean(this.focusDraft.is_pinned),
          }),
        });

        this.selectedItem = updated;
        this.focusDraft = this.createFocusDraft(updated);
        this.focusBaseline = JSON.stringify(this.focusDraft);
        const [listRefreshed] = await Promise.all([
          this.loadItems(), this.loadSummary(), this.loadProjectOverview(), this.loadLookups(),
        ]);
        this.focusSaveNotice = listRefreshed && !this.items.some((item) => item.id === updated.id)
          ? "Changes saved. This item is outside the current list filters."
          : "Changes saved.";
        return true;
      } catch (error) {
        this.focusSaveError = error.message;
        return false;
      } finally {
        this.isFocusSaving = false;
        await this.$nextTick();
        // A save can disable or hide the action that previously held focus.
        if (!this.$refs.focusEditor.contains(document.activeElement)) {
          this.$refs.focusEditor.querySelector("[autofocus]").focus();
        }
      }
    },

    async completeFocusItem() {
      if (!this.focusDraft || this.focusDraft.status === "done") {
        return;
      }
      await this.saveFocusItem("done");
    },

    applyReviewPreset(preset) {
      this.filters.status_filter = ["inbox", "waiting", "done"].includes(preset) ? preset : "";
      this.filters.due_state = preset === "overdue" ? "overdue" : "";
      return this.loadItems();
    },

    resetFilters() {
      this.filters = {
        q: "",
        status_filter: "",
        item_type: "",
        priority: "",
        epic_id: "",
        entity_id: "",
        has_mood_board: "",
        due_state: "",
      };
      return this.loadItems();
    },

    async uploadAsset(event) {
      if (!this.selectedItem) {
        return;
      }

      const files = Array.from(event.target.file.files || []);
      await this.uploadFiles(files, this.selectedItem.id);
      event.target.reset();
    },

    async uploadFilesFromInput(event, itemId) {
      const files = Array.from(event.target.files || []);
      await this.uploadFiles(files, itemId);
      event.target.value = "";
    },

    async uploadFiles(files, itemId) {
      const imageFiles = files.filter((file) => file && file.type && file.type.startsWith("image/"));
      this.debugLog("upload:batch", {
        itemId,
        inputCount: files.length,
        imageCount: imageFiles.length,
        files: imageFiles.map((file) => ({
          name: file.name || "",
          type: file.type || "",
          size: file.size || 0,
          lastModified: file.lastModified || 0,
        })),
      });
      if (!imageFiles.length) {
        return;
      }

      for (const rawFile of imageFiles) {
        const file = this.ensureNamedFile(rawFile);
        const upload = this.createUploadRecord(file, itemId);
        try {
          await this.uploadSingleFile(upload, file, itemId);
        } catch (_error) {
          // Error state is stored on the upload record.
        }
      }
    },

    createUploadRecord(file, itemId) {
      const upload = {
        id: this.nextUploadId++,
        itemId,
        name: file.name || `image-${Date.now()}.png`,
        progress: 0,
        status: "queued",
        error: "",
      };
      this.uploadQueue = [upload, ...this.uploadQueue];
      this.debugLog("upload:record-created", {
        itemId,
        uploadId: upload.id,
        name: upload.name,
      });
      return upload;
    },

    async uploadSingleFile(upload, file, itemId) {
      upload.status = "uploading";
      upload.progress = 2;
      this.debugLog("upload:xhr-start", {
        itemId,
        uploadId: upload.id,
        name: file.name || "",
        type: file.type || "",
        size: file.size || 0,
      });

      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", `/api/items/${itemId}/assets`);
        xhr.responseType = "json";

        xhr.upload.addEventListener("progress", (event) => {
          if (event.lengthComputable) {
            upload.progress = Math.max(4, Math.round((event.loaded / event.total) * 100));
          } else {
            upload.progress = Math.max(upload.progress, 18);
          }
        });

        xhr.addEventListener("load", async () => {
          this.debugLog("upload:xhr-load", {
            itemId,
            uploadId: upload.id,
            status: xhr.status,
            responseDetail: xhr.response?.detail || null,
          });
          if (xhr.status >= 200 && xhr.status < 300) {
            upload.status = "done";
            upload.progress = 100;
            await this.refreshItemAfterAssetChange(itemId);
            window.setTimeout(() => {
              this.removeUploadRecord(upload.id);
            }, 2600);
            resolve();
            return;
          }

          upload.status = "error";
          upload.progress = 100;
          upload.error = xhr.response?.detail || "Upload failed.";
          this.showFlash(upload.error, "error");
          reject(new Error(upload.error));
        });

        xhr.addEventListener("error", () => {
          this.debugLog("upload:xhr-error", {
            itemId,
            uploadId: upload.id,
          });
          upload.status = "error";
          upload.progress = 100;
          upload.error = "Upload failed.";
          this.showFlash(upload.error, "error");
          reject(new Error(upload.error));
        });

        const formData = new FormData();
        formData.append("file", file, file.name);
        xhr.send(formData);
      });
    },

    async refreshItemAfterAssetChange(itemId) {
      await Promise.all([this.loadSummary(), this.loadItems(itemId)]);
      if (this.focusDraft?.id === itemId) {
        // Attachment refreshes must leave unsaved metadata edits intact.
        const item = await this.loadItem(itemId, true);
        if (item && this.selectedItem?.id === itemId) {
          this.selectedItem.mood_board_assets = item.mood_board_assets;
          this.selectedItem.has_mood_board = item.has_mood_board;
        }
      }
    },

    removeUploadRecord(uploadId) {
      this.uploadQueue = this.uploadQueue.filter((upload) => upload.id !== uploadId);
    },

    uploadsForItem(itemId) {
      return this.uploadQueue.filter((upload) => upload.itemId === itemId);
    },

    uploadStatusLabel(upload) {
      if (upload.status === "queued") {
        return "Queued";
      }
      if (upload.status === "uploading") {
        return `${upload.progress}%`;
      }
      if (upload.status === "done") {
        return "Done";
      }
      return "Error";
    },

    uploadProgressStyle(upload) {
      const gradient = upload.status === "error"
        ? "linear-gradient(90deg, #fb7185 0%, #f43f5e 100%)"
        : "linear-gradient(90deg, #635bff 0%, #0ea5e9 100%)";
      return `width:${upload.progress}%; background:${gradient};`;
    },

    setDragTarget(itemId) {
      this.dragTargetItemId = itemId;
    },

    clearDragTarget(itemId) {
      if (this.dragTargetItemId === itemId) {
        this.dragTargetItemId = null;
      }
    },

    isDragTarget(itemId) {
      return this.dragTargetItemId === itemId;
    },

    async handleDrop(event, itemId) {
      this.clearDragTarget(itemId);
      const files = this.extractImageFiles(event.dataTransfer);
      await this.uploadFiles(files, itemId);
    },

    async handlePasteEvent(event) {
      const itemId = this.activeUploadItemId();
      const target = event.target;
      const targetSummary = {
        tagName: target?.tagName || null,
        type: target?.type || null,
        isContentEditable: Boolean(target?.isContentEditable),
        timeStamp: typeof event.timeStamp === "number" ? Math.round(event.timeStamp) : null,
        focusMode: Boolean(this.focusMode),
        focusDraftId: this.focusDraft?.id || null,
        selectedItemId: this.selectedItem?.id || null,
      };
      if (!itemId) {
        this.debugLog("paste:ignored-no-item", targetSummary);
        return;
      }

      const files = this.extractImageFiles(event.clipboardData);
      if (!files.length) {
        this.debugLog("paste:ignored-no-files", {
          itemId,
          ...targetSummary,
        });
        return;
      }

      const fingerprint = this.pasteFingerprint(files, itemId);
      const now = Date.now();
      const globalDebug = this.globalDebugState();
      const isGlobalDuplicate = globalDebug.lastGlobalPasteFingerprint === fingerprint
        && now - globalDebug.lastGlobalPasteAt < 1200;
      this.debugLog("paste:received", {
        itemId,
        fingerprint,
        fileCount: files.length,
        files: files.map((file) => ({
          name: file.name || "",
          type: file.type || "",
          size: file.size || 0,
          lastModified: file.lastModified || 0,
        })),
        ...targetSummary,
      });

      if (isGlobalDuplicate) {
        event.preventDefault();
        this.debugLog("paste:skipped-global-duplicate", {
          itemId,
          fingerprint,
        });
        return;
      }

      if (this.recentPasteFingerprint === fingerprint && now - this.recentPasteAt < 1200) {
        event.preventDefault();
        this.debugLog("paste:skipped-local-duplicate", {
          itemId,
          fingerprint,
        });
        return;
      }

      globalDebug.lastGlobalPasteFingerprint = fingerprint;
      globalDebug.lastGlobalPasteAt = now;
      this.recentPasteFingerprint = fingerprint;
      this.recentPasteAt = now;

      event.preventDefault();
      this.debugLog("paste:uploading", {
        itemId,
        fingerprint,
      });
      await this.uploadFiles(files, itemId);
      this.showFlash("Pasted image upload started.", "success");
    },

    activeUploadItemId() {
      if (this.focusMode && this.focusDraft?.id) {
        return this.focusDraft.id;
      }
      return this.selectedItem?.id || null;
    },

    extractImageFiles(dataSource) {
      if (!dataSource) {
        return [];
      }

      const files = [];
      const seen = new Set();

      const pushUniqueFile = (file) => {
        if (!file) {
          return;
        }
        const fingerprint = this.fileFingerprint(file);
        if (seen.has(fingerprint)) {
          return;
        }
        seen.add(fingerprint);
        files.push(this.ensureNamedFile(file));
      };

      if (dataSource.items) {
        Array.from(dataSource.items).forEach((item) => {
          if (item.kind === "file" && item.type.startsWith("image/")) {
            pushUniqueFile(item.getAsFile());
          }
        });
      }

      if (!files.length && dataSource.files) {
        Array.from(dataSource.files).forEach((file) => {
          if (file.type && file.type.startsWith("image/")) {
            pushUniqueFile(file);
          }
        });
      }

      return files;
    },

    pasteFingerprint(files, itemId) {
      return `${itemId}:${files.map((file) => this.fileFingerprint(file)).sort().join("|")}`;
    },

    fileFingerprint(file) {
      return [
        file.type || "",
        file.size || 0,
        file.lastModified || 0,
        this.isGeneratedPasteName(file.name) ? "" : (file.name || ""),
      ].join(":");
    },

    isGeneratedPasteName(name) {
      return typeof name === "string" && name.startsWith("pasted-image-");
    },

    ensureNamedFile(file) {
      if (file.name) {
        return file;
      }

      const extension = this.fileExtensionForType(file.type);
      const stableId = this.fileFingerprint(file)
        .replace(/[^a-zA-Z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        || "clipboard-image";
      return new File([file], `pasted-image-${stableId}${extension}`, {
        type: file.type || "image/png",
        lastModified: file.lastModified || 0,
      });
    },

    fileExtensionForType(type) {
      if (type === "image/jpeg") {
        return ".jpg";
      }
      if (type === "image/gif") {
        return ".gif";
      }
      if (type === "image/webp") {
        return ".webp";
      }
      return ".png";
    },

    async deleteAsset(assetId) {
      if (!this.selectedItem) {
        return;
      }

      try {
        await this.fetchJson(`/api/assets/${assetId}`, { method: "DELETE" });
        if (this.lightboxAsset && this.lightboxAsset.id === assetId) {
          this.closeImageDialog("imageLightbox");
        }
        await this.refreshItemAfterAssetChange(this.selectedItem.id);
        this.showFlash("Image removed.", "success");
      } catch (error) {
        this.showFlash(error.message, "error");
      }
    },

    itemEpics(item) {
      if (!item) {
        return [];
      }

      if (Array.isArray(item.epics) && item.epics.length) {
        return item.epics;
      }

      if (item.epic) {
        return [item.epic];
      }

      return [];
    },

    parseEpicInput(value) {
      const raw = (value || "").trim();
      if (!raw) {
        return [];
      }

      const hashtagMatches = Array.from(raw.matchAll(/#([^\s#,]+)/g)).map((match) =>
        match[1].replaceAll("_", " ").trim()
      );
      if (hashtagMatches.length) {
        return this.dedupeNames(hashtagMatches);
      }

      return this.parseNameList(raw);
    },

    parseNameList(value) {
      const raw = (value || "").trim();
      if (!raw) {
        return [];
      }

      return this.dedupeNames(
        raw
          .split(/[\n,]+/)
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part) => part.replace(/^#/, ""))
      );
    },

    dedupeNames(values) {
      const seen = new Map();
      values.forEach((value) => {
        const cleaned = this.trimText(value);
        if (!cleaned) {
          return;
        }
        const key = cleaned.toLowerCase();
        if (!seen.has(key)) {
          seen.set(key, cleaned);
        }
      });
      return Array.from(seen.values());
    },

    trimText(value) {
      if (value === null || value === undefined) {
        return "";
      }
      return String(value).replace(/\s+/g, " ").trim();
    },

    trimMultiline(value) {
      if (value === null || value === undefined) {
        return null;
      }
      const cleaned = String(value).trim();
      return cleaned || null;
    },

    labelize(value) {
      return value.replaceAll("_", " ");
    },

    formatDate(value) {
      if (!value) {
        return "";
      }
      return new Date(`${value}T00:00:00`).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
    },

    relativeDate(value) {
      if (!value) {
        return "";
      }

      const timestamp = new Date(value);
      if (Number.isNaN(timestamp.getTime())) {
        return "";
      }

      return timestamp.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
      });
    },

    copyTextFallback(value) {
      const input = document.createElement("textarea");
      input.value = value;
      input.setAttribute("readonly", "");
      input.style.position = "absolute";
      input.style.left = "-9999px";
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      document.body.removeChild(input);
    },

    statusClass(statusName) {
      if (statusName === "done") {
        return "status-pill status-pill--done";
      }
      if (statusName === "waiting") {
        return "status-pill status-pill--waiting";
      }
      if (statusName === "doing") {
        return "status-pill status-pill--doing";
      }
      if (statusName === "next") {
        return "status-pill status-pill--next";
      }
      return "status-pill status-pill--default";
    },

    showFlash(message, type = "success") {
      this.flash = { message, type };
      window.clearTimeout(this.flashTimer);
      this.flashTimer = window.setTimeout(() => {
        this.flash.message = "";
      }, 3400);
    },
  };
};
