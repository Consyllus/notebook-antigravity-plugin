/**
 * Shared configuration, locale, JSON state, and path sanitization helpers
 * used by both `hooks/notebook-guard.mjs` and `sidecars/notebook/handlers.mjs`.
 *
 * Pure Node.js standard library module (zero external dependencies).
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export function detectSystemLocale() {
  try {
    const sys =
      process.env.LC_ALL ||
      process.env.LC_MESSAGES ||
      process.env.LANG ||
      Intl.DateTimeFormat().resolvedOptions().locale ||
      '';
    return /^zh\b/i.test(String(sys).trim()) ? 'zh-CN' : 'en';
  } catch {
    return 'en';
  }
}

export function normalizeLangPref(val) {
  if (val === 'zh-CN' || val === 'en' || val === 'auto') return val;
  return 'auto';
}

export function resolveEffectiveLang(langPref, hintLang) {
  if (langPref === 'zh-CN' || langPref === 'en') return langPref;
  if (hintLang === 'zh-CN' || hintLang === 'en') return hintLang;
  return detectSystemLocale();
}

export function normalizeSettings(raw, hintLang) {
  const parsed = raw && typeof raw === 'object' ? raw : {};
  const lang = normalizeLangPref(parsed.lang);
  const effectiveLang = resolveEffectiveLang(lang, hintLang || parsed.effectiveLang);
  return {
    mode: parsed.mode === 'custom' ? 'custom' : 'workspace',
    customDir: typeof parsed.customDir === 'string' ? parsed.customDir.trim() : '',
    workspaceSubdir:
      typeof parsed.workspaceSubdir === 'string' ? parsed.workspaceSubdir.trim() : 'notes',
    agentRead: parsed.agentRead !== false,
    agentWrite: parsed.agentWrite !== false,
    quoteMode: parsed.quoteMode === 'modeB' ? 'modeB' : 'modeA',
    lang,
    effectiveLang,
  };
}

export function readJsonIfExists(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function sanitizeSubdir(sub) {
  const cleaned = String(sub || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  return cleaned
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..')
    .join(sep);
}

export function decodeFileUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('file://')) {
    return isAbsolute(trimmed) ? normalize(trimmed) : '';
  }
  try {
    return normalize(fileURLToPath(trimmed));
  } catch {
    try {
      let decoded = decodeURIComponent(trimmed.replace(/^file:\/\//i, ''));
      if (/^\/[a-zA-Z]:/.test(decoded)) {
        decoded = decoded.slice(1);
      }
      return normalize(decoded);
    } catch {
      return '';
    }
  }
}

export function getDefaultFallbackNotesDir() {
  return join(homedir(), 'Documents', 'AntigravityNotes');
}
