import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * Runtime configuration, shared by the packaged .exe (server/cli.js) and the
 * Electron app (electron/main.js) so both find the instance and Java the same way.
 */

/** Where CurseForge keeps its Minecraft root(s), best source first. */
function curseForgeRoots() {
  const roots = [];
  const add = (p) => {
    if (p && !roots.includes(p)) roots.push(p);
  };

  // CurseForge's own setting: %APPDATA%\CurseForge\storage.json
  //   { "minecraft-settings": "{\"minecraftRoot\":\"E:\\\\CurseForge\",...}" }
  const appData = process.env.APPDATA;
  if (appData) {
    try {
      const storage = JSON.parse(fs.readFileSync(path.join(appData, "CurseForge", "storage.json"), "utf8"));
      const settings = storage["minecraft-settings"];
      const parsed = typeof settings === "string" ? JSON.parse(settings) : settings;
      if (parsed && parsed.minecraftRoot) add(parsed.minecraftRoot);
    } catch {
      /* not installed, or CurseForge changed its storage format */
    }
  }

  const home = process.env.USERPROFILE || process.env.HOME || "";
  add(path.join(home, "curseforge", "minecraft"));
  add(path.join(home, "Documents", "curseforge", "minecraft"));

  // CurseForge defaults to <drive>:\CurseForge; the user may have picked any drive.
  for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
    add(`${letter}:\\CurseForge`);
  }
  return roots;
}

/**
 * Finds the Minecraft instance to manage. Prefers the configured instance name,
 * then anything with "Otherworld" in it, then the most recently touched instance.
 */
export function detectInstance(preferredName = "") {
  const roots = [];
  for (const base of curseForgeRoots()) {
    roots.push(path.join(base, "Instances"), path.join(base, "minecraft", "Instances"));
  }

  const candidates = [];
  const seen = new Set();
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
      const key = full.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (!fs.existsSync(path.join(full, "mods")) && !fs.existsSync(path.join(full, "minecraftinstance.json"))) continue;

      let mtime = 0;
      const marker = path.join(full, "minecraftinstance.json");
      const hasMarker = fs.existsSync(marker);
      try {
        mtime = fs.statSync(hasMarker ? marker : full).mtimeMs;
      } catch {
        mtime = 0;
      }
      candidates.push({ path: full, name: entry.name, mtime, hasMarker });
    }
  }

  if (!candidates.length) return null;

  const wanted = String(preferredName || "").trim().toLowerCase();
  if (wanted) {
    const exact = candidates.find((c) => c.name.toLowerCase() === wanted);
    if (exact) return exact.path;
  }

  const named = candidates.find((c) => /otherworld/i.test(c.name));
  if (named) return named.path;

  candidates.sort((a, b) => Number(b.hasMarker) - Number(a.hasMarker) || b.mtime - a.mtime);
  return candidates[0].path;
}
/**
 * Does the path itself announce a Java 17+ runtime? Mojang runtime components
 * (java-runtime-gamma/alpha/beta are all Java 17) and vendor dirs that carry the
 * feature version (jdk-17, zulu-17, temurin-17.0.9, ...) do; everything else is
 * probed with `java -version` before it is trusted.
 */
export function clearlyModern(javaPath) {
  const p = String(javaPath ?? "").toLowerCase();
  if (p.includes("java-runtime-gamma") || p.includes("java-runtime-alpha") || p.includes("java-runtime-beta")) return true;
  return p
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((segment) =>
      /(?:jdk|jre|zulu|corretto|liberica|semeru|temurin|graal|core|openjdk)[-_. ]?0*(?:1[7-9]|2[0-9])(?:[._+-]|$)/.test(segment),
    );
}

function registryJavaHomes() {
  if (process.platform !== "win32") return [];
  const homes = [];
  for (const hive of ["HKLM", "HKCU"]) {
    try {
      // One recursive query per hive covers the JDK, JRE and older JavaSoft
      // trees; reg is a tiny spawn, so this stays fast.
      const out = spawnSync("reg", ["query", `${hive}\\SOFTWARE\\JavaSoft`, "/s", "/v", "JavaHome"], {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
      });
      for (const line of String(out.stdout ?? "").split(/\r?\n/)) {
        const m = /JavaHome\s+REG_SZ\s+(.+)/i.exec(line);
        if (m) homes.push(path.join(m[1].trim(), "bin", "java.exe"));
      }
    } catch {
      /* reg missing or the key tree does not exist */
    }
  }
  return homes;
}

function vendorJavaGuesses() {
  const bases = [
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    path.join(process.env.LOCALAPPDATA ?? "", "Programs"),
  ];
  const vendors = [
    "Java", "Eclipse Adoptium", "AdoptOpenJDK", "Microsoft", "Zulu",
    "Amazon Corretto", "BellSoft", "Semeru", "GraalVM", "Temurin",
  ];
  const out = [];
  for (const base of bases) {
    if (!base) continue;
    for (const vendor of vendors) {
      const dir = path.join(base, vendor);
      let subs = [];
      try {
        subs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
      } catch {
        subs = [];
      }
      for (const sub of subs) out.push(path.join(dir, sub, "bin", "java.exe"));
      out.push(path.join(dir, "bin", "java.exe"));
    }
  }
  return out;
}

