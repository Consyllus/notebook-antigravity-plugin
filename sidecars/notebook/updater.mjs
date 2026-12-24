/**
 * GitHub Releases auto-updater for Notebook (`md-notes`).
 *
 * Mirrors Trailboard's update architecture with zero external dependencies:
 * - Queries GitHub Releases API (6-hour cache, deduped in-flight requests)
 * - Aggregates cleaned changelog notes across all missed versions
 * - Supports env proxies and Windows system proxy (CONNECT tunnel + redirects)
 * - Verifies repository URL allowlist and SHA-256 (when `SHA256SUMS.txt` is published)
 * - Extracts zip safely, validates plugin structure, and copies over installed dir
 *   while preserving `.git`, `node_modules`, and `.data` (user notes live elsewhere).
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_GITHUB_REPO = 'Consyllus/notebook-antigravity-plugin';
const FALLBACK_VERSION = '1.3.0'; // x-release-please-version
const CACHE_TTL_MS = 6 * 3600 * 1000;
const WIN_PROXY_TTL_MS = 15 * 1000;

const MSG = {
  'zh-CN': {
    reqTimeout: (ms) => `请求超时 (${ms}ms)`,
    proxyConnectFailed: (code) => `代理 CONNECT 失败 (HTTP ${code})`,
    tooManyRedirects: '重定向次数过多',
    apiHttpError: (status) => `GitHub API 返回 HTTP ${status}`,
    checkFailed: (reason) => `检查更新失败：${reason}`,
    upToDate: (v) => `当前已是最新版本 v${v}`,
    disallowedUrl: (url) => `拒绝下载非官方仓库的更新包：${url}`,
    devDirBlocked: '当前直接从开发源码目录运行，请使用 git pull 更新。',
    downloadFailed: (status) => `下载更新包失败 (HTTP ${status})`,
    shaMismatch: '更新包 SHA-256 校验不匹配，已中止更新。',
    invalidPkg: '更新包结构不完整（缺少 plugin.json 或 sidecars/notebook 核心文件），已中止更新。',
    updatedReload: (v) =>
      `已更新到 v${v}，请在插件页重载 Notebook 或重启 Antigravity 生效。`,
  },
  en: {
    reqTimeout: (ms) => `Request timed out (${ms}ms)`,
    proxyConnectFailed: (code) => `Proxy CONNECT failed (HTTP ${code})`,
    tooManyRedirects: 'Too many redirects',
    apiHttpError: (status) => `GitHub API returned HTTP ${status}`,
    checkFailed: (reason) => `Update check failed: ${reason}`,
    upToDate: (v) => `Already up to date (v${v})`,
    disallowedUrl: (url) => `Refusing to download update from untrusted URL: ${url}`,
    devDirBlocked: 'Running directly from a development source directory; please update via git pull.',
    downloadFailed: (status) => `Failed to download update package (HTTP ${status})`,
    shaMismatch: 'Update package SHA-256 checksum mismatch; update aborted.',
    invalidPkg:
      'Invalid update package structure (missing plugin.json or sidecars/notebook files); update aborted.',
    updatedReload: (v) =>
      `Updated to v${v}. Reload Notebook in Plugins or restart Antigravity to apply.`,
  },
};

function getMsg(lang) {
  return MSG[lang === 'zh-CN' ? 'zh-CN' : 'en'];
}

export function resolvePluginRoot(startDir = __dirname) {
  const candidates = [
    path.resolve(startDir, '..', '..'),
    path.resolve(startDir, '..'),
    path.resolve(startDir),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'plugin.json'))) return dir;
  }
  return candidates[0];
}

function readPluginMeta(pluginRoot = resolvePluginRoot()) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
    const version =
      typeof raw?.version === 'string' && raw.version.trim()
        ? raw.version.trim()
        : FALLBACK_VERSION;
    let repo = DEFAULT_GITHUB_REPO;
    const rawRepo =
      typeof raw?.repository === 'string' ? raw.repository : raw?.repository?.url || '';
    const m = String(rawRepo).match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
    if (m) repo = m[1];
    return { version, repo };
  } catch {
    return { version: FALLBACK_VERSION, repo: DEFAULT_GITHUB_REPO };
  }
}

export function readLocalVersion(pluginRoot = resolvePluginRoot()) {
  return readPluginMeta(pluginRoot).version;
}

export function parseSemver(v) {
  const m = String(v || '')
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function isNewerVersion(latest, current) {
  return compareSemver(latest, current) > 0;
}

export function cleanReleaseNotes(raw) {
  const lines = String(raw || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const bullets = [];
  const plain = [];
  const stripInline = (s) =>
    s
      .replace(/^\*\*[^*]+:\*\*\s*/u, '')
      .replace(/\s*\(\[[0-9a-f]{7,}\]\([^)]+\)\)\s*$/i, '')
      .replace(/\s*\([0-9a-f]{7,40}\)\s*$/i, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trim();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    const m = trimmed.match(/^[-*]\s+(.+)$/);
    if (m) {
      const text = stripInline(m[1]);
      if (text) bullets.push(`• ${text}`);
    } else if (!/^---+$/.test(trimmed) && !/^!\[/.test(trimmed)) {
      const text = stripInline(trimmed);
      if (text) plain.push(text);
    }
  }
  if (bullets.length > 0) return bullets.join('\n');
  return plain.slice(0, 8).join('\n');
}

