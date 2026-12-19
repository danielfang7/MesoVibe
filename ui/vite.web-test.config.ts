import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";

// Builds only the browser test page (web-test.html) into dist-web-test/, for the copy CI publishes
// to GitHub Pages: screen sharing needs HTTPS or localhost, so a hosted copy is what lets any
// computer and browser open the page without Rust or Node. The app's build (vite.config.ts) never
// includes the page. Paths are relative because Pages serves it from the repository's subfolder.
export default defineConfig({
  base: "./",
  publicDir: false,
  build: {
    outDir: "dist-web-test",
    emptyOutDir: true,
    rollupOptions: { input: { "web-test": fileURLToPath(new URL("web-test.html", import.meta.url)) } },
  },
  worker: { format: "es" },
});
