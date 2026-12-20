// Registers document renderer assets and UI artwork for the native desktop app
// (`src/nsh-ui/src/documentRenderers.ts`).
//
// Text renderer scripts/stylesheets (`obf-vendor://...`) are served on demand
// from the desktop app's single `Resources/nsh-web` bundle through the
// `ControllerLocal` `read_bundled_renderer_asset` command so `desktop-nsh` does
// not ship a duplicate copy of ~18 MiB of JS/CSS vendor files alongside
// `nsh-web`. Only compact bitmap artwork rendered by native `<Image>` widgets
// is synced into `src/apps/desktop-nsh/assets/vendor` by
// `scripts/sync-nsh-vendor-assets.mjs`.
import { setRendererAssets } from "../../../nsh-ui/src/documentRenderers";
import routingStrategies from "../assets/model-pools/routing-strategies-v1.webp";
import codingShowcase from "../assets/vendor/space-showcases/coding-footprint.webp";
import divinationShowcase from "../assets/vendor/space-showcases/daily-divination.webp";
import gomokuShowcase from "../assets/vendor/space-showcases/gomoku.webp";
import pptShowcase from "../assets/vendor/space-showcases/ppt-live.webp";
import regexShowcase from "../assets/vendor/space-showcases/regex-playground.webp";
import defaultAppearancePreview from "../assets/vendor/appearance/default-preview.webp";
import { poolStrategyArtwork } from "../../../nsh-ui/src/poolStrategyArtwork";

const bundledVendor = (path: string) => `obf-vendor://assets/vendor/${path}`;

setRendererAssets({
  mermaidScript: bundledVendor("mermaid-11.17.2/mermaid.min.js"),
  katexScript: bundledVendor("katex-0.16.11/katex.min.js"),
  katexStyle: bundledVendor("katex-0.16.11/katex.css"),
  echartsScript: bundledVendor("echarts-6.0.0/echarts.min.js"),
  whiteboardScript: bundledVendor("session-whiteboard.js"),
  pdfScript: bundledVendor("pdf-reader.js"),
  figureScript: bundledVendor("figure-renderer.js"),
  figureImageLoader: bundledVendor("figure-image-loader.js"),
  figureAtlas: {
    stylesheet: bundledVendor("figure-atlas/regional-map.css"),
    notices: bundledVendor("figure-atlas/NOTICES.txt"),
  },
  defaultAppearancePreview,
  spaceShowcases: {
    "builtin-coding-selfie": codingShowcase,
    "builtin-daily-divination": divinationShowcase,
    "builtin-gomoku": gomokuShowcase,
    "builtin-ppt-live": pptShowcase,
    "builtin-regex-playground": regexShowcase,
  },
});
poolStrategyArtwork.set(routingStrategies);
