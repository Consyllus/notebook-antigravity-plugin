// Comprehensive unit & integration tests for editor/ce-engine.js
// Covers controlled contenteditable mount, incremental DOM diffing, multi-line
// mouse drag selection + Backspace/Delete, raw Markdown copy/cut/paste, Chinese
// IME bridge (including over multi-line selection), ￥￥ / 、 / || / @@ triggers,
// KaTeX autocomplete popup, widget/link clicks, Source Mode textarea helpers,
// and AppShell alignment contracts (#4, #9, #10, #11).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const editorDir = path.join(here, '..', 'editor');

await import(pathToFileURL(path.join(editorDir, 'doc-model.js')).href);
await import(pathToFileURL(path.join(editorDir, 'segment-map.js')).href);
await import(pathToFileURL(path.join(editorDir, 'ce-engine.js')).href);

const { DocModel, SegmentMap, CeEngine } = globalThis.NotebookEditor;

// ---------------------------------------------------------------------------
// Mock DOM + Event + Selection + Range + Clipboard Harness
// ---------------------------------------------------------------------------

class MEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles !== false;
    this.cancelable = init.cancelable !== false;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.immediatePropagationStopped = false;
    this.target = init.target || null;
    this.currentTarget = null;
    Object.assign(this, init);
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {
    this.propagationStopped = true;
  }
  stopImmediatePropagation() {
    this.immediatePropagationStopped = true;
    this.propagationStopped = true;
  }
}

class MEventTarget {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this._listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx !== -1) arr.splice(idx, 1);
  }
  dispatchEvent(ev) {
    if (!ev.target) ev.target = this;
    let cur = this;
    while (cur) {
      ev.currentTarget = cur;
      const list = cur._listeners && cur._listeners.get(ev.type);
      if (list) {
        for (const fn of list.slice()) {
          fn.call(cur, ev);
          if (ev.immediatePropagationStopped) break;
        }
      }
      if (!ev.bubbles || ev.propagationStopped) break;
      cur = cur.parentNode || null;
    }
    return !ev.defaultPrevented;
  }
}

class MNode extends MEventTarget {
  constructor(doc) {
    super();
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
  }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const k = this.parentNode.childNodes;
    return k[k.indexOf(this) + 1] || null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const k = this.parentNode.childNodes;
    return k[k.indexOf(this) - 1] || null;
  }
  appendChild(n) {
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  insertBefore(n, ref) {
    if (!ref) return this.appendChild(n);
    if (n.parentNode) n.parentNode.removeChild(n);
    const i = this.childNodes.indexOf(ref);
    n.parentNode = this;
    if (i === -1) this.childNodes.push(n);
    else this.childNodes.splice(i, 0, n);
    return n;
  }
  removeChild(n) {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
    return n;
  }
  replaceChild(n, old) {
    this.insertBefore(n, old);
    return this.removeChild(old);
  }
  contains(n) {
    for (let x = n; x; x = x.parentNode) if (x === this) return true;
    return false;
  }
}

