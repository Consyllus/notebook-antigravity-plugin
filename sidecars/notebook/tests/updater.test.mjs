// Unit & integration tests for sidecars/notebook/updater.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  applyUpdate,
  buildAggregatedNotes,
  checkForUpdate,
  cleanReleaseNotes,
  compareSemver,
  copyTree,
  findPluginRootInDir,
  getUpdateSnapshot,
  isAllowedUpdateUrl,
  isInstalledPluginDir,
  isNewerVersion,
  isValidNotebookPackage,
  parseReleasesAtom,
  parseSemver,
  parseSha256Sums,
  resetUpdateCache,
  selectReleaseZipAsset,
} from '../updater.mjs';

function makeFakePluginDir(baseDir, version = '1.2.0', { withGit = false, withData = false } = {}) {
  const root = path.join(baseDir, '.gemini', 'config', 'plugins', 'md-notes');
  const sc = path.join(root, 'sidecars', 'notebook');
  fs.mkdirSync(sc, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'plugin.json'),
    JSON.stringify({
      name: 'md-notes',
      version,
      repository: 'https://github.com/Consyllus/notebook-antigravity-plugin',
    }),
    'utf8'
  );
  fs.writeFileSync(path.join(sc, 'main.mjs'), '// old main\n', 'utf8');
  fs.writeFileSync(path.join(sc, 'handlers.mjs'), '// old handlers\n', 'utf8');
  fs.writeFileSync(path.join(sc, 'index.html'), '<html>old</html>', 'utf8');
  if (withGit) {
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  }
  if (withData) {
    fs.mkdirSync(path.join(sc, '.data'), { recursive: true });
    fs.writeFileSync(path.join(sc, '.data', 'settings.json'), '{"mode":"custom"}', 'utf8');
  }
  return root;
}

test('semver comparison, release notes cleaning, SHA256 parsing, and URL allowlist', () => {
  assert.deepEqual(parseSemver('v1.2.3'), [1, 2, 3]);
  assert.deepEqual(parseSemver('2.0.10-beta'), [2, 0, 10]);
  assert.equal(parseSemver('not-a-ver'), null);

  assert.equal(compareSemver('1.3.0', '1.2.9'), 1);
  assert.equal(compareSemver('v1.2.0', '1.2.0'), 0);
  assert.equal(compareSemver('1.1.9', '1.2.0'), -1);
  assert.equal(isNewerVersion('1.2.1', '1.2.0'), true);
  assert.equal(isNewerVersion('1.2.0', '1.2.0'), false);

  const cleaned = cleanReleaseNotes(
    '## Highlights\n- **feat:** Support `··` shortcut ([abc1234](https://github.com/x))\n* Fixed [Tab](https://example.com) jump\n'
  );
  assert.equal(cleaned, '• Support ·· shortcut\n• Fixed Tab jump');

  const multi = buildAggregatedNotes([
    { version: '1.4.0', body: '- Added auto update' },
    { version: '1.3.0', body: '- Added `··` inline code' },
  ]);
  assert.equal(multi, 'v1.4.0\n• Added auto update\n\nv1.3.0\n• Added ·· inline code');

  const shaTxt = `${'a'.repeat(64)}  other.zip\n${'b'.repeat(64)}  notebook-v1.3.0.zip\n`;
  assert.equal(parseSha256Sums(shaTxt, 'notebook-v1.3.0.zip'), 'b'.repeat(64));
  assert.equal(parseSha256Sums(shaTxt, 'missing.zip'), 'a'.repeat(64));

  assert.equal(
    isAllowedUpdateUrl('https://github.com/Consyllus/notebook-antigravity-plugin/releases/download/v1.3.0/notebook-v1.3.0.zip'),
    true
  );
  assert.equal(
    isAllowedUpdateUrl('https://api.github.com/repos/Consyllus/notebook-antigravity-plugin/zipball/v1.3.0'),
    true
  );
  assert.equal(isAllowedUpdateUrl('https://evil.example.com/release.zip'), false);

  const chosen = selectReleaseZipAsset([
    { name: 'SHA256SUMS.txt' },
    { name: 'notebook-v1.3.0.zip', browser_download_url: 'https://github.com/Consyllus/notebook-antigravity-plugin/releases/download/v1.3.0/notebook-v1.3.0.zip' },
  ]);
  assert.equal(chosen?.name, 'notebook-v1.3.0.zip');
});

