import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { createTokenAuthoringPlugin } from "./vite/token-authoring-plugin.mjs";
import { nativeRuntime } from "./vite/native-runtime.mjs";
import { watchSourcePlugin } from "../../tooling/vite/watch-source.mjs";

const labDirectory = path.dirname(fileURLToPath(import.meta.url));
const designSystemDirectory = path.resolve(labDirectory, "../..");
const nshSourceDirectory = path.join(designSystemDirectory, "packages/nsh-ui/src");
const flowChatPresentationDirectory = path.resolve(designSystemDirectory, "../packages/flow-chat-presentation");
const brandExportsDirectory = path.resolve(designSystemDirectory, "../assets/brand/exports");
const brandWordmarkFile = path.resolve(designSystemDirectory, "../png/openbitfun-wordmark.png");

export default defineConfig({
  publicDir: false,
  plugins: [
    nativeRuntime(labDirectory),
    watchSourcePlugin(nshSourceDirectory),
    watchSourcePlugin(flowChatPresentationDirectory),
    createTokenAuthoringPlugin({ designSystemDirectory }),
  ],
  optimizeDeps: {
    exclude: [
      "@openbitfun/design-tokens",
      "@openbitfun/theme-openbitfun",
      "@openbitfun/nsh-ui/catalog",
    ],
  },
  server: {
    watch: { ignored: ["**/.nsh/**"] },
    fs: {
      allow: [brandExportsDirectory, brandWordmarkFile, designSystemDirectory, flowChatPresentationDirectory],
    },
    host: "127.0.0.1",
    port: 4178,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
