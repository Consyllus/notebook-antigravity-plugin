// Comprehensive unit tests for Module 1: editor/doc-model.js
// Run: node --test sidecars/notebook/tests/doc-model.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const docModelPath = path.join(here, '..', 'editor', 'doc-model.js');

await import(pathToFileURL(docModelPath).href);
const DM = globalThis.NotebookEditor?.DocModel;

const {
  DocText,
  EditorState,
  HistoryManager,
  parseDocumentStructure,
  renumberOrderedListChanges,
  computeBlockLineRange,
  tokenizeInline,
  DEFAULT_KATEX_MACROS,
  MACRO_DEF_RE,
  createNoteMacros,
  parseIndentLevel,
  MAX_LIST_INDENT,
  UL_MARKERS,
  splitMarkdownTableRow,
  deleteBackward,
  deleteForward,
  insertText,
  insertNewline,
  indentSelection,
  toggleFormat,
  toggleTodo,
  insertLineAfterBlock,
  getMathCaretContext,
} = DM;

function execCmd(state, tr) {
  assert.ok(tr, 'expected command to return a transaction');
  return state.apply(tr);
}

// ---------------------------------------------------------------------------
// 0. Module format & public API surface
// ---------------------------------------------------------------------------

test('doc-model.js is classic-script safe (no top-level ESM import/export) and exposes full API', () => {
  assert.ok(DM, 'globalThis.NotebookEditor.DocModel must be defined');
  const src = fs.readFileSync(docModelPath, 'utf8');
  // Strip block and line comments before checking for top-level import/export keywords
  const stripped = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/^\s*(?:import|export)\b/m.test(stripped), false, 'must not contain top-level import/export');

  for (const key of [
    'DocText',
    'EditorState',
    'HistoryManager',
    'parseDocumentStructure',
    'renumberOrderedListChanges',
    'computeBlockLineRange',
    'tokenizeInline',
    'DEFAULT_KATEX_MACROS',
    'MACRO_DEF_RE',
    'createNoteMacros',
    'parseIndentLevel',
    'MAX_LIST_INDENT',
    'UL_MARKERS',
    'splitMarkdownTableRow',
    'deleteBackward',
    'deleteForward',
    'insertText',
    'insertNewline',
    'indentSelection',
    'toggleFormat',
    'getMathCaretContext',
  ]) {
    assert.ok(key in DM, `missing export: ${key}`);
  }
});

// ---------------------------------------------------------------------------
// 1. DocText
// ---------------------------------------------------------------------------

test('DocText.from normalizes CRLF/CR, handles empty text, and indexes lines accurately', () => {
  const empty = DocText.from('');
  assert.equal(empty.text, '');
  assert.equal(empty.length, 0);
  assert.equal(empty.lineCount, 1);
  assert.deepEqual(Array.from(empty.lineOffsets), [0]);
  assert.deepEqual(empty.line(0), { index: 0, from: 0, to: 0, text: '' });
  assert.deepEqual(empty.lineAt(0), { index: 0, from: 0, to: 0, text: '', col: 0 });
  assert.deepEqual(empty.lineAt(-10), { index: 0, from: 0, to: 0, text: '', col: 0 });
  assert.deepEqual(empty.lineAt(99), { index: 0, from: 0, to: 0, text: '', col: 0 });

  const doc = DocText.from('alpha\r\nbeta\r\n\rgamma');
  assert.equal(doc.toString(), 'alpha\nbeta\n\ngamma');
  assert.equal(doc.lineCount, 4);
  assert.deepEqual(Array.from(doc.lineOffsets), [0, 6, 11, 12]);
  assert.deepEqual(doc.line(0), { index: 0, from: 0, to: 5, text: 'alpha' });
  assert.deepEqual(doc.line(1), { index: 1, from: 6, to: 10, text: 'beta' });
  assert.deepEqual(doc.line(2), { index: 2, from: 11, to: 11, text: '' });
  assert.deepEqual(doc.line(3), { index: 3, from: 12, to: 17, text: 'gamma' });

  // Binary search lineAt across every offset + out-of-bounds clamping
  assert.deepEqual(doc.lineAt(-5), { index: 0, from: 0, to: 5, text: 'alpha', col: 0 });
  assert.deepEqual(doc.lineAt(5), { index: 0, from: 0, to: 5, text: 'alpha', col: 5 });
  assert.deepEqual(doc.lineAt(6), { index: 1, from: 6, to: 10, text: 'beta', col: 0 });
  assert.deepEqual(doc.lineAt(11), { index: 2, from: 11, to: 11, text: '', col: 0 });
  assert.deepEqual(doc.lineAt(100), { index: 3, from: 12, to: 17, text: 'gamma', col: 5 });

  // posFromLineCol clamping
  assert.equal(doc.posFromLineCol(1, 2), 8);
  assert.equal(doc.posFromLineCol(1, 99), 10);
  assert.equal(doc.posFromLineCol(1, -3), 6);
  assert.equal(doc.posFromLineCol(99, 2), 14);
  assert.equal(doc.slice(6, 10), 'beta');
});

