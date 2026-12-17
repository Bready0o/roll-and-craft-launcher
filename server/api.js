import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

import { createPackSource, defaultStatePath, diffAgainstState, localModDrift, readState } from "./pack.js";
import { syncInstance } from "./sync.js";
import { launchGame } from "./launch.js";
import { detectInstallRoot } from "./config.js";
import { ensureJava } from "./java-runtime.js";
import { safeFetch } from "./net.js";

/**
 * The launcher's local API - /api/local, /api/sync, /api/open-launcher.
 *
 * Lives here rather than in vite.config.js so that the packaged app and the dev
 * server run the *same* code. Nothing in this module may import Vite.
 */

export function createApiHandler({ appDir, readConfig }) {
  const packSources = new Map();
  let javaCache;

  const expand = (p) => {
    if (!p) return null;
    const withVars = p.replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? "");
    return path.isAbsolute(withVars) ? withVars : path.resolve(appDir, withVars);
  };

  // User settings live next to nothing the app ships: %APPDATA%\otherworld-launcher
  // is machine-local, so an app update never rewrites them.
  const writeUserSetting = (key, value) => {
    const dir = path.join(process.env.APPDATA || process.env.USERPROFILE || ".", "otherworld-launcher");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "launcher.config.json");
    let data = {};
    try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch { }
    data[key] = value;
    fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
  };

  const readJson = (p) => {
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      return null;
    }
  };

  const statSafe = (p) => {
    try {
      return fs.statSync(p);
    } catch {
      return null;
    }
  };

  const measure = (dir, skip = new Set(["node_modules", ".git", "saves", "logs", "backups"])) => {
    let files = 0;
    let bytes = 0;
    const walk = (at) => {
      let entries;
      try {
        entries = fs.readdirSync(at, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (skip.has(e.name)) continue;
        const full = path.join(at, e.name);
        if (e.isDirectory()) walk(full);
        else {
          const st = statSafe(full);
          if (st) {
            files += 1;
            bytes += st.size;
          }
        }
      }
    };
    walk(dir);
    return { files, bytes };
  };

  const readIdentity = (stores) => {
    for (const candidate of stores) {
      const p = expand(candidate);
      if (!p) continue;
      const json = readJson(p);
      if (!json?.accounts) continue;
      const list = Object.values(json.accounts).filter((a) => a?.minecraftProfile?.name);
      if (!list.length) continue;
      const active =
        list.find((a) => a === json.accounts?.[json.activeAccountLocalId]) ??
        list.find((a) => a?.accessToken) ??
        list[0];
      const profile = active.minecraftProfile;
      return {
        name: profile.name,
        uuid: profile.id,
        source: path.basename(p),
        hasToken: Boolean(active.accessToken),
      };
    }
    return null;
  };

  const readChangelog = (p) => {
    const raw = (() => {
      try {
        return fs.readFileSync(p, "utf8");
      } catch {
        return "";
      }
    })();
    const lines = raw.split(/\r?\n/).slice(0, 600);
    const releases = [];
    const clean = (s) =>
      s
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
    let current = null;
    let section = "";
    let pending = null;
    for (const line of lines) {
      const head = line.match(/^##\s+\[(\d+\.\d+\.\d+)\]\s*-\s*(\d{4}-\d{2}-\d{2})/);
      if (head) {
        current = { version: head[1], date: head[2], notes: [] };
        releases.push(current);
        section = "";
        continue;
      }
      if (!current) continue;
      const sec = line.match(/^###\s+(.+)/);
      if (sec) {
        section = sec[1].toLowerCase();
        pending = null;
        continue;
      }
      const bullet = line.match(/^-\s+(.*)/);
      if (bullet) {
        const text = clean(bullet[1]);
        pending = null;
        if (text.length > 8 && current.notes.length < 3) {
          pending = { kind: section || "changed", text: text.slice(0, 260) };
          current.notes.push(pending);
        }
        continue;
      }
      if (pending && /^\s{2,}\S/.test(line)) {
        pending.text = clean(`${pending.text} ${line}`).slice(0, 260);
        continue;
      }
      if (!line.trim()) pending = null;
    }
    return releases.slice(0, 6);
  };

  const bumpPatch = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v ?? "");
    if (!m) return v;
    return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
  };

  const syntheticFeed = (feed, installed) => {
    if (!feed) return null;
    const files = (feed.files ?? []).map((f) => ({ ...f }));
    const pick = files.filter((f) => f.path.endsWith(".jar")).slice(0, 2);
    for (const f of pick) f.sha256 = f.sha256.replace(/^.{1}/, (c) => (c === "0" ? "1" : "0"));
    const dropped = files.findIndex((f) => f.path.includes("bosses_rise_config.toml"));
    const claimed = dropped >= 0 ? files.splice(dropped, 1) : [];
    const next = {
      ...feed,
      version: bumpPatch(installed?.version ?? feed.version),
      changedPaths: pick.map((f) => f.path),
      droppedPaths: claimed.map((f) => f.path),
      files,
      synthetic: true,
    };
    return { feed: next, changedPaths: next.changedPaths, droppedPaths: next.droppedPaths };
  };

  const javaVersion = (javaPath) =>
    new Promise((resolve) => {
      if (!javaPath || !statSafe(javaPath)) return resolve(null);
      execFile(javaPath, ["-version"], { timeout: 4000 }, (err, stdout, stderr) => {
        const text = `${stdout}${stderr}`;
        const m = text.match(/version "([^"]+)"/) ?? text.match(/openjdk ([^\s]+)/);
        resolve(m ? m[1] : null);
      });
    });

  const packSourceFor = (packUrl) => {
    const key = packUrl.replace(/\/+$/, "");
    if (!packSources.has(key)) packSources.set(key, createPackSource({ baseUrl: key }));
    return packSources.get(key);
  };

  async function buildFeed(cfg) {
    if (cfg.packUrl) {
      try {
        const snapshot = await packSourceFor(cfg.packUrl).load();
        const statePath = defaultStatePath(expand(cfg.instancePath) ?? "");
        const state = readState(statePath);
        const { changed, dropped } = diffAgainstState(snapshot.files, state);
        const drifted = localModDrift(expand(cfg.instancePath), snapshot.files);
        const changedPaths = [...new Set([...changed, ...drifted])];
        return {
          feed: {
            version: snapshot.pack.version,
            name: snapshot.pack.name,
            files: snapshot.files.map((f) => ({ path: f.path, sha256: f.hash ?? "" })),
            changedPaths,
            driftedPaths: drifted,
            droppedPaths: dropped,
            source: "packwiz",
            packUrl: snapshot.baseUrl,
          },
          installedVersion: state?.version ?? null,
          lastSyncedAt: state?.syncedAt ?? null,
          feedError: null,
        };
      } catch (error) {
        return {
          feed: null,
          installedVersion: readState(defaultStatePath(expand(cfg.instancePath) ?? ""))?.version ?? null,
          lastSyncedAt: null,
          feedError: `pack unreachable: ${error.message}`,
        };
      }
    }

    const local = readJson(expand(cfg.feedPath));
    const state = readState(defaultStatePath(expand(cfg.instancePath) ?? ""));
    return {
      feed: local,
      installedVersion: state?.version ?? null,
      lastSyncedAt: state?.syncedAt ?? null,
      feedError: local ? null : "no packUrl and no local feed",
    };
  }

  return async function handleApi(req, res, next) {
    const url = new URL(req.url ?? "/", "http://localhost");

    // --- play ---------------------------------------------------------------------------
    // Starts the CurseForge instance directly. Never opens the CurseForge app: if the
    // game cannot start, the reason is returned so the UI can show it.
    if (url.pathname === "/api/open-launcher" && req.method === "POST") {
      const cfg = readConfig() ?? {};
      res.setHeader("content-type", "application/json");
      const installRoot = cfg.installPath || detectInstallRoot(cfg.instancePath);
      if (!cfg.instancePath || !installRoot) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ ok: false, reason: "Minecraft instance not found - install the base pack in CurseForge first" }));
      }
      try {
        // Detection first; a one-time Temurin 17 download when the machine has
        // no Java 17+ anywhere. The UI's fetch has no timeout, so the download
        // can simply run while the Play button spins.
        const javaPath = await ensureJava({ preferred: expand(cfg.javaPath) ?? "" });
        if (javaPath && javaPath !== cfg.javaPath) {
          try { writeUserSetting("javaPath", javaPath); } catch { }
          cfg.javaPath = javaPath;
        }
        const started = await launchGame({
          instancePath: cfg.instancePath,
          installRoot,
          javaPath: javaPath || undefined,
          launcherVersion: cfg.version || "0.12.2",
          memoryMb: Number(cfg.memoryMb) || 0,
        });
        return res.end(JSON.stringify({ ok: true, method: "minecraft", pid: started.pid, version: started.versionId }));
      } catch (error) {
        res.statusCode = 500;
        return res.end(JSON.stringify({ ok: false, reason: error?.message ?? String(error) }));
      }
    }
    // --- user settings ----------------------------------------------------------------------
    // {memoryMb} persists into the user's own launcher.config.json
    // (%APPDATA%\otherworld-launcher), so app updates keep it.
    if (url.pathname === "/api/setting" && req.method === "POST") {
      res.setHeader("content-type", "application/json");
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; if (raw.length > 65536) req.destroy(); });
      req.on("end", () => {
        try {
          const msg = JSON.parse(raw || "{}");
          const memoryMb = Math.round(Number(msg.memoryMb));
          if (!Number.isFinite(memoryMb) || memoryMb < 0) {
            res.statusCode = 400;
            return res.end(JSON.stringify({ ok: false, reason: "memoryMb must be a positive number of megabytes" }));
          }
          writeUserSetting("memoryMb", memoryMb);
          res.end(JSON.stringify({ ok: true, memoryMb }));
        } catch (error) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, reason: String(error?.message ?? error) }));
        }
      });
      return;
    }
    // --- local pack mirror -----------------------------------------------------------------
    // packwiz-installer is Java and cannot use our Cloudflare edge-IP fallback. Serve the
    // real pack through this endpoint instead, so the installer talks to 127.0.0.1.
    if (url.pathname.startsWith("/api/pack/") && req.method === "GET") {
      const cfg = readConfig() ?? {};
      const base = String(cfg.packUrl || "").replace(/\/+$/, "");
      res.setHeader("cache-control", "no-store");
      if (!base) {
        res.statusCode = 404;
        return res.end("no packUrl configured");
      }
      const rest = url.pathname.slice("/api/pack/".length) + (url.search || "");
      try {
        const remote = await safeFetch(`${base}/${rest}`, { signal: AbortSignal.timeout(60000) });
        if (!remote.ok) {
          res.statusCode = remote.status || 502;
          return res.end();
        }
        const body = Buffer.from(await remote.arrayBuffer());
        res.setHeader("content-type", remote.headers.get("content-type") || "application/octet-stream");
        res.setHeader("content-length", String(body.length));
        return res.end(body);
      } catch (error) {
        res.statusCode = 502;
        return res.end(String(error?.message ?? error));
      }
    }
    // --- sync ---------------------------------------------------------------------------
    if (url.pathname === "/api/sync" && req.method === "POST") {
      const cfg = readConfig() ?? {};
      res.setHeader("content-type", "application/x-ndjson");
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-accel-buffering", "no");

      const send = (event) => {
        if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
      };

      if (!cfg.packUrl) {
        send({ type: "error", text: "no packUrl configured" });
        return res.end();
      }

      try {
        // Detection first; when the machine has no Java 17+ the download runs
        // inside this stream, so its progress lines reach the sync log.
        const javaPath = await ensureJava({ preferred: expand(cfg.javaPath) ?? "", onEvent: (event) => send(event) });
        if (!javaPath) {
          send({ type: "error", text: "no Java 17+ runtime found and the automatic download failed - install Java 17 or newer from https://adoptium.net/temurin/releases/?version=17 and try again" });
          return res.end();
        }
        if (javaPath !== expand(cfg.javaPath)) {
          try { writeUserSetting("javaPath", javaPath); } catch { }
          cfg.javaPath = javaPath;
          javaCache = undefined;
        }
        if (!javaCache) javaCache = await javaVersion(javaPath);
        send({ type: "log", text: `java ${javaCache ?? "unknown"}` });

        await syncInstance({
          instancePath: expand(cfg.instancePath),
          source: packSourceFor(cfg.packUrl),
          javaPath,
          jarPath: expand(cfg.installerJar),
          packBaseUrl: `http://${req.headers.host || "127.0.0.1"}/api/pack`,
          onEvent: send,
        });
      } catch (error) {
        send({ type: "error", text: String(error?.message ?? error) });
      }
      return res.end();
    }

    if (url.pathname !== "/api/local") return next ? next() : false;

    // --- machine state --------------------------------------------------------------------
    const cfg = readConfig();
    if (!cfg) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ error: "launcher.config.json is missing or invalid" }));
    }

    const instancePath = expand(cfg.instancePath);
    const instStat = statSafe(instancePath);
    const modsDir = instancePath ? path.join(instancePath, "mods") : null;
    const jarCount =
      modsDir && statSafe(modsDir) ? fs.readdirSync(modsDir).filter((f) => f.endsWith(".jar")).length : 0;

    const overlayDir = expand(cfg.overlaySourcePath);
    const overlay = overlayDir && statSafe(overlayDir) ? measure(overlayDir) : { files: 0, bytes: 0 };
    let overlayJars = 0;
    try {
      const overlayMods = path.join(overlayDir, "mods");
      for (const f of fs.readdirSync(overlayMods)) {
        if (f.toLowerCase().endsWith(".jar")) overlayJars += 1;
      }
    } catch {
      overlayJars = 0;
    }

    const addon = readJson(expand(cfg.addonJsonPath));
    const built = await buildFeed(cfg);
    const installed = {
      version: built.installedVersion ?? addon?.version ?? "0.0.0",
      minecraft: addon?.minecraft,
      forge: addon?.forge,
    };

    const demo = url.searchParams.get("demo");
    const synth = demo === "update" ? syntheticFeed(built.feed, installed) : null;

    if (javaCache === undefined) javaCache = await javaVersion(expand(cfg.javaPath));

    const payload = {
      now: new Date().toISOString(),
      identity: readIdentity(cfg.accountStores ?? []),
      instance: {
        name: cfg.instanceName ?? path.basename(instancePath ?? ""),
        path: instancePath,
        exists: Boolean(instStat),
        jars: jarCount,
        forge: addon?.forge ?? null,
        minecraft: addon?.minecraft ?? null,
      },
      overlay: {
        files: overlay.files,
        bytes: overlay.bytes,
        mods: overlayJars,
        modBytes: overlay.bytes,
        installedVersion: installed.version,
      },
      feed: synth ? synth.feed : built.feed,
      feedError: built.feedError,
      lastSyncedAt: built.lastSyncedAt,
      packUrl: cfg.packUrl || null,
      changelog: readChangelog(expand(cfg.changelogPath)),
      java: { path: expand(cfg.javaPath), version: javaCache },
      memoryMb: Number(cfg.memoryMb) || 0,
      synthetic: Boolean(synth),
    };

    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(payload));
  };
}
