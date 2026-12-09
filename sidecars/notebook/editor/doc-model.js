/*
 * Notebook Editor — Module 1: DocModel
 * Document state, Markdown block/inline offset parser, editing commands and history engine
 * for the zero-dependency controlled-contenteditable editor.
 *
 * Browser-safe classic-script IIFE (no ES module syntax). Exports are attached to
 * `globalThis.NotebookEditor.DocModel` (and `module.exports` when running under CommonJS).
 */

/**
 * @typedef {'p'|'h1'|'h2'|'h3'|'h4'|'quote'|'ul'|'ol'|'todo'|'hr'|'code'|'math'|'table'} BlockType
 *
 * @typedef {Object} DocSelection
 * @property {number} anchor - Selection anchor offset (0-based UTF-16 index)
 * @property {number} head   - Active caret head offset (0-based UTF-16 index)
 *
 * @typedef {Object} TextChangeSpec
 * @property {number} from      - Start offset in document
 * @property {number} [to]      - End offset in document (defaults to `from`)
 * @property {string} [insert]  - Replacement text (defaults to `""`)
 *
 * @typedef {Object} TransactionSpec
 * @property {TextChangeSpec | TextChangeSpec[]} [changes] - Document edits to apply
 * @property {DocSelection} [selection]                    - Explicit post-edit selection
 * @property {string} [annotation]                         - History / event tag (e.g. `'typing'`)
 * @property {boolean} [recordHistory]                     - Whether to record in undo stack
 *
 * @typedef {Object} DocBlock
 * @property {number} index             - Block index in `DocumentStructure.blocks`
 * @property {BlockType} type           - Markdown block kind
 * @property {number} startLine         - Inclusive 0-based start line
 * @property {number} endLine           - Inclusive 0-based end line
 * @property {number} from              - Start character offset in `DocText`
 * @property {number} to                - End character offset in `DocText`
 * @property {number} [prefixFrom]      - Concealable Markdown marker start offset
 * @property {number} [prefixTo]        - Concealable Markdown marker end offset
 * @property {number} [contentFrom]     - Editable content start offset on single-line blocks
 * @property {number} [contentTo]       - Editable content end offset on single-line blocks
 * @property {number} [indent]          - Nesting level (`0..MAX_LIST_INDENT`) for list blocks
 * @property {boolean} [checked]        - Checkbox state for `'todo'` blocks
 * @property {number} [num]             - Parsed number on `'ol'` blocks
 * @property {number} [displayNum]      - Sequential display number on `'ol'` blocks
 * @property {string} [lang]            - Info string on fenced `'code'` blocks
 * @property {number} [openFenceLine]   - Opening fence line index on `'code'` blocks
 * @property {number} [closeFenceLine]  - Closing fence line index (`-1` if unclosed)
 * @property {string} [innerText]       - Formula body on `'math'` blocks
 * @property {string} [rawText]         - Raw Markdown slice on `'table'` blocks
 *
 * @typedef {Object} DocumentStructure
 * @property {DocBlock[]} blocks        - Ordered block list covering the entire document
 * @property {number[]} lineToBlock     - Maps `lineIdx -> blockIdx`
 *
 * @typedef {'text'|'code_span'|'math_inline'|'escaped'|'link'|'bold'|'italic'|'bold_italic'|'strike'} InlineTokenType
 *
 * @typedef {Object} InlineToken
 * @property {InlineTokenType} type     - Inline syntax token kind
 * @property {number} rawFrom           - Full raw Markdown start offset (including delimiters)
 * @property {number} rawTo             - Full raw Markdown end offset (including delimiters)
 * @property {number} [innerFrom]       - Inner content start offset (excluding delimiters)
 * @property {number} [innerTo]         - Inner content end offset (excluding delimiters)
 * @property {string} [text]            - Plain slice on `'text'` tokens
 * @property {string} [code]            - Code text on `'code_span'` tokens
 * @property {string} [tex]             - LaTeX source on `'math_inline'` tokens
 * @property {boolean} [displayMode]    - Display vs inline math mode on `'math_inline'`
 * @property {string} [char]            - Unescaped character on `'escaped'` tokens
 * @property {string} [href]            - Link destination URL/URI on `'link'` tokens
 * @property {number} [labelFrom]       - Link `[label]` content start offset
 * @property {number} [labelTo]         - Link `[label]` content end offset
 * @property {InlineToken[]} [labelTokens] - Nested inline tokens inside link label
 * @property {InlineToken[]} [children]    - Nested inline tokens inside emphasis spans
 */
