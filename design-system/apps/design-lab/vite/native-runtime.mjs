import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { packageNshWebSurface } from "../../../../scripts/package-nsh-web-surface.mjs";
import { labBrandDirectory, stageNativeArtwork } from "./native-artwork.mjs";
import { writeNativeAsset } from "./native-asset.mjs";

const mount = "nsh-lab/";
const mimeTypes = new Map(Object.entries({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
}));

const brandMarkPath = lab => path.resolve(lab, "../../packages/ui/src/brand/assets/openbitfun-app-mark.png");

export async function stageNativeLabAssets(lab) {
  const output = path.join(lab, "native", ".nsh");
  await mkdir(output, { recursive: true });
  await Promise.all([
    readFile(brandMarkPath(lab)).then(image => writeNativeAsset(path.join(output, "lab-mark.png"), image)),
    stageNativeArtwork(lab, output),
  ]);
}

async function packageNativeLab(lab) {
  const native = path.join(lab, "native");
  await stageNativeLabAssets(lab);
  const temporary = await mkdtemp(path.join(tmpdir(), "openbitfun-design-lab-"));
  try {
    const { files } = await packageNshWebSurface(native, path.join(temporary, "package"), lab);
    const entries = await readdir(files, { recursive: true, withFileTypes: true });
    const assets = await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
      const absolute = path.join(entry.parentPath, entry.name);
      const name = path.relative(files, absolute).split(path.sep).join("/");
      return [name, await readFile(absolute)];
    }));
    return new Map(assets);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export function nativeRuntime(lab) {
  const native = path.join(lab, "native") + path.sep;
  const nativeOutput = path.join(native, ".nsh") + path.sep;
  const library = path.resolve(lab, "../../packages/nsh-ui/src") + path.sep;
  const specimens = path.resolve(lab, "../../packages/nsh-ui/preview") + path.sep;
  const brand = labBrandDirectory(lab) + path.sep;
  const data = ["brandCatalog.ts", "colorReference.ts", "documentation.ts", "foundationChapters.ts", "labRouting.ts", "nativeComponentNames.ts",
    "nativeLabContract.ts", "i18n/core.mjs", "i18n/componentMetadata.ts", "token-editor/catalog.ts", "token-editor/model.ts", "token-editor/workbenchCatalog.ts",
    "preview/flowChatMockScenarios.ts", "preview/flowChatMockToolsData.ts", "preview/semanticToolExample.ts"].map(
    file => path.join(lab, "src", file),
  );
  const themeOutput = path.resolve(lab, "../../packages/theme-openbitfun/dist") + path.sep;
  return {
    name: "design-lab-nsh-runtime",
    async generateBundle() {
      for (const [name, source] of await packageNativeLab(lab)) {
        this.emitFile({ type: "asset", fileName: mount + name, source });
      }
    },
    configureServer(server) {
      server.watcher.add([library, specimens, brand, themeOutput]);
      let current;
      let previous;
      let building;
      let dirty = false;
      let opened = false;
      const prefix = server.config.base + mount;

      function build() {
        building ??= (async () => {
          do {
            dirty = false;
            const assets = await packageNativeLab(lab);
            previous = current;
            current = assets;
          } while (dirty);
          return current;
        })().finally(() => { building = undefined; });
        return building;
      }

      server.middlewares.use(async (request, response, next) => {
        const pathname = new URL(request.url, "http://localhost").pathname;
        if (!pathname.startsWith(prefix)) return next();
        opened = true;
        try {
          const name = decodeURIComponent(pathname.slice(prefix.length));
          const assets = current ?? await build();
          const file = assets.get(name) ?? previous?.get(name);
          if (!file) {
            response.writeHead(404).end();
            return;
          }
          response.setHeader("Content-Type", mimeTypes.get(path.extname(name)) ?? "application/octet-stream");
          response.setHeader("Cache-Control", "no-cache");
          response.end(request.method === "HEAD" ? undefined : file);
        } catch (error) {
          server.config.logger.error(String(error));
          response.writeHead(500).end("Could not build the Design Lab NSH runtime");
        }
      });

      function changed(event, file) {
        if (!opened || (event !== "add" && event !== "change" && event !== "unlink")) return;
        const resolved = path.normalize(file);
        if (!resolved.startsWith(library) && !resolved.startsWith(specimens) && !data.includes(resolved) && !resolved.startsWith(brand) && !resolved.startsWith(themeOutput)
          && (!resolved.startsWith(native) || resolved.startsWith(nativeOutput))) return;
        dirty = true;
        if (building) return;
        void build().then(() => {
          server.ws.send({ type: "full-reload" });
        }, error => server.config.logger.error(String(error)));
      }
      server.watcher.on("all", changed);
      server.watcher.once("close", () => server.watcher.off("all", changed));
    },
  };
}
