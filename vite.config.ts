import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type Rolldown } from "vite";

function packaging(): Plugin {
  return {
    name: "minilab-packaging",
    apply: "build",
    generateBundle: {
      // Runs after Vite's licence plugin has emitted its file.
      order: "post",
      async handler(_options, bundle) {
        const licences = bundle["third-party-licences.txt"] as Rolldown.OutputAsset;
        licences.source += `\n## MantineHub shadcn theme (ui/vendor/mantinehub)\n\n${await readFile("ui/vendor/mantinehub/LICENSE", "utf8")}`;
      },
    },
  };
}

// Build one app with `vite build --config vite.config.ts apps/<name>/web`. Fixed file names keep
// each app's ConfigMap file lists stable, and fonts are inlined so the build is four files.
export default defineConfig({
  plugins: [react(), packaging()],
  resolve: { alias: { "@ui": resolve("ui") } },
  build: {
    assetsInlineLimit: () => true,
    chunkSizeWarningLimit: 900,
    emptyOutDir: true,
    license: { fileName: "third-party-licences.txt" },
    outDir: "../dist",
    rolldownOptions: { output: { assetFileNames: "app[extname]", entryFileNames: "app.js" } },
  },
});
