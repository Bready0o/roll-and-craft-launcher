/**
 * Self-test for the sync engine. `node scripts/selftest.mjs`.
 *
 * Serves a throwaway packwiz pack over HTTP, syncs it into a throwaway instance
 * with the real packwiz bootstrap, then changes the pack (add / modify / drop)
 * and syncs again.
 *
 * Two different removal paths are covered on purpose:
 *   - a file packwiz installed and the new index no longer lists  -> packwiz removes it
 *   - a file left over from the old zip install, unknown to packwiz -> our prune removes it
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createPackSource, diffAgainstState, parseIndexToml, parsePackToml } from "../server/pack.js";
import { resolveInside, syncInstance } from "../server/sync.js";

const JAVA =
  process.env.OW_JAVA ??
  "E:\\CurseForge\\Install\\runtime\\java-runtime-gamma\\windows-x64\\java-runtime-gamma\\bin\\java.exe";

let failures = 0;
let passes = 0;

function check(name, condition, extra = "") {
  if (condition) {
    passes += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${name}${extra ? `  (${extra})` : ""}`);
  }
}

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const readText = (p) => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

/**
 * Writes a valid packwiz pack. pack.toml must carry the hash of index.toml —
 * without it the installer refuses the pack outright.
 */
async function writePack(dir, { version, files }) {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });

  const entries = [];
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    await fsp.writeFile(full, buf);
    entries.push(`[[files]]\nfile = "${rel}"\nhash = "${sha256(buf)}"\n`);
  }

  const indexText = `hash-format = "sha256"\n\n${entries.join("\n")}`;
  await fsp.writeFile(path.join(dir, "index.toml"), indexText, "utf8");

  await fsp.writeFile(
    path.join(dir, "pack.toml"),
    [
      'name = "Otherworld Addon"',
      'author = "selftest"',
      `version = "${version}"`,
      'pack-format = "packwiz:1.1.0"',
      "",
      "[index]",
      'file = "index.toml"',
      `hash = "${sha256(Buffer.from(indexText, "utf8"))}"`,
      'hash-format = "sha256"',
      "",
      "[versions]",
      'minecraft = "1.20.1"',
      'forge = "47.4.20"',
      "",
    ].join("\n"),
    "utf8",
  );
}

