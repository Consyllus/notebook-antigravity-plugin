/**
 * Hot-reloadable API handlers for `md-notes` sidecar.
 * Loaded dynamically by `main.mjs` whenever this file's `mtimeMs` changes,
 * keeping `SidecarApp`'s HTTP port alive across backend updates.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  decodeFileUriToPath,
  getDefaultFallbackNotesDir,
  normalizeLangPref,
  normalizeSettings,
  readJsonIfExists,
  resolveEffectiveLang,
  sanitizeSubdir,
} from './shared-config.mjs';
import {
  applyUpdate as applyPluginUpdate,
  checkForUpdate,
  getUpdateSnapshot,
} from './updater.mjs';

export { decodeFileUriToPath };

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_NOTE_BYTES = 5 * 1024 * 1024; // 5 MiB guard

const MSG = {
  'zh-CN': {
    emptyFilename: '笔记文件名不能为空',
    invalidFilename: '文件名不合法，请换一个名称',
    filenameTooLong: '文件名过长（最多 120 个字符）',
    outsideDir: '不允许访问存储目录之外的文件',
    emptyNote: '空笔记',
    largeFile: '文件较大',
    readDirErr: (dir, msg) => `无法读取目录 ${dir}: ${msg}`,
    dirNotFound: (p) => `目录不存在：${p}`,
    notADir: (p) => `不是有效目录：${p}`,
    defaultNoteSuffix: '笔记',
    customDirRequired: '请输入自定义存储目录的绝对路径',
    customDirAbsolute: '自定义目录必须是绝对路径（例如 C:\\Notes 或 /Users/you/Notes）',
    customDirNotFolder: '指定路径已存在且不是文件夹',
    noteNotFound: (n) => `找不到笔记：${n}`,
    noteTooLargeOpen: '该笔记文件超过 5MB，暂不支持在侧边栏直接打开',
    noteTooLargeSave: '笔记内容超过 5MB 限制',
    oldNoteNotFound: (n) => `找不到原笔记：${n}`,
    duplicateNote: (n) => `已存在同名笔记：${n}`,
    defaultConvTitle: (shortId) => `对话 ${shortId}`,
  },
  en: {
    emptyFilename: 'Note filename cannot be empty',
    invalidFilename: 'Invalid filename, please choose another name',
    filenameTooLong: 'Filename is too long (max 120 characters)',
    outsideDir: 'Access outside the configured notes directory is not allowed',
    emptyNote: 'Empty note',
    largeFile: 'Large file',
    readDirErr: (dir, msg) => `Failed to read directory ${dir}: ${msg}`,
    dirNotFound: (p) => `Directory does not exist: ${p}`,
    notADir: (p) => `Not a valid directory: ${p}`,
    defaultNoteSuffix: 'Notes',
    customDirRequired: 'Please enter an absolute path for the custom directory',
    customDirAbsolute: 'Custom directory must be an absolute path (e.g. C:\\Notes or /Users/you/Notes)',
    customDirNotFolder: 'The specified path already exists and is not a folder',
    noteNotFound: (n) => `Note not found: ${n}`,
    noteTooLargeOpen: 'This note exceeds 5MB and cannot be opened in the side pane',
    noteTooLargeSave: 'Note content exceeds the 5MB limit',
    oldNoteNotFound: (n) => `Original note not found: ${n}`,
    duplicateNote: (n) => `A note with this name already exists: ${n}`,
    defaultConvTitle: (shortId) => `Chat ${shortId}`,
  },
};

function getMsg(effectiveLang) {
  return MSG[effectiveLang === 'zh-CN' ? 'zh-CN' : 'en'];
}

function getSettingsDir() {
  const envDir = String(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  return envDir || join(__dirname, '.data');
}

function getSettingsFile() {
  return join(getSettingsDir(), 'settings.json');
}

function getBusyLockFile() {
  return join(getSettingsDir(), 'busy-lock.json');
}

function getSelectionFile() {
  return join(getSettingsDir(), 'selection-state.json');
}

function getHostContextFile() {
  return join(getSettingsDir(), 'host-context.json');
}

function loadHostContext() {
  return readJsonIfExists(getHostContextFile(), null);
}

const convInfoCache = new Map();
const CONV_CACHE_REAL_TTL_MS = 5000;
const CONV_CACHE_FALLBACK_TTL_MS = 1500;

export function sanitizeConvLinkLabel(raw, isSummaryFallback = false) {
  let s = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  if (isSummaryFallback) {
    const stripped = s.replace(/^\/[A-Za-z0-9_-]+\s+/, '').trim();
    if (stripped) s = stripped;
  }
  s = s.replace(/\[/g, '［').replace(/\]/g, '］');
  s = s.replace(/\\\$/g, '$').replace(/\$/g, '\\$');
  if ((s.match(/`/g) || []).length % 2 === 1) {
    s = s.replace(/`/g, "'");
  }
  if (s.length > 52) {
    let cut = s.slice(0, 50).trimEnd();
    if (cut.endsWith('\\')) cut = cut.slice(0, -1).trimEnd();
    if ((cut.match(/`/g) || []).length % 2 === 1) {
      cut = cut.replace(/`/g, "'");
    }
    s = `${cut}…`;
  }
  return s;
}

async function callConversationService(method, bodyObj) {
  const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf || typeof fetch !== 'function') return null;

  const url = /^https?:\/\//i.test(lsAddr)
    ? `${lsAddr.replace(/\/+$/, '')}/product.v1.ConversationService/${method}`
    : `http://${lsAddr}/product.v1.ConversationService/${method}`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
        'x-codeium-csrf-token': csrf,
      },
      body: JSON.stringify(bodyObj || {}),
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(1500) : undefined,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function extractTitleFromConversationObj(conv, convId, effectiveLang) {
  const m = getMsg(effectiveLang);
  const annTitle = sanitizeConvLinkLabel(conv?.annotations?.title, false);
  if (annTitle) {
    return { title: annTitle, hasRealTitle: true };
  }
  const sumTitle = sanitizeConvLinkLabel(conv?.state?.summary, true);
  if (sumTitle) {
    return { title: sumTitle, hasRealTitle: true };
  }
  return {
    title: m.defaultConvTitle(String(convId || '').slice(0, 8)),
    hasRealTitle: false,
  };
}

async function resolveHostConversationInfo(data = {}) {
  const settings = loadSettings();
  const effectiveLang = resolveEffectiveLang(
    settings.lang,
    data.clientLocale === 'zh-CN' || data.clientLocale === 'en'
      ? data.clientLocale
      : settings.effectiveLang
  );
  const forceRefresh = data.forceRefresh === true || data.forceRefresh === '1';

  let convId = String(data.conversationId || data.hostConvId || '').trim();
  let listedConvObj = null;

  if (!convId) {
    const hc = loadHostContext();
    if (hc?.conversationId && typeof hc.conversationId === 'string') {
      convId = hc.conversationId.trim();
    }
  }
  if (!convId) {
    convId = String(process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  }
  if (!convId) {
    const listed = await callConversationService('ListConversations', {
      pageSize: 10,
      includeArchived: false,
    });
    const list = Array.isArray(listed?.conversations) ? listed.conversations : [];
    if (list.length > 0 && list[0]?.id) {
      listedConvObj = list[0];
      convId = String(list[0].id).trim();
    }
  }

  if (!convId) {
    return { ok: false, conversationId: '', title: '', hasRealTitle: false };
  }

  const cacheKey = `${convId}:${effectiveLang}`;
  const now = Date.now();
  if (!forceRefresh && convInfoCache.has(cacheKey)) {
    const cached = convInfoCache.get(cacheKey);
    if (cached && now < cached.expiresAt) {
      return {
        ok: true,
        conversationId: convId,
        title: cached.title,
        hasRealTitle: cached.hasRealTitle,
      };
    }
  }

  let convObj = listedConvObj;
  if (!convObj) {
    const got = await callConversationService('GetConversation', { conversationId: convId });
    convObj = got?.conversation || got || null;
  }

  const { title, hasRealTitle } = extractTitleFromConversationObj(convObj, convId, effectiveLang);
  convInfoCache.set(cacheKey, {
    title,
    hasRealTitle,
    expiresAt: now + (hasRealTitle ? CONV_CACHE_REAL_TTL_MS : CONV_CACHE_FALLBACK_TTL_MS),
  });

  return {
    ok: true,
    conversationId: convId,
    title,
    hasRealTitle,
  };
}

function loadRawSettingsObj() {
  return readJsonIfExists(getSettingsFile(), {});
}

function loadSettings() {
  return normalizeSettings(loadRawSettingsObj());
}

function saveSettings(next) {
  const dir = getSettingsDir();
  mkdirSync(dir, { recursive: true });
  const rawPrev = loadRawSettingsObj();
  const current = loadSettings();
  const lang = next.lang !== undefined ? normalizeLangPref(next.lang) : current.lang;
  const effectiveLang = resolveEffectiveLang(lang, next.clientLocale || current.effectiveLang);
  const normalized = {
    ...rawPrev,
    mode: next.mode !== undefined ? (next.mode === 'custom' ? 'custom' : 'workspace') : current.mode,
    customDir:
      next.customDir !== undefined ? String(next.customDir || '').trim() : current.customDir,
    workspaceSubdir:
      next.workspaceSubdir !== undefined
        ? String(next.workspaceSubdir || '').trim()
        : current.workspaceSubdir,
    agentRead: next.agentRead !== undefined ? Boolean(next.agentRead) : current.agentRead,
    agentWrite: next.agentWrite !== undefined ? Boolean(next.agentWrite) : current.agentWrite,
    quoteMode:
      next.quoteMode !== undefined
        ? next.quoteMode === 'modeB'
          ? 'modeB'
          : 'modeA'
        : current.quoteMode,
    lang,
    effectiveLang,
  };
  writeFileSync(getSettingsFile(), JSON.stringify(normalized, null, 2), 'utf8');
  return normalized;
}

function writeBusyLock(focusedAndUnsaved, activeNote = '') {
  const dir = getSettingsDir();
  mkdirSync(dir, { recursive: true });
  const state = {
    focusedAndUnsaved: Boolean(focusedAndUnsaved),
    activeNote: String(activeNote || ''),
    updatedAt: Date.now(),
  };
  writeFileSync(getBusyLockFile(), JSON.stringify(state), 'utf8');
  return state;
}

function loadSelectionState() {
  return readJsonIfExists(getSelectionFile(), { active: false, consumed: false });
}

function saveSelectionState(next) {
  const dir = getSettingsDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(getSelectionFile(), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function resolveStorageInfo(workspaceUri, clientLocale) {
  const settings = loadSettings();
  const effectiveLang = resolveEffectiveLang(
    settings.lang,
    clientLocale === 'zh-CN' || clientLocale === 'en' ? clientLocale : settings.effectiveLang
  );
  const workspacePath = decodeFileUriToPath(workspaceUri);
  const safeSub = sanitizeSubdir(settings.workspaceSubdir);
  const fallbackDir = getDefaultFallbackNotesDir();

  const defaultDir = workspacePath
    ? safeSub
      ? join(workspacePath, safeSub)
      : workspacePath
    : fallbackDir;

  let activeDir = defaultDir;
  let effectiveMode = 'workspace';

  if (settings.mode === 'custom' && settings.customDir && isAbsolute(settings.customDir)) {
    activeDir = normalize(settings.customDir);
    effectiveMode = 'custom';
  }

  return {
    mode: settings.mode,
    effectiveMode,
    customDir: settings.customDir,
    workspaceSubdir: safeSub,
    agentRead: settings.agentRead,
    agentWrite: settings.agentWrite,
    quoteMode: settings.quoteMode,
    lang: settings.lang,
    effectiveLang,
    workspacePath,
    defaultDir,
    fallbackDir,
    activeDir,
    activeDirExists: existsSync(activeDir),
  };
}

function ensureDir(dirPath) {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true });
  }
}

const INVALID_CHARS_RE = /[<>:"/\\|?*\x00-\x1F]/g;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sanitizeNoteFilename(input, effectiveLang = 'en') {
  const m = getMsg(effectiveLang);
  let raw = String(input || '').trim();
  raw = basename(raw.replace(/\\/g, '/'));
  raw = raw.replace(INVALID_CHARS_RE, '').trim();
  raw = raw.replace(/^\.+/, '').replace(/\.+$/, '').trim();
  if (!raw) {
    throw new Error(m.emptyFilename);
  }
  if (!raw.toLowerCase().endsWith('.md')) {
    raw += '.md';
  }
  const stem = raw.slice(0, -3).trim();
  if (!stem || WINDOWS_RESERVED_RE.test(stem)) {
    throw new Error(m.invalidFilename);
  }
  if (raw.length > 120) {
    throw new Error(m.filenameTooLong);
  }
  return `${stem}.md`;
}

function resolveContainedFile(activeDir, filename, effectiveLang = 'en') {
  const m = getMsg(effectiveLang);
  const safeName = sanitizeNoteFilename(filename, effectiveLang);
  const root = resolve(activeDir);
  const target = resolve(root, safeName);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (!target.startsWith(prefix)) {
    throw new Error(m.outsideDir);
  }
  return { safeName, fullPath: target };
}

function extractPreview(content, effectiveLang = 'en') {
  const m = getMsg(effectiveLang);
  const lines = String(content || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^---+$/.test(l) && !/^(\$\$|\\\[|\\\])$/.test(l));
  if (!lines.length) return m.emptyNote;
  const clean = lines
    .slice(0, 2)
    .join(' · ')
    .replace(/^#+\s*/, '')
    .replace(/[*_`~>#-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.slice(0, 72) || m.emptyNote;
}

const KATEX_ASSET_ALLOW_RE =
  /^(katex\.min\.css|katex\.min\.js|mhchem\.min\.js|copy-tex\.min\.js|completions\.js)$/;

function serveHotKatexAsset(assetName) {
  const rel = String(assetName || '').trim().replace(/\\/g, '/');
  if (!KATEX_ASSET_ALLOW_RE.test(rel)) {
    return {
      status: 404,
      contentType: 'text/plain; charset=utf-8',
      body: 'Not found',
    };
  }
  const katexRoot = resolve(__dirname, 'vendor', 'katex');
  const fullPath = resolve(katexRoot, rel);
  const rootPrefix = katexRoot.endsWith(sep) ? katexRoot : katexRoot + sep;
  if (!fullPath.startsWith(rootPrefix) || !existsSync(fullPath)) {
    return {
      status: 404,
      contentType: 'text/plain; charset=utf-8',
      body: 'Asset missing',
    };
  }
  const contentType = rel.endsWith('.css')
    ? 'text/css; charset=utf-8'
    : 'application/javascript; charset=utf-8';
  return {
    status: 200,
    contentType,
    headers: { 'Cache-Control': 'no-cache' },
    body: readFileSync(fullPath, 'utf8'),
  };
}

function listNotesInDir(activeDir, effectiveLang = 'en') {
  const m = getMsg(effectiveLang);
  if (!existsSync(activeDir)) {
    return [];
  }
  let entries;
  try {
    entries = readdirSync(activeDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(m.readDirErr(activeDir, err.message));
  }

  const notes = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (extname(entry.name).toLowerCase() !== '.md') continue;
    const fullPath = join(activeDir, entry.name);
    try {
      const st = statSync(fullPath);
      let preview = '';
      if (st.size > 0 && st.size <= MAX_NOTE_BYTES) {
        const snippet = readFileSync(fullPath, 'utf8').slice(0, 600);
        preview = extractPreview(snippet, effectiveLang);
      } else if (st.size === 0) {
        preview = m.emptyNote;
      } else {
        preview = m.largeFile;
      }
      notes.push({
        name: entry.name,
        title: entry.name.replace(/\.md$/i, ''),
        updatedAt: st.mtimeMs,
        size: st.size,
        preview,
      });
    } catch {
      // Skip unreadable file
    }
  }
  notes.sort((a, b) => b.updatedAt - a.updatedAt);
  return notes;
}

function computeDirDigest(activeDir) {
  if (!existsSync(activeDir)) return '0';
  try {
    const entries = readdirSync(activeDir, { withFileTypes: true });
    const parts = [];
    for (const e of entries) {
      if (!e.isFile() || extname(e.name).toLowerCase() !== '.md') continue;
      try {
        const st = statSync(join(activeDir, e.name));
        parts.push(`${e.name}:${Math.round(st.mtimeMs)}:${st.size}`);
      } catch {
        // ignore
      }
    }
    parts.sort();
    return parts.join('|') || 'empty';
  } catch {
    return 'err';
  }
}

function browseDirectories(targetPath, effectiveLang = 'en') {
  const m = getMsg(effectiveLang);
  const raw = String(targetPath || '').trim();
  if (!raw) {
    if (process.platform === 'win32') {
      const drives = [];
      for (let code = 65; code <= 90; code++) {
        const drive = `${String.fromCharCode(code)}:\\`;
        try {
          if (existsSync(drive)) {
            drives.push({ name: drive, path: drive });
          }
        } catch {
          // ignore unavailable drive
        }
      }
      return { current: '', parent: '', dirs: drives };
    }
    return browseDirectories('/', effectiveLang);
  }

  const resolved = normalize(resolve(raw));
  if (!existsSync(resolved)) {
    throw new Error(m.dirNotFound(resolved));
  }
  const st = statSync(resolved);
  if (!st.isDirectory()) {
    throw new Error(m.notADir(resolved));
  }

  const parentDir = dirname(resolved);
  const parent = parentDir !== resolved ? parentDir : '';

  const dirs = [];
  const entries = readdirSync(resolved, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') && entry.name !== '.notes') continue;
    dirs.push({
      name: entry.name,
      path: join(resolved, entry.name),
    });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, effectiveLang === 'zh-CN' ? 'zh-CN' : 'en'));
  return { current: resolved, parent, dirs };
}

function defaultNoteName(effectiveLang = 'en') {
  const m = getMsg(effectiveLang);
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${m.defaultNoteSuffix}.md`;
}

export const handlers = {
  getConfig(data = {}) {
    if (data.katexAsset) {
      return serveHotKatexAsset(data.katexAsset);
    }
    if (data.hostConversation) {
      return resolveHostConversationInfo(data);
    }
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    return {
      ...info,
      update: getUpdateSnapshot({ lang: info.effectiveLang }),
    };
  },

  resolveHostConversation(data = {}) {
    return resolveHostConversationInfo(data);
  },

  updateConfig(data = {}) {
    const current = loadSettings();
    const lang = data.lang !== undefined ? normalizeLangPref(data.lang) : current.lang;
    const effectiveLang = resolveEffectiveLang(lang, data.clientLocale || current.effectiveLang);
    const m = getMsg(effectiveLang);

    const mode =
      data.mode !== undefined ? (data.mode === 'custom' ? 'custom' : 'workspace') : current.mode;
    const customDir =
      data.customDir !== undefined ? String(data.customDir || '').trim() : current.customDir;
    const workspaceSubdir =
      data.workspaceSubdir !== undefined
        ? sanitizeSubdir(data.workspaceSubdir)
        : current.workspaceSubdir;
    const agentRead = data.agentRead !== undefined ? Boolean(data.agentRead) : current.agentRead;
    const agentWrite =
      data.agentWrite !== undefined ? Boolean(data.agentWrite) : current.agentWrite;
    const quoteMode =
      data.quoteMode !== undefined
        ? data.quoteMode === 'modeB'
          ? 'modeB'
          : 'modeA'
        : current.quoteMode;

    if (mode === 'custom') {
      if (!customDir) {
        throw new Error(m.customDirRequired);
      }
      if (!isAbsolute(customDir)) {
        throw new Error(m.customDirAbsolute);
      }
      const norm = normalize(customDir);
      if (existsSync(norm)) {
        if (!statSync(norm).isDirectory()) {
          throw new Error(m.customDirNotFolder);
        }
      } else {
        mkdirSync(norm, { recursive: true });
      }
      saveSettings({
        mode: 'custom',
        customDir: norm,
        workspaceSubdir,
        agentRead,
        agentWrite,
        quoteMode,
        lang,
        clientLocale: effectiveLang,
      });
    } else {
      saveSettings({
        mode: 'workspace',
        customDir,
        workspaceSubdir,
        agentRead,
        agentWrite,
        quoteMode,
        lang,
        clientLocale: effectiveLang,
      });
    }

    const existingSel = loadSelectionState();
    if (existingSel.active && quoteMode !== current.quoteMode) {
      saveSelectionState({
        ...existingSel,
        consumed: false,
        deliveredByConv: {},
      });
    }

    return resolveStorageInfo(data.workspaceUri, effectiveLang);
  },

  updateLockState(data = {}) {
    return writeBusyLock(Boolean(data.focusedAndUnsaved), data.activeNote || '');
  },

  getSelection() {
    return loadSelectionState();
  },

  updateSelection(data = {}) {
    const existing = loadSelectionState();
    if (!data.active) {
      return saveSelectionState({
        active: false,
        consumed: false,
        deliveredByConv: existing.deliveredByConv || {},
        updatedAt: Date.now(),
      });
    }

    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    const { safeName, fullPath } = resolveContainedFile(
      info.activeDir,
      data.noteName,
      info.effectiveLang
    );
    let fileUri = '';
    try {
      fileUri = pathToFileURL(fullPath).href;
    } catch {
      fileUri = fullPath;
    }

    const preserveConsumed = Boolean(data.preserveConsumed && existing.consumed);
    const nextState = {
      active: true,
      consumed: info.quoteMode === 'modeB' ? false : preserveConsumed,
      noteName: safeName,
      activeDir: info.activeDir,
      filePath: fullPath,
      fileUri,
      startBlockIdx: Math.max(0, Number(data.startBlockIdx) || 0),
      endBlockIdx: Math.max(0, Number(data.endBlockIdx) || 0),
      startLine: Math.max(1, Number(data.startLine) || 1),
      endLine: Math.max(1, Number(data.endLine) || 1),
      selectedText: String(data.selectedText || ''),
      deliveredByConv: data.resetDelivery ? {} : existing.deliveredByConv || {},
      updatedAt: Date.now(),
    };
    return saveSelectionState(nextState);
  },

  async poll(data = {}) {
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    const dirDigest = computeDirDigest(info.activeDir);
    const sel = loadSelectionState();
    const hostConv = await resolveHostConversationInfo({
      conversationId: data.hostConvId,
      workspaceUri: data.workspaceUri,
      clientLocale: info.effectiveLang,
    });
    let noteMtime = 0;
    let noteExists = false;
    if (data.name) {
      try {
        const { fullPath } = resolveContainedFile(info.activeDir, data.name, info.effectiveLang);
        if (existsSync(fullPath)) {
          noteExists = true;
          noteMtime = statSync(fullPath).mtimeMs;
        }
      } catch {
        // ignore
      }
    }
    return {
      dirDigest,
      noteExists,
      noteMtime,
      agentRead: info.agentRead,
      agentWrite: info.agentWrite,
      quoteMode: info.quoteMode,
      lang: info.lang,
      effectiveLang: info.effectiveLang,
      hostConv,
      update: getUpdateSnapshot({ lang: info.effectiveLang }),
      selection: {
        active: Boolean(sel.active),
        consumed: Boolean(sel.consumed),
        noteName: sel.noteName || '',
        activeDir: sel.activeDir || '',
        startBlockIdx: sel.startBlockIdx ?? 0,
        endBlockIdx: sel.endBlockIdx ?? 0,
      },
    };
  },

  async listNotes(data = {}) {
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    // Persist detected clientLocale on first visit if settings.json does not have effectiveLang yet
    const rawSettings = loadRawSettingsObj();
    if (!rawSettings.effectiveLang && (data.clientLocale === 'zh-CN' || data.clientLocale === 'en')) {
      saveSettings({ clientLocale: data.clientLocale });
    }
    const [notes, hostConv] = await Promise.all([
      Promise.resolve(listNotesInDir(info.activeDir, info.effectiveLang)),
      resolveHostConversationInfo({
        conversationId: data.hostConvId,
        workspaceUri: data.workspaceUri,
        clientLocale: info.effectiveLang,
      }),
    ]);
    return {
      ...info,
      dirDigest: computeDirDigest(info.activeDir),
      selection: loadSelectionState(),
      hostConv,
      update: getUpdateSnapshot({ lang: info.effectiveLang }),
      notes,
    };
  },

  readNote(data = {}) {
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    const m = getMsg(info.effectiveLang);
    const { safeName, fullPath } = resolveContainedFile(
      info.activeDir,
      data.name,
      info.effectiveLang
    );
    if (!existsSync(fullPath)) {
      throw new Error(m.noteNotFound(safeName));
    }
    const st = statSync(fullPath);
    if (st.size > MAX_NOTE_BYTES) {
      throw new Error(m.noteTooLargeOpen);
    }
    const content = readFileSync(fullPath, 'utf8');
    return {
      name: safeName,
      title: safeName.replace(/\.md$/i, ''),
      content,
      updatedAt: st.mtimeMs,
      dirDigest: computeDirDigest(info.activeDir),
      activeDir: info.activeDir,
    };
  },

  createNote(data = {}) {
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    ensureDir(info.activeDir);
    const desired = sanitizeNoteFilename(
      data.name || defaultNoteName(info.effectiveLang),
      info.effectiveLang
    );
    let finalName = desired;
    let { fullPath } = resolveContainedFile(info.activeDir, desired, info.effectiveLang);

    if (existsSync(fullPath)) {
      const stem = desired.slice(0, -3);
      let idx = 2;
      while (idx < 1000) {
        const candidate = `${stem} (${idx}).md`;
        const check = resolveContainedFile(info.activeDir, candidate, info.effectiveLang);
        if (!existsSync(check.fullPath)) {
          finalName = check.safeName;
          fullPath = check.fullPath;
          break;
        }
        idx++;
      }
    }

    const title = finalName.replace(/\.md$/i, '');
    const initialContent =
      typeof data.content === 'string' ? data.content : `# ${title}\n\n`;
    writeFileSync(fullPath, initialContent, 'utf8');
    const st = statSync(fullPath);
    return {
      ok: true,
      name: finalName,
      title,
      content: initialContent,
      updatedAt: st.mtimeMs,
      dirDigest: computeDirDigest(info.activeDir),
      activeDir: info.activeDir,
    };
  },

  saveNote(data = {}) {
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    const m = getMsg(info.effectiveLang);
    ensureDir(info.activeDir);
    const { safeName, fullPath } = resolveContainedFile(
      info.activeDir,
      data.name,
      info.effectiveLang
    );
    const content = typeof data.content === 'string' ? data.content : '';
    if (Buffer.byteLength(content, 'utf8') > MAX_NOTE_BYTES) {
      throw new Error(m.noteTooLargeSave);
    }
    writeFileSync(fullPath, content, 'utf8');
    writeBusyLock(false, safeName);
    const st = statSync(fullPath);
    return {
      ok: true,
      name: safeName,
      title: safeName.replace(/\.md$/i, ''),
      updatedAt: st.mtimeMs,
      size: st.size,
      preview: extractPreview(content, info.effectiveLang),
      dirDigest: computeDirDigest(info.activeDir),
      activeDir: info.activeDir,
    };
  },

  renameNote(data = {}) {
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    const m = getMsg(info.effectiveLang);
    const src = resolveContainedFile(info.activeDir, data.oldName, info.effectiveLang);
    const dst = resolveContainedFile(info.activeDir, data.newName, info.effectiveLang);
    if (!existsSync(src.fullPath)) {
      throw new Error(m.oldNoteNotFound(src.safeName));
    }
    if (src.safeName.toLowerCase() === dst.safeName.toLowerCase()) {
      if (src.safeName !== dst.safeName) {
        renameSync(src.fullPath, dst.fullPath);
      }
      const st = statSync(dst.fullPath);
      return {
        ok: true,
        name: dst.safeName,
        title: dst.safeName.replace(/\.md$/i, ''),
        updatedAt: st.mtimeMs,
      };
    }
    if (existsSync(dst.fullPath)) {
      throw new Error(m.duplicateNote(dst.safeName));
    }
    renameSync(src.fullPath, dst.fullPath);
    const st = statSync(dst.fullPath);
    return {
      ok: true,
      name: dst.safeName,
      title: dst.safeName.replace(/\.md$/i, ''),
      updatedAt: st.mtimeMs,
    };
  },

  deleteNote(data = {}) {
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    const { safeName, fullPath } = resolveContainedFile(
      info.activeDir,
      data.name,
      info.effectiveLang
    );
    if (existsSync(fullPath)) {
      unlinkSync(fullPath);
    }
    const sel = loadSelectionState();
    if (sel.active && sel.noteName === safeName) {
      saveSelectionState({ ...sel, active: false, consumed: false });
    }
    return { ok: true, deleted: safeName };
  },

  browse(data = {}) {
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    return browseDirectories(data.path, info.effectiveLang);
  },

  async checkUpdate(data = {}) {
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    const force = data.force === true || data.force === '1';
    const update = await checkForUpdate(force, { lang: info.effectiveLang });
    return { ok: true, update };
  },

  async applyUpdate(data = {}) {
    const info = resolveStorageInfo(data.workspaceUri, data.clientLocale);
    return applyPluginUpdate({ lang: info.effectiveLang });
  },
};