test('DocText.applyChanges applies single/multi changes, rejects overlaps, and maps positions', () => {
  const doc = DocText.from('0123456789');
  // Single pure insertion: check assoc = 1 vs assoc = -1
  const r1 = doc.applyChanges({ from: 5, to: 5, insert: 'XYZ' });
  assert.equal(r1.doc.text, '01234XYZ56789');
  assert.equal(r1.mapPos(5, 1), 8);
  assert.equal(r1.mapPos(5, -1), 5);
  assert.equal(r1.mapPos(4, 1), 4);
  assert.equal(r1.mapPos(6, 1), 9);

  // Non-overlapping array (passed unsorted)
  const r2 = doc.applyChanges([
    { from: 7, to: 9, insert: 'B' },
    { from: 1, to: 4, insert: 'AAAA' },
  ]);
  assert.equal(r2.doc.text, '0AAAA456B9');
  assert.equal(r2.mapPos(0), 0);
  assert.equal(r2.mapPos(1), 1);
  assert.equal(r2.mapPos(2, -1), 1);
  assert.equal(r2.mapPos(2, 1), 5);
  assert.equal(r2.mapPos(4), 5);
  assert.equal(r2.mapPos(7), 8);
  assert.equal(r2.mapPos(8, 1), 9);
  assert.equal(r2.mapPos(9), 9);
  assert.equal(r2.mapPos(10), 10);

  // Overlapping changes must throw RangeError
  assert.throws(
    () => doc.applyChanges([{ from: 2, to: 6, insert: 'a' }, { from: 5, to: 8, insert: 'b' }]),
    RangeError
  );
});

// ---------------------------------------------------------------------------
// 2. parseDocumentStructure, OL renumbering, computeBlockLineRange & helpers
// ---------------------------------------------------------------------------

test('KaTeX macros, list indent helper, and splitMarkdownTableRow match Notebook rules', () => {
  assert.equal(MAX_LIST_INDENT, 6);
  assert.deepEqual(UL_MARKERS, ['•', '◦', '▪']);
  assert.equal(DEFAULT_KATEX_MACROS['\\dd'], '\\mathop{}\\!\\mathrm{d}');
  const m1 = createNoteMacros();
  m1['\\foo'] = 'bar';
  assert.equal('\\foo' in DEFAULT_KATEX_MACROS, false, 'DEFAULT_KATEX_MACROS stays immutable');
  assert.equal(MACRO_DEF_RE.test('\\newcommand{\\RR}{\\mathbb{R}}'), true);
  assert.equal(MACRO_DEF_RE.test('\\alpha + \\beta'), false);

  assert.equal(parseIndentLevel(''), 0);
  assert.equal(parseIndentLevel(' '), 1);
  assert.equal(parseIndentLevel('  '), 1);
  assert.equal(parseIndentLevel('\t'), 1);
  assert.equal(parseIndentLevel('    '), 2);
  assert.equal(parseIndentLevel('                    '), 6);

  const cells = splitMarkdownTableRow('| `a|b` | $x|y$ | \\[u|v\\] | a\\|b | plain |');
  assert.deepEqual(cells, ['`a|b`', '$x|y$', '\\[u|v\\]', 'a|b', 'plain']);
});

