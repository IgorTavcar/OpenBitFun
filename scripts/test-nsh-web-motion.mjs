// Exercise the shipped runtime, including its injected CSS and environment signal.
import assert from 'node:assert/strict';
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { launchChrome } from './headless-chrome-cdp.mjs';

const bundle = resolve(process.argv[2] ?? join(import.meta.dirname, '../target/desktop-nsh/web/OpenBitFun'));
assert.ok(statSync(join(bundle, 'index.html')).isFile(), 'Build the web bundle with pnpm run desktop-nsh:web');
const mime = { '.html': 'text/html', '.js': 'application/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.json': 'application/json' };
const server = createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const file = resolve(bundle, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!file.startsWith(bundle + sep) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader('Content-Type', mime[extname(file)] ?? 'application/octet-stream');
  createReadStream(file).pipe(res);
});

function readMotion() {
  const durations = Array.from(document.querySelectorAll('.nsh-v'), node => getComputedStyle(node).transitionDuration);
  return {
    durations: [...new Set(durations.filter(value => parseFloat(value) > 0))].sort(),
    reducedClass: !!document.querySelector('.nsh-reduce'),
    mounted: durations.length > 0,
  };
}

const browser = await launchChrome();
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const page = await browser.newPage();
  const setMotion = value => page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  async function verify(value, phase) {
    const reduced = value === 'reduce';
    const deadline = Date.now() + 15_000;
    let snapshot;
    do {
      snapshot = await page.evaluate(readMotion);
      if (snapshot.mounted && snapshot.reducedClass === reduced && Boolean(snapshot.durations.length) !== reduced) return;
      await setTimeout(50);
    } while (Date.now() < deadline);
    assert.fail(`Expected ${value} at ${phase}, got ${JSON.stringify(snapshot)}`);
  }
  for (const initial of ['no-preference', 'reduce']) {
    await setMotion(initial);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await verify(initial, 'startup');
    const next = initial === 'reduce' ? 'no-preference' : 'reduce';
    await setMotion(next);
    await verify(next, 'live change');
  }
  console.log('NSH follows the browser motion preference at startup and after live changes.');
} finally {
  server.close();
  await browser.close();
}
