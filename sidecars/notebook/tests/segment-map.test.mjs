// Unit tests for editor/segment-map.js (run: node --test sidecars/notebook/tests/)
// Uses a lightweight in-file mock DOM, mock DocText / structure parser / inline
// tokenizer, so it runs independently of DocModel. When editor/doc-model.js is
// present and exposes the agreed API, an extra integration suite runs against it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

// package.json has "type":"module", so editor/*.js load as ES modules whose
// classic-script IIFE attaches to globalThis.NotebookEditor (module.exports n/a).
const here = path.dirname(fileURLToPath(import.meta.url));
await import(pathToFileURL(path.join(here, '..', 'editor', 'segment-map.js')).href);
const SM = globalThis.NotebookEditor.SegmentMap;

// ---------------------------------------------------------------------------
// Mock DOM
// ---------------------------------------------------------------------------

class MNode {
  constructor(doc) {
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
  }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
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
    this.childNodes.splice(i, 0, n);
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
  get length() { return this.data.length; }
  get nodeValue() { return this.data; }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
}

class MElement extends MNode {
  constructor(doc, tag) {
    super(doc);
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.attrs = new Map();
    this.checked = false;
    const styleMap = new Map();
    this.style = {
      setProperty: (k, v) => styleMap.set(k, String(v)),
      getPropertyValue: (k) => styleMap.get(k) || '',
      removeProperty: (k) => styleMap.delete(k),
    };
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get classList() {
    const self = this;
    return {
      contains: (c) => self.className.split(/\s+/).includes(c),
      add: (c) => { if (!this.contains(c)) self.className = (self.className + ' ' + c).trim(); },
    };
  }
  get dataset() {
    const o = {};
    for (const [k, v] of this.attrs) {
      if (k.startsWith('data-')) o[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    }
    return o;
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== '') this.appendChild(new MText(this.ownerDocument, v));
  }
  set innerHTML(html) {
    this.textContent = '';
    this._html = String(html);
    this.appendChild(new MText(this.ownerDocument, `[html:${html}]`));
  }
  get innerHTML() { return this._html || ''; }
}

class MSelection {
  constructor() {
    this.anchorNode = null;
    this.anchorOffset = 0;
    this.focusNode = null;
    this.focusOffset = 0;
    this.calls = 0;
  }
  get rangeCount() { return this.anchorNode ? 1 : 0; }
  get isCollapsed() { return this.anchorNode === this.focusNode && this.anchorOffset === this.focusOffset; }
  setBaseAndExtent(an, ao, fn, fo) {
    this.calls++;
    this.anchorNode = an;
    this.anchorOffset = ao;
    this.focusNode = fn;
    this.focusOffset = fo;
  }
  removeAllRanges() { this.anchorNode = this.focusNode = null; }
}

class MDocument {
  constructor() { this.selection = new MSelection(); }
  createElement(tag) { return new MElement(this, tag); }
  createTextNode(s) { return new MText(this, s); }
  getSelection() { return this.selection; }
}

function walkEls(node, pred, out = []) {
  if (node.nodeType === 1) {
    if (pred(node)) out.push(node);
    for (const c of node.childNodes) walkEls(c, pred, out);
  }
  return out;
}
const byClass = (node, cls) => walkEls(node, (n) => n.className.split(/\s+/).includes(cls));
const byTag = (node, tag) => walkEls(node, (n) => n.tagName === tag.toUpperCase());
const byAttr = (node, k, v) => walkEls(node, (n) => n.getAttribute(k) !== null && (v === undefined || n.getAttribute(k) === v));
const visibleText = (el) => el.textContent;

// ---------------------------------------------------------------------------
// Mock DocText / structure / tokenizer
// ---------------------------------------------------------------------------

class MockDoc {
  constructor(text) {
    this.text = String(text).replace(/\r\n/g, '\n');
    this.length = this.text.length;
    this.lineOffsets = [0];
    for (let i = 0; i < this.text.length; i++) if (this.text[i] === '\n') this.lineOffsets.push(i + 1);
    this.lineCount = this.lineOffsets.length;
  }
  slice(a = 0, b = this.length) { return this.text.slice(a, b); }
  line(i) {
    const from = this.lineOffsets[i];
    const to = i + 1 < this.lineCount ? this.lineOffsets[i + 1] - 1 : this.length;
    return { index: i, from, to, text: this.text.slice(from, to) };
  }
  lineAt(pos) {
    const p = Math.max(0, Math.min(this.length, pos));
    let lo = 0;
    let hi = this.lineCount - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineOffsets[mid] <= p) lo = mid; else hi = mid - 1;
    }
    return { ...this.line(lo), col: p - this.lineOffsets[lo] };
  }
  toString() { return this.text; }
}