export function buildAggregatedNotes(missed) {
  const sections = (Array.isArray(missed) ? missed : [])
    .map((r) => ({ version: r.version, text: cleanReleaseNotes(r.body || '') }))
    .filter((s) => s.text.length > 0);
  if (sections.length === 0) return '';
  if (sections.length === 1) return sections[0].text;
  return sections.map((s) => `v${s.version}\n${s.text}`).join('\n\n');
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function atomHtmlToMarkdownBody(escapedHtml) {
  const html = decodeXmlEntities(escapedHtml).replace(/\r\n/g, '\n');
  const items = [];
  const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = liRe.exec(html))) {
    const text = decodeXmlEntities(m[1].replace(/<[^>]+>/g, ''))
      .replace(/\s+/g, ' ')
      .trim();
    if (text) items.push(`- ${text}`);
  }
  if (items.length > 0) return items.join('\n');
  return decodeXmlEntities(
    html
      .replace(/<(?:\/(?:p|div|h[1-6]|tr|li)|br\s*\/?)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  );
}

const STABLE_SEMVER_TAG_RE = /^v?\d+\.\d+\.\d+(?:\+[^\s-]+)?$/i;

export function parseReleasesAtom(xml, repo = DEFAULT_GITHUB_REPO) {
  const text = String(xml || '');
  const entries = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let m;
  while ((m = entryRe.exec(text))) {
    const block = m[1];
    const linkMatch = block.match(/<link\b[^>]*\bhref="([^"]+)"/i);
    const idMatch = block.match(/<id\b[^>]*>([\s\S]*?)<\/id>/i);
    const titleMatch = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const contentMatch = block.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i);

    const href = linkMatch ? decodeXmlEntities(linkMatch[1].trim()) : '';
    const hrefTag = href.match(/\/releases\/tag\/([^/?#]+)/i);
    const idTag = idMatch ? decodeXmlEntities(idMatch[1].trim()).split('/').pop() : '';
    const title = titleMatch ? decodeXmlEntities(titleMatch[1].trim()) : '';
    const tag = (hrefTag ? decodeURIComponent(hrefTag[1]) : '') || idTag || title;

    if (!tag || !STABLE_SEMVER_TAG_RE.test(tag.trim()) || !parseSemver(tag)) continue;
    const version = tag.trim().replace(/^v/i, '');
    const body = contentMatch ? atomHtmlToMarkdownBody(contentMatch[1]) : '';
    entries.push({
      tag_name: tag.trim(),
      version,
      body,
      html_url: href || `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag.trim())}`,
    });
  }
  entries.sort((a, b) => compareSemver(b.version, a.version));
  return entries;
}

export function parseSha256Sums(content, assetName = '') {
  const lines = String(content || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  let fallback = '';
  for (const line of lines) {
    const m = line.match(/^([a-fA-F0-9]{64})(?:\s+\*?(.+))?$/);
    if (!m) continue;
    const hash = m[1].toLowerCase();
    const file = (m[2] || '').trim();
    if (!fallback) fallback = hash;
    if (assetName && file && path.basename(file).toLowerCase() === assetName.toLowerCase()) {
      return hash;
    }
  }
  return fallback;
}

export function describeNetworkError(err) {
  if (!(err instanceof Error)) return String(err);
  const parts = [err.message];
  let cur = err.cause;
  let depth = 0;
  while (cur && depth < 3) {
    const piece = [cur.code, cur.message].filter(Boolean).join(': ');
    if (piece && !parts.includes(piece)) parts.push(piece);
    cur = cur.cause;
    depth++;
  }
  return parts.join(' → ');
}

let winProxyCache = null;

function readWindowsProxy() {
  if (process.platform !== 'win32') return null;
  if (winProxyCache && Date.now() - winProxyCache.at < WIN_PROXY_TTL_MS) {
    return winProxyCache.url;
  }
  let url = null;
  try {
    const out = execFileSync(
      'reg',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/v',
        'ProxyEnable',
      ],
      { encoding: 'utf8', timeout: 1500, windowsHide: true }
    );
    if (/0x1\b/i.test(out)) {
      const srv = execFileSync(
        'reg',
        [
          'query',
          'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
          '/v',
          'ProxyServer',
        ],
        { encoding: 'utf8', timeout: 1500, windowsHide: true }
      );
      const m = srv.match(/ProxyServer\s+REG_\w+\s+(.+)/i);
      if (m) {
        let raw = m[1].trim();
        if (raw.includes('=')) {
          const httpsPart = raw.split(';').find((s) => s.toLowerCase().startsWith('https='));
          const httpPart = raw.split(';').find((s) => s.toLowerCase().startsWith('http='));
          raw = (httpsPart || httpPart || '').split('=')[1] || '';
        }
        if (raw) url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
      }
    }
  } catch {
    // ignore registry lookup failure
  }
  winProxyCache = { at: Date.now(), url };
  return url;
}

function resolveProxyUrl() {
  const env = (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ''
  ).trim();
  if (env) return /^https?:\/\//i.test(env) ? env : `http://${env}`;
  return readWindowsProxy();
}

function requestViaProxy(targetUrl, proxyUrl, extraHeaders, timeoutMs, lang) {
  const m = getMsg(lang);
  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const targetPort = Number(target.port) || 443;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(m.reqTimeout(timeoutMs)))), timeoutMs);

    const connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: { Host: `${target.hostname}:${targetPort}` },
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(() => reject(new Error(m.proxyConnectFailed(res.statusCode))));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname });
      const headers = { Host: target.host, ...extraHeaders };
      const req = https.request(
        {
          host: target.hostname,
          port: targetPort,
          path: target.pathname + target.search,
          method: 'GET',
          headers,
          createConnection: () => tlsSocket,
        },
        (resp) => {
          const chunks = [];
          resp.on('data', (c) => chunks.push(c));
          resp.on('end', () => {
            const loc = Array.isArray(resp.headers.location)
              ? resp.headers.location[0]
              : resp.headers.location;
            finish(() =>
              resolve({
                status: resp.statusCode || 0,
                location: loc,
                body: Buffer.concat(chunks),
              })
            );
          });
          resp.on('error', (e) => finish(() => reject(e)));
        }
      );
      req.on('error', (e) => finish(() => reject(e)));
      req.end();
    });

    connectReq.on('error', (e) => finish(() => reject(e)));
    connectReq.end();
  });
}

