import electron from "electron";

const { app, BrowserWindow, Menu, shell, dialog } = electron;

// Chromium's sandbox crashes at startup (0x80000003) on some Windows setups.
// This is a local UI shell around a loopback server, so disabling it is the
// pragmatic tradeoff; without it the app dies before any window is created.
app.commandLine.appendSwitch("no-sandbox");
app.setAppUserModelId("craft.roll.launcher");
import fs from "node:fs";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApiHandler } from "../server/api.js";
import { resolveConfig } from "../server/config.js";

/**
 * Electron shell: a real window showing the launcher, with the same local API the
 * dev server exposes. No console, no browser chrome.
 *
 * Note: this does NOT avoid SmartScreen. An unsigned build is treated exactly like
 * the SEA exe; only code signing changes that.
 */

const APP_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const execFileP = promisify(execFile);

/**
 * A launcher started from a sandbox / chat preview runs at Low integrity and cannot
 * write to the Minecraft instance or AppData. Detect that instead of failing with an
 * opaque EPERM later.
 */
async function isLowIntegrity() {
  if (process.platform !== "win32") return false;
  try {
    const { stdout } = await execFileP("whoami.exe", ["/groups", "/fo", "csv"], {
      timeout: 5000,
      windowsHide: true,
    });
    return /"S-1-16-(0|4096)"/.test(stdout);
  } catch {
    return false;
  }
}

/** A GUI app has no console, so failures must reach a file or they vanish. */
function logFailure(error) {
  const text = `[${new Date().toISOString()}] ${error?.stack ?? error}\n`;
  for (const dir of [process.env.USERPROFILE, process.env.LOCALAPPDATA, process.env.TEMP]) {
    if (!dir) continue;
    try {
      fs.mkdirSync(path.join(dir, "OtherworldLauncher"), { recursive: true });
      fs.appendFileSync(path.join(dir, "OtherworldLauncher", "launcher-error.log"), text);
      return;
    } catch {
      /* try the next location */
    }
  }
}
const DIST = path.join(APP_ROOT, "dist");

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

function loadBuildMeta() {
  try {
    const raw = fs.readFileSync(path.join(APP_ROOT, "electron", "app.config.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return { config: {}, addon: {}, changelog: "" };
  }
}

function serveStatic(config) {
  const api = createApiHandler({
    appDir: APP_ROOT,
    readConfig: () => config,
  });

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

    const full = path.join(DIST, rel);
    if (!full.startsWith(DIST)) {
      res.statusCode = 403;
      return res.end();
    }

    try {
      const body = fs.readFileSync(full);
      res.setHeader("content-type", MIME[path.extname(full)] ?? "application/octet-stream");
      if (rel.startsWith("/assets/")) res.setHeader("cache-control", "public, max-age=31536000, immutable");
      res.end(body);
    } catch {
      // SPA fallback
      try {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(fs.readFileSync(path.join(DIST, "index.html")));
      } catch {
        res.statusCode = 404;
        res.end("not found");
      }
    }
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function createWindow() {
  const meta = loadBuildMeta();
  const config = resolveConfig({
    defaults: meta.config ?? {},
    configDir: app.getPath("userData"),
    addon: meta.addon ?? {},
    changelog: meta.changelog ?? "",
  });

  const port = await serveStatic(config);

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#0f1615",
    title: "Roll & Craft",
    icon: path.join(APP_ROOT, "build", "icon.ico"),
    // Hide the OS title bar; the in-app header doubles as the title bar.
    // titleBarOverlay keeps the native Windows min/max/close buttons, themed to match.
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: "#131c1a",
      symbolColor: "#eae3d4",
      height: 40,
    },
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  Menu.setApplicationMenu(null);
  win.once("ready-to-show", () => win.show());

  // External links belong in the real browser, not in the launcher window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  await win.loadURL(`http://127.0.0.1:${port}/`);
  return win;
}

app.whenReady().then(async () => {
  if (await isLowIntegrity()) {
    await dialog.showMessageBox({
      type: "warning",
      title: "Roll & Craft",
      message: "Roll & Craft was started in a restricted sandbox",
      detail:
        "Windows is running it at Low integrity, so it cannot update your Minecraft instance or launcher files.\n\n" +
        "Close this, then start the .exe directly from Windows Explorer (double-click it). " +
        "If you opened it from a chat or IDE preview, copy the file somewhere first and open it from File Explorer.",
      buttons: ["OK"],
      noLink: true,
    });
    app.quit();
    return;
  }
  try {
    await createWindow();
  } catch (error) {
    logFailure(error);
    app.quit();
  }
});

app.on("window-all-closed", () => app.quit());