test('parseDocumentStructure parses all single-line and multi-line block types with exact offsets', () => {
  const md = [
    '# Heading 1',          // 0
    '#### Heading 4',       // 1
    '> Quoted line',        // 2
    '>Tight quote',         // 3
    '---',                  // 4
    '- [ ] Todo open',      // 5
    '  - [X] Todo done',    // 6
    '- Bullet 0',           // 7
    '    * Bullet 2',       // 8
    '1. First',             // 9
    '9. Second',            // 10
    '$$ E = mc^2 $$',       // 11
    '\\[ a + b \\]',        // 12
    '$$',                   // 13
    'x^2 + y^2 = z^2',      // 14
    '$$',                   // 15
    '\\[',                  // 16
    '\\int_0^1 f(x)\\dd x', // 17
    '\\]',                  // 18
    '| col1 | col2 |',      // 19
    '| :--- | ---: |',      // 20
    '| v1   | v2   |',      // 21
    '```python',            // 22
    'def f():',             // 23
    '    return 1',         // 24
    '```',                  // 25
    'Plain paragraph',      // 26
  ].join('\n');

  const doc = DocText.from(md);
  const st = parseDocumentStructure(doc);

  // Every line 0..lineCount-1 maps cleanly to its enclosing block
  assert.equal(st.lineToBlock.length, doc.lineCount);
  for (let li = 0; li < doc.lineCount; li++) {
    const bi = st.lineToBlock[li];
    const b = st.blocks[bi];
    assert.ok(b && li >= b.startLine && li <= b.endLine, `line ${li} mapped to valid block`);
  }

  const byStart = (line) => st.blocks[st.lineToBlock[line]];

  const h1 = byStart(0);
  assert.equal(h1.type, 'h1');
  assert.equal(h1.level, 1);
  assert.equal(doc.slice(h1.prefixFrom, h1.prefixTo), '# ');
  assert.equal(doc.slice(h1.contentFrom, h1.contentTo), 'Heading 1');

  const h4 = byStart(1);
  assert.equal(h4.type, 'h4');
  assert.equal(h4.level, 4);
  assert.equal(doc.slice(h4.contentFrom, h4.contentTo), 'Heading 4');

  const q1 = byStart(2);
  assert.equal(q1.type, 'quote');
  assert.equal(doc.slice(q1.prefixFrom, q1.prefixTo), '> ');
  assert.equal(doc.slice(q1.contentFrom, q1.contentTo), 'Quoted line');

  const q2 = byStart(3);
  assert.equal(q2.type, 'quote');
  assert.equal(doc.slice(q2.prefixFrom, q2.prefixTo), '>');
  assert.equal(doc.slice(q2.contentFrom, q2.contentTo), 'Tight quote');

  assert.equal(byStart(4).type, 'hr');

  const td0 = byStart(5);
  assert.equal(td0.type, 'todo');
  assert.equal(td0.indent, 0);
  assert.equal(td0.checked, false);
  assert.equal(doc.slice(td0.checkboxFrom, td0.checkboxTo), '[ ]');
  assert.equal(doc.slice(td0.contentFrom, td0.contentTo), 'Todo open');

  const td1 = byStart(6);
  assert.equal(td1.type, 'todo');
  assert.equal(td1.indent, 1);
  assert.equal(td1.checked, true);
  assert.equal(doc.slice(td1.checkboxFrom, td1.checkboxTo), '[X]');
  assert.equal(doc.slice(td1.contentFrom, td1.contentTo), 'Todo done');

  const ul2 = byStart(8);
  assert.equal(ul2.type, 'ul');
  assert.equal(ul2.indent, 2);
  assert.equal(doc.slice(ul2.contentFrom, ul2.contentTo), 'Bullet 2');

  const ol1 = byStart(9);
  const ol2 = byStart(10);
  assert.equal(ol1.type, 'ol');
  assert.equal(ol1.displayNum, 1);
  assert.equal(ol2.type, 'ol');
  assert.equal(ol2.num, 9);
  assert.equal(ol2.displayNum, 2);

  const sm1 = byStart(11);
  assert.equal(sm1.type, 'math');
  assert.equal(sm1.singleLine, true);
  assert.equal(sm1.delim, '$$');
  assert.equal(doc.slice(sm1.innerFrom, sm1.innerTo), sm1.innerText);
  assert.equal(sm1.innerText.trim(), 'E = mc^2');

  const sm2 = byStart(12);
  assert.equal(sm2.type, 'math');
  assert.equal(sm2.singleLine, true);
  assert.equal(sm2.delim, '\\[');
  assert.equal(sm2.innerText.trim(), 'a + b');

  const mm1 = byStart(13);
  assert.equal(mm1.type, 'math');
  assert.equal(mm1.singleLine, false);
  assert.equal(mm1.delim, '$$');
  assert.equal(mm1.startLine, 13);
  assert.equal(mm1.endLine, 15);
  assert.equal(mm1.innerText, 'x^2 + y^2 = z^2');
  assert.equal(doc.slice(mm1.innerFrom, mm1.innerTo), 'x^2 + y^2 = z^2');

  const mm2 = byStart(16);
  assert.equal(mm2.type, 'math');
  assert.equal(mm2.singleLine, false);
  assert.equal(mm2.delim, '\\[');
  assert.equal(mm2.innerText, '\\int_0^1 f(x)\\dd x');

  const tbl = byStart(19);
  assert.equal(tbl.type, 'table');
  assert.equal(tbl.startLine, 19);
  assert.equal(tbl.endLine, 21);
  assert.equal(tbl.rawText, '| col1 | col2 |\n| :--- | ---: |\n| v1   | v2   |');

  const code = byStart(22);
  assert.equal(code.type, 'code');
  assert.equal(code.lang, 'python');
  assert.equal(code.openFenceLine, 22);
  assert.equal(code.closeFenceLine, 25);
  assert.equal(code.codeText, 'def f():\n    return 1');

  const p = byStart(26);
  assert.equal(p.type, 'p');
  assert.equal(p.prefixFrom, p.from);
  assert.equal(p.prefixTo, p.from);
  assert.equal(p.contentFrom, p.from);
  assert.equal(p.contentTo, p.to);
});

