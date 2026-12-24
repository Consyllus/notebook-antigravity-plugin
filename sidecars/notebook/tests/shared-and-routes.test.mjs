// Integration & contract tests for shared-config.mjs, hooks/notebook-guard.mjs,
// handlers.mjs, editor/i18n.js, and direct multi-script routes (main.mjs <-> index.html).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  decodeFileUriToPath,
  normalizeLangPref,
  normalizeSettings,
  resolveEffectiveLang,
  sanitizeSubdir,
} from '../shared-config.mjs';
import { handlers, sanitizeNoteFilename } from '../handlers.mjs';
import { evaluateGuard, evaluatePreInvocation } from '../../../hooks/notebook-guard.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.join(here, '..');
const editorDir = path.join(sidecarDir, 'editor');

await import(pathToFileURL(path.join(editorDir, 'i18n.js')).href);
const I18n = globalThis.NotebookEditor?.I18n;

test('shared-config.mjs normalizes settings, subdirs, locales, and file URIs consistently', () => {
  assert.equal(normalizeLangPref('zh-CN'), 'zh-CN');
  assert.equal(normalizeLangPref('en'), 'en');
  assert.equal(normalizeLangPref('invalid'), 'auto');
  assert.equal(resolveEffectiveLang('zh-CN', 'en'), 'zh-CN');
  assert.equal(resolveEffectiveLang('auto', 'zh-CN'), 'zh-CN');

  const def = normalizeSettings(null, 'en');
  assert.equal(def.mode, 'workspace');
  assert.equal(def.workspaceSubdir, 'notes');
  assert.equal(def.agentRead, true);
  assert.equal(def.agentWrite, true);
  assert.equal(def.quoteMode, 'modeA');
  assert.equal(def.effectiveLang, 'en');

  assert.equal(sanitizeSubdir('  /notes/../sub//nested/ '), path.join('notes', 'sub', 'nested'));
  assert.equal(sanitizeSubdir('..'), '');

  const samplePath = path.resolve(sidecarDir, 'index.html');
  const sampleUri = pathToFileURL(samplePath).href;
  assert.equal(decodeFileUriToPath(sampleUri), samplePath);
});

test('hooks/notebook-guard.mjs and handlers.mjs load cleanly with shared helpers', () => {
  assert.equal(typeof evaluateGuard, 'function');
  assert.equal(typeof evaluatePreInvocation, 'function');
  assert.equal(typeof handlers.getConfig, 'function');
  assert.equal(typeof handlers.checkUpdate, 'function');
  assert.equal(typeof handlers.applyUpdate, 'function');
  assert.equal(sanitizeNoteFilename('  My Study Note  ', 'en'), 'My Study Note.md');

  const res = evaluateGuard({
    toolCall: { name: 'read_file', args: { Path: path.resolve(sidecarDir, 'index.html') } },
    cwd: sidecarDir,
  });
  assert.equal(res.decision, 'allow');
  assert.deepEqual(evaluatePreInvocation({ invocationNum: 1 }), {});
});

test('editor/i18n.js exposes matching zh-CN & en keys and translates dynamic entries', () => {
  assert.ok(I18n && I18n.I18N, 'globalThis.NotebookEditor.I18n must be registered');
  const zhKeys = Object.keys(I18n.I18N['zh-CN']).sort();
  const enKeys = Object.keys(I18n.I18N.en).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh-CN and en dictionaries must have identical key sets');

  assert.equal(I18n.resolveLang('zh-CN', 'en'), 'zh-CN');
  assert.equal(I18n.resolveLang('auto', 'zh-CN'), 'zh-CN');
  assert.equal(I18n.translate('zh-CN', 'wordCount', 42), '42 字');
  assert.equal(I18n.translate('en', 'wordCount', 42), '42 chars');
});

test('index.html direct <script> tags match main.mjs routes, exist on disk, and are classic-script safe', () => {
  assert.equal(existsSync(path.join(sidecarDir, 'app.js')), false, 'bundled app.js should be removed');
  assert.equal(existsSync(path.join(sidecarDir, 'scripts', 'build.mjs')), false, 'build.mjs should be removed');

  const html = readFileSync(path.join(sidecarDir, 'index.html'), 'utf8');
  const mainSrc = readFileSync(path.join(sidecarDir, 'main.mjs'), 'utf8');

  const scriptSrcs = [...html.matchAll(/<script\s+src="([^"]+)"/g)]
    .map((m) => m[1].split('?')[0])
    .filter((s) => s !== '/preload.js');

  assert.deepEqual(scriptSrcs, [
    '/vendor/katex/katex.min.js',
    '/vendor/katex/mhchem.min.js',
    '/vendor/katex/copy-tex.min.js',
    '/vendor/katex/completions.js',
    '/editor/doc-model.js',
    '/editor/segment-map.js',
    '/editor/ce-engine.js',
    '/editor/i18n.js',
    '/editor/app-shell.js',
  ]);

  for (const route of scriptSrcs) {
    assert.ok(mainSrc.includes(`'${route}'`), `main.mjs must serve route ${route}`);
    const rel = route.replace(/^\//, '');
    const full = path.join(sidecarDir, rel);
    assert.ok(existsSync(full), `asset must exist on disk: ${rel}`);
    if (route.startsWith('/editor/')) {
      const code = readFileSync(full, 'utf8');
      const stripped = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.equal(/^\s*(?:import|export)\b/m.test(stripped), false, `${rel} must be classic-script IIFE`);
    }
  }
});
