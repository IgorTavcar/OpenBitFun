import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { canonicalizeIcns } from './icns-container.mjs';

const GENERATED_ICNS_FILES = [
  'src/apps/desktop/icons/openbitfun-app-icon.icns',
];

test('HarmonyOS launcher layers mask the corners and keep the mark at brand proportions', async t => {
  const media = mkdtempSync(path.join(tmpdir(), 'openbitfun-icon-'));
  t.after(() => rmSync(media, { recursive: true, force: true }));
  const master = 'design-system/packages/ui/src/brand/assets/openbitfun-app-mark.png';
  execFileSync(process.execPath, ['scripts/harmonyos-icon.mjs', master, media], { windowsHide: true });
  const layers = JSON.parse(readFileSync(path.join(media, 'layered_icon.json')))['layered-image'];
  for (const role of ['background', 'foreground']) {
    assert.match(layers[role], /^\$media:\w+$/);
    const png = sharp(path.join(media, layers[role].slice('$media:'.length) + '.png'));
    const { width, height } = await png.metadata();
    assert.deepEqual([width, height], [1024, 1024]);
    if (role === 'background') {
      // The launcher draws its own rounded mask, so the tile stays full bleed.
      assert.equal((await png.stats()).isOpaque, true);
    } else {
      assert.equal((await png.stats()).isOpaque, false);
      // The mark keeps the master's silhouette: scaled, centred and never
      // stretched to the canvas, which would flatten it against the corners.
      const { info } = await png.trim({ threshold: 0 }).raw().toBuffer({ resolveWithObject: true });
      const source = await sharp(master).metadata();
      const { info: mastered } = await sharp(master)
        .trim({ threshold: 0 }).png().toBuffer({ resolveWithObject: true });
      const scale = 1024 / source.width;
      assert.ok(Math.abs(info.width - mastered.width * scale) <= 2, `width ${info.width}`);
      assert.ok(Math.abs(info.height - mastered.height * scale) <= 2, `height ${info.height}`);
      assert.ok(info.width < 1024 && info.height < 1024);
    }
  }
});

test('design-system brand masters and packaged icons agree with native projections', () => {
  const componentAssets = 'design-system/packages/ui/src/brand/assets';
  for (const master of ['openbitfun-mark.svg', 'openbitfun-app-mark.png']) {
    assert.deepEqual(readFileSync(`${componentAssets}/${master}`), readFileSync(`assets/brand/source/${master}`));
  }
  for (const size of [16, 32, 128, 256, 512]) {
    const name = `openbitfun-app-icon-${size}.png`;
    assert.deepEqual(readFileSync(`${componentAssets}/${name}`), readFileSync(`assets/brand/exports/${name}`));
  }
});

function createChunk(type, payload) {
  const chunk = Buffer.alloc(8 + payload.length);
  chunk.write(type, 0, 4, 'ascii');
  chunk.writeUInt32BE(chunk.length, 4);
  payload.copy(chunk, 8);
  return chunk;
}

function createIcns(chunks) {
  const length = 8 + chunks.reduce((total, chunk) => total + chunk.length, 0);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 4, 'ascii');
  header.writeUInt32BE(length, 4);
  return Buffer.concat([header, ...chunks], length);
}

test('ICNS canonicalization is independent of Tauri chunk order', () => {
  const chunks = [
    createChunk('ic10', Buffer.from('large')),
    createChunk('ic07', Buffer.from('small')),
    createChunk('s8mk', Buffer.from('mask')),
  ];
  const forward = canonicalizeIcns(createIcns(chunks));
  const reverse = canonicalizeIcns(createIcns([...chunks].reverse()));

  assert.deepEqual(forward, reverse);
  assert.deepEqual(canonicalizeIcns(forward), forward);
});

test('generated macOS icons use the canonical ICNS layout', () => {
  const [desktop] = GENERATED_ICNS_FILES.map(filePath => readFileSync(filePath));

  assert.ok(desktop.equals(canonicalizeIcns(desktop)), 'desktop ICNS is not canonical');
  assert.deepEqual(desktop, readFileSync('assets/brand/exports/openbitfun-app-icon.icns'));
});