test('renumberOrderedListChanges maintains independent per-indent counters across nested lists', () => {
  const md = [
    '5. top one',
    '  9. sub one',
    '  9. sub two',
    '    3. deep one',
    '  - bullet resets indent 1 ol only',
    '  7. sub restarted',
    '8. top two (persists across nested items!)',
    '- top bullet resets indent 0 ol',
    '4. top restarted',
    '',
    '9. after paragraph break',
  ].join('\n');

  const doc = DocText.from(md);
  const st = parseDocumentStructure(doc);
  const changes = renumberOrderedListChanges(doc, st);
  const fixed = doc.applyChanges(changes).doc;

  assert.equal(
    fixed.text,
    [
      '1. top one',
      '  1. sub one',
      '  2. sub two',
      '    1. deep one',
      '  - bullet resets indent 1 ol only',
      '  1. sub restarted',
      '2. top two (persists across nested items!)',
      '- top bullet resets indent 0 ol',
      '1. top restarted',
      '',
      '1. after paragraph break',
    ].join('\n')
  );
  assert.deepEqual(renumberOrderedListChanges(fixed), []);
});

test('computeBlockLineRange returns 1-based line numbers and trims trailing blank block', () => {
  const md = ['# Title', '```js', 'a()', '```', 'tail line', ''].join('\n');
  const doc = DocText.from(md);
  const st = parseDocumentStructure(doc);
  // Blocks: 0=h1 (line 1), 1=code (lines 2..4), 2=p (line 5), 3=empty p (line 6)
  const r1 = computeBlockLineRange(doc, st, 1, 3);
  assert.deepEqual(r1, {
    startBlockIdx: 1,
    endBlockIdx: 3,
    startLine: 2,
    endLine: 5,
    selectedText: '```js\na()\n```\ntail line',
  });

  // Single empty block selected stays on its own line
  const r2 = computeBlockLineRange(doc, st, 3, 3);
  assert.deepEqual(r2, {
    startBlockIdx: 3,
    endBlockIdx: 3,
    startLine: 6,
    endLine: 6,
    selectedText: '',
  });
});

// ---------------------------------------------------------------------------
// 3. tokenizeInline (exact raw offsets, currency vs math, links, nested emphasis)
// ---------------------------------------------------------------------------

function assertTokenPartition(fullDocText, base, textSlice, tokens) {
  let cursor = base;
  for (const tok of tokens) {
    assert.equal(tok.rawFrom, cursor, `contiguous rawFrom at ${cursor}`);
    assert.ok(tok.rawTo > tok.rawFrom, 'non-empty token');
    cursor = tok.rawTo;
    if (tok.type === 'text') {
      assert.equal(fullDocText.slice(tok.rawFrom, tok.rawTo), tok.text);
    }
  }
  assert.equal(cursor, base + textSlice.length, 'tokens cover entire slice');
}

test('tokenizeInline distinguishes $100 currency from $x^2$, $$..$$, \\(..\\), \\[..\\], and \\$', () => {
  const line1 = 'Budget is $100 and $200 ($100-$200, US$50), escaped \\$5, math $x^2 + 1$ & $$a+b$$!';
  const base = 20;
  const full = 'x'.repeat(base) + line1;
  const toks = tokenizeInline(line1, base);
  assertTokenPartition(full, base, line1, toks);

  const mathToks = toks.filter((t) => t.type === 'math_inline');
  assert.equal(mathToks.length, 2);
  assert.equal(mathToks[0].tex, 'x^2 + 1');
  assert.equal(mathToks[0].displayMode, false);
  assert.equal(full.slice(mathToks[0].rawFrom, mathToks[0].rawTo), '$x^2 + 1$');
  assert.equal(full.slice(mathToks[0].innerFrom, mathToks[0].innerTo), 'x^2 + 1');

  assert.equal(mathToks[1].tex, 'a+b');
  assert.equal(mathToks[1].displayMode, true);
  assert.equal(full.slice(mathToks[1].rawFrom, mathToks[1].rawTo), '$$a+b$$');

  const escToks = toks.filter((t) => t.type === 'escaped');
  assert.equal(escToks.length, 1);
  assert.equal(escToks[0].char, '$');
  assert.equal(full.slice(escToks[0].rawFrom, escToks[0].rawTo), '\\$');

  const line2 = 'Paren \\(u+v\\) and bracket \\[m+n\\] and dollar-escape $\\$9$';
  const toks2 = tokenizeInline(line2, 0);
  const m2 = toks2.filter((t) => t.type === 'math_inline');
  assert.deepEqual(
    m2.map((t) => ({ tex: t.tex, display: t.displayMode, raw: line2.slice(t.rawFrom, t.rawTo) })),
    [
      { tex: 'u+v', display: false, raw: '\\(u+v\\)' },
      { tex: 'm+n', display: true, raw: '\\[m+n\\]' },
      { tex: '\\$9', display: false, raw: '$\\$9$' },
    ]
  );
});