function mockParse(doc) {
  const blocks = [];
  const lineToBlock = [];
  const push = (b) => {
    b.index = blocks.length;
    b.from = doc.line(b.startLine).from;
    b.to = doc.line(b.endLine).to;
    b.text = doc.slice(b.from, b.to);
    for (let l = b.startLine; l <= b.endLine; l++) lineToBlock[l] = b.index;
    blocks.push(b);
  };
  const olCounters = new Map();
  let i = 0;
  while (i < doc.lineCount) {
    const ln = doc.line(i);
    const t = ln.text;
    let m;
    if ((m = t.match(/^```(\S*)\s*$/))) {
      let j = i + 1;
      while (j < doc.lineCount && !/^```\s*$/.test(doc.line(j).text)) j++;
      const closed = j < doc.lineCount;
      const end = closed ? j : doc.lineCount - 1;
      push({ type: 'code', lang: m[1], startLine: i, endLine: end, openFenceLine: i, closeFenceLine: closed ? j : null });
      i = end + 1;
      continue;
    }
    if ((m = t.match(/^\$\$(.+)\$\$\s*$/))) {
      push({ type: 'math', delim: '$$', singleLine: true, startLine: i, endLine: i, innerFrom: ln.from + 2, innerTo: ln.to - 2, innerText: m[1].trim() });
      i++;
      continue;
    }
    if (/^\$\$\s*$/.test(t)) {
      let j = i + 1;
      while (j < doc.lineCount && !/^\$\$\s*$/.test(doc.line(j).text)) j++;
      const end = Math.min(j, doc.lineCount - 1);
      const innerFrom = doc.line(Math.min(i + 1, end)).from;
      const innerTo = j < doc.lineCount ? doc.line(j).from - 1 : doc.length;
      push({ type: 'math', delim: '$$', singleLine: false, startLine: i, endLine: end, innerFrom, innerTo: Math.max(innerFrom, innerTo), innerText: doc.slice(innerFrom, Math.max(innerFrom, innerTo)) });
      i = end + 1;
      continue;
    }
    if (t.includes('|') && i + 1 < doc.lineCount && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(doc.line(i + 1).text)) {
      let j = i + 2;
      while (j < doc.lineCount && doc.line(j).text.includes('|') && doc.line(j).text.trim()) j++;
      const b = { type: 'table', startLine: i, endLine: j - 1 };
      push(b);
      b.rawText = b.text;
      i = j;
      continue;
    }
    const single = (b) => {
      b.startLine = b.endLine = i;
      b.contentTo = ln.to;
      push(b);
      i++;
    };
    if (/^\s*([-*_])\1\1+\s*$/.test(t)) { olCounters.clear(); single({ type: 'hr', contentFrom: ln.from }); continue; }
    if ((m = t.match(/^(#{1,4}) /))) { olCounters.clear(); single({ type: 'h' + m[1].length, level: m[1].length, prefixFrom: ln.from, prefixTo: ln.from + m[0].length, contentFrom: ln.from + m[0].length }); continue; }
    if ((m = t.match(/^> ?/))) { olCounters.clear(); single({ type: 'quote', prefixFrom: ln.from, prefixTo: ln.from + m[0].length, contentFrom: ln.from + m[0].length }); continue; }
    if ((m = t.match(/^([ \t]*)[-*+] \[([ xX])\] /))) {
      const indent = Math.min(6, Math.floor((m[1].length + 1) / 2));
      single({ type: 'todo', indent, checked: m[2].toLowerCase() === 'x', prefixFrom: ln.from, prefixTo: ln.from + m[0].length, contentFrom: ln.from + m[0].length });
      continue;
    }
    if ((m = t.match(/^([ \t]*)[-*+] /))) {
      const indent = Math.min(6, Math.floor((m[1].length + 1) / 2));
      single({ type: 'ul', indent, prefixFrom: ln.from, prefixTo: ln.from + m[0].length, contentFrom: ln.from + m[0].length });
      continue;
    }
    if ((m = t.match(/^([ \t]*)(\d+)\. /))) {
      const indent = Math.min(6, Math.floor((m[1].length + 1) / 2));
      for (const k of [...olCounters.keys()]) if (k > indent) olCounters.delete(k);
      const n = (olCounters.get(indent) || 0) + 1;
      olCounters.set(indent, n);
      single({ type: 'ol', indent, num: Number(m[2]), displayNum: n, prefixFrom: ln.from, prefixTo: ln.from + m[0].length, contentFrom: ln.from + m[0].length });
      continue;
    }
    olCounters.clear();
    single({ type: 'p', prefixFrom: ln.from, prefixTo: ln.from, contentFrom: ln.from });
  }
  return { blocks, lineToBlock };
}

// Minimal inline tokenizer with absolute offsets (subset of DocModel.tokenizeInline).
function mockTokenize(text, base = 0) {
  const toks = [];
  let i = 0;
  let textStart = 0;
  const flush = (end) => {
    if (end > textStart) toks.push({ type: 'text', rawFrom: base + textStart, rawTo: base + end, text: text.slice(textStart, end) });
  };
  const emph = [['***', 'bold_italic'], ['**', 'bold'], ['~~', 'strike'], ['*', 'italic']];
  outer: while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && /[\\$*|`[\]_~]/.test(text[i + 1])) {
      flush(i);
      toks.push({ type: 'escaped', rawFrom: base + i, rawTo: base + i + 2, char: text[i + 1] });
      i += 2;
      textStart = i;
      continue;
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush(i);
        toks.push({ type: 'code_span', rawFrom: base + i, rawTo: base + end + 1, innerFrom: base + i + 1, innerTo: base + end, code: text.slice(i + 1, end) });
        i = end + 1;
        textStart = i;
        continue;
      }
    }
    if (ch === '$' && text[i + 1] !== '$' && text[i + 1] && !/\s/.test(text[i + 1])) {
      const end = text.indexOf('$', i + 1);
      if (end > i + 1 && !/\s/.test(text[end - 1])) {
        flush(i);
        toks.push({ type: 'math_inline', displayMode: false, rawFrom: base + i, rawTo: base + end + 1, innerFrom: base + i + 1, innerTo: base + end, tex: text.slice(i + 1, end) });
        i = end + 1;
        textStart = i;
        continue;
      }
    }
    if (ch === '[') {
      const m = text.slice(i).match(/^\[([^\]]+)\]\(((?:conversation|file|https?|mailto):[^\s()]+)\)/);
      if (m) {
        flush(i);
        const labelFrom = base + i + 1;
        const labelTo = labelFrom + m[1].length;
        const href = m[2];
        toks.push({
          type: 'link', rawFrom: base + i, rawTo: base + i + m[0].length, labelFrom, labelTo, labelText: m[1],
          labelTokens: mockTokenize(m[1], labelFrom), href,
          linkKind: /^conversation:/.test(href) ? 'conv' : /^file:/.test(href) ? 'file' : 'external',
        });
        i += m[0].length;
        textStart = i;
        continue;
      }
    }
    for (const [mk, type] of emph) {
      if (text.startsWith(mk, i)) {
        const end = text.indexOf(mk, i + mk.length);
        if (end > i + mk.length) {
          flush(i);
          const innerFrom = base + i + mk.length;
          const innerTo = base + end;
          toks.push({ type, rawFrom: base + i, rawTo: base + end + mk.length, innerFrom, innerTo, markerLen: mk.length, children: mockTokenize(text.slice(i + mk.length, end), innerFrom) });
          i = end + mk.length;
          textStart = i;
          continue outer;
        }
      }
    }
    i++;
  }
  flush(text.length);
  return toks;
}

const katex = (tex, display) => `<katex d=${display ? 1 : 0}>${tex}</katex>`;
const tableHtml = (raw) => `<table>${raw.split('\n').length}</table>`;

function setup(md, opts = {}) {
  const docObj = new MDocument();
  const doc = opts.doc || new MockDoc(md);
  const structure = opts.structure || mockParse(doc);
  const rootEl = docObj.createElement('div');
  rootEl.setAttribute('id', 'blocks-root');
  const env = { docObj, doc, structure, rootEl, lineMaps: [] };
  env.render = (selection, extra = {}) => {
    rootEl.childNodes.slice().forEach((c) => rootEl.removeChild(c));
    env.lineMaps = [];
    for (let li = 0; li < doc.lineCount; li++) {
      const lm = SM.renderLineDom({
        doc, structure, lineIdx: li, selection,
        isComposingLine: extra.composingLine === li,
        hasFocus: extra.hasFocus !== false,
        macros: {}, renderKatexHtml: katex, renderTableHtml: tableHtml,
        tokenizeInline: opts.tokenizeInline || mockTokenize,
        i18n: { phFirstLine: 'Type here…', codeLeaveHint: 'Ctrl+Enter', convLinkTitle: (s) => `conv ${s}`, mathPreviewEmpty: 'empty' },
        docObj,
      });
      rootEl.appendChild(lm.el);
      env.lineMaps.push(lm);
    }
    return env.lineMaps;
  };
  env.toDom = (anchor, head = anchor) => {
    const sel = docObj.selection;
    sel.anchorNode = null;
    const ok = SM.docRangeToDomSelection(rootEl, doc, env.lineMaps, { anchor, head }, sel);
    assert.ok(ok, `docRangeToDomSelection(${anchor},${head})`);
    return sel;
  };
  env.fromDom = (an, ao, fn = an, fo = ao) => SM.domSelectionToDocRange(rootEl, doc, env.lineMaps, { anchorNode: an, anchorOffset: ao, focusNode: fn, focusOffset: fo });
  env.roundTrip = (anchor, head = anchor) => {
    const sel = env.toDom(anchor, head);
    return SM.domSelectionToDocRange(rootEl, doc, env.lineMaps, sel);
  };
  return env;
}

function assertSegmentsInvariant(lm) {
  let last = -Infinity;
  for (const s of lm.segments) {
    if (s.kind === 'text') {
      assert.equal(s.node.nodeType, 3);
      assert.equal(s.nodeEnd - s.nodeStart, s.node.data.length);
      if (!s.nonLinear) assert.equal(s.rawEnd - s.rawFrom, s.nodeEnd - s.nodeStart, 'text segment 1:1');
      assert.ok(s.rawFrom >= last, 'segments ordered');
      last = s.rawEnd;
    } else if (s.kind === 'widget') {
      assert.equal(s.node.getAttribute('contenteditable'), 'false');
      assert.equal(Number(s.node.getAttribute('data-raw-from')), s.rawFrom);
      assert.equal(Number(s.node.getAttribute('data-raw-to')), s.rawTo);
      assert.ok(s.rawFrom >= last, 'segments ordered');
      last = s.rawTo;
    } else if (s.kind === 'guard') {
      assert.equal(s.node.data, '\u200B');
      assert.ok(s.rawPos >= last);
      last = s.rawPos;
    } else if (s.kind === 'empty') {
      assert.equal(s.node.tagName, 'BR');
      assert.equal(s.node.getAttribute('data-ce-empty'), '1');
      last = s.rawPos;
    }
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('selectionTouchesRange: collapsed inclusive / exclusive and ranges', () => {
  const t = SM.selectionTouchesRange;
  assert.equal(t({ anchor: 5, head: 5 }, 5, 10), true);
  assert.equal(t({ anchor: 10, head: 10 }, 5, 10), true);
  assert.equal(t({ anchor: 4, head: 4 }, 5, 10), false);
  assert.equal(t({ anchor: 5, head: 5 }, 5, 10, false), false);
  assert.equal(t({ anchor: 6, head: 6 }, 5, 10, false), true);
  assert.equal(t({ anchor: 0, head: 5 }, 5, 10), true);
  assert.equal(t({ anchor: 12, head: 10 }, 5, 10), true);
  assert.equal(t({ anchor: 0, head: 4 }, 5, 10), false);
  assert.equal(t(null, 0, 1), false);
});

test('plain paragraph: 1:1 text segments and exact round-trip for every offset', () => {
  const env = setup('hello world');
  const [lm] = env.render({ anchor: 0, head: 0 });
  assert.equal(lm.el.className, 'ce-line ce-line-p');
  assert.equal(lm.el.getAttribute('data-line'), '0');
  assert.equal(lm.el.getAttribute('data-block-idx'), '0');
  assertSegmentsInvariant(lm);
  assert.equal(lm.segments.length, 1);
  for (let p = 0; p <= 11; p++) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p });
  assert.deepEqual(env.roundTrip(2, 9), { anchor: 2, head: 9 });
  assert.deepEqual(env.roundTrip(9, 2), { anchor: 9, head: 2 });
});

test('**bold** concealed when caret elsewhere, revealed 1:1 when caret touches it', () => {
  const md = 'a **bold** c';
  const env = setup(md);
  let [lm] = env.render({ anchor: 12, head: 12 });
  assertSegmentsInvariant(lm);
  assert.equal(byClass(lm.el, 'ce-syntax').length, 0);
  assert.equal(byTag(lm.el, 'strong').length, 1);
  assert.equal(visibleText(lm.el), 'a bold c');
  const strongText = byTag(lm.el, 'strong')[0].firstChild;
  assert.deepEqual(env.fromDom(strongText, 0), { anchor: 4, head: 4 });
  assert.deepEqual(env.fromDom(strongText, 4), { anchor: 8, head: 8 });
  for (const p of [0, 1, 2, 4, 5, 6, 7, 8, 10, 11, 12]) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p }, `pos ${p}`);

  [lm] = env.render({ anchor: 5, head: 5 });
  assertSegmentsInvariant(lm);
  const syn = byClass(lm.el, 'ce-syntax');
  assert.equal(syn.length, 2);
  assert.equal(syn[0].textContent, '**');
  assert.equal(visibleText(lm.el), md);
  for (let p = 0; p <= md.length; p++) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p }, `pos ${p}`);
  assert.ok(lm.segments.every((s) => s.kind === 'text'));
});

test('nested emphasis and code span / escaped char mapping', () => {
  const md = 'x ***bi*** `co$de` \\$ ~~s~~ *it*';
  const env = setup(md);
  let [lm] = env.render({ anchor: 0, head: 0 });
  assertSegmentsInvariant(lm);
  const strong = byTag(lm.el, 'strong')[0];
  assert.equal(strong.firstChild.tagName, 'EM');
  assert.equal(byTag(lm.el, 'code')[0].textContent, 'co$de');
  assert.equal(byTag(lm.el, 'del')[0].textContent, 's');
  assert.equal(visibleText(lm.el), 'x bi co$de $ s it');
  const esc = md.indexOf('\\$');
  // escaped: visible "$" maps 1:1 to the raw char after the backslash
  const seg = lm.segments.find((s) => s.kind === 'text' && s.rawFrom === esc + 1);
  assert.ok(seg && seg.node.data === '$');
  assert.deepEqual(env.roundTrip(esc), { anchor: esc, head: esc });
  assert.deepEqual(env.roundTrip(esc + 2), { anchor: esc + 2, head: esc + 2 });

  [lm] = env.render({ anchor: esc + 1, head: esc + 1 });
  assert.equal(visibleText(lm.el).includes('\\$'), true);
  assertSegmentsInvariant(lm);
});

test('non-linear escaped fallback segment maps both edges safely', () => {
  const md = 'a \\$ b';
  const env = setup(md, {
    tokenizeInline: (text, base) => [
      { type: 'text', rawFrom: base, rawTo: base + 2 },
      { type: 'escaped', rawFrom: base + 2, rawTo: base + 4, char: 'X' }, // char differs -> non-linear
      { type: 'text', rawFrom: base + 4, rawTo: base + 6 },
    ],
  });
  const [lm] = env.render({ anchor: 0, head: 0 });
  const nl = lm.segments.find((s) => s.nonLinear);
  assert.ok(nl);
  assert.equal(nl.rawEnd - nl.rawFrom, 2);
  assert.deepEqual(env.fromDom(nl.node, 0), { anchor: 2, head: 2 });
  assert.deepEqual(env.fromDom(nl.node, 1), { anchor: 4, head: 4 });
  assert.deepEqual(env.roundTrip(4), { anchor: 4, head: 4 });
});

test('[conv](conversation://id) link concealed as <a>, revealed with syntax spans', () => {
  const md = 'see [Chat **x**](conversation://916f1bed-aa) ok';
  const env = setup(md);
  let [lm] = env.render({ anchor: 0, head: 0 });
  assertSegmentsInvariant(lm);
  const a = byTag(lm.el, 'a')[0];
  assert.equal(a.className, 'md-conv-link');
  assert.equal(a.getAttribute('data-conv-id'), '916f1bed-aa');
  assert.equal(a.getAttribute('href'), 'conversation://916f1bed-aa');
  assert.equal(a.getAttribute('data-raw-from'), '4');
  assert.equal(a.getAttribute('data-raw-to'), String(md.indexOf(' ok')));
  assert.equal(a.getAttribute('title'), 'conv 916f1bed');
  assert.equal(a.textContent, 'Chat x');
  assert.equal(byTag(a, 'strong').length, 1);
  const labelText = a.firstChild;
  assert.deepEqual(env.fromDom(labelText, 0), { anchor: 5, head: 5 });
  assert.deepEqual(env.roundTrip(5), { anchor: 5, head: 5 });
  // element child-index point on <a>
  assert.deepEqual(env.fromDom(a, 0), { anchor: 4, head: 4 });

  // caret in the label reveals the link syntax; nested **x** stays concealed (per-token reveal)
  [lm] = env.render({ anchor: 6, head: 6 });
  assertSegmentsInvariant(lm);
  assert.equal(byTag(lm.el, 'a').length, 0);
  assert.equal(visibleText(lm.el), 'see [Chat x](conversation://916f1bed-aa) ok');
  // a selection spanning the whole link reveals everything 1:1
  const linkEnd = md.indexOf(' ok');
  [lm] = env.render({ anchor: 4, head: linkEnd });
  assertSegmentsInvariant(lm);
  assert.equal(visibleText(lm.el), md);
  assert.ok(byClass(lm.el, 'ce-link-url').length === 1);
  for (let p = 0; p <= md.length; p++) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p }, `pos ${p}`);

  const env2 = setup('[f](file:///c:/x.md) [w](https://example.com)');
  const [lm2] = env2.render({ anchor: 100, head: 100 }, { hasFocus: false });
  const as = byTag(lm2.el, 'a');
  assert.equal(as[0].className, 'md-file-link');
  assert.equal(as[0].getAttribute('data-file-uri'), 'file:///c:/x.md');
  assert.equal(as[1].className, 'md-ext-link');
  assert.equal(as[1].getAttribute('target'), '_blank');
});

test('$x^2$ inline math widget with \\u200B guards at line edges', () => {
  const md = '$x^2$';
  const env = setup(md + '\nnext');
  let lms = env.render({ anchor: 7, head: 7 });
  const lm = lms[0];
  assertSegmentsInvariant(lm);
  assert.deepEqual(lm.segments.map((s) => s.kind), ['guard', 'widget', 'guard']);
  const w = lm.segments[1].node;
  assert.equal(w.className, 'ce-math-widget');
  assert.equal(w.getAttribute('data-ce-widget'), 'math');
  assert.equal(w.getAttribute('contenteditable'), 'false');
  assert.equal(w.innerHTML, '<katex d=0>x^2</katex>');
  assert.deepEqual(env.roundTrip(0), { anchor: 0, head: 0 });
  assert.deepEqual(env.roundTrip(5), { anchor: 5, head: 5 });
  assert.deepEqual(env.fromDom(lm.segments[0].node, 1), { anchor: 0, head: 0 });
  assert.deepEqual(env.fromDom(lm.segments[2].node, 0), { anchor: 5, head: 5 });
  // DOM points inside the contenteditable=false widget resolve via data-raw-from/to
  assert.deepEqual(env.fromDom(w.firstChild, 3), { anchor: 5, head: 5 });
  assert.deepEqual(env.fromDom(w.firstChild, 0, w.firstChild, 4), { anchor: 0, head: 5 });
  // element boundary points around the widget
  assert.deepEqual(env.fromDom(lm.el, 1), { anchor: 0, head: 0 });
  assert.deepEqual(env.fromDom(lm.el, 2), { anchor: 5, head: 5 });
  // forward selection from next line back into widget: includes whole widget
  const nextText = lms[1].segments[0].node;
  assert.deepEqual(env.fromDom(nextText, 2, w.firstChild, 1), { anchor: 8, head: 0 });
  assert.deepEqual(env.fromDom(w.firstChild, 1, nextText, 2), { anchor: 0, head: 8 });

  // Middle-of-line widget: no guards
  const env2 = setup('a $y$ b');
  const [lm2] = env2.render({ anchor: 0, head: 0 });
  assert.deepEqual(lm2.segments.map((s) => s.kind), ['text', 'widget', 'text']);
  assert.deepEqual(env2.roundTrip(2), { anchor: 2, head: 2 });
  assert.deepEqual(env2.roundTrip(5), { anchor: 5, head: 5 });

  // Revealed when caret touches
  lms = env.render({ anchor: 2, head: 2 });
  assert.equal(visibleText(lms[0].el), md);
  assert.ok(lms[0].segments.every((s) => s.kind === 'text'));
  for (let p = 0; p <= 5; p++) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p });

  // Composing line reveals everything regardless of selection
  lms = env.render({ anchor: 7, head: 7 }, { composingLine: 0 });
  assert.equal(visibleText(lms[0].el), md);
  assert.ok(lms[0].el.className.includes('is-composing'));
});

test('adjacent inline widgets share a single guard between them', () => {
  const md = '$a$$b$';
  const env = setup(md, {
    tokenizeInline: (text, base) => [
      { type: 'math_inline', rawFrom: base, rawTo: base + 3, innerFrom: base + 1, innerTo: base + 2, tex: 'a' },
      { type: 'math_inline', rawFrom: base + 3, rawTo: base + 6, innerFrom: base + 4, innerTo: base + 5, tex: 'b', displayMode: true },
    ],
  });
  const [lm] = env.render({ anchor: 0, head: 0 }, { hasFocus: false });
  assert.deepEqual(lm.segments.map((s) => s.kind), ['guard', 'widget', 'guard', 'widget', 'guard']);
  assert.equal(lm.segments[3].node.className, 'ce-math-widget math-inline-display');
  assert.deepEqual(env.roundTrip(3), { anchor: 3, head: 3 });
  assert.deepEqual(env.roundTrip(0, 6), { anchor: 0, head: 6 });
});

test('headings and quotes: prefix concealed / revealed as .ce-syntax', () => {
  const md = '## Title\n> quoted\nplain';
  const env = setup(md);
  let lms = env.render({ anchor: md.length, head: md.length });
  assert.equal(lms[0].el.className, 'ce-line ce-line-h2');
  assert.equal(visibleText(lms[0].el), 'Title');
  assert.equal(lms[1].el.className, 'ce-line ce-line-quote');
  assert.equal(visibleText(lms[1].el), 'quoted');
  // concealed prefix: line start maps to content start
  assert.deepEqual(env.fromDom(lms[0].el, 0), { anchor: 3, head: 3 });
  lms = env.render({ anchor: 4, head: 4 });
  assert.equal(visibleText(lms[0].el), '## Title');
  assert.equal(byClass(lms[0].el, 'ce-syntax')[0].textContent, '## ');
  for (let p = 0; p <= 8; p++) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p });
  // empty heading content with prefix concealed still gets a caret-able <br>
  const env2 = setup('# \nx');
  const l2 = env2.render({ anchor: 4, head: 4 });
  assert.equal(l2[0].segments.at(-1).kind, 'empty');
  assert.equal(l2[0].segments.at(-1).rawPos, 2);
  assert.deepEqual(env2.roundTrip(2), { anchor: 2, head: 2 });
});

test('nested ul / ol / todo: prefix widgets, markers, indent, empty <br>', () => {
  const md = ['- top', '  - mid **b**', '    - deep', '1. one', '  1. sub', '2. two', '- [x] done', '  - [ ] open', '- '].join('\n');
  const env = setup(md);
  const lms = env.render({ anchor: 0, head: 0 });
  for (const lm of lms) assertSegmentsInvariant(lm);
  const markers = lms.map((lm) => {
    const m = byClass(lm.el, 'block-marker')[0];
    return m ? m.textContent : byTag(lm.el, 'input').length ? 'cb' : '';
  });
  assert.deepEqual(markers, ['•', '◦', '▪', '1.', '1.', '2.', 'cb', 'cb', '•']);
  assert.equal(lms[1].el.style.getPropertyValue('--list-indent'), '1');
  assert.equal(lms[2].el.style.getPropertyValue('--list-indent'), '2');
  assert.ok(lms[0].el.className.includes('ce-line-ul'));
  assert.ok(lms[3].el.className.includes('ce-line-ol'));
  assert.ok(lms[6].el.className.includes('ce-line-todo'));
  assert.ok(lms[6].el.className.includes('is-checked'));
  assert.ok(!lms[7].el.className.includes('is-checked'));
  const cb = byTag(lms[6].el, 'input')[0];
  assert.equal(cb.checked, true);
  assert.equal(cb.getAttribute('data-todo-line'), '6');
  assert.equal(cb.className, 'block-checkbox');
  const pw = byClass(lms[1].el, 'ce-prefix-widget')[0];
  assert.equal(pw.getAttribute('data-ce-widget'), 'prefix');
  assert.equal(pw.getAttribute('contenteditable'), 'false');
  assert.equal(pw.getAttribute('data-raw-from'), String(lms[1].lineFrom));
  assert.equal(pw.getAttribute('data-raw-to'), String(lms[1].lineFrom + 4));
  // mid line: bold concealed (caret on line 0)
  assert.equal(visibleText(lms[1].el).endsWith('mid b'), true);
  // Empty list item "- " -> <br data-ce-empty> at contentFrom
  const last = lms[8];
  assert.equal(last.segments.at(-1).kind, 'empty');
  assert.equal(last.segments.at(-1).rawPos, md.length);
  assert.deepEqual(env.roundTrip(md.length), { anchor: md.length, head: md.length });
  // lineFrom (before prefix widget) and contentFrom both round-trip
  for (const lm of lms) {
    assert.deepEqual(env.roundTrip(lm.lineFrom), { anchor: lm.lineFrom, head: lm.lineFrom });
    const cf = lm.segments[0].rawTo;
    assert.deepEqual(env.roundTrip(cf), { anchor: cf, head: cf });
  }
  // DOM point inside the prefix widget (e.g. on the checkbox) resolves to its raw span
  assert.deepEqual(env.fromDom(cb, 0, lms[7].segments[1].node, 2), { anchor: lms[6].lineFrom, head: lms[7].segments[1].rawFrom + 2 });
});

test('hr: concealed widget + guard, revealed raw text', () => {
  const md = 'a\n---\nb';
  const env = setup(md);
  let lms = env.render({ anchor: 0, head: 0 });
  assertSegmentsInvariant(lms[1]);
  assert.deepEqual(lms[1].segments.map((s) => s.kind), ['widget', 'guard']);
  assert.equal(lms[1].segments[0].node.className, 'ce-hr-widget');
  assert.equal(byTag(lms[1].el, 'hr').length, 1);
  assert.deepEqual(env.roundTrip(5), { anchor: 5, head: 5 });
  assert.deepEqual(env.roundTrip(2), { anchor: 2, head: 2 });
  lms = env.render({ anchor: 3, head: 3 });
  assert.equal(visibleText(lms[1].el), '---');
  for (let p = 2; p <= 5; p++) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p });
});

test('code block: 1:1 lines, fence classes, hint badge when active (ignored by mapping)', () => {
  const md = 'x\n```js\nlet a = 1;\n\n```\ny';
  const env = setup(md);
  let lms = env.render({ anchor: 0, head: 0 });
  assert.ok(lms[1].el.className.includes('ce-line-code-fence'));
  assert.ok(lms[2].el.className.includes('ce-line-code'));
  assert.ok(!lms[2].el.className.includes('ce-line-code-fence'));
  assert.ok(lms[4].el.className.includes('ce-line-code-fence'));
  assert.equal(byClass(lms[1].el, 'ce-code-hint').length, 0);
  assert.equal(lms[3].segments[0].kind, 'empty');
  lms = env.render({ anchor: 10, head: 10 });
  const hint = byClass(lms[1].el, 'ce-code-hint')[0];
  assert.ok(hint);
  assert.equal(hint.getAttribute('contenteditable'), 'false');
  for (let p = 0; p <= md.length; p++) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p }, `pos ${p}`);
  assert.deepEqual(env.fromDom(hint.firstChild, 1), { anchor: 7, head: 7 });
  assert.equal(SM.extractPlainLineTextFromDirtyDom(lms[1].el, env.structure.blocks[1]), '```js');
});

test('multi-line $$ math block: collapsed widget vs expanded raw lines + live preview', () => {
  const md = 'para\n$$\nx^2\n$$\nend';
  const env = setup(md);
  const block = env.structure.blocks[1];
  assert.equal(block.type, 'math');
  let lms = env.render({ anchor: 0, head: 0 });
  assert.equal(env.rootEl.childNodes.length, 5, 'one .ce-line per doc line');
  const w = lms[1].segments[0].node;
  assert.ok(w.className.includes('math-block-view'));
  assert.equal(w.getAttribute('data-ce-widget'), 'math-block');
  assert.equal(Number(w.getAttribute('data-raw-from')), block.from);
  assert.equal(Number(w.getAttribute('data-raw-to')), block.to);
  assert.equal(w.innerHTML, '<katex d=1>x^2</katex>');
  for (const li of [2, 3]) {
    assert.equal(lms[li].el.className, 'ce-line ce-line-collapsed');
    assert.equal(lms[li].el.getAttribute('data-line'), String(li));
    assert.equal(lms[li].collapsed, true);
  }
  // raw positions inside block map to widget edges; block.to round-trips
  assert.deepEqual(env.roundTrip(block.from), { anchor: block.from, head: block.from });
  assert.deepEqual(env.roundTrip(block.to), { anchor: block.to, head: block.to });
  // selection across the collapsed block
  assert.deepEqual(env.roundTrip(2, md.length - 1), { anchor: 2, head: md.length - 1 });
  // DOM point on a collapsed line resolves to the block range
  const endText = lms[4].segments[0].node;
  assert.deepEqual(env.fromDom(lms[0].segments[0].node, 1, lms[2].el, 0), { anchor: 1, head: block.to });
  assert.deepEqual(env.fromDom(endText, 1, lms[3].el, 0), { anchor: lms[4].lineFrom + 1, head: block.from });

  lms = env.render({ anchor: 9, head: 9 });
  for (const li of [1, 2, 3]) assert.ok(lms[li].el.className.includes('ce-line-math'));
  const pv = byClass(lms[3].el, 'math-live-preview')[0];
  assert.ok(pv);
  assert.equal(pv.getAttribute('data-ce-widget'), 'preview');
  assert.equal(pv.getAttribute('contenteditable'), 'false');
  assert.equal(byClass(lms[2].el, 'math-live-preview').length, 0);
  for (let p = 0; p <= md.length; p++) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p }, `pos ${p}`);
  assert.deepEqual(env.fromDom(pv.firstChild, 0), { anchor: lms[3].lineTo, head: lms[3].lineTo });
  assert.equal(SM.extractPlainLineTextFromDirtyDom(lms[3].el, block), '$$');

  // unfocused editor conceals even when the caret is inside
  lms = env.render({ anchor: 9, head: 9 }, { hasFocus: false });
  assert.ok(lms[1].segments[0].node.className.includes('math-block-view'));
});

test('single-line $$..$$ math block and GFM table (collapsed / expanded)', () => {
  const md = 'top\n$$ E=mc^2 $$\n| a | b |\n| - | - |\n| 1 | 2 |\nbottom';
  const env = setup(md);
  const mb = env.structure.blocks[1];
  const tb = env.structure.blocks[2];
  assert.equal(tb.type, 'table');
  let lms = env.render({ anchor: 0, head: 0 });
  assert.ok(lms[1].segments[0].node.className.includes('math-block-view'));
  const tw = lms[2].segments[0].node;
  assert.ok(tw.className.includes('ce-table-widget'));
  assert.equal(tw.getAttribute('data-ce-widget'), 'table-block');
  assert.equal(tw.innerHTML, '<table>3</table>');
  assert.equal(lms[3].el.className, 'ce-line ce-line-collapsed');
  assert.equal(lms[4].el.className, 'ce-line ce-line-collapsed');
  assert.deepEqual(env.roundTrip(tb.from), { anchor: tb.from, head: tb.from });
  assert.deepEqual(env.roundTrip(tb.to), { anchor: tb.to, head: tb.to });
  assert.deepEqual(env.roundTrip(mb.to), { anchor: mb.to, head: mb.to });
  assert.deepEqual(env.roundTrip(0, md.length), { anchor: 0, head: md.length });

  lms = env.render({ anchor: tb.from + 2, head: tb.from + 2 });
  for (const li of [2, 3, 4]) assert.ok(lms[li].el.className.includes('ce-line-table'));
  const tp = byClass(lms[4].el, 'table-live-preview')[0];
  assert.ok(tp);
  assert.equal(tp.getAttribute('data-ce-widget'), 'preview');
  for (let p = tb.from; p <= tb.to; p++) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p });
  lms = env.render({ anchor: mb.from + 3, head: mb.from + 3 });
  assert.ok(lms[1].el.className.includes('ce-line-math'));
  assert.ok(byClass(lms[1].el, 'math-live-preview')[0]);
  for (let p = mb.from; p <= mb.to; p++) assert.deepEqual(env.roundTrip(p), { anchor: p, head: p });
});

test('multi-line selection across 10 paragraphs (DOM drag <-> doc range)', () => {
  const lines = ['decline', 'decline', 'of manufacturing', 'and', 'the', 'increase', 'in the number of people', 'who', 'work', 'in services'];
  const md = lines.join('\n');
  const env = setup(md);
  const lms = env.render({ anchor: 0, head: 0 });
  assert.equal(env.rootEl.childNodes.length, 10);
  // select whole doc from first char to last char via DOM
  const first = lms[0].segments[0].node;
  const last = lms[9].segments[0].node;
  assert.deepEqual(env.fromDom(first, 0, last, last.data.length), { anchor: 0, head: md.length });
  // partial: "of [manufacturing" .. "in]crease"
  const from = lms[2].lineFrom + 3;
  const to = lms[5].lineFrom + 2;
  assert.deepEqual(env.fromDom(lms[2].segments[0].node, 3, lms[5].segments[0].node, 2), { anchor: from, head: to });
  assert.deepEqual(env.fromDom(lms[5].segments[0].node, 2, lms[2].segments[0].node, 3), { anchor: to, head: from });
  assert.equal(md.slice(from, to), 'manufacturing\nand\nthe\nin');
  // rootEl child-boundary points during drag
  assert.deepEqual(env.fromDom(env.rootEl, 0, env.rootEl, 10), { anchor: 0, head: md.length });
  assert.deepEqual(env.fromDom(env.rootEl, 3, lms[6].el, 1), { anchor: lms[3].lineFrom, head: lms[6].lineTo });
  // round-trips for many ranges
  for (let a = 0; a <= md.length; a += 7) {
    for (let h = md.length; h >= 0; h -= 11) assert.deepEqual(env.roundTrip(a, h), { anchor: a, head: h });
  }
});

test('docRangeToDomSelection skips resetting an already-matching DOM selection', () => {
  const env = setup('alpha\nbeta');
  env.render({ anchor: 0, head: 0 });
  const sel = env.docObj.selection;
  SM.docRangeToDomSelection(env.rootEl, env.doc, env.lineMaps, { anchor: 2, head: 8 }, sel);
  assert.equal(sel.calls, 1);
  SM.docRangeToDomSelection(env.rootEl, env.doc, env.lineMaps, { anchor: 2, head: 8 }, sel);
  assert.equal(sel.calls, 1, 'no reset when already matching');
  SM.docRangeToDomSelection(env.rootEl, env.doc, env.lineMaps, { anchor: 8, head: 2 }, sel);
  assert.equal(sel.calls, 2);
  // getSelection() fallback via ownerDocument
  assert.equal(SM.docRangeToDomSelection(env.rootEl, env.doc, env.lineMaps, { anchor: 1, head: 1 }), true);
  assert.deepEqual(SM.domSelectionToDocRange(env.rootEl, env.doc, env.lineMaps, sel), { anchor: 1, head: 1 });
});

test('domSelectionToDocRange returns null outside root', () => {
  const env = setup('abc');
  env.render({ anchor: 0, head: 0 });
  const stray = env.docObj.createTextNode('zzz');
  assert.equal(env.fromDom(stray, 0), null);
  assert.equal(SM.domSelectionToDocRange(env.rootEl, env.doc, env.lineMaps, null), null);
});

test('dirty IME text extraction ignores prefix widgets, previews, <br> and \\u200B', () => {
  const md = '- ab**c**\n$x$\n';
  const env = setup(md);
  // composing line 0: tokens revealed, user IME-inserts text natively
  let lms = env.render({ anchor: 4, head: 4 }, { composingLine: 0 });
  const lm0 = lms[0];
  const textSeg = lm0.segments.find((s) => s.kind === 'text' && s.rawFrom === 2);
  textSeg.node.data = 'a你好b'; // IME composed inside "ab"
  assert.equal(SM.extractPlainLineTextFromDirtyDom(lm0.el, env.structure.blocks[0]), 'a你好b**c**');
  const raw = SM.extractDirtyLineRaw(lm0, env.doc, textSeg.node, 3);
  assert.equal(raw.text, '- a你好b**c**');
  assert.equal(raw.from, 0);
  assert.equal(raw.to, 9);
  assert.equal(raw.caret, 5);

  // concealed markers are re-inserted from the doc by extractDirtyLineRaw
  lms = env.render({ anchor: md.length, head: md.length });
  const strongText = byTag(lms[0].el, 'strong')[0].firstChild;
  strongText.data = 'cd';
  assert.equal(SM.extractDirtyLineRaw(lms[0], env.doc).text, '- ab**cd**');

  // guard text typed into + widget substitution with opts.doc
  const lm1 = lms[1];
  assert.equal(lm1.segments[0].kind, 'guard');
  lm1.segments[2].node.data = '\u200B中';
  assert.equal(SM.extractPlainLineTextFromDirtyDom(lm1.el, env.structure.blocks[1]), '中');
  assert.equal(SM.extractPlainLineTextFromDirtyDom(lm1.el, env.structure.blocks[1], { doc: env.doc }), '$x$中');
  const r1 = SM.extractDirtyLineRaw(lm1, env.doc, lm1.segments[2].node, 2);
  assert.equal(r1.text, '$x$中');
  assert.equal(r1.caret, 4);

  // empty line: browser replaced <br data-ce-empty> with a fresh text node
  const lm2 = lms[2];
  assert.equal(lm2.segments[0].kind, 'empty');
  lm2.el.removeChild(lm2.segments[0].node);
  const tn = env.docObj.createTextNode('拼音');
  lm2.el.appendChild(tn);
  assert.equal(SM.extractPlainLineTextFromDirtyDom(lm2.el, env.structure.blocks[2]), '拼音');
  const r2 = SM.extractDirtyLineRaw(lm2, env.doc, tn, 2);
  assert.equal(r2.text, '拼音');
  assert.equal(r2.caret, 2);
  // unknown text node resolves relative to line start
  assert.deepEqual(env.fromDom(tn, 1), { anchor: lm2.lineFrom, head: lm2.lineFrom });
});

test('empty note placeholder on first line', () => {
  const env = setup('');
  const [lm] = env.render({ anchor: 0, head: 0 });
  assert.equal(lm.el.getAttribute('data-placeholder'), 'Type here…');
  assert.equal(lm.el.dataset.placeholder, 'Type here…');
  assert.ok(lm.el.className.includes('is-empty-doc'));
  assert.equal(lm.segments[0].kind, 'empty');
  assert.deepEqual(env.roundTrip(0), { anchor: 0, head: 0 });
  assert.deepEqual(env.fromDom(env.rootEl, 0), { anchor: 0, head: 0 });
});

test('computeRevealSignature is deterministic and tracks token/prefix/block reveal', () => {
  const md = '# H\nplain **b** text\n$$\nq\n$$';
  const doc = new MockDoc(md);
  const structure = mockParse(doc);
  const sig = (lineIdx, sel, extra = {}) => SM.computeRevealSignature({ doc, structure, lineIdx, selection: sel, hasFocus: true, tokenizeInline: mockTokenize, ...extra });
  const l1 = doc.line(1).from;
  // moving within plain text outside tokens does not change the signature
  assert.equal(sig(1, { anchor: l1 + 1, head: l1 + 1 }), sig(1, { anchor: l1 + 2, head: l1 + 2 }));
  assert.equal(sig(1, { anchor: l1 + 1, head: l1 + 1 }), sig(1, { anchor: 0, head: 0 }));
  // entering the token changes it
  assert.notEqual(sig(1, { anchor: l1 + 8, head: l1 + 8 }), sig(1, { anchor: l1 + 1, head: l1 + 1 }));
  // heading prefix reveal
  assert.notEqual(sig(0, { anchor: 2, head: 2 }), sig(0, { anchor: l1, head: l1 }));
  // no focus => everything concealed
  assert.equal(sig(1, { anchor: l1 + 8, head: l1 + 8 }, { hasFocus: false }), sig(1, { anchor: 0, head: 0 }));
  assert.equal(sig(0, { anchor: 2, head: 2 }, { hasFocus: false }), sig(0, { anchor: l1, head: l1 }));
  // composing line differs
  assert.notEqual(sig(1, { anchor: 0, head: 0 }, { isComposingLine: true }), sig(1, { anchor: 0, head: 0 }));
  // math block lines change together when caret enters block
  const inMath = doc.line(3).from;
  for (const li of [2, 3, 4]) assert.notEqual(sig(li, { anchor: inMath, head: inMath }), sig(li, { anchor: 0, head: 0 }));
  // determinism
  assert.equal(sig(3, { anchor: 0, head: 0 }), sig(3, { anchor: 0, head: 0 }));
  // the lineMap carries the same signature
  const docObj = new MDocument();
  const lm = SM.renderLineDom({ doc, structure, lineIdx: 1, selection: { anchor: l1 + 8, head: l1 + 8 }, tokenizeInline: mockTokenize, docObj });
  assert.equal(lm.revealSig, sig(1, { anchor: l1 + 8, head: l1 + 8 }));
});

test('shiftLineMap keeps raw offsets and data attributes in sync', () => {
  const md = 'x\n- [ ] a $m$ b';
  const env = setup(md);
  const lms = env.render({ anchor: 0, head: 0 });
  const lm = lms[1];
  const w = lm.segments.find((s) => s.widget === 'math');
  const before = w.rawFrom;
  SM.shiftLineMap(lm, 5, { lineIdx: 4, blockIdx: 3 });
  assert.equal(w.rawFrom, before + 5);
  assert.equal(Number(w.node.getAttribute('data-raw-from')), before + 5);
  assert.equal(lm.lineFrom, 7);
  assert.equal(lm.el.getAttribute('data-line'), '4');
  assert.equal(lm.el.getAttribute('data-block-idx'), '3');
  assert.equal(byTag(lm.el, 'input')[0].getAttribute('data-todo-line'), '4');
  assert.equal(byClass(lm.el, 'ce-prefix-widget')[0].getAttribute('data-raw-from'), '7');
});

test('rawToDomPoint / domPointToDocOffset / findLineMapForNode helpers', () => {
  const env = setup('ab\ncd');
  const lms = env.render({ anchor: 0, head: 0 });
  const p = SM.rawToDomPoint(env.rootEl, env.doc, env.lineMaps, 4);
  assert.equal(p.node, lms[1].segments[0].node);
  assert.equal(p.offset, 1);
  assert.equal(SM.domPointToDocOffset(env.rootEl, env.doc, env.lineMaps, p.node, p.offset), 4);
  assert.equal(SM.findLineMapForNode(env.rootEl, env.lineMaps, p.node), lms[1]);
});

test('concealed inline containers at line start and line end round-trip cleanly', () => {
  const md = [
    '**bold**',
    '[Chat](conversation://916f1bed)',
    '`code`',
    '\\$5 and **end**',
    '- **bold** and [Chat](conversation://916f1bed)',
    'caret-line',
  ].join('\n');
  const env = setup(md);
  // Put caret on last line so lines 0..4 are completely concealed.
  const lms = env.render({ anchor: md.length, head: md.length });
  for (let li = 0; li < 5; li++) {
    const lm = lms[li];
    assertSegmentsInvariant(lm);
    assert.deepEqual(env.roundTrip(lm.lineFrom), { anchor: lm.lineFrom, head: lm.lineFrom }, `line ${li} from`);
    assert.deepEqual(env.roundTrip(lm.lineTo), { anchor: lm.lineTo, head: lm.lineTo }, `line ${li} to`);
    assert.deepEqual(env.roundTrip(0, lm.lineTo), { anchor: 0, head: lm.lineTo }, `range 0..line ${li} to`);
  }
});

test('Blink leaf-Text non-collapsed drags snap concealed heading/link/bold/math boundaries (forward & backward)', () => {
  const md = [
    '# Heading',
    '- **bold** and [Chat](conversation://916f1bed)',
    '1. item',
    '$E=mc^2$',
    'tail',
  ].join('\n');
  const env = setup(md);
  // Caret on line 4 ('tail') -> lines 0..3 are completely concealed.
  const lms = env.render({ anchor: md.length, head: md.length });
  const headingText = lms[0].segments[0].node; // Text("Heading")
  const boldText = byTag(lms[1].el, 'strong')[0].firstChild; // Text("bold")
  const andText = lms[1].segments.find((s) => s.kind === 'text' && s.text === ' and ').node;
  const chatText = byTag(lms[1].el, 'a')[0].firstChild; // Text("Chat")
  const itemText = lms[2].segments.find((s) => s.kind === 'text').node; // Text("item")
  const mathLeadGuard = lms[3].segments[0].node; // \u200B before $E=mc^2$
  const mathWidget = lms[3].segments[1].node; // .ce-math-widget
  const mathTrailGuard = lms[3].segments[2].node; // \u200B after $E=mc^2$

  const line0To = lms[0].lineTo; // 9 ("# Heading")
  const boldRawFrom = 12; // "**bold**" [12..20], inner [14..18]
  const boldRawTo = 20;
  const linkRawFrom = 25; // "[Chat](conversation://916f1bed)" [25..56], inner [26..30]
  const linkRawTo = lms[1].lineTo; // 56
  const mathRawFrom = lms[3].lineFrom; // 65
  const mathRawTo = lms[3].lineTo; // 73

  // (a) Left edge of concealed `# Heading` <-> right edge of `$E=mc^2$` (via guard AND widget)
  assert.deepEqual(env.fromDom(headingText, 0, mathTrailGuard, 1), { anchor: 0, head: mathRawTo });
  assert.deepEqual(env.fromDom(mathTrailGuard, 1, headingText, 0), { anchor: mathRawTo, head: 0 });
  assert.deepEqual(env.fromDom(headingText, 0, mathWidget.firstChild, 1), { anchor: 0, head: mathRawTo });
  assert.deepEqual(env.fromDom(mathWidget.firstChild, 1, headingText, 0), { anchor: mathRawTo, head: 0 });
  assert.equal(md.slice(0, mathRawTo), '# Heading\n- **bold** and [Chat](conversation://916f1bed)\n1. item\n$E=mc^2$');

  // (b) Left edge of concealed `# Heading` <-> right edge of `[Chat](conversation://916f1bed)`
  assert.deepEqual(env.fromDom(headingText, 0, chatText, 4), { anchor: 0, head: linkRawTo });
  assert.deepEqual(env.fromDom(chatText, 4, headingText, 0), { anchor: linkRawTo, head: 0 });
  assert.equal(md.slice(0, linkRawTo), '# Heading\n- **bold** and [Chat](conversation://916f1bed)');

  // `[Chat](conversation://916f1bed)` <-> `$E=mc^2$` (forward & backward)
  assert.deepEqual(env.fromDom(chatText, 0, mathTrailGuard, 1), { anchor: linkRawFrom, head: mathRawTo });
  assert.deepEqual(env.fromDom(mathTrailGuard, 1, chatText, 0), { anchor: mathRawTo, head: linkRawFrom });
  assert.deepEqual(env.fromDom(chatText, 4, mathLeadGuard, 0), { anchor: linkRawTo, head: mathRawFrom });
  assert.deepEqual(env.fromDom(mathLeadGuard, 0, chatText, 4), { anchor: mathRawFrom, head: linkRawTo });

  // Single-token leaf-Text drags across concealed `# Heading`, `**bold**`, and `[Chat](...)`
  assert.deepEqual(env.fromDom(headingText, 0, headingText, 7), { anchor: 0, head: line0To });
  assert.deepEqual(env.fromDom(headingText, 7, headingText, 0), { anchor: line0To, head: 0 });
  assert.deepEqual(env.fromDom(boldText, 0, boldText, 4), { anchor: boldRawFrom, head: boldRawTo });
  assert.deepEqual(env.fromDom(boldText, 4, boldText, 0), { anchor: boldRawTo, head: boldRawFrom });
  assert.deepEqual(env.fromDom(chatText, 0, chatText, 4), { anchor: linkRawFrom, head: linkRawTo });
  assert.deepEqual(env.fromDom(chatText, 4, chatText, 0), { anchor: linkRawTo, head: linkRawFrom });

  // (c) Backwards drag from line 2 (`1. item`) UP to concealed `**bold**` start (and forward)
  assert.deepEqual(env.fromDom(itemText, 4, boldText, 0), { anchor: lms[2].lineTo, head: boldRawFrom });
  assert.deepEqual(env.fromDom(boldText, 0, itemText, 4), { anchor: boldRawFrom, head: lms[2].lineTo });

  // Outward drags starting on an inner boundary away from the token exclude concealed delimiters
  assert.deepEqual(env.fromDom(boldText, 4, andText, 5), { anchor: boldRawTo, head: linkRawFrom });
  assert.deepEqual(env.fromDom(andText, 5, boldText, 4), { anchor: linkRawFrom, head: boldRawTo });
  assert.deepEqual(env.fromDom(chatText, 0, andText, 0), { anchor: linkRawFrom, head: boldRawTo });
  assert.deepEqual(env.fromDom(andText, 0, chatText, 0), { anchor: boldRawTo, head: linkRawFrom });

  // Partial intra-token / intra-heading selections keep innerFrom / innerTo / contentFrom intact!
  assert.deepEqual(env.fromDom(headingText, 0, headingText, 4), { anchor: 2, head: 6 });
  assert.deepEqual(env.fromDom(headingText, 4, headingText, 0), { anchor: 6, head: 2 });
  assert.deepEqual(env.fromDom(boldText, 0, boldText, 2), { anchor: 14, head: 16 });
  assert.deepEqual(env.fromDom(boldText, 2, boldText, 0), { anchor: 16, head: 14 });
  assert.deepEqual(env.fromDom(boldText, 2, boldText, 4), { anchor: 16, head: 18 });
  assert.deepEqual(env.fromDom(boldText, 4, boldText, 2), { anchor: 18, head: 16 });
  assert.deepEqual(env.fromDom(chatText, 0, chatText, 2), { anchor: 26, head: 28 });
  assert.deepEqual(env.fromDom(chatText, 1, chatText, 4), { anchor: 27, head: 30 });
  assert.deepEqual(env.fromDom(chatText, 4, chatText, 1), { anchor: 30, head: 27 });

  // Collapsed carets on leaf-Text boundaries stay unchanged!
  assert.deepEqual(env.fromDom(headingText, 0), { anchor: 2, head: 2 });
  assert.deepEqual(env.fromDom(boldText, 0), { anchor: 14, head: 14 });
  assert.deepEqual(env.fromDom(boldText, 4), { anchor: 18, head: 18 });
  assert.deepEqual(env.fromDom(chatText, 0), { anchor: 26, head: 26 });
  assert.deepEqual(env.fromDom(chatText, 4), { anchor: 30, head: 30 });

  // Revealed tokens (`selection` spanning lines 0..1) keep exact 1:1 raw offsets without snapping!
  const revLms = env.render({ anchor: 0, head: linkRawTo });
  const revHeadingMain = revLms[0].segments[1].node; // Text("Heading") after `.ce-syntax` "# "
  const revBoldMain = revLms[1].segments.find((s) => s.kind === 'text' && s.text === 'bold').node;
  const revChatMain = byClass(revLms[1].el, 'ce-link-label')[0].firstChild;
  assert.deepEqual(env.fromDom(revHeadingMain, 0, revHeadingMain, 7), { anchor: 2, head: 9 });
  assert.deepEqual(env.fromDom(revBoldMain, 0, revBoldMain, 4), { anchor: 14, head: 18 });
  assert.deepEqual(env.fromDom(revChatMain, 0, revChatMain, 4), { anchor: 26, head: 30 });
});

test('concealed > Quote, *italic*, `code`, ~~strike~~, \\$ escaped, and nested wrappers snap cleanly', () => {
  const md = [
    'lead',
    '> Quote',
    'plain *ItalicEnd*',
    '`code` ~~del~~ \\$',
    '[**Chat**](conversation://916f1bed)',
    '[**Chat** x](conversation://916f1bed)',
    '**a ~~b~~** and ***bi***',
    '# **BoldHead**',
    '[$E=mc^2$](conversation://916f1bed)',
    'caret',
  ].join('\n');
  const env = setup(md);
  const lms = env.render({ anchor: md.length, head: md.length });

  const leadText = lms[0].segments[0].node; // [0..4]
  const quoteText = lms[1].segments[0].node; // "> Quote" lineFrom=5, contentFrom=7, lineTo=12
  const plainText = lms[2].segments[0].node; // "plain "
  const italicText = byTag(lms[2].el, 'em')[0].firstChild; // "*ItalicEnd*"
  const codeText = byTag(lms[3].el, 'code')[0].firstChild;
  const delText = byTag(lms[3].el, 'del')[0].firstChild;
  const escText = byClass(lms[3].el, 'ce-escaped')[0].firstChild;
  const nestedFullLinkText = byTag(lms[4].el, 'strong')[0].firstChild; // "[**Chat**](...)"
  const nestedPartBoldText = byTag(lms[5].el, 'strong')[0].firstChild; // "Chat" inside "[**Chat** x](...)"
  const nestedPartTailText = byTag(lms[5].el, 'a')[0].lastChild; // Text(" x")
  const outerBoldDelText = byTag(byTag(lms[6].el, 'strong')[0], 'del')[0].firstChild; // Text("b") in "**a ~~b~~**"
  const outerBoldStartText = byTag(lms[6].el, 'strong')[0].firstChild; // Text("a ") in "**a ~~b~~**"
  const biText = byTag(byTag(lms[6].el, 'strong')[1], 'em')[0].firstChild; // Text("bi") in "***bi***"
  const boldHeadText = byTag(lms[7].el, 'strong')[0].firstChild; // Text("BoldHead") in "# **BoldHead**"
  const mathInLinkWidget = byClass(lms[8].el, 'ce-math-widget')[0];

  // `> Quote` start <-> `*ItalicEnd*` end (forward & backward)
  assert.deepEqual(env.fromDom(quoteText, 0, quoteText, 5), { anchor: lms[1].lineFrom, head: lms[1].lineTo });
  assert.deepEqual(env.fromDom(quoteText, 5, quoteText, 0), { anchor: lms[1].lineTo, head: lms[1].lineFrom });
  assert.deepEqual(env.fromDom(quoteText, 0, italicText, 9), { anchor: lms[1].lineFrom, head: lms[2].lineTo });
  assert.deepEqual(env.fromDom(italicText, 9, quoteText, 0), { anchor: lms[2].lineTo, head: lms[1].lineFrom });
  assert.deepEqual(env.fromDom(plainText, 0, italicText, 9), { anchor: lms[2].lineFrom, head: lms[2].lineTo });
  assert.deepEqual(env.fromDom(italicText, 9, plainText, 0), { anchor: lms[2].lineTo, head: lms[2].lineFrom });
  // Drag from earlier line stopping at left edge of `> Quote` excludes `> ` so quote stays intact
  assert.deepEqual(env.fromDom(leadText, 0, quoteText, 0), { anchor: 0, head: lms[1].lineFrom });
  assert.deepEqual(env.fromDom(quoteText, 0, leadText, 0), { anchor: lms[1].lineFrom, head: 0 });
  // Partial intra-quote selection keeps `> ` intact
  assert.deepEqual(env.fromDom(quoteText, 0, quoteText, 3), { anchor: lms[1].lineFrom + 2, head: lms[1].lineFrom + 5 });

  // `code`, `~~del~~`, and `\$` escaped
  const l3 = lms[3].lineFrom;
  assert.deepEqual(env.fromDom(codeText, 0, codeText, 4), { anchor: l3, head: l3 + 6 });
  assert.deepEqual(env.fromDom(codeText, 4, codeText, 0), { anchor: l3 + 6, head: l3 });
  assert.deepEqual(env.fromDom(delText, 0, delText, 3), { anchor: l3 + 7, head: l3 + 14 });
  assert.deepEqual(env.fromDom(delText, 3, delText, 0), { anchor: l3 + 14, head: l3 + 7 });
  assert.deepEqual(env.fromDom(escText, 0, escText, 1), { anchor: l3 + 15, head: l3 + 17 });
  assert.deepEqual(env.fromDom(escText, 1, escText, 0), { anchor: l3 + 17, head: l3 + 15 });

  // Nested `[**Chat**](conversation://916f1bed)`: snaps through both <strong> and <a> (forward & backward)
  assert.deepEqual(env.fromDom(nestedFullLinkText, 0, nestedFullLinkText, 4), { anchor: lms[4].lineFrom, head: lms[4].lineTo });
  assert.deepEqual(env.fromDom(nestedFullLinkText, 4, nestedFullLinkText, 0), { anchor: lms[4].lineTo, head: lms[4].lineFrom });
  // Partial intra-bold inside nested link stays inner
  assert.deepEqual(env.fromDom(nestedFullLinkText, 0, nestedFullLinkText, 2), { anchor: lms[4].lineFrom + 3, head: lms[4].lineFrom + 5 });

  // Nested `[**Chat** x](conversation://916f1bed)`: selecting "Chat" snaps only `**Chat**`; selecting "Chat x" snaps whole link
  assert.deepEqual(env.fromDom(nestedPartBoldText, 0, nestedPartBoldText, 4), { anchor: lms[5].lineFrom + 1, head: lms[5].lineFrom + 9 });
  assert.deepEqual(env.fromDom(nestedPartBoldText, 4, nestedPartBoldText, 0), { anchor: lms[5].lineFrom + 9, head: lms[5].lineFrom + 1 });
  assert.deepEqual(env.fromDom(nestedPartBoldText, 0, nestedPartTailText, 2), { anchor: lms[5].lineFrom, head: lms[5].lineTo });
  assert.deepEqual(env.fromDom(nestedPartTailText, 2, nestedPartBoldText, 0), { anchor: lms[5].lineTo, head: lms[5].lineFrom });

  // Nested emphasis `**a ~~b~~**` and `***bi***`
  const l6 = lms[6].lineFrom;
  assert.deepEqual(env.fromDom(outerBoldStartText, 0, outerBoldDelText, 1), { anchor: l6, head: l6 + 11 });
  assert.deepEqual(env.fromDom(outerBoldDelText, 1, outerBoldStartText, 0), { anchor: l6 + 11, head: l6 });
  assert.deepEqual(env.fromDom(biText, 0, biText, 2), { anchor: l6 + 16, head: lms[6].lineTo });
  assert.deepEqual(env.fromDom(biText, 2, biText, 0), { anchor: lms[6].lineTo, head: l6 + 16 });

  // `# **BoldHead**` snaps through `<strong>` AND `# ` prefix
  assert.deepEqual(env.fromDom(boldHeadText, 0, boldHeadText, 8), { anchor: lms[7].lineFrom, head: lms[7].lineTo });
  assert.deepEqual(env.fromDom(boldHeadText, 8, boldHeadText, 0), { anchor: lms[7].lineTo, head: lms[7].lineFrom });

  // `[$E=mc^2$](conversation://916f1bed)`: dragging across inline math widget inside concealed link snaps to full link
  assert.deepEqual(env.fromDom(mathInLinkWidget.firstChild, 0, mathInLinkWidget.firstChild, 4), { anchor: lms[8].lineFrom, head: lms[8].lineTo });
});

// ---------------------------------------------------------------------------
// Optional integration with the real DocModel (editor/doc-model.js)
// ---------------------------------------------------------------------------

const dmPath = path.join(here, '..', 'editor', 'doc-model.js');
let DM = null;
if (existsSync(dmPath)) {
  try {
    await import(pathToFileURL(dmPath).href);
    DM = globalThis.NotebookEditor.DocModel || null;
    if (!DM || !DM.DocText || !DM.parseDocumentStructure || !DM.tokenizeInline) DM = null;
  } catch {
    DM = null;
  }
}

test('integration with DocModel (skipped when doc-model.js is absent)', { skip: !DM }, () => {
  const md = [
    '# Heading',
    '- **bold** and [Chat](conversation://916f1bed)',
    '  1. item $E=mc^2$ end',
    '- [x] done \\$5',
    '',
    '$$',
    'a^2+b^2',
    '$$',
    '| a | b |',
    '| - | - |',
    '| 1 | 2 |',
    '```js',
    'code()',
    '```',
    'tail',
  ].join('\n');
  const doc = DM.DocText.from(md);
  const structure = DM.parseDocumentStructure(doc);
  const env = setup(md, { doc, structure, tokenizeInline: DM.tokenizeInline });
  for (const sel of [{ anchor: doc.length, head: doc.length }, { anchor: 0, head: doc.length }, { anchor: 15, head: 15 }]) {
    const lms = env.render(sel);
    assert.equal(env.rootEl.childNodes.length, doc.lineCount);
    for (const lm of lms) assertSegmentsInvariant(lm);
  }
  // fully revealed (selection spans everything): every offset round-trips
  // (interior offsets strictly inside atomic ul/ol/todo .ce-prefix-widget snap to contentFrom)
  env.render({ anchor: 0, head: doc.length });
  for (let p = 0; p <= doc.length; p++) {
    const li = doc.lineAt(p).index;
    const b = structure.blocks[structure.lineToBlock[li]];
    const inAtomicListPrefix =
      b && (b.type === 'ul' || b.type === 'ol' || b.type === 'todo') && p > b.from && p < b.contentFrom;
    const expected = inAtomicListPrefix ? b.contentFrom : p;
    assert.deepEqual(env.roundTrip(p), { anchor: expected, head: expected }, `pos ${p}`);
  }
  // concealed: every line start/end round-trips
  env.render({ anchor: doc.length, head: doc.length });
  for (let li = 0; li < doc.lineCount; li++) {
    const lm = env.lineMaps[li];
    if (lm.collapsed) continue;
    const b = structure.blocks[structure.lineToBlock[li]];
    const startPos = ['h1', 'h2', 'h3', 'h4', 'quote'].includes(b.type) ? b.contentFrom : lm.lineFrom;
    assert.deepEqual(env.roundTrip(startPos), { anchor: startPos, head: startPos }, `line ${li} start`);
    if (b.type !== 'math' && b.type !== 'table') assert.deepEqual(env.roundTrip(lm.lineTo), { anchor: lm.lineTo, head: lm.lineTo }, `line ${li} end`);
  }
  assert.deepEqual(env.roundTrip(0, doc.length), { anchor: 0, head: doc.length });
  // concealed leaf-Text non-collapsed drags with real DocModel tokens/structure
  const h0 = env.lineMaps[0].segments[0].node;
  const chat0 = byTag(env.lineMaps[1].el, 'a')[0].firstChild;
  const mathW = env.lineMaps[2].segments.find((s) => s.kind === 'widget' && s.widget === 'math');
  assert.deepEqual(env.fromDom(h0, 0, chat0, 4), { anchor: 0, head: env.lineMaps[1].lineTo });
  assert.deepEqual(env.fromDom(chat0, 4, h0, 0), { anchor: env.lineMaps[1].lineTo, head: 0 });
  assert.deepEqual(env.fromDom(h0, 0, mathW.node.firstChild, 1), { anchor: 0, head: mathW.rawTo });
  assert.deepEqual(env.fromDom(mathW.node.firstChild, 1, h0, 0), { anchor: mathW.rawTo, head: 0 });

  const mdNested = '*a **b***\ncaret';
  const docNested = DM.DocText.from(mdNested);
  const envNested = setup(mdNested, { doc: docNested, structure: DM.parseDocumentStructure(docNested), tokenizeInline: DM.tokenizeInline });
  const lmsNested = envNested.render({ anchor: docNested.length, head: docNested.length });
  const emStart = byTag(lmsNested[0].el, 'em')[0].firstChild; // Text("a ")
  const strongInner = byTag(byTag(lmsNested[0].el, 'em')[0], 'strong')[0].firstChild; // Text("b")
  assert.deepEqual(envNested.fromDom(emStart, 0, strongInner, 1), { anchor: 0, head: 9 });
  assert.deepEqual(envNested.fromDom(strongInner, 1, emStart, 0), { anchor: 9, head: 0 });
});