test('macOS ICNS PNG representations preserve a visible body and transparent Dock margins', async () => {
  const icns = readFileSync(GENERATED_ICNS_FILES[0]);
  let checked = 0;
  for (let offset = 8; offset < icns.length;) {
    const length = icns.readUInt32BE(offset + 4);
    const payload = icns.subarray(offset + 8, offset + length);
    offset += length;
    if (!payload.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) continue;
    const { data, info } = await sharp(payload).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const size = info.width;
    assert.equal(info.height, size);
    // Catch both full-bleed and double-padded exports without baking a drawing
    // constant into the test. The native decoder test also covers 16 px ARGB.
    const middle = Math.floor(size / 2);
    let first = -1;
    let last = -1;
    for (let x = 0; x < size; x++) {
      if (data[(middle * size + x) * 4 + 3] >= 128) {
        if (first < 0) first = x;
        last = x;
      }
      assert.equal(data[x * 4 + 3], 0, 'top edge');
      assert.equal(data[((size - 1) * size + x) * 4 + 3], 0, 'bottom edge');
    }
    assert.ok(first >= size * 0.07 && first <= size * 0.14, `visible body: ${size}, ${first}`);
    assert.ok(Math.abs(first - (size - 1 - last)) <= 1, 'centered body');
    checked++;
  }
  assert.equal(checked, 8);
});

test('desktop retains independent Windows/Linux icons alongside the macOS fallback', () => {
  // The native desktop packages copy these files directly (scripts/package-desktop-nsh-*.mjs).
  assert.deepEqual(
    readFileSync('src/apps/desktop/icons/openbitfun-app-icon.png'),
    readFileSync('assets/brand/exports/openbitfun-app-icon-1024.png'),
  );
  for (const size of [16, 32, 48, 64, 96, 128, 256, 512]) {
    assert.deepEqual(readFileSync(`src/apps/desktop/icons/hicolor/${size}x${size}/apps/openbitfun-desktop.png`),
      readFileSync(`assets/brand/exports/openbitfun-app-icon-${size}.png`));
  }
});

test('application icons preserve the submitted artwork independently from the startup Logo', async () => {
  const applicationMark = readFileSync('assets/brand/source/openbitfun-app-mark.png');
  const startupMark = readFileSync('assets/brand/source/openbitfun-mark-light.png');
  const generatedIcon = readFileSync('assets/brand/exports/openbitfun-app-icon-512.png');

  assert.equal(
    createHash('sha256').update(applicationMark).digest('hex'),
    '6cda0b01d037ef552690d210a1e5adfa807a806d685a49f46d110b1e3765b5a0',
  );
  assert.equal(
    createHash('sha256').update(generatedIcon).digest('hex'),
    'df460c4a43d9a68e15bee7b23b0bb68f7b9e70c26c68158ef82e2d4fd9e6288f',
  );
  assert.notDeepEqual(applicationMark, startupMark);

  const metadata = await sharp(applicationMark).metadata();
  assert.equal(metadata.width, 512);
  assert.equal(metadata.height, 512);
  assert.equal(metadata.hasAlpha, true);
});

test('brand exports provide decodable transparent PNGs at every advertised size', async () => {
  const sizes = [16, 24, 32, 48, 64, 96, 128, 192, 256, 512, 1024, 2048];
  for (const size of sizes) {
    for (const treatment of ['mark-dark', 'mark-light', 'app-icon']) {
      const image = sharp(`assets/brand/exports/openbitfun-${treatment}-${size}.png`);
      const metadata = await image.metadata();
      assert.equal(metadata.width, size);
      assert.equal(metadata.height, size);
      assert.equal(metadata.hasAlpha, true);
      const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
      // Tiny rounded-square icons can have partial edge coverage in the corner.
      assert.ok(data[info.channels - 1] <= 16, 'corner must remain transparent apart from antialiasing');
    }
  }
  assert.deepEqual(
    readFileSync('assets/brand/exports/openbitfun-mark.svg'),
    readFileSync('assets/brand/source/openbitfun-mark.svg'),
  );
});

