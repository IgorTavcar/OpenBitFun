// Bundle the patched Excalidraw SDK, shared Mermaid bridge, and subsetted
// Xiaolai GB2312 font into the single unified whiteboard runtime
// (`src/nsh-ui/assets/vendor/session-whiteboard.js`).
import { build } from 'esbuild';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const xiaolaiGb2312Path = resolve(root, 'assets/Xiaolai-GB2312.woff2');
const XIAOLAI_GB2312_RANGE = 'U+0020-024F,U+2000-206F,U+2190-21FF,U+2500-25FF,U+3000-30FF,U+4E00-9FFF,U+FF00-FFEF';

// Replace the 205 Excalidraw Xiaolai WOFF2 subsets (~12 MiB raw / ~9.1 MiB kept
// base64) with one pre-merged GB2312 subset (`assets/Xiaolai-GB2312.woff2`,
// 1.40 MiB raw covering 6,763 common Simplified Chinese characters + punctuation
// and Kana; rare characters fall back to the OS CJK font). All other compact
// Excalidraw faces remain inline as data URLs for offline CSP & SVG export.
function embeddedFontSource(path) {
  let source = readFileSync(path, 'utf8');
  const xiaolai = new Set(Array.from(source.matchAll(/var (\w+)="\.\/fonts\/Xiaolai\//g), match => match[1]));
  if (xiaolai.size > 0) {
    const xiaolaiUri = 'data:font/woff2;base64,' + readFileSync(xiaolaiGb2312Path).toString('base64');
    let inserted = false;
    source = source.replace(/\{uri:(\w+),descriptors:\{unicodeRange:"([^"]+)"\}\},?/g, (definition, id) => {
      if (!xiaolai.has(id)) return definition;
      if (!inserted) {
        inserted = true;
        return `{uri:${JSON.stringify(xiaolaiUri)},descriptors:{unicodeRange:${JSON.stringify(XIAOLAI_GB2312_RANGE)}}},`;
      }
      return '';
    });
    for (const id of xiaolai) {
      source = source.replace(new RegExp('var ' + id + '="[^"]+";'), '');
    }
  }
  // Embedded font URLs also need to work for SVG export under the offline CSP.
  return source.replace('fetchFont(t){', 'fetchFont(t){if(typeof t==="string" && t.startsWith("data:font/woff2;base64,"))return Promise.resolve(Uint8Array.from(atob(t.split(",")[1]),c=>c.charCodeAt(0)).buffer);')
    .replace(/"(\.\/fonts\/[^"]+\.woff2)"/g, (_, font) =>
      JSON.stringify('data:font/woff2;base64,' + readFileSync(resolve(dirname(path), font)).toString('base64')));
}

// Excalidraw's runtime SVG font subsetter embeds ~1.68 MiB of base64 WASM
// (`woff2.wasm` + `hb-subset.wasm`) that cannot instantiate under our strict
// CSP (no `'wasm-unsafe-eval'`) and already falls back to `toBase64(buffer)`.
// Stubbing those two chunks keeps SVG font embedding intact while dropping the
// dead WASM payloads completely.
const SUBSET_CHUNK_STUB = `
const Commands = { Subset: 'SUBSET' };
const toBase64 = async (buf) => {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return 'data:font/woff2;base64,' + btoa(binary);
};
const subsetToBinary = async (buf) => buf;
const subsetToBase64 = async (buf) => toBase64(buf);
export { Commands as a, subsetToBase64 as b, subsetToBinary as c, toBase64 as d };
`;

function styleInjectorModule(cssText) {
  return `(() => {
    const s = document.createElement('style');
    s.textContent = ${JSON.stringify(cssText)};
    document.head.append(s);
  })();\n`;
}

// The pinned SDK has no prop for the five canvas quick picks. Substitute only
// that tuple so native selection, undo and custom colors all continue to use
// the SDK's canvas action.
const sdkPaperPicks = /\[\w+\.white,"#f8f9fa","#f5faff","#fffce8","#fdf8f6"\]/;
const sessionPaperPicks = ['#ffffff', '#ffdfad', '#bfe8ce', '#bcdcf8', '#29364a'];
let paperPicksApplied = false;
let wasmStubApplied = false;

