import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import AdmZip from "adm-zip";
import { getMinecraftAuth } from "./auth.js";

const PLATFORM = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "osx" : "linux";
const ARCH = process.arch === "ia32" ? "x86" : process.arch === "arm64" ? "arm64" : "x86_64";

function ruleMatches(rule, features) {
  if (rule.os) {
    if (rule.os.name && rule.os.name !== PLATFORM) return false;
    if (rule.os.arch && rule.os.arch !== ARCH) return false;
  }
  if (rule.features) {
    for (const [key, value] of Object.entries(rule.features)) {
      if (Boolean(features[key]) !== Boolean(value)) return false;
    }
  }
  return true;
}

function isAllowed(item, features = {}) {
  if (!item || !Array.isArray(item.rules) || item.rules.length === 0) return true;
  let allowed = false;
  for (const rule of item.rules) {
    if (!ruleMatches(rule, features)) continue;
    allowed = rule.action === "allow";
  }
  return allowed;
}

function mavenPath(name) {
  const [group, artifact, version, ...rest] = String(name).split(":");
  const classifier = rest.join("-");
  const file = `${artifact}-${version}${classifier ? `-${classifier}` : ""}.jar`;
  return path.join(...group.split("."), artifact, version, file);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readVersionJson(installRoot, id) {
  return readJson(path.join(installRoot, "versions", id, `${id}.json`));
}

function normDir(p) {
  return path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
}

function findProfile(instancePath, installRoot, instanceName = "") {
  try {
    const profiles = readJson(path.join(installRoot, "launcher_profiles.json")).profiles ?? {};
    const values = Object.values(profiles);
    return (
      values.find((p) => p?.gameDir && normDir(p.gameDir) === normDir(instancePath)) ??
      (instanceName ? profiles[instanceName] : null) ??
      null
    );
  } catch {
    return null;
  }
}

/** "forge-47.4.20" from the instance metadata, or the launcher profile. */
export function readInstanceVersion(instancePath, installRoot) {
  try {
    const meta = readJson(path.join(instancePath, "minecraftinstance.json"));
    if (meta?.baseModLoader?.name) return String(meta.baseModLoader.name);
  } catch {
    /* fall through to the launcher profile */
  }
  const profile = findProfile(instancePath, installRoot);
  return profile?.lastVersionId ? String(profile.lastVersionId) : "";
}

function splitArgs(text) {
  const out = [];
  let current = "";
  let quote = null;
  for (const ch of String(text || "")) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        out.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) out.push(current);
  return out;
}

function substitute(value, vars) {
  return String(value).replace(/\$\{([A-Za-z0-9_]+)\}/g, (_m, key) => (key in vars ? String(vars[key]) : ""));
}

function resolveArgs(entries, features, vars) {
  const out = [];
  for (const entry of entries || []) {
    if (typeof entry === "string") {
      out.push(substitute(entry, vars));
      continue;
    }
    if (!isAllowed(entry, features)) continue;
    const values = Array.isArray(entry.value) ? entry.value : [entry.value];
    for (const value of values) out.push(substitute(value, vars));
  }
  return out;
}

function nativeLibs(libraries) {
  return libraries.filter(
    (lib) => /:natives-windows($|:)/.test(lib.name || "") || /natives-windows\.jar$/.test(lib.downloads?.artifact?.path || "")
  );
}

function extractNatives(libraries, installRoot, nativesDir) {
  const marker = path.join(nativesDir, ".extracted");
  if (fs.existsSync(marker)) return;
  fs.mkdirSync(nativesDir, { recursive: true });
  for (const lib of libraries) {
    const rel = lib.downloads?.artifact?.path || mavenPath(lib.name);
    const jar = path.join(installRoot, "libraries", rel);
    if (!fs.existsSync(jar)) continue;
    new AdmZip(jar).extractAllTo(nativesDir, true);
  }
  fs.writeFileSync(marker, new Date().toISOString());
}

/**
 * Builds the complete command line for a CurseForge-managed instance, the same
 * way the official launcher does: merge inheritsFrom, apply OS rules, natives,
 * JVM + game arguments, and a freshly exchanged Minecraft access token.
 */