test('checkForUpdate aggregates missed official releases, skips drafts/prereleases, and honors cache', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-notes-updater-check-'));
  try {
    resetUpdateCache();
    const pluginRoot = makeFakePluginDir(tmp, '1.2.0');
    let calls = 0;
    const mockGet = async () => {
      calls++;
      return {
        status: 200,
        body: Buffer.from(
          JSON.stringify([
            { tag_name: 'v1.5.0-rc1', prerelease: true, draft: false, body: '- rc' },
            { tag_name: 'v1.4.0', prerelease: false, draft: true, body: '- draft' },
            {
              tag_name: 'v1.3.0',
              prerelease: false,
              draft: false,
              body: '- Added auto updater',
              html_url: 'https://github.com/Consyllus/notebook-antigravity-plugin/releases/tag/v1.3.0',
              zipball_url: 'https://api.github.com/repos/Consyllus/notebook-antigravity-plugin/zipball/v1.3.0',
              assets: [
                {
                  name: 'notebook-v1.3.0.zip',
                  browser_download_url:
                    'https://github.com/Consyllus/notebook-antigravity-plugin/releases/download/v1.3.0/notebook-v1.3.0.zip',
                },
                {
                  name: 'SHA256SUMS.txt',
                  browser_download_url:
                    'https://github.com/Consyllus/notebook-antigravity-plugin/releases/download/v1.3.0/SHA256SUMS.txt',
                },
              ],
            },
            {
              tag_name: 'v1.2.1',
              prerelease: false,
              draft: false,
              body: '- Support `··` shortcut',
            },
            { tag_name: 'v1.2.0', prerelease: false, draft: false, body: '- Current' },
          ])
        ),
      };
    };

    const res = await checkForUpdate(true, { pluginRoot, lang: 'zh-CN', httpGet: mockGet });
    assert.equal(calls, 1);
    assert.equal(res.currentVersion, '1.2.0');
    assert.equal(res.latestVersion, '1.3.0');
    assert.equal(res.hasUpdate, true);
    assert.equal(res.notes, 'v1.3.0\n• Added auto updater\n\nv1.2.1\n• Support ·· shortcut');
    assert.equal(res.assetName, 'notebook-v1.3.0.zip');

    // Second non-forced check hits cache
    const cachedRes = await checkForUpdate(false, { pluginRoot, lang: 'zh-CN', httpGet: mockGet });
    assert.equal(calls, 1);
    assert.equal(cachedRes.latestVersion, '1.3.0');

    // Snapshot reflects cached state without network calls
    const snap = getUpdateSnapshot({ pluginRoot, triggerBackground: false });
    assert.equal(snap.hasUpdate, true);
    assert.equal(snap.latestVersion, '1.3.0');
  } finally {
    resetUpdateCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('applyUpdate verifies SHA-256, updates files cleanly, preserves .git/.data, and rejects bad packages', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-notes-updater-apply-'));
  try {
    resetUpdateCache();
    const pluginRoot = makeFakePluginDir(tmp, '1.2.0', { withGit: true, withData: true });
    assert.equal(isInstalledPluginDir(pluginRoot), true);

    const fakeZipBuf = Buffer.from('FAKE-ZIP-PAYLOAD-v1.3.0');
    const goodSha = crypto.createHash('sha256').update(fakeZipBuf).digest('hex');

    const releasePayload = [
      {
        tag_name: 'v1.3.0',
        draft: false,
        prerelease: false,
        body: '- New update',
        html_url: 'https://github.com/Consyllus/notebook-antigravity-plugin/releases/tag/v1.3.0',
        assets: [
          {
            name: 'notebook-v1.3.0.zip',
            browser_download_url:
              'https://github.com/Consyllus/notebook-antigravity-plugin/releases/download/v1.3.0/notebook-v1.3.0.zip',
          },
          {
            name: 'SHA256SUMS.txt',
            browser_download_url:
              'https://github.com/Consyllus/notebook-antigravity-plugin/releases/download/v1.3.0/SHA256SUMS.txt',
          },
        ],
      },
    ];

    // 1) SHA-256 mismatch aborts update before touching disk
    await assert.rejects(
      () =>
        applyUpdate({
          pluginRoot,
          lang: 'en',
          httpGet: async (url) => {
            if (url.includes('/releases?')) return { status: 200, body: Buffer.from(JSON.stringify(releasePayload)) };
            if (url.endsWith('.zip')) return { status: 200, body: fakeZipBuf };
            if (url.endsWith('SHA256SUMS.txt')) return { status: 200, body: Buffer.from(`${'0'.repeat(64)}  notebook-v1.3.0.zip`) };
            throw new Error(`Unexpected url ${url}`);
          },
        }),
      /SHA-256/i
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.2.0');

    // 2) Valid SHA-256 + nested zipball root extracts and copies cleanly while preserving .git & .data
    const res = await applyUpdate({
      pluginRoot,
      lang: 'zh-CN',
      httpGet: async (url) => {
        if (url.includes('/releases?')) return { status: 200, body: Buffer.from(JSON.stringify(releasePayload)) };
        if (url.endsWith('.zip')) return { status: 200, body: fakeZipBuf };
        if (url.endsWith('SHA256SUMS.txt')) return { status: 200, body: Buffer.from(`${goodSha}  notebook-v1.3.0.zip`) };
        throw new Error(`Unexpected url ${url}`);
      },
      extractZip: (_zipPath, outDir) => {
        const inner = path.join(outDir, 'Consyllus-notebook-v1.3.0');
        const sc = path.join(inner, 'sidecars', 'notebook');
        fs.mkdirSync(sc, { recursive: true });
        fs.writeFileSync(
          path.join(inner, 'plugin.json'),
          JSON.stringify({ name: 'md-notes', version: '1.3.0' }),
          'utf8'
        );
        fs.writeFileSync(path.join(sc, 'main.mjs'), '// new main 1.3.0\n', 'utf8');
        fs.writeFileSync(path.join(sc, 'handlers.mjs'), '// new handlers 1.3.0\n', 'utf8');
        fs.writeFileSync(path.join(sc, 'index.html'), '<html>new 1.3.0</html>', 'utf8');
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(res.version, '1.3.0');
    assert.match(res.message, /v1\.3\.0/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.3.0');
    assert.equal(fs.readFileSync(path.join(pluginRoot, 'sidecars', 'notebook', 'main.mjs'), 'utf8'), '// new main 1.3.0\n');
    // .git and .data preserved
    assert.equal(fs.existsSync(path.join(pluginRoot, '.git', 'HEAD')), true);
    assert.equal(
      fs.readFileSync(path.join(pluginRoot, 'sidecars', 'notebook', '.data', 'settings.json'), 'utf8'),
      '{"mode":"custom"}'
    );

    // 3) Dev repo outside /.gemini/config/plugins/ with .git is blocked from overwrite
    const devDir = path.join(tmp, 'workspace-dev-repo');
    fs.mkdirSync(path.join(devDir, '.git'), { recursive: true });
    assert.equal(isInstalledPluginDir(devDir), false);

    // 4) Package validation helper
    assert.equal(isValidNotebookPackage(pluginRoot), true);
    assert.equal(findPluginRootInDir(pluginRoot), pluginRoot);
    assert.equal(isValidNotebookPackage(devDir), false);
    assert.equal(typeof copyTree, 'function');
  } finally {
    resetUpdateCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkForUpdate falls back to releases.atom on 403/429 and applyUpdate falls back to archive/refs/tags on 404', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-notes-updater-atom-'));
  try {
    resetUpdateCache();
    const pluginRoot = makeFakePluginDir(tmp, '1.2.0');
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.4.0-rc1</id>
    <link rel="alternate" type="text/html" href="https://github.com/Consyllus/notebook-antigravity-plugin/releases/tag/v1.4.0-rc1"/>
    <title>v1.4.0-rc1</title>
    <content type="html">&lt;ul&gt;&lt;li&gt;prerelease item&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.3.0</id>
    <link rel="alternate" type="text/html" href="https://github.com/Consyllus/notebook-antigravity-plugin/releases/tag/v1.3.0"/>
    <title>v1.3.0</title>
    <content type="html">&lt;h2&gt;1.3.0&lt;/h2&gt;&lt;ul&gt;&lt;li&gt;支持自动更新 (&lt;a href=&quot;https://github.com/x&quot;&gt;9494100&lt;/a&gt;)&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.2.0</id>
    <link rel="alternate" type="text/html" href="https://github.com/Consyllus/notebook-antigravity-plugin/releases/tag/v1.2.0"/>
    <title>v1.2.0</title>
    <content type="html">&lt;ul&gt;&lt;li&gt;old&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
</feed>`;

    const parsed = parseReleasesAtom(atomXml);
    assert.deepEqual(
      parsed.map((e) => e.version),
      ['1.3.0', '1.2.0']
    );

    const requested = [];
    const mockGet = async (url) => {
      requested.push(url);
      if (url.includes('api.github.com/repos/')) return { status: 403, body: Buffer.from('rate limit') };
      if (url.endsWith('/releases.atom')) return { status: 200, body: Buffer.from(atomXml) };
      if (url.includes('/releases/download/v1.3.0/notebook-v1.3.0.zip')) return { status: 404, body: Buffer.from('not found') };
      if (url.includes('/archive/refs/tags/v1.3.0.zip')) return { status: 200, body: Buffer.from('ARCHIVE-ZIP') };
      throw new Error(`Unexpected url ${url}`);
    };

    const info = await checkForUpdate(true, { pluginRoot, lang: 'zh-CN', httpGet: mockGet });
    assert.equal(info.hasUpdate, true);
    assert.equal(info.latestVersion, '1.3.0');
    assert.equal(info.notes, '• 支持自动更新');
    assert.equal(
      info.assetUrl,
      'https://github.com/Consyllus/notebook-antigravity-plugin/releases/download/v1.3.0/notebook-v1.3.0.zip'
    );
    assert.equal(
      info.fallbackAssetUrl,
      'https://github.com/Consyllus/notebook-antigravity-plugin/archive/refs/tags/v1.3.0.zip'
    );

    const applyRes = await applyUpdate({
      pluginRoot,
      lang: 'zh-CN',
      httpGet: mockGet,
      extractZip: (_zipPath, outDir) => {
        const inner = path.join(outDir, 'notebook-antigravity-plugin-1.3.0');
        const sc = path.join(inner, 'sidecars', 'notebook');
        fs.mkdirSync(sc, { recursive: true });
        fs.writeFileSync(path.join(inner, 'plugin.json'), JSON.stringify({ name: 'md-notes', version: '1.3.0' }), 'utf8');
        fs.writeFileSync(path.join(sc, 'main.mjs'), '// archive 1.3.0\n', 'utf8');
        fs.writeFileSync(path.join(sc, 'handlers.mjs'), '// archive handlers\n', 'utf8');
        fs.writeFileSync(path.join(sc, 'index.html'), '<html>1.3.0</html>', 'utf8');
      },
    });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.updated, true);
    assert.equal(applyRes.version, '1.3.0');
    assert.ok(requested.some((u) => u.endsWith('/releases.atom')));
    assert.ok(requested.some((u) => u.endsWith('/archive/refs/tags/v1.3.0.zip')));
  } finally {
    resetUpdateCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