class MText extends MNode {
  constructor(doc, data) {
    super(doc);
    this.nodeType = 3;
    this.nodeName = '#text';
    this.data = String(data);
  }
  get length() {
    return this.data.length;
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(v) {
    this.data = String(v);
  }
  get textContent() {
    return this.data;
  }
  set textContent(v) {
    this.data = String(v);
  }
}

function parseSimpleHtml(doc, parent, html) {
  // Lightweight parser for table/katex/anchor snippets in tests so clicks inside
  // rendered <table><thead><tr><th> / <tbody><tr><td> and <a> work realistically.
  const tokenRe = /<\/?([a-zA-Z0-9]+)((?:\s+[a-zA-Z0-9_-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/g;
  const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
  const stack = [parent];
  let m;
  while ((m = tokenRe.exec(html))) {
    if (m[3] !== undefined) {
      const txt = m[3]
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&');
      stack[stack.length - 1].appendChild(new MText(doc, txt));
      continue;
    }
    const raw = m[0];
    const tag = m[1].toLowerCase();
    if (raw.startsWith('</')) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const el = doc.createElement(tag);
    const attrs = m[2] || '';
    let am;
    while ((am = attrRe.exec(attrs))) {
      el.setAttribute(am[1], am[2] ?? '');
    }
    stack[stack.length - 1].appendChild(el);
    const voidTag = tag === 'br' || tag === 'hr' || tag === 'input' || raw.endsWith('/>');
    if (!voidTag) stack.push(el);
  }
}

function matchesSingleSelector(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  const s = sel.trim();
  if (!s) return false;
  const attrMatch = s.match(/^([a-zA-Z0-9_-]*)\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
  if (attrMatch) {
    const [, tag, attr, val] = attrMatch;
    if (tag && el.tagName !== tag.toUpperCase()) return false;
    if (!el.hasAttribute(attr)) return false;
    return val === undefined ? true : el.getAttribute(attr) === val;
  }
  if (s.includes('.')) {
    const [tag, ...classes] = s.split('.');
    if (tag && el.tagName !== tag.toUpperCase()) return false;
    return classes.every((c) => el.classList.contains(c));
  }
  return el.tagName === s.toUpperCase();
}

function matchesSelectorList(el, selectorList) {
  return String(selectorList)
    .split(',')
    .some((part) => matchesSingleSelector(el, part));
}

class MElement extends MNode {
  constructor(doc, tag) {
    super(doc);
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.nodeName = this.tagName;
    this.attrs = new Map();
    this.checked = false;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollHeight = 160;
    this.offsetTop = 0;
    this.offsetLeft = 0;
    this.offsetWidth = 300;
    this.offsetHeight = 22;
    this.clientTop = 0;
    this.clientLeft = 0;
    this.clientWidth = 300;
    this._rect = null;
    const styleMap = new Map();
    this.style = {
      setProperty: (k, v) => styleMap.set(k, String(v)),
      getPropertyValue: (k) => styleMap.get(k) || '',
      removeProperty: (k) => styleMap.delete(k),
    };
  }
  set id(v) {
    this.setAttribute('id', v);
  }
  get id() {
    return this.getAttribute('id') || '';
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this.attrs.has(k);
  }
  removeAttribute(k) {
    this.attrs.delete(k);
  }
  get children() {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get lastElementChild() {
    const ch = this.children;
    return ch[ch.length - 1] || null;
  }
  get className() {
    return this.getAttribute('class') || '';
  }
  set className(v) {
    this.setAttribute('class', v);
  }
  get classList() {
    const self = this;
    const split = () => self.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c) => split().includes(c),
      add: (...cs) => {
        const cur = new Set(split());
        for (const c of cs) if (c) cur.add(c);
        self.className = [...cur].join(' ');
      },
      remove: (...cs) => {
        const rm = new Set(cs);
        self.className = split()
          .filter((c) => !rm.has(c))
          .join(' ');
      },
      toggle: (c, force) => {
        const has = split().includes(c);
        const next = force === undefined ? !has : Boolean(force);
        if (next && !has) self.classList.add(c);
        else if (!next && has) self.classList.remove(c);
        return next;
      },
    };
  }
  get dataset() {
    const o = {};
    for (const [k, v] of this.attrs) {
      if (k.startsWith('data-')) {
        o[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
      }
    }
    return o;
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this._html = '';
    if (v !== '' && v !== null && v !== undefined) {
      this.appendChild(new MText(this.ownerDocument, String(v)));
    }
  }
  set innerHTML(html) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this._html = String(html);
    if (this._html) parseSimpleHtml(this.ownerDocument, this, this._html);
  }
  get innerHTML() {
    return this._html || '';
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelectorList(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1) {
          if (matchesSelectorList(c, selector)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  focus() {
    if (this.ownerDocument.activeElement === this) return;
    const prev = this.ownerDocument.activeElement;
    this.ownerDocument.activeElement = this;
    if (prev && prev !== this) prev.dispatchEvent(new MEvent('blur', { bubbles: false }));
    this.dispatchEvent(new MEvent('focus', { bubbles: false }));
  }
  blur() {
    if (this.ownerDocument.activeElement !== this) return;
    this.ownerDocument.activeElement = null;
    this.dispatchEvent(new MEvent('blur', { bubbles: false }));
  }
  scrollIntoView() {}
  getBoundingClientRect() {
    if (this._rect) return { ...this._rect };
    if (this.classList.contains('ce-line-collapsed')) {
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    }
    return {
      top: this.offsetTop,
      bottom: this.offsetTop + this.offsetHeight,
      left: this.offsetLeft,
      right: this.offsetLeft + this.offsetWidth,
      width: this.offsetWidth,
      height: this.offsetHeight,
    };
  }
}

class MTextArea extends MElement {
  constructor(doc) {
    super(doc, 'textarea');
    this._val = '';
    this.selectionStart = 0;
    this.selectionEnd = 0;
  }
  get value() {
    return this._val;
  }
  set value(v) {
    this._val = String(v);
    this.selectionStart = Math.min(this.selectionStart, this._val.length);
    this.selectionEnd = Math.min(this.selectionEnd, this._val.length);
  }
  setSelectionRange(s, e) {
    this.selectionStart = Math.max(0, Math.min(this._val.length, s));
    this.selectionEnd = Math.max(0, Math.min(this._val.length, e));
  }
}

class MRange {
  constructor() {
    this.startContainer = null;
    this.startOffset = 0;
    this.endContainer = null;
    this.endOffset = 0;
  }
  setStart(n, o) {
    this.startContainer = n;
    this.startOffset = o;
  }
  setEnd(n, o) {
    this.endContainer = n;
    this.endOffset = o;
  }
  collapse(toStart) {
    if (toStart) {
      this.endContainer = this.startContainer;
      this.endOffset = this.startOffset;
    } else {
      this.startContainer = this.endContainer;
      this.startOffset = this.endOffset;
    }
  }
  cloneRange() {
    const r = new MRange();
    r.startContainer = this.startContainer;
    r.startOffset = this.startOffset;
    r.endContainer = this.endContainer;
    r.endOffset = this.endOffset;
    return r;
  }
  getBoundingClientRect() {
    return { top: 48, bottom: 68, left: 24, right: 24, width: 0, height: 20 };
  }
  getClientRects() {
    return [this.getBoundingClientRect()];
  }
}

class MSelection {
  constructor() {
    this.anchorNode = null;
    this.anchorOffset = 0;
    this.focusNode = null;
    this.focusOffset = 0;
    this.setCalls = 0;
  }
  get rangeCount() {
    return this.anchorNode && this.focusNode ? 1 : 0;
  }
  get isCollapsed() {
    return this.anchorNode === this.focusNode && this.anchorOffset === this.focusOffset;
  }
  setBaseAndExtent(an, ao, fn, fo) {
    this.setCalls++;
    this.anchorNode = an;
    this.anchorOffset = ao;
    this.focusNode = fn;
    this.focusOffset = fo;
  }
  removeAllRanges() {
    this.anchorNode = null;
    this.focusNode = null;
    this.anchorOffset = 0;
    this.focusOffset = 0;
  }
  getRangeAt() {
    const r = new MRange();
    r.setStart(this.anchorNode, this.anchorOffset);
    r.setEnd(this.focusNode, this.focusOffset);
    return r;
  }
}

class MClipboardData {
  constructor(initial = {}) {
    this.map = new Map(Object.entries(initial));
  }
  setData(type, val) {
    this.map.set(type, String(val));
  }
  getData(type) {
    return this.map.get(type) || '';
  }
}

class MWindow extends MEventTarget {
  constructor(doc) {
    super();
    this.document = doc;
    this._rafQueue = [];
    this.KATEX_COMPLETIONS = {
      cmds: [
        ['\\frac', '\\frac{$0}{}', '\\frac{a}{b}', 3],
        ['\\alpha', '\\alpha', '\\alpha', 3],
        ['\\beta', '\\beta', '\\beta', 2],
        ['\\sqrt', '\\sqrt{$0}', '\\sqrt{x}', 3],
      ],
      envs: [
        ['bmatrix', '', '\\begin{bmatrix} a & b \\end{bmatrix}', 3],
        ['aligned', '', '\\begin{aligned} a &= b \\end{aligned}', 3],
      ],
    };
  }
  getSelection() {
    return this.document.selection;
  }
  requestAnimationFrame(fn) {
    this._rafQueue.push(fn);
    return this._rafQueue.length;
  }
  flushRaf() {
    while (this._rafQueue.length) {
      const fn = this._rafQueue.shift();
      fn();
    }
  }
}

class MDocument extends MEventTarget {
  constructor() {
    super();
    this.nodeType = 9;
    this.selection = new MSelection();
    this.activeElement = null;
    this.defaultView = new MWindow(this);
    this.body = new MElement(this, 'body');
    this.body.parentNode = this;
    this.body._rect = { top: 0, bottom: 700, left: 0, right: 360, width: 360, height: 700 };
  }
  createElement(tag) {
    if (String(tag).toLowerCase() === 'textarea') return new MTextArea(this);
    return new MElement(this, tag);
  }
  createTextNode(s) {
    return new MText(this, s);
  }
  createRange() {
    return new MRange();
  }
  getSelection() {
    return this.selection;
  }
  getElementById(id) {
    const found = this.body.querySelectorAll(`[id="${id}"]`);
    return found[0] || null;
  }
}

function createHarness(initialMarkdown = '', extraConfig = {}) {
  const doc = new MDocument();
  const win = doc.defaultView;
  globalThis.KATEX_COMPLETIONS = win.KATEX_COMPLETIONS;

  const appEl = doc.createElement('div');
  appEl.id = 'app';
  appEl._rect = { top: 0, bottom: 640, left: 0, right: 360, width: 360, height: 640 };
  doc.body.appendChild(appEl);

  const scrollEl = doc.createElement('div');
  scrollEl.id = 'live-editor';
  scrollEl._rect = { top: 40, bottom: 600, left: 0, right: 360, width: 360, height: 560 };
  appEl.appendChild(scrollEl);

  const rootEl = doc.createElement('div');
  rootEl.id = 'blocks-root';
  rootEl._rect = { top: 52, bottom: 580, left: 16, right: 344, width: 328, height: 528 };
  scrollEl.appendChild(rootEl);

  const latexAcEl = doc.createElement('div');
  latexAcEl.id = 'latex-ac';
  latexAcEl.className = 'latex-ac hidden';
  appEl.appendChild(latexAcEl);

  const events = {
    changes: [],
    selections: [],
    focuses: [],
    renders: 0,
    spawnBoxes: [],
    pipeTriggers: [],
    openedLinks: [],
  };

  const editor = CeEngine.createEditor({
    rootEl,
    scrollEl,
    appEl,
    latexAcEl,
    document: doc,
    window: win,
    initialMarkdown,
    onChange: (md, meta) => {
      events.changes.push({ md, meta });
      if (extraConfig.onChange) extraConfig.onChange(md, meta);
    },
    onSelectionChange: (st) => {
      events.selections.push(st.selection);
      if (extraConfig.onSelectionChange) extraConfig.onSelectionChange(st);
    },
    onFocusChange: (f) => {
      events.focuses.push(f);
      if (extraConfig.onFocusChange) extraConfig.onFocusChange(f);
    },
    onRender: () => {
      events.renders++;
      if (extraConfig.onRender) extraConfig.onRender();
    },
    onSpawnSelectionBox: (bi) => {
      events.spawnBoxes.push(bi);
      if (extraConfig.onSpawnSelectionBox) extraConfig.onSpawnSelectionBox(bi);
    },
    onTriggerPipeLink: (info) => {
      events.pipeTriggers.push(info);
      if (extraConfig.onTriggerPipeLink) extraConfig.onTriggerPipeLink(info);
    },
    onOpenLink: (info) => {
      events.openedLinks.push(info);
      if (extraConfig.onOpenLink) extraConfig.onOpenLink(info);
    },
  });

  function typeText(str) {
    for (const ch of str) {
      const ev = new MEvent('beforeinput', { inputType: 'insertText', data: ch });
      rootEl.dispatchEvent(ev);
      assert.equal(ev.defaultPrevented, true, 'beforeinput(insertText) must preventDefault');
    }
  }

  function pressKey(key, mods = {}) {
    const ev = new MEvent('keydown', {
      key,
      ctrlKey: Boolean(mods.ctrlKey),
      metaKey: Boolean(mods.metaKey),
      shiftKey: Boolean(mods.shiftKey),
      altKey: Boolean(mods.altKey),
      isComposing: Boolean(mods.isComposing),
      keyCode: mods.keyCode || 0,
    });
    rootEl.dispatchEvent(ev);
    return ev;
  }

  function beforeInput(inputType, init = {}) {
    const ev = new MEvent('beforeinput', { inputType, ...init });
    rootEl.dispatchEvent(ev);
    return ev;
  }

  function setDomRangeByRawOffsets(anchor, head = anchor) {
    const st = editor.getState();
    const lms = editor.getLineMaps();
    const a = SegmentMap.rawToDomPoint(rootEl, st.doc, lms, anchor);
    const h = SegmentMap.rawToDomPoint(rootEl, st.doc, lms, head);
    doc.selection.setBaseAndExtent(a.node, a.offset, h.node, h.offset);
    doc.dispatchEvent(new MEvent('selectionchange', { bubbles: false }));
  }

  return {
    doc,
    win,
    appEl,
    scrollEl,
    rootEl,
    latexAcEl,
    editor,
    events,
    typeText,
    pressKey,
    beforeInput,
    setDomRangeByRawOffsets,
  };
}

// ---------------------------------------------------------------------------
// 1. Module Format & Controlled Contenteditable Mount / Incremental Diffing
// ---------------------------------------------------------------------------

test('ce-engine.js is classic-script safe (no top-level ESM import/export) and exposes required API', () => {
  const src = readFileSync(path.join(editorDir, 'ce-engine.js'), 'utf8');
  const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/^\s*(?:import|export)\b/m.test(stripped), false, 'must have no top-level ES module syntax');
  assert.equal(typeof DocModel?.EditorState, 'function');
  assert.equal(typeof SegmentMap?.renderLineDom, 'function');
  assert.equal(typeof CeEngine?.createEditor, 'function');
  assert.equal(typeof CeEngine?.renderKatexHtml, 'function');
  assert.equal(typeof CeEngine?.renderTableHtml, 'function');
});

test('mount attributes and incremental line DOM diffing (never wipes untouched lines)', () => {
  const md = ['# Title', 'Hello world', '- [ ] Task one', '$$\nx^2 + y^2\n$$', 'Footer'].join('\n');
  const h = createHarness(md);
  const { rootEl, editor } = h;

  assert.equal(rootEl.getAttribute('contenteditable'), 'true');
  assert.equal(rootEl.getAttribute('spellcheck'), 'false');
  assert.equal(rootEl.getAttribute('autocorrect'), 'off');
  assert.equal(rootEl.getAttribute('autocapitalize'), 'off');
  assert.ok(rootEl.classList.contains('blocks-root'));
  assert.ok(rootEl.classList.contains('ce-root'));
  assert.equal(rootEl.childNodes.length, editor.getState().doc.lineCount);

  editor.focus();
  // Place caret at end of line 1 ("Hello world" -> offset 19)
  const line1End = editor.getState().doc.line(1).to;
  editor.setSelection(line1End);

  const line0NodeBefore = rootEl.childNodes[0];
  const line1NodeBefore = rootEl.childNodes[1];
  const line2NodeBefore = rootEl.childNodes[2];
  const mathStartNodeBefore = rootEl.childNodes[3];
  const footerNodeBefore = rootEl.childNodes[6];

  // Type "!" at end of line 1 -> shifts offsets of lines 2..6 by +1 without re-creating them
  h.typeText('!');

  assert.equal(editor.getMarkdown().split('\n')[1], 'Hello world!');
  assert.equal(rootEl.childNodes[0], line0NodeBefore, 'prefix line 0 DOM node reused');
  assert.notEqual(rootEl.childNodes[1], line1NodeBefore, 'edited line 1 DOM node updated');
  assert.equal(rootEl.childNodes[2], line2NodeBefore, 'suffix todo line DOM node reused');
  assert.equal(rootEl.childNodes[3], mathStartNodeBefore, 'suffix math widget DOM node reused');
  assert.equal(rootEl.childNodes[6], footerNodeBefore, 'suffix footer DOM node reused');

  // Shifted raw attributes on suffix widgets must match new document offsets!
  const mathWidget = rootEl.childNodes[3].querySelector('[data-ce-widget="math-block"]');
  const mathBlock = editor.getStructure().blocks[3];
  assert.equal(Number(mathWidget.getAttribute('data-raw-from')), mathBlock.from);
  assert.equal(Number(mathWidget.getAttribute('data-raw-to')), mathBlock.to);

  // Inserting a new line shifts data-line and data-todo-line on reused suffix nodes
  h.pressKey('Enter');
  assert.equal(rootEl.childNodes[3], line2NodeBefore, 'todo line shifted to index 3 without DOM recreation');
  assert.equal(line2NodeBefore.getAttribute('data-line'), '3');
  const cb = line2NodeBefore.querySelector('input.block-checkbox');
  assert.equal(cb.getAttribute('data-todo-line'), '3');

  h.editor.destroy();
});

// ---------------------------------------------------------------------------
// 2. Multi-Line Mouse Drag Selection + Backspace / Delete (Primary Bug Fix!)
// ---------------------------------------------------------------------------

test('multi-line mouse drag selection freezes DOM during drag and deletes all 10 lines on Backspace/Delete in 1 undoable step', () => {
  const lines = [
    'decline',
    'second line with **bold** text',
    '- bullet item three',
    'fourth line $a^2 + b^2 = c^2$ math',
    '1. ordered five',
    '2. ordered six',
    '> quoted seven',
    'eighth line [Chat](conversation://abc12345)',
    'ninth line plain',
    'increase',
  ];
  const initialMd = lines.join('\n');
  const h = createHarness(initialMd);
  const { rootEl, doc, win, editor } = h;

  editor.focus();
  editor.setSelection(0);

  // Capture all 10 .ce-line DOM references before dragging
  const initialNodes = rootEl.childNodes.slice();
  assert.equal(initialNodes.length, 10);

  // Start mouse drag on line 0 ("decline" offset 0)
  rootEl.dispatchEvent(new MEvent('pointerdown', { button: 0, clientX: 20, clientY: 60 }));
  assert.equal(editor._debug.isPointerDragging, true);

  // Sweep selection progressively across lines 2, 5, and finally end of line 9 ("increase")
  for (const headPos of [25, 95, initialMd.length]) {
    h.setDomRangeByRawOffsets(0, headPos);
    // CRITICAL: zero .ce-line DOM nodes may be replaced mid-drag!
    for (let i = 0; i < 10; i++) {
      assert.equal(rootEl.childNodes[i], initialNodes[i], `line ${i} must NOT be replaced mid-drag`);
    }
  }
  assert.deepEqual(editor.getSelection(), { anchor: 0, head: initialMd.length });

  // Release pointer -> flushes pending reveal updates & restores { anchor, head }
  win.dispatchEvent(new MEvent('pointerup', { button: 0, clientX: 180, clientY: 280 }));
  assert.equal(editor._debug.isPointerDragging, false);
  assert.deepEqual(editor.getSelection(), { anchor: 0, head: initialMd.length });
  // Line 1 (**bold**) and line 3 ($math$) should now be revealed since selection spans [0, len]
  assert.ok(rootEl.childNodes[1].textContent.includes('**bold**'));

  // Press Backspace -> must preventDefault, delete all 10 lines in ONE transaction, place caret at 0!
  const bsEv = h.pressKey('Backspace');
  assert.equal(bsEv.defaultPrevented, true);
  assert.equal(editor.getMarkdown(), '');
  assert.deepEqual(editor.getSelection(), { anchor: 0, head: 0 });
  assert.equal(editor.hasFocus(), true);
  assert.equal(rootEl.childNodes.length, 1);
  assert.ok(rootEl.childNodes[0].classList.contains('is-empty-doc'));

  // Single Ctrl+Z undo restores all 10 lines!
  const undoEv = h.pressKey('z', { ctrlKey: true });
  assert.equal(undoEv.defaultPrevented, true);
  assert.equal(editor.getMarkdown(), initialMd);

  // Also test backward drag (from end of "increase" up to "decline" + offset 2) + Delete key
  const fromOffset = 2; // right after "de" in "decline"
  const toOffset = initialMd.length - 3; // right before "ase" in "increase"
  rootEl.dispatchEvent(new MEvent('pointerdown', { button: 0, clientX: 180, clientY: 280 }));
  h.setDomRangeByRawOffsets(toOffset, fromOffset); // backward selection: anchor > head
  win.dispatchEvent(new MEvent('pointerup', { button: 0, clientX: 20, clientY: 60 }));
  assert.deepEqual(editor.getSelection(), { anchor: toOffset, head: fromOffset });

  const delEv = h.pressKey('Delete');
  assert.equal(delEv.defaultPrevented, true);
  assert.equal(editor.getMarkdown(), 'dease');
  assert.deepEqual(editor.getSelection(), { anchor: 2, head: 2 });

  // Single undo restores all 10 lines again
  assert.equal(editor.undo(), true);
  assert.equal(editor.getMarkdown(), initialMd);

  // Also test beforeinput(deleteContentBackward) directly on a multi-line selection
  editor.setSelection(0, initialMd.length);
  const biEv = h.beforeInput('deleteContentBackward');
  assert.equal(biEv.defaultPrevented, true);
  assert.equal(editor.getMarkdown(), '');
  assert.equal(editor.undo(), true);
  assert.equal(editor.getMarkdown(), initialMd);

  editor.destroy();
});

// ---------------------------------------------------------------------------
// 3. Clipboard Interception (copy / cut / paste raw Markdown)
// ---------------------------------------------------------------------------

test('copy, cut, and paste operate on exact raw Markdown in single undoable transactions', () => {
  const md = 'Alpha **bold** and $x^2$\n- [x] Done item\nOmega';
  const h = createHarness(md);
  const { rootEl, editor } = h;
  editor.focus();

  const selStart = md.indexOf('**bold**');
  const selEnd = md.indexOf('\nOmega');
  editor.setSelection(selStart, selEnd);

  // Copy
  const copyData = new MClipboardData();
  const copyEv = new MEvent('copy', { clipboardData: copyData });
  rootEl.dispatchEvent(copyEv);
  assert.equal(copyEv.defaultPrevented, true);
  assert.equal(copyData.getData('text/plain'), '**bold** and $x^2$\n- [x] Done item');
  assert.equal(editor.getMarkdown(), md, 'copy must not mutate doc');

  // Cut
  const cutData = new MClipboardData();
  const cutEv = new MEvent('cut', { clipboardData: cutData });
  rootEl.dispatchEvent(cutEv);
  assert.equal(cutEv.defaultPrevented, true);
  assert.equal(cutData.getData('text/plain'), '**bold** and $x^2$\n- [x] Done item');
  assert.equal(editor.getMarkdown(), 'Alpha \nOmega');
  assert.deepEqual(editor.getSelection(), { anchor: selStart, head: selStart });
  assert.equal(h.events.changes.at(-1).meta.annotation, 'cut');

  // Undo cut in 1 step
  assert.equal(editor.undo(), true);
  assert.equal(editor.getMarkdown(), md);

  // Paste with CRLF normalization (and verify || / @@ inside pasted text do NOT trigger shortcuts!)
  editor.setSelection(0, 5); // select "Alpha"
  const pasteData = new MClipboardData({ 'text/plain': 'Pasted || literal\r\nSecond @@ line' });
  const pasteEv = new MEvent('paste', { clipboardData: pasteData });
  rootEl.dispatchEvent(pasteEv);
  assert.equal(pasteEv.defaultPrevented, true);
  assert.ok(editor.getMarkdown().startsWith('Pasted || literal\nSecond @@ line **bold**'));
  assert.equal(h.events.pipeTriggers.length, 0, 'pasting || must not fire pipe link trigger');
  assert.equal(h.events.spawnBoxes.length, 0, 'pasting @@ must not spawn selection box');
  assert.equal(h.events.changes.at(-1).meta.annotation, 'paste');

  // Undo paste in 1 step
  assert.equal(editor.undo(), true);
  assert.equal(editor.getMarkdown(), md);

  editor.destroy();
});

test('copy and cut stop propagation + immediatePropagation when from !== to so document-level copy-tex.min.js never overwrites raw Markdown', () => {
  const md = [
    'Before blocks',
    '$$',
    'a^2 + b^2 = c^2',
    '$$',
    '| Expr | Value |',
    '| --- | --- |',
    '| $e^{i\\pi} + 1$ | $0$ |',
    'After blocks',
  ].join('\n');
  const h = createHarness(md);
  const { doc, rootEl, editor } = h;
  editor.focus();

  let docCopyCalls = 0;
  let docCutCalls = 0;
  let lateRootCopyCalls = 0;
  let lateRootCutCalls = 0;

  // Simulate KaTeX copy-tex.min.js bubbling listeners on `document` (and late sibling listeners on `#blocks-root`)
  doc.addEventListener('copy', (e) => {
    docCopyCalls++;
    if (e.clipboardData) {
      e.clipboardData.setData(
        'text/plain',
        'Before blocks$$a^2 + b^2 = c^2$$$$a^2 + b^2 = c^2$$'
      );
    }
  });
  doc.addEventListener('cut', (e) => {
    docCutCalls++;
    if (e.clipboardData) {
      e.clipboardData.setData('text/plain', 'MANGLED_KATEX_CUT_DOM');
    }
  });
  rootEl.addEventListener('copy', () => {
    lateRootCopyCalls++;
  });
  rootEl.addEventListener('cut', () => {
    lateRootCutCalls++;
  });

  // 0) Sanity check: when selection is collapsed (from === to), onCopy does not intercept and event bubbles to document
  editor.setSelection(0, 0);
  rootEl.childNodes[0].dispatchEvent(new MEvent('copy', { clipboardData: new MClipboardData() }));
  assert.equal(docCopyCalls, 1, 'sanity check: unstopped event on .ce-line must bubble to document');
  assert.equal(lateRootCopyCalls, 1);
  docCopyCalls = 0;
  lateRootCopyCalls = 0;

  // 1) Copy across `$$...$$` math block (from "Before blocks" through closing "$$")
  const mathEnd = md.indexOf('\n| Expr | Value |');
  editor.setSelection(0, mathEnd);
  const mathCopyData = new MClipboardData();
  const mathCopyEv = new MEvent('copy', { clipboardData: mathCopyData });
  rootEl.childNodes[1].dispatchEvent(mathCopyEv);

  assert.equal(mathCopyEv.defaultPrevented, true);
  assert.equal(mathCopyEv.propagationStopped, true);
  assert.equal(mathCopyEv.immediatePropagationStopped, true);
  assert.equal(docCopyCalls, 0, 'document copy-tex listener must NOT run on non-collapsed copy');
  assert.equal(lateRootCopyCalls, 0, 'stopImmediatePropagation must block sibling listeners on rootEl');
  assert.equal(mathCopyData.getData('text/plain'), 'Before blocks\n$$\na^2 + b^2 = c^2\n$$');

  // 2) Copy across Markdown table containing inline math (`| $e^{i\pi} + 1$ | $0$ |`)
  const tableStart = md.indexOf('| Expr | Value |');
  editor.setSelection(tableStart, md.length);
  const tableCopyData = new MClipboardData();
  const tableCopyEv = new MEvent('copy', { clipboardData: tableCopyData });
  rootEl.childNodes[4].dispatchEvent(tableCopyEv);

  assert.equal(tableCopyEv.defaultPrevented, true);
  assert.equal(tableCopyEv.propagationStopped, true);
  assert.equal(tableCopyEv.immediatePropagationStopped, true);
  assert.equal(docCopyCalls, 0);
  assert.equal(lateRootCopyCalls, 0);
  assert.equal(
    tableCopyData.getData('text/plain'),
    '| Expr | Value |\n| --- | --- |\n| $e^{i\\pi} + 1$ | $0$ |\nAfter blocks'
  );

  // 3) Cut across BOTH `$$...$$` math block and table with math
  const cutFrom = md.indexOf('$$');
  const cutTo = md.indexOf('\nAfter blocks');
  editor.setSelection(cutFrom, cutTo);
  const cutData = new MClipboardData();
  const cutEv = new MEvent('cut', { clipboardData: cutData });
  rootEl.childNodes[1].dispatchEvent(cutEv);

  assert.equal(cutEv.defaultPrevented, true);
  assert.equal(cutEv.propagationStopped, true);
  assert.equal(cutEv.immediatePropagationStopped, true);
  assert.equal(docCutCalls, 0, 'document cut listener must NOT run on non-collapsed cut');
  assert.equal(lateRootCutCalls, 0, 'stopImmediatePropagation must block sibling cut listeners on rootEl');
  assert.equal(
    cutData.getData('text/plain'),
    '$$\na^2 + b^2 = c^2\n$$\n| Expr | Value |\n| --- | --- |\n| $e^{i\\pi} + 1$ | $0$ |'
  );
  assert.equal(editor.getMarkdown(), 'Before blocks\n\nAfter blocks');
  assert.deepEqual(editor.getSelection(), { anchor: cutFrom, head: cutFrom });

  // Single undo restores the cut math block and table intact
  assert.equal(editor.undo(), true);
  assert.equal(editor.getMarkdown(), md);

  editor.destroy();
});

// ---------------------------------------------------------------------------
// 4. Chinese IME Bridge (Single-line, List line, Cross-line Selection, Rapid)
// ---------------------------------------------------------------------------

test('Chinese IME composition reconciles cleanly on plain/formatted lines, list lines, and multi-line selections', () => {
  const md = 'Hello **world**\n- [ ] 待办事项\nLine three\nLine four';
  const h = createHarness(md);
  const { rootEl, doc, win, editor } = h;
  editor.focus();

  // A) IME composition at offset 6 (right before **world** on line 0)
  editor.setSelection(6);
  rootEl.dispatchEvent(new MEvent('compositionstart'));
  assert.equal(editor.isComposing(), true);
  const line0El = rootEl.childNodes[0];
  assert.ok(line0El.classList.contains('is-composing'));
  assert.equal(line0El.textContent, 'Hello **world**', 'composing line must reveal 1:1 plain text');

  // During composition, beforeinput must NOT be prevented
  const compBi = h.beforeInput('insertCompositionText', { data: '你好', isComposing: true });
  assert.equal(compBi.defaultPrevented, false);

  // Simulate native browser IME mutation in line 0 ("Hello 你好**world**") and place DOM caret after 你好
  const firstText = line0El.firstChild;
  firstText.data = 'Hello 你好';
  doc.selection.setBaseAndExtent(firstText, 8, firstText, 8);

  rootEl.dispatchEvent(new MEvent('compositionend'));
  win.flushRaf();

  assert.equal(editor.isComposing(), false);
  assert.equal(editor.getMarkdown().split('\n')[0], 'Hello 你好**world**');
  assert.deepEqual(editor.getSelection(), { anchor: 8, head: 8 });

  // B) IME composition on a todo list item (prefix widget must NOT be duplicated or lost)
  const line1 = editor.getState().doc.line(1);
  editor.setSelection(line1.to);
  rootEl.dispatchEvent(new MEvent('compositionstart'));
  const line1El = rootEl.childNodes[1];
  const todoTextNode = line1El.childNodes[1]; // child 0 is .ce-prefix-widget
  todoTextNode.data = '待办事项已完成';
  doc.selection.setBaseAndExtent(todoTextNode, todoTextNode.data.length, todoTextNode, todoTextNode.data.length);
  rootEl.dispatchEvent(new MEvent('compositionend'));
  win.flushRaf();

  assert.equal(editor.getMarkdown().split('\n')[1], '- [ ] 待办事项已完成');

  // C) Cross-line selection + immediate Chinese IME key (select lines 2..3 -> type 中文)
  const l2From = editor.getState().doc.line(2).from;
  const l3To = editor.getState().doc.line(3).to;
  editor.setSelection(l2From, l3To);

  rootEl.dispatchEvent(new MEvent('compositionstart'));
  // Multi-line selection must be synchronously deleted BEFORE browser inserts pinyin!
  assert.equal(editor.getState().doc.lineCount, 3);
  assert.deepEqual(editor.getSelection(), { anchor: l2From, head: l2From });
  const targetLineEl = rootEl.childNodes[2];
  assert.ok(targetLineEl.classList.contains('is-composing'));

  // Simulate browser inserting "新段落" into the emptied composing line
  targetLineEl.textContent = '新段落';
  const composedNode = targetLineEl.firstChild;
  doc.selection.setBaseAndExtent(composedNode, 3, composedNode, 3);

  rootEl.dispatchEvent(new MEvent('compositionend'));
  win.flushRaf();

  assert.equal(editor.getMarkdown(), 'Hello 你好**world**\n- [ ] 待办事项已完成\n新段落');
  assert.deepEqual(editor.getSelection(), { anchor: l2From + 3, head: l2From + 3 });

  // Undo reverts composed text, then reverts cross-line range deletion!
  assert.equal(editor.undo(), true);
  assert.equal(editor.getMarkdown(), 'Hello 你好**world**\n- [ ] 待办事项已完成\n');
  assert.equal(editor.undo(), true);
  assert.equal(editor.getMarkdown(), 'Hello 你好**world**\n- [ ] 待办事项已完成\nLine three\nLine four');

  // D) Safety-net onInput reconciliation on a non-composing concealed line (extractDirtyLineRaw)
  editor.setSelection(editor.getState().doc.length); // caret on line 3 so line 0 conceals **world**
  const concealedLine0 = rootEl.childNodes[0];
  assert.equal(concealedLine0.classList.contains('is-composing'), false);
  const plainHelloNode = concealedLine0.firstChild; // "Hello 你好"
  plainHelloNode.data = 'Hi 你好';
  doc.selection.setBaseAndExtent(plainHelloNode, 2, plainHelloNode, 2);
  rootEl.dispatchEvent(new MEvent('input', { inputType: 'insertReplacementText' }));
  assert.equal(editor.getMarkdown().split('\n')[0], 'Hi 你好**world**', 'concealed **world** preserved via extractDirtyLineRaw');

  editor.destroy();
});

// ---------------------------------------------------------------------------
// 5. Smart Shortcuts: ￥￥ -> $|$ -> $$|$$, 、 -> \, @@, and || / ｜｜
// ---------------------------------------------------------------------------

test('￥￥ -> $|$ -> $$|$$, Backspace pair delete, and 、 -> \\ inside math only', () => {
  const h = createHarness('');
  const { editor } = h;
  editor.focus();

  // Type ￥￥ -> $$ with caret at 1 ($|$)
  h.typeText('￥￥');
  assert.equal(editor.getMarkdown(), '$$');
  assert.deepEqual(editor.getSelection(), { anchor: 1, head: 1 });

  // Type ￥￥ again inside empty $|$ -> $$$$ with caret at 2 ($$|$$)
  h.typeText('￥￥');
  assert.equal(editor.getMarkdown(), '$$$$');
  assert.deepEqual(editor.getSelection(), { anchor: 2, head: 2 });

  // Backspace inside empty $$|$$ deletes inner pair -> $|$, second Backspace -> ""
  h.pressKey('Backspace');
  assert.equal(editor.getMarkdown(), '$$');
  assert.deepEqual(editor.getSelection(), { anchor: 1, head: 1 });
  h.pressKey('Backspace');
  assert.equal(editor.getMarkdown(), '');

  // Type ¥¥ -> $|$, then type Chinese 、 inside math -> converts to \
  h.typeText('¥¥');
  assert.equal(editor.getMarkdown(), '$$');
  assert.deepEqual(editor.getSelection(), { anchor: 1, head: 1 });
  h.typeText('、');
  assert.equal(editor.getMarkdown(), '$\\$');
  assert.deepEqual(editor.getSelection(), { anchor: 2, head: 2 });
  h.typeText('alpha');
  assert.equal(editor.getMarkdown(), '$\\alpha$');

  // Outside closed math, 、 stays literal 、
  editor.setSelection(editor.getState().doc.length);
  h.typeText(' 文字、顿号');
  assert.equal(editor.getMarkdown(), '$\\alpha$ 文字、顿号');

  // Inside inline code, ￥￥ stays literal ￥￥
  h.typeText(' `￥￥`');
  assert.ok(editor.getMarkdown().endsWith('`￥￥`'));

  editor.destroy();
});

test('·· / ・・ / ｀｀ -> `|` with Tab exit, empty pair Backspace, list Tab priority, IME, and context guards', () => {
  const h = createHarness('');
  const { rootEl, doc, win, editor } = h;
  editor.focus();

  // 1) Typing ·· converts to `` with caret in the middle (`|`)
  h.typeText('··');
  assert.equal(editor.getMarkdown(), '``');
  assert.deepEqual(editor.getSelection(), { anchor: 1, head: 1 });

  // Ctrl+Z reverts trigger back to literal ··, Ctrl+Y redoes to ``
  h.pressKey('z', { ctrlKey: true });
  assert.equal(editor.getMarkdown(), '··');
  h.pressKey('y', { ctrlKey: true });
  assert.equal(editor.getMarkdown(), '``');
  assert.deepEqual(editor.getSelection(), { anchor: 1, head: 1 });

  // 2) Type code inside `|` and press Tab -> jumps right after closing `
  h.typeText('npm test');
  assert.equal(editor.getMarkdown(), '`npm test`');
  assert.deepEqual(editor.getSelection(), { anchor: 9, head: 9 });
  const tabEv = h.pressKey('Tab');
  assert.equal(tabEv.defaultPrevented, true);
  assert.deepEqual(editor.getSelection(), { anchor: 10, head: 10 });

  // Continuing to type writes outside the inline code span
  h.typeText(' 完成');
  assert.equal(editor.getMarkdown(), '`npm test` 完成');

  // 3) Tab from middle of inline code jumps past closing `
  editor.setSelection(4); // `npm| test`
  h.pressKey('Tab');
  assert.deepEqual(editor.getSelection(), { anchor: 10, head: 10 });

  // 4) Empty `|` -> Tab jumps out; Backspace deletes both backticks
  editor.setSelection(editor.getMarkdown().length);
  h.typeText(' ··');
  assert.equal(editor.getMarkdown(), '`npm test` 完成 ``');
  const midPos = editor.getMarkdown().length - 1;
  assert.deepEqual(editor.getSelection(), { anchor: midPos, head: midPos });
  h.pressKey('Tab');
  assert.deepEqual(editor.getSelection(), { anchor: midPos + 1, head: midPos + 1 });

  // Empty pair Backspace
  editor.setSelection(midPos);
  h.pressKey('Backspace');
  assert.equal(editor.getMarkdown(), '`npm test` 完成 ');

  // Adjacent spans `a`|`b` -> Backspace only deletes ONE backtick (not both!)
  editor.setMarkdown('`a``b`', { addToHistory: false });
  editor.setSelection(3);
  h.pressKey('Backspace');
  assert.equal(editor.getMarkdown(), '`a`b`');

  // 5) Inside a list item: Tab exits inline code first, second Tab indents the list!
  editor.setMarkdown('- ', { addToHistory: false });
  editor.setSelection(2);
  h.typeText('··');
  assert.equal(editor.getMarkdown(), '- ``');
  assert.deepEqual(editor.getSelection(), { anchor: 3, head: 3 });
  h.typeText('cmd');
  assert.equal(editor.getMarkdown(), '- `cmd`');
  h.pressKey('Tab');
  assert.equal(editor.getMarkdown(), '- `cmd`', 'first Tab must exit inline code instead of indenting list');
  assert.deepEqual(editor.getSelection(), { anchor: 7, head: 7 });
  h.pressKey('Tab');
  assert.equal(editor.getMarkdown(), '  - `cmd`', 'second Tab outside inline code indents list');

  // 6) Context guards: inside inline code, math, fenced code, or paste stays literal ··
  editor.setMarkdown('', { addToHistory: false });
  editor.setSelection(0);
  h.typeText('`a··` $x··$');
  assert.equal(editor.getMarkdown(), '`a··` $x··$');

  editor.setMarkdown('```\n\n```', { addToHistory: false });
  editor.setSelection(4);
  h.typeText('··');
  assert.equal(editor.getMarkdown(), '```\n··\n```');

  editor.setMarkdown('', { addToHistory: false });
  editor.setSelection(0);
  const pasteEv = new MEvent('paste', { clipboardData: new MClipboardData({ 'text/plain': '··' }) });
  rootEl.dispatchEvent(pasteEv);
  assert.equal(editor.getMarkdown(), '··', 'pasted ·· must stay literal');

  // 7) IME compositionend with ·· also converts to `|`
  editor.setMarkdown('', { addToHistory: false });
  editor.setSelection(0);
  rootEl.dispatchEvent(new MEvent('compositionstart'));
  const line0 = rootEl.childNodes[0];
  line0.textContent = '··';
  doc.selection.setBaseAndExtent(line0.firstChild, 2, line0.firstChild, 2);
  rootEl.dispatchEvent(new MEvent('compositionend'));
  win.flushRaf();
  assert.equal(editor.getMarkdown(), '``');
  assert.deepEqual(editor.getSelection(), { anchor: 1, head: 1 });

  // 8) Variants ・・ and ｀｀ also work
  editor.setMarkdown('', { addToHistory: false });
  editor.setSelection(0);
  h.typeText('・・');
  assert.equal(editor.getMarkdown(), '``');
  assert.deepEqual(editor.getSelection(), { anchor: 1, head: 1 });

  editor.setMarkdown('', { addToHistory: false });
  editor.setSelection(0);
  h.typeText('｀｀');
  assert.equal(editor.getMarkdown(), '``');
  assert.deepEqual(editor.getSelection(), { anchor: 1, head: 1 });

  editor.destroy();
});

test('@@ spawns selection box outside code/math, and || / ｜｜ triggers host link with 1-step Ctrl+Z back to ||', () => {
  let pipeMode = 'immediate';
  const h = createHarness('First block\n', {
    onTriggerPipeLink: ({ from, to, mode }) => {
      assert.equal(mode, 'live');
      if (pipeMode === 'immediate') {
        h.editor.replaceRange(from, to, '[Chat 916f1bed](conversation://916f1bed-1111)', {
          annotation: 'trigger',
        });
        // Simulate async title resolution upgrading the placeholder link
        h.editor.upgradeSubstring(
          '[Chat 916f1bed](conversation://916f1bed-1111)',
          '[Route C Rewrite](conversation://916f1bed-1111)'
        );
      }
    },
  });
  const { editor, events } = h;
  editor.focus();
  editor.setSelection(editor.getState().doc.length);

  // 1) @@ on line 1 removes @@ and invokes onSpawnSelectionBox(1)
  h.typeText('@@');
  assert.equal(editor.getMarkdown(), 'First block\n');
  assert.deepEqual(events.spawnBoxes, [1]);

  // @@ inside inline math does NOT trigger selection box
  h.typeText('$a@@$');
  assert.equal(events.spawnBoxes.length, 1);
  assert.equal(editor.getMarkdown(), 'First block\n$a@@$');

  // 2) || triggers conversation link + async upgradeSubstring
  h.pressKey('Enter');
  h.typeText('See ');
  // Seal typing coalescing window or let trigger sit in its own undo step
  h.typeText('||');
  assert.equal(events.pipeTriggers.length, 1);
  assert.equal(
    editor.getMarkdown(),
    'First block\n$a@@$\nSee [Route C Rewrite](conversation://916f1bed-1111)'
  );

  // CRITICAL: Pressing Ctrl+Z ONCE reverts directly back to literal `||` (never stopping on placeholder)!
  h.pressKey('z', { ctrlKey: true });
  assert.equal(editor.getMarkdown(), 'First block\n$a@@$\nSee ||');

  // Ctrl+Y redoes directly to the upgraded real title!
  h.pressKey('y', { ctrlKey: true });
  assert.equal(
    editor.getMarkdown(),
    'First block\n$a@@$\nSee [Route C Rewrite](conversation://916f1bed-1111)'
  );

  // Full-width ｜｜ also triggers, while \| does NOT
  pipeMode = 'noop';
  h.pressKey('Enter');
  h.typeText('\\||'); // escaped \| followed by | -> blocked
  assert.equal(events.pipeTriggers.length, 1);
  h.typeText(' ｜｜');
  assert.equal(events.pipeTriggers.length, 2);

  editor.destroy();
});

// ---------------------------------------------------------------------------
// 6. KaTeX Autocomplete Popup & Math Tab Jump
// ---------------------------------------------------------------------------

test('KaTeX autocomplete popup opens in math, navigates/accepts ($0 caret), and Tab jumps braces', () => {
  const h = createHarness('$$');
  const { editor, latexAcEl } = h;
  editor.focus();
  editor.setSelection(1); // inside $|$

  h.typeText('\\fr');
  assert.equal(editor.isAutocompleteOpen(), true);
  assert.equal(latexAcEl.classList.contains('hidden'), false);
  assert.ok(latexAcEl.children.length >= 1);
  assert.ok(latexAcEl.children[0].textContent.includes('\\frac{}{}'));

  // Accept via Tab -> inserts \frac{}{} with caret inside first {} ($0)
  const tabEv = h.pressKey('Tab');
  assert.equal(tabEv.defaultPrevented, true);
  assert.equal(editor.isAutocompleteOpen(), false);
  assert.equal(editor.getMarkdown(), '$\\frac{}{}$');
  assert.deepEqual(editor.getSelection(), { anchor: 7, head: 7 }); // $\frac{|}{}$

  // Type numerator, press Tab -> jumps across }{ into denominator!
  h.typeText('a');
  assert.equal(editor.getMarkdown(), '$\\frac{a}{}$');
  h.pressKey('Tab');
  assert.deepEqual(editor.getSelection(), { anchor: 10, head: 10 }); // $\frac{a}{|}$

  // Type denominator, press Tab -> jumps past closing } and then closing $!
  h.typeText('b');
  h.pressKey('Tab');
  assert.deepEqual(editor.getSelection(), { anchor: 12, head: 12 }); // $\frac{a}{b}|$
  h.pressKey('Tab');
  assert.deepEqual(editor.getSelection(), { anchor: 13, head: 13 }); // $\frac{a}{b}$|

  // Also test mouse click acceptance on \begin{bmat -> \begin{bmatrix} ... \end{bmatrix}
  h.pressKey('Enter');
  h.typeText('$$');
  editor.setSelection(editor.getState().doc.length - 1);
  h.typeText('\\begin{bmat');
  assert.equal(editor.isAutocompleteOpen(), true);
  const firstItem = latexAcEl.children[0];
  latexAcEl.dispatchEvent(new MEvent('click', { target: firstItem }));
  assert.equal(editor.isAutocompleteOpen(), false);
  assert.ok(editor.getMarkdown().includes('\\begin{bmatrix}'));
  assert.ok(editor.getMarkdown().includes('\\end{bmatrix}'));

  editor.destroy();
});

// ---------------------------------------------------------------------------
// 7. Widgets, Links, Keybindings & Integrator Alignment Contracts (#10)
// ---------------------------------------------------------------------------

test('todo checkbox toggle, widget click expansion, link click vs drag, formatting, and #10 bounds/history contracts', () => {
  const md = [
    '- [ ] Buy milk',
    'See [Jump](conversation://conv-99) and [Doc](file:///C:/note.md)',
    '$$',
    'E = mc^2',
    '$$',
    '| H1 | H2 |',
    '| -- | -- |',
    '| C1 | C2 |',
    '---',
  ].join('\n');
  const h = createHarness(md);
  const { rootEl, scrollEl, editor, events } = h;

  // 1) Todo checkbox click preserves scrollTop and toggles [ ] -> [x]
  scrollEl.scrollTop = 120;
  const cb = rootEl.childNodes[0].querySelector('input.block-checkbox');
  assert.ok(cb);
  rootEl.dispatchEvent(new MEvent('mousedown', { button: 0, target: cb }));
  rootEl.dispatchEvent(new MEvent('click', { button: 0, target: cb }));
  assert.ok(editor.getMarkdown().startsWith('- [x] Buy milk'));
  assert.equal(scrollEl.scrollTop, 120);

  // 2) Link click invokes onOpenLink when collapsed (even if target is inner Text node!)
  const convAnchor = rootEl.childNodes[1].querySelector('a.md-conv-link');
  assert.ok(convAnchor);
  const innerLabelText = convAnchor.firstChild;
  rootEl.dispatchEvent(new MEvent('mousedown', { button: 0, target: innerLabelText }));
  rootEl.dispatchEvent(new MEvent('click', { button: 0, target: innerLabelText }));
  assert.equal(events.openedLinks.length, 1);
  assert.equal(events.openedLinks[0].convId, 'conv-99');
  assert.equal(events.openedLinks[0].href, 'conversation://conv-99');

  // 3) Clicking math-block widget focuses editor and places caret at block.innerFrom
  const mathWidget = rootEl.childNodes[2].querySelector('[data-ce-widget="math-block"]');
  assert.ok(mathWidget);
  const mathBlock = editor.getStructure().blocks[2];
  rootEl.dispatchEvent(new MEvent('mousedown', { button: 0, target: mathWidget }));
  assert.equal(editor.hasFocus(), true);
  assert.deepEqual(editor.getSelection(), { anchor: mathBlock.innerFrom, head: mathBlock.innerFrom });
  assert.ok(rootEl.childNodes[2].classList.contains('ce-line-math'), 'math block expanded for editing');

  // Ctrl+Enter inside math block inserts empty line right after closing $$ and moves caret there
  const ceEv = h.pressKey('Enter', { ctrlKey: true });
  assert.equal(ceEv.defaultPrevented, true);
  assert.equal(editor.getState().doc.lineAt(editor.getSelection().head).text, '');

  // 4) Clicking table-block widget body row places caret on that table row and expands table
  const tableBlock = editor.getStructure().blocks.find((b) => b.type === 'table');
  const tableWidget = rootEl.childNodes[tableBlock.startLine].querySelector('[data-ce-widget="table-block"]');
  assert.ok(tableWidget);
  const td = tableWidget.querySelector('td');
  rootEl.dispatchEvent(new MEvent('mousedown', { button: 0, target: td || tableWidget }));
  assert.ok(rootEl.childNodes[tableBlock.startLine].classList.contains('ce-line-table'));

  // 5) ArrowLeft at start of line 0 list content stays at contentFrom (never steps onto bullet/checkbox widget)
  editor.setSelection(6); // right after "- [x] "
  const leftEv = h.pressKey('ArrowLeft');
  assert.equal(leftEv.defaultPrevented, true);
  assert.deepEqual(editor.getSelection(), { anchor: 6, head: 6 });

  // 6) Integrator #10 contracts:
  // (a) setSelection(anchor, head, { focus: true })
  editor.blur();
  assert.equal(editor.hasFocus(), false);
  editor.setSelection(editor.getMarkdown().length, editor.getMarkdown().length, { focus: true });
  assert.equal(editor.hasFocus(), true);

  // (b) getBlockDomBounds(idx, containerEl) relative to containerEl's border box
  editor.blur(); // conceal math block so lines 3..4 are collapsed (0 height)
  rootEl._rect = { top: 100, bottom: 500, left: 20, right: 320, width: 300, height: 400 };
  const mb = editor.getStructure().blocks[2];
  rootEl.childNodes[mb.startLine]._rect = { top: 160, bottom: 210, left: 20, right: 320, width: 300, height: 50 };
  const bounds = editor.getBlockDomBounds(2, rootEl);
  assert.deepEqual(bounds, { top: 60, bottom: 110, left: 0, width: 300, height: 50 });

  // (c) computeBlockLineRange(topIdx, anchorIdx)
  const rangeInfo = editor.computeBlockLineRange(0, 1);
  assert.equal(rangeInfo.startLine, 1);
  assert.equal(rangeInfo.endLine, 2);
  assert.ok(rangeInfo.selectedText.includes('- [x] Buy milk'));

  // (d) setMarkdown(md, { addToHistory: false, clearHistory: true }) resets undo stack on note switch
  editor.setMarkdown('# Brand New Note\nParagraph', { addToHistory: false, clearHistory: true });
  assert.equal(editor.undo(), false, 'undo history must be cleared on note switch');

  // Switching back from Source mode with addToHistory: true records undo step
  editor.setMarkdown('# Brand New Note\nEdited in source', { addToHistory: true });
  assert.equal(editor.undo(), true);
  assert.equal(editor.getMarkdown(), '# Brand New Note\nParagraph');

  editor.destroy();
});

// ---------------------------------------------------------------------------
// 8. Source Mode <textarea> Helpers (attachSourceTextareaHelpers)
// ---------------------------------------------------------------------------

test('attachSourceTextareaHelpers supports ￥￥, 、, ||, KaTeX AC, Tab math jump, and Ctrl+B in Source Mode', () => {
  const h = createHarness('', {
    onTriggerPipeLink: ({ from, to, mode, textarea }) => {
      assert.equal(mode, 'source');
      h.editor.replaceTextareaRange(textarea, from, to, '[Chat 1234](conversation://1234)');
      h.editor.upgradeSubstring(
        '[Chat 1234](conversation://1234)',
        '[Source Chat](conversation://1234)',
        { textarea }
      );
    },
  });
  const { doc, editor, latexAcEl } = h;
  const ta = doc.createElement('textarea');
  doc.body.appendChild(ta);
  const detach = editor.attachSourceTextareaHelpers(ta);
  ta.focus();

  const simTaInput = (str, inputType = 'insertText') => {
    const s = ta.selectionStart;
    const e = ta.selectionEnd;
    ta.value = ta.value.slice(0, s) + str + ta.value.slice(e);
    const c = s + str.length;
    ta.setSelectionRange(c, c);
    ta.dispatchEvent(new MEvent('input', { inputType }));
  };

  // ￥￥ -> $|$ -> 、 -> \ -> \sq -> autocomplete \sqrt{$0} -> Tab jump
  simTaInput('￥￥');
  assert.equal(ta.value, '$$');
  assert.equal(ta.selectionStart, 1);

  simTaInput('、');
  assert.equal(ta.value, '$\\$');
  assert.equal(ta.selectionStart, 2);

  simTaInput('sq');
  assert.equal(editor.isAutocompleteOpen(), true);
  assert.equal(latexAcEl.classList.contains('hidden'), false);

  ta.dispatchEvent(new MEvent('keydown', { key: 'Enter' }));
  assert.equal(ta.value, '$\\sqrt{}$');
  assert.equal(ta.selectionStart, 7); // $\sqrt{|}

  simTaInput('x');
  ta.dispatchEvent(new MEvent('keydown', { key: 'Tab' }));
  assert.equal(ta.selectionStart, 9); // $\sqrt{x}|$
  ta.dispatchEvent(new MEvent('keydown', { key: 'Tab' }));
  assert.equal(ta.selectionStart, 10); // $\sqrt{x}$|

  // || in source textarea
  simTaInput(' ');
  simTaInput('||');
  assert.equal(ta.value, '$\\sqrt{x}$ [Source Chat](conversation://1234)');

  // Ctrl+B in source textarea
  ta.setSelectionRange(ta.value.length, ta.value.length);
  simTaInput(' word');
  ta.setSelectionRange(ta.value.length - 4, ta.value.length);
  ta.dispatchEvent(new MEvent('keydown', { key: 'b', ctrlKey: true }));
  assert.ok(ta.value.endsWith('**word**'));

  // ·· -> `|` -> type code -> Tab exit -> empty Backspace in source textarea
  ta.value = '';
  ta.setSelectionRange(0, 0);
  simTaInput('··');
  assert.equal(ta.value, '``');
  assert.equal(ta.selectionStart, 1);
  simTaInput('foo');
  assert.equal(ta.value, '`foo`');
  assert.equal(ta.selectionStart, 4);
  ta.dispatchEvent(new MEvent('keydown', { key: 'Tab' }));
  assert.equal(ta.selectionStart, 5);
  simTaInput(' ··');
  assert.equal(ta.value, '`foo` ``');
  assert.equal(ta.selectionStart, 7);
  ta.dispatchEvent(new MEvent('keydown', { key: 'Backspace' }));
  assert.equal(ta.value, '`foo` ');
  assert.equal(ta.selectionStart, 6);
  // Pasting ·· in source textarea must not convert
  simTaInput('··', 'insertFromPaste');
  assert.equal(ta.value, '`foo` ··');

  detach();
  editor.destroy();
});

// ---------------------------------------------------------------------------
// 9. Formatting, List Tab/Shift+Tab Renumbering, Rapid IME, Drag-Link Guard & Block Guards
// ---------------------------------------------------------------------------

test('Ctrl+B/I, toolbar applyFormat, list Tab/Shift+Tab OL renumbering, and Ctrl+A', () => {
  const h = createHarness('1. first\n2. second\nplain word');
  const { editor } = h;
  editor.focus();

  // Indent second OL item via Tab -> nested 1. at indent 1; Shift+Tab -> back to 2.
  const line1Start = editor.getState().doc.line(1).from + 3;
  editor.setSelection(line1Start);
  h.pressKey('Tab');
  assert.equal(editor.getMarkdown().split('\n')[1], '  1. second');
  h.pressKey('Tab', { shiftKey: true });
  assert.equal(editor.getMarkdown().split('\n')[1], '2. second');

  // Select "word" on line 2 -> Ctrl+B wraps **word**, second Ctrl+B unwraps!
  const md = editor.getMarkdown();
  const wordFrom = md.lastIndexOf('word');
  editor.setSelection(wordFrom, wordFrom + 4);
  h.pressKey('b', { ctrlKey: true });
  assert.ok(editor.getMarkdown().endsWith('**word**'));
  h.pressKey('b', { ctrlKey: true });
  assert.ok(editor.getMarkdown().endsWith('plain word'));

  // Toolbar applyFormat('h2') and toggle off
  editor.setSelection(editor.getMarkdown().length);
  editor.applyFormat('h2');
  assert.equal(editor.getMarkdown().split('\n')[2], '## plain word');
  editor.applyFormat('h2');
  assert.equal(editor.getMarkdown().split('\n')[2], 'plain word');

  // Ctrl+A selects entire document
  h.pressKey('a', { ctrlKey: true });
  assert.deepEqual(editor.getSelection(), { anchor: 0, head: editor.getMarkdown().length });

  editor.destroy();
});

test('rapid back-to-back IME compositionstart before rAF does not clobber active composition', () => {
  const h = createHarness('Start ');
  const { rootEl, doc, win, editor } = h;
  editor.focus();
  editor.setSelection(6);

  rootEl.dispatchEvent(new MEvent('compositionstart'));
  const lineEl = rootEl.childNodes[0];
  lineEl.firstChild.data = 'Start 第一';
  doc.selection.setBaseAndExtent(lineEl.firstChild, 8, lineEl.firstChild, 8);
  rootEl.dispatchEvent(new MEvent('compositionend'));

  // Immediately start a second composition BEFORE win.flushRaf() runs!
  rootEl.dispatchEvent(new MEvent('compositionstart'));
  assert.equal(editor.isComposing(), true);
  // Previous pending composition was synchronously committed on second compositionstart
  assert.equal(editor.getMarkdown(), 'Start 第一');

  // Stale rAF from first compositionend must be a safe no-op while second is composing
  win.flushRaf();
  assert.equal(editor.isComposing(), true);

  const lineEl2 = rootEl.childNodes[0];
  lineEl2.firstChild.data = 'Start 第一第二';
  doc.selection.setBaseAndExtent(lineEl2.firstChild, 10, lineEl2.firstChild, 10);
  rootEl.dispatchEvent(new MEvent('compositionend'));
  win.flushRaf();

  assert.equal(editor.getMarkdown(), 'Start 第一第二');
  editor.destroy();
});

test('dragging across a link does NOT fire onOpenLink, and Backspace after code/math block steps into block safely', () => {
  const md = 'See [Chat](conversation://drag-test) here\n```js\nconst a = 1;\n```\nAfter code';
  const h = createHarness(md);
  const { rootEl, win, editor, events } = h;
  editor.focus();
  editor.setSelection(md.length);

  // Drag from offset 0 across the link to offset 38 -> click event at end of drag must NOT open link
  const anchor = rootEl.childNodes[0].querySelector('a.md-conv-link');
  assert.ok(anchor);
  rootEl.dispatchEvent(new MEvent('pointerdown', { button: 0, clientX: 10, clientY: 55 }));
  h.setDomRangeByRawOffsets(0, 38);
  win.dispatchEvent(new MEvent('pointerup', { button: 0, clientX: 200, clientY: 55 }));
  rootEl.dispatchEvent(new MEvent('click', { button: 0, target: anchor }));
  assert.equal(events.openedLinks.length, 0, 'drag selection release must not trigger link navigation');

  // Caret at column 0 of non-empty paragraph right after code fence -> Backspace steps into fence end instead of merging
  const afterLine = editor.getState().doc.line(4);
  editor.setSelection(afterLine.from);
  h.pressKey('Backspace');
  assert.equal(editor.getMarkdown(), md, 'non-empty paragraph not merged into closing code fence');
  assert.equal(editor.getSelection().head, editor.getState().doc.line(3).to);

  editor.destroy();
});

