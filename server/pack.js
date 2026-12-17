import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { safeFetch } from "./net.js";

/**
 * Just enough TOML to read a packwiz pack. We only need the scalar keys that
 * decide *what version* and *which files* — not a general TOML parser.
 */

const KV = /^([A-Za-z0-9_.-]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/;

function unquote(s) {
  return s.replace(/\\(["\\])/g, "$1");
}

export function parsePackToml(text) {
  const out = {
    name: null,
    version: null,
    index: { file: "index.toml", hashFormat: "sha256" },
    versions: {},
  };

  let section = "";
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }

    const kv = KV.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const val = unquote(kv[2]);

    if (section === "") {
      if (key === "name") out.name = val;
      if (key === "version") out.version = val;
    } else if (section === "index") {
      if (key === "file") out.index.file = val;
      if (key === "hash-format") out.index.hashFormat = val;
    } else if (section === "versions") {
      out.versions[key] = val;
    }
  }

  return out;
}

export function parseIndexToml(text) {
  const files = [];
  // Each file entry is a [[files]] table; anything after the next "[[" belongs
  // to a different table.
  const blocks = String(text).split(/^\[\[files\]\]\s*$/m).slice(1);

  for (const block of blocks) {
    const body = block.split(/^\[\[/m)[0];
    const file = /^file\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(body);
    if (!file) continue;
    const hash = /^hash\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(body);
    const metafile = /^metafile\s*=\s*true\s*$/m.test(body);
    files.push({
      // packwiz always writes forward slashes, but be tolerant of a hand edit.
      path: unquote(file[1]).replace(/\\/g, "/"),
      hash: hash ? unquote(hash[1]) : null,
      metafile,
    });
  }

  return files;
}

function joinUrl(base, name) {
  return `${base.replace(/\/+$/, "")}/${String(name).replace(/^\/+/, "")}`;
}

/**
 * Reads a packwiz pack over HTTP, with a short cache so that one page load
 * (which asks for /api/local) does not re-fetch it on every request.
 */
export function createPackSource({ baseUrl, ttlMs = 60_000, fetchImpl = safeFetch }) {
  if (!baseUrl) throw new Error("createPackSource needs a baseUrl");

  let cache = null;

  async function get(url) {
    const res = await fetchImpl(url, { cache: "no-store", redirect: "follow", signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
    return res.text();
  }

  async function load({ force = false } = {}) {
    if (!force && cache && Date.now() - cache.fetchedAt < ttlMs) return cache;

    const base = baseUrl.replace(/\/+$/, "");
    const pack = parsePackToml(await get(joinUrl(base, "pack.toml")));
    if (!pack.version) throw new Error("pack.toml has no version");

    const files = parseIndexToml(await get(joinUrl(base, pack.index.file)));

    cache = { baseUrl: base, pack, files, fetchedAt: Date.now() };
    return cache;
  }

  return { load, invalidate: () => (cache = null) };
}

/** What changed and what disappeared, compared against what we installed last time. */
export function diffAgainstState(remoteFiles, state) {
  const previous = state?.files ?? {};
  const current = new Map(remoteFiles.map((f) => [f.path, f.hash ?? ""]));

  const changed = [];
  for (const [p, h] of current) {
    if (previous[p] !== h) changed.push(p);
  }

  const dropped = Object.keys(previous).filter((p) => !current.has(p));
  return { changed, dropped };
}

/**
 * Hosted mod jars that do not match the pack index on disk.
 *
 * The feed diff above only compares the remote index with the last sync's state,
 * so a jar that was reverted/replaced locally (or by another launcher) is never
 * noticed. Checking the actual files makes every Play repair those jars.
 * Scope is hosted mods/*.jar only: Forge rewrites config files at runtime, and
 * packwiz metafiles are not materialised inside the instance.
 */
export function localModDrift(instancePath, remoteFiles) {
  const drift = [];
  if (!instancePath) return drift;

  const root = path.resolve(instancePath);
  for (const f of remoteFiles) {
    const rel = String(f.path ?? "").replace(/\\/g, "/");
    if (f.metafile || !rel.toLowerCase().startsWith("mods/") || !rel.toLowerCase().endsWith(".jar")) continue;

    const full = path.resolve(root, rel);
    if (!full.startsWith(root + path.sep)) {
      drift.push(f.path);
      continue;
    }

    let actual = null;
    try {
      actual = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
    } catch {
      actual = null;
    }
    if (!actual || !f.hash || actual !== String(f.hash).toLowerCase()) drift.push(f.path);
  }
  return drift;
}

export function readState(statePath) {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
}

export function defaultStatePath(instancePath) {
  return path.join(instancePath, ".launcher", "state.json");
}
