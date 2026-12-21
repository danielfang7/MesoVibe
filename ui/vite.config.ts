import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";

const page = (name: string) => fileURLToPath(new URL(name, import.meta.url));

/** MesoVibe's version, as the app has it: the workspace's in Cargo.toml. */
function version(): string {
  const cargo = readFileSync(new URL("../Cargo.toml", import.meta.url), "utf8");
  const found = /^\[workspace\.package\][^[]*?^version = "([^"]+)"/m.exec(cargo);
  if (found === null) throw new Error("No version in Cargo.toml's [workspace.package]");
  return found[1]!;
}

/** Where the browser version lives on the website: mesovibe.com/web/. */
const WEB_BASE = "/web/";

// The panel takes the SDK from source, so it builds and runs (scripts/panel.test.mjs) without the
// SDK's dist. Plugins still bundle against the SDK's build output (plugins/build.mjs).
export default defineConfig(({ mode }) => ({
  // The browser version is served from its own folder on the website (WEB_BASE); the app's pages
  // from the root of its own window.
  base: mode === "web" ? (process.env.MESOVIBE_WEB_BASE ?? WEB_BASE) : "/",
  resolve: {
    alias: {
      "@mesovibe/sdk": fileURLToPath(new URL("../sdk/src/index.ts", import.meta.url)),
    },
  },
  server: { strictPort: true },
  define: { __MESOVIBE_VERSION__: JSON.stringify(version()) },
  worker: { format: "es" as const },
  build:
    mode === "web"
      ? // `--mode web`: the browser version's page alone, into dist-web/, with the engine worker. The
        // app's pages never carry the browser's host, nor this page the app's (ipc.ts, connect).
        {
          outDir: "dist-web",
          emptyOutDir: true,
          rollupOptions: {
            input: { web: page("web.html") },
            // The Tauri library sets up its constants as it loads, which would keep all of it in
            // this page though nothing here calls it.
            treeshake: { moduleSideEffects: (id: string) => !id.includes("@tauri-apps") },
          },
        }
      : // Four pages: the panel, and the mini-HUD, chat overlay and price label the host opens over
        // the game (app/src/dock.rs).
        {
          rollupOptions: {
            input: { panel: page("index.html"), hud: page("hud.html"), chat: page("chat.html"), label: page("label.html") },
          },
        },
}));
