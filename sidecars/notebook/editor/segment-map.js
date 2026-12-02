/*
 * Notebook editor — Module 2: Bidirectional Offset SegmentMap &
 * Obsidian-style Token/Block Reveal DOM Renderer.
 *
 * Plain browser-safe IIFE (no ES module syntax). Exposes
 *   globalThis.NotebookEditor.SegmentMap
 * and module.exports in CommonJS / Node.
 */

/**
 * @typedef {Object} TextSegment
 * @property {'text'} kind      - Editable raw text leaf node
 * @property {Text} node        - Backing DOM `Text` node
 * @property {number} nodeStart - Start code-unit offset inside `node`
 * @property {number} nodeEnd   - End code-unit offset inside `node`
 * @property {number} rawFrom   - Absolute start offset in `DocText`
 * @property {number} rawEnd    - Absolute end offset in `DocText`
 * @property {string} text      - Slice text content
 *
 * @typedef {Object} WidgetSegment
 * @property {'widget'} kind    - Concealed atomic widget (`contenteditable="false"`)
 * @property {Element} node     - Backing widget DOM element
 * @property {number} rawFrom   - Covered start offset in `DocText`
 * @property {number} rawTo     - Covered end offset in `DocText`
 * @property {string} widget    - Widget kind (`'prefix'|'math'|'hr'|'table'|...`)
 *
 * @typedef {Object} GuardSegment
 * @property {'guard'} kind           - Zero-width space (`\u200B`) caret landing pad next to widgets
 * @property {Text} node              - Backing `\u200B` `Text` node
 * @property {number} nodeStart       - Always `0`
 * @property {number} nodeEnd         - Always `1`
 * @property {number} rawPos          - Document offset represented by this caret guard
 * @property {'before'|'after'} side  - Side relative to the adjacent widget
 *
 * @typedef {Object} EmptySegment
 * @property {'empty'} kind     - Placeholder `<br data-ce-empty="1">` on empty editable lines
 * @property {Element} node     - Backing `<br>` element
 * @property {number} rawPos    - Line start document offset
 *
 * @typedef {TextSegment | WidgetSegment | GuardSegment | EmptySegment} LineSegment
 *
 * @typedef {Object} LineSegmentMap
 * @property {number} lineIdx         - 0-based line index in `DocText`
 * @property {number} blockIdx        - Owning block index in `DocumentStructure`
 * @property {number} lineFrom        - Line start document offset
 * @property {number} lineTo          - Line end document offset
 * @property {string} revealSig       - Deterministic memo key for incremental DOM diffing
 * @property {HTMLElement} el         - Rendered `.ce-line` DOM element
 * @property {LineSegment[]} segments - Ordered DOM-to-offset segment descriptors
 * @property {string} blockType       - Block kind (`'p'|'h1'|'ul'|'math'|...`)
 * @property {boolean} collapsed      - True on non-first lines of collapsed math/table blocks
 */
