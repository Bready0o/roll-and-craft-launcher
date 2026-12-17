/**
 * Packages the launcher into one Windows .exe.
 *
 *   node scripts/build-exe.mjs
 *
 * How it works: Node's Single Executable Application support. We bundle the
 * server + the whole built UI into one CommonJS file, generate a SEA blob, copy
 * node.exe and inject the blob into it, then patch the icon and version strings.
 * The result needs no Node install and no files next to it.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build as esbuild } from "esbuild";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(APP, "..");
const BUILD = process.env.OW_BUILD ?? path.join(APP, "owbuild");
const DIST = path.join(APP, "dist");

const PRODUCT = "Roll & Craft";
const EXE_NAME = "Roll and Craft.exe";
const NODE_MAJOR = Number(process.versions.node.split(".")[0]);

const say = (m) => console.log(`  ${m}`);

function addonAndChangelog() {
  // addon.json / CHANGELOG.md live beside the pack build; a fresh clone without
  // them still builds, stamping the version from package.json instead.
  let addon = null;
  for (const p of [path.join(APP, "addon.json"), path.join(ROOT, "addon.json")]) {
    try {
      addon = JSON.parse(fs.readFileSync(p, "utf8"));
      break;
    } catch {
      /* try the next location */
    }
  }
  if (!addon) addon = {};
  let changelog = "";
  for (const p of [path.join(APP, "CHANGELOG.md"), path.join(ROOT, "CHANGELOG.md")]) {
    try {
      changelog = fs.readFileSync(p, "utf8");
      break;
    } catch {
      /* no changelog - the exe ships without one */
    }
  }
  return { addon, changelog };
}

/** Collect dist/ as a literal base64 map so nothing has to ship beside the exe. */
async function embeddedAssets() {
  const assets = {};
  const walk = async (dir) => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const rel = "/" + path.relative(DIST, full).split(path.sep).join("/");
        assets[rel] = (await fsp.readFile(full)).toString("base64");
      }
    }
  };
  await walk(DIST);
  return assets;
}

/** Build a .ico from the brand PNGs (ICO allows a PNG payload per entry). */
function writeIcon(target) {
  const sources = [
    path.join(APP, "public", "brand", "mark-256.png"),
    path.join(APP, "public", "brand", "mark-96.png"),
  ].filter((p) => fs.existsSync(p));

  if (!sources.length) {
    say("no brand png found, skipping icon");
    return null;
  }

  const images = sources.map((p) => {
    const buf = fs.readFileSync(p);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return { buf, width, height };
  });

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);

  const entries = [];
  let offset = 6 + 16 * images.length;

  for (const image of images) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(image.width >= 256 ? 0 : image.width, 0);
    entry.writeUInt8(image.height >= 256 ? 0 : image.height, 1);
    entry.writeUInt8(0, 2); // palette
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(image.buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += image.buf.length;
  }

  fs.writeFileSync(target, Buffer.concat([header, ...entries, ...images.map((i) => i.buf)]));
  say(`icon written (${images.map((i) => `${i.width}px`).join(", ")})`);
  return target;
}

function tool(name) {
  const bin = path.join(APP, "node_modules", ".bin", `${name}.cmd`);
  if (!fs.existsSync(bin)) throw new Error(`${name} is missing - run: npm i -D ${name}`);
  return bin;
}