(function () {
  'use strict';

  const root =
    typeof globalThis !== 'undefined'
      ? globalThis
      : typeof window !== 'undefined'
        ? window
        : typeof self !== 'undefined'
          ? self
          : {};

  // ---------------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------------

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const toInt = (v, d = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : d;
  };
  const isHighSurrogate = (c) => c >= 0xd800 && c <= 0xdbff;
  const isLowSurrogate = (c) => c >= 0xdc00 && c <= 0xdfff;
  const leadingWsLen = (s) => {
    let i = 0;
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || /\s/.test(s[i]))) i++;
    return i;
  };
  const caret = (p) => ({ anchor: p, head: p });

  function normalizeNewlines(str) {
    return String(str ?? '').replace(/\r\n?/g, '\n');
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ---------------------------------------------------------------------------
  // KaTeX / list / table helpers (ported verbatim from Notebook v1.1.2 app.js)
  // ---------------------------------------------------------------------------

  const MAX_LIST_INDENT = 6;
  const UL_MARKERS = ['•', '◦', '▪'];

  const DEFAULT_KATEX_MACROS = Object.freeze({
    '\\dd': '\\mathop{}\\!\\mathrm{d}',
    '\\dv': '\\frac{\\mathrm{d}#1}{\\mathrm{d}#2}',
    '\\pdv': '\\frac{\\partial #1}{\\partial #2}',
    '\\fdv': '\\frac{\\delta #1}{\\delta #2}',
    '\\grad': '\\boldsymbol{\\nabla}',
    '\\curl': '\\boldsymbol{\\nabla}\\times',
    '\\divergence': '\\boldsymbol{\\nabla}\\cdot',
    '\\laplacian': '\\nabla^2',
    '\\abs': '\\left|#1\\right|',
    '\\norm': '\\left\\|#1\\right\\|',
    '\\eval': '\\left.#1\\right|',
    '\\order': '\\mathcal{O}\\left(#1\\right)',
    '\\ip': '\\left\\langle #1, #2 \\right\\rangle',
    '\\dyad': '\\left|#1\\middle\\rangle\\!\\middle\\langle #2\\right|',
    '\\mel': '\\left\\langle #1\\middle|#2\\middle|#3\\right\\rangle',
    '\\argmax': '\\operatorname*{arg\\,max}',
    '\\argmin': '\\operatorname*{arg\\,min}',
    '\\Tr': '\\operatorname{Tr}',
    '\\tr': '\\operatorname{tr}',
    '\\rank': '\\operatorname{rank}',
    '\\diag': '\\operatorname{diag}',
    '\\Var': '\\operatorname{Var}',
    '\\Cov': '\\operatorname{Cov}',
    '\\E': '\\mathbb{E}',
    '\\Prob': '\\mathbb{P}',
    '\\R': '\\mathbb{R}',
    '\\N': '\\mathbb{N}',
    '\\Z': '\\mathbb{Z}',
    '\\Q': '\\mathbb{Q}',
    '\\C': '\\mathbb{C}',
    '\\transpose': '^{\\mathsf{T}}',
  });

  const MACRO_DEF_RE =
    /\\(?:gdef|xdef|def|newcommand|renewcommand|providecommand|DeclareMathOperator)\b/;

  function createNoteMacros() {
    return { ...DEFAULT_KATEX_MACROS };
  }

  function isListBlock(b) {
    return Boolean(b && (b.type === 'ul' || b.type === 'ol' || b.type === 'todo'));
  }

  function parseIndentLevel(leadingWs) {
    if (!leadingWs) return 0;
    const spaces = String(leadingWs).replace(/\t/g, '  ').length;
    if (spaces <= 0) return 0;
    return Math.min(MAX_LIST_INDENT, Math.floor((spaces + 1) / 2));
  }

  function splitMarkdownTableRow(row) {
    let trimmed = String(row || '').trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);

    const cells = [];
    let cur = '';
    let inCode = false;
    let inMathDollar = 0; // 0 = outside, 1 = $, 2 = $$
    let inMathBracket = ''; // '' | ')' | ']'

    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '\\' && i + 1 < trimmed.length) {
        const nxt = trimmed[i + 1];
        if (!inCode && inMathDollar === 0 && !inMathBracket) {
          if (nxt === '|') {
            cur += '|';
            i++;
            continue;
          }
          if (nxt === '(' || nxt === '[') {
            inMathBracket = nxt === '(' ? ')' : ']';
            cur += ch + nxt;
            i++;
            continue;
          }
        } else if (inMathBracket && nxt === inMathBracket) {
          inMathBracket = '';
          cur += ch + nxt;
          i++;
          continue;
        }
        cur += ch + nxt;
        i++;
        continue;
      }
      if (ch === '`' && inMathDollar === 0 && !inMathBracket) {
        inCode = !inCode;
        cur += ch;
        continue;
      }
      if (!inCode && !inMathBracket && ch === '$') {
        if (trimmed[i + 1] === '$') {
          inMathDollar = inMathDollar === 2 ? 0 : inMathDollar === 0 ? 2 : inMathDollar;
          cur += '$$';
          i++;
          continue;
        }
        inMathDollar = inMathDollar === 1 ? 0 : inMathDollar === 0 ? 1 : inMathDollar;
        cur += ch;
        continue;
      }
      if (ch === '|' && !inCode && inMathDollar === 0 && !inMathBracket) {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function findClosingSeq(str, startIdx, closeSeq) {
    let j = startIdx;
    while (j <= str.length - closeSeq.length) {
      if (str[j] === '\\') {
        if (str.startsWith(closeSeq, j)) return j;
        j += 2;
        continue;
      }
      if (str.startsWith(closeSeq, j)) return j;
      j++;
    }
    return -1;
  }

  // ---------------------------------------------------------------------------
  // DocText — immutable text with line index
  // ---------------------------------------------------------------------------

  function normalizeChanges(changes, docLen) {
    const raw = changes == null ? [] : Array.isArray(changes) ? changes : [changes];
    const list = [];
    for (const c of raw) {
      if (!c) continue;
      let from = clamp(toInt(c.from, 0), 0, docLen);
      let to = clamp(toInt(c.to == null ? from : c.to, from), 0, docLen);
      if (to < from) {
        const t = from;
        from = to;
        to = t;
      }
      const insert = normalizeNewlines(c.insert ?? '');
      if (from === to && !insert) continue;
      list.push({ from, to, insert });
    }
    // stable sort by position (pure insertions at the same point keep their relative order)
    list.sort((a, b) => a.from - b.from || (a.to - a.from) - (b.to - b.from));
    for (let i = 1; i < list.length; i++) {
      if (list[i].from < list[i - 1].to) {
        throw new RangeError(
          `DocModel: overlapping changes [${list[i - 1].from},${list[i - 1].to}] and [${list[i].from},${list[i].to}]`
        );
      }
    }
    return list;
  }

  function mapThroughChanges(list, pos, assoc, oldLen) {
    let p = clamp(toInt(pos, 0), 0, oldLen);
    let delta = 0;
    for (const c of list) {
      if (p < c.from) break;
      const insLen = c.insert.length;
      const delLen = c.to - c.from;
      if (p > c.to) {
        delta += insLen - delLen;
        continue;
      }
      if (delLen === 0) {
        // pure insertion exactly at p
        if (assoc < 0) return p + delta;
        delta += insLen;
        continue;
      }
      if (p === c.from) return c.from + delta;
      if (p === c.to) {
        delta += insLen - delLen;
        continue;
      }
      return assoc < 0 ? c.from + delta : c.from + delta + insLen;
    }
    return p + delta;
  }

  class DocText {
    constructor(text) {
      this.text = text;
      this.length = text.length;
      const offs = [0];
      let idx = text.indexOf('\n');
      while (idx !== -1) {
        offs.push(idx + 1);
        idx = text.indexOf('\n', idx + 1);
      }
      this.lineOffsets = offs;
      this.lineCount = offs.length;
    }

    static from(str) {
      if (str instanceof DocText) return str;
      return new DocText(normalizeNewlines(str));
    }

    toString() {
      return this.text;
    }

    eq(other) {
      return other === this || (other instanceof DocText && other.text === this.text);
    }

    slice(from = 0, to = this.length) {
      const a = clamp(toInt(from, 0), 0, this.length);
      const b = clamp(toInt(to, this.length), 0, this.length);
      return a <= b ? this.text.slice(a, b) : this.text.slice(b, a);
    }

    lineFrom(lineIdx) {
      return this.lineOffsets[clamp(toInt(lineIdx, 0), 0, this.lineCount - 1)];
    }

    lineTo(lineIdx) {
      const i = clamp(toInt(lineIdx, 0), 0, this.lineCount - 1);
      return i + 1 < this.lineCount ? this.lineOffsets[i + 1] - 1 : this.length;
    }

    line(lineIdx) {
      const i = clamp(toInt(lineIdx, 0), 0, this.lineCount - 1);
      const from = this.lineOffsets[i];
      const to = i + 1 < this.lineCount ? this.lineOffsets[i + 1] - 1 : this.length;
      return { index: i, from, to, text: this.text.slice(from, to) };
    }

    lineIndexAt(pos) {
      const p = clamp(toInt(pos, 0), 0, this.length);
      const offs = this.lineOffsets;
      let lo = 0;
      let hi = offs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (offs[mid] <= p) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    }

    lineAt(pos) {
      const p = clamp(toInt(pos, 0), 0, this.length);
      const l = this.line(this.lineIndexAt(p));
      l.col = p - l.from;
      return l;
    }

    posFromLineCol(lineIdx, col) {
      const l = this.line(lineIdx);
      return l.from + clamp(toInt(col, 0), 0, l.to - l.from);
    }

    applyChanges(changes) {
      const list = normalizeChanges(changes, this.length);
      const oldLen = this.length;
      if (!list.length) {
        return { doc: this, changes: [], mapPos: (pos) => clamp(toInt(pos, 0), 0, oldLen) };
      }
      let out = '';
      let last = 0;
      for (const c of list) {
        out += this.text.slice(last, c.from) + c.insert;
        last = c.to;
      }
      out += this.text.slice(last);
      const next = new DocText(out);
      return {
        doc: next,
        changes: list,
        mapPos: (pos, assoc = 1) => mapThroughChanges(list, pos, assoc, oldLen),
      };
    }
  }

  // Minimal single replacement turning `a` into `b` (surrogate-pair safe).
  function diffText(a, b) {
    if (a === b) return null;
    const minLen = Math.min(a.length, b.length);
    let start = 0;
    while (start < minLen && a.charCodeAt(start) === b.charCodeAt(start)) start++;
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
      endA--;
      endB--;
    }
    if (start > 0 && isHighSurrogate(a.charCodeAt(start - 1))) start--;
    if (endA < a.length && isLowSurrogate(a.charCodeAt(endA))) {
      endA++;
      endB++;
    }
    if (endA < start) endA = start;
    if (endB < start) endB = start;
    return { from: start, to: endA, insert: b.slice(start, endB) };
  }

  // ---------------------------------------------------------------------------
  // Block structure parser (exact offsets)
  // ---------------------------------------------------------------------------

  const FENCE_OPEN_RE = /^\s*```(\S*)\s*$/;
  const FENCE_CLOSE_RE = /^\s*```\s*$/;
  const SINGLE_DOLLAR_MATH_RE = /^\s*\$\$(.+?)\$\$\s*$/;
  const OPEN_DOLLAR_RE = /^\s*\$\$(.*)$/;
  const PURE_DOLLAR_CLOSE_RE = /^\s*\$\$\s*$/;
  const SINGLE_BRACKET_MATH_RE = /^\s*\\\[(.+?)\\\]\s*$/;
  const OPEN_BRACKET_RE = /^\s*\\\[(.*)$/;
  const PURE_BRACKET_CLOSE_RE = /^\s*\\\]\s*$/;
  const TABLE_SEP_RE = /^\s*\|?[\s:-]+\|[\s|:-]*$/;
  const HR_RE = /^\s*([-*_])\1\1+\s*$/;
  const HEADING_RE = /^(#{1,4}) (.*)$/;
  const QUOTE_RE = /^> ?(.*)$/;
  const TODO_RE = /^([ \t]*)([-*+]) \[([ xX])\] (.*)$/;
  const UL_RE = /^([ \t]*)([-*+]) (.*)$/;
  const OL_RE = /^([ \t]*)(\d+)\. (.*)$/;

  const PREFIX_TYPES = new Set(['h1', 'h2', 'h3', 'h4', 'quote', 'ul', 'ol', 'todo']);
  const MULTILINE_TYPES = new Set(['code', 'math', 'table']);

  function assignDisplayNumbers(blocks) {
    const counters = new Map();
    for (const b of blocks) {
      if (!isListBlock(b)) {
        counters.clear();
        continue;
      }
      const lvl = b.indent || 0;
      for (const k of Array.from(counters.keys())) {
        if (k > lvl) counters.delete(k);
      }
      if (b.type === 'ol') {
        const next = (counters.get(lvl) || 0) + 1;
        b.displayNum = next;
        counters.set(lvl, next);
      } else {
        counters.delete(lvl);
      }
    }
  }

  function parseMathFence(doc, lines, i, opts) {
    const { openTok, closeTok, pureCloseRe, delim } = opts;
    const n = lines.length;
    const line = lines[i];
    const lf = doc.lineOffsets[i];
    const ws = leadingWsLen(line);
    const openDelimFrom = lf + ws;
    const openDelimTo = openDelimFrom + openTok.length;
    const rest = line.slice(ws + openTok.length);

    let j = i + 1;
    let closeLine = -1;
    let closeInline = false;
    let closeDelimFrom = -1;
    while (j < n) {
      const cur = lines[j];
      if (pureCloseRe.test(cur)) {
        closeLine = j;
        closeDelimFrom = doc.lineOffsets[j] + leadingWsLen(cur);
        break;
      }
      const te = cur.trimEnd();
      if (te.endsWith(closeTok) && !(closeTok === '$$' && te.endsWith('\\$$'))) {
        closeLine = j;
        closeInline = true;
        closeDelimFrom = doc.lineOffsets[j] + te.length - closeTok.length;
        break;
      }
      j++;
    }

    const closed = closeLine !== -1;
    const endLine = closed ? closeLine : n - 1;
    const restTrim = rest.trim();
    const lineTo = (k) => doc.lineTo(k);

    let innerFrom;
    if (restTrim) {
      innerFrom = openDelimTo + (rest.length - rest.trimStart().length);
    } else if (i + 1 <= endLine && !(closed && !closeInline && closeLine === i + 1)) {
      innerFrom = doc.lineOffsets[i + 1];
    } else {
      innerFrom = openDelimTo;
    }

    let innerTo;
    if (closed && closeInline) {
      const te = lines[closeLine].trimEnd();
      innerTo = doc.lineOffsets[closeLine] + te.slice(0, -closeTok.length).trimEnd().length;
    } else if (closed) {
      innerTo =
        closeLine - 1 >= i + 1
          ? lineTo(closeLine - 1)
          : restTrim
            ? lf + line.trimEnd().length
            : innerFrom;
    } else {
      innerTo = endLine > i ? lineTo(endLine) : restTrim ? lf + line.trimEnd().length : innerFrom;
    }
    if (innerTo < innerFrom) innerTo = innerFrom;

    return {
      endLine,
      props: {
        delim,
        singleLine: false,
        closed,
        openDelimFrom,
        openDelimTo,
        closeDelimFrom: closed ? closeDelimFrom : -1,
        closeDelimTo: closed ? closeDelimFrom + closeTok.length : -1,
        innerFrom,
        innerTo,
        innerText: doc.text.slice(innerFrom, innerTo),
      },
    };
  }

  function parseDocumentStructure(docInput) {
    const doc = DocText.from(docInput);
    const n = doc.lineCount;
    const lines = new Array(n);
    for (let k = 0; k < n; k++) {
      lines[k] = doc.text.slice(doc.lineOffsets[k], doc.lineTo(k));
    }
    const blocks = [];
    const lineToBlock = new Array(n);

    const push = (type, startLine, endLine, props) => {
      const from = doc.lineOffsets[startLine];
      const to = doc.lineTo(endLine);
      const b = {
        index: blocks.length,
        type,
        startLine,
        endLine,
        from,
        to,
        text: doc.text.slice(from, to),
        ...props,
      };
      for (let l = startLine; l <= endLine; l++) lineToBlock[l] = b.index;
      blocks.push(b);
      return b;
    };

    let i = 0;
    while (i < n) {
      const line = lines[i];
      const lf = doc.lineOffsets[i];
      const lt = doc.lineTo(i);
      let m;

      // Fenced code
      m = FENCE_OPEN_RE.exec(line);
      if (m) {
        let j = i + 1;
        while (j < n && !FENCE_CLOSE_RE.test(lines[j])) j++;
        const closed = j < n;
        const endLine = closed ? j : n - 1;
        const codeEndEx = closed ? j : n;
        const innerFrom = i + 1 < codeEndEx ? doc.lineOffsets[i + 1] : lt;
        const innerTo = codeEndEx - 1 >= i + 1 ? doc.lineTo(codeEndEx - 1) : innerFrom;
        push('code', i, endLine, {
          lang: m[1] || '',
          openFenceLine: i,
          closeFenceLine: closed ? j : -1,
          closed,
          innerFrom,
          innerTo,
          codeText: lines.slice(i + 1, codeEndEx).join('\n'),
        });
        i = endLine + 1;
        continue;
      }

      // Single-line $$ ... $$
      m = SINGLE_DOLLAR_MATH_RE.exec(line);
      if (m && !m[1].includes('$$')) {
        const ws = leadingWsLen(line);
        const innerFrom = lf + ws + 2;
        const innerTo = innerFrom + m[1].length;
        push('math', i, i, {
          delim: '$$',
          singleLine: true,
          closed: true,
          openDelimFrom: lf + ws,
          openDelimTo: innerFrom,
          closeDelimFrom: innerTo,
          closeDelimTo: innerTo + 2,
          innerFrom,
          innerTo,
          innerText: m[1],
        });
        i++;
        continue;
      }

      // Multi-line $$ fence
      m = OPEN_DOLLAR_RE.exec(line);
      if (m && !m[1].includes('$$')) {
        const r = parseMathFence(doc, lines, i, {
          openTok: '$$',
          closeTok: '$$',
          pureCloseRe: PURE_DOLLAR_CLOSE_RE,
          delim: '$$',
        });
        push('math', i, r.endLine, r.props);
        i = r.endLine + 1;
        continue;
      }

      // Single-line \[ ... \]
      m = SINGLE_BRACKET_MATH_RE.exec(line);
      if (m && !m[1].includes('\\]')) {
        const ws = leadingWsLen(line);
        const innerFrom = lf + ws + 2;
        const innerTo = innerFrom + m[1].length;
        push('math', i, i, {
          delim: '\\[',
          singleLine: true,
          closed: true,
          openDelimFrom: lf + ws,
          openDelimTo: innerFrom,
          closeDelimFrom: innerTo,
          closeDelimTo: innerTo + 2,
          innerFrom,
          innerTo,
          innerText: m[1],
        });
        i++;
        continue;
      }

      // Multi-line \[ fence
      m = OPEN_BRACKET_RE.exec(line);
      if (m && !m[1].includes('\\]')) {
        const r = parseMathFence(doc, lines, i, {
          openTok: '\\[',
          closeTok: '\\]',
          pureCloseRe: PURE_BRACKET_CLOSE_RE,
          delim: '\\[',
        });
        push('math', i, r.endLine, r.props);
        i = r.endLine + 1;
        continue;
      }

      // GFM pipe table
      if (line.includes('|') && i + 1 < n && TABLE_SEP_RE.test(lines[i + 1])) {
        let j = i + 2;
        while (j < n && lines[j].includes('|') && lines[j].trim()) j++;
        const b = push('table', i, j - 1, {});
        b.rawText = b.text;
        i = j;
        continue;
      }

      // Horizontal rule
      if (HR_RE.test(line)) {
        push('hr', i, i, { prefixFrom: lf, prefixTo: lt, contentFrom: lt, contentTo: lt });
        i++;
        continue;
      }

      // Headings
      m = HEADING_RE.exec(line);
      if (m) {
        const level = m[1].length;
        push(`h${level}`, i, i, {
          level,
          prefixFrom: lf,
          prefixTo: lf + level + 1,
          contentFrom: lf + level + 1,
          contentTo: lt,
        });
        i++;
        continue;
      }

      // Blockquote
      m = QUOTE_RE.exec(line);
      if (m) {
        const pLen = line[1] === ' ' ? 2 : 1;
        push('quote', i, i, {
          prefixFrom: lf,
          prefixTo: lf + pLen,
          contentFrom: lf + pLen,
          contentTo: lt,
        });
        i++;
        continue;
      }

      // Todo
      m = TODO_RE.exec(line);
      if (m) {
        const w = m[1].length;
        push('todo', i, i, {
          indent: parseIndentLevel(m[1]),
          marker: m[2],
          markerFrom: lf + w,
          checked: m[3].toLowerCase() === 'x',
          checkboxFrom: lf + w + 2,
          checkboxTo: lf + w + 5,
          prefixFrom: lf,
          prefixTo: lf + w + 6,
          contentFrom: lf + w + 6,
          contentTo: lt,
        });
        i++;
        continue;
      }

      // Unordered list
      m = UL_RE.exec(line);
      if (m) {
        const w = m[1].length;
        push('ul', i, i, {
          indent: parseIndentLevel(m[1]),
          marker: m[2],
          markerFrom: lf + w,
          prefixFrom: lf,
          prefixTo: lf + w + 2,
          contentFrom: lf + w + 2,
          contentTo: lt,
        });
        i++;
        continue;
      }

      // Ordered list
      m = OL_RE.exec(line);
      if (m) {
        const w = m[1].length;
        const numFrom = lf + w;
        const numTo = numFrom + m[2].length;
        push('ol', i, i, {
          indent: parseIndentLevel(m[1]),
          num: Number(m[2]) || 1,
          displayNum: 1,
          markerFrom: numFrom,
          numFrom,
          numTo,
          prefixFrom: lf,
          prefixTo: numTo + 2,
          contentFrom: numTo + 2,
          contentTo: lt,
        });
        i++;
        continue;
      }

      // Paragraph
      push('p', i, i, { prefixFrom: lf, prefixTo: lf, contentFrom: lf, contentTo: lt });
      i++;
    }

    assignDisplayNumbers(blocks);
    return { blocks, lineToBlock };
  }

  function blockAtLine(structure, lineIdx) {
    if (!structure || !structure.blocks.length) return null;
    const li = clamp(toInt(lineIdx, 0), 0, structure.lineToBlock.length - 1);
    return structure.blocks[structure.lineToBlock[li]] || null;
  }

  function blockAtPos(structure, doc, pos) {
    const d = DocText.from(doc);
    return blockAtLine(structure, d.lineIndexAt(pos));
  }

  function renumberOrderedListChanges(docInput, structure) {
    const doc = DocText.from(docInput);
    const st = structure || parseDocumentStructure(doc);
    const out = [];
    for (const b of st.blocks) {
      if (b.type !== 'ol') continue;
      const want = String(b.displayNum || 1);
      if (doc.text.slice(b.numFrom, b.numTo) !== want) {
        out.push({ from: b.numFrom, to: b.numTo, insert: want });
      }
    }
    return out;
  }

  function computeBlockLineRange(docInput, structure, topBlockIdx, anchorBlockIdx) {
    const doc = DocText.from(docInput);
    const st = structure || parseDocumentStructure(doc);
    const blocks = st.blocks;
    if (!blocks.length) {
      return { startBlockIdx: 0, endBlockIdx: 0, startLine: 1, endLine: 1, selectedText: '' };
    }
    const safeTop = Math.max(0, Math.min(blocks.length - 1, toInt(topBlockIdx, 0)));
    const safeBot = Math.max(safeTop, Math.min(blocks.length - 1, toInt(anchorBlockIdx, 0)));
    const startLine = blocks[safeTop].startLine + 1;
    let lastIdx = safeBot;
    while (lastIdx > safeTop && !blocks[lastIdx].text.trim()) lastIdx--;
    const endLine = Math.max(startLine, blocks[lastIdx].endLine + 1);
    const pieces = [];
    for (let k = safeTop; k <= lastIdx; k++) pieces.push(blocks[k].text);
    return {
      startBlockIdx: safeTop,
      endBlockIdx: safeBot,
      startLine,
      endLine,
      selectedText: pieces.join('\n').trim(),
    };
  }

  // ---------------------------------------------------------------------------
  // Inline tokenizer with exact document offsets
  // ---------------------------------------------------------------------------

  const ESCAPABLE_CHARS = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
  const LINK_AT_RE = /\[([^\]]+)\]\(((?:[^\s()<>"]|\([^\s()<>"]*\))+)\)/y;
  const CONV_HREF_RE = /^conversation:\/\/([A-Za-z0-9_-]+)\/?(?:#[^\s]*)?$/i;
  const FILE_HREF_RE = /^file:\/\/\/?[^\s<>"]+$/i;
  const EXT_HREF_RE = /^(?:https?:\/\/|mailto:)[^\s<>"]+$/i;

  function classifyLinkHref(href) {
    const h = String(href || '').trim();
    const cm = CONV_HREF_RE.exec(h);
    if (cm) return { linkKind: 'conv', convId: cm[1], fileUri: '' };
    if (FILE_HREF_RE.test(h)) return { linkKind: 'file', convId: '', fileUri: h };
    if (EXT_HREF_RE.test(h)) return { linkKind: 'external', convId: '', fileUri: '' };
    return null;
  }

  function matchAtomicAt(str, i, base, shallow) {
    const ch = str[i];
    if (ch === '`') {
      const close = str.indexOf('`', i + 1);
      if (close > i + 1) {
        return {
          type: 'code_span',
          rawFrom: base + i,
          rawTo: base + close + 1,
          innerFrom: base + i + 1,
          innerTo: base + close,
          code: str.slice(i + 1, close),
        };
      }
      return null;
    }

    if (ch === '\\') {
      const nx = str[i + 1];
      if (nx === undefined) return null;
      if (nx === '[' || nx === '(') {
        const closeSeq = nx === '[' ? '\\]' : '\\)';
        const endIdx = findClosingSeq(str, i + 2, closeSeq);
        if (endIdx !== -1) {
          const inner = str.slice(i + 2, endIdx);
          if (inner.trim()) {
            return {
              type: 'math_inline',
              displayMode: nx === '[',
              rawFrom: base + i,
              rawTo: base + endIdx + 2,
              innerFrom: base + i + 2,
              innerTo: base + endIdx,
              tex: inner,
            };
          }
        }
        return { type: 'escaped', rawFrom: base + i, rawTo: base + i + 2, char: nx };
      }
      if (ESCAPABLE_CHARS.includes(nx)) {
        return { type: 'escaped', rawFrom: base + i, rawTo: base + i + 2, char: nx };
      }
      return null;
    }

    if (ch === '$') {
      const len = str.length;
      if (str[i + 1] === '$') {
        if (str[i + 2] !== '$') {
          const endIdx = findClosingSeq(str, i + 2, '$$');
          if (endIdx !== -1) {
            const inner = str.slice(i + 2, endIdx);
            if (inner.trim()) {
              return {
                type: 'math_inline',
                displayMode: true,
                rawFrom: base + i,
                rawTo: base + endIdx + 2,
                innerFrom: base + i + 2,
                innerTo: base + endIdx,
                tex: inner,
              };
            }
          }
        }
        return null;
      }
      // Single $ ... $ with smart currency disambiguation ($100 stays text)
      const prevCh = i > 0 ? str[i - 1] : '';
      const nextCh = i + 1 < len ? str[i + 1] : '';
      const prevOk = !prevCh || !/[0-9A-Za-z$]/.test(prevCh);
      const nextOk = Boolean(nextCh) && !/\s/.test(nextCh);
      if (!prevOk || !nextOk) return null;
      let j = i + 1;
      let matchedEnd = -1;
      while (j < len && str[j] !== '\n') {
        if (str[j] === '\\') {
          j += 2;
          continue;
        }
        if (str[j] === '$' && str[j + 1] !== '$') {
          const beforeClose = str[j - 1];
          const afterClose = j + 1 < len ? str[j + 1] : '';
          if (!/\s/.test(beforeClose) && !/[0-9]/.test(afterClose)) matchedEnd = j;
          break;
        }
        j++;
      }
      if (matchedEnd !== -1) {
        const inner = str.slice(i + 1, matchedEnd);
        if (inner.trim()) {
          return {
            type: 'math_inline',
            displayMode: false,
            rawFrom: base + i,
            rawTo: base + matchedEnd + 1,
            innerFrom: base + i + 1,
            innerTo: base + matchedEnd,
            tex: inner,
          };
        }
      }
      return null;
    }

    if (ch === '[') {
      LINK_AT_RE.lastIndex = i;
      const m = LINK_AT_RE.exec(str);
      if (!m) return null;
      const href = m[2].trim();
      const cls = classifyLinkHref(href);
      if (!cls) return null;
      const labelFrom = i + 1;
      const labelTo = labelFrom + m[1].length;
      const hrefFrom = labelTo + 2;
      const hrefTo = hrefFrom + m[2].length;
      return {
        type: 'link',
        rawFrom: base + i,
        rawTo: base + i + m[0].length,
        labelFrom: base + labelFrom,
        labelTo: base + labelTo,
        labelText: m[1],
        labelTokens: shallow ? [] : tokenizeInline(m[1], base + labelFrom),
        href,
        hrefFrom: base + hrefFrom,
        hrefTo: base + hrefTo,
        linkKind: cls.linkKind,
        convId: cls.convId,
        fileUri: cls.fileUri,
      };
    }
    return null;
  }

  const EMPHASIS_SPECS = [
    { marker: '***', type: 'bold_italic' },
    { marker: '**', type: 'bold' },
    { marker: '__', type: 'bold' },
    { marker: '*', type: 'italic' },
    { marker: '~~', type: 'strike' },
  ];

  function findEmphasisClose(str, i, m, depth) {
    const c = m[0];
    const k = m.length;
    const len = str.length;
    const innerStart = i + k;
    if (innerStart >= len || /\s/.test(str[innerStart]) || str[innerStart] === c) return -1;
    let j = innerStart;
    while (j < len) {
      const ch = str[j];
      if (ch === c) {
        if (j > innerStart && str.startsWith(m, j) && !/\s/.test(str[j - 1])) {
          if (c === '*' && k === 1 && str[j + 1] === '*' && depth < 4) {
            const nested = matchEmphasisAt(str, j, 0, true, depth + 1);
            if (nested && nested.type !== 'italic') {
              j = nested.rawTo;
              continue;
            }
          }
          return j;
        }
        if (depth < 4) {
          const nested = matchEmphasisAt(str, j, 0, true, depth + 1);
          if (nested) {
            j = nested.rawTo;
            continue;
          }
        }
        j++;
        continue;
      }
      const atom = matchAtomicAt(str, j, 0, true);
      if (atom) {
        j = atom.rawTo;
        continue;
      }
      j++;
    }
    return -1;
  }

  function matchEmphasisAt(str, i, base, shallow, depth = 0) {
    const ch = str[i];
    if (ch !== '*' && ch !== '_' && ch !== '~') return null;
    for (const spec of EMPHASIS_SPECS) {
      const m = spec.marker;
      if (m[0] !== ch || !str.startsWith(m, i)) continue;
      const close = findEmphasisClose(str, i, m, depth);
      if (close === -1) continue;
      const k = m.length;
      const innerFromL = i + k;
      return {
        type: spec.type,
        rawFrom: base + i,
        rawTo: base + close + k,
        innerFrom: base + innerFromL,
        innerTo: base + close,
        markerLen: k,
        marker: m,
        children: shallow ? [] : tokenizeInline(str.slice(innerFromL, close), base + innerFromL),
      };
    }
    return null;
  }

  function tokenizeInline(text, baseOffset = 0) {
    const str = String(text ?? '');
    const base = toInt(baseOffset, 0);
    const len = str.length;
    const tokens = [];
    let textStart = -1;
    const flush = (end) => {
      if (textStart !== -1 && end > textStart) {
        tokens.push({
          type: 'text',
          rawFrom: base + textStart,
          rawTo: base + end,
          text: str.slice(textStart, end),
        });
      }
      textStart = -1;
    };
    let i = 0;
    while (i < len) {
      const tok = matchAtomicAt(str, i, base, false) || matchEmphasisAt(str, i, base, false, 0);
      if (tok) {
        flush(i);
        tokens.push(tok);
        i = tok.rawTo - base;
        continue;
      }
      if (textStart === -1) textStart = i;
      i +=
        isHighSurrogate(str.charCodeAt(i)) && isLowSurrogate(str.charCodeAt(i + 1)) ? 2 : 1;
    }
    flush(len);
    return tokens;
  }

  // ---------------------------------------------------------------------------
  // EditorState
  // ---------------------------------------------------------------------------

  function normSelection(sel, len) {
    if (!sel) return { anchor: 0, head: 0 };
    const a = clamp(toInt(sel.anchor ?? sel.head ?? 0, 0), 0, len);
    const h = clamp(toInt(sel.head ?? sel.anchor ?? 0, 0), 0, len);
    return { anchor: a, head: h };
  }

  function selRange(state) {
    const { anchor, head } = state.selection;
    return anchor <= head ? { from: anchor, to: head } : { from: head, to: anchor };
  }

  class EditorState {
    constructor(doc, selection, structure) {
      this.doc = doc;
      this.selection = normSelection(selection, doc.length);
      this.structure = structure || parseDocumentStructure(doc);
    }

    static create(markdown = '', selection = { anchor: 0, head: 0 }) {
      const doc = DocText.from(markdown);
      return new EditorState(doc, selection || { anchor: 0, head: 0 });
    }

    get markdown() {
      return this.doc.text;
    }

    selectionRange() {
      const r = selRange(this);
      return { from: r.from, to: r.to, empty: r.from === r.to };
    }

    blockAt(pos) {
      return blockAtPos(this.structure, this.doc, pos);
    }

    blockAtLine(lineIdx) {
      return blockAtLine(this.structure, lineIdx);
    }

    withSelection(selection) {
      return new EditorState(this.doc, selection, this.structure);
    }

    apply(tr) {
      if (!tr) return this;
      const res = this.doc.applyChanges(tr.changes || []);
      const doc = res.doc;
      const selection = tr.selection
        ? tr.selection
        : {
            anchor: res.mapPos(this.selection.anchor, 1),
            head: res.mapPos(this.selection.head, 1),
          };
      const structure = doc === this.doc ? this.structure : parseDocumentStructure(doc);
      return new EditorState(doc, selection, structure);
    }
  }

  // ---------------------------------------------------------------------------
  // HistoryManager
  // ---------------------------------------------------------------------------

  const COALESCE_ANNOTATIONS = new Set(['typing', 'delete']);
  const sameDoc = (a, b) => a === b || (a && b && a.text === b.text);

  class HistoryManager {
    constructor(opts = {}) {
      this.limit = Math.max(1, toInt(opts.limit, 300));
      this.coalesceMs = Math.max(0, toInt(opts.coalesceMs, 400));
      this.undoStack = [];
      this.redoStack = [];
      this._sealed = false;
    }

    get canUndo() {
      return this.undoStack.length > 0;
    }

    get canRedo() {
      return this.redoStack.length > 0;
    }

    record(prevState, nextState, tr = {}, now = Date.now()) {
      if (!prevState || !nextState) return false;
      if (sameDoc(prevState.doc, nextState.doc)) return false;
      const annotation = (tr && tr.annotation) || 'edit';
      const key =
        tr && tr.coalesceKey != null ? tr.coalesceKey : annotation === 'typing' ? 'insert' : null;
      const last = this.undoStack[this.undoStack.length - 1];
      const canCoalesce =
        !this._sealed &&
        Boolean(last) &&
        COALESCE_ANNOTATIONS.has(annotation) &&
        last.annotation === annotation &&
        last.coalesceKey === key &&
        now - last.time >= 0 &&
        now - last.time <= this.coalesceMs &&
        prevState.selection.anchor === prevState.selection.head &&
        sameDoc(last.after.doc, prevState.doc) &&
        last.after.selection.head === prevState.selection.head;

      this.redoStack.length = 0;
      this._sealed = false;
      if (canCoalesce) {
        last.after = nextState;
        last.time = now;
        last.count++;
        return true;
      }
      this.undoStack.push({
        before: prevState,
        after: nextState,
        annotation,
        coalesceKey: key,
        time: now,
        count: 1,
      });
      if (this.undoStack.length > this.limit) {
        this.undoStack.splice(0, this.undoStack.length - this.limit);
      }
      return true;
    }

    // Force the next record() to start a new undo step.
    seal() {
      this._sealed = true;
    }

    undo(_state) {
      const e = this.undoStack.pop();
      if (!e) return null;
      this.redoStack.push(e);
      this._sealed = true;
      return e.before;
    }

    redo(_state) {
      const e = this.redoStack.pop();
      if (!e) return null;
      this.undoStack.push(e);
      this._sealed = true;
      return e.after;
    }

    clear() {
      this.undoStack.length = 0;
      this.redoStack.length = 0;
      this._sealed = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Commands (return transaction specs)
  // ---------------------------------------------------------------------------

  function listShape(structure) {
    let s = '';
    let lastX = false;
    for (const b of structure.blocks) {
      if (isListBlock(b)) {
        s += `${b.type}${b.indent || 0};`;
        lastX = false;
      } else if (!lastX) {
        s += 'x;';
        lastX = true;
      }
    }
    return s;
  }

  /**
   * Build a transaction spec from `changes` (relative to `opts.baseDoc || state.doc`) and a
   * selection in post-change coordinates. Ordered lists are renumbered when the list shape
   * changed (or `opts.renumber === true`). Returns changes relative to `state.doc`.
   */
  function finalize(state, changes, selection, annotation, opts = {}) {
    const baseDoc = opts.baseDoc || state.doc;
    const res1 = baseDoc.applyChanges(changes);
    let doc = res1.doc;
    let sel = normSelection(selection, doc.length);
    let renumbered = false;
    if (opts.renumber !== false) {
      const st1 = parseDocumentStructure(doc);
      const need = opts.renumber === true || listShape(st1) !== listShape(state.structure);
      if (need) {
        const rn = renumberOrderedListChanges(doc, st1);
        if (rn.length) {
          const r2 = doc.applyChanges(rn);
          sel = { anchor: r2.mapPos(sel.anchor, 1), head: r2.mapPos(sel.head, 1) };
          doc = r2.doc;
          renumbered = true;
        }
      }
    }
    let outChanges;
    if (!renumbered && baseDoc === state.doc) {
      outChanges = res1.changes.map((c) => ({ from: c.from, to: c.to, insert: c.insert }));
    } else {
      const d = diffText(state.doc.text, doc.text);
      outChanges = d ? [d] : [];
    }
    return {
      changes: outChanges,
      selection: sel,
      annotation: annotation || 'edit',
      coalesceKey: opts.coalesceKey != null ? opts.coalesceKey : null,
    };
  }

  function selectionOnly(state, selection, annotation = 'selection') {
    return {
      changes: [],
      selection: normSelection(selection, state.doc.length),
      annotation,
      coalesceKey: null,
    };
  }

  function charLenBefore(text, pos) {
    if (
      pos >= 2 &&
      isLowSurrogate(text.charCodeAt(pos - 1)) &&
      isHighSurrogate(text.charCodeAt(pos - 2))
    ) {
      return 2;
    }
    return 1;
  }

  function charLenAfter(text, pos) {
    if (
      pos + 1 < text.length &&
      isHighSurrogate(text.charCodeAt(pos)) &&
      isLowSurrogate(text.charCodeAt(pos + 1))
    ) {
      return 2;
    }
    return 1;
  }

  function listIndentChange(block, newIndent) {
    return { from: block.from, to: block.markerFrom, insert: '  '.repeat(newIndent) };
  }

  function deleteRange(state, annotation = 'delete-range') {
    const { from, to } = selRange(state);
    if (from === to) return null;
    return finalize(state, [{ from, to, insert: '' }], caret(from), annotation);
  }

  function deleteBackward(state) {
    const { from, to } = selRange(state);
    if (from !== to) return deleteRange(state, 'delete-range');
    const pos = from;
    if (pos <= 0) return null;
    const doc = state.doc;
    const text = doc.text;
    const st = state.structure;
    const line = doc.lineAt(pos);
    const block = blockAtLine(st, line.index);

    // Empty `$|$` pair (including standalone `$$` line from `￥￥`)
    if (
      block.type !== 'code' &&
      !(block.type === 'math' && (block.closed || block.endLine > block.startLine)) &&
      text[pos - 1] === '$' &&
      text[pos] === '$' &&
      text[pos - 2] !== '\\'
    ) {
      return finalize(state, [{ from: pos - 1, to: pos + 1, insert: '' }], caret(pos - 1), 'delete');
    }

    // Empty `` `|` `` pair (e.g. from `··` smart shortcut)
    if (
      block.type !== 'code' &&
      block.type !== 'math' &&
      text[pos - 1] === '`' &&
      text[pos] === '`' &&
      text[pos - 2] !== '`' &&
      text[pos + 1] !== '`'
    ) {
      const before = line.text.slice(0, pos - line.from);
      let inCode = false;
      for (let k = 0; k < before.length; k++) {
        if (!inCode && before[k] === '\\') {
          k++;
          continue;
        }
        if (before[k] === '`') inCode = !inCode;
      }
      if (inCode) {
        return finalize(state, [{ from: pos - 1, to: pos + 1, insert: '' }], caret(pos - 1), 'delete');
      }
    }

    // At content start of a prefixed block: list outdent or prefix strip
    if (
      PREFIX_TYPES.has(block.type) &&
      block.startLine === line.index &&
      pos === block.contentFrom &&
      block.contentFrom > block.from
    ) {
      if (isListBlock(block) && (block.indent || 0) > 0) {
        const ch = listIndentChange(block, block.indent - 1);
        const nextContentFrom = block.contentFrom - (ch.to - ch.from) + ch.insert.length;
        return finalize(state, [ch], caret(nextContentFrom), 'delete', { renumber: true });
      }
      return finalize(
        state,
        [{ from: block.from, to: block.contentFrom, insert: '' }],
        caret(block.from),
        'delete',
        { renumber: true }
      );
    }

    // Column 0: hr removal / line join
    if (pos === line.from && line.index > 0) {
      const prevBlock = blockAtLine(st, line.index - 1);
      if (prevBlock.index !== block.index) {
        if (prevBlock.type === 'hr') {
          return finalize(
            state,
            [{ from: prevBlock.from, to: line.from, insert: '' }],
            caret(prevBlock.from),
            'delete'
          );
        }
        const lineEmpty = line.from === line.to;
        if (!lineEmpty && MULTILINE_TYPES.has(prevBlock.type)) {
          return selectionOnly(state, caret(pos - 1));
        }
      }
      return finalize(state, [{ from: pos - 1, to: pos, insert: '' }], caret(pos - 1), 'delete');
    }

    const n = charLenBefore(text, pos);
    return finalize(state, [{ from: pos - n, to: pos, insert: '' }], caret(pos - n), 'delete', {
      coalesceKey: 'delete-backward',
    });
  }

  function deleteForward(state) {
    const { from, to } = selRange(state);
    if (from !== to) return deleteRange(state, 'delete-range');
    const pos = from;
    const doc = state.doc;
    if (pos >= doc.length) return null;
    const text = doc.text;
    const st = state.structure;
    const line = doc.lineAt(pos);
    const block = blockAtLine(st, line.index);

    if (pos === line.to) {
      const nextBlock = blockAtLine(st, line.index + 1);
      if (nextBlock && nextBlock.index !== block.index) {
        if (nextBlock.type === 'hr') {
          return finalize(
            state,
            [{ from: line.to, to: nextBlock.to, insert: '' }],
            caret(pos),
            'delete'
          );
        }
        const lineEmpty = line.from === line.to;
        if (!lineEmpty && MULTILINE_TYPES.has(nextBlock.type)) {
          return selectionOnly(state, caret(pos + 1));
        }
        if (
          !lineEmpty &&
          PREFIX_TYPES.has(nextBlock.type) &&
          nextBlock.contentFrom > nextBlock.from
        ) {
          return finalize(
            state,
            [{ from: pos, to: nextBlock.contentFrom, insert: '' }],
            caret(pos),
            'delete'
          );
        }
      }
      return finalize(state, [{ from: pos, to: pos + 1, insert: '' }], caret(pos), 'delete');
    }

    const n = charLenAfter(text, pos);
    return finalize(state, [{ from: pos, to: pos + n, insert: '' }], caret(pos), 'delete', {
      coalesceKey: 'delete-forward',
    });
  }

  function insertText(state, text, annotation = 'typing') {
    const ins = normalizeNewlines(text);
    const { from, to } = selRange(state);
    if (!ins && from === to) return null;
    return finalize(state, [{ from, to, insert: ins }], caret(from + ins.length), annotation, {
      coalesceKey: annotation === 'typing' ? 'insert' : null,
    });
  }

  const EXACT_MATH_FENCE_RE = /^\s*(\$\$|\\\[)\s*$/;

  function planNewline(doc, st, pos) {
    const line = doc.lineAt(pos);
    const block = blockAtLine(st, line.index);
    const plain = { changes: [{ from: pos, to: pos, insert: '\n' }], caret: pos + 1 };
    const type = block.type;

    if (type === 'code') {
      if (line.index === block.openFenceLine && !block.closed && pos === line.to) {
        const ws = line.text.slice(0, leadingWsLen(line.text));
        return {
          changes: [{ from: pos, to: pos, insert: `\n\n${ws}\`\`\`` }],
          caret: pos + 1,
        };
      }
      return plain;
    }

    if (type === 'math' && !block.singleLine) {
      if (
        line.index === block.startLine &&
        !block.closed &&
        pos === line.to &&
        EXACT_MATH_FENCE_RE.test(line.text)
      ) {
        const ws = line.text.slice(0, leadingWsLen(line.text));
        const close = block.delim === '\\[' ? '\\]' : '$$';
        return { changes: [{ from: pos, to: pos, insert: `\n\n${ws}${close}` }], caret: pos + 1 };
      }
      return plain;
    }

    if (type === 'hr') {
      if (pos === line.from) {
        return { changes: [{ from: line.from, to: line.from, insert: '\n' }], caret: line.from };
      }
      return { changes: [{ from: line.to, to: line.to, insert: '\n' }], caret: line.to + 1 };
    }

    if (type === 'p') {
      const before = line.text.slice(0, pos - line.from);
      const after = line.text.slice(pos - line.from);
      if (
        (/^\s*\$\$$/.test(before) && /^\$\$\s*$/.test(after)) ||
        (/^\s*\\\[$/.test(before) && /^\\\]\s*$/.test(after))
      ) {
        const ws = line.text.slice(0, leadingWsLen(line.text));
        return { changes: [{ from: pos, to: pos, insert: `\n\n${ws}` }], caret: pos + 1 };
      }
      return plain;
    }

    if (type === 'math' || type === 'table') return plain;

    if (/^h[1-4]$/.test(type)) {
      const hasContent = block.contentTo > block.contentFrom;
      if (pos <= block.contentFrom && hasContent) {
        return { changes: [{ from: line.from, to: line.from, insert: '\n' }], caret: pos + 1 };
      }
      if (pos < block.contentFrom) {
        return { changes: [{ from: line.to, to: line.to, insert: '\n' }], caret: line.to + 1 };
      }
      return plain;
    }

    if (type === 'quote' || isListBlock(block)) {
      const content = doc.text.slice(block.contentFrom, block.contentTo);
      if (!content.trim()) {
        if (isListBlock(block) && (block.indent || 0) > 0) {
          const ch = listIndentChange(block, block.indent - 1);
          const nextContentFrom = block.contentFrom - (ch.to - ch.from) + ch.insert.length;
          return { changes: [ch], caret: nextContentFrom, renumber: true };
        }
        return {
          changes: [{ from: block.from, to: block.to, insert: '' }],
          caret: block.from,
          renumber: true,
        };
      }
      if (pos <= line.from) {
        return { changes: [{ from: line.from, to: line.from, insert: '\n' }], caret: pos + 1 };
      }
      const at = Math.max(pos, block.contentFrom);
      let prefix;
      if (type === 'quote' || type === 'ul') {
        prefix = doc.text.slice(block.from, block.contentFrom);
        if (type === 'quote' && prefix === '>') prefix = '> ';
      } else if (type === 'todo') {
        prefix = `${doc.text.slice(block.from, block.markerFrom)}${block.marker} [ ] `;
      } else {
        prefix = `${doc.text.slice(block.from, block.markerFrom)}${(block.num || 1) + 1}. `;
      }
      return {
        changes: [{ from: at, to: at, insert: `\n${prefix}` }],
        caret: at + 1 + prefix.length,
        renumber: type === 'ol',
      };
    }
    return plain;
  }

  function insertNewline(state) {
    const { from, to } = selRange(state);
    let baseDoc = state.doc;
    let baseSt = state.structure;
    if (from !== to) {
      baseDoc = state.doc.applyChanges([{ from, to, insert: '' }]).doc;
      baseSt = parseDocumentStructure(baseDoc);
    }
    const plan = planNewline(baseDoc, baseSt, from);
    return finalize(state, plan.changes, caret(plan.caret), 'enter', {
      baseDoc,
      renumber: plan.renumber ? true : undefined,
    });
  }

  function selectedLineRange(state) {
    const { from, to } = selRange(state);
    const doc = state.doc;
    const a = doc.lineIndexAt(from);
    let b = doc.lineIndexAt(to);
    if (to > from && b > a && doc.lineOffsets[b] === to) b--;
    return [a, b];
  }

  function mapSelection(sel, mapPos) {
    return { anchor: mapPos(sel.anchor, 1), head: mapPos(sel.head, 1) };
  }

  function indentSelection(state, outdent = false) {
    const doc = state.doc;
    const st = state.structure;
    const [a, b] = selectedLineRange(state);
    const changes = [];
    let anyList = false;
    for (let li = a; li <= b; li++) {
      const blk = blockAtLine(st, li);
      if (!isListBlock(blk) || blk.startLine !== li) continue;
      anyList = true;
      const cur = blk.indent || 0;
      const next = clamp(cur + (outdent ? -1 : 1), 0, MAX_LIST_INDENT);
      if (next === cur) continue;
      changes.push(listIndentChange(blk, next));
    }

    if (anyList) {
      if (!changes.length) return selectionOnly(state, state.selection, 'indent');
      const res = doc.applyChanges(changes);
      return finalize(state, changes, mapSelection(state.selection, res.mapPos), 'indent', {
        renumber: true,
      });
    }

    const { from, to } = selRange(state);
    if (!outdent) {
      if (a === b) {
        return finalize(state, [{ from, to, insert: '  ' }], caret(from + 2), 'indent');
      }
      for (let li = a; li <= b; li++) {
        const lf = doc.lineOffsets[li];
        changes.push({ from: lf, to: lf, insert: '  ' });
      }
    } else {
      for (let li = a; li <= b; li++) {
        const l = doc.line(li);
        let n = 0;
        if (l.text[0] === '\t') n = 1;
        else while (n < 2 && l.text[n] === ' ') n++;
        if (n) changes.push({ from: l.from, to: l.from + n, insert: '' });
      }
      if (!changes.length) return selectionOnly(state, state.selection, 'indent');
    }
    const res = doc.applyChanges(changes);
    return finalize(state, changes, mapSelection(state.selection, res.mapPos), 'indent');
  }

  const LINE_FORMATS = {
    h1: 'h1',
    h2: 'h2',
    h3: 'h3',
    h4: 'h4',
    quote: 'quote',
    list: 'ul',
    ul: 'ul',
    ol: 'ol',
    todo: 'todo',
  };
  const LINE_CONVERTIBLE = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'quote', 'ul', 'ol', 'todo']);
  const INLINE_WRAPS = { bold: '**', italic: '*', code: '`', strike: '~~' };
  const DEFAULT_FALLBACKS = { bold: 'bold text', italic: 'italic text', code: 'code', strike: 'text' };

  function linePrefixFor(target, doc, blk) {
    const ws = isListBlock(blk) ? doc.text.slice(blk.from, blk.markerFrom) : '';
    switch (target) {
      case 'h1':
        return '# ';
      case 'h2':
        return '## ';
      case 'h3':
        return '### ';
      case 'h4':
        return '#### ';
      case 'quote':
        return '> ';
      case 'ul':
        return `${ws}- `;
      case 'ol':
        return `${ws}1. `;
      case 'todo':
        return `${ws}- [ ] `;
      default:
        return '';
    }
  }

  function toggleLineFormat(state, target) {
    const doc = state.doc;
    const st = state.structure;
    const [a, b] = selectedLineRange(state);
    const targets = [];
    for (let li = a; li <= b; li++) {
      const blk = blockAtLine(st, li);
      if (!blk || blk.startLine !== li || !LINE_CONVERTIBLE.has(blk.type)) continue;
      targets.push(blk);
    }
    if (!targets.length) return null;
    const allTarget = targets.every((blk) => blk.type === target);
    const changes = [];
    for (const blk of targets) {
      if (!allTarget && blk.type === target) continue;
      const newPrefix = allTarget ? '' : linePrefixFor(target, doc, blk);
      changes.push({ from: blk.from, to: blk.contentFrom, insert: newPrefix });
    }
    if (!changes.length) return null;
    const res = doc.applyChanges(changes);
    const adjust = (pos) => {
      const blk = blockAtPos(st, doc, pos);
      if (blk && targets.includes(blk) && pos < blk.contentFrom) return blk.contentFrom;
      return pos;
    };
    const sel = {
      anchor: res.mapPos(adjust(state.selection.anchor), 1),
      head: res.mapPos(adjust(state.selection.head), 1),
    };
    return finalize(state, changes, sel, 'format', { renumber: true });
  }

  function countRun(text, pos, ch, dir) {
    let n = 0;
    if (dir < 0) {
      while (pos - n - 1 >= 0 && text[pos - n - 1] === ch) n++;
    } else {
      while (pos + n < text.length && text[pos + n] === ch) n++;
    }
    return n;
  }

  function isSurroundedBy(text, from, to, wrap) {
    const w = wrap.length;
    if (from - w < 0 || to + w > text.length) return false;
    if (text.slice(from - w, from) !== wrap || text.slice(to, to + w) !== wrap) return false;
    if (wrap === '*' || wrap === '**') {
      const cb = countRun(text, from, '*', -1);
      const ca = countRun(text, to, '*', 1);
      const ok = wrap === '*' ? [1, 3] : [2, 3];
      return ok.includes(cb) && ok.includes(ca);
    }
    return true;
  }

  function toggleInlineFormat(state, kind, fallbacks) {
    const wrap = INLINE_WRAPS[kind];
    const w = wrap.length;
    const doc = state.doc;
    const text = doc.text;
    const { from, to } = selRange(state);
    const backward = state.selection.anchor > state.selection.head;
    const orient = (s, e) => (backward ? { anchor: e, head: s } : { anchor: s, head: e });

    if (from === to) {
      const rawFb = fallbacks ? fallbacks[kind] ?? fallbacks[`${kind}Fallback`] : undefined;
      const fb = String((rawFb != null ? rawFb : DEFAULT_FALLBACKS[kind]) || '');
      return finalize(
        state,
        [{ from, to, insert: `${wrap}${fb}${wrap}` }],
        { anchor: from + w, head: from + w + fb.length },
        'format'
      );
    }

    // Unwrap: markers right outside the selection
    if (isSurroundedBy(text, from, to, wrap)) {
      return finalize(
        state,
        [
          { from: from - w, to: from, insert: '' },
          { from: to, to: to + w, insert: '' },
        ],
        orient(from - w, to - w),
        'format'
      );
    }
    // Unwrap: markers included at the edges of the selection
    const sel = text.slice(from, to);
    if (
      sel.length > 2 * w &&
      sel.startsWith(wrap) &&
      sel.endsWith(wrap) &&
      isSurroundedBy(text, from + w, to - w, wrap)
    ) {
      return finalize(
        state,
        [
          { from, to: from + w, insert: '' },
          { from: to - w, to, insert: '' },
        ],
        orient(from, to - 2 * w),
        'format'
      );
    }

    // Wrap each line segment separately (emphasis never spans lines)
    const st = state.structure;
    const [a, b] = [doc.lineIndexAt(from), doc.lineIndexAt(to)];
    const changes = [];
    for (let li = a; li <= b; li++) {
      const l = doc.line(li);
      const blk = blockAtLine(st, li);
      const contentStart =
        blk && blk.startLine === li && blk.contentFrom != null ? blk.contentFrom : l.from;
      const segFrom = Math.max(from, li === a ? from : contentStart, l.from);
      const segTo = Math.min(to, l.to);
      if (segTo <= segFrom || !text.slice(segFrom, segTo).trim()) continue;
      changes.push({ from: segFrom, to: segFrom, insert: wrap });
      changes.push({ from: segTo, to: segTo, insert: wrap });
    }
    if (!changes.length) return null;
    const res = doc.applyChanges(changes);
    return finalize(state, changes, orient(res.mapPos(from, 1), res.mapPos(to, -1)), 'format');
  }

  function toggleFormat(state, kind, fallbacks = {}) {
    if (!state || !kind) return null;
    if (LINE_FORMATS[kind]) return toggleLineFormat(state, LINE_FORMATS[kind]);
    if (INLINE_WRAPS[kind]) return toggleInlineFormat(state, kind, fallbacks || {});
    return null;
  }

  function toggleTodo(state, lineIdx) {
    const blk = blockAtLine(state.structure, lineIdx);
    if (!blk || blk.type !== 'todo') return null;
    const p = blk.checkboxFrom + 1;
    const changes = [{ from: p, to: p + 1, insert: blk.checked ? ' ' : 'x' }];
    const res = state.doc.applyChanges(changes);
    return finalize(state, changes, mapSelection(state.selection, res.mapPos), 'format', {
      renumber: false,
    });
  }

  // Insert an empty line right after the block containing the caret (Ctrl+Enter escape).
  function insertLineAfterBlock(state, blockIdx) {
    const st = state.structure;
    const blk =
      blockIdx != null
        ? st.blocks[clamp(toInt(blockIdx, 0), 0, st.blocks.length - 1)]
        : blockAtPos(st, state.doc, state.selection.head);
    if (!blk) return null;
    return finalize(state, [{ from: blk.to, to: blk.to, insert: '\n' }], caret(blk.to + 1), 'enter', {
      renumber: false,
    });
  }

  function getMathCaretContext(docInput, structure, selection) {
    const no = { inMath: false, multiline: false };
    const doc = DocText.from(docInput);
    const st = structure || parseDocumentStructure(doc);
    const sel = normSelection(selection, doc.length);
    if (sel.anchor !== sel.head) return no;
    const pos = sel.head;
    const line = doc.lineAt(pos);
    const block = blockAtLine(st, line.index);
    if (!block || block.type === 'code' || block.type === 'hr') return no;
    if (block.type === 'math') {
      if (
        !block.closed &&
        block.startLine === block.endLine &&
        line.text.trim() === '$$' &&
        pos === block.openDelimFrom + 1
      ) {
        return { inMath: true, multiline: false };
      }
      const lo = block.openDelimTo != null ? block.openDelimTo : block.innerFrom;
      const hi =
        block.closed && block.closeDelimFrom != null && block.closeDelimFrom >= 0
          ? block.closeDelimFrom
          : block.to;
      if (pos >= lo && pos <= hi) {
        return { inMath: true, multiline: !block.singleLine };
      }
      return no;
    }
    const start =
      block.startLine === line.index && block.contentFrom != null ? block.contentFrom : line.from;
    if (pos < start) return no;

    const val = doc.text;
    const lineEnd = line.to;
    let inInlineCode = false;
    let inDoubleDollar = false;
    let inSingleDollar = false;
    let inBracketDisplay = false;
    let inParenInline = false;
    let i = start;
    while (i < pos) {
      const ch = val[i];
      if (ch === '`') {
        inInlineCode = !inInlineCode;
        i++;
        continue;
      }
      if (inInlineCode) {
        i++;
        continue;
      }
      if (ch === '\\') {
        const nxt = val[i + 1];
        if (nxt === '[') {
          inBracketDisplay = true;
          i += 2;
          continue;
        }
        if (nxt === ']') {
          inBracketDisplay = false;
          i += 2;
          continue;
        }
        if (nxt === '(') {
          inParenInline = true;
          i += 2;
          continue;
        }
        if (nxt === ')') {
          inParenInline = false;
          i += 2;
          continue;
        }
        if (nxt === '$' || nxt === '\\' || nxt === '`') {
          i += 2;
          continue;
        }
        i++;
        continue;
      }
      if (ch === '$') {
        if (val[i + 1] === '$') {
          inDoubleDollar = !inDoubleDollar;
          i += 2;
          continue;
        }
        if (!inDoubleDollar) {
          if (inSingleDollar) {
            inSingleDollar = false;
          } else {
            const prevCh = i > start ? val[i - 1] : '';
            const prevOk = !prevCh || !/[0-9A-Za-z$]/.test(prevCh);
            const nextOk = pos === i + 1 || (i + 1 < lineEnd && !/\s/.test(val[i + 1]));
            let isCurrency = false;
            if (prevOk && nextOk) {
              const tail = val.slice(i, lineEnd);
              const cm = /^\$(\d[\d,.]*)(?:\s+[A-Za-z\u4e00-\u9fff@|$]|[，。；：、！？]|$)/.exec(tail);
              if (cm && pos > i + 1 + cm[1].length) {
                // Verify this `$100` cannot pair with a valid math-closing `$`
                let j = i + 1;
                let hasValidClose = false;
                while (j < lineEnd) {
                  if (val[j] === '\\') {
                    j += 2;
                    continue;
                  }
                  if (val[j] === '$' && val[j + 1] !== '$') {
                    const bCh = val[j - 1];
                    const aCh = j + 1 < lineEnd ? val[j + 1] : '';
                    hasValidClose = !/\s/.test(bCh) && !/[0-9]/.test(aCh);
                    break;
                  }
                  j++;
                }
                if (!hasValidClose) isCurrency = true;
              }
            }
            if (prevOk && nextOk && !isCurrency) {
              inSingleDollar = true;
            }
          }
        }
        i++;
        continue;
      }
      i++;
    }
    if (inInlineCode) return no;
    if (inBracketDisplay || inDoubleDollar || inParenInline || inSingleDollar) {
      return { inMath: true, multiline: false };
    }
    return no;
  }

  // ---------------------------------------------------------------------------
  // Exports
  // ---------------------------------------------------------------------------

  const DocModel = {
    version: '1.2.0',
    // Text & state
    DocText,
    EditorState,
    HistoryManager,
    normalizeNewlines,
    diffText,
    // Structure
    parseDocumentStructure,
    renumberOrderedListChanges,
    computeBlockLineRange,
    blockAtLine,
    blockAtPos,
    isListBlock,
    // Inline
    tokenizeInline,
    classifyLinkHref,
    findClosingSeq,
    // KaTeX / list / table helpers
    DEFAULT_KATEX_MACROS,
    MACRO_DEF_RE,
    createNoteMacros,
    parseIndentLevel,
    MAX_LIST_INDENT,
    UL_MARKERS,
    splitMarkdownTableRow,
    escapeHtml,
    // Commands
    deleteBackward,
    deleteForward,
    deleteRange,
    insertText,
    insertNewline,
    indentSelection,
    toggleFormat,
    toggleTodo,
    insertLineAfterBlock,
    getMathCaretContext,
  };

  root.NotebookEditor = root.NotebookEditor || {};
  root.NotebookEditor.DocModel = DocModel;
  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = DocModel;
  }
})();
