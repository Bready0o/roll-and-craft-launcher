import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { defaultStatePath, diffAgainstState, localModDrift, readState } from "./pack.js";
import { ensureInstaller, runPackwiz } from "./packwiz.js";

/**
 * One sync pass:
 *   1. read the pack index from Cloudflare (version + file hashes)
 *   2. let packwiz download/verify/update every listed file
 *   3. delete files the previous version installed that the new one no longer lists
 *   4. record what is installed now
 *
 * Step 3 is the reason this is not just "call packwiz": packwiz adds and replaces
 * but never removes, and a stale jar from a dropped mod is a crash on next launch.
 */

/** Resolve a pack-relative path, refusing anything that escapes the instance. */
export function resolveInside(base, relative) {
  const root = path.resolve(base);
  const full = path.resolve(root, String(relative).replace(/[\\/]+/g, path.sep));
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`refusing path outside the instance: ${relative}`);
  }
  return full;
}

function removeEmptyParents(file, root) {
  let dir = path.dirname(file);
  while (dir.startsWith(root + path.sep)) {
    try {
      if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      else break;
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
}

export async function syncInstance({
  instancePath,
  source,
  javaPath,
  jarPath,
  statePath,
  packBaseUrl,
  onEvent = () => {},
  fetchImpl,
}) {
  const emit = (event) => {
    try {
      onEvent(event);
    } catch {
      /* a broken listener must not break the sync */
    }
  };

  const root = path.resolve(instancePath);
  const stateFile = statePath ?? defaultStatePath(root);

  if (!fs.existsSync(root)) throw new Error(`instance folder not found: ${root}`);

  emit({ type: "phase", phase: "check", text: "checking Cloudflare" });
  const snapshot = await source.load({ force: true });

  const previous = readState(stateFile);
  const { changed, dropped } = diffAgainstState(snapshot.files, previous);
  const drifted = localModDrift(root, snapshot.files);
  if (drifted.length) {
    try {
      fs.rmSync(path.join(root, "packwiz.json"), { force: true });
      emit({ type: "log", text: "cleared packwiz cache for drifted mod jars" });
    } catch (error) {
      emit({ type: "log", text: `could not clear packwiz cache: ${error.message}` });
    }
  }
  const toUpdate = [...new Set([...changed, ...drifted])];

  emit({
    type: "phase",
    phase: "download",
    text: `pack ${snapshot.pack.version} · ${toUpdate.length} to update`,
    version: snapshot.pack.version,
    files: snapshot.files.length,
    changed: toUpdate.length,
    dropped: dropped.length,
  });

  const installerJar = await ensureInstaller(jarPath, {
    fetchImpl,
    log: (text) => emit({ type: "log", text }),
  });

  await runPackwiz({
    javaPath,
    jarPath: installerJar,
    packUrl: `${(packBaseUrl || snapshot.baseUrl).replace(/\/+$/, "")}/pack.toml`,
    cwd: root,
    onLine: (text) => emit({ type: "log", text }),
  });

  // --- prune ---------------------------------------------------------------------------
  const current = new Set(snapshot.files.map((f) => f.path));
  const removed = [];

  for (const relative of Object.keys(previous?.files ?? {})) {
    if (current.has(relative)) continue;
    try {
      const full = resolveInside(root, relative);
      if (!fs.existsSync(full)) continue;
      fs.rmSync(full, { force: true });
      removeEmptyParents(full, root);
      removed.push(relative);
    } catch (error) {
      emit({ type: "log", text: `could not remove ${relative}: ${error.message}` });
    }
  }

  if (removed.length) emit({ type: "log", text: `removed ${removed.length} stale file(s)` });

  // --- state ---------------------------------------------------------------------------
  const nextState = {
    version: snapshot.pack.version,
    packUrl: snapshot.baseUrl,
    syncedAt: new Date().toISOString(),
    files: Object.fromEntries(snapshot.files.map((f) => [f.path, f.hash ?? ""])),
  };

  await fsp.mkdir(path.dirname(stateFile), { recursive: true });
  await fsp.writeFile(stateFile, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");

  const summary = {
    version: nextState.version,
    files: snapshot.files.length,
    changed: toUpdate.length,
    removed,
    instancePath: root,
  };

  emit({ type: "done", ...summary });
  return summary;
}