const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/sessionEntry.ts'],
  bundle: true,
  minify: true,
  write: false,
  legalComments: 'inline',
  format: 'iife',
  outdir: 'out',
  jsx: 'automatic',
  target: ['safari16.4', 'chrome109'],
  conditions: ['production'],
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.url': 'undefined' },
  alias: {
    react: dirname(require.resolve('react/package.json')),
    'react-dom': dirname(require.resolve('react-dom/package.json')),
    '@excalidraw/excalidraw/fonts/Fonts': require.resolve('@excalidraw/excalidraw'),
  },
  loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
  plugins: [{
    name: 'whiteboard-assets',
    setup(plugin) {
      // 0.18.1 ships the Fonts declarations but only exposes the loader inside
      // its bundle. Share the SDK's registry, embedded faces and fallback order.
      plugin.onLoad({ filter: /excalidraw[\\/]dist[\\/]prod[\\/]index\.js$/ }, ({ path }) => {
        const source = readFileSync(path, 'utf8');
        const fonts = source.match(/([\w$]+)\.loadElementsFonts\(/)?.[1];
        if (!fonts) throw new Error('Excalidraw font loader was not found');
        return { contents: source + `\nexport { ${fonts} as Fonts };`, loader: 'js', resolveDir: dirname(path) };
      });

      // Keep the SDK's export dialog and encoders. A native WebView cannot
      // reliably save the detached download links used by browser-fs-access.
      plugin.onResolve({ filter: /^browser-fs-access$/ }, ({ importer }) => {
        if (/[\\/]excalidraw[\\/]dist[\\/]/.test(importer)) {
          return { path: resolve(root, 'src/sessionFileAccess.ts') };
        }
      });

      // Reuse the shared vendor `mermaid.min.js` loaded on `globalThis.mermaid`
      // instead of duplicating ~3.15 MiB of Mermaid/Cytoscape/KaTeX inside the whiteboard.
      plugin.onResolve({ filter: /^mermaid$/ }, () => ({
        path: 'mermaid',
        namespace: 'shared-mermaid',
      }));
      plugin.onLoad({ filter: /.*/, namespace: 'shared-mermaid' }, () => ({
        contents: `export default globalThis.mermaid;\n`,
        loader: 'js',
      }));

      plugin.onLoad({ filter: /[\\/]src[\\/]SessionBoard\.css$/ }, ({ path }) => ({
        contents: styleInjectorModule(readFileSync(path, 'utf8')),
        loader: 'js',
      }));

      // Reuse the SDK's dark UI styles, including portalled dialogs, independently
      // of the scene theme used by its canvas, text editor and image renderer.
      plugin.onLoad({ filter: /excalidraw[\\/]dist[\\/]prod[\\/]index\.css$/ }, ({ path }) => ({
        contents: readFileSync(path, 'utf8').replaceAll(
          '.excalidraw.theme--dark',
          '.excalidraw:is(.theme--dark, [data-whiteboard-chrome="dark"] *)',
        ),
        loader: 'css',
        resolveDir: dirname(path),
      }));

      plugin.onLoad({ filter: /excalidraw[\\/]dist[\\/]prod[\\/]chunk-[^\\/]*\.js$/ }, ({ path }) => {
        const raw = readFileSync(path, 'utf8');
        if (
          raw.includes('hb_subset_input_create_or_fail') &&
          /export\{[^}]+as a,[^}]+as b,[^}]+as c,[^}]+as d\}/.test(raw)
        ) {
          wasmStubApplied = true;
          return { contents: SUBSET_CHUNK_STUB, loader: 'js', resolveDir: dirname(path) };
        }
        let contents = embeddedFontSource(path);
        if (sdkPaperPicks.test(contents)) {
          contents = contents.replace(sdkPaperPicks, JSON.stringify(sessionPaperPicks));
          paperPicksApplied = true;
        }
        return { contents, loader: 'js', resolveDir: dirname(path) };
      });
    },
  }],
});

if (!paperPicksApplied) throw new Error('Excalidraw canvas background presets were not found');
if (!wasmStubApplied) throw new Error('Excalidraw WASM font-subsetter chunk was not found');
const js = result.outputFiles.find(f => f.path.endsWith('.js')).text;
const css = result.outputFiles.find(f => f.path.endsWith('.css')).text;
const dir = resolve(root, '../../src/nsh-ui/assets/vendor');
const target = resolve(dir, 'session-whiteboard.js');
const content =
  '(()=>{const style=document.createElement("style");style.textContent=' +
  JSON.stringify(css) +
  ';document.head.append(style);})();\n' +
  js;

if (!existsSync(target) || readFileSync(target, 'utf8') !== content) {
  if (process.argv.includes('--check')) process.exit(3);
  mkdirSync(dir, { recursive: true });
  writeFileSync(target, content);
}