test('tokenizeInline parses conversation://, file://, https://, mailto: links & nested label tokens', () => {
  const s =
    'See [Chat **bold** $x$](conversation://916f1bed-4d7c), [Note](file:///C:/a/b.md), ' +
    '[Wiki](https://en.wikipedia.org/wiki/Markdown_(markup)), [Mail](mailto:a@b.co), and [bad](javascript:alert(1))';
  const base = 10;
  const full = '0123456789' + s;
  const toks = tokenizeInline(s, base);
  assertTokenPartition(full, base, s, toks);

  const links = toks.filter((t) => t.type === 'link');
  assert.equal(links.length, 4, 'javascript: scheme must remain plain text');
  assert.deepEqual(
    links.map((l) => l.linkKind),
    ['conv', 'file', 'external', 'external']
  );
  assert.equal(links[0].href, 'conversation://916f1bed-4d7c');
  assert.equal(full.slice(links[0].labelFrom, links[0].labelTo), 'Chat **bold** $x$');
  assertTokenPartition(full, links[0].labelFrom, links[0].labelText, links[0].labelTokens);
  assert.deepEqual(
    links[0].labelTokens.map((t) => t.type),
    ['text', 'bold', 'text', 'math_inline']
  );
  assert.equal(links[2].href, 'https://en.wikipedia.org/wiki/Markdown_(markup)');
});

test('tokenizeInline handles code_span, nested emphasis, intra-span operators, and emojis', () => {
  const s =
    '🎉 `code *not* $1` **bold *em* and 2 * 3** *it **b** end* __my_var__ ***bi*** ~~approx ~5~~ ****';
  const toks = tokenizeInline(s, 0);
  assertTokenPartition(s, 0, s, toks);

  const byType = (tp) => toks.filter((t) => t.type === tp);
  assert.equal(byType('code_span')[0].code, 'code *not* $1');
  assert.equal(byType('bold_italic')[0].markerLen, 3);
  assert.equal(s.slice(byType('bold_italic')[0].innerFrom, byType('bold_italic')[0].innerTo), 'bi');

  const bolds = byType('bold');
  assert.equal(bolds.length, 2);
  assert.equal(s.slice(bolds[0].innerFrom, bolds[0].innerTo), 'bold *em* and 2 * 3');
  assert.equal(bolds[0].children.some((c) => c.type === 'italic'), true);
  assert.equal(s.slice(bolds[1].innerFrom, bolds[1].innerTo), 'my_var');

  const italics = byType('italic');
  assert.equal(italics.length, 1);
  assert.equal(s.slice(italics[0].innerFrom, italics[0].innerTo), 'it **b** end');
  assert.equal(italics[0].children.some((c) => c.type === 'bold'), true);

  const strikes = byType('strike');
  assert.equal(strikes.length, 1);
  assert.equal(s.slice(strikes[0].innerFrom, strikes[0].innerTo), 'approx ~5');
  assert.ok(toks.at(-1).type === 'text' && toks.at(-1).text.endsWith('****'));
});

// ---------------------------------------------------------------------------
// 4. HistoryManager (400ms coalescing, discrete non-typing annotations, undo/redo)
// ---------------------------------------------------------------------------

