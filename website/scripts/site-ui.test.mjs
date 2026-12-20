#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { findMatchingNsh } from '../../scripts/ci/install-nsh.mjs';

import {
  normalizePlaybookCatalog,
  resolveAdjacentCapabilities,
  resolveRelatedCapabilities,
} from '../src/playbook-data.js';
import { matchingItems, scoreCapability, scoreTextMatch, searchCapabilities } from '../src/search.js';

const run = promisify(execFile);
const websiteRoot = path.resolve(import.meta.dirname, '..');
const output = path.join(websiteRoot, 'dist');

await run(process.execPath, [path.join(websiteRoot, 'scripts/build.mjs')], { cwd: websiteRoot, windowsHide: true });

const [builtIndex, release, catalog, sitemap] = await Promise.all([
  readFile(path.join(output, 'index.html'), 'utf8'),
  readFile(path.join(output, 'release.json'), 'utf8').then(JSON.parse),
  readFile(path.join(output, 'data/capabilities.json'), 'utf8').then(JSON.parse),
  readFile(path.join(output, 'sitemap.xml'), 'utf8'),
]);

function jsonScript(source, id) {
  const prefix = '<script type="application/json" id="' + id + '">';
  const alternate = '<script id="' + id + '" type="application/json">';
  const match = source.includes(prefix) ? prefix : alternate;
  const offset = source.indexOf(match);
  assert.notEqual(offset, -1, 'missing script ' + id);
  return JSON.parse(source.slice(offset + match.length, source.indexOf('</script>', offset)));
}

test('home and every guide share one content-addressed NSH bundle and retain canonical entry points', async () => {
  assert.match(release.releaseId, /^[0-9a-f]{12}$/u);
  assert.equal(release.releaseId, release.assetVersion);
  assert.equal(release.catalogDigest, catalog.digest);
  const base = '/assets/nsh/' + release.releaseId + '/';
  const manifest = jsonScript(builtIndex, 'nsh-app');
  assert.equal(manifest.id, 'com.openbitfun.playbook');
  assert.ok(manifest.code.endsWith('.js'));
  assert.ok(manifest.wasm.endsWith('.wasm'));
  assert.ok(builtIndex.includes('<base href="' + base + '">'));
  assert.deepEqual(jsonScript(builtIndex, 'page-data'), { kind: 'index', digest: catalog.digest });
  for (const file of [manifest.code, manifest.wasm, manifest.host, manifest.runtime]) {
    assert.ok((await stat(path.join(output, base, file))).size > 0);
  }

  for (const guide of catalog.capabilities) {
    const html = await readFile(path.join(output, 'capabilities', guide.id, 'index.html'), 'utf8');
    assert.ok(html.includes('<link rel="canonical" href="' + guide.docsUrl + '">'), guide.id);
    assert.ok(sitemap.includes('<loc>' + guide.docsUrl + '</loc>'), guide.id);
    assert.ok(html.includes('<base href="' + base + '">'), guide.id);
    assert.deepEqual(jsonScript(html, 'page-data'), { kind: 'capability', capabilityId: guide.id, digest: catalog.digest });
    assert.equal(jsonScript(html, 'nsh-app').code, manifest.code, guide.id);
  }
});

test('NSH guide interaction contracts', async () => {
  const ns = findMatchingNsh();
  assert.ok(ns, 'the NSH package did not install the keyboard-test host');
  for (const command of [['check'], ['test', 'Playbook.test.tsx']]) {
    try {
      await run(ns.binary, command, { cwd: path.join(websiteRoot, 'src/nsh'), windowsHide: true });
    } catch (error) {
      throw new Error(String(error.stdout) + '\n' + String(error.stderr), { cause: error });
    }
  }
});

test('search accepts consecutive initials without assembling acronyms from scattered prose', () => {
  assert.ok(scoreTextMatch('gs', ['Global Search']) > 0);
  assert.equal(scoreTextMatch('pet', ['Publish the example after completing checks and tests']), 0);
  assert.equal(scoreTextMatch('mascot', ['Move an app; select controls only when observed, then operate them']), 0);
});

test('Playbook search satisfies the shared cross-surface acceptance corpus', () => {
  const normalized = normalizePlaybookCatalog(catalog);
  for (const acceptance of normalized.searchAcceptance) {
    const results = searchCapabilities(normalized, acceptance.query);
    assert.equal(
      results[0]?.capability.id,
      acceptance.expectedFirstCapabilityId,
      acceptance.id,
    );
    const resultIds = new Set(results.map(({ capability }) => capability.id));
    for (const capabilityId of acceptance.expectedCapabilityIds) {
      assert.ok(resultIds.has(capabilityId), `${acceptance.id} missed ${capabilityId}`);
    }
    if (acceptance.expectedItem) {
      const capability = normalized.capabilities.find(({ id }) =>
        id === acceptance.expectedItem.capabilityId);
      assert.equal(
        matchingItems(capability, acceptance.query)[0]?.id,
        acceptance.expectedItem.itemId,
        `${acceptance.id} item route`,
      );
    }
  }
});