async function main() {
  console.log("\n  building the launcher exe\n");
  const pkg = JSON.parse(fs.readFileSync(path.join(APP, "package.json"), "utf8"));

  // --- 1. UI ------------------------------------------------------------------------------
  say("building UI");
  execFileSync(process.execPath, [path.join(APP, "node_modules", "vite", "bin", "vite.js"), "build"], {
    cwd: APP,
    stdio: "inherit",
  });

  // --- 2. embed assets + config -------------------------------------------------------------
  const { addon, changelog } = addonAndChangelog();
  const config = JSON.parse(fs.readFileSync(path.join(APP, "launcher.config.json"), "utf8"));

  // Dev-only paths must not leak into the exe: it discovers these at runtime.
  const embeddedConfig = {
    instanceName: config.instanceName ?? "",
    instancePath: "",
    packUrl: config.packUrl ?? "",
    installerJar: path.join(process.env.LOCALAPPDATA ?? process.env.TEMP ?? ".", "OtherworldLauncher", "packwiz-installer.jar"),
    feedPath: "",
    addonJsonPath: "",
    changelogPath: "",
    overlaySourcePath: "",
    javaPath: "",
    accountStores: config.accountStores ?? [],
    launcherExes: config.launcherExes ?? [],
  };

  const assets = await embeddedAssets();
  await fsp.mkdir(BUILD, { recursive: true });

  const generated = path.join(APP, "server", "embedded.generated.js");
  await fsp.writeFile(
    generated,
    [
      "// generated by scripts/build-exe.mjs - do not edit",
      `export const ASSETS = ${JSON.stringify(assets)};`,
      `export const EMBEDDED_CONFIG = ${JSON.stringify(embeddedConfig, null, 2)};`,
      `export const EMBEDDED_ADDON = ${JSON.stringify(addon, null, 2)};`,
      `export const EMBEDDED_CHANGELOG = ${JSON.stringify(changelog)};`,
      "",
    ].join("\n"),
    "utf8",
  );
  say(`embedded ${Object.keys(assets).length} assets (${(Object.values(assets).join("").length / 1048576).toFixed(1)} MB base64)`);

  // --- 3. bundle ----------------------------------------------------------------------------
  say("bundling server");
  const bundle = path.join(BUILD, "app.cjs");
  await esbuild({
    entryPoints: [path.join(APP, "server", "cli.js")],
    outfile: bundle,
    bundle: true,
    platform: "node",
    target: `node${NODE_MAJOR}`,
    format: "cjs",
    minify: false,
    sourcemap: false,
    logLevel: "warning",
  });

  // --- 4. sea blob ----------------------------------------------------------------------------
  say("generating SEA blob");
  const seaConfig = path.join(BUILD, "sea-config.json");
  const blob = path.join(BUILD, "sea-prep.blob");
  fs.writeFileSync(
    seaConfig,
    JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true }, null, 2),
  );
  execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: "inherit" });

  // --- 5. copy node.exe, patch resources, then inject --------------------------------
  // Order matters: rcedit rewrites the PE resource section and is unhappy with a
  // binary that already carries the SEA blob. Also keep BUILD free of spaces -
  // rcedit does not quote its own arguments.
  const exePath = path.join(BUILD, EXE_NAME);
  await fsp.copyFile(process.execPath, exePath);
  say("copied node runtime");

  const icon = writeIcon(path.join(BUILD, "icon.ico"));
  if (icon) {
    say("patching icon + version info");
    const rceditExe = path.join(APP, "node_modules", "rcedit", "bin", "rcedit-x64.exe");
    if (!fs.existsSync(rceditExe)) throw new Error("rcedit-x64.exe is missing - run: npm i -D rcedit");
    const [major, minor, patch] = (addon.version ?? pkg.version ?? "0.0.0").split(".").map((n) => Number(n) || 0);
    const version = `${major}.${minor}.${patch}.0`;
    execFileSync(
      rceditExe,
      [
        exePath,
        "--set-icon", icon,
        "--set-file-version", version,
        "--set-product-version", version,
        "--set-version-string", "ProductName", PRODUCT,
        "--set-version-string", "FileDescription", `${PRODUCT} Launcher`,
        "--set-version-string", "CompanyName", PRODUCT,
        "--set-version-string", "OriginalFilename", EXE_NAME,
        "--set-version-string", "LegalCopyright", `Otherworld Addon${addon.version ? ` v${addon.version}` : ""}`,
      ],
      { stdio: "inherit" },
    );
  }

  say("injecting SEA blob");
  const postjectCli = path.join(APP, "node_modules", "postject", "dist", "cli.js");
  if (!fs.existsSync(postjectCli)) throw new Error("postject is missing - run: npm i -D postject");
  try {
    execFileSync(
      process.execPath,
      [postjectCli, exePath, "NODE_SEA_BLOB", blob, "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", "--overwrite"],
      { stdio: "inherit" },
    );
  } catch {
    throw new Error("postject failed - close the previous exe if it is running");
  }
  const size = (fs.statSync(exePath).size / 1048576).toFixed(1);
  const sha = crypto.createHash("sha256").update(fs.readFileSync(exePath)).digest("hex").slice(0, 16);
  say("");
  console.log(`  ${exePath}`);
  console.log(`  ${size} MB   sha256 ${sha}…\n`);
}

main().catch((error) => {
  console.error(`\n  build failed: ${error.message}\n`);
  process.exit(1);
});