test('HistoryManager coalesces typing within 400ms and keeps discrete actions separate', () => {
  const hist = new HistoryManager();
  let st = EditorState.create('', { anchor: 0, head: 0 });
  let t = 1000;

  for (const ch of ['h', 'e', 'l', 'l', 'o']) {
    const tr = insertText(st, ch, 'typing');
    const next = st.apply(tr);
    hist.record(st, next, tr, t);
    st = next;
    t += 100; // within 400ms window
  }
  assert.equal(st.markdown, 'hello');
  assert.equal(hist.undoStack.length, 1, 'burst typing within 400ms coalesces into 1 step');

  // Pause > 400ms starts a new undo group
  t += 500;
  for (const ch of [' ', 'w']) {
    const tr = insertText(st, ch, 'typing');
    const next = st.apply(tr);
    hist.record(st, next, tr, t);
    st = next;
    t += 50;
  }
  assert.equal(hist.undoStack.length, 2);

  // Discrete annotations NEVER coalesce even at +10ms
  for (const ann of ['enter', 'paste', 'format', 'trigger', 'cut', 'delete-range']) {
    const tr = insertText(st, 'x', ann);
    const next = st.apply(tr);
    hist.record(st, next, tr, t + 10);
    st = next;
    t += 10;
  }
  assert.equal(hist.undoStack.length, 8);

  // Undo all the way back to empty and redo back
  for (let k = 0; k < 6; k++) st = hist.undo(st);
  assert.equal(st.markdown, 'hello w');
  st = hist.undo(st);
  assert.equal(st.markdown, 'hello');
  st = hist.undo(st);
  assert.equal(st.markdown, '');
  assert.equal(hist.undo(st), null);

  st = hist.redo(st);
  assert.equal(st.markdown, 'hello');
  st = hist.redo(st);
  assert.equal(st.markdown, 'hello w');

  // New edit clears redo stack
  const trNew = insertText(st, '!', 'typing');
  const nextNew = st.apply(trNew);
  hist.record(st, nextNew, trNew, t + 1000);
  assert.equal(hist.redo(nextNew), null);

  hist.clear();
  assert.equal(hist.canUndo, false);
  assert.equal(hist.canRedo, false);
});

// ---------------------------------------------------------------------------
// 5. Editing commands & primary multi-line deletion regression
// ---------------------------------------------------------------------------

test('Multi-line [from, to] deletion across 10 paragraphs (Backspace & Delete + single-step undo)', () => {
  const lines = [
    'decline',
    'decline',
    'of manufacturing',
    'and',
    'the',
    'increase',
    'in the number of people',
    'who',
    'work',
    'in services',
  ];
  const md = lines.join('\n');

  // 1) Full 10-line selection (backward drag head < anchor) + Backspace
  const hist = new HistoryManager();
  const s0 = EditorState.create(md, { anchor: md.length, head: 0 });
  const trBack = deleteBackward(s0);
  assert.equal(trBack.annotation, 'delete-range');
  const s1 = s0.apply(trBack);
  hist.record(s0, s1, trBack, 100);
  assert.equal(s1.markdown, '');
  assert.deepEqual(s1.selection, { anchor: 0, head: 0 });

  const undone = hist.undo(s1);
  assert.equal(undone.markdown, md);
  assert.deepEqual(undone.selection, { anchor: md.length, head: 0 });

  // 2) Partial cross-line selection: "of [manufacturing\nand\nthe\nin]crease" + Delete
  const from = md.indexOf('manufacturing');
  const to = md.indexOf('crease');
  const sPartial = EditorState.create(md, { anchor: from, head: to });
  const trFwd = deleteForward(sPartial);
  assert.equal(trFwd.annotation, 'delete-range');
  const sAfter = sPartial.apply(trFwd);
  assert.equal(sAfter.doc.line(2).text, 'of crease');
  assert.deepEqual(sAfter.selection, { anchor: from, head: from });

  // 3) Cross-line deletion inside an ordered list renumbers remaining items in one step
  const olMd = '1. first\n2. second\n3. third\n4. fourth';
  const olState = EditorState.create(olMd, {
    anchor: olMd.indexOf('2. second'),
    head: olMd.indexOf('4. fourth'),
  });
  const olNext = execCmd(olState, deleteBackward(olState));
  assert.equal(olNext.markdown, '1. first\n2. fourth');
});