export async function buildLaunch({ instancePath, installRoot, javaPath, launcherVersion = "0.12.2", memoryMb = 0 }) {
  if (!instancePath || !fs.existsSync(instancePath)) throw new Error("Minecraft instance not found");
  if (!installRoot || !fs.existsSync(path.join(installRoot, "versions"))) {
    throw new Error("CurseForge game directory not found");
  }
  if (!javaPath || !fs.existsSync(javaPath)) throw new Error("Java runtime not found");

  const versionId = readInstanceVersion(instancePath, installRoot);
  if (!versionId) throw new Error("Could not work out the instance's Forge version");

  const chain = [];
  let currentId = versionId;
  for (let depth = 0; depth < 6 && currentId; depth++) {
    const json = readVersionJson(installRoot, currentId);
    chain.unshift({ id: currentId, json });
    currentId = json.inheritsFrom || "";
  }
  const base = chain[0];
  const child = chain[chain.length - 1].json;

  // Libraries: child wins on duplicate coordinates.
  const libraryMap = new Map();
  for (const { json } of chain) {
    for (const lib of json.libraries ?? []) {
      if (isAllowed(lib)) libraryMap.set(lib.name, lib);
    }
  }
  const libraries = [...libraryMap.values()];

  const classpath = [];
  const missing = [];
  for (const lib of libraries) {
    const rel = lib.downloads?.artifact?.path || mavenPath(lib.name);
    if (!rel.toLowerCase().endsWith(".jar")) continue;
    const file = path.join(installRoot, "libraries", rel);
    if (fs.existsSync(file)) classpath.push(file);
    else missing.push(rel);
  }
  // Prefer the version's own client jar: Forge's -DignoreList names
  // "${version_name}.jar", so the classpath jar must carry the same name or it
  // loads twice (module minecraft + automatic module from the vanilla jar).
  const baseId = base.id;
  const ownJar = path.join(installRoot, "versions", versionId, `${versionId}.jar`);
  const clientJar = fs.existsSync(ownJar)
    ? ownJar
    : path.join(installRoot, "versions", baseId, `${baseId}.jar`);
  if (fs.existsSync(clientJar)) classpath.push(clientJar);
  else missing.push(`versions/${baseId}/${baseId}.jar`);

  if (missing.length) {
    throw new Error(`Minecraft is missing ${missing.length} file(s), e.g. ${missing[0]}`);
  }

  const nativesDir = path.join(instancePath, ".launcher", "natives", versionId);
  extractNatives(nativeLibs(libraries), installRoot, nativesDir);

  const profile = findProfile(instancePath, installRoot) ?? {};
  const resolution = profile.resolution ?? {};
  const features = {
    is_demo_user: false,
    has_custom_resolution: Boolean(resolution.width && resolution.height),
    has_quick_plays_support: false,
    is_quick_play_singleplayer: false,
    is_quick_play_multiplayer: false,
    is_quick_play_realms: false,
  };

  const auth = await getMinecraftAuth(installRoot);

  const vars = {
    natives_directory: nativesDir,
    launcher_name: "roll-and-craft",
    launcher_version: String(launcherVersion || "0.12.2"),
    classpath: classpath.join(path.delimiter),
    classpath_separator: path.delimiter,
    library_directory: path.join(installRoot, "libraries"),
    version_name: versionId,
    game_directory: instancePath,
    assets_root: path.join(installRoot, "assets"),
    assets_index_name: base.json.assetIndex?.id || "5",
    auth_player_name: auth.name,
    auth_uuid: auth.uuid,
    auth_access_token: auth.accessToken,
    auth_session: auth.accessToken,
    user_type: "msa",
    version_type: base.json.type || "release",
    clientid: "",
    auth_xuid: auth.xuid || "",
    user_properties: "{}",
    resolution_width: String(resolution.width || 1024),
    resolution_height: String(resolution.height || 768),
    quickPlayPath: "",
  };

  let jvmArgs = [];
  jvmArgs.push(...splitArgs(profile.javaArgs || ""));
  if (!profile.javaArgs) jvmArgs.push("-Xmx4G", "-Xms256M");

  // The player's memory setting wins over the profile and the 4G default:
  // strip heap flags and apply one choice so -Xmx can never be double-argued.
  if (memoryMb > 0) {
    jvmArgs = jvmArgs.filter((a) => {
      const up = a.toLowerCase();
      return !up.startsWith("-xmx") && !up.startsWith("-xms");
    });
    jvmArgs.unshift("-Xms256M", `-Xmx${Math.round(memoryMb)}M`);
  }
  for (const { json } of chain) jvmArgs.push(...resolveArgs(json.arguments?.jvm, features, vars));

  const gameArgs = [];
  for (const { json } of chain) gameArgs.push(...resolveArgs(json.arguments?.game, features, vars));

  const args = [...jvmArgs, child.mainClass, ...gameArgs];
  return { javaPath, args, cwd: instancePath, versionId, mainClass: child.mainClass, classpathCount: classpath.length };
}

/** Starts the game detached and returns immediately. */
export async function launchGame({ instancePath, installRoot, javaPath, launcherVersion, memoryMb = 0, stdio = "ignore" }) {
  const launch = await buildLaunch({ instancePath, installRoot, javaPath, launcherVersion, memoryMb });
  const child = spawn(launch.javaPath, launch.args, {
    cwd: launch.cwd,
    detached: true,
    stdio,
    windowsHide: false,
  });
  child.unref();
  return { pid: child.pid, versionId: launch.versionId, javaPath: launch.javaPath };
}