async function getBuffer(url, headers = {}, timeoutMs = 30000, lang = 'en') {
  const m = getMsg(lang);
  const proxy = resolveProxyUrl();
  if (!proxy) {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers,
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  }
  let currentUrl = url;
  for (let i = 0; i < 8; i++) {
    const res = await requestViaProxy(currentUrl, proxy, headers, timeoutMs, lang);
    if (res.status >= 300 && res.status < 400 && res.location) {
      currentUrl = new URL(res.location, currentUrl).href;
      continue;
    }
    return { status: res.status, body: res.body };
  }
  throw new Error(m.tooManyRedirects);
}

function getAllowedPrefixes(repo) {
  return [`https://github.com/${repo}/`, `https://api.github.com/repos/${repo}/`];
}

export function isAllowedUpdateUrl(url, repo = DEFAULT_GITHUB_REPO) {
  const s = String(url || '');
  return getAllowedPrefixes(repo).some((p) => s.startsWith(p));
}

function extractZip(zipPath, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  if (process.platform === 'win32') {
    const cmd = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      timeout: 30000,
      windowsHide: true,
    });
  } else {
    execFileSync('unzip', ['-qo', zipPath, '-d', outDir], { timeout: 30000 });
  }
}

export function findPluginRootInDir(dir) {
  if (fs.existsSync(path.join(dir, 'plugin.json'))) return dir;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory() && fs.existsSync(path.join(dir, ent.name, 'plugin.json'))) {
      return path.join(dir, ent.name);
    }
  }
  return null;
}