test('deleteBackward & deleteForward handle $|$, list outdent/strip, hr, blocks, and emoji surrogates', () => {
  // Empty $|$ pair inline and on standalone line
  let st = EditorState.create('cost $$ ok', { anchor: 6, head: 6 });
  st = execCmd(st, deleteBackward(st));
  assert.equal(st.markdown, 'cost  ok');
  assert.deepEqual(st.selection, { anchor: 5, head: 5 });

  let standaloneDollar = EditorState.create('$$', { anchor: 1, head: 1 });
  standaloneDollar = execCmd(standaloneDollar, deleteBackward(standaloneDollar));
  assert.equal(standaloneDollar.markdown, '');

  // Indented list at contentFrom -> outdent first, then strip prefix + renumber OL
  let listSt = EditorState.create('1. one\n  1. nested\n2. two', { anchor: 12, head: 12 });
  listSt = execCmd(listSt, deleteBackward(listSt));
  assert.equal(listSt.markdown, '1. one\n2. nested\n3. two');
  listSt = execCmd(listSt, deleteBackward(listSt));
  assert.equal(listSt.markdown, '1. one\nnested\n1. two');

  // Heading prefix strip at contentFrom
  let hSt = EditorState.create('## Title', { anchor: 3, head: 3 });
  hSt = execCmd(hSt, deleteBackward(hSt));
  assert.equal(hSt.markdown, 'Title');
  assert.deepEqual(hSt.selection, { anchor: 0, head: 0 });

  // Col 0 after hr deletes the hr block
  let hrSt = EditorState.create('---\nAfter', { anchor: 4, head: 4 });
  hrSt = execCmd(hrSt, deleteBackward(hrSt));
  assert.equal(hrSt.markdown, 'After');
  assert.deepEqual(hrSt.selection, { anchor: 0, head: 0 });

  // deleteForward at end of line before prefixed block strips prefix when joining
  let joinSt = EditorState.create('Hello\n## World', { anchor: 5, head: 5 });
  joinSt = execCmd(joinSt, deleteForward(joinSt));
  assert.equal(joinSt.markdown, 'HelloWorld');

  // Surrogate-pair emoji deletion (backward and forward)
  const emoji = 'A😀B'; // length 4: 'A'(0), high(1), low(2), 'B'(3)
  const backEmoji = execCmd(EditorState.create(emoji, { anchor: 3, head: 3 }), deleteBackward(EditorState.create(emoji, { anchor: 3, head: 3 })));
  assert.equal(backEmoji.markdown, 'AB');
  assert.deepEqual(backEmoji.selection, { anchor: 1, head: 1 });

  const fwdEmoji = execCmd(EditorState.create(emoji, { anchor: 1, head: 1 }), deleteForward(EditorState.create(emoji, { anchor: 1, head: 1 })));
  assert.equal(fwdEmoji.markdown, 'AB');
  assert.deepEqual(fwdEmoji.selection, { anchor: 1, head: 1 });
});

test('insertNewline handles fences (```lang, $$, \\[, $$|$$), hr, and list/todo/quote continuation & exit', () => {
  // Fenced code block auto-close with caret inside
  let codeSt = EditorState.create('```ts', { anchor: 5, head: 5 });
  codeSt = execCmd(codeSt, insertNewline(codeSt));
  assert.equal(codeSt.markdown, '```ts\n\n```');
  assert.deepEqual(codeSt.selection, { anchor: 6, head: 6 });

  // $$ and \[ fence auto-close + $$|$$ split
  let mathSt = EditorState.create('$$', { anchor: 2, head: 2 });
  mathSt = execCmd(mathSt, insertNewline(mathSt));
  assert.equal(mathSt.markdown, '$$\n\n$$');
  assert.deepEqual(mathSt.selection, { anchor: 3, head: 3 });

  let bracketSt = EditorState.create('\\[', { anchor: 2, head: 2 });
  bracketSt = execCmd(bracketSt, insertNewline(bracketSt));
  assert.equal(bracketSt.markdown, '\\[\n\n\\]');
  assert.deepEqual(bracketSt.selection, { anchor: 3, head: 3 });

  let pairSt = EditorState.create('$$$$', { anchor: 2, head: 2 });
  pairSt = execCmd(pairSt, insertNewline(pairSt));
  assert.equal(pairSt.markdown, '$$\n\n$$');
  assert.deepEqual(pairSt.selection, { anchor: 3, head: 3 });

  // --- -> hr + new line
  let hrSt = EditorState.create('---', { anchor: 3, head: 3 });
  hrSt = execCmd(hrSt, insertNewline(hrSt));
  assert.equal(hrSt.markdown, '---\n');
  assert.equal(hrSt.structure.blocks[0].type, 'hr');
  assert.deepEqual(hrSt.selection, { anchor: 4, head: 4 });

  // Ordered list continuation + renumber subsequent items, then empty Enter exits to p
  let olSt = EditorState.create('1. alpha\n2. gamma', { anchor: 8, head: 8 });
  olSt = execCmd(olSt, insertNewline(olSt));
  assert.equal(olSt.markdown, '1. alpha\n2. \n3. gamma');
  assert.deepEqual(olSt.selection, { anchor: 12, head: 12 });
  // Empty item Enter -> exits to paragraph and renumbers '3. gamma' -> '1. gamma'
  olSt = execCmd(olSt, insertNewline(olSt));
  assert.equal(olSt.markdown, '1. alpha\n\n1. gamma');

  // Todo continuation creates unchecked '- [ ] '
  let tdSt = EditorState.create('- [x] done', { anchor: 10, head: 10 });
  tdSt = execCmd(tdSt, insertNewline(tdSt));
  assert.equal(tdSt.markdown, '- [x] done\n- [ ] ');

  // Nested empty list item outdents before exiting
  let nestedUl = EditorState.create('  - ', { anchor: 4, head: 4 });
  nestedUl = execCmd(nestedUl, insertNewline(nestedUl));
  assert.equal(nestedUl.markdown, '- ');
  nestedUl = execCmd(nestedUl, insertNewline(nestedUl));
  assert.equal(nestedUl.markdown, '');
});