test('playbook normalizer provides human fallbacks and honors additive schema enrichments', () => {
  const withoutPlaybook = normalizePlaybookCatalog({
    ...catalog,
    playbook: undefined,
  });
  assert.ok(withoutPlaybook.playbook.gettingStarted.length >= 4);
  assert.ok(withoutPlaybook.playbook.scenarios.length >= 4);
  assert.ok(withoutPlaybook.playbook.directoryGroups.length >= 8);
  assert.equal(withoutPlaybook.capabilities.length, catalog.capabilities.length);

  // Pedagogical ordering puts core sessions before secondary entries rather than ASCII id sort.
  const featureIds = withoutPlaybook.capabilities
    .filter(({ kind }) => kind === 'feature')
    .map(({ id }) => id);
  assert.ok(featureIds.indexOf('feature.ai-assistant') < featureIds.indexOf('feature.agents'));

  const settingIds = withoutPlaybook.capabilities
    .filter(({ kind }) => kind === 'setting')
    .map(({ id }) => id);
  assert.ok(settingIds.indexOf('setting.ai.models') < settingIds.indexOf('setting.ai.memory'));

  // Every entry receives a concrete UI path instead of the old generic placeholder.
  for (const capability of withoutPlaybook.capabilities) {
    assert.ok(capability.entryPathZh.length > 0);
    assert.ok(capability.entryPathEn.length > 0);
    assert.notEqual(capability.entryPathZh, 'OpenBitFun 中的对应功能入口');
    assert.notEqual(capability.entryPathZh, 'OpenBitFun 设置中的对应页面');
    assert.ok(resolveRelatedCapabilities(withoutPlaybook, capability).length >= 2);
  }

  // Enriched additive fields override fallbacks cleanly and power secondary prose search.
  const enriched = normalizePlaybookCatalog({
    ...catalog,
    playbook: {
      hero: {
        kickerZh: '全新指南',
        kickerEn: 'Fresh Guide',
        titleZh: '定制主标题',
        titleEn: 'Custom Hero Title',
        subtitleZh: '定制副标题',
        subtitleEn: 'Custom Hero Subtitle',
        quickQueriesZh: ['远程开发'],
        quickQueriesEn: ['Remote SSH'],
      },
      gettingStarted: [
        {
          id: 'step-one',
          step: 1,
          titleZh: '第一步连接模型',
          titleEn: 'Step 1 Models',
          descriptionZh: '先配好模型',
          descriptionEn: 'Configure models first',
          capabilityId: 'setting.ai.models',
        },
      ],
      scenarios: [
        {
          id: 'remote-flow',
          titleZh: '云端开发流',
          titleEn: 'Cloud Dev Flow',
          descriptionZh: '直连远端主机',
          descriptionEn: 'Connect to remote hosts',
          capabilityIds: ['feature.remote-workspaces'],
        },
      ],
      directoryGroups: [
        {
          id: 'settings-ai',
          kind: 'setting',
          order: 1,
          titleZh: '核心设置组',
          titleEn: 'Core Settings',
          descriptionZh: '核心设置说明',
          descriptionEn: 'Core settings description',
        },
        {
          id: 'start-workspace',
          kind: 'feature',
          order: 1,
          titleZh: '核心功能组',
          titleEn: 'Core Features',
          descriptionZh: '核心功能说明',
          descriptionEn: 'Core features description',
        },
      ],
    },
    capabilities: catalog.capabilities.map((capability) => (
      capability.id === 'feature.terminal'
        ? {
          ...capability,
          directoryGroupId: 'start-workspace',
          order: 1,
          entryPathZh: '工作区底部面板 → 终端页签',
          entryPathEn: 'Bottom Panel → Terminal Tab',
          shortcut: 'Ctrl+`',
          scenariosZh: ['在服务端容器里排查端口占用与日志'],
          scenariosEn: ['Inspect container logs and port bindings'],
          tipsZh: ['关闭面板不会中断后台正在编译的进程'],
          tipsEn: ['Closing the panel keeps background builds alive'],
          relatedIds: ['setting.application.terminal'],
          items: capability.items.map((item, idx) => (
            idx === 0
              ? {
                ...item,
                descriptionZh: '一键新建独立交互式 Shell 会话',
                descriptionEn: 'Open an isolated interactive shell tab in one click',
              }
              : item
          )),
        }
        : capability
    )),
  });

  // Feature groups must always precede setting groups even when both start at order: 1.
  assert.deepEqual(
    enriched.playbook.directoryGroups.map(({ id }) => id),
    ['start-workspace', 'settings-ai'],
  );
  assert.equal(enriched.capabilities[0].kind, 'feature');
  assert.equal(enriched.playbook.hero.titleZh, '定制主标题');
  assert.equal(enriched.playbook.gettingStarted.length, 1);
  assert.equal(enriched.playbook.scenarios.length, 1);
  const terminal = enriched.capabilities.find(({ id }) => id === 'feature.terminal');
  assert.equal(terminal.entryPathZh, '工作区底部面板 → 终端页签');
  assert.equal(terminal.shortcut, 'Ctrl+`');
  assert.deepEqual(terminal.tipsZh, ['关闭面板不会中断后台正在编译的进程']);
  assert.equal(resolveRelatedCapabilities(enriched, terminal, 1)[0]?.id, 'setting.application.terminal');
  assert.ok(scoreCapability(terminal, '不会中断后台正在编译的进程') > 0);
  assert.equal(matchingItems(terminal, '独立交互式 Shell 会话')[0]?.id, terminal.items[0].id);

  const adjacent = resolveAdjacentCapabilities(enriched, enriched.capabilities[1].id);
  assert.equal(adjacent.previous?.id, enriched.capabilities[0].id);
  assert.equal(adjacent.next?.id, enriched.capabilities[2].id);
});