test('Windows ICO frames contain the size-specific app PNGs', async () => {
  const ico = readFileSync('src/apps/desktop/icons/openbitfun-app-icon.ico');
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const sizes = [];
  for (let index = 0; index < ico.readUInt16LE(4); index++) {
    const entry = 6 + index * 16;
    const size = ico[entry] || 256;
    const length = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert.ok(offset + length <= ico.length);
    const frame = ico.subarray(offset, offset + length);
    assert.deepEqual(frame, readFileSync(`assets/brand/exports/openbitfun-app-icon-${size}.png`));
    const metadata = await sharp(frame).metadata();
    assert.equal(metadata.width, size);
    assert.equal(metadata.height, size);
    sizes.push(size);
  }
  assert.deepEqual(sizes.sort((a, b) => a - b), [16, 24, 32, 48, 64, 256]);
});

test('small icons retain a bright rim around the entire silhouette', async () => {
  for (const size of [16, 24, 32, 48, 64]) {
    const { data, info } = await sharp(`assets/brand/exports/openbitfun-app-icon-${size}.png`)
      .raw().toBuffer({ resolveWithObject: true });
    const sectors = Array(12).fill(0);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (x + 0.5) / size - 0.5;
        const dy = (y + 0.5) / size - 0.5;
        const radius = Math.hypot(dx, dy);
        if (radius < 0.32 || radius > 0.44) continue;
        const sector = Math.floor((Math.atan2(dy, dx) + Math.PI) * 12 / (2 * Math.PI)) % 12;
        sectors[sector] = Math.max(sectors[sector], data[(y * size + x) * info.channels]);
      }
    }
    assert.ok(sectors.every(value => value >= 200), `${size}px rim has a dim sector: ${sectors}`);
  }
});

test('the native desktop tray uses the bundled template mark', () => {
  // The NSH shell owns the tray (`nsh/desktop` Tray); the runner passes the mark in.
  const transport = readFileSync('src/apps/desktop-nsh/src/nativeTransport.ts', 'utf8');
  assert.match(transport, /import trayMark from "\.\.\/assets\/tray-mark\.svg";/);
  assert.match(transport, /trayIcon: trayMark/);
  const shell = readFileSync('src/nsh-ui/src/nshDesktopShell.ts', 'utf8');
  assert.match(shell, /Tray\.set\(\{\s*icon: deps\.trayIcon/);
  assert.doesNotMatch(transport, /openbitfun-tray-template/);
});

test('browser entry points reference generated application favicons', () => {
  for (const [htmlPath, assetDir] of [
    ['src/apps/relay-server/static/index.html', 'src/apps/relay-server/static/brand'],
  ]) {
    const html = readFileSync(htmlPath, 'utf8');
    for (const size of [16, 32]) {
      assert.ok(html.includes(`sizes="${size}x${size}"`));
      const name = `openbitfun-app-icon-${size}.png`;
      assert.ok(html.includes(name));
      assert.deepEqual(readFileSync(`${assetDir}/${name}`), readFileSync(`assets/brand/exports/${name}`));
    }
  }
});

test('ICNS canonicalization rejects malformed containers', () => {
  assert.throws(
    () => canonicalizeIcns(Buffer.from('not-an-icns')),
    /Invalid ICNS header/,
  );

  const truncated = createIcns([createChunk('ic07', Buffer.from('small'))]).subarray(0, -1);
  assert.throws(() => canonicalizeIcns(truncated), /Invalid ICNS length/);
});

test('verification email reuses the current mark and the OpenBitFun reference palette', () => {
  const emailMark = readFileSync('src/miniapp-market-web/public/assets/openbitfun-email-app-icon.png');
  assert.deepEqual(emailMark, readFileSync('src/apps/relay-server/static/brand/openbitfun-app-icon.png'));
  assert.deepEqual(emailMark, readFileSync('src/crates/services/miniapp-market-service/src/email/app-icon.png'));
  const html = readFileSync('src/crates/services/miniapp-market-service/src/email/sign-in.html', 'utf8');
  const tokens = JSON.parse(readFileSync('design-system/packages/theme-openbitfun/src/reference.tokens.json', 'utf8'));
  const palette = new Set([...Object.values(tokens.ref.color.neutral), ...Object.values(tokens.ref.color.cyan)]
    .map(token => token?.$value).filter(Boolean));
  for (const [color] of html.matchAll(/#[0-9a-f]{6}\b/g)) assert.ok(palette.has(color), `Email color ${color} must come from the existing neutral/cyan palette`);
  assert.match(html, /src="cid:openbitfun-app-icon"/);
  assert.doesNotMatch(html, /<script|<form|data:image|\?[^\s]*\{\{code\}\}/i);
});
