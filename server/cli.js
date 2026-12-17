/**
 * Entry point of the packaged launcher (.exe).
 *
 * Serves the built UI from memory, mounts the same API as the dev server
 * (server/api.js) and opens the default browser. No external files required:
 * the UI, the addon version and the changelog are embedded at build time.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createApiHandler } from "./api.js";
import { detectJava } from "./config.js";
import { ASSETS, EMBEDDED_CONFIG, EMBEDDED_ADDON, EMBEDDED_CHANGELOG } from "./embedded.generated.js";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const NO_OPEN = flag("--no-open");
const CONFIG_OVERRIDE = value("--config");

const EXE_DIR = path.dirname(process.execPath);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".ico": "image/x-icon",
};

const files = new Map(Object.entries(ASSETS).map(([p, b64]) => [p, Buffer.from(b64, "base64")]));

/**
 * Embedded addon.json + CHANGELOG.md, materialised so /api/local can read them.
 * Written under LOCALAPPDATA: os.tmpdir() is not reliably writable (it can be a
 * locked-down path), and a launcher must not die over a changelog.
 */
function materialiseDocs() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const dir = path.join(base, "OtherworldLauncher");

  try {
    fs.mkdirSync(dir, { recursive: true });
    const addonPath = path.join(dir, "addon.json");
    fs.writeFileSync(addonPath, JSON.stringify(EMBEDDED_ADDON, null, 2), "utf8");
    const changelogPath = path.join(dir, "CHANGELOG.md");
    fs.writeFileSync(changelogPath, EMBEDDED_CHANGELOG, "utf8");
    return { addonPath, changelogPath };
  } catch (error) {
    console.warn(`could not write support files: ${error.message}`);
    return { addonPath: "", changelogPath: "" };
  }
}
/** CurseForge puts instances in a few known places; take the best-looking one. */
function detectInstance() {
  const home = os.homedir();
  const roots = [
    path.join(home, "curseforge", "minecraft", "Instances"),
    path.join(home, "Documents", "curseforge", "minecraft", "Instances"),
    path.join(process.env.APPDATA ?? "", "..", "curseforge", "minecraft", "Instances"),
  ];

  const candidates = [];
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(root, entry.name);
      const marker = path.join(full, "minecraftinstance.json");
      const mods = path.join(full, "mods");
      if (!fs.existsSync(mods)) continue;
      let mtime = 0;
      try {
        mtime = fs.statSync(marker).mtimeMs;
      } catch {
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch {
          mtime = 0;
        }
      }
      candidates.push({ path: full, name: entry.name, mtime, hasMarker: fs.existsSync(marker) });
    }
  }

  if (!candidates.length) return null;

  const named = candidates.find((c) => /otherworld/i.test(c.name));
  if (named) return named.path;

  candidates.sort((a, b) => Number(b.hasMarker) - Number(a.hasMarker) || b.mtime - a.mtime);
  return candidates[0].path;
}

function buildConfig() {
  const docs = materialiseDocs();

  const base = {
    ...EMBEDDED_CONFIG,
    addonJsonPath: docs.addonPath,
    changelogPath: docs.changelogPath,
    overlaySourcePath: "",
  };

  // A config next to the .exe wins; it is the escape hatch for odd setups.
  const sidecar = CONFIG_OVERRIDE ?? path.join(EXE_DIR, "launcher.config.json");
  let fromFile = {};
  try {
    fromFile = JSON.parse(fs.readFileSync(sidecar, "utf8"));
  } catch {
    fromFile = {};
  }

  const merged = { ...base, ...fromFile };

  if (!merged.instancePath || !fs.existsSync(merged.instancePath)) {
    const detected = detectInstance();
    if (detected) merged.instancePath = detected;
  }
  if (!merged.javaPath || !fs.existsSync(merged.javaPath)) {
    merged.javaPath = detectJava();
  }

  return merged;
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      execFile("cmd", ["/c", "start", "", url], { windowsHide: true });
    } else if (process.platform === "darwin") {
      execFile("open", [url]);
    } else {
      execFile("xdg-open", [url]);
    }
  } catch {
    /* the URL is printed anyway */
  }
}

function serve(config) {
  const appDir = EXE_DIR;
  const api = createApiHandler({ appDir, readConfig: () => config });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname.startsWith("/api/")) {
      return api(req, res, () => {
        res.statusCode = 404;
        res.end("not found");
      });
    }

    let rel = decodeURIComponent(url.pathname);
    if (rel === "/" || rel === "") rel = "/index.html";

    const body = files.get(rel) ?? (rel.startsWith("/assets/") ? undefined : files.get("/index.html"));
    if (!body) {
      res.statusCode = 404;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      return res.end("not found");
    }

    res.setHeader("content-type", MIME[path.extname(rel)] ?? "application/octet-stream");
    if (rel.startsWith("/assets/")) res.setHeader("cache-control", "public, max-age=31536000, immutable");
    res.end(body);
  });

  const wanted = Number(value("--port") ?? 5178);
  const listen = (port, attemptsLeft) => {
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE" && attemptsLeft > 0) listen(0, attemptsLeft - 1);
      else {
        console.error("cannot start launcher:", error.message);
        process.exit(1);
      }
    });
    server.listen(port, "127.0.0.1", () => {
      const actual = server.address().port;
      const url = `http://127.0.0.1:${actual}/`;
      console.log(`Otherworld Launcher running at ${url}`);
      if (config.instancePath) console.log(`  instance: ${config.instancePath}`);
      else console.log("  instance: not found - set instancePath in launcher.config.json next to the exe");
      if (!config.javaPath) console.log("  java: not found - a Java 17+ runtime is downloaded on first use, or set javaPath next to the exe");
      if (!NO_OPEN) openBrowser(url);
    });
  };

  listen(wanted, 3);
}

serve(buildConfig());