/** Ordered java.exe candidates, best first. */
export function javaCandidates() {
  const guesses = [];
  const seen = new Set();
  const add = (g) => {
    if (!g) return;
    const key = g.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    guesses.push(g);
  };

  const addRuntimeDir = (installRoot) => {
    if (!installRoot) return;
    const runtimeDir = path.join(installRoot, "runtime");
    let runtimes = [];
    try {
      runtimes = fs.readdirSync(runtimeDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return;
    }
    // gamma is the 17 runtime for 1.18-1.20; try it first, then anything else.
    runtimes.sort((a, b) => Number(b.includes("gamma")) - Number(a.includes("gamma")));
    for (const name of runtimes) {
      add(path.join(runtimeDir, name, "windows-x64", name, "bin", "java.exe"));
      add(path.join(runtimeDir, name, "bin", "java.exe"));
    }
    add(path.join(runtimeDir, "java-runtime-gamma", "windows-x64", "java-runtime-gamma", "bin", "java.exe"));
  };

  for (const base of curseForgeRoots()) {
    addRuntimeDir(path.join(base, "Install"));
    addRuntimeDir(base);
  }

  // The vanilla launcher keeps the same runtime layout under %APPDATA%\.minecraft.
  addRuntimeDir(path.join(process.env.APPDATA ?? "", ".minecraft"));

  // A runtime this launcher itself downloaded (see java-runtime.js); both
  // spellings cover the native exe and the Node/electron builds.
  add(path.join(process.env.LOCALAPPDATA ?? "", "RollAndCraft", "jre", "temurin-17", "bin", "java.exe"));
  add(path.join(process.env.LOCALAPPDATA ?? "", "OtherworldLauncher", "jre", "temurin-17", "bin", "java.exe"));

  for (const home of registryJavaHomes()) add(home);
  for (const vendor of vendorJavaGuesses()) add(vendor);
  add(path.join(process.env.ProgramFiles ?? "", "Java", "jdk-17", "bin", "java.exe"));
  add(path.join(process.env["ProgramFiles(x86)"] ?? "", "Java", "jdk-17", "bin", "java.exe"));

  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const trimmed = dir.trim().replace(/^"+|"+$/g, "");
    if (!trimmed) continue;
    // The Oracle javapath shim usually points at an old Java 8 that cannot
    // launch Forge 17, and the Store's WindowsApps stub only opens the Store.
    if (/javapath|windowsapps/i.test(trimmed)) continue;
    add(path.join(trimmed, "java.exe"));
  }
  return guesses;
}

/** Best synchronous guess: the first existing candidate that announces 17+. */
export function detectJava() {
  for (const guess of javaCandidates()) {
    if (guess && fs.existsSync(guess) && clearlyModern(guess)) return guess;
  }
  return "";
}
/** The shared Minecraft game directory (versions/, libraries/, assets/). */
export function detectInstallRoot(instancePath = "") {
  for (const base of curseForgeRoots()) {
    for (const candidate of [path.join(base, "Install"), base]) {
      if (fs.existsSync(path.join(candidate, "versions"))) return candidate;
    }
  }
  if (instancePath) {
    const guess = path.join(path.dirname(path.dirname(instancePath)), "Install");
    if (fs.existsSync(path.join(guess, "versions"))) return guess;
  }
  return "";
}
/** Write the embedded addon.json / CHANGELOG.md where /api/local can read them. */
export function materialiseDocs(dir, addon, changelog) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const addonPath = path.join(dir, "addon.json");
    fs.writeFileSync(addonPath, JSON.stringify(addon, null, 2), "utf8");
    const changelogPath = path.join(dir, "CHANGELOG.md");
    fs.writeFileSync(changelogPath, changelog ?? "", "utf8");
    return { addonPath, changelogPath };
  } catch (error) {
    console.warn(`could not write support files: ${error.message}`);
    return { addonPath: "", changelogPath: "" };
  }
}

/**
 * Defaults -> user config -> detected paths.
 * `defaults` comes from the build (pack URL etc); `configDir` is where the user's
 * own launcher.config.json and the packwiz installer jar live.
 */
export function resolveConfig({ defaults, configDir, addon, changelog }) {
  const docs = materialiseDocs(configDir, addon, changelog);

  const base = {
    ...defaults,
    addonJsonPath: docs.addonPath,
    changelogPath: docs.changelogPath,
    overlaySourcePath: "",
    // Store the installer under LOCALAPPDATA (the app already writes its extracted
    // copy there); Roaming can be locked down by security software/sandbox ACLs.
    installerJar:
      defaults.installerJar ||
      path.join(process.env.LOCALAPPDATA || configDir, "RollAndCraft", "cache", "packwiz-installer.jar"),
  };

  let userConfig = {};
  try {
    userConfig = JSON.parse(fs.readFileSync(path.join(configDir, "launcher.config.json"), "utf8"));
  } catch {
    userConfig = {};
  }

  const merged = { ...base, ...userConfig };

  if (!merged.instancePath || !fs.existsSync(merged.instancePath)) {
    merged.instancePath = detectInstance(merged.instanceName) ?? "";
  }
  if (!merged.javaPath || !fs.existsSync(merged.javaPath)) {
    merged.javaPath = detectJava();
  }

  return merged;
}
