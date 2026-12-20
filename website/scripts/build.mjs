#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { packageNshWebSurface } from '../../scripts/package-nsh-web-surface.mjs';

const websiteRoot = path.resolve(import.meta.dirname, '..');
const repositoryRoot = path.resolve(websiteRoot, '..');
const sourceRoot = path.join(websiteRoot, 'src');
const outputRoot = path.join(websiteRoot, 'dist');
const stagingRoot = path.join(repositoryRoot, 'target', 'playbook');
const catalogPath = path.join(repositoryRoot, 'docs/interactive-capabilities/capabilities.json');
const run = promisify(execFile);

async function buildThemeContracts() {
  for (const pkg of ['design-tokens', 'theme-openbitfun']) {
    await run(process.execPath, [path.join(repositoryRoot, 'design-system/packages', pkg, 'scripts/build.mjs')], {
      cwd: repositoryRoot,
      windowsHide: true,
    });
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function embeddedJson(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

function renderPage(shell, { title, heading, description, url, pageData, assetVersion, origin }) {
  const metadata = [
    ['name', 'description', description],
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', 'OpenBitFun Playbook'],
    ['property', 'og:title', title],
    ['property', 'og:description', description],
    ['property', 'og:url', url],
    ['property', 'og:image', origin + '/og.png'],
    ['name', 'twitter:card', 'summary_large_image'],
  ].map(([attribute, label, value]) => '<meta ' + attribute + '="' + label + '" content="' + escapeHtml(value) + '">');
  return shell
    .replace('<html lang="en">', '<html lang="zh-CN" data-openbitfun-design-system-root data-color-scheme="light">')
    .replace('<head>', '<head>\n<base href="/assets/nsh/' + assetVersion + '/">')
    .replace(/<title>[^<]*<\/title>/u, '<title>' + escapeHtml(title) + '</title>')
    .replace('</head>', [
      ...metadata,
      '<link rel="canonical" href="' + escapeHtml(url) + '">',
      '<link rel="icon" href="/assets/openbitfun.png">',
      '<link rel="stylesheet" href="/assets/design-tokens.css?v=' + assetVersion + '">',
      '<link rel="stylesheet" href="/assets/theme.css?v=' + assetVersion + '">',
      '<link rel="stylesheet" href="/assets/shell.css?v=' + assetVersion + '">',
      '</head>',
    ].join('\n'))
    .replace('<div id="app"></div>', [
      '<script id="page-data" type="application/json">' + embeddedJson(pageData) + '</script>',
      '<div id="app"></div>',
    ].join('\n'))
    .replace(/<noscript>[\s\S]*?<\/noscript>/u, '<noscript><h1>' + escapeHtml(heading) + '</h1><p>' + escapeHtml(description) + '</p></noscript>');
}

async function publish(staged, temporary) {
  const previous = path.join(temporary, 'previous');
  let moved = false;
  try {
    await rename(outputRoot, previous);
    moved = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  try {
    await rename(staged, outputRoot);
  } catch (error) {
    if (moved) await rename(previous, outputRoot);
    throw error;
  }
}

async function main() {
  await buildThemeContracts();
  await mkdir(stagingRoot, { recursive: true });
  const temporary = await mkdtemp(path.join(stagingRoot, 'build-'));
  if (path.dirname(temporary) !== stagingRoot) throw new Error('Playbook stage is outside the build directory');
  let published = false;
  try {
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
    const logo = await readFile(path.join(repositoryRoot, 'src/apps/desktop/icons/openbitfun-app-icon.png'));
    const social = await readFile(path.join(sourceRoot, 'og.png'));
    const generatedAssets = path.join(sourceRoot, 'nsh', '.nsh');
    await mkdir(generatedAssets, { recursive: true });
    await writeFile(path.join(generatedAssets, 'playbook-logo.png'), logo);
    const [designTokens, theme, buildSource, shell] = await Promise.all([
      readFile(fileURLToPath(import.meta.resolve('@openbitfun/design-tokens/tokens.css'))),
      readFile(fileURLToPath(import.meta.resolve('@openbitfun/theme-openbitfun/themes.css'))),
      readFile(fileURLToPath(import.meta.url)),
      readFile(path.join(sourceRoot, 'shell.css')),
    ]);
    const app = await packageNshWebSurface(path.join(sourceRoot, 'nsh'), path.join(temporary, 'package'), websiteRoot);
    const assetVersion = createHash('sha256')
      .update(catalog.digest).update(app.html).update(designTokens).update(theme).update(buildSource).update(shell).update(logo).update(social)
      .digest('hex').slice(0, 12);
    const output = path.join(temporary, 'site');
    const runtime = path.join(output, 'assets', 'nsh', assetVersion);
    await mkdir(runtime, { recursive: true });
    await cp(app.files, runtime, {
      recursive: true,
      filter: source => source !== path.join(app.files, 'index.html'),
    });
    await mkdir(path.join(output, 'data'), { recursive: true });
    await Promise.all([
      writeFile(path.join(output, 'assets/design-tokens.css'), designTokens),
      writeFile(path.join(output, 'assets/theme.css'), theme),
      writeFile(path.join(output, 'assets/shell.css'), shell),
      writeFile(path.join(output, 'assets/openbitfun.png'), logo),
      writeFile(path.join(output, 'og.png'), social),
      writeFile(path.join(output, 'data/capabilities.json'), JSON.stringify(catalog) + '\n'),
      writeFile(path.join(output, 'release.json'), JSON.stringify({
        releaseId: assetVersion, assetVersion, catalogDigest: catalog.digest,
      }, null, 2) + '\n'),
    ]);

    const page = args => renderPage(app.html, { assetVersion, origin: catalog.origin, ...args });
    const homeDescription = catalog.playbook?.hero?.subtitleZh
      || 'OpenBitFun 实用使用指南：涵盖功能与设置的上手步骤、常见场景与智能体协作指令。';
    await writeFile(path.join(output, 'index.html'), page({
      title: 'OpenBitFun 使用指南 · Playbook — 功能目录、上手步骤与设置参考',
      heading: 'OpenBitFun Playbook',
      description: homeDescription,
      url: catalog.origin + '/',
      pageData: { kind: 'index', digest: catalog.digest },
    }));

    for (const capability of catalog.capabilities) {
      const directory = path.join(output, 'capabilities', capability.id);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'index.html'), page({
        title: capability.titleZh + ' / ' + capability.titleEn + ' — OpenBitFun Playbook',
        heading: capability.titleZh + ' · ' + capability.titleEn,
        description: capability.summaryZh + ' ' + capability.summaryEn,
        url: capability.docsUrl,
        pageData: { kind: 'capability', capabilityId: capability.id, digest: catalog.digest },
      }));
    }

    const sitemap = [catalog.origin + '/', ...catalog.capabilities.map(entry => entry.docsUrl)]
      .map(url => '  <url><loc>' + escapeHtml(url) + '</loc></url>').join('\n');
    await writeFile(path.join(output, 'sitemap.xml'), '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + sitemap + '\n</urlset>\n');
    await writeFile(path.join(output, 'robots.txt'), 'User-agent: *\nAllow: /\nSitemap: ' + catalog.origin + '/sitemap.xml\n');
    await publish(output, temporary);
    published = true;
    process.stdout.write('Built OpenBitFun Playbook ' + assetVersion + ' with ' + catalog.capabilities.length + ' guides.\n');
  } finally {
    if (published || !existsSync(path.join(temporary, 'previous'))) {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}

await main();
