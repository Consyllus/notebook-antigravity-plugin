/**
 * Notebook (md-notes) Application Shell — `editor/app-shell.js`.
 *
 * Boots the side-pane UI on top of the controlled contenteditable editor
 * (`globalThis.NotebookEditor.CeEngine.createEditor`): notes drawer & search,
 * inline rename, settings modal & folder browser, bilingual i18n, @@ floating
 * selection box, `||` host-conversation links, focus/unsaved busy lock,
 * external live sync (`/api/poll`), Live <-> Source mode and formatting toolbar.
 *
 * Plain browser IIFE (no ES module syntax) served directly by `main.mjs`.
 * Safe to load in Node (no-op without `document`).
 */
(() => {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const $ = (id) => document.getElementById(id);
  const i18nMod = globalThis.NotebookEditor && globalThis.NotebookEditor.I18n;
  if (!i18nMod) throw new Error('[app-shell] NotebookEditor.I18n is not loaded');
  const { detectBrowserLocale, resolveLang, translate } = i18nMod;

  const el = {
    app: $('app'),
    btnDrawer: $('btn-drawer'),
    btnTitle: $('btn-title'),
    inputTitle: $('input-title'),
    btnUpdatePill: $('btn-update-pill'),
    btnNew: $('btn-new'),
    btnMode: $('btn-mode'),
    btnSettings: $('btn-settings'),
    fmtBar: $('fmt-bar'),
    saveStatus: $('save-status'),
    emptyState: $('empty-state'),
    emptyDir: $('empty-dir'),
    btnEmptyCreate: $('btn-empty-create'),
    liveEditor: $('live-editor'),
    blocksRoot: $('blocks-root'),
    selectionBox: $('selection-box'),
    selDragBar: $('sel-drag-bar'),
    btnSelClose: $('btn-sel-close'),
    sourceEditor: $('source-editor'),
    btnLockBadge: $('btn-lock-badge'),
    btnQuoteBadge: $('btn-quote-badge'),
    btnDirIndicator: $('btn-dir-indicator'),
    wordCount: $('word-count'),
    drawerBackdrop: $('drawer-backdrop'),
    drawer: $('drawer'),
    btnDrawerNew: $('btn-drawer-new'),
    btnDrawerClose: $('btn-drawer-close'),
    inputSearch: $('input-search'),
    newNoteBox: $('new-note-box'),
    inputNewName: $('input-new-name'),
    btnNewConfirm: $('btn-new-confirm'),
    btnNewCancel: $('btn-new-cancel'),
    noteList: $('note-list'),
    btnDrawerSettings: $('btn-drawer-settings'),
    settingsBackdrop: $('settings-backdrop'),
    btnSettingsClose: $('btn-settings-close'),
    btnSettingsCancel: $('btn-settings-cancel'),
    btnSettingsSave: $('btn-settings-save'),
    langSeg: $('lang-seg'),
    cardQuoteA: $('card-quote-a'),
    cardQuoteB: $('card-quote-b'),
    chkAgentRead: $('chk-agent-read'),
    chkAgentWrite: $('chk-agent-write'),
    cardModeWorkspace: $('card-mode-workspace'),
    cardModeCustom: $('card-mode-custom'),
    inputWsSubdir: $('input-ws-subdir'),
    btnPresetNotes: $('btn-preset-notes'),
    btnPresetRoot: $('btn-preset-root'),
    wsResolvedPreview: $('ws-resolved-preview'),
    inputCustomDir: $('input-custom-dir'),
    btnBrowseToggle: $('btn-browse-toggle'),
    folderBrowser: $('folder-browser'),
    btnBrowseUp: $('btn-browse-up'),
    browserCurrent: $('browser-current'),
    btnBrowseSelect: $('btn-browse-select'),
    browserList: $('browser-list'),
    settingsVersion: $('settings-version'),
    settingsUpdateHint: $('settings-update-hint'),
    btnCheckUpdate: $('btn-check-update'),
    btnSettingsUpdate: $('btn-settings-update'),
    settingsError: $('settings-error'),
    updateBackdrop: $('update-backdrop'),
    updateTitle: $('update-title'),
    btnUpdateClose: $('btn-update-close'),
    updateVersionDiff: $('update-version-diff'),
    updateReleaseNotes: $('update-release-notes'),
    updateSuccess: $('update-success'),
    updateError: $('update-error'),
    updateSafeHint: $('update-safe-hint'),
    btnUpdateReleaseLink: $('btn-update-release-link'),
    btnUpdateLater: $('btn-update-later'),
    btnUpdateApply: $('btn-update-apply'),
    latexAc: $('latex-ac'),
    toast: $('toast'),
  };

  if (!el.blocksRoot || !el.liveEditor || !el.sourceEditor) return;

  function detectInitialHostConvId() {
    try {
      const fromSidecar = String(window.sidecar?.conversationId || '').trim();
      if (fromSidecar) return fromSidecar;
      const params = new URLSearchParams(window.location.search);
      return String(params.get('conversationId') || '').trim();
    } catch {
      return '';
    }
  }

  const initialHostConvId = detectInitialHostConvId();

  const state = {
    workspaceUri: '',
    hostConvId: initialHostConvId,
    hostConv: initialHostConvId
      ? { conversationId: initialHostConvId, title: '', hasRealTitle: false }
      : null,
    langPref: 'auto',
    pendingLangPref: 'auto',
    browserLocale: detectBrowserLocale(),
    storage: null,
    notes: [],
    currentName: '',
    sourceMode: false,
    dirty: false,
    saving: false,
    saveTimer: null,
    lastNoteMtime: 0,
    lastDirDigest: '',
    lastSentBusyLock: null,
    pollInFlight: false,
    searchQuery: '',
    confirmDeleteName: '',
    browserPath: '',
    browserParent: '',
    toastTimer: null,
    update: null,
    checkingUpdate: false,
    applyingUpdate: false,
    updateModalInfo: null,
    updateDoneMsg: '',
    updateErrMsg: '',
    // @@ Selection Box State (block indices refer to ceEditor.getStructure().blocks)
    selBox: {
      active: false,
      unpinned: false,
      dragging: false,
      dragTopPx: null,
      consumed: false,
      noteName: '',
      topIdx: 0,
      anchorIdx: 0,
    },
  };

  /** Controlled contenteditable editor instance (CeEngine.createEditor). */
  let ceEditor = null;
  /** True while the shell itself pushes markdown into the editor (no save). */
  let suppressEditorChange = false;

  function getEffectiveLang(pref = state.langPref) {
    return resolveLang(pref, state.browserLocale);
  }

  function t(key, ...args) {
    return translate(getEffectiveLang(), key, ...args);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function applyI18nToDom() {
    const lang = getEffectiveLang();
    document.documentElement.lang = lang;
    document.title = t('appTitle');

    for (const node of document.querySelectorAll('[data-i18n]')) {
      node.textContent = t(node.dataset.i18n);
    }
    for (const node of document.querySelectorAll('[data-i18n-title]')) {
      node.title = t(node.dataset.i18nTitle);
    }
    for (const node of document.querySelectorAll('[data-i18n-placeholder]')) {
      node.placeholder = t(node.dataset.i18nPlaceholder);
    }
    for (const node of document.querySelectorAll('[data-i18n-aria]')) {
      node.setAttribute('aria-label', t(node.dataset.i18nAria));
    }

    if (!state.currentName) {
      el.btnTitle.textContent = state.notes.length ? t('untitledNote') : t('notebookTitleFallback');
    }
    el.btnMode.textContent = state.sourceMode ? t('modeBtnLive') : t('modeBtnSource');

    updateDirIndicators();
    updateStatusUI();
    renderNoteList();
    if (ceEditor && !state.sourceMode && state.currentName) {
      // Placeholder / link titles / hints are read through `t` at render time.
      safeCall(() => ceEditor.refreshRender());
    }
    renderSelectionOverlay();
    if (!el.settingsBackdrop.classList.contains('hidden')) {
      updateWorkspacePathPreview();
      if (!el.folderBrowser.classList.contains('hidden') && !state.browserPath) {
        el.browserCurrent.textContent = t('selectDrive');
      }
    }
    syncLangSegmentUI();
    renderUpdateUI();
    renderUpdateModal();
  }

  function syncLangSegmentUI(pref = state.pendingLangPref) {
    const activeLang = getEffectiveLang(pref);
    for (const btn of el.langSeg.querySelectorAll('.lang-seg-btn')) {
      btn.classList.toggle('active', btn.dataset.lang === activeLang);
    }
  }

  function safeCall(fn, fallback = undefined) {
    try {
      return fn();
    } catch (err) {
      console.error('[md-notes]', err);
      return fallback;
    }
  }

  window.addEventListener('error', (e) => {
    console.error('[md-notes]', e.error || e.message);
    el.drawerBackdrop.classList.add('hidden');
    el.drawer.classList.remove('open');
    el.settingsBackdrop.classList.add('hidden');
    if (el.updateBackdrop) el.updateBackdrop.classList.add('hidden');
  });

  // -------------------------------------------------------------------------
  // API Helpers
  // -------------------------------------------------------------------------

  async function apiGet(path, params = {}) {
    const url = new URL(path, window.location.origin);
    if (state.workspaceUri) {
      url.searchParams.set('workspaceUri', state.workspaceUri);
    }
    if (
      state.hostConvId &&
      params.hostConvId === undefined &&
      params.conversationId === undefined
    ) {
      url.searchParams.set('hostConvId', state.hostConvId);
    }
    url.searchParams.set('clientLocale', getEffectiveLang());
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await fetcher(url.pathname + url.search, { method: 'GET' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || t('reqFailed', res.status));
    return json;
  }

  async function apiPost(path, payload = {}) {
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const body = JSON.stringify({
      clientLocale: getEffectiveLang(),
      ...payload,
      workspaceUri: state.workspaceUri,
    });
    const res = await fetcher(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || t('saveReqFailed', res.status));
    return json;
  }

  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.toast.classList.add('hidden');
    }, 2000);
  }

  function ingestHostConvInfo(info) {
    if (!info || typeof info !== 'object') return;
    const cid = String(info.conversationId || '').trim();
    if (!cid) return;
    const title = String(info.title || '').trim();
    state.hostConv = {
      conversationId: cid,
      title: title || t('defaultConvLabel', cid.slice(0, 8)),
      hasRealTitle: Boolean(info.hasRealTitle && title),
    };
  }

  async function refreshHostConversation(forceRefresh = false) {
    try {
      const info = await apiGet('/api/config', {
        hostConversation: '1',
        conversationId: state.hostConvId || undefined,
        forceRefresh: forceRefresh ? '1' : undefined,
      });
      ingestHostConvInfo(info);
      return state.hostConv;
    } catch {
      return state.hostConv;
    }
  }

  // -------------------------------------------------------------------------
  // Editor bridge helpers
  // -------------------------------------------------------------------------

  function getCurrentMarkdown() {
    if (state.sourceMode) return el.sourceEditor.value;
    return ceEditor ? ceEditor.getMarkdown() : '';
  }

  /** Push markdown into the live editor without triggering a save. */
  function setEditorMarkdown(md, opts = {}) {
    if (!ceEditor) return;
    suppressEditorChange = true;
    try {
      ceEditor.setMarkdown(String(md ?? ''), {
        addToHistory: false,
        preserveScroll: true,
        ...opts,
      });
    } finally {
      suppressEditorChange = false;
    }
  }

  function getBlockCount() {
    if (!ceEditor) return 0;
    if (typeof ceEditor.getBlockCount === 'function') return ceEditor.getBlockCount();
    const structure = ceEditor.getStructure?.();
    return structure?.blocks?.length || 0;
  }

  /** DOM-only fallback for block bounds relative to `#blocks-root`. */
  function measureBlockFromDom(blockIdx) {
    const nodes = el.blocksRoot.querySelectorAll(`.ce-line[data-block-idx="${blockIdx}"]`);
    if (!nodes.length) return null;
    const rootRect = el.blocksRoot.getBoundingClientRect();
    let top = Infinity;
    let bottom = -Infinity;
    let left = Infinity;
    let right = -Infinity;
    for (const node of nodes) {
      if (!node.offsetHeight && !node.offsetWidth) continue;
      const r = node.getBoundingClientRect();
      top = Math.min(top, r.top);
      bottom = Math.max(bottom, r.bottom);
      left = Math.min(left, r.left);
      right = Math.max(right, r.right);
    }
    if (!Number.isFinite(top)) return null;
    return {
      top: top - rootRect.top,
      bottom: bottom - rootRect.top,
      left: left - rootRect.left,
      width: right - left,
      height: bottom - top,
    };
  }

  /** Block bounds in px relative to `#blocks-root` border box. */
  function getBlockBox(blockIdx) {
    let box = null;
    if (ceEditor && typeof ceEditor.getBlockDomBounds === 'function') {
      box = safeCall(() => ceEditor.getBlockDomBounds(blockIdx, el.blocksRoot), null);
    }
    if (!box || !Number.isFinite(box.top) || !Number.isFinite(box.bottom)) {
      box = measureBlockFromDom(blockIdx);
    }
    if (!box) return null;
    const height = Number.isFinite(box.height) ? box.height : box.bottom - box.top;
    return {
      top: box.top,
      bottom: box.bottom,
      left: Number.isFinite(box.left) ? box.left : 0,
      width: Number.isFinite(box.width) ? box.width : el.blocksRoot.clientWidth,
      height,
    };
  }

  function isEditorFocused() {
    return Boolean(
      (ceEditor && !state.sourceMode && safeCall(() => ceEditor.hasFocus(), false)) ||
        (state.sourceMode && document.activeElement === el.sourceEditor)
    );
  }

  /** Focus the live editor with the caret at the end of the document. */
  function focusDocEnd({ ensureTrailingEmptyLine = false } = {}) {
    if (!ceEditor || state.sourceMode || !state.currentName) return;
    if (typeof ceEditor.focusAtEnd === 'function') {
      ceEditor.focusAtEnd({ appendLineIfNonEmpty: Boolean(ensureTrailingEmptyLine) });
      return;
    }
    let md = ceEditor.getMarkdown();
    const lastLine = md.slice(md.lastIndexOf('\n') + 1);
    if (ensureTrailingEmptyLine && lastLine.trim() !== '') {
      ceEditor.replaceRange(md.length, md.length, '\n', { annotation: 'enter' });
      md = ceEditor.getMarkdown();
    }
    const end = md.length;
    if (typeof ceEditor.setSelection === 'function') {
      ceEditor.setSelection(end, end, { focus: true });
    } else {
      ceEditor.focus();
    }
  }

  // -------------------------------------------------------------------------
  // @@ Floating Selection Box Engine (Bottom-Left Anchor -> Drag Up -> Pin)
  // -------------------------------------------------------------------------

  function getActiveQuoteMode() {
    return state.storage?.quoteMode === 'modeB' ? 'modeB' : 'modeA';
  }

  function computeLineRangeAndText(topIdx, anchorIdx) {
    const count = getBlockCount();
    const safeTop = Math.max(0, Math.min(count - 1, topIdx));
    const safeBot = Math.max(safeTop, Math.min(count - 1, anchorIdx));
    if (ceEditor && typeof ceEditor.computeBlockLineRange === 'function') {
      const res = safeCall(() => ceEditor.computeBlockLineRange(safeTop, safeBot), null);
      if (res) return res;
    }
    return {
      startBlockIdx: safeTop,
      endBlockIdx: safeBot,
      startLine: 1,
      endLine: 1,
      selectedText: '',
    };
  }

  function hideSelectionBox() {
    el.selectionBox.classList.add('hidden');
  }

  function renderSelectionOverlay() {
    const sb = state.selBox;
    if (
      !sb.active ||
      !ceEditor ||
      state.sourceMode ||
      !state.currentName ||
      sb.noteName !== state.currentName
    ) {
      hideSelectionBox();
      return;
    }

    const count = getBlockCount();
    if (!count) {
      hideSelectionBox();
      return;
    }

    const maxIdx = count - 1;
    const safeAnchor = Math.max(0, Math.min(maxIdx, sb.anchorIdx));
    const safeTop = Math.max(0, Math.min(safeAnchor, sb.topIdx));
    const topBox = getBlockBox(safeTop);
    const botBox = getBlockBox(safeAnchor);
    if (!topBox || !botBox) {
      hideSelectionBox();
      return;
    }

    const rootTop = el.blocksRoot.offsetTop;
    const rootLeft = el.blocksRoot.offsetLeft;
    const anchorBottomPx = rootTop + botBox.bottom + 3;
    const snappedTopPx = Math.max(4, rootTop + topBox.top - 3);
    const topPx =
      sb.dragging && typeof sb.dragTopPx === 'number'
        ? Math.min(anchorBottomPx - 24, Math.max(4, sb.dragTopPx))
        : snappedTopPx;

    const leftPx = Math.max(8, rootLeft + botBox.left - 6);
    const widthPx = botBox.width + 12;
    const heightPx = Math.max(24, anchorBottomPx - topPx);

    el.selectionBox.style.left = `${leftPx}px`;
    el.selectionBox.style.top = `${topPx}px`;
    el.selectionBox.style.width = `${widthPx}px`;
    el.selectionBox.style.height = `${heightPx}px`;

    const isModeB = getActiveQuoteMode() === 'modeB';
    const isConsumed = !isModeB && Boolean(sb.consumed);

    el.selectionBox.classList.remove('hidden');
    el.selectionBox.classList.toggle('is-unpinned', Boolean(sb.unpinned));
    el.selectionBox.classList.toggle('is-dragging', Boolean(sb.dragging));
    el.selectionBox.classList.toggle('is-consumed', isConsumed);
  }

  async function syncSelectionToBackend({ resetDelivery = false, preserveConsumed = false } = {}) {
    const sb = state.selBox;
    if (!sb.active || !state.currentName) {
      await apiPost('/api/selection', { active: false }).catch(() => {});
      return;
    }
    const info = computeLineRangeAndText(sb.topIdx, sb.anchorIdx);
    await apiPost('/api/selection', {
      active: true,
      noteName: state.currentName,
      ...info,
      resetDelivery,
      preserveConsumed,
    }).catch(() => {});
  }

  function spawnSelectionBoxAt(anchorIdx) {
    const idx = Math.max(0, Number(anchorIdx) || 0);
    state.selBox = {
      active: true,
      unpinned: true,
      dragging: false,
      dragTopPx: null,
      consumed: false,
      noteName: state.currentName,
      topIdx: idx,
      anchorIdx: idx,
    };
    renderSelectionOverlay();
    void syncSelectionToBackend({ resetDelivery: true, preserveConsumed: false });
    showToast(t('toastSpawnSel'));
  }

  function clearSelectionBox() {
    state.selBox.active = false;
    state.selBox.unpinned = false;
    state.selBox.dragging = false;
    state.selBox.consumed = false;
    renderSelectionOverlay();
    void apiPost('/api/selection', { active: false }).catch(() => {});
  }

  function setupSelectionDragEvents() {
    const startDrag = (e) => {
      if (e.target.closest('#btn-sel-close')) return;
      if (!state.selBox.active) return;
      if (!state.selBox.unpinned && !e.target.closest('#sel-drag-bar')) return;

      e.preventDefault();
      e.stopPropagation();
      state.selBox.dragging = true;
      state.selBox.consumed = false;
      el.selectionBox.setPointerCapture?.(e.pointerId);
      renderSelectionOverlay();
    };

    const onMove = (e) => {
      if (!state.selBox.dragging) return;
      e.preventDefault();
      const editorRect = el.liveEditor.getBoundingClientRect();

      if (e.clientY < editorRect.top + 28) {
        el.liveEditor.scrollTop = Math.max(0, el.liveEditor.scrollTop - 14);
      } else if (e.clientY > editorRect.bottom - 28) {
        el.liveEditor.scrollTop += 14;
      }

      const relY = e.clientY - editorRect.top + el.liveEditor.scrollTop;
      state.selBox.dragTopPx = relY;

      const rootTop = el.blocksRoot.offsetTop;
      const maxIdx = Math.max(0, getBlockCount() - 1);
      const anchor = Math.min(maxIdx, state.selBox.anchorIdx);
      let matchedTop = anchor;
      for (let i = anchor; i >= 0; i--) {
        const box = getBlockBox(i);
        if (!box || box.height <= 0) continue;
        const bBottom = rootTop + box.top + box.height * 0.75;
        if (relY <= bBottom) {
          matchedTop = i;
        } else {
          break;
        }
      }
      state.selBox.topIdx = matchedTop;
      renderSelectionOverlay();
    };

    const endDrag = (e) => {
      if (!state.selBox.dragging) return;
      e.preventDefault();
      state.selBox.dragging = false;
      state.selBox.unpinned = false;
      state.selBox.dragTopPx = null;
      state.selBox.consumed = false;
      el.selectionBox.releasePointerCapture?.(e.pointerId);
      renderSelectionOverlay();
      if (state.dirty) void flushSave();
      void syncSelectionToBackend({ resetDelivery: true, preserveConsumed: false });
      showToast(getActiveQuoteMode() === 'modeB' ? t('toastPinnedModeB') : t('toastPinnedModeA'));
    };

    el.selectionBox.addEventListener('pointerdown', startDrag);
    el.selDragBar.addEventListener('pointerdown', startDrag);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    el.btnSelClose.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearSelectionBox();
      showToast(t('toastClearedSel'));
    });

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        if (state.selBox.active) renderSelectionOverlay();
      });
      ro.observe(el.blocksRoot);
    }
  }

  // -------------------------------------------------------------------------
  // Focus + Unsaved Busy Lock & Live Sync Engine
  // -------------------------------------------------------------------------

  function isFocusUnsavedLocked() {
    return Boolean(document.hasFocus() && state.dirty && state.currentName && isEditorFocused());
  }

  function reportBusyLock(force = false) {
    const locked = isFocusUnsavedLocked();
    if (!force && state.lastSentBusyLock === locked) return;
    state.lastSentBusyLock = locked;
    void apiPost('/api/lock-state', {
      focusedAndUnsaved: locked,
      activeNote: state.currentName,
    }).catch(() => {});
  }

  async function pollExternalChanges() {
    if (document.hidden || state.pollInFlight || state.saving) return;
    if (!el.settingsBackdrop.classList.contains('hidden')) return;

    state.pollInFlight = true;
    try {
      const snap = await apiGet('/api/poll', { name: state.currentName || '' });
      ingestHostConvInfo(snap.hostConv);
      ingestUpdateInfo(snap.update);
      if (state.storage) {
        state.storage.agentRead = snap.agentRead;
        state.storage.agentWrite = snap.agentWrite;
        state.storage.quoteMode = snap.quoteMode;
        if (snap.lang && snap.lang !== state.langPref) {
          state.langPref = snap.lang;
          state.pendingLangPref = snap.lang;
          state.storage.lang = snap.lang;
          applyI18nToDom();
        } else {
          updateBadgesUI();
        }
      }

      if (
        state.selBox.active &&
        !state.selBox.dragging &&
        snap.selection &&
        snap.selection.active &&
        snap.selection.noteName === state.currentName
      ) {
        const nextConsumed = snap.quoteMode === 'modeB' ? false : Boolean(snap.selection.consumed);
        if (state.selBox.consumed !== nextConsumed) {
          state.selBox.consumed = nextConsumed;
          renderSelectionOverlay();
        }
      }

      if (isFocusUnsavedLocked()) {
        return;
      }

      const mtimeChanged =
        state.currentName &&
        snap.noteExists &&
        Math.abs((snap.noteMtime || 0) - (state.lastNoteMtime || 0)) > 1;
      const noteDeletedExternally = state.currentName && !snap.noteExists;
      const dirChanged = state.lastDirDigest && snap.dirDigest !== state.lastDirDigest;

      if (!mtimeChanged && !noteDeletedExternally && !dirChanged) {
        return;
      }

      clearTimeout(state.saveTimer);
      state.saveTimer = null;
      state.dirty = false;
      reportBusyLock();

      if (noteDeletedExternally) {
        state.currentName = '';
        await loadNotesAndOpen();
        showToast(t('toastNoteRemovedExt'));
        return;
      }

      if (dirChanged) {
        const listData = await apiGet('/api/notes');
        state.storage = listData;
        state.notes = Array.isArray(listData.notes) ? listData.notes : [];
        state.lastDirDigest = listData.dirDigest || snap.dirDigest;
        updateDirIndicators();
        renderNoteList();
        if (!state.currentName && state.notes.length > 0) {
          await openNote(state.notes[0].name);
          return;
        }
      }

      if (mtimeChanged && state.currentName) {
        const fresh = await apiGet('/api/note', { name: state.currentName });
        state.lastNoteMtime = fresh.updatedAt || 0;
        state.lastDirDigest = fresh.dirDigest || snap.dirDigest;
        const nextMd = String(fresh.content ?? '');
        if (nextMd !== getCurrentMarkdown()) {
          setEditorMarkdown(nextMd, { addToHistory: false });
          el.sourceEditor.value = nextMd;
          renderSelectionOverlay();
          updateStatusUI();
          showToast(t('toastSyncedExt'));
        }
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      state.pollInFlight = false;
    }
  }

  // -------------------------------------------------------------------------
  // Offline KaTeX hot-loader (fallback when /vendor routes are unavailable)
  // -------------------------------------------------------------------------

  let katexFallbackPromise = null;

  function loadScriptDynamic(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(s);
    });
  }

  function ensureKatexLoaded() {
    if (typeof window.katex !== 'undefined' && typeof window.KATEX_COMPLETIONS !== 'undefined') {
      return Promise.resolve(true);
    }
    if (katexFallbackPromise) return katexFallbackPromise;
    katexFallbackPromise = (async () => {
      try {
        if (typeof window.katex === 'undefined') {
          if (!document.getElementById('katex-hot-css')) {
            const link = document.createElement('link');
            link.id = 'katex-hot-css';
            link.rel = 'stylesheet';
            link.href = '/api/config?katexAsset=katex.min.css&v=2';
            const mainStyles = document.querySelector('link[href^="/styles.css"]');
            if (mainStyles && mainStyles.parentNode) {
              mainStyles.parentNode.insertBefore(link, mainStyles);
            } else {
              document.head.appendChild(link);
            }
          }
          await loadScriptDynamic('/api/config?katexAsset=katex.min.js&v=2');
          await loadScriptDynamic('/api/config?katexAsset=mhchem.min.js&v=2').catch(() => {});
          await loadScriptDynamic('/api/config?katexAsset=copy-tex.min.js&v=2').catch(() => {});
        }
        if (typeof window.KATEX_COMPLETIONS === 'undefined') {
          await loadScriptDynamic('/api/config?katexAsset=completions.js&v=2').catch(() => {});
        }
        return typeof window.katex !== 'undefined';
      } catch {
        katexFallbackPromise = null;
        return false;
      }
    })();
    return katexFallbackPromise;
  }

  // -------------------------------------------------------------------------
  // `||` Host Conversation Link Trigger
  // -------------------------------------------------------------------------

  function handlePipeLinkTrigger({ from, to, mode, textarea } = {}) {
    if (!ceEditor || typeof from !== 'number' || typeof to !== 'number') return;
    const ta = mode === 'source' ? textarea || el.sourceEditor : null;

    const applyRange = (start, end, insert) => {
      if (ta) {
        if (typeof ceEditor.replaceTextareaRange === 'function') {
          ceEditor.replaceTextareaRange(ta, start, end, insert);
        } else {
          ta.value = ta.value.slice(0, start) + insert + ta.value.slice(end);
          const caret = start + insert.length;
          ta.setSelectionRange(caret, caret);
        }
      } else {
        ceEditor.replaceRange(start, end, insert, { annotation: 'trigger' });
      }
      scheduleSave();
    };

    const upgrade = (oldMd, newMd) => {
      if (!oldMd || !newMd || oldMd === newMd) return;
      safeCall(() =>
        ta ? ceEditor.upgradeSubstring(oldMd, newMd, { textarea: ta }) : ceEditor.upgradeSubstring(oldMd, newMd)
      );
      renderSelectionOverlay();
      scheduleSave();
    };

    const knownConvId = String(state.hostConv?.conversationId || state.hostConvId || '').trim();
    if (knownConvId) {
      const hasSameCached = state.hostConv?.conversationId === knownConvId;
      const initialTitle =
        hasSameCached && state.hostConv.title
          ? state.hostConv.title
          : t('defaultConvLabel', knownConvId.slice(0, 8));
      const initialMd = `[${initialTitle}](conversation://${knownConvId})`;
      applyRange(from, to, initialMd);
      showToast(t('toastInsertedConvLink'));

      if (!hasSameCached || !state.hostConv?.hasRealTitle) {
        void refreshHostConversation(true).then((fresh) => {
          if (fresh?.conversationId === knownConvId && fresh.hasRealTitle && fresh.title) {
            upgrade(initialMd, `[${fresh.title}](conversation://${knownConvId})`);
          }
        });
      }
      return;
    }

    // Fallback when opened outside an Aux Pane with `?conversationId=` (cold global start)
    applyRange(from, to, '');
    void refreshHostConversation(true).then((fresh) => {
      if (!fresh?.conversationId) {
        showToast(t('toastNoHostConv'));
        return;
      }
      const label = fresh.title || t('defaultConvLabel', fresh.conversationId.slice(0, 8));
      const linkMd = `[${label}](conversation://${fresh.conversationId})`;
      const len = ta ? ta.value.length : ceEditor.getMarkdown().length;
      const insertPos = Math.max(0, Math.min(len, from));
      applyRange(insertPos, insertPos, linkMd);
      showToast(t('toastInsertedConvLink'));
    });
  }

  // -------------------------------------------------------------------------
  // conversation:// & file:// Link Handlers
  // -------------------------------------------------------------------------

  function tryMatchLocalNoteFromFileUri(fileUri) {
    if (!state.storage?.activeDir || !Array.isArray(state.notes) || !state.notes.length) {
      return null;
    }
    try {
      const cleanUri = String(fileUri || '').split('#')[0];
      const u = new URL(cleanUri);
      if (u.protocol !== 'file:') return null;
      let decoded = decodeURIComponent(u.pathname || '');
      if (/^\/[A-Za-z]:/.test(decoded)) decoded = decoded.slice(1);
      const normTarget = decoded.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const normActiveDir = String(state.storage.activeDir)
        .replace(/\\/g, '/')
        .replace(/\/+$/, '')
        .toLowerCase();
      if (!normTarget.startsWith(`${normActiveDir}/`)) return null;
      const rest = normTarget.slice(normActiveDir.length + 1);
      if (!rest || rest.includes('/')) return null;
      return state.notes.find((n) => n.name.toLowerCase() === rest) || null;
    } catch {
      return null;
    }
  }

  function handleOpenLink({ anchor, convId, fileUri, href } = {}) {
    const cid = String(convId || anchor?.dataset?.convId || '').trim();
    if (cid) {
      if (window.sidecar?.ui?.toggleConversation) {
        Promise.resolve(window.sidecar.ui.toggleConversation(cid)).catch(() => {});
      } else {
        showToast(t('toastHostConvUnsupported'));
      }
      return;
    }

    const fUri = String(fileUri || anchor?.dataset?.fileUri || '').trim();
    if (fUri) {
      const localNote = tryMatchLocalNoteFromFileUri(fUri);
      if (localNote) {
        void openNote(localNote.name);
        return;
      }
      const cleanUri = fUri.split('#')[0];
      if (window.sidecar?.ui?.toggleAuxPane) {
        Promise.resolve(window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: cleanUri })).catch(
          () => {}
        );
      } else {
        showToast(t('toastHostFileUnsupported'));
      }
      return;
    }

    const url = String(href || anchor?.getAttribute?.('href') || '').trim();
    if (/^(?:https?:\/\/|mailto:)/i.test(url)) {
      try {
        window.open(url, '_blank', 'noopener,noreferrer');
      } catch {
        // ignore popup blockers
      }
    }
  }

  // -------------------------------------------------------------------------
  // Formatting Toolbar Actions
  // -------------------------------------------------------------------------

  /** Legacy textarea formatter (used only if the engine lacks applyFormatToTextarea). */
  function formatTextareaFallback(ta, kind) {
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const val = ta.value;
    const sel = val.slice(start, end);
    if (['bold', 'italic', 'code'].includes(kind)) {
      const wrap = kind === 'bold' ? '**' : kind === 'italic' ? '*' : '`';
      const fallback =
        kind === 'bold' ? t('boldFallback') : kind === 'italic' ? t('italicFallback') : 'code';
      const insert = `${wrap}${sel || fallback}${wrap}`;
      ta.value = val.slice(0, start) + insert + val.slice(end);
      ta.focus();
      const pos = sel ? start + insert.length : start + wrap.length;
      ta.setSelectionRange(pos, sel ? pos : start + insert.length - wrap.length);
      return;
    }
    const prefixMap = { h1: '# ', h2: '## ', quote: '> ', list: '- ', ol: '1. ', todo: '- [ ] ' };
    const prefix = prefixMap[kind] || '';
    const lineStart = val.lastIndexOf('\n', start - 1) + 1;
    ta.value = val.slice(0, lineStart) + prefix + val.slice(lineStart);
    ta.focus();
    ta.setSelectionRange(start + prefix.length, end + prefix.length);
  }

  function applyFormat(kind) {
    if (!state.currentName || !ceEditor || !kind) return;

    if (state.sourceMode) {
      const ta = el.sourceEditor;
      if (typeof ceEditor.applyFormatToTextarea === 'function') {
        ceEditor.applyFormatToTextarea(ta, kind);
      } else {
        formatTextareaFallback(ta, kind);
      }
      if (document.activeElement !== ta) ta.focus();
      scheduleSave();
      return;
    }

    if (!safeCall(() => ceEditor.hasFocus(), false)) {
      ceEditor.focus();
    }
    ceEditor.applyFormat(kind);
  }

  // -------------------------------------------------------------------------
  // Status & Mode Switching
  // -------------------------------------------------------------------------

  function countChars(text) {
    return String(text || '').replace(/\s+/g, '').length;
  }

  function formatTime(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    if (d.toDateString() === now.toDateString()) {
      return t('todayTime', `${pad(d.getHours())}:${pad(d.getMinutes())}`);
    }
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function updateStatusUI() {
    el.wordCount.textContent = t('wordCount', countChars(getCurrentMarkdown()));
    if (!state.currentName) {
      el.saveStatus.textContent = '';
      el.saveStatus.classList.remove('dirty');
      return;
    }
    if (state.saving) {
      el.saveStatus.textContent = t('statusSaving');
      el.saveStatus.classList.add('dirty');
    } else if (state.dirty) {
      el.saveStatus.textContent = t('statusUnsaved');
      el.saveStatus.classList.add('dirty');
    } else {
      el.saveStatus.textContent = t('statusSaved');
      el.saveStatus.classList.remove('dirty');
    }
  }

  function updateBadgesUI() {
    if (!state.storage) return;
    const r = state.storage.agentRead !== false;
    const w = state.storage.agentWrite !== false;
    if (!r) {
      el.btnLockBadge.textContent = t('badgeNoAccess');
      el.btnLockBadge.classList.add('locked');
    } else if (!w) {
      el.btnLockBadge.textContent = t('badgeReadOnly');
      el.btnLockBadge.classList.add('locked');
    } else {
      el.btnLockBadge.textContent = t('badgeReadWrite');
      el.btnLockBadge.classList.remove('locked');
    }

    const isModeB = state.storage.quoteMode === 'modeB';
    el.btnQuoteBadge.textContent = isModeB ? t('badgeModeB') : t('badgeModeA');
    el.btnQuoteBadge.classList.toggle('mode-b', isModeB);
  }

  function updateDirIndicators() {
    if (!state.storage) return;
    const tag = state.storage.effectiveMode === 'custom' ? t('tagCustom') : t('tagWorkspace');
    el.btnDirIndicator.textContent = `${tag}: ${state.storage.activeDir}`;
    el.btnDrawerSettings.textContent = `📁 ${state.storage.activeDir}`;
    el.emptyDir.textContent = t('emptyDirPrefix', state.storage.activeDir);
    updateBadgesUI();
  }

  function closeEditorAutocomplete() {
    if (!ceEditor) return;
    if (typeof ceEditor.closeAutocomplete === 'function') safeCall(() => ceEditor.closeAutocomplete());
    else if (typeof ceEditor.closeLatexAc === 'function') safeCall(() => ceEditor.closeLatexAc());
  }

  function setSourceMode(toSource) {
    closeEditorAutocomplete();
    const next = Boolean(toSource);
    if (!state.currentName) {
      el.liveEditor.classList.add('hidden');
      el.sourceEditor.classList.add('hidden');
      el.fmtBar.classList.add('hidden');
      el.emptyState.classList.remove('hidden');
      hideSelectionBox();
      return;
    }

    el.emptyState.classList.add('hidden');
    el.fmtBar.classList.remove('hidden');

    if (next && !state.sourceMode) {
      el.sourceEditor.value = ceEditor ? ceEditor.getMarkdown() : el.sourceEditor.value;
    } else if (!next && state.sourceMode && ceEditor) {
      const srcMd = el.sourceEditor.value;
      if (srcMd !== ceEditor.getMarkdown()) {
        setEditorMarkdown(srcMd, { addToHistory: true });
      }
    }

    state.sourceMode = next;
    if (state.sourceMode) {
      el.liveEditor.classList.add('hidden');
      el.sourceEditor.classList.remove('hidden');
      el.btnMode.textContent = t('modeBtnLive');
      el.btnMode.classList.add('active');
      hideSelectionBox();
      el.sourceEditor.focus();
    } else {
      el.sourceEditor.classList.add('hidden');
      el.liveEditor.classList.remove('hidden');
      el.btnMode.textContent = t('modeBtnSource');
      el.btnMode.classList.remove('active');
      if (ceEditor) safeCall(() => ceEditor.refreshRender());
      renderSelectionOverlay();
    }
    updateStatusUI();
    reportBusyLock();
  }

  function toggleSourceMode() {
    if (!state.currentName) return;
    if (state.dirty) void flushSave();
    setSourceMode(!state.sourceMode);
  }

  // -------------------------------------------------------------------------
  // Notes Data Lifecycle
  // -------------------------------------------------------------------------

  async function flushSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
    if (!state.dirty || !state.currentName) {
      reportBusyLock();
      return;
    }
    const targetName = state.currentName;
    const content = getCurrentMarkdown();
    state.saving = true;
    updateStatusUI();
    try {
      const saved = await apiPost('/api/note/save', { name: targetName, content });
      if (state.currentName === targetName) {
        state.dirty = getCurrentMarkdown() !== content;
        state.lastNoteMtime = saved.updatedAt || state.lastNoteMtime;
        if (saved.dirDigest) state.lastDirDigest = saved.dirDigest;
      }
      if (state.selBox.active && state.selBox.noteName === targetName) {
        void syncSelectionToBackend({ resetDelivery: false, preserveConsumed: true });
      }
      const item = state.notes.find((n) => n.name === targetName);
      if (item) {
        item.updatedAt = saved.updatedAt;
        item.preview = saved.preview;
        item.size = saved.size;
        state.notes.sort((a, b) => b.updatedAt - a.updatedAt);
        renderNoteList();
      }
    } catch (err) {
      showToast(t('toastSaveErr', err.message));
    } finally {
      state.saving = false;
      updateStatusUI();
      reportBusyLock();
    }
  }

  function scheduleSave() {
    if (!state.currentName) return;
    state.dirty = true;
    updateStatusUI();
    reportBusyLock();
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      void flushSave();
    }, 450);
  }

  async function loadNotesAndOpen(preferredName = '') {
    try {
      const data = await apiGet('/api/notes');
      state.storage = data;
      ingestHostConvInfo(data.hostConv);
      ingestUpdateInfo(data.update);
      const prevEffective = getEffectiveLang();
      if (data.lang) {
        state.langPref = data.lang;
        state.pendingLangPref = data.lang;
      }
      state.lastDirDigest = data.dirDigest || '';
      state.notes = Array.isArray(data.notes) ? data.notes : [];

      if (getEffectiveLang() !== prevEffective) {
        applyI18nToDom();
      }

      if (data.selection && data.selection.active) {
        state.selBox = {
          active: true,
          unpinned: false,
          dragging: false,
          dragTopPx: null,
          consumed: data.quoteMode === 'modeB' ? false : Boolean(data.selection.consumed),
          noteName: data.selection.noteName || '',
          topIdx: data.selection.startBlockIdx ?? 0,
          anchorIdx: data.selection.endBlockIdx ?? 0,
        };
      }

      updateDirIndicators();
      renderNoteList();

      if (!state.notes.length) {
        state.currentName = '';
        state.dirty = false;
        state.lastNoteMtime = 0;
        setEditorMarkdown('', { addToHistory: false, clearHistory: true });
        el.sourceEditor.value = '';
        el.btnTitle.textContent = t('notebookTitleFallback');
        setSourceMode(false);
        updateStatusUI();
        reportBusyLock();
        return;
      }

      const target =
        (preferredName && state.notes.find((n) => n.name === preferredName)?.name) ||
        (state.currentName && state.notes.find((n) => n.name === state.currentName)?.name) ||
        state.notes[0].name;

      await openNote(target);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function openNote(name, focusLastLine = false) {
    if (state.dirty && state.currentName && state.currentName !== name) {
      await flushSave();
    }
    try {
      const note = await apiGet('/api/note', { name });
      const switching = state.currentName !== note.name;
      state.currentName = note.name;
      state.lastNoteMtime = note.updatedAt || 0;
      if (note.dirDigest) state.lastDirDigest = note.dirDigest;
      state.dirty = false;
      el.btnTitle.textContent = note.title;
      const content = String(note.content ?? '');
      setEditorMarkdown(content, {
        addToHistory: false,
        clearHistory: true,
        preserveScroll: !switching,
      });
      if (switching) el.liveEditor.scrollTop = 0;
      el.sourceEditor.value = content;
      setSourceMode(state.sourceMode);
      if (!state.sourceMode && focusLastLine) {
        focusDocEnd();
      }
      updateStatusUI();
      renderNoteList();
      renderSelectionOverlay();
      reportBusyLock();
    } catch (err) {
      showToast(err.message);
    }
  }

  async function createNewNote(customName = '') {
    if (state.dirty && state.currentName) {
      await flushSave();
    }
    try {
      const created = await apiPost('/api/note/create', { name: customName });
      hideNewNoteBox();
      closeDrawer();
      state.sourceMode = false;
      await loadNotesAndOpen(created.name);
      focusDocEnd();
      showToast(t('toastCreated', created.title));
    } catch (err) {
      showToast(err.message);
    }
  }

  async function renameCurrentNote(newTitle) {
    const trimmed = String(newTitle || '').trim();
    if (!state.currentName || !trimmed) return;
    if (state.dirty) await flushSave();
    try {
      const res = await apiPost('/api/note/rename', {
        oldName: state.currentName,
        newName: trimmed,
      });
      if (state.selBox.active && state.selBox.noteName === state.currentName) {
        state.selBox.noteName = res.name;
      }
      state.currentName = res.name;
      el.btnTitle.textContent = res.title;
      await loadNotesAndOpen(res.name);
      if (state.selBox.active) {
        void syncSelectionToBackend({ resetDelivery: false, preserveConsumed: true });
      }
      showToast(t('toastRenamed'));
    } catch (err) {
      showToast(err.message);
    }
  }

  async function deleteNoteByName(name) {
    try {
      await apiPost('/api/note/delete', { name });
      state.confirmDeleteName = '';
      if (state.selBox.active && state.selBox.noteName === name) {
        state.selBox.active = false;
      }
      if (state.currentName === name) {
        state.currentName = '';
        state.dirty = false;
      }
      await loadNotesAndOpen();
      showToast(t('toastDeleted'));
    } catch (err) {
      showToast(err.message);
    }
  }

  // -------------------------------------------------------------------------
  // Drawer Rendering & Actions
  // -------------------------------------------------------------------------

  function openDrawer() {
    state.confirmDeleteName = '';
    renderNoteList();
    el.drawerBackdrop.classList.remove('hidden');
    el.drawer.classList.add('open');
  }

  function closeDrawer() {
    el.drawer.classList.remove('open');
    el.drawerBackdrop.classList.add('hidden');
    hideNewNoteBox();
  }

  function showNewNoteBox() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ymd = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    el.inputNewName.value = t('defaultNewNoteName', ymd);
    el.newNoteBox.classList.remove('hidden');
    el.inputNewName.focus();
    el.inputNewName.select();
  }

  function hideNewNoteBox() {
    el.newNoteBox.classList.add('hidden');
  }

  function normalizePreviewText(preview) {
    if (!preview || preview === '空笔记' || preview === 'Empty note') {
      return t('emptyNotePreview');
    }
    return preview;
  }

  function renderNoteList() {
    const q = state.searchQuery.trim().toLowerCase();
    const filtered = q
      ? state.notes.filter(
          (n) =>
            n.title.toLowerCase().includes(q) ||
            (n.preview && n.preview.toLowerCase().includes(q))
        )
      : state.notes;

    if (!filtered.length) {
      el.noteList.innerHTML = `<div class="note-list-empty">${escapeHtml(
        q ? t('noSearchMatch') : t('emptyNoteList')
      )}</div>`;
      return;
    }

    el.noteList.innerHTML = '';
    for (const note of filtered) {
      const isCurrent = note.name === state.currentName;
      const isConfirming = note.name === state.confirmDeleteName;

      const row = document.createElement('div');
      row.className = `note-item${isCurrent ? ' active' : ''}${isConfirming ? ' confirming' : ''}`;

      const top = document.createElement('div');
      top.className = 'note-item-top';

      const title = document.createElement('div');
      title.className = 'note-item-title';
      title.textContent = note.title;
      top.appendChild(title);

      const actions = document.createElement('div');
      actions.className = 'note-item-actions';

      if (isConfirming) {
        const yes = document.createElement('button');
        yes.className = 'item-act-btn danger';
        yes.textContent = t('btnConfirmDelete');
        yes.addEventListener('click', (e) => {
          e.stopPropagation();
          void deleteNoteByName(note.name);
        });
        const no = document.createElement('button');
        no.className = 'item-act-btn';
        no.textContent = t('btnCancel');
        no.addEventListener('click', (e) => {
          e.stopPropagation();
          state.confirmDeleteName = '';
          renderNoteList();
        });
        actions.append(yes, no);
      } else {
        const del = document.createElement('button');
        del.className = 'item-act-btn danger';
        del.textContent = t('btnDelete');
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          state.confirmDeleteName = note.name;
          renderNoteList();
        });
        actions.appendChild(del);
      }

      top.appendChild(actions);
      row.appendChild(top);

      const preview = document.createElement('div');
      preview.className = 'note-item-preview';
      preview.textContent = normalizePreviewText(note.preview);
      row.appendChild(preview);

      const time = document.createElement('div');
      time.className = 'note-item-time';
      time.textContent = formatTime(note.updatedAt);
      row.appendChild(time);

      row.addEventListener('click', () => {
        closeDrawer();
        void openNote(note.name);
      });

      el.noteList.appendChild(row);
    }
  }

  // -------------------------------------------------------------------------
  // Inline Title Rename
  // -------------------------------------------------------------------------

  function startTitleRename() {
    if (!state.currentName) return;
    el.inputTitle.value = state.currentName.replace(/\.md$/i, '');
    el.btnTitle.classList.add('hidden');
    el.inputTitle.classList.remove('hidden');
    el.inputTitle.focus();
    el.inputTitle.select();
  }

  function finishTitleRename(commit) {
    if (el.inputTitle.classList.contains('hidden')) return;
    const nextVal = el.inputTitle.value.trim();
    el.inputTitle.classList.add('hidden');
    el.btnTitle.classList.remove('hidden');
    if (commit && nextVal && `${nextVal}.md` !== state.currentName) {
      void renameCurrentNote(nextVal);
    }
  }

  // -------------------------------------------------------------------------
  // Settings Modal
  // -------------------------------------------------------------------------

  function getSelectedStorageMode() {
    const checked = document.querySelector('input[name="storage-mode"]:checked');
    return checked ? checked.value : 'workspace';
  }

  function getSelectedQuoteMode() {
    const checked = document.querySelector('input[name="quote-mode"]:checked');
    return checked && checked.value === 'modeB' ? 'modeB' : 'modeA';
  }

  function syncSettingsCards() {
    const sMode = getSelectedStorageMode();
    el.cardModeWorkspace.classList.toggle('selected', sMode === 'workspace');
    el.cardModeCustom.classList.toggle('selected', sMode === 'custom');

    const qMode = getSelectedQuoteMode();
    el.cardQuoteA.classList.toggle('selected', qMode === 'modeA');
    el.cardQuoteB.classList.toggle('selected', qMode === 'modeB');

    updateWorkspacePathPreview();
  }

  function updateWorkspacePathPreview() {
    const sub = el.inputWsSubdir.value.trim().replace(/^[\\/]+|[\\/]+$/g, '');
    const ws = state.storage?.workspacePath || '';
    if (ws) {
      const sepChar = ws.includes('\\') ? '\\' : '/';
      const joined = sub ? `${ws}${ws.endsWith(sepChar) ? '' : sepChar}${sub}` : ws;
      el.wsResolvedPreview.textContent = t('wsResolvedPath', joined);
    } else {
      el.wsResolvedPreview.textContent = t('wsFallbackPath', state.storage?.fallbackDir || '');
    }
  }

  async function openSettings() {
    if (state.dirty) await flushSave();
    closeDrawer();
    el.settingsError.classList.add('hidden');
    el.folderBrowser.classList.add('hidden');

    try {
      const cfg = await apiGet('/api/config');
      state.storage = cfg;
      ingestUpdateInfo(cfg.update);
      state.langPref = cfg.lang || 'auto';
      state.pendingLangPref = state.langPref;
      syncLangSegmentUI(state.pendingLangPref);
      applyI18nToDom();

      el.chkAgentRead.checked = cfg.agentRead !== false;
      el.chkAgentWrite.checked = cfg.agentWrite !== false;

      const qVal = cfg.quoteMode === 'modeB' ? 'modeB' : 'modeA';
      const qRadio = document.querySelector(`input[name="quote-mode"][value="${qVal}"]`);
      if (qRadio) qRadio.checked = true;

      const sRadio = document.querySelector(`input[name="storage-mode"][value="${cfg.mode}"]`);
      if (sRadio) sRadio.checked = true;

      el.inputWsSubdir.value = cfg.workspaceSubdir ?? 'notes';
      el.inputCustomDir.value = cfg.customDir || cfg.activeDir || '';
      syncSettingsCards();
      el.settingsBackdrop.classList.remove('hidden');
    } catch (err) {
      showToast(err.message);
    }
  }

  function closeSettings(revertPreviewLang = false) {
    el.settingsBackdrop.classList.add('hidden');
    if (revertPreviewLang) {
      const savedLang = state.storage?.lang || 'auto';
      if (state.langPref !== savedLang) {
        state.langPref = savedLang;
        state.pendingLangPref = savedLang;
        applyI18nToDom();
      }
    }
  }

  async function loadFolderBrowser(targetPath) {
    try {
      const data = await apiGet('/api/fs/browse', { path: targetPath });
      state.browserPath = data.current || '';
      state.browserParent = data.parent || '';
      el.browserCurrent.textContent = state.browserPath || t('selectDrive');
      el.browserList.innerHTML = '';

      if (!data.dirs.length) {
        const empty = document.createElement('div');
        empty.className = 'note-list-empty';
        empty.textContent = t('noSubfolders');
        el.browserList.appendChild(empty);
        return;
      }

      for (const d of data.dirs) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'browser-row';
        btn.textContent = `📁 ${d.name}`;
        btn.addEventListener('click', () => {
          void loadFolderBrowser(d.path);
        });
        el.browserList.appendChild(btn);
      }
    } catch (err) {
      el.settingsError.textContent = err.message;
      el.settingsError.classList.remove('hidden');
    }
  }

  async function saveSettingsForm() {
    el.settingsError.classList.add('hidden');
    const mode = getSelectedStorageMode();
    const quoteMode = getSelectedQuoteMode();
    const customDir = el.inputCustomDir.value.trim();
    const workspaceSubdir = el.inputWsSubdir.value.trim();
    const agentRead = Boolean(el.chkAgentRead.checked);
    const agentWrite = Boolean(el.chkAgentWrite.checked);
    const lang = state.pendingLangPref || 'auto';

    try {
      const prevDir = state.storage?.activeDir || '';
      const prevQuoteMode = state.storage?.quoteMode || 'modeA';
      const updated = await apiPost('/api/config', {
        mode,
        quoteMode,
        customDir,
        workspaceSubdir,
        agentRead,
        agentWrite,
        lang,
        clientLocale: getEffectiveLang(lang),
      });
      state.storage = updated;
      state.langPref = updated.lang || lang;
      state.pendingLangPref = state.langPref;
      if (state.selBox.active && quoteMode !== prevQuoteMode) {
        state.selBox.consumed = false;
      }
      applyI18nToDom();
      closeSettings(false);
      if (updated.activeDir !== prevDir) {
        state.currentName = '';
        state.dirty = false;
        await loadNotesAndOpen();
      }
      showToast(t('toastSettingsSaved'));
    } catch (err) {
      el.settingsError.textContent = err.message;
      el.settingsError.classList.remove('hidden');
    }
  }

  // -------------------------------------------------------------------------
  // Auto-Update UI & Modal (Trailboard-style GitHub Releases updater)
  // -------------------------------------------------------------------------

  function ingestUpdateInfo(info) {
    if (!info || typeof info !== 'object') return;
    state.update = info;
    renderUpdateUI();
  }

  function renderUpdateUI() {
    const info = state.update;
    const hasUpdate = Boolean(info && info.hasUpdate && info.latestVersion);
    const curVer = (info && info.currentVersion) || '1.2.0';

    if (el.btnUpdatePill) {
      if (hasUpdate) {
        el.btnUpdatePill.textContent = `↑ v${info.latestVersion}`;
        el.btnUpdatePill.title = t('updatePillTitle');
        el.btnUpdatePill.classList.remove('hidden');
      } else {
        el.btnUpdatePill.classList.add('hidden');
      }
    }

    if (el.settingsVersion) {
      el.settingsVersion.textContent = `v${curVer}`;
    }

    if (el.settingsUpdateHint) {
      el.settingsUpdateHint.textContent = hasUpdate
        ? t('updateHintAvailable', info.latestVersion)
        : t('updateHintLatest', curVer);
    }

    if (el.btnCheckUpdate) {
      el.btnCheckUpdate.disabled = state.checkingUpdate;
      el.btnCheckUpdate.textContent = state.checkingUpdate
        ? t('btnCheckingUpdate')
        : t('btnCheckUpdate');
    }

    if (el.btnSettingsUpdate) {
      if (hasUpdate) {
        el.btnSettingsUpdate.textContent = t('btnUpdateTo', info.latestVersion);
        el.btnSettingsUpdate.classList.remove('hidden');
      } else {
        el.btnSettingsUpdate.classList.add('hidden');
      }
    }
  }

  function renderUpdateModal() {
    if (!el.updateBackdrop || el.updateBackdrop.classList.contains('hidden')) return;
    const info = state.updateModalInfo || state.update;
    if (!info) return;

    const latest = info.latestVersion || info.currentVersion || '';
    const current = info.currentVersion || '1.2.0';
    el.updateTitle.textContent = t('updateModalTitle', latest);
    el.updateVersionDiff.textContent = `v${current} → v${latest}`;

    const notes = String(info.notes || '').trim();
    if (notes) {
      el.updateReleaseNotes.textContent = notes;
      el.updateReleaseNotes.classList.remove('hidden');
    } else {
      el.updateReleaseNotes.classList.add('hidden');
    }

    const done = Boolean(state.updateDoneMsg);
    if (done) {
      el.updateSuccess.textContent = state.updateDoneMsg;
      el.updateSuccess.classList.remove('hidden');
    } else {
      el.updateSuccess.classList.add('hidden');
    }

    if (state.updateErrMsg) {
      el.updateError.textContent = state.updateErrMsg;
      el.updateError.classList.remove('hidden');
    } else {
      el.updateError.classList.add('hidden');
    }

    el.updateSafeHint.classList.toggle('hidden', done);
    el.updateSafeHint.textContent = t('updateSafeHint');

    if (info.releaseUrl) {
      el.btnUpdateReleaseLink.title = info.releaseUrl;
      el.btnUpdateReleaseLink.textContent = t('updateReleaseLink');
      el.btnUpdateReleaseLink.classList.remove('hidden');
    } else {
      el.btnUpdateReleaseLink.classList.add('hidden');
    }

    el.btnUpdateLater.textContent = done ? t('btnUpdateClose') : t('btnUpdateLater');
    el.btnUpdateLater.disabled = state.applyingUpdate;
    el.btnUpdateClose.disabled = state.applyingUpdate;

    el.btnUpdateApply.classList.toggle('hidden', done);
    el.btnUpdateApply.disabled = state.applyingUpdate;
    el.btnUpdateApply.textContent = state.applyingUpdate ? t('btnUpdating') : t('btnUpdateApply');
  }

  function openUpdateModal(info = state.update) {
    if (!el.updateBackdrop || !info) return;
    state.updateModalInfo = { ...info };
    state.updateDoneMsg = '';
    state.updateErrMsg = '';
    state.applyingUpdate = false;
    el.updateBackdrop.classList.remove('hidden');
    renderUpdateModal();
  }

  function closeUpdateModal() {
    if (state.applyingUpdate) return;
    if (el.updateBackdrop) el.updateBackdrop.classList.add('hidden');
    state.updateModalInfo = null;
    state.updateDoneMsg = '';
    state.updateErrMsg = '';
  }

  async function handleCheckUpdate() {
    if (state.checkingUpdate) return;
    state.checkingUpdate = true;
    renderUpdateUI();
    try {
      const res = await apiGet('/api/update/check', { force: '1' });
      const info = res && res.update;
      if (!info) {
        showToast(t('toastCheckUpdateFailed'));
        return;
      }
      ingestUpdateInfo(info);
      if (info.error) {
        showToast(info.error);
        return;
      }
      if (info.hasUpdate && info.latestVersion) {
        openUpdateModal(info);
      } else {
        showToast(t('toastUpToDate', info.currentVersion || '1.2.0'));
      }
    } catch (err) {
      showToast(err.message || t('toastCheckUpdateFailed'));
    } finally {
      state.checkingUpdate = false;
      renderUpdateUI();
    }
  }

  async function handleApplyUpdate() {
    if (state.applyingUpdate) return;
    if (state.dirty) await flushSave();
    state.applyingUpdate = true;
    state.updateErrMsg = '';
    renderUpdateModal();
    try {
      const res = await apiPost('/api/update/apply', {});
      state.updateDoneMsg = (res && res.message) || t('updateSuccessFallback');
      if (res && res.update) {
        ingestUpdateInfo(res.update);
      } else if (state.update && res && res.version) {
        ingestUpdateInfo({ ...state.update, currentVersion: res.version, hasUpdate: false });
      }
      showToast(t('toastUpdateDone'));
    } catch (err) {
      state.updateErrMsg = (err && err.message) || t('updateApplyFailed');
    } finally {
      state.applyingUpdate = false;
      renderUpdateModal();
    }
  }

  // -------------------------------------------------------------------------
  // Editor Construction
  // -------------------------------------------------------------------------

  function createCeEditor() {
    const CeEngine = globalThis.NotebookEditor?.CeEngine;
    if (!CeEngine || typeof CeEngine.createEditor !== 'function') {
      console.error('[md-notes] NotebookEditor.CeEngine is unavailable; editor cannot start.');
      return null;
    }
    const editor = CeEngine.createEditor({
      rootEl: el.blocksRoot,
      scrollEl: el.liveEditor,
      appEl: el.app || document.body,
      latexAcEl: el.latexAc,
      initialMarkdown: '',
      t,
      onChange: () => {
        if (suppressEditorChange) return;
        scheduleSave();
        if (state.selBox.active) renderSelectionOverlay();
      },
      onSelectionChange: () => {},
      onFocusChange: (focused) => {
        reportBusyLock();
        if (!focused && state.dirty) void flushSave();
      },
      onRender: () => {
        if (state.selBox.active) renderSelectionOverlay();
      },
      onSpawnSelectionBox: (blockIdx) => {
        if (!state.currentName) return;
        if (state.dirty) void flushSave();
        spawnSelectionBoxAt(blockIdx);
      },
      onTriggerPipeLink: (info) => handlePipeLinkTrigger(info),
      onOpenLink: (info) => handleOpenLink(info),
    });
    if (editor && typeof editor.attachSourceTextareaHelpers === 'function') {
      safeCall(() => editor.attachSourceTextareaHelpers(el.sourceEditor));
    }
    return editor;
  }

  // -------------------------------------------------------------------------
  // Event Bindings
  // -------------------------------------------------------------------------

  function bindEvents() {
    window.addEventListener('focus', () => {
      reportBusyLock(true);
      void pollExternalChanges();
    });

    window.addEventListener('blur', () => {
      reportBusyLock(true);
    });

    // Click on empty space below the last line -> caret at the end of the note
    // (appending a fresh line when the last line has content).
    el.liveEditor.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target !== el.liveEditor) return;
      if (!ceEditor || state.sourceMode || !state.currentName) return;
      const lastLine = el.blocksRoot.lastElementChild;
      if (lastLine && e.clientY < lastLine.getBoundingClientRect().bottom) return;
      e.preventDefault();
      focusDocEnd({ ensureTrailingEmptyLine: true });
    });

    el.btnDrawer.addEventListener('click', openDrawer);
    el.btnDrawerClose.addEventListener('click', closeDrawer);
    el.drawerBackdrop.addEventListener('click', closeDrawer);

    el.btnNew.addEventListener('click', () => {
      openDrawer();
      showNewNoteBox();
    });
    el.btnDrawerNew.addEventListener('click', showNewNoteBox);
    el.btnEmptyCreate.addEventListener('click', () => void createNewNote());
    el.btnNewCancel.addEventListener('click', hideNewNoteBox);
    el.btnNewConfirm.addEventListener('click', () => void createNewNote(el.inputNewName.value));
    el.inputNewName.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void createNewNote(el.inputNewName.value);
      } else if (e.key === 'Escape') {
        hideNewNoteBox();
      }
    });

    el.inputSearch.addEventListener('input', () => {
      state.searchQuery = el.inputSearch.value;
      renderNoteList();
    });

    el.btnTitle.addEventListener('click', startTitleRename);
    el.inputTitle.addEventListener('blur', () => finishTitleRename(true));
    el.inputTitle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        finishTitleRename(true);
      } else if (e.key === 'Escape') {
        finishTitleRename(false);
      }
    });

    el.btnMode.addEventListener('mousedown', (e) => e.preventDefault());
    el.btnMode.addEventListener('click', toggleSourceMode);

    // Keep #blocks-root selection & focus while clicking toolbar buttons.
    el.fmtBar.addEventListener('mousedown', (e) => {
      if (e.target instanceof Element && e.target.closest('.fmt-btn')) {
        e.preventDefault();
      }
    });
    el.fmtBar.addEventListener('click', (e) => {
      const btn = e.target instanceof Element ? e.target.closest('.fmt-btn') : null;
      if (!btn) return;
      e.preventDefault();
      applyFormat(btn.dataset.fmt);
    });

    // Source textarea: the engine owns ||, ￥￥, KaTeX AC, Tab and Ctrl+B
    // (attachSourceTextareaHelpers); the shell only persists and tracks focus.
    el.sourceEditor.addEventListener('input', () => {
      if (state.sourceMode) scheduleSave();
    });
    el.sourceEditor.addEventListener('focus', () => reportBusyLock());
    el.sourceEditor.addEventListener('blur', () => {
      reportBusyLock();
      void flushSave();
    });

    el.langSeg.addEventListener('click', (e) => {
      const btn = e.target instanceof Element ? e.target.closest('.lang-seg-btn') : null;
      if (!btn) return;
      const nextPref = btn.dataset.lang || 'auto';
      state.pendingLangPref = nextPref;
      state.langPref = nextPref;
      syncLangSegmentUI(nextPref);
      applyI18nToDom();
    });

    el.btnSettings.addEventListener('click', () => void openSettings());
    el.btnLockBadge.addEventListener('click', () => void openSettings());
    el.btnQuoteBadge.addEventListener('click', () => void openSettings());
    el.btnDirIndicator.addEventListener('click', () => void openSettings());
    el.btnDrawerSettings.addEventListener('click', () => void openSettings());
    el.btnSettingsClose.addEventListener('click', () => closeSettings(true));
    el.btnSettingsCancel.addEventListener('click', () => closeSettings(true));
    el.settingsBackdrop.addEventListener('click', (e) => {
      if (e.target === el.settingsBackdrop) closeSettings(true);
    });
    el.btnSettingsSave.addEventListener('click', () => void saveSettingsForm());

    if (el.btnUpdatePill) {
      el.btnUpdatePill.addEventListener('click', () => {
        if (state.update && state.update.hasUpdate) openUpdateModal(state.update);
      });
    }
    if (el.btnCheckUpdate) {
      el.btnCheckUpdate.addEventListener('click', () => void handleCheckUpdate());
    }
    if (el.btnSettingsUpdate) {
      el.btnSettingsUpdate.addEventListener('click', () => {
        if (state.update && state.update.hasUpdate) openUpdateModal(state.update);
      });
    }
    if (el.btnUpdateClose) {
      el.btnUpdateClose.addEventListener('click', closeUpdateModal);
    }
    if (el.btnUpdateLater) {
      el.btnUpdateLater.addEventListener('click', closeUpdateModal);
    }
    if (el.updateBackdrop) {
      el.updateBackdrop.addEventListener('click', (e) => {
        if (e.target === el.updateBackdrop) closeUpdateModal();
      });
    }
    if (el.btnUpdateReleaseLink) {
      el.btnUpdateReleaseLink.addEventListener('click', () => {
        const url = (state.updateModalInfo || state.update)?.releaseUrl;
        if (url && /^https?:\/\//i.test(url)) {
          try {
            window.open(url, '_blank', 'noopener,noreferrer');
          } catch {
            // ignore popup blockers
          }
        }
      });
    }
    if (el.btnUpdateApply) {
      el.btnUpdateApply.addEventListener('click', () => void handleApplyUpdate());
    }

    el.chkAgentRead.addEventListener('change', () => {
      if (!el.chkAgentRead.checked) {
        el.chkAgentWrite.checked = false;
      }
    });
    el.chkAgentWrite.addEventListener('change', () => {
      if (el.chkAgentWrite.checked) {
        el.chkAgentRead.checked = true;
      }
    });

    for (const radio of document.querySelectorAll('input[name="storage-mode"], input[name="quote-mode"]')) {
      radio.addEventListener('change', syncSettingsCards);
    }
    el.inputWsSubdir.addEventListener('input', updateWorkspacePathPreview);
    el.btnPresetNotes.addEventListener('click', () => {
      document.querySelector('input[name="storage-mode"][value="workspace"]').checked = true;
      el.inputWsSubdir.value = 'notes';
      syncSettingsCards();
    });
    el.btnPresetRoot.addEventListener('click', () => {
      document.querySelector('input[name="storage-mode"][value="workspace"]').checked = true;
      el.inputWsSubdir.value = '';
      syncSettingsCards();
    });
    el.inputCustomDir.addEventListener('focus', () => {
      document.querySelector('input[name="storage-mode"][value="custom"]').checked = true;
      syncSettingsCards();
    });

    el.btnBrowseToggle.addEventListener('click', () => {
      document.querySelector('input[name="storage-mode"][value="custom"]').checked = true;
      syncSettingsCards();
      const isHidden = el.folderBrowser.classList.contains('hidden');
      el.folderBrowser.classList.toggle('hidden', !isHidden);
      if (isHidden) {
        const seed = el.inputCustomDir.value.trim() || state.storage?.workspacePath || '';
        void loadFolderBrowser(seed);
      }
    });

    el.btnBrowseUp.addEventListener('click', () => {
      void loadFolderBrowser(state.browserParent);
    });

    el.btnBrowseSelect.addEventListener('click', () => {
      if (state.browserPath) {
        el.inputCustomDir.value = state.browserPath;
        el.folderBrowser.classList.add('hidden');
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.defaultPrevented && e.key === 'Escape') return;
      const mod = e.ctrlKey || e.metaKey;
      const key = String(e.key || '').toLowerCase();
      if (mod && !e.altKey && key === 's') {
        e.preventDefault();
        void flushSave().then(() => showToast(t('toastSaved')));
      } else if (mod && !e.altKey && key === 'e') {
        if (state.currentName && el.settingsBackdrop.classList.contains('hidden')) {
          e.preventDefault();
          toggleSourceMode();
        }
      } else if (mod && !e.altKey && key === 'n') {
        e.preventDefault();
        openDrawer();
        showNewNoteBox();
      } else if (e.key === 'Escape') {
        if (ceEditor && safeCall(() => ceEditor.isAutocompleteOpen?.(), false)) {
          closeEditorAutocomplete();
        } else if (el.updateBackdrop && !el.updateBackdrop.classList.contains('hidden')) {
          closeUpdateModal();
        } else if (!el.settingsBackdrop.classList.contains('hidden')) {
          closeSettings(true);
        } else if (el.drawer.classList.contains('open')) {
          closeDrawer();
        } else if (!state.sourceMode && ceEditor && safeCall(() => ceEditor.hasFocus(), false)) {
          closeEditorAutocomplete();
          ceEditor.blur();
          if (state.dirty) void flushSave();
        }
      }
    });

    window.addEventListener('beforeunload', () => {
      state.lastSentBusyLock = null;
      void apiPost('/api/lock-state', { focusedAndUnsaved: false, activeNote: '' }).catch(() => {});
      if (state.dirty) {
        void flushSave();
      }
    });
  }

  // -------------------------------------------------------------------------
  // Bootstrap
  // -------------------------------------------------------------------------

  async function applyWorkspaceUris(uris) {
    const nextUri = Array.isArray(uris) && uris.length > 0 ? String(uris[0]) : '';
    if (nextUri === state.workspaceUri && state.storage) return;
    if (state.dirty) await flushSave();
    state.workspaceUri = nextUri;
    state.currentName = '';
    await loadNotesAndOpen();
  }

  async function init() {
    ceEditor = createCeEditor();
    bindEvents();
    applyI18nToDom();
    setupSelectionDragEvents();

    void ensureKatexLoaded().then((loaded) => {
      if (loaded && ceEditor && !state.sourceMode && state.currentName) {
        safeCall(() => ceEditor.refreshRender());
        renderSelectionOverlay();
      }
    });

    void refreshHostConversation(false);

    window.addEventListener('message', (event) => {
      const nextConvId = event.data?.payload?.conversationId;
      if (typeof nextConvId === 'string' && nextConvId.trim() && nextConvId.trim() !== state.hostConvId) {
        state.hostConvId = nextConvId.trim();
        state.hostConv = {
          conversationId: state.hostConvId,
          title: t('defaultConvLabel', state.hostConvId.slice(0, 8)),
          hasRealTitle: false,
        };
        void refreshHostConversation(true);
      }
    });

    setInterval(() => {
      void pollExternalChanges();
    }, 1200);

    setInterval(() => {
      if (isFocusUnsavedLocked()) {
        reportBusyLock(true);
      }
    }, 3000);

    if (window.sidecar?.onWorkspaceChange) {
      window.sidecar.onWorkspaceChange((uris) => {
        void applyWorkspaceUris(uris);
      });
    }
    if (window.sidecar?.getWorkspaceUris) {
      try {
        const uris = await Promise.race([
          window.sidecar.getWorkspaceUris(),
          new Promise((resolve) => setTimeout(() => resolve([]), 600)),
        ]);
        await applyWorkspaceUris(uris);
        return;
      } catch {
        // Fall through
      }
    }
    await loadNotesAndOpen();
  }

  // Debug / E2E handle (read-mostly): inspect shell state and the editor instance.
  globalThis.NotebookEditor = globalThis.NotebookEditor || {};
  globalThis.NotebookEditor.AppShell = {
    get editor() {
      return ceEditor;
    },
    state,
    t,
    applyFormat,
    setSourceMode,
    toggleSourceMode,
    spawnSelectionBoxAt,
    clearSelectionBox,
    renderSelectionOverlay,
    computeLineRangeAndText,
    getCurrentMarkdown,
    flushSave,
  };

  void init();
})();
