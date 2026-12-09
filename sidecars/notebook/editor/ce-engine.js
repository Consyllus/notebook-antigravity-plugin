/* ==========================================================================
 * Notebook Editor - Module 3: ce-engine.js
 * Controlled contenteditable view controller, beforeinput / clipboard /
 * keydown interceptor, Chinese IME bridge, smart shortcuts (￥￥, ··, ||, @@)
 * and native-range KaTeX autocomplete engine.
 *
 * Browser-safe classic-script IIFE (no ES module syntax). Exposes:
 *   globalThis.NotebookEditor.CeEngine = { createEditor, renderKatexHtml, renderTableHtml, ... }
 * Consumes globalThis.NotebookEditor.DocModel and .SegmentMap at call time.
 * ========================================================================== */
(function (root) {
  'use strict';

  const NE = (root.NotebookEditor = root.NotebookEditor || {});

  function DMod() {
    const dm = NE.DocModel;
    if (!dm) throw new Error('[ce-engine] NotebookEditor.DocModel is not loaded');
    return dm;
  }

  function SMap() {
    const sm = NE.SegmentMap;
    if (!sm) throw new Error('[ce-engine] NotebookEditor.SegmentMap is not loaded');
    return sm;
  }

  // -------------------------------------------------------------------------
  // Defaults & i18n fallbacks
  // -------------------------------------------------------------------------

  const DEFAULT_I18N = {
    phFirstLine:
      'Start typing to take notes — type @@ to share context, or || to link current chat…',
    boldFallback: 'bold text',
    italicFallback: 'italic text',
    codeLeaveHint: 'Ctrl+Enter to leave code block',
    mathLeaveHint: 'Ctrl+Enter to leave math block',
    mathPreviewEmpty: 'Live LaTeX preview appears here',
    phMath: 'Enter LaTeX math formula…',
    fileLinkTitle: 'Open linked file',
    convLinkTitle: (shortId) => `Switch to conversation (${shortId}…)`,
  };

  let activeT = defaultT;

  function defaultT(key, ...args) {
    const entry = DEFAULT_I18N[key];
    if (typeof entry === 'function') return entry(...args);
    return entry !== undefined ? entry : key;
  }

  function safeT(t, key, ...args) {
    try {
      const v = t(key, ...args);
      if (v === undefined || v === null || v === key) return defaultT(key, ...args);
      return v;
    } catch {
      return defaultT(key, ...args);
    }
  }

  // -------------------------------------------------------------------------
  // KaTeX + Table HTML Renderers (ported from Notebook v1.1.2)
  // -------------------------------------------------------------------------

  const FALLBACK_KATEX_MACROS = Object.freeze({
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

  const FALLBACK_MACRO_DEF_RE =
    /\\(?:gdef|xdef|def|newcommand|renewcommand|providecommand|DeclareMathOperator)\b/;

  function macroDefRe() {
    const dm = NE.DocModel;
    return (dm && dm.MACRO_DEF_RE) || FALLBACK_MACRO_DEF_RE;
  }

  function createNoteMacros() {
    const dm = NE.DocModel;
    if (dm && typeof dm.createNoteMacros === 'function') return dm.createNoteMacros();
    return { ...FALLBACK_KATEX_MACROS };
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderKatexHtml(tex, displayMode, macros) {
    const cleanTex = String(tex || '').trim();
    if (!cleanTex) return '';
    const katex = root.katex;
    if (typeof katex === 'undefined' || !katex) {
      const delim = displayMode ? '$$' : '$';
      return `<code class="math-fallback">${escapeHtml(`${delim}${cleanTex}${delim}`)}</code>`;
    }
    const targetMacros = macros || createNoteMacros();
    const hasMacroDef = macroDefRe().test(cleanTex);
    try {
      return katex.renderToString(cleanTex, {
        displayMode: Boolean(displayMode),
        throwOnError: false,
        errorColor: '#d14343',
        strict: 'ignore',
        trust: false,
        globalGroup: hasMacroDef,
        macros: targetMacros,
      });
    } catch {
      return `<code class="math-fallback">${escapeHtml(cleanTex)}</code>`;
    }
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

  function extractInlineMathTokens(str, mathTokens, macros) {
    let out = '';
    let i = 0;
    const len = str.length;
    while (i < len) {
      if (str[i] === '\\') {
        if (str.startsWith('\\\\', i)) {
          out += '\\\\';
          i += 2;
          continue;
        }
        if (str.startsWith('\\$', i)) {
          out += '\u0000ESCAPED_DOLLAR\u0000';
          i += 2;
          continue;
        }
        if (str.startsWith('\\[', i)) {
          const endIdx = findClosingSeq(str, i + 2, '\\]');
          if (endIdx !== -1) {
            const inner = str.slice(i + 2, endIdx);
            if (inner.trim()) {
              const tokenIdx = mathTokens.length;
              mathTokens.push(
                `<span class="math-inline-display">${renderKatexHtml(inner, true, macros)}</span>`
              );
              out += `\u0000MATH${tokenIdx}\u0000`;
              i = endIdx + 2;
              continue;
            }
          }
        }
        if (str.startsWith('\\(', i)) {
          const endIdx = findClosingSeq(str, i + 2, '\\)');
          if (endIdx !== -1) {
            const inner = str.slice(i + 2, endIdx);
            if (inner.trim()) {
              const tokenIdx = mathTokens.length;
              mathTokens.push(renderKatexHtml(inner, false, macros));
              out += `\u0000MATH${tokenIdx}\u0000`;
              i = endIdx + 2;
              continue;
            }
          }
        }
        out += '\\';
        i++;
        continue;
      }
      if (str.startsWith('$$', i) && str[i + 2] !== '$') {
        const endIdx = findClosingSeq(str, i + 2, '$$');
        if (endIdx !== -1) {
          const inner = str.slice(i + 2, endIdx);
          if (inner.trim()) {
            const tokenIdx = mathTokens.length;
            mathTokens.push(
              `<span class="math-inline-display">${renderKatexHtml(inner, true, macros)}</span>`
            );
            out += `\u0000MATH${tokenIdx}\u0000`;
            i = endIdx + 2;
            continue;
          }
        }
      }
      if (str[i] === '$' && str[i + 1] !== '$') {
        const prevCh = i > 0 ? str[i - 1] : '';
        const nextCh = i + 1 < len ? str[i + 1] : '';
        const prevOk = !prevCh || !/[0-9A-Za-z$]/.test(prevCh);
        const nextOk = Boolean(nextCh) && !/\s/.test(nextCh);
        if (prevOk && nextOk) {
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
              if (!/\s/.test(beforeClose) && !/[0-9]/.test(afterClose)) {
                matchedEnd = j;
              }
              break;
            }
            j++;
          }
          if (matchedEnd !== -1) {
            const inner = str.slice(i + 1, matchedEnd);
            if (inner.trim()) {
              const tokenIdx = mathTokens.length;
              mathTokens.push(renderKatexHtml(inner, false, macros));
              out += `\u0000MATH${tokenIdx}\u0000`;
              i = matchedEnd + 1;
              continue;
            }
          }
        }
      }
      out += str[i];
      i++;
    }
    return out.replace(/\u0000ESCAPED_DOLLAR\u0000/g, '$');
  }

  function formatInlineEmphasis(escaped) {
    let out = escaped;
    out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    return out;
  }

  function buildMarkdownAnchorHtml(rawLabel, rawHref) {
    const href = String(rawHref || '').trim();
    const labelHtml = formatInlineEmphasis(escapeHtml(rawLabel));
    const convMatch = href.match(/^conversation:\/\/([A-Za-z0-9_-]+)\/?(?:#[^\s]*)?$/i);
    if (convMatch) {
      const convId = convMatch[1];
      const tip = escapeHtml(safeT(activeT, 'convLinkTitle', convId.slice(0, 8)));
      return `<a href="${escapeHtml(href)}" class="md-conv-link" data-conv-id="${escapeHtml(convId)}" title="${tip}">${labelHtml}</a>`;
    }
    if (/^file:\/\/\/?[^\s<>"]+$/i.test(href)) {
      const tip = escapeHtml(safeT(activeT, 'fileLinkTitle'));
      return `<a href="${escapeHtml(href)}" class="md-file-link" data-file-uri="${escapeHtml(href)}" title="${tip}">${labelHtml}</a>`;
    }
    if (/^(?:https?:\/\/|mailto:)[^\s<>"]+$/i.test(href)) {
      return `<a href="${escapeHtml(href)}" class="md-ext-link" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`;
    }
    return null;
  }

  function renderInline(text, macros) {
    const raw = String(text ?? '');
    const codeTokens = [];
    const mathTokens = [];
    const linkTokens = [];
    let s = raw.replace(/`([^`]+)`/g, (_, inner) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code>${escapeHtml(inner)}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });
    s = extractInlineMathTokens(s, mathTokens, macros);
    s = s.replace(/\[([^\]]+)\]\(((?:[^\s()<>"]|\([^\s()<>"]*\))+)\)/g, (full, label, href) => {
      const anchorHtml = buildMarkdownAnchorHtml(label, href);
      if (!anchorHtml) return full;
      const idx = linkTokens.length;
      linkTokens.push(anchorHtml);
      return `\u0000LINK${idx}\u0000`;
    });
    s = formatInlineEmphasis(escapeHtml(s));
    s = s.replace(/\u0000LINK(\d+)\u0000/g, (_, idx) => linkTokens[Number(idx)] || '');
    s = s.replace(/\u0000MATH(\d+)\u0000/g, (_, idx) => mathTokens[Number(idx)] || '');
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '');
    return s;
  }

  function fallbackSplitMarkdownTableRow(row) {
    let trimmed = String(row || '').trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
    const cells = [];
    let cur = '';
    let inCode = false;
    let inMathDollar = 0;
    let inMathBracket = '';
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

  function splitMarkdownTableRow(row) {
    const dm = NE.DocModel;
    if (dm && typeof dm.splitMarkdownTableRow === 'function') return dm.splitMarkdownTableRow(row);
    return fallbackSplitMarkdownTableRow(row);
  }

  function renderTableHtml(raw, macros) {
    const lines = String(raw || '').trim().split(/\r?\n/);
    if (lines.length < 2) return `<p>${renderInline(raw, macros)}</p>`;
    const headers = splitMarkdownTableRow(lines[0]);
    const rows = lines.slice(2).map(splitMarkdownTableRow);
    const thead = `<thead><tr>${headers
      .map((h) => `<th>${renderInline(h, macros)}</th>`)
      .join('')}</tr></thead>`;
    const tbody = `<tbody>${rows
      .map(
        (r) =>
          `<tr>${headers
            .map((_, idx) => `<td>${renderInline(r[idx] || '', macros)}</td>`)
            .join('')}</tr>`
      )
      .join('')}</tbody>`;
    return `<table>${thead}${tbody}</table>`;
  }

  // -------------------------------------------------------------------------
  // KaTeX Autocomplete Query Engine (pure; ported from v1.1.2)
  // -------------------------------------------------------------------------

  function scoreAcCandidate(bare, query, tier) {
    if (!query) return 1000 + tier * 300 - bare.length * 5;
    const qLow = query.toLowerCase();
    const bLow = bare.toLowerCase();
    if (bare === query) return 10000 + tier * 200;
    if (bLow === qLow) return 9000 + tier * 200;
    if (bare.startsWith(query)) return 6000 + tier * 400 - bare.length * 8;
    if (bLow.startsWith(qLow)) return 4000 + tier * 350 - bare.length * 8;
    if (query.length >= 2) {
      const pos = bLow.indexOf(qLow);
      if (pos !== -1) return 1500 + tier * 300 - pos * 15 - bare.length * 6;
    }
    return -1;
  }

  function buildEnvInsertTemplate(envName, insArgs, multiline, afterCaret) {
    const hasEndAlready = afterCaret.includes(`\\end{${envName}}`);
    if (hasEndAlready) return `\\begin{${envName}}${insArgs || '$0'}`;
    const argPart = insArgs || '';
    const hasArgCursor = argPart.includes('$0');
    const bodyCursor = hasArgCursor ? '' : '$0';
    if (multiline) return `\\begin{${envName}}${argPart}\n  ${bodyCursor}\n\\end{${envName}}`;
    return `\\begin{${envName}}${argPart} ${bodyCursor} \\end{${envName}}`;
  }

  function queryLatexCompletions(beforeCaret, afterCaret, multiline, catalogArg) {
    const catalog = catalogArg || root.KATEX_COMPLETIONS;
    if (!catalog) return null;
    const envs = Array.isArray(catalog.envs) ? catalog.envs : [];
    const cmds = Array.isArray(catalog.cmds) ? catalog.cmds : [];

    const envTag = beforeCaret.match(/(?:^|[^\\])(?:\\\\)*(\\(begin|end)\{([A-Za-z*]*))$/);
    if (envTag) {
      const fullSeq = envTag[1];
      const tagKind = envTag[2];
      const query = envTag[3] || '';
      const replaceStart = beforeCaret.length - fullSeq.length;
      const consumeRight = afterCaret.startsWith('}') ? 1 : 0;
      const scored = [];
      for (const [envName, insArgs, prev, tier] of envs) {
        const sc = scoreAcCandidate(envName, query, tier);
        if (sc < 0) continue;
        const ins =
          tagKind === 'end'
            ? `\\end{${envName}}$0`
            : buildEnvInsertTemplate(envName, insArgs, multiline, afterCaret.slice(consumeRight));
        scored.push({
          score: sc,
          label: `\\${tagKind}{${envName}}`,
          ins,
          prev,
          replaceStart,
          replaceEnd: beforeCaret.length + consumeRight,
        });
      }
      scored.sort((a, b) => b.score - a.score);
      return scored.length ? { anchorPos: replaceStart, items: scored.slice(0, 12) } : null;
    }

    const cmdMatch = beforeCaret.match(/(?:^|[^\\])(?:\\\\)*(\\[A-Za-z]+)$/);
    if (!cmdMatch) return null;
    const fullCmd = cmdMatch[1];
    const query = fullCmd.slice(1);
    const replaceStart = beforeCaret.length - fullCmd.length;
    const replaceEnd = beforeCaret.length;
    const scored = [];
    const beginScore = scoreAcCandidate('begin', query, 2);
    if (beginScore >= 0) {
      scored.push({
        score: beginScore,
        label: '\\begin{…}',
        ins: '\\begin{$0}',
        prev: '\\begin{bmatrix} a & b \\end{bmatrix}',
        replaceStart,
        replaceEnd,
        retrigger: true,
      });
    }
    for (const [name, ins, prev, tier] of cmds) {
      const bare = String(name).slice(1);
      const sc = scoreAcCandidate(bare, query, tier);
      if (sc < 0) continue;
      const fullIns = ins || name;
      scored.push({
        score: sc,
        label: fullIns.replace(/\$0/g, ''),
        ins: fullIns,
        prev: prev || name,
        replaceStart,
        replaceEnd,
      });
    }
    for (const [envName, insArgs, prev, tier] of envs) {
      const sc = scoreAcCandidate(envName, query, tier);
      if (sc < 0) continue;
      scored.push({
        score: sc + 20,
        label: `\\begin{${envName}}`,
        ins: buildEnvInsertTemplate(envName, insArgs, multiline, afterCaret),
        prev,
        replaceStart,
        replaceEnd,
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.length ? { anchorPos: replaceStart, items: scored.slice(0, 12) } : null;
  }

  const acPreviewCache = new Map();

  function renderAcPreviewHtml(prevTex) {
    if (!prevTex) return '';
    if (acPreviewCache.has(prevTex)) return acPreviewCache.get(prevTex);
    let html = '';
    const katex = root.katex;
    if (typeof katex !== 'undefined' && katex) {
      try {
        html = katex.renderToString(prevTex, {
          displayMode: false,
          throwOnError: false,
          strict: 'ignore',
          trust: false,
          macros: createNoteMacros(),
        });
      } catch {
        html = escapeHtml(prevTex);
      }
    } else {
      html = escapeHtml(prevTex);
    }
    acPreviewCache.set(prevTex, html);
    return html;
  }

  // String-based math context detector for raw Markdown (Source Mode textarea).
  function getSourceMathContext(val, caret) {
    let inCodeFence = false;
    let inInlineCode = false;
    let inDoubleDollar = false;
    let inSingleDollar = false;
    let inBracketDisplay = false;
    let inParenInline = false;
    let i = 0;
    while (i < caret) {
      if (i === 0 || val[i - 1] === '\n') {
        const lineEnd = val.indexOf('\n', i);
        const lineStr = lineEnd === -1 ? val.slice(i) : val.slice(i, lineEnd);
        if (/^\s*```/.test(lineStr)) {
          inCodeFence = !inCodeFence;
          if (lineEnd === -1 || lineEnd >= caret) return { inMath: false, multiline: false };
          i = lineEnd + 1;
          continue;
        }
      }
      if (inCodeFence) {
        i++;
        continue;
      }
      const ch = val[i];
      if (ch === '\n') {
        inInlineCode = false;
        inSingleDollar = false;
        i++;
        continue;
      }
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
        if (!inDoubleDollar) inSingleDollar = !inSingleDollar;
        i++;
        continue;
      }
      i++;
    }
    if (inCodeFence) return { inMath: false, multiline: false };
    if (inBracketDisplay || inDoubleDollar) return { inMath: true, multiline: true };
    if (inParenInline || inSingleDollar) return { inMath: true, multiline: false };
    return { inMath: false, multiline: false };
  }

  // -------------------------------------------------------------------------
  // Pure text helpers
  // -------------------------------------------------------------------------

  // Computes the minimal change turning `oldText` into `newText`, using the
  // caret position inside `newText` as a hint (the inserted text normally
  // ends right at the caret, e.g. after an IME commit).
  function computeTextChange(oldText, newText, caretInNew = -1) {
    if (oldText === newText) return null;
    const oldLen = oldText.length;
    const newLen = newText.length;
    if (caretInNew >= 0 && caretInNew <= newLen) {
      const tail = newText.slice(caretInNew);
      if (tail.length <= oldLen && oldText.endsWith(tail)) {
        const oldEnd = oldLen - tail.length;
        let p = 0;
        const maxP = Math.min(oldEnd, caretInNew);
        while (p < maxP && oldText.charCodeAt(p) === newText.charCodeAt(p)) p++;
        return { from: p, to: oldEnd, insert: newText.slice(p, caretInNew) };
      }
    }
    let p = 0;
    const maxP = Math.min(oldLen, newLen);
    while (p < maxP && oldText.charCodeAt(p) === newText.charCodeAt(p)) p++;
    let s = 0;
    const maxS = Math.min(oldLen - p, newLen - p);
    while (
      s < maxS &&
      oldText.charCodeAt(oldLen - 1 - s) === newText.charCodeAt(newLen - 1 - s)
    ) {
      s++;
    }
    return { from: p, to: oldLen - s, insert: newText.slice(p, newLen - s) };
  }

  function hashString(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

  function isHighSurrogate(code) {
    return code >= 0xd800 && code <= 0xdbff;
  }
  function isLowSurrogate(code) {
    return code >= 0xdc00 && code <= 0xdfff;
  }

  function hasElemClass(el, cls) {
    if (!el || el.nodeType !== 1) return false;
    if (el.classList && typeof el.classList.contains === 'function') return el.classList.contains(cls);
    const cn = typeof el.className === 'string' ? el.className : (el.getAttribute && el.getAttribute('class')) || '';
    return (` ${cn} `).includes(` ${cls} `);
  }

  function closestMatching(target, cssSelector, pred, stopAt) {
    let cur = target && target.nodeType === 1 ? target : target && (target.parentElement || target.parentNode);
    if (!cur || cur.nodeType !== 1) return null;
    if (cssSelector && typeof cur.closest === 'function') {
      const hit = cur.closest(cssSelector);
      if (!hit) return null;
      if (stopAt && !(hit === stopAt || (typeof stopAt.contains === 'function' && stopAt.contains(hit)))) {
        return null;
      }
      return hit;
    }
    while (cur && cur.nodeType === 1) {
      if (pred(cur)) return cur;
      if (cur === stopAt) break;
      cur = cur.parentNode;
    }
    return null;
  }

  function hasDirectOrDescendantWidget(lineEl, widgetKind) {
    if (!lineEl) return false;
    const walk = (n) => {
      if (!n || n.nodeType !== 1) return false;
      if (n !== lineEl && n.getAttribute && n.getAttribute('data-ce-widget') === widgetKind) return true;
      const kids = n.childNodes || [];
      for (let i = 0; i < kids.length; i++) {
        if (walk(kids[i])) return true;
      }
      return false;
    };
    return walk(lineEl);
  }

  // -------------------------------------------------------------------------
  // createEditor
  // -------------------------------------------------------------------------

  function createEditor(config = {}) {
    const rootEl = config.rootEl;
    if (!rootEl) throw new Error('[ce-engine] createEditor requires config.rootEl');
    const docObj = config.document || rootEl.ownerDocument || root.document;
    const win = config.window || (docObj && docObj.defaultView) || root;
    const t = typeof config.t === 'function' ? config.t : defaultT;
    activeT = t;

    const raf =
      typeof win.requestAnimationFrame === 'function'
        ? (fn) => win.requestAnimationFrame(fn)
        : (fn) => setTimeout(fn, 16);
    const defer = (fn) => setTimeout(fn, 0);

    const latexAcEl = config.latexAcEl || null;
    const getScrollEl = () => config.scrollEl || rootEl.parentElement || null;
    const getAppEl = () =>
      config.appEl ||
      (docObj && typeof docObj.getElementById === 'function' && docObj.getElementById('app')) ||
      (docObj && docObj.body) ||
      null;

    // ---- Core state ------------------------------------------------------
    const DM0 = DMod();
    let state = DM0.EditorState.create(String(config.initialMarkdown || ''), {
      anchor: 0,
      head: 0,
    });
    let history = createHistory();
    let lineMaps = [];
    let focused = false;
    let destroyed = false;

    // IME
    let composing = false;
    let composingLineIdx = -1;
    let pendingCompositionCommit = false;
    let compositionSeq = 0;

    // Pointer drag
    let isPointerDragging = false;
    let pendingRender = false;
    let pointerDownInfo = null;
    let lastClickWasDrag = false;

    // Autocomplete
    const ac = {
      open: false,
      target: null, // 'live' | HTMLTextAreaElement
      items: [],
      selectedIdx: 0,
      anchorPos: 0,
    };

    // Source textarea helpers
    const sourceHelpers = new Map();
    let applyingTextareaEdit = false;

    const listeners = [];
    function on(target, type, fn, opts) {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, fn, opts);
      listeners.push(() => target.removeEventListener(type, fn, opts));
    }

    function createHistory() {
      const DM = DMod();
      if (typeof DM.HistoryManager === 'function') {
        try {
          return new DM.HistoryManager();
        } catch {
          return DM.HistoryManager();
        }
      }
      if (typeof DM.createHistoryManager === 'function') return DM.createHistoryManager();
      throw new Error('[ce-engine] DocModel.HistoryManager missing');
    }

    // ---- Root setup -----------------------------------------------------
    rootEl.setAttribute('contenteditable', 'true');
    rootEl.setAttribute('spellcheck', 'false');
    rootEl.setAttribute('autocorrect', 'off');
    rootEl.setAttribute('autocapitalize', 'off');
    rootEl.setAttribute('translate', 'no');
    rootEl.setAttribute('role', rootEl.getAttribute('role') || 'textbox');
    rootEl.setAttribute('aria-multiline', 'true');
    if (rootEl.classList) {
      rootEl.classList.add('blocks-root');
      rootEl.classList.add('ce-root');
    } else {
      rootEl.className = 'blocks-root ce-root';
    }
    while (rootEl.firstChild) rootEl.removeChild(rootEl.firstChild);

    // ---- Small accessors ------------------------------------------------
    const docLen = () => state.doc.length;
    const selFrom = (sel = state.selection) => Math.min(sel.anchor, sel.head);
    const selTo = (sel = state.selection) => Math.max(sel.anchor, sel.head);
    const isCollapsed = (sel = state.selection) => sel.anchor === sel.head;

    function clampPos(p) {
      const n = Number(p);
      if (!Number.isFinite(n)) return 0;
      return Math.max(0, Math.min(docLen(), Math.round(n)));
    }

    function blockAtLine(lineIdx) {
      const st = state.structure;
      if (!st || !st.blocks) return null;
      const bi = st.lineToBlock ? st.lineToBlock[lineIdx] : -1;
      return bi !== undefined && bi >= 0 ? st.blocks[bi] || null : null;
    }

    function blockAtPos(pos) {
      return blockAtLine(state.doc.lineAt(clampPos(pos)).index);
    }

    function listPrefixEnd(block, line) {
      if (!block || !line) return null;
      if (block.type !== 'ul' && block.type !== 'ol' && block.type !== 'todo') return null;
      if (block.startLine !== line.index) return null;
      const cf = typeof block.contentFrom === 'number' ? block.contentFrom : null;
      if (cf === null || cf <= line.from) return null;
      return cf;
    }

    function mathContext() {
      try {
        const ctx = DMod().getMathCaretContext(state.doc, state.structure, state.selection);
        return ctx || { inMath: false, multiline: false };
      } catch {
        return { inMath: false, multiline: false };
      }
    }

    function i18nBundle() {
      return {
        phFirstLine: safeT(t, 'phFirstLine'),
        codeLeaveHint: safeT(t, 'codeLeaveHint'),
        mathLeaveHint: safeT(t, 'mathLeaveHint'),
        mathPreviewEmpty: safeT(t, 'mathPreviewEmpty'),
        phMath: safeT(t, 'phMath'),
        fileLinkTitle: safeT(t, 'fileLinkTitle'),
        convLinkTitle: (shortId) => safeT(t, 'convLinkTitle', shortId),
        t,
      };
    }

    // ---- Macro context across blocks ------------------------------------
    function buildMacroContext(structure) {
      const blocks = (structure && structure.blocks) || [];
      const re = macroDefRe();
      const sigs = new Array(blocks.length);
      const defBlocks = [];
      let acc = '';
      for (let i = 0; i < blocks.length; i++) {
        sigs[i] = acc ? hashString(acc) : '';
        const b = blocks[i];
        if (b && b.type !== 'code' && b.type !== 'hr' && b.text && re.test(b.text)) {
          defBlocks.push(i);
          acc += `\u0001${b.text}`;
        }
      }
      const cache = new Map();
      function macrosFor(blockIdx) {
        if (!defBlocks.length) return createNoteMacros();
        const sig = sigs[blockIdx] || '';
        if (!sig) return createNoteMacros();
        if (cache.has(sig)) return { ...cache.get(sig) };
        const macros = createNoteMacros();
        for (const di of defBlocks) {
          if (di >= blockIdx) break;
          const b = blocks[di];
          try {
            if (b.type === 'math') renderKatexHtml(b.innerText ?? b.text, true, macros);
            else if (b.type === 'table') renderTableHtml(b.rawText ?? b.text, macros);
            else renderInline(b.text, macros);
          } catch {
            /* ignore macro evaluation errors */
          }
        }
        cache.set(sig, macros);
        return { ...macros };
      }
      return { sigs, macrosFor };
    }

    // ---- Line keys & incremental renderer --------------------------------
    function blockKey(block, lineIdx) {
      if (!block) return 'none';
      const parts = [
        block.type,
        block.startLine - lineIdx,
        block.endLine - lineIdx,
        block.indent || 0,
        block.checked ? 1 : 0,
        block.displayNum ?? '',
        block.num ?? '',
        block.level ?? '',
        block.delim ?? '',
        block.singleLine ? 1 : 0,
        block.lang ?? '',
      ];
      if (block.startLine !== block.endLine || block.type === 'math' || block.type === 'table') {
        parts.push(hashString(String(block.text ?? '')));
      }
      return parts.join(',');
    }

    function computeLineKey(lineIdx, ctx) {
      const doc = state.doc;
      const structure = state.structure;
      const line = doc.line(lineIdx);
      const block = blockAtLine(lineIdx);
      const isComposingLine = lineIdx === composingLineIdx && composingLineIdx >= 0;
      let sig = '';
      try {
        sig = SMap().computeRevealSignature({
          doc,
          structure,
          lineIdx,
          selection: state.selection,
          isComposingLine,
          hasFocus: focused,
        });
      } catch {
        sig = `err${Math.random()}`;
      }
      const bi = structure.lineToBlock ? structure.lineToBlock[lineIdx] : -1;
      const macroSig = ctx.macro.sigs[bi] || '';
      const emptyDoc = lineIdx === 0 && doc.length === 0 ? 'E' : '';
      return `${sig}\u0002${line.text}\u0002${blockKey(block, lineIdx)}\u0002${macroSig}\u0002${
        isComposingLine ? 'C' : ''
      }${focused ? 'F' : ''}${emptyDoc}\u0002${ctx.renderEpoch}`;
    }

    let renderEpoch = 0;

    function renderOneLine(lineIdx, ctx) {
      const isComposingLine = lineIdx === composingLineIdx && composingLineIdx >= 0;
      const bi = state.structure.lineToBlock ? state.structure.lineToBlock[lineIdx] : 0;
      const map = SMap().renderLineDom({
        doc: state.doc,
        structure: state.structure,
        lineIdx,
        selection: state.selection,
        isComposingLine,
        hasFocus: focused,
        macros: ctx.macro.macrosFor(bi),
        renderKatexHtml,
        renderTableHtml,
        tokenizeInline: DMod().tokenizeInline,
        i18n: ctx.i18n,
        docObj,
      });
      return map;
    }

    function shiftLineMap(map, newIdx, delta, newBlockIdx) {
      const sm = SMap();
      if (typeof sm.shiftLineMap === 'function') {
        sm.shiftLineMap(map, delta, { lineIdx: newIdx, blockIdx: newBlockIdx });
        return;
      }
      if (delta) {
        if (typeof map.lineFrom === 'number') map.lineFrom += delta;
        if (typeof map.lineTo === 'number') map.lineTo += delta;
        if (map.collapsed) {
          if (typeof map.collapsedFrom === 'number') map.collapsedFrom += delta;
          if (typeof map.collapsedTo === 'number') map.collapsedTo += delta;
        }
        for (const k of ['contentFrom', 'contentTo', 'blockFrom', 'blockTo']) {
          if (typeof map[k] === 'number') map[k] += delta;
        }
        const segs = map.segments || [];
        for (const seg of segs) {
          for (const k of ['rawFrom', 'rawEnd', 'rawTo', 'rawPos']) {
            if (typeof seg[k] === 'number') seg[k] += delta;
          }
        }
        const shiftAttrs = (node) => {
          if (!node || node.nodeType !== 1 || typeof node.getAttribute !== 'function') return;
          for (const attrName of ['data-raw-from', 'data-raw-to', 'data-raw-pos']) {
            const v = node.getAttribute(attrName);
            if (v !== null && v !== undefined && v !== '') {
              node.setAttribute(attrName, String(Number(v) + delta));
            }
          }
          const kids = node.childNodes || [];
          for (let i = 0; i < kids.length; i++) shiftAttrs(kids[i]);
        };
        shiftAttrs(map.el);
      }
      if (map.lineIdx !== newIdx) {
        const dl = newIdx - map.lineIdx;
        map.lineIdx = newIdx;
        if (map.collapsed && typeof map.collapsedStartLine === 'number') {
          map.collapsedStartLine += dl;
        }
        if (map.el) {
          map.el.setAttribute('data-line', String(newIdx));
          const relabel = (node) => {
            if (!node || node.nodeType !== 1) return;
            if (node.getAttribute && node.getAttribute('data-todo-line') !== null) {
              node.setAttribute('data-todo-line', String(newIdx));
            }
            const kids = node.childNodes || [];
            for (let i = 0; i < kids.length; i++) relabel(kids[i]);
          };
          relabel(map.el);
        }
      }
      if (map.blockIdx !== newBlockIdx) {
        map.blockIdx = newBlockIdx;
        if (map.el) map.el.setAttribute('data-block-idx', String(newBlockIdx));
      }
    }

    function rootChildCount() {
      return rootEl.childNodes ? rootEl.childNodes.length : rootEl.children.length;
    }

    function renderNow({ forceLines = null, forceAll = false } = {}) {
      if (destroyed) return false;
      if (isPointerDragging) {
        pendingRender = true;
        return false;
      }
      if (composing && !forceAll) {
        pendingRender = true;
        return false;
      }
      pendingRender = false;
      const doc = state.doc;
      const n = doc.lineCount;
      const ctx = {
        macro: buildMacroContext(state.structure),
        i18n: i18nBundle(),
        renderEpoch,
      };
      const newKeys = new Array(n);
      for (let i = 0; i < n; i++) newKeys[i] = computeLineKey(i, ctx);

      const forced = new Set(forceLines || []);
      let oldN = lineMaps.length;
      let corrupt = rootChildCount() !== oldN;
      if (!corrupt) {
        for (let i = 0; i < oldN; i++) {
          const m = lineMaps[i];
          if (!m || !m.el || m.el.parentNode !== rootEl) {
            corrupt = true;
            break;
          }
        }
      }
      if (corrupt || forceAll) {
        while (rootEl.firstChild) rootEl.removeChild(rootEl.firstChild);
        lineMaps = [];
        oldN = 0;
      }

      let p = 0;
      while (
        p < n &&
        p < oldN &&
        !forced.has(p) &&
        lineMaps[p].key === newKeys[p] &&
        lineMaps[p].lineFrom === doc.line(p).from
      ) {
        p++;
      }
      let s = 0;
      while (
        s < n - p &&
        s < oldN - p &&
        !forced.has(n - 1 - s) &&
        lineMaps[oldN - 1 - s].key === newKeys[n - 1 - s]
      ) {
        s++;
      }

      const oldMidEnd = oldN - s;
      const newMidEnd = n - s;
      const newMaps = lineMaps.slice(0, p);
      let changed = false;

      // Render middle segment
      const refNode = oldMidEnd < oldN ? lineMaps[oldMidEnd].el : null;
      const midNew = [];
      for (let i = p; i < newMidEnd; i++) {
        const map = renderOneLine(i, ctx);
        map.key = newKeys[i];
        midNew.push(map);
      }
      const commonMid = Math.min(oldMidEnd - p, midNew.length);
      for (let k = 0; k < commonMid; k++) {
        const oldMap = lineMaps[p + k];
        rootEl.replaceChild(midNew[k].el, oldMap.el);
        changed = true;
      }
      for (let k = commonMid; k < oldMidEnd - p; k++) {
        rootEl.removeChild(lineMaps[p + k].el);
        changed = true;
      }
      for (let k = commonMid; k < midNew.length; k++) {
        rootEl.insertBefore(midNew[k].el, refNode);
        changed = true;
      }
      for (const m of midNew) newMaps.push(m);

      // Shift suffix
      const lineToBlock = state.structure.lineToBlock || [];
      for (let j = newMidEnd; j < n; j++) {
        const oldMap = lineMaps[j - (n - oldN)];
        const delta = doc.line(j).from - oldMap.lineFrom;
        shiftLineMap(oldMap, j, delta, lineToBlock[j] ?? oldMap.blockIdx);
        newMaps.push(oldMap);
      }
      lineMaps = newMaps;
      if (changed && typeof config.onRender === 'function') {
        try {
          config.onRender();
        } catch (err) {
          console.error('[ce-engine] onRender failed', err);
        }
      }
      return changed;
    }

    // ---- DOM selection bridging -------------------------------------------
    function getDomSelection() {
      try {
        return (win.getSelection && win.getSelection()) || (docObj.getSelection && docObj.getSelection());
      } catch {
        return null;
      }
    }

    function domSelectionInsideRoot(sel) {
      if (!sel || !sel.rangeCount) return false;
      const a = sel.anchorNode;
      const f = sel.focusNode;
      if (!a || !f) return false;
      return (a === rootEl || rootEl.contains(a)) && (f === rootEl || rootEl.contains(f));
    }

    function readDomSelection() {
      const sel = getDomSelection();
      if (!domSelectionInsideRoot(sel)) return null;
      try {
        const r = SMap().domSelectionToDocRange(rootEl, state.doc, lineMaps, sel);
        if (!r) return null;
        return { anchor: clampPos(r.anchor), head: clampPos(r.head) };
      } catch {
        return null;
      }
    }

    function setStateSelection(range) {
      const anchor = clampPos(range.anchor);
      const head = clampPos(range.head ?? range.anchor);
      if (state.selection.anchor === anchor && state.selection.head === head) return false;
      state = state.apply({ selection: { anchor, head } });
      return true;
    }

    // Pull DOM selection into state (no rendering). Returns true if changed.
    function syncSelectionFromDom() {
      if (composing || pendingCompositionCommit) return false;
      const r = readDomSelection();
      if (!r) return false;
      return setStateSelection(r);
    }

    function restoreDomSelection() {
      if (destroyed || !focused) return;
      const sel = getDomSelection();
      if (!sel) return;
      try {
        SMap().docRangeToDomSelection(rootEl, state.doc, lineMaps, state.selection, sel);
      } catch (err) {
        console.error('[ce-engine] docRangeToDomSelection failed', err);
      }
    }

    function scrollHeadIntoView() {
      const scrollEl = getScrollEl();
      if (!scrollEl || typeof scrollEl.getBoundingClientRect !== 'function') return;
      const lineIdx = state.doc.lineAt(state.selection.head).index;
      const map = lineMaps[lineIdx];
      if (!map || !map.el || typeof map.el.getBoundingClientRect !== 'function') return;
      let rect = null;
      const sel = getDomSelection();
      if (sel && sel.rangeCount && domSelectionInsideRoot(sel)) {
        try {
          const r = docObj.createRange();
          r.setStart(sel.focusNode, sel.focusOffset);
          r.collapse(true);
          const rr = r.getBoundingClientRect();
          if (rr && (rr.height || rr.top)) rect = rr;
        } catch {
          rect = null;
        }
      }
      if (!rect) rect = map.el.getBoundingClientRect();
      const box = scrollEl.getBoundingClientRect();
      if (!rect || !box || (!rect.height && !rect.top && !box.height)) return;
      const margin = 24;
      if (rect.bottom > box.bottom - margin) {
        scrollEl.scrollTop += rect.bottom - box.bottom + margin;
      } else if (rect.top < box.top + margin) {
        scrollEl.scrollTop -= box.top + margin - rect.top;
      }
    }

    // ---- Transactions --------------------------------------------------
    function notifyChange(annotation) {
      if (typeof config.onChange === 'function') {
        try {
          config.onChange(getMarkdown(), { annotation, state });
        } catch (err) {
          console.error('[ce-engine] onChange failed', err);
        }
      }
    }

    function notifySelection() {
      if (typeof config.onSelectionChange === 'function') {
        try {
          config.onSelectionChange(state);
        } catch (err) {
          console.error('[ce-engine] onSelectionChange failed', err);
        }
      }
    }

    function dispatch(tr, opts = {}) {
      if (!tr || destroyed) return false;
      const prev = state;
      let next;
      try {
        next = prev.apply(tr);
      } catch (err) {
        console.error('[ce-engine] transaction failed', err, tr);
        return false;
      }
      const docChanged = next.doc !== prev.doc && next.doc.toString() !== prev.doc.toString();
      state = next;
      if (docChanged && opts.addToHistory !== false) {
        try {
          history.record(prev, next, tr);
        } catch (err) {
          console.error('[ce-engine] history.record failed', err);
        }
      }
      afterStateUpdate({
        docChanged,
        annotation: tr.annotation,
        forceLines: opts.forceLines,
        scroll: opts.scroll !== false,
        restore: opts.restore !== false,
      });
      return true;
    }

    function afterStateUpdate({ docChanged, annotation, forceLines, scroll = true, restore = true }) {
      renderNow({ forceLines });
      if (restore) restoreDomSelection();
      if (scroll && focused) scrollHeadIntoView();
      if (docChanged) notifyChange(annotation);
      notifySelection();
    }

    function ensureFocus() {
      if (!focused) {
        try {
          rootEl.focus({ preventScroll: true });
        } catch {
          rootEl.focus();
        }
        focused = true;
      }
    }

    function selTr(anchor, head = anchor) {
      return { selection: { anchor, head } };
    }

    // ---- Commands --------------------------------------------------------
    function cmdInsertText(text, annotation = 'typing') {
      const tr = DMod().insertText(state, text, annotation);
      return dispatch(tr);
    }

    function cmdDelete(dir, unit = 'char') {
      const sel = state.selection;
      const from = selFrom(sel);
      const to = selTo(sel);
      let tr = null;
      if (from !== to) {
        tr = dir < 0 ? DMod().deleteBackward(state) : DMod().deleteForward(state);
        if (!tr) {
          tr = {
            changes: { from, to, insert: '' },
            selection: { anchor: from, head: from },
            annotation: 'delete-range',
          };
        }
      } else if (unit === 'word' || unit === 'line') {
        const target = unit === 'word' ? wordBoundary(from, dir) : lineBoundary(from, dir);
        if (target !== from) {
          const a = Math.min(target, from);
          const b = Math.max(target, from);
          tr = {
            changes: { from: a, to: b, insert: '' },
            selection: { anchor: a, head: a },
            annotation: 'delete-range',
          };
        }
      } else {
        if (dir < 0 && guardBackspaceIntoBlock(from)) return true;
        tr = dir < 0 ? DMod().deleteBackward(state) : DMod().deleteForward(state);
      }
      if (!tr) {
        restoreDomSelection();
        return false;
      }
      ensureFocus();
      return dispatch(tr);
    }

    // Backspace at col 0 right after a code/math/table block steps into the
    // block instead of merging the paragraph into the fence (v1.1.2 behaviour).
    function guardBackspaceIntoBlock(pos) {
      const doc = state.doc;
      const line = doc.lineAt(pos);
      if (pos !== line.from || line.index === 0) return false;
      const block = blockAtLine(line.index);
      const prevBlock = blockAtLine(line.index - 1);
      if (!block || !prevBlock || block === prevBlock) return false;
      if (block.startLine !== line.index) return false;
      if (block.type === 'code' || block.type === 'math' || block.type === 'table') return false;
      if (prevBlock.type !== 'code' && prevBlock.type !== 'math' && prevBlock.type !== 'table') {
        return false;
      }
      if (block.type !== 'p' || line.text.length === 0) {
        // empty paragraph lines after a block may still be deleted normally
        if (line.text.length === 0) return false;
      }
      const target =
        prevBlock.type === 'math' && typeof prevBlock.innerTo === 'number'
          ? prevBlock.innerTo
          : doc.line(prevBlock.endLine).to;
      ensureFocus();
      dispatch(selTr(target), { addToHistory: false });
      return true;
    }

    function wordBoundary(pos, dir) {
      const doc = state.doc;
      const line = doc.lineAt(pos);
      const s = line.text;
      let i = pos - line.from;
      if (dir < 0) {
        if (i === 0) return Math.max(0, pos - 1);
        while (i > 0 && /\s/.test(s[i - 1])) i--;
        if (i > 0 && WORD_CHAR_RE.test(s[i - 1])) {
          while (i > 0 && WORD_CHAR_RE.test(s[i - 1])) i--;
        } else if (i > 0) {
          i--;
          if (i > 0 && isLowSurrogate(s.charCodeAt(i)) && isHighSurrogate(s.charCodeAt(i - 1))) i--;
        }
        return line.from + i;
      }
      if (i === s.length) return Math.min(doc.length, pos + 1);
      while (i < s.length && /\s/.test(s[i])) i++;
      if (i < s.length && WORD_CHAR_RE.test(s[i])) {
        while (i < s.length && WORD_CHAR_RE.test(s[i])) i++;
      } else if (i < s.length) {
        i++;
        if (i < s.length && isLowSurrogate(s.charCodeAt(i)) && isHighSurrogate(s.charCodeAt(i - 1))) i++;
      }
      return line.from + i;
    }

    function lineBoundary(pos, dir) {
      const doc = state.doc;
      const line = doc.lineAt(pos);
      if (dir < 0) {
        const pe = listPrefixEnd(blockAtLine(line.index), line);
        const start = pe !== null && pos > pe ? pe : line.from;
        return start === pos ? Math.max(0, pos - 1) : start;
      }
      return line.to === pos ? Math.min(doc.length, pos + 1) : line.to;
    }

    function cmdNewline() {
      const tr = DMod().insertNewline(state);
      return dispatch(tr);
    }

    function cmdLineBreak() {
      return cmdInsertText('\n', 'enter');
    }

    function undo() {
      if (composing) return false;
      const prevState = state;
      let next = null;
      try {
        next = history.undo(state);
      } catch (err) {
        console.error('[ce-engine] undo failed', err);
      }
      if (!next) return false;
      state = next;
      closeAc();
      afterStateUpdate({
        docChanged: next.doc.toString() !== prevState.doc.toString(),
        annotation: 'undo',
      });
      return true;
    }

    function redo() {
      if (composing) return false;
      const prevState = state;
      let next = null;
      try {
        next = history.redo(state);
      } catch (err) {
        console.error('[ce-engine] redo failed', err);
      }
      if (!next) return false;
      state = next;
      closeAc();
      afterStateUpdate({
        docChanged: next.doc.toString() !== prevState.doc.toString(),
        annotation: 'redo',
      });
      return true;
    }

    function applyFormat(kind) {
      if (destroyed) return false;
      syncSelectionFromDom();
      const tr = DMod().toggleFormat(state, kind, {
        boldFallback: safeT(t, 'boldFallback'),
        italicFallback: safeT(t, 'italicFallback'),
        bold: safeT(t, 'boldFallback'),
        italic: safeT(t, 'italicFallback'),
        code: 'code',
      });
      ensureFocus();
      if (!tr) {
        restoreDomSelection();
        return false;
      }
      closeAc();
      return dispatch(tr);
    }

    function setSelection(anchor, head = anchor, { focus = true, scroll = true } = {}) {
      if (destroyed) return;
      if (focus) ensureFocus();
      setStateSelection({ anchor, head });
      afterStateUpdate({ docChanged: false, scroll });
      updateLatexAc();
    }

    function selectAll() {
      setSelection(0, docLen());
    }

    function replaceRange(from, to, insert, opts = {}) {
      const a = clampPos(Math.min(from, to));
      const b = clampPos(Math.max(from, to));
      const text = String(insert ?? '').replace(/\r\n?/g, '\n');
      const delta = text.length - (b - a);
      const mapPos = (p) => (p >= b ? p + delta : p > a ? a + text.length : p);
      let selection = opts.selection;
      if (!selection) {
        const sel = state.selection;
        const caretInside = isCollapsed(sel) && sel.head >= a && sel.head <= b;
        selection =
          opts.select === 'keep' || (!caretInside && opts.select !== 'end')
            ? { anchor: mapPos(sel.anchor), head: mapPos(sel.head) }
            : { anchor: a + text.length, head: a + text.length };
      }
      const tr = {
        changes: { from: a, to: b, insert: text },
        selection,
        annotation: opts.annotation || 'trigger',
      };
      if (opts.coalesceKey) tr.coalesceKey = opts.coalesceKey;
      const ok = dispatch(tr, {
        addToHistory: opts.addToHistory !== false,
        restore: focused,
        scroll: opts.scroll !== false && focused,
      });
      if (ok && opts.runTriggers) runPostInputTriggers('insertText');
      return ok;
    }

    function upgradeStateSnapshot(st, oldStr, newStr) {
      if (!st || !st.doc || typeof st.apply !== 'function') return st;
      const txt = st.doc.toString();
      const idx = txt.indexOf(oldStr);
      if (idx === -1) return st;
      try {
        return st.apply({
          changes: { from: idx, to: idx + oldStr.length, insert: newStr },
        });
      } catch {
        return st;
      }
    }

    function upgradeSubstring(oldStr, newStr, opts = {}) {
      if (!oldStr || !newStr || oldStr === newStr) return false;
      if (opts.textarea) return upgradeTextareaSubstring(opts.textarea, oldStr, newStr);
      const text = getMarkdown();
      const caret = state.selection.head;
      let best = -1;
      let bestDist = Infinity;
      let idx = text.indexOf(oldStr);
      while (idx !== -1) {
        const dist = caret < idx ? idx - caret : caret > idx + oldStr.length ? caret - idx - oldStr.length : 0;
        if (dist < bestDist) {
          best = idx;
          bestDist = dist;
        }
        idx = text.indexOf(oldStr, idx + 1);
      }
      if (best === -1) return false;

      // Upgrade in-place across existing history snapshots so Ctrl+Z reverts
      // in one step past the initial placeholder directly back to literal `||`.
      const separateStep = opts.separateUndoStep === true;
      if (!separateStep && history) {
        for (const stack of [history.undoStack, history.redoStack]) {
          if (!Array.isArray(stack)) continue;
          for (const entry of stack) {
            if (!entry) continue;
            if (entry.before) entry.before = upgradeStateSnapshot(entry.before, oldStr, newStr);
            if (entry.after) entry.after = upgradeStateSnapshot(entry.after, oldStr, newStr);
          }
        }
      }

      return replaceRange(best, best + oldStr.length, newStr, {
        annotation: 'trigger',
        select: 'keep',
        coalesceKey: opts.coalesceKey || 'pipe-link-upgrade',
        addToHistory: separateStep ? opts.addToHistory !== false : false,
      });
    }

    // ---- Smart triggers -------------------------------------------------
    const CHINESE_BACKTICK_PAIR_RE = /^(?:··|・・|｀｀)$/;

    function inInlineCodeAt(pos) {
      const line = state.doc.lineAt(pos);
      const before = line.text.slice(0, pos - line.from);
      let inCode = false;
      for (let k = 0; k < before.length; k++) {
        if (!inCode && before[k] === '\\') {
          k++;
          continue;
        }
        if (before[k] === '`') inCode = !inCode;
      }
      return inCode;
    }

    function runPostInputTriggers(inputType = 'insertText') {
      if (destroyed || composing) return false;
      if (!isCollapsed()) {
        updateLatexAc();
        return false;
      }
      const it = String(inputType || '');
      if (
        it === 'insertFromPaste' ||
        it === 'insertFromDrop' ||
        it === 'historyUndo' ||
        it === 'historyRedo' ||
        it.startsWith('delete')
      ) {
        updateLatexAc();
        return false;
      }
      const doc = state.doc;
      const c = state.selection.head;
      const block = blockAtPos(c);
      const type = block ? block.type : 'p';

      // 1. ￥￥ / ¥¥ -> $|$  (and inside empty $|$ -> $$|$$)
      if (c >= 2 && /^[￥¥]{2}$/.test(doc.slice(c - 2, c)) && type !== 'code' && type !== 'hr') {
        if (!inInlineCodeAt(c - 2)) {
          dispatch({
            changes: { from: c - 2, to: c, insert: '$$' },
            selection: { anchor: c - 1, head: c - 1 },
            annotation: 'trigger',
          });
          updateLatexAc();
          return true;
        }
      }

      // 1b. ·· / ・・ / ｀｀ -> `|` (inline code pair with caret in the middle)
      if (
        c >= 2 &&
        CHINESE_BACKTICK_PAIR_RE.test(doc.slice(c - 2, c)) &&
        type !== 'code' &&
        type !== 'math' &&
        type !== 'hr'
      ) {
        if (!inInlineCodeAt(c - 2) && !mathContext().inMath) {
          dispatch({
            changes: { from: c - 2, to: c, insert: '``' },
            selection: { anchor: c - 1, head: c - 1 },
            annotation: 'trigger',
          });
          closeAc();
          return true;
        }
      }

      // 2. 、 inside math -> backslash
      if (c >= 1 && doc.slice(c - 1, c) === '、' && type !== 'code' && type !== 'hr') {
        if (mathContext().inMath) {
          dispatch({
            changes: { from: c - 1, to: c, insert: '\\' },
            selection: { anchor: c, head: c },
            annotation: 'trigger',
          });
          updateLatexAc();
          return true;
        }
      }

      // 3. @@ -> spawn selection box
      if (c >= 2 && doc.slice(c - 2, c) === '@@' && type !== 'code' && type !== 'math') {
        if (!mathContext().inMath) {
          dispatch({
            changes: { from: c - 2, to: c, insert: '' },
            selection: { anchor: c - 2, head: c - 2 },
            annotation: 'trigger',
          });
          closeAc();
          const lineIdx = state.doc.lineAt(c - 2).index;
          const bi = state.structure.lineToBlock ? state.structure.lineToBlock[lineIdx] : 0;
          if (typeof config.onSpawnSelectionBox === 'function') {
            try {
              config.onSpawnSelectionBox(bi);
            } catch (err) {
              console.error('[ce-engine] onSpawnSelectionBox failed', err);
            }
          }
          return true;
        }
      }

      // 4. || / ｜｜ -> conversation link (delegated to the shell)
      if (c >= 2) {
        const pair = doc.slice(c - 2, c);
        if (pair === '||' || pair === '｜｜') {
          const prevCh = c >= 3 ? doc.slice(c - 3, c - 2) : '';
          const nextCh = c < doc.length ? doc.slice(c, c + 1) : '';
          const blocked =
            prevCh === '\\' ||
            prevCh === '|' ||
            prevCh === '｜' ||
            nextCh === '|' ||
            nextCh === '｜' ||
            type === 'code' ||
            type === 'math' ||
            type === 'table' ||
            type === 'hr' ||
            /^\s*\|/.test(doc.slice(doc.lineAt(c - 2).from, c - 2)) ||
            inInlineCodeAt(c - 2) ||
            mathContext().inMath;
          if (!blocked && typeof config.onTriggerPipeLink === 'function') {
            closeAc();
            const lineIdx = doc.lineAt(c - 2).index;
            const bi = state.structure.lineToBlock ? state.structure.lineToBlock[lineIdx] : 0;
            try {
              config.onTriggerPipeLink({ from: c - 2, to: c, mode: 'live', blockIdx: bi });
            } catch (err) {
              console.error('[ce-engine] onTriggerPipeLink failed', err);
            }
            return true;
          }
        }
      }

      updateLatexAc();
      return false;
    }

    // ---- KaTeX autocomplete (live + textarea) ----------------------------
    function closeAc() {
      if (!ac.open && (!latexAcEl || (latexAcEl.classList && latexAcEl.classList.contains('hidden')))) {
        ac.open = false;
        return;
      }
      ac.open = false;
      ac.target = null;
      ac.items = [];
      ac.selectedIdx = 0;
      if (latexAcEl) {
        if (latexAcEl.classList) latexAcEl.classList.add('hidden');
        latexAcEl.innerHTML = '';
      }
    }

    function updateLatexAc() {
      if (!latexAcEl || destroyed) return;
      if (composing || !focused || !isCollapsed()) {
        if (ac.target === 'live') closeAc();
        return;
      }
      const ctx = mathContext();
      if (!ctx.inMath) {
        if (ac.target === 'live' || ac.open) closeAc();
        return;
      }
      const c = state.selection.head;
      const base = Math.max(0, c - 400);
      const before = state.doc.slice(base, c);
      const after = state.doc.slice(c, Math.min(docLen(), c + 4000));
      const catalog = (win && win.KATEX_COMPLETIONS) || root.KATEX_COMPLETIONS;
      const res = queryLatexCompletions(before, after, Boolean(ctx.multiline), catalog);
      if (!res || !res.items.length) {
        closeAc();
        return;
      }
      ac.open = true;
      ac.target = 'live';
      ac.anchorPos = res.anchorPos + base;
      ac.items = res.items.map((it) => ({
        ...it,
        replaceStart: it.replaceStart + base,
        replaceEnd: it.replaceEnd + base,
      }));
      ac.selectedIdx = 0;
      renderAcPopup();
    }

    function updateLatexAcForTextarea(ta) {
      if (!latexAcEl || !ta) return;
      if (ta.selectionStart !== ta.selectionEnd) {
        closeAc();
        return;
      }
      const caret = ta.selectionStart;
      const ctx = getSourceMathContext(ta.value, caret);
      if (!ctx.inMath) {
        closeAc();
        return;
      }
      const catalog = (win && win.KATEX_COMPLETIONS) || root.KATEX_COMPLETIONS;
      const res = queryLatexCompletions(ta.value.slice(0, caret), ta.value.slice(caret), ctx.multiline, catalog);
      if (!res || !res.items.length) {
        closeAc();
        return;
      }
      ac.open = true;
      ac.target = ta;
      ac.anchorPos = res.anchorPos;
      ac.items = res.items;
      ac.selectedIdx = 0;
      renderAcPopup();
    }

    function renderAcPopup() {
      if (!latexAcEl || !ac.items.length) {
        closeAc();
        return;
      }
      latexAcEl.innerHTML = '';
      for (let i = 0; i < ac.items.length; i++) {
        const it = ac.items[i];
        const row = docObj.createElement('div');
        row.className = `latex-ac-item${i === ac.selectedIdx ? ' is-selected' : ''}`;
        row.setAttribute('data-idx', String(i));
        row.setAttribute('role', 'option');
        const cmdSpan = docObj.createElement('span');
        cmdSpan.className = 'latex-ac-cmd';
        cmdSpan.textContent = it.label;
        const prevSpan = docObj.createElement('span');
        prevSpan.className = 'latex-ac-prev';
        prevSpan.innerHTML = renderAcPreviewHtml(it.prev);
        row.appendChild(cmdSpan);
        row.appendChild(prevSpan);
        latexAcEl.appendChild(row);
      }
      if (latexAcEl.classList) latexAcEl.classList.remove('hidden');
      positionAcPopup();
    }

    function syncAcSelectionInDom() {
      if (!latexAcEl) return;
      const children = latexAcEl.children || [];
      for (let i = 0; i < children.length; i++) {
        const isSel = i === ac.selectedIdx;
        if (children[i].classList) children[i].classList.toggle('is-selected', isSel);
        if (isSel && typeof children[i].scrollIntoView === 'function') {
          children[i].scrollIntoView({ block: 'nearest' });
        }
      }
    }

    let caretMirrorEl = null;

    function getTextareaCaretCoords(ta, charIndex) {
      if (typeof win.getComputedStyle !== 'function' || !docObj.body) {
        return { left: 16, top: 40, lineHeight: 20, appWidth: 340, appHeight: 600 };
      }
      if (!caretMirrorEl) {
        caretMirrorEl = docObj.createElement('div');
        caretMirrorEl.id = 'latex-caret-mirror';
        caretMirrorEl.setAttribute('aria-hidden', 'true');
        const st = caretMirrorEl.style;
        st.position = 'fixed';
        st.top = '-9999px';
        st.left = '-9999px';
        st.visibility = 'hidden';
        st.pointerEvents = 'none';
        st.whiteSpace = 'pre-wrap';
        st.wordBreak = 'break-word';
        docObj.body.appendChild(caretMirrorEl);
      }
      const cs = win.getComputedStyle(ta);
      for (const p of [
        'boxSizing',
        'width',
        'paddingTop',
        'paddingRight',
        'paddingBottom',
        'paddingLeft',
        'borderTopWidth',
        'borderRightWidth',
        'borderBottomWidth',
        'borderLeftWidth',
        'fontFamily',
        'fontSize',
        'fontWeight',
        'fontStyle',
        'lineHeight',
        'letterSpacing',
        'tabSize',
      ]) {
        caretMirrorEl.style[p] = cs[p];
      }
      caretMirrorEl.textContent = ta.value.slice(0, charIndex);
      const marker = docObj.createElement('span');
      marker.textContent = ta.value.slice(charIndex, charIndex + 1) || '|';
      caretMirrorEl.appendChild(marker);
      const taRect = ta.getBoundingClientRect();
      const appNode = getAppEl();
      const appRect = appNode ? appNode.getBoundingClientRect() : { left: 0, top: 0, width: 340, height: 600 };
      const lineH = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 13) * 1.6;
      return {
        left: taRect.left - appRect.left + marker.offsetLeft - ta.scrollLeft,
        top: taRect.top - appRect.top + marker.offsetTop - ta.scrollTop,
        lineHeight: lineH,
        appWidth: appRect.width || 340,
        appHeight: appRect.height || 600,
      };
    }

    function getLiveCaretCoords() {
      const appNode = getAppEl();
      const appRect =
        appNode && typeof appNode.getBoundingClientRect === 'function'
          ? appNode.getBoundingClientRect()
          : { left: 0, top: 0, width: 340, height: 600 };
      let rect = null;
      const sel = getDomSelection();
      if (sel && sel.rangeCount && domSelectionInsideRoot(sel)) {
        try {
          const range = sel.getRangeAt(0).cloneRange();
          range.collapse(false);
          let rr = range.getBoundingClientRect();
          if (!rr || (!rr.width && !rr.height && !rr.top && !rr.left)) {
            const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : [];
            rr = rects && rects.length ? rects[0] : null;
          }
          if (rr && (rr.height || rr.top || rr.left)) rect = rr;
        } catch {
          rect = null;
        }
      }
      if (!rect) {
        const map = lineMaps[state.doc.lineAt(state.selection.head).index];
        if (map && map.el && typeof map.el.getBoundingClientRect === 'function') {
          rect = map.el.getBoundingClientRect();
        }
      }
      if (!rect) rect = { left: 16, top: 40, height: 20 };
      return {
        left: rect.left - (appRect.left || 0),
        top: rect.top - (appRect.top || 0),
        lineHeight: rect.height || 20,
        appWidth: appRect.width || 340,
        appHeight: appRect.height || 600,
      };
    }

    function positionAcPopup() {
      if (!ac.open || !latexAcEl || !latexAcEl.style) return;
      let coords;
      try {
        coords = ac.target === 'live' ? getLiveCaretCoords() : getTextareaCaretCoords(ac.target, ac.anchorPos);
      } catch {
        coords = { left: 16, top: 40, lineHeight: 20, appWidth: 340, appHeight: 600 };
      }
      const popupW = Math.min(280, Math.max(210, coords.appWidth - 16));
      latexAcEl.style.width = `${popupW}px`;
      const popupH = Math.min(228, latexAcEl.scrollHeight || 180);
      const left = Math.max(8, Math.min(coords.left, coords.appWidth - popupW - 8));
      let top = coords.top + coords.lineHeight + 4;
      if (top + popupH > coords.appHeight - 28 && coords.top - popupH - 4 > 36) {
        top = coords.top - popupH - 4;
      }
      latexAcEl.style.left = `${Math.round(left)}px`;
      latexAcEl.style.top = `${Math.round(top)}px`;
    }

    function acceptAcItem(index = ac.selectedIdx) {
      const item = ac.items[index];
      const target = ac.target;
      if (!item || !target) {
        closeAc();
        return false;
      }
      const cursorTokenPos = item.ins.indexOf('$0');
      const cleanIns = item.ins.replace(/\$0/g, '');
      const caretOffset = cursorTokenPos !== -1 ? cursorTokenPos : cleanIns.length;
      closeAc();
      if (target === 'live') {
        const nextCaret = item.replaceStart + caretOffset;
        ensureFocus();
        dispatch({
          changes: { from: item.replaceStart, to: item.replaceEnd, insert: cleanIns },
          selection: { anchor: nextCaret, head: nextCaret },
          annotation: 'trigger',
        });
        if (item.retrigger) updateLatexAc();
        return true;
      }
      const ta = target;
      const val = ta.value;
      ta.value = val.slice(0, item.replaceStart) + cleanIns + val.slice(item.replaceEnd);
      const nextCaret = item.replaceStart + caretOffset;
      ta.focus();
      ta.setSelectionRange(nextCaret, nextCaret);
      notifySourceChange(ta, 'autocomplete');
      if (item.retrigger) updateLatexAcForTextarea(ta);
      return true;
    }

    function handleAcKeydown(e, target) {
      if (!ac.open || ac.target !== target) return false;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        ac.selectedIdx = (ac.selectedIdx + 1) % ac.items.length;
        syncAcSelectionInDom();
        return true;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        ac.selectedIdx = (ac.selectedIdx - 1 + ac.items.length) % ac.items.length;
        syncAcSelectionInDom();
        return true;
      }
      if ((e.key === 'Tab' && !e.shiftKey) || (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.shiftKey)) {
        e.preventDefault();
        e.stopPropagation();
        acceptAcItem(ac.selectedIdx);
        return true;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAc();
        return true;
      }
      return false;
    }

    if (latexAcEl) {
      on(latexAcEl, 'mousedown', (e) => e.preventDefault());
      on(latexAcEl, 'click', (e) => {
        const itemNode = closestMatching(
          e.target,
          '.latex-ac-item',
          (n) => hasElemClass(n, 'latex-ac-item'),
          latexAcEl
        );
        if (!itemNode) return;
        e.preventDefault();
        e.stopPropagation();
        acceptAcItem(Number(itemNode.getAttribute('data-idx')) || 0);
      });
    }

    // ---- Math & Inline Code Tab jump ------------------------------------
    function tryMathTabJump() {
      if (!isCollapsed()) return false;
      if (!mathContext().inMath) return false;
      const pos = state.selection.head;
      const after = state.doc.slice(pos, Math.min(docLen(), pos + 400));
      const m = after.match(/^[ \t]*\}\{/) || after.match(/^[ \t]*(?:\}|\)|\]|\$\$|\$|\\\)|\\\])/);
      if (!m) return false;
      setSelection(pos + m[0].length);
      return true;
    }

    function tryInlineCodeTabJump() {
      if (!isCollapsed()) return false;
      const pos = state.selection.head;
      const block = blockAtPos(pos);
      if (block && (block.type === 'code' || block.type === 'math' || block.type === 'hr')) {
        return false;
      }
      if (!inInlineCodeAt(pos)) return false;
      const line = state.doc.lineAt(pos);
      const after = line.text.slice(pos - line.from);
      const closeIdx = after.indexOf('`');
      if (closeIdx === -1) return false;
      setSelection(pos + closeIdx + 1);
      return true;
    }

    // ---- Arrow stepping around atomic widgets ---------------------------
    function widgetSegments(lineIdx) {
      const map = lineMaps[lineIdx];
      if (!map || !map.segments) return [];
      return map.segments.filter((s) => s.kind === 'widget');
    }

    function isPrefixWidget(seg) {
      const n = seg && seg.node;
      return Boolean((seg && seg.widget === 'prefix') || (n && n.getAttribute && n.getAttribute('data-ce-widget') === 'prefix'));
    }

    function handleHorizontalArrow(e) {
      if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return false;
      if (!isCollapsed()) return false;
      const doc = state.doc;
      const pos = state.selection.head;
      const line = doc.lineAt(pos);
      const block = blockAtLine(line.index);
      const pe = listPrefixEnd(block, line);
      let target = null;
      if (e.key === 'ArrowLeft') {
        if (pe !== null && pos <= pe) {
          if (line.index === 0) {
            e.preventDefault();
            if (pos !== pe) setSelection(pe);
            return true;
          }
          target = line.from - 1;
        } else if (pos === line.from && line.index > 0) {
          target = line.from - 1;
        } else {
          const w = widgetSegments(line.index).find((s) => !isPrefixWidget(s) && s.rawTo === pos && s.rawFrom < pos);
          if (w) target = w.rawFrom;
        }
      } else {
        if (pe !== null && pos < pe) {
          target = pe;
        } else if (pos === line.to && line.index < doc.lineCount - 1) {
          const next = doc.line(line.index + 1);
          const npe = listPrefixEnd(blockAtLine(next.index), next);
          target = npe !== null ? npe : next.from;
        } else {
          const w = widgetSegments(line.index).find((s) => !isPrefixWidget(s) && s.rawFrom === pos && s.rawTo > pos);
          if (w) target = w.rawTo;
        }
      }
      if (target === null || target === pos) return false;
      e.preventDefault();
      setSelection(target);
      return true;
    }

    function isConcealedBlockLine(lineIdx) {
      const map = lineMaps[lineIdx];
      if (!map || !map.el) return false;
      if (map.collapsed || hasElemClass(map.el, 'ce-line-collapsed')) return true;
      if (
        Array.isArray(map.segments) &&
        map.segments.some(
          (s) =>
            s.kind === 'widget' &&
            (s.widget === 'math-block' || s.widget === 'table-block' || s.widget === 'hr')
        )
      ) {
        return true;
      }
      if (typeof map.el.querySelector !== 'function') return false;
      return Boolean(
        map.el.querySelector('[data-ce-widget="math-block"],[data-ce-widget="table-block"],[data-ce-widget="hr"]')
      );
    }

    function handleVerticalArrow(e) {
      if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return false;
      if (!isCollapsed()) return false;
      const doc = state.doc;
      const pos = state.selection.head;
      const line = doc.lineAt(pos);
      const dir = e.key === 'ArrowDown' ? 1 : -1;
      const curBlock = blockAtLine(line.index);
      const nIdx =
        dir > 0
          ? (curBlock && curBlock.endLine > line.index && isConcealedBlockLine(line.index) ? curBlock.endLine : line.index) + 1
          : line.index - 1;
      if (nIdx < 0 || nIdx >= doc.lineCount) return false;
      const nb = blockAtLine(nIdx);
      if (!nb || nb === curBlock) return false;
      if (nb.type !== 'math' && nb.type !== 'table' && nb.type !== 'hr') return false;
      if (!isConcealedBlockLine(nb.startLine)) return false;
      if (!caretOnEdgeVisualRow(line.index, dir)) return false;
      let target;
      if (nb.type === 'math') {
        target = dir > 0 ? nb.innerFrom ?? nb.from : nb.innerTo ?? nb.to;
      } else if (nb.type === 'table') {
        target = dir > 0 ? doc.line(nb.startLine).to : doc.line(nb.endLine).to;
      } else {
        target = nb.from;
      }
      e.preventDefault();
      setSelection(target);
      return true;
    }

    function caretOnEdgeVisualRow(lineIdx, dir) {
      const map = lineMaps[lineIdx];
      const sel = getDomSelection();
      if (!map || !map.el || !sel || !sel.rangeCount || typeof map.el.getBoundingClientRect !== 'function') {
        return true;
      }
      try {
        const lr = map.el.getBoundingClientRect();
        const r = docObj.createRange();
        r.setStart(sel.focusNode, sel.focusOffset);
        r.collapse(true);
        const cr = r.getBoundingClientRect();
        if (!lr || !cr || !lr.height || !cr.height) return true;
        return dir > 0 ? cr.bottom >= lr.bottom - cr.height * 0.8 : cr.top <= lr.top + cr.height * 0.8;
      } catch {
        return true;
      }
    }

    // ---- Ctrl+Enter ------------------------------------------------------
    function handleCtrlEnter() {
      const block = blockAtPos(state.selection.head);
      if (!block || (block.type !== 'code' && block.type !== 'math' && block.type !== 'table')) return false;
      ensureFocus();
      const dm = DMod();
      const tr =
        typeof dm.insertLineAfterBlock === 'function'
          ? dm.insertLineAfterBlock(state, block.index)
          : {
              changes: { from: state.doc.line(block.endLine).to, to: state.doc.line(block.endLine).to, insert: '\n' },
              selection: {
                anchor: state.doc.line(block.endLine).to + 1,
                head: state.doc.line(block.endLine).to + 1,
              },
              annotation: 'enter',
            };
      if (!tr) return false;
      dispatch(tr);
      return true;
    }

    // ---- Event handlers -------------------------------------------------
    function onKeyDown(e) {
      if (destroyed) return;
      if (composing || e.isComposing || e.keyCode === 229) return;
      if (!pendingCompositionCommit) syncSelectionFromDom();
      if (pendingCompositionCommit) commitComposition();
      if (handleAcKeydown(e, 'live')) return;

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key || '';
      const lower = key.length === 1 ? key.toLowerCase() : key;

      if (mod && !e.altKey) {
        if (lower === 'z') {
          e.preventDefault();
          if (e.shiftKey) redo();
          else undo();
          return;
        }
        if (lower === 'y') {
          e.preventDefault();
          redo();
          return;
        }
        if (lower === 'b') {
          e.preventDefault();
          applyFormat('bold');
          return;
        }
        if (lower === 'i') {
          e.preventDefault();
          applyFormat('italic');
          return;
        }
        if (lower === 'a') {
          e.preventDefault();
          selectAll();
          return;
        }
        if (key === 'Enter') {
          if (handleCtrlEnter()) e.preventDefault();
          return;
        }
      }

      if (key === 'Tab') {
        e.preventDefault();
        if (!e.shiftKey && (tryMathTabJump() || tryInlineCodeTabJump())) return;
        const tr = DMod().indentSelection(state, Boolean(e.shiftKey));
        if (tr) dispatch(tr);
        return;
      }

      if (key === 'Backspace' || key === 'Delete') {
        e.preventDefault();
        const dir = key === 'Backspace' ? -1 : 1;
        const unit = e.ctrlKey || e.altKey ? 'word' : e.metaKey ? 'line' : 'char';
        cmdDelete(dir, unit);
        if (dir < 0) updateLatexAc();
        else closeAc();
        return;
      }

      if (key === 'Enter' && !mod && !e.altKey) {
        e.preventDefault();
        closeAc();
        if (e.shiftKey) cmdLineBreak();
        else cmdNewline();
        return;
      }

      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        handleHorizontalArrow(e);
        return;
      }
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        handleVerticalArrow(e);
      }
    }

    function onKeyUp(e) {
      if (destroyed || composing) return;
      const k = e.key;
      if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'Home' || k === 'End' || k === 'ArrowUp' || k === 'ArrowDown') {
        updateLatexAc();
      }
    }

    function staticRangeToDoc(r) {
      if (!r) return null;
      try {
        const fake = {
          anchorNode: r.startContainer,
          anchorOffset: r.startOffset,
          focusNode: r.endContainer,
          focusOffset: r.endOffset,
          rangeCount: 1,
          isCollapsed: r.startContainer === r.endContainer && r.startOffset === r.endOffset,
          getRangeAt: () => r,
        };
        const res = SMap().domSelectionToDocRange(rootEl, state.doc, lineMaps, fake);
        if (!res) return null;
        return { from: clampPos(Math.min(res.anchor, res.head)), to: clampPos(Math.max(res.anchor, res.head)) };
      } catch {
        return null;
      }
    }

    function eventText(e) {
      if (typeof e.data === 'string') return e.data;
      const dt = e.dataTransfer;
      if (dt && typeof dt.getData === 'function') return dt.getData('text/plain') || '';
      return '';
    }

    const COMPOSITION_INPUT_TYPES = new Set(['insertCompositionText', 'deleteCompositionText', 'insertFromComposition']);

    function onBeforeInput(e) {
      if (destroyed) return;
      const it = e.inputType || '';
      if (composing || e.isComposing || COMPOSITION_INPUT_TYPES.has(it)) return;
      if (pendingCompositionCommit) commitComposition();
      else syncSelectionFromDom();
      e.preventDefault();
      switch (it) {
        case 'insertText': {
          const text = eventText(e).replace(/\r\n?/g, '\n');
          if (!text) return;
          if (text === '\n') {
            cmdNewline();
            return;
          }
          cmdInsertText(text, 'typing');
          runPostInputTriggers(it);
          return;
        }
        case 'insertReplacementText': {
          const text = eventText(e).replace(/\r\n?/g, '\n');
          const ranges = typeof e.getTargetRanges === 'function' ? e.getTargetRanges() : [];
          const r = ranges && ranges.length ? staticRangeToDoc(ranges[0]) : null;
          if (r) {
            replaceRange(r.from, r.to, text, { annotation: 'typing', select: 'end' });
          } else {
            cmdInsertText(text, 'typing');
          }
          return;
        }
        case 'insertParagraph':
          closeAc();
          cmdNewline();
          return;
        case 'insertLineBreak':
          closeAc();
          cmdLineBreak();
          return;
        case 'deleteContentBackward':
          cmdDelete(-1, 'char');
          updateLatexAc();
          return;
        case 'deleteContentForward':
        case 'deleteContent':
          cmdDelete(1, 'char');
          closeAc();
          return;
        case 'deleteWordBackward':
          cmdDelete(-1, 'word');
          updateLatexAc();
          return;
        case 'deleteWordForward':
          cmdDelete(1, 'word');
          closeAc();
          return;
        case 'deleteSoftLineBackward':
        case 'deleteHardLineBackward':
          cmdDelete(-1, 'line');
          closeAc();
          return;
        case 'deleteSoftLineForward':
        case 'deleteHardLineForward':
          cmdDelete(1, 'line');
          closeAc();
          return;
        case 'historyUndo':
          undo();
          return;
        case 'historyRedo':
          redo();
          return;
        case 'insertFromPaste':
        case 'insertFromPasteAsQuotation':
        case 'insertFromYank': {
          const text = eventText(e).replace(/\r\n?/g, '\n');
          if (text) pasteText(text);
          return;
        }
        case 'insertFromDrop': {
          const text = eventText(e).replace(/\r\n?/g, '\n');
          if (!text) return;
          const ranges = typeof e.getTargetRanges === 'function' ? e.getTargetRanges() : [];
          const r = ranges && ranges.length ? staticRangeToDoc(ranges[0]) : null;
          if (r) setStateSelection({ anchor: r.from, head: r.to });
          pasteText(text, 'paste');
          return;
        }
        case 'deleteByCut':
        case 'deleteByDrag':
          if (!isCollapsed()) {
            const from = selFrom();
            const to = selTo();
            dispatch({
              changes: { from, to, insert: '' },
              selection: { anchor: from, head: from },
              annotation: it === 'deleteByCut' ? 'cut' : 'delete-range',
            });
          }
          return;
        case 'formatBold':
          applyFormat('bold');
          return;
        case 'formatItalic':
          applyFormat('italic');
          return;
        default:
          // Any other DOM mutation (formatUnderline, insertOrderedList, ...)
          // is blocked to keep the DOM fully controlled.
          return;
      }
    }

    function pasteText(text, annotation = 'paste') {
      const from = selFrom();
      const to = selTo();
      const tr = {
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length, head: from + text.length },
        annotation,
      };
      ensureFocus();
      closeAc();
      return dispatch(tr);
    }

    function stopClipboardPropagation(e) {
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    }

    function onCopy(e) {
      if (destroyed) return;
      syncSelectionFromDom();
      const from = selFrom();
      const to = selTo();
      if (from === to) return;
      e.preventDefault();
      stopClipboardPropagation(e);
      const text = state.doc.slice(from, to);
      if (e.clipboardData && typeof e.clipboardData.setData === 'function') {
        e.clipboardData.setData('text/plain', text);
      }
    }

    function onCut(e) {
      if (destroyed) return;
      syncSelectionFromDom();
      const from = selFrom();
      const to = selTo();
      if (from === to) return;
      e.preventDefault();
      stopClipboardPropagation(e);
      const text = state.doc.slice(from, to);
      if (e.clipboardData && typeof e.clipboardData.setData === 'function') {
        e.clipboardData.setData('text/plain', text);
      }
      ensureFocus();
      closeAc();
      dispatch({
        changes: { from, to, insert: '' },
        selection: { anchor: from, head: from },
        annotation: 'cut',
      });
    }

    function onPaste(e) {
      if (destroyed) return;
      if (composing) return;
      e.preventDefault();
      stopClipboardPropagation(e);
      if (pendingCompositionCommit) commitComposition();
      else syncSelectionFromDom();
      const dt = e.clipboardData;
      const raw = dt && typeof dt.getData === 'function' ? dt.getData('text/plain') : '';
      const text = String(raw || '').replace(/\r\n?/g, '\n');
      if (!text) return;
      pasteText(text, 'paste');
    }

    // ---- IME bridge -------------------------------------------------------
    function onCompositionStart() {
      if (destroyed) return;
      if (pendingCompositionCommit) commitComposition();
      else syncSelectionFromDom();
      compositionSeq++;
      closeAc();
      ensureFocus();
      const sel = state.selection;
      if (sel.anchor !== sel.head) {
        const from = selFrom(sel);
        const to = selTo(sel);
        const prev = state;
        const dm = DMod();
        const tr =
          (typeof dm.deleteRange === 'function' && dm.deleteRange(prev, 'delete-range')) || {
            changes: { from, to, insert: '' },
            selection: { anchor: from, head: from },
            annotation: 'delete-range',
          };
        state = prev.apply(tr);
        try {
          history.record(prev, state, tr);
        } catch (err) {
          console.error('[ce-engine] history.record failed', err);
        }
        composingLineIdx = state.doc.lineAt(state.selection.head).index;
        renderNow({ forceLines: [composingLineIdx] });
        restoreDomSelection();
        notifyChange('delete-range');
        notifySelection();
      } else {
        const lineIdx = state.doc.lineAt(sel.head).index;
        composingLineIdx = lineIdx;
        const before = lineMaps[lineIdx] && lineMaps[lineIdx].el;
        renderNow();
        if (lineMaps[lineIdx] && lineMaps[lineIdx].el !== before) restoreDomSelection();
      }
      composing = true;
    }

    function onCompositionEnd() {
      if (destroyed) return;
      composing = false;
      pendingCompositionCommit = true;
      const seq = compositionSeq;
      raf(() => {
        if (destroyed) return;
        if (composing || seq !== compositionSeq) return; // a new composition already took over
        if (pendingCompositionCommit) commitComposition();
      });
    }

    function shouldIgnoreDirtyNode(node) {
      if (!node || node.nodeType !== 1) return false;
      const w = node.getAttribute && node.getAttribute('data-ce-widget');
      if (w === 'prefix' || w === 'preview') return true;
      if (node.classList && node.classList.contains('ce-code-hint')) return true;
      if (node.tagName === 'BR' && node.getAttribute && node.getAttribute('data-ce-empty') === '1') return true;
      return false;
    }

    // Counts plain characters (same rules as extractPlainLineTextFromDirtyDom)
    // up to the DOM point (node, offset) inside lineEl.
    function caretOffsetInDirtyLine(lineEl, node, offset) {
      if (!node || !(node === lineEl || lineEl.contains(node))) return -1;
      let count = 0;
      let found = -1;
      const walk = (cur) => {
        if (found >= 0) return;
        if (cur.nodeType === 3) {
          const data = cur.data || '';
          if (cur === node) {
            const upto = data.slice(0, offset);
            count += upto.replace(/\u200B/g, '').length;
            found = count;
            return;
          }
          count += data.replace(/\u200B/g, '').length;
          return;
        }
        if (cur.nodeType !== 1) return;
        if (shouldIgnoreDirtyNode(cur)) {
          if (cur === node || cur.contains(node)) found = count;
          return;
        }
        const kids = cur.childNodes || [];
        for (let i = 0; i < kids.length; i++) {
          if (cur === node && i === offset) {
            found = count;
            return;
          }
          walk(kids[i]);
          if (found >= 0) return;
        }
        if (cur === node) found = count;
      };
      walk(lineEl);
      return found;
    }

    function commitComposition() {
      pendingCompositionCommit = false;
      const lineIdx = composingLineIdx;
      if (lineIdx < 0 || lineIdx >= state.doc.lineCount) {
        composingLineIdx = -1;
        renderNow({ forceAll: true });
        restoreDomSelection();
        return false;
      }
      const map = lineMaps[lineIdx];
      const lineEl = map && map.el;
      if (!lineEl || lineEl.parentNode !== rootEl) {
        composingLineIdx = -1;
        renderNow({ forceAll: true });
        restoreDomSelection();
        return false;
      }
      const line = state.doc.line(lineIdx);
      const block = blockAtLine(lineIdx);
      const sel = getDomSelection();
      const wasComposingDom = hasElemClass(lineEl, 'is-composing');
      const sm = SMap();

      // If the line was NOT rendered in plain 1:1 composing mode (e.g. onInput
      // safety net or compositionend without compositionstart on a concealed
      // line), prefer SegmentMap.extractDirtyLineRaw so concealed syntax gaps
      // and widgets are preserved.
      if (!wasComposingDom && typeof sm.extractDirtyLineRaw === 'function') {
        let dirty = null;
        try {
          dirty = sm.extractDirtyLineRaw(
            map,
            state.doc,
            sel && sel.rangeCount ? sel.focusNode : null,
            sel && sel.rangeCount ? sel.focusOffset : 0
          );
        } catch (err) {
          console.error('[ce-engine] extractDirtyLineRaw failed', err);
        }
        if (dirty && typeof dirty.text === 'string') {
          const fullNew = dirty.text.replace(/\u200B/g, '').replace(/\r\n?/g, '\n');
          const fullOld = state.doc.slice(dirty.from, dirty.to);
          const caretHint = dirty.caret >= 0 ? Math.min(dirty.caret, fullNew.length) : -1;
          composingLineIdx = -1;
          const change = computeTextChange(fullOld, fullNew, caretHint);
          if (!change) {
            renderNow({ forceLines: [lineIdx] });
            restoreDomSelection();
            updateLatexAc();
            return false;
          }
          const absFrom = dirty.from + change.from;
          const absTo = dirty.from + change.to;
          const caretAbs = absFrom + change.insert.length;
          dispatch(
            {
              changes: { from: absFrom, to: absTo, insert: change.insert },
              selection: { anchor: caretAbs, head: caretAbs },
              annotation: 'typing',
            },
            { forceLines: [lineIdx] }
          );
          runPostInputTriggers('insertCompositionText');
          return true;
        }
      }

      let newText = '';
      try {
        newText = sm.extractPlainLineTextFromDirtyDom(lineEl, block, { doc: state.doc });
      } catch (err) {
        console.error('[ce-engine] extractPlainLineTextFromDirtyDom failed', err);
        newText = line.text;
      }
      newText = String(newText ?? '').replace(/\u200B/g, '').replace(/\r\n?/g, '\n');

      // Determine whether the extracted text excludes the list prefix widget.
      let base = 0;
      const pe = listPrefixEnd(block, line);
      const hasPrefixWidget =
        pe !== null &&
        ((Array.isArray(map.segments) && map.segments.some((s) => isPrefixWidget(s))) ||
          hasDirectOrDescendantWidget(lineEl, 'prefix'));
      if (hasPrefixWidget) {
        const rawPrefix = line.text.slice(0, pe - line.from);
        if (!newText.startsWith(rawPrefix)) base = pe - line.from;
      }
      const oldText = line.text.slice(base);

      let caret = -1;
      if (sel && sel.rangeCount) caret = caretOffsetInDirtyLine(lineEl, sel.focusNode, sel.focusOffset);
      if (caret > newText.length) caret = newText.length;

      composingLineIdx = -1;
      const change = computeTextChange(oldText, newText, caret);
      if (!change) {
        renderNow({ forceLines: [lineIdx] });
        restoreDomSelection();
        updateLatexAc();
        return false;
      }
      const absFrom = line.from + base + change.from;
      const absTo = line.from + base + change.to;
      const caretAbs = absFrom + change.insert.length;
      dispatch(
        {
          changes: { from: absFrom, to: absTo, insert: change.insert },
          selection: { anchor: caretAbs, head: caretAbs },
          annotation: 'typing',
        },
        { forceLines: [lineIdx] }
      );
      runPostInputTriggers('insertCompositionText');
      return true;
    }

    // Safety net: a DOM mutation slipped through without a cancelable
    // beforeinput (rare platform paths). Reconcile the dirty line.
    function onInput(e) {
      if (destroyed || composing || pendingCompositionCommit) return;
      const it = (e && e.inputType) || '';
      if (COMPOSITION_INPUT_TYPES.has(it) || (e && e.isComposing)) return;
      const sel = getDomSelection();
      if (!domSelectionInsideRoot(sel)) {
        renderNow({ forceAll: true });
        return;
      }
      let node = sel.focusNode;
      while (node && node.parentNode !== rootEl) node = node.parentNode;
      const idx = node ? lineMaps.findIndex((m) => m.el === node) : -1;
      if (idx < 0 || rootChildCount() !== lineMaps.length) {
        renderNow({ forceAll: true });
        restoreDomSelection();
        return;
      }
      composingLineIdx = idx;
      commitComposition();
    }

    // ---- Selection / focus / pointer ------------------------------------
    function onSelectionChange() {
      if (destroyed || composing || pendingCompositionCommit) return;
      const r = readDomSelection();
      if (!r) return;
      if (!setStateSelection(r)) return;
      notifySelection();
      if (isPointerDragging) {
        pendingRender = true;
        return;
      }
      renderNow();
      restoreDomSelection();
      updateLatexAc();
    }

    function onFocus() {
      if (destroyed) return;
      focused = true;
      if (typeof config.onFocusChange === 'function') config.onFocusChange(true);
      if (isPointerDragging) {
        pendingRender = true;
        return;
      }
      syncSelectionFromDom();
      renderNow();
      restoreDomSelection();
    }

    function onBlur() {
      if (destroyed) return;
      if (composing) {
        composing = false;
        pendingCompositionCommit = true;
      }
      if (pendingCompositionCommit) commitComposition();
      focused = false;
      if (ac.target === 'live') closeAc();
      if (typeof config.onFocusChange === 'function') config.onFocusChange(false);
      renderNow();
    }

    function onPointerDown(e) {
      if (destroyed) return;
      if (e.button !== undefined && e.button !== 0) return;
      isPointerDragging = true;
      lastClickWasDrag = false;
      pointerDownInfo = { x: e.clientX || 0, y: e.clientY || 0, target: e.target };
    }

    function flushAfterPointer() {
      if (destroyed || isPointerDragging) return;
      if (!composing && !pendingCompositionCommit) {
        const r = readDomSelection();
        if (r) setStateSelection(r);
      }
      renderNow();
      restoreDomSelection();
      updateLatexAc();
      notifySelection();
    }

    function onPointerUp(e) {
      if (!isPointerDragging) return;
      isPointerDragging = false;
      if (pointerDownInfo && e) {
        const dx = (e.clientX || 0) - pointerDownInfo.x;
        const dy = (e.clientY || 0) - pointerDownInfo.y;
        lastClickWasDrag = dx * dx + dy * dy > 16;
      }
      const keepTargetForClick =
        !lastClickWasDrag &&
        !(e && e.shiftKey) &&
        e &&
        Boolean(
          closestMatching(
            e.target,
            'input.block-checkbox, a',
            (n) =>
              (n.tagName === 'INPUT' && hasElemClass(n, 'block-checkbox')) || n.tagName === 'A',
            rootEl
          )
        );
      if (keepTargetForClick) {
        defer(flushAfterPointer);
      } else {
        flushAfterPointer();
      }
    }

    function widgetFromTarget(target) {
      return closestMatching(
        target,
        '[data-ce-widget]',
        (n) => Boolean(n.getAttribute && n.getAttribute('data-ce-widget')),
        rootEl
      );
    }

    function onMouseDown(e) {
      if (destroyed) return;
      if (e.button !== undefined && e.button !== 0) return;
      const target = e.target;
      if (!target) return;

      // Checkbox: keep caret where it is, toggle on click.
      const cb = closestMatching(
        target,
        'input.block-checkbox',
        (n) => n.tagName === 'INPUT' && hasElemClass(n, 'block-checkbox'),
        rootEl
      );
      if (cb) {
        e.preventDefault();
        return;
      }

      // Concealed link: open on click without moving the caret into it.
      const anchor = closestMatching(
        target,
        'a.md-conv-link, a.md-file-link, a.md-ext-link',
        (n) =>
          n.tagName === 'A' &&
          (hasElemClass(n, 'md-conv-link') ||
            hasElemClass(n, 'md-file-link') ||
            hasElemClass(n, 'md-ext-link')),
        rootEl
      );
      if (anchor && !e.shiftKey) {
        e.preventDefault();
        return;
      }

      const w = widgetFromTarget(target);
      if (!w) return;
      const kind = w.getAttribute('data-ce-widget');
      if (kind === 'prefix' || kind === 'preview') {
        if (kind === 'preview') e.preventDefault();
        return;
      }
      if (e.shiftKey) return;
      const rawFrom = Number(w.getAttribute('data-raw-from'));
      if (!Number.isFinite(rawFrom)) return;
      e.preventDefault();
      isPointerDragging = false;
      const pos = caretTargetForWidget(w, kind, rawFrom, target);
      ensureFocus();
      setSelection(pos);
    }

    function caretTargetForWidget(w, kind, rawFrom, target) {
      const doc = state.doc;
      const block = blockAtPos(rawFrom);
      if (kind === 'math-block' && block && block.type === 'math') {
        return typeof block.innerFrom === 'number' ? block.innerFrom : block.from;
      }
      if (kind === 'table-block' && block && block.type === 'table') {
        let lineIdx = block.startLine;
        const tr = closestMatching(target, 'tr', (n) => n.tagName === 'TR', w);
        if (tr && typeof tr.rowIndex === 'number' && tr.rowIndex >= 0) {
          lineIdx = tr.rowIndex === 0 ? block.startLine : block.startLine + 1 + tr.rowIndex;
        } else if (tr && tr.parentNode) {
          const inHead = tr.parentNode.tagName === 'THEAD';
          const siblings = Array.prototype.slice.call(tr.parentNode.children || tr.parentNode.childNodes || []);
          const idx = siblings.indexOf(tr);
          lineIdx = inHead ? block.startLine : block.startLine + 2 + Math.max(0, idx);
        }
        lineIdx = Math.max(block.startLine, Math.min(block.endLine, lineIdx));
        return doc.line(lineIdx).to;
      }
      if (kind === 'hr') return clampPos(rawFrom);
      if (kind === 'math') {
        const s = doc.slice(rawFrom, rawFrom + 2);
        const off = s === '$$' || s === '\\(' || s === '\\[' ? 2 : 1;
        return clampPos(rawFrom + off);
      }
      return clampPos(rawFrom);
    }

    function onClick(e) {
      if (destroyed) return;
      const target = e.target;
      if (!target) return;

      const cb = closestMatching(
        target,
        'input.block-checkbox',
        (n) => n.tagName === 'INPUT' && hasElemClass(n, 'block-checkbox'),
        rootEl
      );
      if (cb) {
        e.preventDefault();
        const lineIdx = Number(cb.getAttribute('data-todo-line'));
        toggleTodoAtLine(lineIdx);
        return;
      }

      const anchor = closestMatching(target, 'a', (n) => n.tagName === 'A', rootEl);
      if (anchor) {
        e.preventDefault();
        const sel = getDomSelection();
        const nonCollapsed = sel && sel.rangeCount && !sel.isCollapsed && domSelectionInsideRoot(sel);
        if (lastClickWasDrag || nonCollapsed) return;
        if (typeof config.onOpenLink === 'function') {
          const ds = anchor.dataset || {};
          try {
            config.onOpenLink({
              anchor,
              convId: ds.convId || anchor.getAttribute('data-conv-id') || '',
              fileUri: ds.fileUri || anchor.getAttribute('data-file-uri') || '',
              href: anchor.getAttribute('href') || '',
            });
          } catch (err) {
            console.error('[ce-engine] onOpenLink failed', err);
          }
        }
      }
    }

    function toggleTodoAtLine(lineIdx) {
      if (!Number.isFinite(lineIdx) || lineIdx < 0 || lineIdx >= state.doc.lineCount) return false;
      const line = state.doc.line(lineIdx);
      const m = line.text.match(/^([ \t]*[-*+] \[)([ xX])\]/);
      if (!m) return false;
      const pos = line.from + m[1].length;
      const checked = m[2].toLowerCase() === 'x';
      const scrollEl = getScrollEl();
      const scrollTop = scrollEl ? scrollEl.scrollTop : 0;
      dispatch(
        {
          changes: { from: pos, to: pos + 1, insert: checked ? ' ' : 'x' },
          selection: { anchor: state.selection.anchor, head: state.selection.head },
          annotation: 'format',
        },
        { scroll: false, restore: focused }
      );
      if (scrollEl) scrollEl.scrollTop = scrollTop;
      return true;
    }

    function onDragStart(e) {
      // Internal drag-move of text would mutate the DOM outside our control.
      e.preventDefault();
    }

    function onDrop(e) {
      // Let beforeinput(insertFromDrop) handle text drops; block file/HTML drops.
      const dt = e.dataTransfer;
      const text = dt && typeof dt.getData === 'function' ? dt.getData('text/plain') : '';
      if (!text) e.preventDefault();
    }

    on(rootEl, 'keydown', onKeyDown);
    on(rootEl, 'keyup', onKeyUp);
    on(rootEl, 'beforeinput', onBeforeInput);
    on(rootEl, 'input', onInput);
    on(rootEl, 'copy', onCopy);
    on(rootEl, 'cut', onCut);
    on(rootEl, 'paste', onPaste);
    on(rootEl, 'compositionstart', onCompositionStart);
    on(rootEl, 'compositionend', onCompositionEnd);
    on(rootEl, 'focus', onFocus);
    on(rootEl, 'blur', onBlur);
    on(rootEl, 'pointerdown', onPointerDown);
    on(rootEl, 'mousedown', onMouseDown);
    on(rootEl, 'click', onClick);
    on(rootEl, 'dragstart', onDragStart);
    on(rootEl, 'drop', onDrop);
    on(win, 'pointerup', onPointerUp);
    on(win, 'pointercancel', onPointerUp);
    on(docObj, 'selectionchange', onSelectionChange);
    on(win, 'resize', () => {
      if (ac.open) positionAcPopup();
    });
    const scrollElAtInit = getScrollEl();
    if (scrollElAtInit) {
      on(scrollElAtInit, 'scroll', () => {
        if (ac.open && ac.target === 'live') positionAcPopup();
      });
    }

    // ---- Source Mode textarea helpers ------------------------------------
    function notifySourceChange(ta, annotation) {
      if (typeof config.onChange === 'function') {
        try {
          config.onChange(ta.value, { annotation, source: true });
        } catch (err) {
          console.error('[ce-engine] onChange failed', err);
        }
      }
    }

    function replaceTextareaRange(ta, start, end, insertText) {
      const before = ta.value.slice(0, start);
      const after = ta.value.slice(end);
      const expected = before + insertText + after;
      const nextCaret = start + insertText.length;
      applyingTextareaEdit = true;
      try {
        let applied = false;
        if (docObj.activeElement === ta && typeof docObj.execCommand === 'function') {
          ta.setSelectionRange(start, end);
          try {
            applied = docObj.execCommand('insertText', false, insertText);
          } catch {
            applied = false;
          }
        }
        if (!applied || ta.value !== expected) ta.value = expected;
        ta.setSelectionRange(nextCaret, nextCaret);
      } finally {
        applyingTextareaEdit = false;
      }
      notifySourceChange(ta, 'trigger');
      return true;
    }

    function upgradeTextareaSubstring(ta, oldStr, newStr) {
      const curVal = ta.value;
      const pos = curVal.indexOf(oldStr);
      if (pos === -1) return false;
      const delta = newStr.length - oldStr.length;
      const s = ta.selectionStart;
      const e = ta.selectionEnd;
      applyingTextareaEdit = true;
      try {
        ta.value = curVal.slice(0, pos) + newStr + curVal.slice(pos + oldStr.length);
        const adj = (p) => (p >= pos + oldStr.length ? p + delta : p);
        ta.setSelectionRange(adj(s), adj(e));
      } finally {
        applyingTextareaEdit = false;
      }
      notifySourceChange(ta, 'trigger');
      return true;
    }

    function isSourceInCodeFence(val, pos) {
      const probe = val.slice(0, pos);
      return (probe.match(/^\s*```/gm) || []).length % 2 === 1;
    }

    function isSourceInlineCode(val, pos) {
      if (isSourceInCodeFence(val, pos)) return false;
      const lineStart = pos > 0 ? val.lastIndexOf('\n', pos - 1) + 1 : 0;
      const before = val.slice(lineStart, pos);
      let inCode = false;
      for (let k = 0; k < before.length; k++) {
        if (!inCode && before[k] === '\\') {
          k++;
          continue;
        }
        if (before[k] === '`') inCode = !inCode;
      }
      return inCode;
    }

    function textareaNormalizeChineseMath(ta, inputType) {
      if (ta.selectionStart !== ta.selectionEnd) return false;
      const it = String(inputType || '');
      if (
        it === 'insertFromPaste' ||
        it === 'insertFromDrop' ||
        it === 'historyUndo' ||
        it === 'historyRedo' ||
        it.startsWith('delete')
      ) {
        return false;
      }
      const val = ta.value;
      const caret = ta.selectionStart;
      if (caret >= 2 && /^[￥¥]{2}$/.test(val.slice(caret - 2, caret))) {
        if (isSourceInCodeFence(val, caret - 2) || isSourceInlineCode(val, caret - 2)) return false;
        replaceTextareaRange(ta, caret - 2, caret, '$$');
        ta.setSelectionRange(caret - 1, caret - 1);
        return true;
      }
      if (caret >= 2 && CHINESE_BACKTICK_PAIR_RE.test(val.slice(caret - 2, caret))) {
        if (
          isSourceInCodeFence(val, caret - 2) ||
          isSourceInlineCode(val, caret - 2) ||
          getSourceMathContext(val, caret - 2).inMath
        ) {
          return false;
        }
        replaceTextareaRange(ta, caret - 2, caret, '``');
        ta.setSelectionRange(caret - 1, caret - 1);
        return true;
      }
      if (caret >= 1 && val[caret - 1] === '、' && getSourceMathContext(val, caret).inMath) {
        replaceTextareaRange(ta, caret - 1, caret, '\\');
        return true;
      }
      return false;
    }

    function textareaPipeTrigger(ta, inputType) {
      if (ta.selectionStart !== ta.selectionEnd) return false;
      const it = String(inputType || '');
      if (
        it === 'insertFromPaste' ||
        it === 'insertFromDrop' ||
        it === 'historyUndo' ||
        it === 'historyRedo' ||
        it.startsWith('delete')
      ) {
        return false;
      }
      const val = ta.value;
      const caret = ta.selectionStart;
      if (caret < 2) return false;
      const pair = val.slice(caret - 2, caret);
      if (pair !== '||' && pair !== '｜｜') return false;
      const prevCh = caret >= 3 ? val[caret - 3] : '';
      const nextCh = caret < val.length ? val[caret] : '';
      if (prevCh === '\\' || prevCh === '|' || prevCh === '｜') return false;
      if (nextCh === '|' || nextCh === '｜') return false;
      const triggerStart = caret - 2;
      const beforeAll = val.slice(0, triggerStart);
      if ((beforeAll.match(/^\s*```/gm) || []).length % 2 === 1) return false;
      const lineStart = triggerStart > 0 ? val.lastIndexOf('\n', triggerStart - 1) + 1 : 0;
      const lineBefore = val.slice(lineStart, triggerStart);
      if (/^\s*\|/.test(lineBefore)) return false;
      let ticks = 0;
      for (let k = 0; k < lineBefore.length; k++) {
        if (lineBefore[k] === '\\') {
          k++;
          continue;
        }
        if (lineBefore[k] === '`') ticks++;
      }
      if (ticks % 2 === 1) return false;
      if (getSourceMathContext(val, triggerStart).inMath) return false;
      if (typeof config.onTriggerPipeLink !== 'function') return false;
      closeAc();
      try {
        config.onTriggerPipeLink({ from: triggerStart, to: caret, mode: 'source', textarea: ta });
      } catch (err) {
        console.error('[ce-engine] onTriggerPipeLink failed', err);
      }
      return true;
    }

    function textareaMathTabJump(ta) {
      if (ta.selectionStart !== ta.selectionEnd) return false;
      const pos = ta.selectionStart;
      if (!getSourceMathContext(ta.value, pos).inMath) return false;
      const after = ta.value.slice(pos);
      const m = after.match(/^[ \t]*\}\{/) || after.match(/^[ \t]*(?:\}|\)|\]|\$\$|\$|\\\)|\\\])/);
      if (!m) return false;
      const target = pos + m[0].length;
      ta.setSelectionRange(target, target);
      return true;
    }

    function textareaInlineCodeTabJump(ta) {
      if (ta.selectionStart !== ta.selectionEnd) return false;
      const pos = ta.selectionStart;
      const val = ta.value;
      if (!isSourceInlineCode(val, pos)) return false;
      const lineEndIdx = val.indexOf('\n', pos);
      const lineEnd = lineEndIdx === -1 ? val.length : lineEndIdx;
      const closeIdx = val.slice(pos, lineEnd).indexOf('`');
      if (closeIdx === -1) return false;
      const target = pos + closeIdx + 1;
      ta.setSelectionRange(target, target);
      return true;
    }

    function textareaDeleteEmptyDollarPair(e, ta) {
      if (e.key !== 'Backspace' || ta.selectionStart !== ta.selectionEnd) return false;
      const pos = ta.selectionStart;
      const val = ta.value;
      if (pos > 0 && val[pos - 1] === '$' && val[pos] === '$' && val[pos - 2] !== '\\') {
        e.preventDefault();
        replaceTextareaRange(ta, pos - 1, pos + 1, '');
        return true;
      }
      if (
        pos > 0 &&
        val[pos - 1] === '`' &&
        val[pos] === '`' &&
        val[pos - 2] !== '`' &&
        val[pos + 1] !== '`' &&
        isSourceInlineCode(val, pos)
      ) {
        e.preventDefault();
        replaceTextareaRange(ta, pos - 1, pos + 1, '');
        return true;
      }
      return false;
    }

    function applyFormatToTextarea(ta, kind) {
      if (!ta) return false;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const val = ta.value;
      const sel = val.slice(start, end);
      if (kind === 'bold' || kind === 'italic' || kind === 'code') {
        const wrap = kind === 'bold' ? '**' : kind === 'italic' ? '*' : '`';
        const fallback =
          kind === 'bold' ? safeT(t, 'boldFallback') : kind === 'italic' ? safeT(t, 'italicFallback') : 'code';
        const insert = `${wrap}${sel || fallback}${wrap}`;
        ta.focus();
        replaceTextareaRange(ta, start, end, insert);
        if (sel) ta.setSelectionRange(start + insert.length, start + insert.length);
        else ta.setSelectionRange(start + wrap.length, start + insert.length - wrap.length);
        return true;
      }
      const prefixMap = { h1: '# ', h2: '## ', quote: '> ', list: '- ', ul: '- ', ol: '1. ', todo: '- [ ] ' };
      const prefix = prefixMap[kind] || '';
      if (!prefix) return false;
      const lineStart = val.lastIndexOf('\n', start - 1) + 1;
      ta.focus();
      replaceTextareaRange(ta, lineStart, lineStart, prefix);
      ta.setSelectionRange(start + prefix.length, end + prefix.length);
      return true;
    }

    function attachSourceTextareaHelpers(ta) {
      if (!ta || sourceHelpers.has(ta)) return () => detachSourceTextareaHelpers(ta);
      const offs = [];
      const add = (type, fn) => {
        ta.addEventListener(type, fn);
        offs.push(() => ta.removeEventListener(type, fn));
      };
      add('input', (e) => {
        if (applyingTextareaEdit) return;
        if (e.isComposing) return;
        if (textareaPipeTrigger(ta, e.inputType)) return;
        textareaNormalizeChineseMath(ta, e.inputType);
        updateLatexAcForTextarea(ta);
      });
      add('compositionend', () => {
        raf(() => {
          if (textareaPipeTrigger(ta, null)) return;
          textareaNormalizeChineseMath(ta, null);
          updateLatexAcForTextarea(ta);
        });
      });
      add('click', () => updateLatexAcForTextarea(ta));
      add('keyup', (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
          updateLatexAcForTextarea(ta);
        }
      });
      add('blur', () => {
        if (ac.target === ta) closeAc();
      });
      add('scroll', () => {
        if (ac.open && ac.target === ta) positionAcPopup();
      });
      add('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (handleAcKeydown(e, ta)) return;
        if (textareaDeleteEmptyDollarPair(e, ta)) return;
        if (e.key === 'Tab') {
          e.preventDefault();
          if (!e.shiftKey && (textareaMathTabJump(ta) || textareaInlineCodeTabJump(ta))) return;
          if (!e.shiftKey) {
            replaceTextareaRange(ta, ta.selectionStart, ta.selectionEnd, '  ');
          }
          return;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === 'b') {
          e.preventDefault();
          applyFormatToTextarea(ta, 'bold');
        } else if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === 'i') {
          e.preventDefault();
          applyFormatToTextarea(ta, 'italic');
        }
      });
      sourceHelpers.set(ta, offs);
      return () => detachSourceTextareaHelpers(ta);
    }

    function detachSourceTextareaHelpers(ta) {
      const offs = sourceHelpers.get(ta);
      if (!offs) return;
      for (const off of offs) off();
      sourceHelpers.delete(ta);
      if (ac.target === ta) closeAc();
    }

    // ---- Public API -----------------------------------------------------
    function getMarkdown() {
      return state.doc.toString();
    }

    function setMarkdown(md, opts = {}) {
      const { addToHistory = false, preserveScroll = true } = opts;
      const clearHistory = opts.clearHistory !== undefined ? opts.clearHistory : !addToHistory;
      const next = String(md ?? '').replace(/\r\n?/g, '\n');
      const cur = getMarkdown();
      const scrollEl = getScrollEl();
      const scrollTop = scrollEl ? scrollEl.scrollTop : 0;
      if (composing || pendingCompositionCommit) {
        composing = false;
        pendingCompositionCommit = false;
        composingLineIdx = -1;
      }
      closeAc();
      if (next === cur) {
        if (clearHistory) history.clear();
        return false;
      }
      const change = computeTextChange(cur, next, -1);
      const mapPos = (p) => {
        if (!change) return p;
        if (p <= change.from) return p;
        if (p >= change.to) return p + change.insert.length - (change.to - change.from);
        return change.from + change.insert.length;
      };
      const sel = state.selection;
      const nextSel = {
        anchor: Math.min(next.length, Math.max(0, mapPos(sel.anchor))),
        head: Math.min(next.length, Math.max(0, mapPos(sel.head))),
      };
      if (addToHistory) {
        dispatch(
          { changes: change, selection: nextSel, annotation: opts.annotation || 'external' },
          { scroll: false, restore: focused }
        );
        if (clearHistory) history.clear();
      } else {
        const prev = state;
        state = DMod().EditorState.create(next, nextSel);
        if (clearHistory) history.clear();
        afterStateUpdate({
          docChanged: prev.doc.toString() !== next,
          annotation: opts.annotation || 'external',
          scroll: false,
          restore: focused,
        });
      }
      if (preserveScroll && scrollEl) scrollEl.scrollTop = scrollTop;
      return true;
    }

    function refreshRender() {
      renderEpoch++;
      const scrollEl = getScrollEl();
      const scrollTop = scrollEl ? scrollEl.scrollTop : 0;
      renderNow();
      restoreDomSelection();
      if (scrollEl) scrollEl.scrollTop = scrollTop;
    }

    function focus() {
      ensureFocus();
      renderNow();
      restoreDomSelection();
    }

    function blur() {
      if (typeof rootEl.blur === 'function') rootEl.blur();
      if (focused) onBlur();
    }

    function hasFocus() {
      return focused || (docObj && docObj.activeElement === rootEl);
    }

    function focusAtEnd({ appendLineIfNonEmpty = true } = {}) {
      const doc = state.doc;
      const last = doc.line(doc.lineCount - 1);
      ensureFocus();
      if (appendLineIfNonEmpty && last.text.length > 0) {
        dispatch({
          changes: { from: doc.length, to: doc.length, insert: '\n' },
          selection: { anchor: doc.length + 1, head: doc.length + 1 },
          annotation: 'enter',
        });
      } else {
        setSelection(doc.length);
      }
    }

    function getBlockCount() {
      return (state.structure.blocks || []).length;
    }

    function getBlockDomBounds(blockIdx, containerEl) {
      const blocks = state.structure.blocks || [];
      if (!blocks.length) return null;
      const b = blocks[Math.max(0, Math.min(blocks.length - 1, blockIdx))];
      const container = containerEl || rootEl;
      const els = [];
      for (let i = b.startLine; i <= b.endLine; i++) {
        const m = lineMaps[i];
        if (m && m.el) els.push(m.el);
      }
      if (!els.length) return null;
      let top = Infinity;
      let bottom = -Infinity;
      let left = Infinity;
      let right = -Infinity;
      const cRect =
        typeof container.getBoundingClientRect === 'function' ? container.getBoundingClientRect() : null;
      let usedRects = false;
      if (cRect) {
        for (const el of els) {
          const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
          if (!r || (!r.width && !r.height)) continue;
          usedRects = true;
          const st = container.scrollTop || 0;
          const sl = container.scrollLeft || 0;
          top = Math.min(top, r.top - cRect.top + st);
          bottom = Math.max(bottom, r.bottom - cRect.top + st);
          left = Math.min(left, r.left - cRect.left + sl);
          right = Math.max(right, r.right - cRect.left + sl);
        }
      }
      if (!usedRects) {
        for (const el of els) {
          const h = el.offsetHeight || 0;
          if (!h && els.length > 1) continue;
          const ot = el.offsetTop || 0;
          const ol = el.offsetLeft || 0;
          top = Math.min(top, ot);
          bottom = Math.max(bottom, ot + h);
          left = Math.min(left, ol);
          right = Math.max(right, ol + (el.offsetWidth || 0));
        }
      }
      if (!Number.isFinite(top)) return { top: 0, bottom: 0, left: 0, width: 0, height: 0 };
      return { top, bottom, left, width: right - left, height: bottom - top };
    }

    function computeBlockLineRange(topBlockIdx, anchorBlockIdx) {
      return DMod().computeBlockLineRange(state.doc, state.structure, topBlockIdx, anchorBlockIdx);
    }

    function destroy() {
      if (destroyed) return;
      closeAc();
      for (const ta of Array.from(sourceHelpers.keys())) detachSourceTextareaHelpers(ta);
      for (const off of listeners) {
        try {
          off();
        } catch {
          /* ignore */
        }
      }
      listeners.length = 0;
      if (caretMirrorEl && caretMirrorEl.parentNode) caretMirrorEl.parentNode.removeChild(caretMirrorEl);
      destroyed = true;
    }

    // Initial paint
    renderNow({ forceAll: true });

    const api = {
      getMarkdown,
      setMarkdown,
      getState: () => state,
      getStructure: () => state.structure,
      getSelection: () => ({ ...state.selection }),
      getLineMaps: () => lineMaps,
      undo,
      redo,
      applyFormat,
      applyFormatToTextarea,
      focus,
      blur,
      hasFocus,
      focusAtEnd,
      setSelection,
      selectAll,
      replaceRange,
      replaceTextareaRange,
      upgradeSubstring,
      getBlockCount,
      getBlockDomBounds,
      computeBlockLineRange,
      refreshRender,
      attachSourceTextareaHelpers,
      detachSourceTextareaHelpers,
      isAutocompleteOpen: () => ac.open,
      closeAutocomplete: closeAc,
      isComposing: () => composing,
      destroy,
      // exposed for tests / advanced integrations
      _debug: {
        get lineMaps() {
          return lineMaps;
        },
        get composingLineIdx() {
          return composingLineIdx;
        },
        get isPointerDragging() {
          return isPointerDragging;
        },
        get history() {
          return history;
        },
        get ac() {
          return ac;
        },
        commitComposition,
        runPostInputTriggers,
        syncSelectionFromDom,
        flushAfterPointer,
      },
    };
    return api;
  }

  const CeEngine = {
    createEditor,
    renderKatexHtml,
    renderTableHtml,
    renderInline,
    escapeHtml,
    queryLatexCompletions,
    getSourceMathContext,
    computeTextChange,
  };

  NE.CeEngine = CeEngine;
  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = CeEngine;
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
