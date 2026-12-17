import { defineConfig } from "vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApiHandler } from "./server/api.js";
import { detectInstance, detectJava } from "./server/config.js";

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));

// OW_CONFIG lets the tests drive a throwaway instance without touching yours.
const CONFIG_PATH = process.env.OW_CONFIG
  ? path.resolve(process.env.OW_CONFIG)
  : path.join(APP_DIR, "launcher.config.json");

/**
 * The dev server is only the outer shell: all API logic lives in server/api.js so
 * that the packaged .exe runs exactly the same code. See scripts/build-exe.mjs.
 */
function localApi() {
  return {
    name: "otherworld-local-api",
    configureServer(server) {
      server.middlewares.use(
        createApiHandler({
          appDir: APP_DIR,
        readConfig: () => {
          try {
            const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
            // The committed config ships portable, i.e. with the paths left empty;
            // detect them the way the packaged app does so the repo runs as-is.
            if (!cfg.instancePath || !fs.existsSync(cfg.instancePath)) {
              cfg.instancePath = detectInstance(cfg.instanceName ?? "") ?? "";
            }
            if (!cfg.javaPath || !fs.existsSync(cfg.javaPath)) {
              cfg.javaPath = detectJava();
            }
            return cfg;
          } catch {
            return null;
          }
        },
        }),
      );
    },
  };
}

export default defineConfig({
  root: APP_DIR,
  server: {
    port: 5178,
    strictPort: true,
    open: false,
    // Only src/, public/ and index.html need watching. Packaged outputs (assets, SEA
    // build, Electron release, any future out dir) and every binary artefact sit
    // outside that: a watcher holding one while another program writes it throws
    // EBUSY and takes the whole dev server down.
    watch: {
      ignored: [
        "**/node_modules/**",
        "**/.git/**",
        "**/assets/**",
        "**/dist/**",
        "**/build/**",
        "**/release/**",
        "**/out/**",
        "**/coverage/**",
        "**/*.{exe,dll,pak,pdb,asar,node,blob,bin}",
      ],
    },
  },
  build: { outDir: "dist", emptyOutDir: true },
  plugins: [localApi()],
});