export function isValidNotebookPackage(stagedRoot) {
  if (!stagedRoot) return false;
  return (
    fs.existsSync(path.join(stagedRoot, 'plugin.json')) &&
    fs.existsSync(path.join(stagedRoot, 'sidecars', 'notebook', 'main.mjs')) &&
    fs.existsSync(path.join(stagedRoot, 'sidecars', 'notebook', 'handlers.mjs')) &&
    fs.existsSync(path.join(stagedRoot, 'sidecars', 'notebook', 'index.html'))
  );
}

const SKIP_COPY_NAMES = new Set(['.git', 'node_modules', '.data']);

export function copyTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_COPY_NAMES.has(ent.name)) continue;
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyTree(s, d);
    } else if (ent.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

export function selectReleaseZipAsset(assets) {
  const list = Array.isArray(assets) ? assets : [];
  return (
    list.find((a) => /^(?:notebook|md-notes).*\.zip$/i.test(String(a?.name || ''))) ||
    list.find((a) => /\.zip$/i.test(String(a?.name || ''))) ||
    null
  );
}

export function isInstalledPluginDir(targetRoot) {
  const normRoot = String(targetRoot || '')
    .replace(/\\/g, '/')
    .toLowerCase();
  if (normRoot.includes('/.gemini/config/plugins/')) return true;
  return !fs.existsSync(path.join(targetRoot, '.git'));
}

let cached = null;
let inflight = null;

export function resetUpdateCache() {
  cached = null;
  inflight = null;
}

async function runAtomFallback(currentVersion, repo, lang, httpGet, checkedAt) {
  const m = getMsg(lang);
  const atomUrl = `https://github.com/${repo}/releases.atom`;
  const res = await httpGet(
    atomUrl,
    { 'User-Agent': `md-notes/${currentVersion}`, Accept: 'application/atom+xml, application/xml, text/xml' },
    12000,
    lang
  );
  if (res.status === 404) {
    const info = { currentVersion, latestVersion: currentVersion, hasUpdate: false, checkedAt };
    cached = { at: Date.now(), info };
    return info;
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(m.apiHttpError(res.status));
  }
  const official = parseReleasesAtom(res.body.toString('utf8'), repo);
  if (official.length === 0) {
    const info = { currentVersion, latestVersion: currentVersion, hasUpdate: false, checkedAt };
    cached = { at: Date.now(), info };
    return info;
  }
  const latest = official[0];
  const missed = official.filter((r) => isNewerVersion(r.version, currentVersion));
  const tag = latest.tag_name;
  const assetName = `notebook-v${latest.version}.zip`;
  const info = {
    currentVersion,
    latestVersion: latest.version,
    hasUpdate: missed.length > 0,
    notes: buildAggregatedNotes(missed),
    releaseUrl: latest.html_url || `https://github.com/${repo}/releases`,
    assetName,
    assetUrl: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${assetName}`,
    fallbackAssetUrl: `https://github.com/${repo}/archive/refs/tags/${encodeURIComponent(tag)}.zip`,
    sha256Url: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/SHA256SUMS.txt`,
    checkedAt,
  };
  cached = { at: Date.now(), info };
  return info;
}

async function runCheck(currentVersion, repo, lang, httpGet) {
  const m = getMsg(lang);
  const checkedAt = new Date().toISOString();
  const releasesApi = `https://api.github.com/repos/${repo}/releases?per_page=20`;
  const ghHeaders = {
    'User-Agent': `md-notes/${currentVersion}`,
    Accept: 'application/vnd.github+json',
  };
  try {
    const res = await httpGet(releasesApi, ghHeaders, 12000, lang);
    if (res.status === 403 || res.status === 429) {
      return await runAtomFallback(currentVersion, repo, lang, httpGet, checkedAt);
    }
    if (res.status === 404) {
      const info = { currentVersion, latestVersion: currentVersion, hasUpdate: false, checkedAt };
      cached = { at: Date.now(), info };
      return info;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(m.apiHttpError(res.status));
    }
    const raw = JSON.parse(res.body.toString('utf8'));
    const official = (Array.isArray(raw) ? raw : [])
      .filter((r) => !r.draft && !r.prerelease && parseSemver(String(r.tag_name || '')))
      .map((r) => ({ ...r, version: String(r.tag_name || '').replace(/^v/i, '') }))
      .sort((a, b) => compareSemver(b.version, a.version));

    if (official.length === 0) {
      const info = { currentVersion, latestVersion: currentVersion, hasUpdate: false, checkedAt };
      cached = { at: Date.now(), info };
      return info;
    }

    const latest = official[0];
    const missed = official.filter((r) => isNewerVersion(r.version, currentVersion));
    const assets = Array.isArray(latest.assets) ? latest.assets : [];
    const zipAsset = selectReleaseZipAsset(assets);
    const shaAsset = assets.find((a) => String(a?.name || '') === 'SHA256SUMS.txt');
    const tag = String(latest.tag_name || `v${latest.version}`);

    const info = {
      currentVersion,
      latestVersion: latest.version,
      hasUpdate: missed.length > 0,
      notes: buildAggregatedNotes(missed),
      releaseUrl: latest.html_url || `https://github.com/${repo}/releases`,
      assetName: zipAsset?.name || '',
      assetUrl:
        zipAsset?.browser_download_url ||
        latest.zipball_url ||
        `https://github.com/${repo}/archive/refs/tags/${encodeURIComponent(tag)}.zip`,
      fallbackAssetUrl: `https://github.com/${repo}/archive/refs/tags/${encodeURIComponent(tag)}.zip`,
      sha256Url: shaAsset?.browser_download_url || '',
      checkedAt,
    };
    cached = { at: Date.now(), info };
    return info;
  } catch (err) {
    return {
      currentVersion,
      hasUpdate: false,
      checkedAt,
      error: m.checkFailed(describeNetworkError(err)),
    };
  }
}

export async function checkForUpdate(force = false, opts = {}) {
  const pluginRoot = opts.pluginRoot || resolvePluginRoot();
  const lang = opts.lang || 'en';
  const httpGet = opts.httpGet || getBuffer;
  const { version: currentVersion, repo } = readPluginMeta(pluginRoot);

  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { ...cached.info, currentVersion };
  }
  if (!force && inflight) return inflight;

  const p = runCheck(currentVersion, repo, lang, httpGet).finally(() => {
    if (inflight === p) inflight = null;
  });
  inflight = p;
  return p;
}

export function getUpdateSnapshot(opts = {}) {
  const pluginRoot = opts.pluginRoot || resolvePluginRoot();
  const lang = opts.lang || 'en';
  const currentVersion = readLocalVersion(pluginRoot);
  if (opts.triggerBackground !== false && (!cached || Date.now() - cached.at >= CACHE_TTL_MS)) {
    void checkForUpdate(false, { pluginRoot, lang, httpGet: opts.httpGet }).catch(() => {});
  }
  return cached ? { ...cached.info, currentVersion } : { currentVersion, hasUpdate: false };
}

export async function applyUpdate(opts = {}) {
  const pluginRoot = opts.pluginRoot || resolvePluginRoot();
  const lang = opts.lang || 'en';
  const httpGet = opts.httpGet || getBuffer;
  const extract = opts.extractZip || extractZip;
  const m = getMsg(lang);
  const { repo } = readPluginMeta(pluginRoot);

  const info = await checkForUpdate(true, { pluginRoot, lang, httpGet });
  if (info.error) {
    throw new Error(info.error);
  }
  if (!info.hasUpdate || !info.assetUrl || !info.latestVersion) {
    return {
      ok: true,
      updated: false,
      version: info.currentVersion,
      message: m.upToDate(info.currentVersion),
    };
  }

  if (!isAllowedUpdateUrl(info.assetUrl, repo)) {
    throw new Error(m.disallowedUrl(info.assetUrl));
  }
  if (info.fallbackAssetUrl && !isAllowedUpdateUrl(info.fallbackAssetUrl, repo)) {
    throw new Error(m.disallowedUrl(info.fallbackAssetUrl));
  }
  if (info.sha256Url && !isAllowedUpdateUrl(info.sha256Url, repo)) {
    throw new Error(m.disallowedUrl(info.sha256Url));
  }

  if (!isInstalledPluginDir(pluginRoot)) {
    throw new Error(m.devDirBlocked);
  }

  const uaHeaders = { 'User-Agent': `md-notes/${info.currentVersion}` };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-notes-update-'));
  try {
    let zipRes = await httpGet(info.assetUrl, uaHeaders, 60000, lang);
    let usedFallbackArchive = false;
    if (zipRes.status === 404 && info.fallbackAssetUrl && info.fallbackAssetUrl !== info.assetUrl) {
      zipRes = await httpGet(info.fallbackAssetUrl, uaHeaders, 60000, lang);
      usedFallbackArchive = true;
    }
    if (zipRes.status < 200 || zipRes.status >= 300) {
      throw new Error(m.downloadFailed(zipRes.status));
    }

    if (!usedFallbackArchive && info.sha256Url) {
      const shaRes = await httpGet(info.sha256Url, uaHeaders, 15000, lang);
      if (shaRes.status >= 200 && shaRes.status < 300) {
        const expected = parseSha256Sums(shaRes.body.toString('utf8'), info.assetName);
        const actual = crypto.createHash('sha256').update(zipRes.body).digest('hex').toLowerCase();
        if (expected && actual !== expected) {
          throw new Error(m.shaMismatch);
        }
      }
    }

    const zipPath = path.join(tmpDir, 'release.zip');
    const extractDir = path.join(tmpDir, 'extracted');
    fs.writeFileSync(zipPath, zipRes.body);
    extract(zipPath, extractDir);

    const stagedRoot = findPluginRootInDir(extractDir);
    if (!isValidNotebookPackage(stagedRoot)) {
      throw new Error(m.invalidPkg);
    }

    copyTree(stagedRoot, pluginRoot);
    cached = {
      at: Date.now(),
      info: { ...info, currentVersion: info.latestVersion, hasUpdate: false },
    };
    return {
      ok: true,
      updated: true,
      version: info.latestVersion,
      update: { ...cached.info },
      message: m.updatedReload(info.latestVersion),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