test('indentSelection, toggleFormat, toggleTodo, and insertLineAfterBlock', () => {
  // Multi-line OL indent/outdent clamped at MAX_LIST_INDENT = 6 + renumbering
  let st = EditorState.create('1. a\n2. b\n3. c', { anchor: 5, head: 9 });
  st = execCmd(st, indentSelection(st, false));
  assert.equal(st.markdown, '1. a\n  1. b\n2. c');
  st = execCmd(st, indentSelection(st, true));
  assert.equal(st.markdown, '1. a\n2. b\n3. c');

  // Non-list Tab inserts 2 spaces
  let pSt = EditorState.create('hello', { anchor: 0, head: 0 });
  pSt = execCmd(pSt, indentSelection(pSt, false));
  assert.equal(pSt.markdown, '  hello');
  pSt = execCmd(pSt, indentSelection(pSt, true));
  assert.equal(pSt.markdown, 'hello');

  // Line format toggle (h1, h2, quote, list, ol, todo)
  let fmt = EditorState.create('Title', { anchor: 2, head: 2 });
  fmt = execCmd(fmt, toggleFormat(fmt, 'h1'));
  assert.equal(fmt.markdown, '# Title');
  fmt = execCmd(fmt, toggleFormat(fmt, 'h2'));
  assert.equal(fmt.markdown, '## Title');
  fmt = execCmd(fmt, toggleFormat(fmt, 'h2'));
  assert.equal(fmt.markdown, 'Title');
  fmt = execCmd(fmt, toggleFormat(fmt, 'todo'));
  assert.equal(fmt.markdown, '- [ ] Title');
  fmt = execCmd(fmt, toggleTodo(fmt, 0));
  assert.equal(fmt.markdown, '- [x] Title');

  // Inline format toggle: empty fallback, wrap, unwrap
  let inf = EditorState.create('', { anchor: 0, head: 0 });
  inf = execCmd(inf, toggleFormat(inf, 'bold', { boldFallback: '加粗' }));
  assert.equal(inf.markdown, '**加粗**');
  assert.deepEqual(inf.selection, { anchor: 2, head: 4 });
  inf = execCmd(inf, toggleFormat(inf, 'bold'));
  assert.equal(inf.markdown, '加粗');
  assert.deepEqual(inf.selection, { anchor: 0, head: 2 });

  // Ctrl+Enter escape after block
  let codeBlk = EditorState.create('```js\nx()\n```', { anchor: 7, head: 7 });
  codeBlk = execCmd(codeBlk, insertLineAfterBlock(codeBlk));
  assert.equal(codeBlk.markdown, '```js\nx()\n```\n');
  assert.deepEqual(codeBlk.selection, { anchor: 14, head: 14 });
});

test('getMathCaretContext detects inline/block math and ignores code, escapes, and $100 currency', () => {
  const check = (md, pos) => {
    const doc = DocText.from(md);
    const st = parseDocumentStructure(doc);
    return getMathCaretContext(doc, st, { anchor: pos, head: pos });
  };

  assert.deepEqual(check('plain $x + 1$ end', 9), { inMath: true, multiline: false });
  assert.deepEqual(check('plain $x + 1$ end', 15), { inMath: false, multiline: false });
  assert.deepEqual(check('inline $$a+b$$ end', 10), { inMath: true, multiline: false });
  assert.deepEqual(check('inline \\(a+b\\) end', 10), { inMath: true, multiline: false });
  assert.deepEqual(check('$$\na + b\n$$', 5), { inMath: true, multiline: true });
  assert.deepEqual(check('$$ a + b $$', 5), { inMath: true, multiline: false });
  assert.deepEqual(check('$$', 1), { inMath: true, multiline: false });
  assert.deepEqual(check('`$x + 1$`', 4), { inMath: false, multiline: false });
  assert.deepEqual(check('```js\n$x$\n```', 7), { inMath: false, multiline: false });
  assert.deepEqual(check('escaped \\$100 and more', 18), { inMath: false, multiline: false });
  assert.deepEqual(check('Price is $100 and ||', 20), { inMath: false, multiline: false });
  assert.deepEqual(check('预算 $100，买苹果、', 12), { inMath: false, multiline: false });
  assert.deepEqual(check('Price is $100 and $\\alpha', 25), { inMath: true, multiline: false });
});