(function () {
  'use strict';

  const root = typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this;
  root.NotebookEditor = root.NotebookEditor || {};

  const ZWSP = '\u200B';
  const ZWSP_RE = /\u200B/g;
  const UL_MARKERS = ['•', '◦', '▪'];
  const LIST_TYPES = { ul: 1, ol: 1, todo: 1 };
  const INLINE_TYPES = { p: 1, h1: 1, h2: 1, h3: 1, h4: 1, quote: 1, ul: 1, ol: 1, todo: 1 };
  const TEXT_NODE = 3;
  const ELEMENT_NODE = 1;

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function getDocModel() {
    return (root.NotebookEditor && root.NotebookEditor.DocModel) || null;
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function docLength(doc) {
    if (!doc) return 0;
    if (typeof doc.length === 'number') return doc.length;
    return String(doc.text || '').length;
  }

  function docSlice(doc, from, to) {
    if (!doc) return '';
    if (typeof doc.slice === 'function') return doc.slice(from, to);
    return String(doc.text || doc).slice(from, to);
  }

  function docLine(doc, idx) {
    if (typeof doc.line === 'function') return doc.line(idx);
    throw new Error('SegmentMap: doc.line(lineIdx) is required');
  }

  function docLineCount(doc) {
    if (typeof doc.lineCount === 'number') return doc.lineCount;
    return String(doc.text || '').split('\n').length;
  }

  function docLineIndexAt(doc, pos) {
    if (typeof doc.lineAt === 'function') return doc.lineAt(pos).index;
    const n = docLineCount(doc);
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (docLine(doc, mid).from <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  function hashStr(str) {
    let h = 5381;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    }
    return (h >>> 0).toString(36) + ':' + s.length;
  }

  function getBlockForLine(structure, lineIdx) {
    if (!structure || !structure.blocks) return null;
    const bi = structure.lineToBlock ? structure.lineToBlock[lineIdx] : undefined;
    if (typeof bi === 'number' && structure.blocks[bi]) return structure.blocks[bi];
    for (const b of structure.blocks) {
      if (lineIdx >= b.startLine && lineIdx <= b.endLine) return b;
    }
    return null;
  }

  function fallbackBlock(doc, lineIdx) {
    const ln = docLine(doc, lineIdx);
    return {
      index: lineIdx,
      type: 'p',
      startLine: lineIdx,
      endLine: lineIdx,
      from: ln.from,
      to: ln.to,
      text: ln.text,
      prefixFrom: ln.from,
      prefixTo: ln.from,
      contentFrom: ln.from,
      contentTo: ln.to,
    };
  }

  function isTextNode(n) {
    return Boolean(n) && n.nodeType === TEXT_NODE;
  }

  function isElement(n) {
    return Boolean(n) && n.nodeType === ELEMENT_NODE;
  }

  function attr(n, name) {
    return isElement(n) && typeof n.getAttribute === 'function' ? n.getAttribute(name) : null;
  }

  function hasClass(n, cls) {
    if (!isElement(n)) return false;
    const c = typeof n.className === 'string' ? n.className : attr(n, 'class') || '';
    return (' ' + c + ' ').indexOf(' ' + cls + ' ') !== -1;
  }

  function isAncestorOrSelf(anc, node) {
    let n = node;
    while (n) {
      if (n === anc) return true;
      n = n.parentNode;
    }
    return false;
  }

  function childIndex(node) {
    const p = node.parentNode;
    if (!p) return 0;
    const kids = p.childNodes;
    for (let i = 0; i < kids.length; i++) if (kids[i] === node) return i;
    return 0;
  }

  function lowerTag(n) {
    return isElement(n) ? String(n.tagName || n.nodeName || '').toLowerCase() : '';
  }

  function countNonZw(str) {
    return String(str || '').replace(ZWSP_RE, '').length;
  }

  // Tokenize memo (shared by computeRevealSignature and renderLineDom).
  const tokenCache = new Map();
  const TOKEN_CACHE_MAX = 600;

  function resolveTokenizer(fn) {
    if (typeof fn === 'function') return fn;
    const dm = getDocModel();
    return dm && typeof dm.tokenizeInline === 'function' ? dm.tokenizeInline : null;
  }

  function tokenizeCached(tokenize, text, base) {
    if (!tokenize) return null;
    const key = base + '\u0000' + text;
    const hit = tokenCache.get(key);
    if (hit && hit.fn === tokenize) return hit.tokens;
    let tokens;
    try {
      tokens = tokenize(text, base) || [];
    } catch {
      tokens = [];
    }
    if (tokenCache.size >= TOKEN_CACHE_MAX) {
      const first = tokenCache.keys().next().value;
      tokenCache.delete(first);
    }
    tokenCache.set(key, { fn: tokenize, tokens });
    return tokens;
  }

  // ---------------------------------------------------------------------------
  // 1. selectionTouchesRange
  // ---------------------------------------------------------------------------

  function selectionTouchesRange(selection, rawFrom, rawTo, inclusive = true) {
    if (!selection) return false;
    const a = Number(selection.anchor);
    const h = Number(selection.head);
    if (!Number.isFinite(a) || !Number.isFinite(h)) return false;
    if (a === h) {
      const pos = h;
      return inclusive ? pos >= rawFrom && pos <= rawTo : pos > rawFrom && pos < rawTo;
    }
    const from = Math.min(a, h);
    const to = Math.max(a, h);
    return from <= rawTo && to >= rawFrom;
  }

  // ---------------------------------------------------------------------------
  // Line context (shared by signature + renderer)
  // ---------------------------------------------------------------------------

  function lineContext(doc, structure, lineIdx) {
    const ln = docLine(doc, lineIdx);
    const block = getBlockForLine(structure, lineIdx) || fallbackBlock(doc, lineIdx);
    const lineFrom = ln.from;
    const lineTo = ln.to;
    let contentFrom = lineFrom;
    if (INLINE_TYPES[block.type] && block.startLine === block.endLine) {
      if (typeof block.contentFrom === 'number') contentFrom = clamp(block.contentFrom, lineFrom, lineTo);
    }
    return { ln, block, lineFrom, lineTo, contentFrom };
  }

  function isTokenRevealed(tok, ctx) {
    return Boolean(ctx.isComposingLine) || (ctx.hasFocus && selectionTouchesRange(ctx.selection, tok.rawFrom, tok.rawTo));
  }

  function tokenChildren(tok, tokenize, doc, from, to, key) {
    const list = tok[key];
    if (Array.isArray(list)) return list;
    if (to <= from) return [];
    return tokenizeCached(tokenize, docSlice(doc, from, to), from) || [];
  }

  function collectRevealedTokens(tokens, ctx, base, out) {
    if (!Array.isArray(tokens)) return;
    for (const tok of tokens) {
      if (!tok || tok.type === 'text') continue;
      if (isTokenRevealed(tok, ctx)) out.push((tok.rawFrom - base) + '-' + (tok.rawTo - base));
      if (tok.type === 'link') {
        collectRevealedTokens(tokenChildren(tok, ctx.tokenize, ctx.doc, tok.labelFrom, tok.labelTo, 'labelTokens'), ctx, base, out);
      } else if (tok.type === 'bold' || tok.type === 'italic' || tok.type === 'bold_italic' || tok.type === 'strike') {
        collectRevealedTokens(tokenChildren(tok, ctx.tokenize, ctx.doc, tok.innerFrom, tok.innerTo, 'children'), ctx, base, out);
      }
    }
  }

  function blockActive(block, selection, hasFocus) {
    return Boolean(hasFocus) && selectionTouchesRange(selection, block.from, block.to);
  }

  // ---------------------------------------------------------------------------
  // 2. computeRevealSignature
  // ---------------------------------------------------------------------------

  function computeRevealSignature(params) {
    const { doc, structure, lineIdx, selection } = params;
    const isComposingLine = Boolean(params.isComposingLine);
    const hasFocus = params.hasFocus !== false;
    const { block, lineFrom, lineTo, contentFrom } = lineContext(doc, structure, lineIdx);
    const type = block.type;
    const parts = [type];
    if (docLength(doc) === 0 && lineIdx === 0) parts.push('E');

    if (type === 'code') {
      const active = blockActive(block, selection, hasFocus) || isComposingLine;
      const open = (block.openFenceLine ?? block.startLine) === lineIdx;
      const close = block.closeFenceLine != null && block.closeFenceLine >= 0 && block.closeFenceLine === lineIdx;
      parts.push(active ? 'A' : 'a', open ? 'o' : '', close ? 'c' : '', lineIdx === block.startLine ? 'S' : '', lineIdx === block.endLine ? 'Z' : '');
      return parts.join('|');
    }

    if (type === 'math' || type === 'table') {
      const active = blockActive(block, selection, hasFocus) || isComposingLine;
      const rel = lineIdx - block.startLine;
      const span = block.endLine - block.startLine;
      parts.push(active ? 'A' : 'a', 'r' + rel, 'n' + span);
      if (active) {
        if (lineIdx === block.endLine) {
          parts.push('P' + hashStr(type === 'math' ? block.innerText : block.rawText));
        }
      } else if (lineIdx === block.startLine) {
        parts.push('W' + hashStr(type === 'math' ? block.innerText : block.rawText));
      }
      return parts.join('|');
    }

    if (type === 'hr') {
      const rev = isComposingLine || (hasFocus && selectionTouchesRange(selection, lineFrom, lineTo));
      parts.push(rev ? 'R' : 'r');
      return parts.join('|');
    }

    if (LIST_TYPES[type]) {
      parts.push('i' + (block.indent || 0));
      if (type === 'todo') parts.push(block.checked ? 'x' : 'o');
      if (type === 'ol') parts.push('#' + (block.displayNum || block.num || 1));
    }
    if (/^h[1-4]$/.test(type) || type === 'quote') {
      const rev = isComposingLine || (hasFocus && selectionTouchesRange(selection, lineFrom, lineTo));
      parts.push(rev ? 'R' : 'r');
    }

    if (isComposingLine) {
      parts.push('IME');
      return parts.join('|');
    }
    if (!hasFocus || !selectionTouchesRange(selection, lineFrom, lineTo)) {
      parts.push('c');
      return parts.join('|');
    }
    const tokenize = resolveTokenizer(params.tokenizeInline);
    if (!tokenize) {
      parts.push('s' + (selection.anchor - lineFrom) + ',' + (selection.head - lineFrom));
      return parts.join('|');
    }
    const tokens = tokenizeCached(tokenize, docSlice(doc, contentFrom, lineTo), contentFrom);
    const out = [];
    collectRevealedTokens(tokens, { doc, tokenize, selection, hasFocus, isComposingLine }, lineFrom, out);
    parts.push(out.length ? 't' + out.join(',') : 'c');
    return parts.join('|');
  }

  // ---------------------------------------------------------------------------
  // Inline item builder (two-pass: items -> DOM so widget guards can see neighbours)
  // ---------------------------------------------------------------------------

  function linkClassFor(tok) {
    const href = String(tok.href || '');
    const kind = tok.linkKind || (/^conversation:/i.test(href) ? 'conv' : /^file:/i.test(href) ? 'file' : 'external');
    if (kind === 'conv') return { kind, cls: 'md-conv-link' };
    if (kind === 'file') return { kind, cls: 'md-file-link' };
    return { kind: 'external', cls: 'md-ext-link' };
  }

  function i18nText(i18n, key, ...args) {
    const v = i18n ? i18n[key] : undefined;
    if (typeof v === 'function') {
      try {
        return String(v(...args));
      } catch {
        return '';
      }
    }
    return v == null ? '' : String(v);
  }

  function pushText(items, from, to, cls) {
    if (to > from) items.push({ k: 'text', from, to, cls: cls || null });
  }

  function buildInlineItems(tokens, from, to, ctx) {
    const items = [];
    let cursor = from;
    const list = Array.isArray(tokens) ? tokens.slice().sort((a, b) => a.rawFrom - b.rawFrom) : [];
    for (const tok of list) {
      if (!tok || typeof tok.rawFrom !== 'number' || typeof tok.rawTo !== 'number') continue;
      if (tok.rawFrom < cursor || tok.rawTo > to || tok.rawTo < tok.rawFrom) continue;
      pushText(items, cursor, tok.rawFrom);
      buildTokenItems(tok, ctx, items);
      cursor = tok.rawTo;
    }
    pushText(items, cursor, to);
    return items;
  }

  const EMPH_TAGS = { bold: ['strong'], italic: ['em'], bold_italic: ['strong', 'em'], strike: ['del'] };

  function buildTokenItems(tok, ctx, items) {
    const type = tok.type;
    if (type === 'text') {
      pushText(items, tok.rawFrom, tok.rawTo);
      return;
    }
    const reveal = isTokenRevealed(tok, ctx);

    if (EMPH_TAGS[type]) {
      const innerFrom = clamp(tok.innerFrom ?? tok.rawFrom, tok.rawFrom, tok.rawTo);
      const innerTo = clamp(tok.innerTo ?? tok.rawTo, innerFrom, tok.rawTo);
      const kids = buildInlineItems(tokenChildren(tok, ctx.tokenize, ctx.doc, innerFrom, innerTo, 'children'), innerFrom, innerTo, ctx);
      const tags = EMPH_TAGS[type];
      const wrapAttrs = !reveal ? { 'data-raw-from': String(tok.rawFrom), 'data-raw-to': String(tok.rawTo) } : null;
      let inner = kids;
      for (let i = tags.length - 1; i >= 0; i--) {
        inner = [{ k: 'el', tag: tags[i], attrs: i === 0 ? wrapAttrs : null, items: inner }];
      }
      if (reveal) pushText(items, tok.rawFrom, innerFrom, 'ce-syntax');
      items.push(...inner);
      if (reveal) pushText(items, innerTo, tok.rawTo, 'ce-syntax');
      return;
    }

    if (type === 'code_span') {
      const innerFrom = clamp(tok.innerFrom ?? tok.rawFrom + 1, tok.rawFrom, tok.rawTo);
      const innerTo = clamp(tok.innerTo ?? tok.rawTo - 1, innerFrom, tok.rawTo);
      if (reveal) pushText(items, tok.rawFrom, innerFrom, 'ce-syntax');
      const codeAttrs = !reveal ? { 'data-raw-from': String(tok.rawFrom), 'data-raw-to': String(tok.rawTo) } : null;
      const code = { k: 'el', tag: 'code', attrs: codeAttrs, items: [] };
      pushText(code.items, innerFrom, innerTo);
      items.push(code);
      if (reveal) pushText(items, innerTo, tok.rawTo, 'ce-syntax');
      return;
    }

    if (type === 'escaped') {
      if (reveal) {
        pushText(items, tok.rawFrom, tok.rawFrom + 1, 'ce-syntax');
        pushText(items, tok.rawFrom + 1, tok.rawTo);
        return;
      }
      const ch = tok.char != null ? String(tok.char) : docSlice(ctx.doc, tok.rawTo - 1, tok.rawTo);
      const escAttrs = { class: 'ce-escaped', 'data-raw-from': String(tok.rawFrom), 'data-raw-to': String(tok.rawTo) };
      if (tok.rawTo - tok.rawFrom === ch.length + 1 && docSlice(ctx.doc, tok.rawFrom + 1, tok.rawTo) === ch) {
        // 1:1 mapping for the visible char; the backslash is a hidden gap.
        const sp = { k: 'el', tag: 'span', attrs: escAttrs, items: [] };
        pushText(sp.items, tok.rawFrom + 1, tok.rawTo);
        items.push(sp);
      } else {
        items.push({ k: 'el', tag: 'span', attrs: escAttrs, items: [{ k: 'textNL', text: ch, from: tok.rawFrom, to: tok.rawTo }] });
      }
      return;
    }

    if (type === 'link') {
      const labelFrom = clamp(tok.labelFrom ?? tok.rawFrom + 1, tok.rawFrom, tok.rawTo);
      const labelTo = clamp(tok.labelTo ?? labelFrom, labelFrom, tok.rawTo);
      const kids = buildInlineItems(tokenChildren(tok, ctx.tokenize, ctx.doc, labelFrom, labelTo, 'labelTokens'), labelFrom, labelTo, ctx);
      if (reveal) {
        pushText(items, tok.rawFrom, labelFrom, 'ce-syntax');
        items.push({ k: 'el', tag: 'span', attrs: { class: 'ce-link-label' }, items: kids });
        pushText(items, labelTo, tok.rawTo, 'ce-syntax ce-link-url');
        return;
      }
      const href = String(tok.href || '');
      const { kind, cls } = linkClassFor(tok);
      const attrs = { href, class: cls, 'data-raw-from': String(tok.rawFrom), 'data-raw-to': String(tok.rawTo) };
      if (kind === 'conv') {
        const m = href.match(/^conversation:\/\/([A-Za-z0-9_-]+)/i);
        const convId = m ? m[1] : '';
        attrs['data-conv-id'] = convId;
        const tip = i18nText(ctx.i18n, 'convLinkTitle', convId.slice(0, 8));
        if (tip) attrs.title = tip;
      } else if (kind === 'file') {
        attrs['data-file-uri'] = href;
        const tip = i18nText(ctx.i18n, 'fileLinkTitle');
        if (tip) attrs.title = tip;
      } else {
        attrs.target = '_blank';
        attrs.rel = 'noopener noreferrer';
      }
      items.push({ k: 'el', tag: 'a', attrs, items: kids });
      return;
    }

    if (type === 'math_inline') {
      const innerFrom = clamp(tok.innerFrom ?? tok.rawFrom + 1, tok.rawFrom, tok.rawTo);
      const innerTo = clamp(tok.innerTo ?? tok.rawTo - 1, innerFrom, tok.rawTo);
      if (reveal) {
        pushText(items, tok.rawFrom, innerFrom, 'ce-syntax');
        const src = { k: 'el', tag: 'span', attrs: { class: 'ce-math-src' }, items: [] };
        pushText(src.items, innerFrom, innerTo);
        items.push(src);
        pushText(items, innerTo, tok.rawTo, 'ce-syntax');
        return;
      }
      const tex = tok.tex != null ? String(tok.tex) : docSlice(ctx.doc, innerFrom, innerTo);
      items.push({
        k: 'widget',
        from: tok.rawFrom,
        to: tok.rawTo,
        build: (docObj) => {
          const w = docObj.createElement('span');
          w.className = 'ce-math-widget' + (tok.displayMode ? ' math-inline-display' : '');
          w.setAttribute('contenteditable', 'false');
          w.setAttribute('data-ce-widget', 'math');
          w.setAttribute('data-raw-from', String(tok.rawFrom));
          w.setAttribute('data-raw-to', String(tok.rawTo));
          fillHtml(w, ctx.renderKatexHtml ? safeCall(ctx.renderKatexHtml, tex, Boolean(tok.displayMode), ctx.macros) : '', docSlice(ctx.doc, tok.rawFrom, tok.rawTo));
          return w;
        },
        widget: 'math',
      });
      return;
    }

    // Unknown token type: raw 1:1 text.
    pushText(items, tok.rawFrom, tok.rawTo);
  }

  function safeCall(fn, ...args) {
    try {
      const v = fn(...args);
      return v == null ? '' : String(v);
    } catch {
      return '';
    }
  }

  function fillHtml(el, html, fallbackText) {
    if (html) el.innerHTML = html;
    else if (fallbackText) el.textContent = fallbackText;
  }

  // Emits items into `container`, pushing segments in DOM order.
  function emitItems(container, items, rc, edgeBefore) {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.k === 'text') {
        const str = docSlice(rc.doc, it.from, it.to);
        if (!str) continue;
        const tn = rc.docObj.createTextNode(str);
        if (it.cls) {
          const span = rc.docObj.createElement('span');
          span.className = it.cls;
          span.appendChild(tn);
          container.appendChild(span);
        } else {
          container.appendChild(tn);
        }
        rc.segments.push({ kind: 'text', node: tn, nodeStart: 0, nodeEnd: str.length, rawFrom: it.from, rawEnd: it.to, text: str });
      } else if (it.k === 'textNL') {
        const tn = rc.docObj.createTextNode(it.text);
        container.appendChild(tn);
        rc.segments.push({ kind: 'text', node: tn, nodeStart: 0, nodeEnd: it.text.length, rawFrom: it.from, rawEnd: it.to, text: it.text, nonLinear: true });
      } else if (it.k === 'el') {
        const el = rc.docObj.createElement(it.tag);
        if (it.attrs) {
          for (const key of Object.keys(it.attrs)) {
            if (key === 'class') el.className = it.attrs[key];
            else el.setAttribute(key, it.attrs[key]);
          }
        }
        container.appendChild(el);
        emitItems(el, it.items, rc, true);
      } else if (it.k === 'widget') {
        const prev = i > 0 ? items[i - 1] : null;
        const next = i + 1 < items.length ? items[i + 1] : null;
        if (!prev && edgeBefore) appendGuard(container, it.from, 'before', rc);
        const w = it.build(rc.docObj);
        container.appendChild(w);
        rc.segments.push({ kind: 'widget', node: w, rawFrom: it.from, rawTo: it.to, widget: it.widget });
        if (!next || next.k === 'widget') appendGuard(container, it.to, 'after', rc);
      }
    }
  }

  function appendGuard(container, rawPos, side, rc) {
    const g = rc.docObj.createTextNode(ZWSP);
    container.appendChild(g);
    rc.segments.push({ kind: 'guard', node: g, nodeStart: 0, nodeEnd: 1, rawPos, side });
  }

  function appendEmpty(container, rawPos, rc) {
    const br = rc.docObj.createElement('br');
    br.setAttribute('data-ce-empty', '1');
    container.appendChild(br);
    rc.segments.push({ kind: 'empty', node: br, rawPos });
  }

  function appendRawText(container, from, to, rc, cls) {
    emitItems(container, to > from ? [{ k: 'text', from, to, cls: cls || null }] : [], rc, true);
  }

  function hasEditableSegment(segments) {
    for (const s of segments) {
      if (s.kind === 'text' || s.kind === 'guard' || s.kind === 'empty') return true;
      if (s.kind === 'widget' && s.widget !== 'prefix') return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // 3. renderLineDom
  // ---------------------------------------------------------------------------

  function renderLineDom(params) {
    const { doc, structure, lineIdx, selection } = params;
    const isComposingLine = Boolean(params.isComposingLine);
    const hasFocus = params.hasFocus !== false;
    const i18n = params.i18n || {};
    const docObj = params.docObj || (typeof document !== 'undefined' ? document : null);
    if (!docObj) throw new Error('SegmentMap.renderLineDom: docObj is required outside the browser');
    const tokenize = resolveTokenizer(params.tokenizeInline);
    const { block, lineFrom, lineTo, contentFrom } = lineContext(doc, structure, lineIdx);
    const type = block.type;

    const el = docObj.createElement('div');
    el.setAttribute('data-line', String(lineIdx));
    el.setAttribute('data-block-idx', String(block.index));
    const classes = ['ce-line'];
    const segments = [];
    const rc = { doc, docObj, segments };
    const ctx = {
      doc,
      selection,
      hasFocus,
      isComposingLine,
      tokenize,
      macros: params.macros,
      renderKatexHtml: params.renderKatexHtml,
      renderTableHtml: params.renderTableHtml,
      i18n,
    };
    const lineMap = {
      lineIdx,
      blockIdx: block.index,
      lineFrom,
      lineTo,
      revealSig: computeRevealSignature({ doc, structure, lineIdx, selection, isComposingLine, hasFocus, tokenizeInline: tokenize }),
      el,
      segments,
      blockType: type,
      collapsed: false,
    };
    const lineTouched = isComposingLine || (hasFocus && selectionTouchesRange(selection, lineFrom, lineTo));

    if (type === 'code') {
      const active = isComposingLine || blockActive(block, selection, hasFocus);
      classes.push('ce-line-code');
      const isOpen = (block.openFenceLine ?? block.startLine) === lineIdx;
      const isClose = block.closeFenceLine != null && block.closeFenceLine >= 0 && block.closeFenceLine === lineIdx;
      if (isOpen || isClose) classes.push('ce-line-code-fence');
      if (lineIdx === block.startLine) classes.push('ce-block-start');
      if (lineIdx === block.endLine) classes.push('ce-block-end');
      if (active) classes.push('is-active');
      appendRawText(el, lineFrom, lineTo, rc, isOpen || isClose ? 'ce-syntax' : null);
      if (!hasEditableSegment(segments)) appendEmpty(el, lineFrom, rc);
      if (active && isOpen) {
        const hint = docObj.createElement('span');
        hint.className = 'ce-code-hint';
        hint.setAttribute('contenteditable', 'false');
        hint.textContent = i18nText(i18n, 'codeLeaveHint') || (block.lang ? String(block.lang) : 'code');
        el.appendChild(hint);
      }
    } else if (type === 'math' || type === 'table') {
      const active = isComposingLine || blockActive(block, selection, hasFocus);
      if (active) {
        classes.push(type === 'math' ? 'ce-line-math' : 'ce-line-table', 'is-active');
        if (lineIdx === block.startLine) classes.push('ce-block-start');
        if (lineIdx === block.endLine) classes.push('ce-block-end');
        appendRawText(el, lineFrom, lineTo, rc, null);
        if (!hasEditableSegment(segments)) appendEmpty(el, lineFrom, rc);
        if (lineIdx === block.endLine) {
          const pv = docObj.createElement('div');
          pv.className = type === 'math' ? 'math-live-preview' : 'table-live-preview';
          pv.setAttribute('contenteditable', 'false');
          pv.setAttribute('data-ce-widget', 'preview');
          if (type === 'math') {
            const tex = String(block.innerText || '');
            const html = tex.trim() && params.renderKatexHtml ? safeCall(params.renderKatexHtml, tex, true, params.macros) : '';
            if (html) pv.innerHTML = html;
            else {
              const ph = docObj.createElement('span');
              ph.className = 'block-placeholder';
              ph.textContent = tex.trim() ? tex : i18nText(i18n, 'mathPreviewEmpty');
              pv.appendChild(ph);
            }
          } else {
            const html = params.renderTableHtml ? safeCall(params.renderTableHtml, block.rawText || '', params.macros) : '';
            fillHtml(pv, html, String(block.rawText || ''));
          }
          el.appendChild(pv);
        }
      } else if (lineIdx === block.startLine) {
        classes.push(type === 'math' ? 'ce-line-math-view' : 'ce-line-table-view');
        const w = docObj.createElement('div');
        if (type === 'math') {
          w.className = 'math-block-view ce-block-widget';
          w.setAttribute('data-ce-widget', 'math-block');
        } else {
          w.className = 'ce-table-widget ce-block-widget';
          w.setAttribute('data-ce-widget', 'table-block');
        }
        w.setAttribute('contenteditable', 'false');
        w.setAttribute('data-raw-from', String(block.from));
        w.setAttribute('data-raw-to', String(block.to));
        if (type === 'math') {
          const tex = String(block.innerText || '');
          const html = tex.trim() && params.renderKatexHtml ? safeCall(params.renderKatexHtml, tex, true, params.macros) : '';
          if (html) w.innerHTML = html;
          else {
            const ph = docObj.createElement('span');
            ph.className = 'block-placeholder';
            ph.textContent = tex.trim() ? tex : i18nText(i18n, 'mathPreviewEmpty');
            w.appendChild(ph);
          }
        } else {
          const html = params.renderTableHtml ? safeCall(params.renderTableHtml, block.rawText || '', params.macros) : '';
          fillHtml(w, html, String(block.rawText || ''));
        }
        el.appendChild(w);
        segments.push({ kind: 'widget', node: w, rawFrom: block.from, rawTo: block.to, widget: type === 'math' ? 'math-block' : 'table-block' });
      } else {
        // Collapsed continuation line of a concealed multi-line block.
        classes.length = 0;
        classes.push('ce-line', 'ce-line-collapsed');
        el.setAttribute('data-raw-from', String(block.from));
        el.setAttribute('data-raw-to', String(block.to));
        lineMap.collapsed = true;
        lineMap.collapsedStartLine = block.startLine;
        lineMap.collapsedFrom = block.from;
        lineMap.collapsedTo = block.to;
        lineMap.blockFrom = block.from;
        lineMap.blockTo = block.to;
      }
    } else if (type === 'hr') {
      classes.push('ce-line-hr');
      if (lineTouched) {
        classes.push('is-revealed');
        appendRawText(el, lineFrom, lineTo, rc, 'ce-syntax');
        if (!hasEditableSegment(segments)) appendEmpty(el, lineFrom, rc);
      } else {
        const w = docObj.createElement('div');
        w.className = 'ce-hr-widget';
        w.setAttribute('contenteditable', 'false');
        w.setAttribute('data-ce-widget', 'hr');
        w.setAttribute('data-raw-from', String(lineFrom));
        w.setAttribute('data-raw-to', String(lineTo));
        w.appendChild(docObj.createElement('hr'));
        el.appendChild(w);
        segments.push({ kind: 'widget', node: w, rawFrom: lineFrom, rawTo: lineTo, widget: 'hr' });
        appendGuard(el, lineTo, 'after', rc);
      }
    } else {
      // Inline-bearing single-line blocks: p, h1..h4, quote, ul, ol, todo.
      let leadingEdge = true;
      if (/^h[1-4]$/.test(type)) {
        classes.push('ce-line-' + type);
        if (lineTouched && contentFrom > lineFrom) {
          appendRawText(el, lineFrom, contentFrom, rc, 'ce-syntax');
          leadingEdge = false;
        }
      } else if (type === 'quote') {
        classes.push('ce-line-quote');
        if (lineTouched && contentFrom > lineFrom) {
          appendRawText(el, lineFrom, contentFrom, rc, 'ce-syntax');
          leadingEdge = false;
        }
      } else if (LIST_TYPES[type]) {
        classes.push('ce-line-' + type);
        if (type === 'todo' && block.checked) classes.push('is-checked');
        const indent = block.indent || 0;
        if (el.style && typeof el.style.setProperty === 'function') el.style.setProperty('--list-indent', String(indent));
        el.setAttribute('data-indent', String(indent));
        const pw = docObj.createElement('span');
        pw.className = 'ce-prefix-widget';
        pw.setAttribute('contenteditable', 'false');
        pw.setAttribute('data-ce-widget', 'prefix');
        pw.setAttribute('data-raw-from', String(lineFrom));
        pw.setAttribute('data-raw-to', String(contentFrom));
        if (type === 'todo') {
          const cb = docObj.createElement('input');
          cb.setAttribute('type', 'checkbox');
          cb.className = 'block-checkbox';
          cb.setAttribute('data-todo-line', String(lineIdx));
          cb.setAttribute('tabindex', '-1');
          if (block.checked) cb.setAttribute('checked', '');
          cb.checked = Boolean(block.checked);
          pw.appendChild(cb);
        } else {
          const mk = docObj.createElement('span');
          if (type === 'ul') {
            mk.className = 'block-marker ul-lvl-' + (indent % 3);
            mk.textContent = UL_MARKERS[indent % 3];
          } else {
            mk.className = 'block-marker';
            mk.setAttribute('data-prefix', '1');
            mk.textContent = (block.displayNum || block.num || 1) + '.';
          }
          pw.appendChild(mk);
        }
        el.appendChild(pw);
        segments.push({ kind: 'widget', node: pw, rawFrom: lineFrom, rawTo: contentFrom, widget: 'prefix' });
      } else {
        classes.push('ce-line-p');
      }

      if (lineTo > contentFrom) {
        const tokens = tokenize ? tokenizeCached(tokenize, docSlice(doc, contentFrom, lineTo), contentFrom) : null;
        const items = buildInlineItems(tokens || [], contentFrom, lineTo, ctx);
        emitItems(el, items, rc, leadingEdge);
      }
      if (!hasEditableSegment(segments)) appendEmpty(el, contentFrom, rc);
    }

    if (docLength(doc) === 0 && lineIdx === 0) {
      el.setAttribute('data-placeholder', i18nText(i18n, 'phFirstLine'));
      classes.push('is-empty-doc');
    }
    if (isComposingLine) classes.push('is-composing');
    el.className = classes.join(' ');
    segIndexCache.delete(lineMap);
    return lineMap;
  }

  // ---------------------------------------------------------------------------
  // Offset lookup helpers
  // ---------------------------------------------------------------------------

  const segIndexCache = new WeakMap();

  function segIndex(lineMap) {
    let m = segIndexCache.get(lineMap);
    if (m && m.size === lineMap.segments.length) return m;
    m = new Map();
    for (const s of lineMap.segments) m.set(s.node, s);
    segIndexCache.set(lineMap, m);
    return m;
  }

  function segStart(s) {
    return s.kind === 'text' ? s.rawFrom : s.kind === 'widget' ? s.rawFrom : s.rawPos;
  }

  function segEnd(s) {
    return s.kind === 'text' ? s.rawEnd : s.kind === 'widget' ? s.rawTo : s.rawPos;
  }

  function textOffsetToRaw(s, offset) {
    const len = s.nodeEnd - s.nodeStart;
    const o = clamp(Number(offset) || 0, s.nodeStart, s.nodeEnd) - s.nodeStart;
    if (!s.nonLinear && s.rawEnd - s.rawFrom === len) return s.rawFrom + o;
    if (o <= 0) return s.rawFrom;
    if (o >= len) return s.rawEnd;
    return Math.min(s.rawFrom + o, s.rawEnd);
  }

  function rawToTextOffset(s, pos) {
    const len = s.nodeEnd - s.nodeStart;
    if (!s.nonLinear && s.rawEnd - s.rawFrom === len) return s.nodeStart + clamp(pos - s.rawFrom, 0, len);
    if (pos <= s.rawFrom) return s.nodeStart;
    if (pos >= s.rawEnd) return s.nodeEnd;
    return s.nodeStart + clamp(pos - s.rawFrom, 0, len);
  }

  function findLineElement(rootEl, node) {
    let n = node;
    while (n && n.parentNode && n.parentNode !== rootEl) n = n.parentNode;
    return n && n.parentNode === rootEl ? n : null;
  }

  function lineMapForEl(lineMaps, lineEl) {
    if (!lineEl || !lineMaps) return null;
    const idx = Number(attr(lineEl, 'data-line'));
    if (Number.isInteger(idx) && lineMaps[idx] && lineMaps[idx].el === lineEl) return lineMaps[idx];
    for (const lm of lineMaps) if (lm && lm.el === lineEl) return lm;
    return null;
  }

  function isIgnorableElement(n) {
    if (!isElement(n)) return false;
    const w = attr(n, 'data-ce-widget');
    if (w === 'preview') return true;
    if (hasClass(n, 'ce-code-hint')) return true;
    return false;
  }

  function rawSpanOfEl(n) {
    if (!isElement(n)) return null;
    const rf = attr(n, 'data-raw-from');
    const rt = attr(n, 'data-raw-to');
    if (rf == null || rf === '' || rt == null || rt === '') return null;
    const from = Number(rf);
    const to = Number(rt);
    return Number.isFinite(from) && Number.isFinite(to) ? { from, to } : null;
  }

  function collapsedRange(lm) {
    const sp = rawSpanOfEl(lm.el);
    if (sp) return { lo: sp.from, hi: sp.to };
    const lo = typeof lm.blockFrom === 'number' ? lm.blockFrom : lm.collapsedFrom;
    const hi = typeof lm.blockTo === 'number' ? lm.blockTo : lm.collapsedTo;
    return { lo, hi };
  }

  // Resolve a DOM point within a rendered line into { lo, hi } raw offsets.
  function resolvePointInLine(lm, target, offset) {
    if (lm.collapsed) return collapsedRange(lm);
    const idx = segIndex(lm);
    const direct = idx.get(target);
    if (direct) {
      if (direct.kind === 'text') {
        const v = textOffsetToRaw(direct, offset);
        return { lo: v, hi: v };
      }
      if (direct.kind === 'guard' || direct.kind === 'empty') {
        return { lo: direct.rawPos, hi: direct.rawPos };
      }
      if (direct.kind === 'widget') return { lo: direct.rawFrom, hi: direct.rawTo };
    }
    // Inside an atomic widget?
    for (let n = target; n && n !== lm.el; n = n.parentNode) {
      const s = idx.get(n);
      if (s && s.kind === 'widget') return { lo: s.rawFrom, hi: s.rawTo };
    }

    let prevEnd = null;
    let pending = false;
    let result = null;
    let done = false;

    const finishPending = () => {
      if (prevEnd !== null) {
        result = prevEnd;
        done = true;
      } else pending = true;
    };

    const visit = (n) => {
      if (done) return;
      const s = idx.get(n);
      if (s) {
        if (pending) {
          result = segStart(s);
          done = true;
          return;
        }
        prevEnd = segEnd(s);
        return;
      }
      if (isTextNode(n)) {
        if (n === target) {
          const base = prevEnd !== null ? prevEnd : lm.lineFrom;
          const add = countNonZw(String(n.data || '').slice(0, Math.max(0, Number(offset) || 0)));
          result = clamp(base + add, lm.lineFrom, Math.max(lm.lineTo, base));
          done = true;
        }
        return;
      }
      if (!isElement(n)) return;
      if (n !== lm.el && isIgnorableElement(n)) {
        if (isAncestorOrSelf(n, target)) finishPending();
        return;
      }
      const span = n !== lm.el ? rawSpanOfEl(n) : null;
      if (pending && span) {
        result = span.from;
        done = true;
        return;
      }
      const kids = n.childNodes || [];
      for (let i = 0; i < kids.length; i++) {
        if (n === target && i === Number(offset)) {
          finishPending();
          if (done) return;
        }
        visit(kids[i]);
        if (done) return;
      }
      if (n === target && Number(offset) >= kids.length) finishPending();
      if (!done && span) prevEnd = prevEnd === null ? span.to : Math.max(prevEnd, span.to);
    };

    visit(lm.el);
    if (!done) {
      result = prevEnd !== null ? prevEnd : lm.lineFrom;
    }
    return { lo: result, hi: result };
  }

  function resolveDomPoint(rootEl, doc, lineMaps, node, offset) {
    if (!node || !rootEl) return null;
    const len = docLength(doc);
    if (node === rootEl) {
      const kids = rootEl.childNodes || [];
      const o = Number(offset) || 0;
      if (o >= kids.length) return { lo: len, hi: len };
      const lm = lineMapForEl(lineMaps, kids[o]);
      if (!lm) {
        const li = Number(attr(kids[o], 'data-line'));
        if (Number.isInteger(li) && li >= 0 && li < docLineCount(doc)) {
          const p = docLine(doc, li).from;
          return { lo: p, hi: p };
        }
        return { lo: len, hi: len };
      }
      if (lm.collapsed) {
        const cr = collapsedRange(lm);
        return { lo: cr.hi, hi: cr.hi };
      }
      return { lo: lm.lineFrom, hi: lm.lineFrom };
    }
    if (!isAncestorOrSelf(rootEl, node)) return null;
    const lineEl = findLineElement(rootEl, node);
    if (!lineEl) return null;
    const lm = lineMapForEl(lineMaps, lineEl);
    if (!lm) {
      const li = Number(attr(lineEl, 'data-line'));
      if (Number.isInteger(li) && li >= 0 && li < docLineCount(doc)) {
        const ln = docLine(doc, li);
        return { lo: ln.from, hi: ln.from };
      }
      return null;
    }
    const r = resolvePointInLine(lm, node, offset);
    return { lo: clamp(r.lo, 0, len), hi: clamp(r.hi, 0, len) };
  }

  function isConcealedWrapperEl(idx, lmEl, n) {
    if (!isElement(n) || n === lmEl || isIgnorableElement(n)) return false;
    if (attr(n, 'data-ce-widget') != null) return false;
    const s = idx.get(n);
    if (s && s.kind === 'widget') return false;
    return rawSpanOfEl(n) !== null;
  }

  function innerSpanOfWrapper(idx, wrapperEl) {
    let from = Infinity;
    let to = -Infinity;
    const walk = (n) => {
      const s = idx.get(n);
      if (s) {
        const sf = segStart(s);
        const st = segEnd(s);
        if (sf < from) from = sf;
        if (st > to) to = st;
        return;
      }
      if (!isElement(n) || isIgnorableElement(n)) return;
      if (n !== wrapperEl) {
        if (attr(n, 'data-ce-widget') != null) return;
        const sp = rawSpanOfEl(n);
        if (sp) {
          if (sp.from < from) from = sp.from;
          if (sp.to > to) to = sp.to;
          return;
        }
      }
      const kids = n.childNodes || [];
      for (let i = 0; i < kids.length; i++) walk(kids[i]);
    };
    walk(wrapperEl);
    return from <= to ? { from, to } : null;
  }

  function firstLineContentStart(lm) {
    const idx = segIndex(lm);
    let first = Infinity;
    const walk = (n) => {
      const s = idx.get(n);
      if (s) {
        const sf = segStart(s);
        if (sf < first) first = sf;
        return;
      }
      if (!isElement(n)) return;
      if (n !== lm.el) {
        if (isIgnorableElement(n)) return;
        const sp = rawSpanOfEl(n);
        if (sp) {
          if (sp.from < first) first = sp.from;
          return;
        }
      }
      const kids = n.childNodes || [];
      for (let i = 0; i < kids.length; i++) walk(kids[i]);
    };
    walk(lm.el);
    return Number.isFinite(first) ? first : null;
  }

  function snapConcealedEndpoint(rootEl, lineMaps, domNode, p, other) {
    if (!rootEl || !domNode || domNode === rootEl) return p;
    const lineEl = findLineElement(rootEl, domNode);
    const lm = lineMapForEl(lineMaps, lineEl);
    if (!lm || lm.collapsed) return p;
    const idx = segIndex(lm);
    let cur = p;
    for (let n = domNode; n && n !== lm.el; n = n.parentNode) {
      if (!isConcealedWrapperEl(idx, lm.el, n)) continue;
      const raw = rawSpanOfEl(n);
      const inner = raw ? innerSpanOfWrapper(idx, n) : null;
      if (!raw || !inner) continue;
      if (cur === inner.from && (other >= inner.to || other <= raw.from)) {
        cur = raw.from;
      } else if (cur === inner.to && (other <= inner.from || other >= raw.to)) {
        cur = raw.to;
      }
    }
    const firstStart = firstLineContentStart(lm);
    if (
      firstStart !== null &&
      firstStart > lm.lineFrom &&
      cur === firstStart &&
      (other >= lm.lineTo || other < lm.lineFrom)
    ) {
      cur = lm.lineFrom;
    }
    return cur;
  }

  // ---------------------------------------------------------------------------
  // 4. domSelectionToDocRange
  // ---------------------------------------------------------------------------

  function domSelectionToDocRange(rootEl, doc, lineMaps, domSel) {
    if (!domSel || !domSel.anchorNode || !domSel.focusNode) return null;
    const a = resolveDomPoint(rootEl, doc, lineMaps, domSel.anchorNode, domSel.anchorOffset);
    const h = resolveDomPoint(rootEl, doc, lineMaps, domSel.focusNode, domSel.focusOffset);
    if (!a || !h) return null;
    const sameNode = domSel.anchorNode === domSel.focusNode && domSel.anchorOffset === domSel.focusOffset;
    if (sameNode) return { anchor: a.hi, head: a.hi };
    let anchor;
    let head;
    if (a.lo === h.lo && a.hi === h.hi) {
      if (a.lo === a.hi) return { anchor: a.hi, head: a.hi };
      // Non-collapsed selection inside a single atomic widget: select the whole widget.
      anchor = a.lo;
      head = a.hi;
    } else if (a.lo <= h.lo && a.hi <= h.hi) {
      anchor = a.lo;
      head = h.hi;
    } else {
      anchor = a.hi;
      head = h.lo;
    }
    const len = docLength(doc);
    for (let pass = 0; pass < 4 && anchor !== head; pass++) {
      const nextAnchor = clamp(snapConcealedEndpoint(rootEl, lineMaps, domSel.anchorNode, anchor, head), 0, len);
      const nextHead = clamp(snapConcealedEndpoint(rootEl, lineMaps, domSel.focusNode, head, anchor), 0, len);
      if (nextAnchor === anchor && nextHead === head) break;
      anchor = nextAnchor;
      head = nextHead;
    }
    return { anchor, head };
  }

  // ---------------------------------------------------------------------------
  // Raw -> DOM point
  // ---------------------------------------------------------------------------

  function pointBefore(node) {
    return { node: node.parentNode, offset: childIndex(node) };
  }

  function pointAfter(node) {
    return { node: node.parentNode, offset: childIndex(node) + 1 };
  }

  function segStartPoint(s) {
    if (s.kind === 'text') return { node: s.node, offset: s.nodeStart };
    if (s.kind === 'guard') return { node: s.node, offset: 0 };
    return pointBefore(s.node);
  }

  function segEndPoint(s) {
    if (s.kind === 'text') return { node: s.node, offset: s.nodeEnd };
    if (s.kind === 'guard') return { node: s.node, offset: 1 };
    if (s.kind === 'empty') return pointBefore(s.node);
    return pointAfter(s.node);
  }

  function firstSegStartInside(idx, el) {
    const s = idx.get(el);
    if (s) return segStart(s);
    if (!isElement(el)) return null;
    const kids = el.childNodes || [];
    for (let i = 0; i < kids.length; i++) {
      const v = firstSegStartInside(idx, kids[i]);
      if (v !== null) return v;
    }
    return null;
  }

  function findConcealedWrapperPoint(lm, pos) {
    const idx = segIndex(lm);
    let best = null;
    let bestSpan = null;
    const walk = (n) => {
      if (!isElement(n)) return;
      if (n !== lm.el) {
        if (isIgnorableElement(n)) return;
        const s = idx.get(n);
        if (s && s.kind === 'widget') return;
        const sp = rawSpanOfEl(n);
        if (sp && pos >= sp.from && pos <= sp.to) {
          best = n;
          bestSpan = sp;
        }
      }
      const kids = n.childNodes || [];
      for (let i = 0; i < kids.length; i++) walk(kids[i]);
    };
    walk(lm.el);
    if (!best || !bestSpan) return null;
    if (pos === bestSpan.from) return pointBefore(best);
    if (pos === bestSpan.to) return pointAfter(best);
    const innerStart = firstSegStartInside(idx, best);
    if (innerStart !== null && pos < innerStart) return pointBefore(best);
    return pointAfter(best);
  }

  function rawToDomPointInLine(lm, pos) {
    const segs = lm.segments;
    for (const s of segs) {
      if (s.kind === 'text' && pos >= s.rawFrom && pos <= s.rawEnd) {
        return { node: s.node, offset: rawToTextOffset(s, pos) };
      }
    }
    for (const s of segs) {
      if (s.kind === 'guard' && s.rawPos === pos) return { node: s.node, offset: s.side === 'after' ? 1 : 0 };
    }
    for (const s of segs) {
      if (s.kind === 'widget' && pos >= s.rawFrom && pos <= s.rawTo) {
        return pos === s.rawFrom ? pointBefore(s.node) : pointAfter(s.node);
      }
    }
    for (const s of segs) {
      if (s.kind === 'empty' && s.rawPos === pos) return pointBefore(s.node);
    }
    const wrapped = findConcealedWrapperPoint(lm, pos);
    if (wrapped) return wrapped;
    for (const s of segs) {
      if (segStart(s) > pos) return segStartPoint(s);
    }
    if (segs.length) return segEndPoint(segs[segs.length - 1]);
    return { node: lm.el, offset: 0 };
  }

  function rawToDomPoint(rootEl, doc, lineMaps, pos) {
    if (!lineMaps || !lineMaps.length) return rootEl ? { node: rootEl, offset: 0 } : null;
    const p = clamp(Number(pos) || 0, 0, docLength(doc));
    let li = clamp(docLineIndexAt(doc, p), 0, lineMaps.length - 1);
    let lm = lineMaps[li];
    if (lm && lm.collapsed) {
      let s = li;
      while (s > 0 && lineMaps[s] && lineMaps[s].collapsed) s--;
      if (lineMaps[s]) lm = lineMaps[s];
    }
    if (!lm) return rootEl ? { node: rootEl, offset: Math.min(li, (rootEl.childNodes || []).length) } : null;
    if (
      rootEl &&
      lm.el &&
      lm.el.parentNode === rootEl &&
      lm.segments.length > 0 &&
      p === lm.lineFrom &&
      p < segStart(lm.segments[0]) &&
      !findConcealedWrapperPoint(lm, p)
    ) {
      return { node: rootEl, offset: childIndex(lm.el) };
    }
    return rawToDomPointInLine(lm, p);
  }

  // ---------------------------------------------------------------------------
  // 5. docRangeToDomSelection
  // ---------------------------------------------------------------------------

  function docRangeToDomSelection(rootEl, doc, lineMaps, range, domSel) {
    if (!rootEl || !range) return false;
    let sel = domSel;
    if (!sel) {
      const od = rootEl.ownerDocument;
      sel = od && typeof od.getSelection === 'function' ? od.getSelection() : typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
    }
    if (!sel) return false;
    const len = docLength(doc);
    const anchor = clamp(Number(range.anchor) || 0, 0, len);
    const head = clamp(range.head == null ? anchor : Number(range.head) || 0, 0, len);
    const cur = sel.rangeCount === 0 && !sel.anchorNode ? null : domSelectionToDocRange(rootEl, doc, lineMaps, sel);
    if (cur && cur.anchor === anchor && cur.head === head) return true;
    const a = rawToDomPoint(rootEl, doc, lineMaps, anchor);
    const h = anchor === head ? a : rawToDomPoint(rootEl, doc, lineMaps, head);
    if (!a || !h || !a.node || !h.node) return false;
    try {
      if (typeof sel.setBaseAndExtent === 'function') {
        sel.setBaseAndExtent(a.node, a.offset, h.node, h.offset);
        return true;
      }
    } catch {
      // fall through to Range fallback
    }
    try {
      const od = rootEl.ownerDocument;
      if (!od || typeof od.createRange !== 'function') return false;
      const r = od.createRange();
      if (anchor <= head) {
        r.setStart(a.node, a.offset);
        r.setEnd(h.node, h.offset);
      } else {
        r.setStart(h.node, h.offset);
        r.setEnd(a.node, a.offset);
      }
      if (typeof sel.removeAllRanges === 'function') sel.removeAllRanges();
      sel.addRange(r);
      if (anchor > head && typeof sel.collapse === 'function' && typeof sel.extend === 'function') {
        sel.collapse(a.node, a.offset);
        sel.extend(h.node, h.offset);
      }
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // 6. Dirty DOM extraction (IME compositionend)
  // ---------------------------------------------------------------------------

  function isSkippedForExtraction(n) {
    if (!isElement(n)) return false;
    const w = attr(n, 'data-ce-widget');
    if (w === 'prefix' || w === 'preview') return true;
    if (hasClass(n, 'ce-code-hint')) return true;
    if (lowerTag(n) === 'br') return true;
    return false;
  }

  /**
   * Plain text of a dirty `.ce-line` (prefix widgets, previews, code hints,
   * <br> placeholders and \u200B guards are ignored). Other atomic widgets
   * carrying data-raw-from/to are substituted with their raw source when
   * `opts.doc` is supplied; otherwise they contribute nothing.
   */
  function extractPlainLineTextFromDirtyDom(lineEl, block, opts = {}) {
    if (!lineEl) return '';
    const doc = opts && opts.doc;
    let out = '';
    const visit = (n) => {
      if (isTextNode(n)) {
        out += String(n.data || '').replace(ZWSP_RE, '');
        return;
      }
      if (!isElement(n)) return;
      if (n !== lineEl && isSkippedForExtraction(n)) return;
      if (n !== lineEl && attr(n, 'contenteditable') === 'false') {
        const f = Number(attr(n, 'data-raw-from'));
        const t = Number(attr(n, 'data-raw-to'));
        if (doc && Number.isFinite(f) && Number.isFinite(t) && t >= f) out += docSlice(doc, f, t);
        return;
      }
      const kids = n.childNodes || [];
      for (let i = 0; i < kids.length; i++) visit(kids[i]);
    };
    visit(lineEl);
    return out;
  }

  /**
   * Reconstructs the full raw text of a dirty line `[lineMap.lineFrom, lineMap.lineTo]`
   * after native (IME) mutation, re-inserting concealed syntax gaps, list prefixes
   * and widget sources from `doc`. Optionally measures a DOM caret point.
   * Returns { text, from, to, caret } where `caret` is an offset into `text` (or -1).
   */
  function extractDirtyLineRaw(lineMap, doc, caretNode = null, caretOffset = 0) {
    const lm = lineMap;
    const el = lm.el;
    if (lm.collapsed) return { text: docSlice(doc, lm.lineFrom, lm.lineTo), from: lm.lineFrom, to: lm.lineTo, caret: -1 };
    const idx = segIndex(lm);
    let out = '';
    let cursor = lm.lineFrom;
    let caret = -1;
    const fillTo = (pos) => {
      if (pos > cursor) {
        out += docSlice(doc, cursor, Math.min(pos, lm.lineTo));
        cursor = pos;
      }
    };
    const visit = (n) => {
      const s = idx.get(n);
      if (n === caretNode && isTextNode(n)) {
        if (s && s.kind === 'text') fillTo(s.rawFrom);
        else if (s && s.kind === 'guard') fillTo(s.rawPos);
        const data = String(n.data || '');
        if (s && s.kind === 'text' && s.nonLinear && data === s.text) {
          caret = out.length + (Number(caretOffset) > 0 ? s.rawEnd - s.rawFrom : 0);
        } else {
          caret = out.length + countNonZw(data.slice(0, Math.max(0, Number(caretOffset) || 0)));
        }
      }
      if (s) {
        if (s.kind === 'text') {
          fillTo(s.rawFrom);
          const data = String(n.data || '');
          if (s.nonLinear && data === s.text) out += docSlice(doc, s.rawFrom, s.rawEnd);
          else out += data.replace(ZWSP_RE, '');
          cursor = Math.max(cursor, s.rawEnd);
          return;
        }
        if (s.kind === 'guard') {
          fillTo(s.rawPos);
          out += String(n.data || '').replace(ZWSP_RE, '');
          return;
        }
        if (s.kind === 'widget') {
          fillTo(s.rawFrom);
          if (n === caretNode && Number(caretOffset) <= 0) caret = out.length;
          const end = Math.min(s.rawTo, lm.lineTo);
          if (end > cursor) {
            out += docSlice(doc, cursor, end);
            cursor = end;
          }
          if (s.rawTo > cursor) cursor = s.rawTo;
          if (n === caretNode && Number(caretOffset) > 0) caret = out.length;
          return;
        }
        if (s.kind === 'empty') {
          fillTo(s.rawPos);
          if (n === caretNode) caret = out.length;
          return;
        }
      }
      if (isTextNode(n)) {
        out += String(n.data || '').replace(ZWSP_RE, '');
        return;
      }
      if (!isElement(n)) return;
      if (n !== el && (isIgnorableElement(n) || lowerTag(n) === 'br')) return;
      const kids = n.childNodes || [];
      for (let i = 0; i < kids.length; i++) {
        if (n === caretNode && i === Number(caretOffset)) caret = out.length;
        visit(kids[i]);
      }
      if (n === caretNode && Number(caretOffset) >= kids.length) caret = out.length;
    };
    visit(el);
    fillTo(lm.lineTo);
    return { text: out, from: lm.lineFrom, to: lm.lineTo, caret };
  }

  // ---------------------------------------------------------------------------
  // Line-map maintenance helpers for incremental diffing
  // ---------------------------------------------------------------------------

  /**
   * Shift all raw offsets of an unchanged rendered line by `delta` (when text
   * before it changed length) and optionally relabel its line/block index.
   * Keeps data-raw-from/to, data-line, data-block-idx, data-todo-line in sync.
   */
  function shiftLineMap(lineMap, delta = 0, next = {}) {
    const lm = lineMap;
    const d = Number(delta) || 0;
    if (d) {
      lm.lineFrom += d;
      lm.lineTo += d;
      if (lm.collapsed) {
        lm.collapsedFrom += d;
        lm.collapsedTo += d;
        if (typeof lm.blockFrom === 'number') lm.blockFrom += d;
        if (typeof lm.blockTo === 'number') lm.blockTo += d;
      }
      for (const s of lm.segments) {
        if (s.kind === 'text') {
          s.rawFrom += d;
          s.rawEnd += d;
        } else if (s.kind === 'widget') {
          s.rawFrom += d;
          s.rawTo += d;
        } else {
          s.rawPos += d;
        }
      }
      const shiftAttrs = (n) => {
        if (!isElement(n)) return;
        const f = attr(n, 'data-raw-from');
        if (f != null && f !== '') n.setAttribute('data-raw-from', String(Number(f) + d));
        const t = attr(n, 'data-raw-to');
        if (t != null && t !== '') n.setAttribute('data-raw-to', String(Number(t) + d));
        const kids = n.childNodes || [];
        for (let i = 0; i < kids.length; i++) shiftAttrs(kids[i]);
      };
      shiftAttrs(lm.el);
    }
    if (typeof next.lineIdx === 'number' && next.lineIdx !== lm.lineIdx) {
      const dl = next.lineIdx - lm.lineIdx;
      lm.lineIdx = next.lineIdx;
      lm.el.setAttribute('data-line', String(next.lineIdx));
      if (lm.collapsed && typeof lm.collapsedStartLine === 'number') lm.collapsedStartLine += dl;
      const relabel = (n) => {
        if (!isElement(n)) return;
        if (attr(n, 'data-todo-line') != null) n.setAttribute('data-todo-line', String(next.lineIdx));
        const kids = n.childNodes || [];
        for (let i = 0; i < kids.length; i++) relabel(kids[i]);
      };
      relabel(lm.el);
    }
    if (typeof next.blockIdx === 'number' && next.blockIdx !== lm.blockIdx) {
      lm.blockIdx = next.blockIdx;
      lm.el.setAttribute('data-block-idx', String(next.blockIdx));
    }
    return lm;
  }

  function findLineMapForNode(rootEl, lineMaps, node) {
    if (!rootEl || !node || !isAncestorOrSelf(rootEl, node) || node === rootEl) return null;
    return lineMapForEl(lineMaps, findLineElement(rootEl, node));
  }

  function domPointToDocOffset(rootEl, doc, lineMaps, node, offset, preferEnd = true) {
    const r = resolveDomPoint(rootEl, doc, lineMaps, node, offset);
    if (!r) return null;
    return preferEnd ? r.hi : r.lo;
  }

  const api = {
    ZWSP,
    UL_MARKERS,
    selectionTouchesRange,
    computeRevealSignature,
    renderLineDom,
    domSelectionToDocRange,
    docRangeToDomSelection,
    extractPlainLineTextFromDirtyDom,
    // Extras for ce-engine
    extractDirtyLineRaw,
    rawToDomPoint,
    domPointToDocOffset,
    findLineMapForNode,
    shiftLineMap,
    _clearTokenCache: () => tokenCache.clear(),
  };

  root.NotebookEditor.SegmentMap = api;
  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = api;
  }
})();
