// The web build's renderer files (`documentRenderers.ts`), from this app's own directory.
import { setRendererAssets } from "./documentRenderers";
import mermaidScript from "../assets/vendor/mermaid-11.17.2/mermaid.min.js?url";
import katexScript from "../assets/vendor/katex-0.16.11/katex.min.js?url";
import katexStyle from "../assets/vendor/katex-0.16.11/katex.css?url";
import echartsScript from "../assets/vendor/echarts-6.0.0/echarts.min.js?url";
import browserBootstrap from "../assets/document-renderer.js?url";
import whiteboardScript from "../assets/vendor/session-whiteboard.js?url";
import pdfScript from "../assets/vendor/pdf-reader.js?url";
import figureScript from "../assets/vendor/figure-renderer.js?url";
import figureImageLoader from "../assets/vendor/figure-image-loader.js?url";
import atlasStyle from "../assets/vendor/figure-atlas/regional-map.css?url";
import atlasNotices from "../assets/vendor/figure-atlas/NOTICES.txt?url";
import routingStrategies from "../assets/model-pools/routing-strategies-v1.webp";
import codingShowcase from "../assets/vendor/space-showcases/coding-footprint.webp";
import divinationShowcase from "../assets/vendor/space-showcases/daily-divination.webp";
import gomokuShowcase from "../assets/vendor/space-showcases/gomoku.webp";
import pptShowcase from "../assets/vendor/space-showcases/ppt-live.webp";
import regexShowcase from "../assets/vendor/space-showcases/regex-playground.webp";
import { poolStrategyArtwork } from "./poolStrategyArtwork";

setRendererAssets({
  mermaidScript, katexScript, katexStyle, echartsScript, browserBootstrap, whiteboardScript, pdfScript, figureScript, figureImageLoader,
  figureAtlas: { stylesheet: atlasStyle, notices: atlasNotices },
  spaceShowcases: { "builtin-coding-selfie": codingShowcase, "builtin-daily-divination": divinationShowcase,
    "builtin-gomoku": gomokuShowcase, "builtin-ppt-live": pptShowcase, "builtin-regex-playground": regexShowcase },
});
poolStrategyArtwork.set(routingStrategies);