function serve(dir) {
  const types = { ".toml": "text/plain; charset=utf-8" };
  const debug = Boolean(process.env.OW_DEBUG);
  const server = http.createServer(async (req, res) => {
    const rel = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname).replace(/^\/+/, "");
    const full = path.join(dir, rel);
    if (!full.startsWith(path.resolve(dir))) {
      res.statusCode = 403;
      return res.end("no");
    }
    try {
      const body = await fsp.readFile(full);
      res.setHeader("content-type", types[path.extname(full)] ?? "application/octet-stream");
      if (debug) console.log(`    [http] ${req.method} ${req.url} -> 200 (${body.length}b)`);
      res.end(body);
    } catch {
      if (debug) console.log(`    [http] ${req.method} ${req.url} -> 404`);
      res.statusCode = 404;
      res.end("missing");
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  console.log("\notherworld launcher — sync selftest\n");

  // --- parsers ---------------------------------------------------------------------------
  const pack = parsePackToml(
    [
      'name = "P"',
      'version = "1.2.3"',
      "[index]",
      'file = "index.toml"',
      'hash-format = "sha512"',
      "[versions]",
      'minecraft = "1.20.1"',
      'forge = "47.4.20"',
    ].join("\n"),
  );
  check("pack.toml version", pack.version === "1.2.3");
  check("pack.toml index file", pack.index.file === "index.toml");
  check("pack.toml hash format", pack.index.hashFormat === "sha512");
  check("pack.toml versions", pack.versions.minecraft === "1.20.1" && pack.versions.forge === "47.4.20");

  const index = parseIndexToml(
    [
      'hash-format = "sha256"',
      "",
      "[[files]]",
      'file = "a/b.txt"',
      'hash = "abc"',
      "",
      "[[files]]",
      'file = "mods/c.jar"',
      'hash = "def"',
      "metafile = true",
      "",
    ].join("\n"),
  );
  check("index entries", index.length === 2, `got ${index.length}`);
  check("index path", index[0].path === "a/b.txt" && index[0].hash === "abc");
  check("index metafile flag", index[1].metafile === true);

  check(
    "diff: changed + dropped",
    (() => {
      const d = diffAgainstState(index, { files: { "a/b.txt": "zzz", "gone.txt": "q" } });
      return d.changed.length === 2 && d.dropped.length === 1 && d.dropped[0] === "gone.txt";
    })(),
  );

  check(
    "path guard rejects escape",
    (() => {
      try {
        resolveInside("C:\\inst", "../evil.txt");
        return false;
      } catch {
        return true;
      }
    })(),
  );
  check("path guard allows nested", resolveInside("C:\\inst", "config/a/b.json").endsWith(path.join("config", "a", "b.json")));

  // --- end to end ------------------------------------------------------------------------
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "ow-sync-"));
  const packDir = path.join(tmp, "pack");
  const instDir = path.join(tmp, "instance");
  const statePath = path.join(instDir, ".launcher", "state.json");
  const jarPath = path.join(tmp, "cache", "packwiz-installer-bootstrap.jar");
  await fsp.mkdir(path.join(instDir, "mods"), { recursive: true });

  await writePack(packDir, {
    version: "0.11.0",
    files: {
      "config/rules.txt": "v1",
      "mods/kept.jar": "jar-v1",
      "mods/dropped-later.jar": "jar-gone",
      "kubejs/server_scripts/gear.js": "console.log('v1')",
    },
  });

  const { server, port } = await serve(packDir);
  const source = createPackSource({ baseUrl: `http://127.0.0.1:${port}`, ttlMs: 0 });

  console.log("\n  first sync (empty instance)");
  const events = [];
  const first = await syncInstance({
    instancePath: instDir,
    source,
    javaPath: JAVA,
    jarPath,
    onEvent: (e) => events.push(e),
  });

  check("first sync reports version", first.version === "0.11.0", first.version);
  check("config written", readText(path.join(instDir, "config/rules.txt")) === "v1");
  check("jar written", readText(path.join(instDir, "mods/kept.jar")) === "jar-v1");
  check("nested file written", readText(path.join(instDir, "kubejs/server_scripts/gear.js")) === "console.log('v1')");
  check("state written", fs.existsSync(statePath));
  check("events streamed", events.some((e) => e.type === "phase") && events.some((e) => e.type === "done"));

  if (process.env.OW_DEBUG) {
    console.log(`    instance root: ${fs.readdirSync(instDir).join(", ")}`);
    console.log(`    instance mods: ${fs.readdirSync(path.join(instDir, "mods")).join(", ")}`);
  }

  // Simulate the pre-packwiz era: a jar the old zip install put there, which
  // packwiz has never heard of. Record it in state the way a previous run would.
  const seeded = JSON.parse(readText(statePath));
  seeded.files["mods/legacy-from-zip.jar"] = "whatever";
  await fsp.writeFile(statePath, JSON.stringify(seeded, null, 2));
  await fsp.writeFile(path.join(instDir, "mods/legacy-from-zip.jar"), "old");

  console.log("\n  second sync (one update, one add, pack drops one, plus a legacy leftover)");
  await writePack(packDir, {
    version: "0.12.0",
    files: {
      "config/rules.txt": "v2",
      "mods/kept.jar": "jar-v1",
      "kubejs/server_scripts/gear.js": "console.log('v1')",
      "config/new-file.json": '{"added":true}',
    },
  });

  const second = await syncInstance({
    instancePath: instDir,
    source,
    javaPath: JAVA,
    jarPath,
    onEvent: () => {},
  });

  check("second sync version", second.version === "0.12.0", second.version);
  check("updated file", readText(path.join(instDir, "config/rules.txt")) === "v2");
  check("added file", readText(path.join(instDir, "config/new-file.json")) === '{"added":true}');
  check("untouched file kept", readText(path.join(instDir, "mods/kept.jar")) === "jar-v1");

  // packwiz owns this one: it installed it, so it removes it.
  check("pack-dropped file deleted", !fs.existsSync(path.join(instDir, "mods/dropped-later.jar")));
  // ours: nothing in packwiz knows this file exists, so only the prune can take it.
  check("legacy leftover deleted", !fs.existsSync(path.join(instDir, "mods/legacy-from-zip.jar")));
  check("legacy leftover reported", second.removed.includes("mods/legacy-from-zip.jar"), JSON.stringify(second.removed));

  const state = JSON.parse(readText(statePath) ?? "{}");
  const stateFiles = Object.keys(state.files ?? {});
  check("state has 4 files", stateFiles.length === 4, String(stateFiles.length));
  check("state no longer lists dropped", !stateFiles.includes("mods/dropped-later.jar"));
  check("state no longer lists legacy", !stateFiles.includes("mods/legacy-from-zip.jar"));
  check("state records version", state.version === "0.12.0");

  console.log("\n  third sync (nothing changed)");
  const third = await syncInstance({
    instancePath: instDir,
    source,
    javaPath: JAVA,
    jarPath,
    onEvent: () => {},
  });
  check("no-op sync still succeeds", third.version === "0.12.0");
  check("no-op removed nothing", third.removed.length === 0);

  console.log("\n  fourth sync (unreachable pack)");
  const dead = createPackSource({ baseUrl: "http://127.0.0.1:9/pack", ttlMs: 0 });
  let deadError = null;
  try {
    await syncInstance({ instancePath: instDir, source: dead, javaPath: JAVA, jarPath, onEvent: () => {} });
  } catch (error) {
    deadError = error;
  }
  check("unreachable pack fails loudly", Boolean(deadError), String(deadError?.message));
  check("instance untouched after failure", readText(path.join(instDir, "config/rules.txt")) === "v2");

  server.close();
  await fsp.rm(tmp, { recursive: true, force: true });

  console.log(`\n  ${passes} passed, ${failures} failed\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("\n  selftest crashed:", error?.message ?? error);
  process.exit(1);
});
