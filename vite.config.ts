import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Fixed asset names keep static app ConfigMap mounts stable.
export default defineConfig({
  plugins: [react()],
  resolve: { tsconfigPaths: true },
  build: {
    assetsInlineLimit: () => true,
    chunkSizeWarningLimit: 900,
    emptyOutDir: true,
    license: { fileName: "third-party-licences.txt" },
    outDir: "../dist",
    rolldownOptions: { output: { assetFileNames: "app[extname]", entryFileNames: "app.js" } },
  },
});
