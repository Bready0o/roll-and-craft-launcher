import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import AdmZip from "adm-zip";

import { clearlyModern, javaCandidates } from "./config.js";

/**
 * Java discovery plus, for machines with no usable Java at all, a one-time
 * download of a Temurin 17 JRE under %LOCALAPPDATA%\OtherworldLauncher\jre.
 *
 * Forge 1.20.1 needs Java 17 or newer. Every place a JVM can plausibly live is
 * probed (see config.js/javaCandidates); anything that does not announce its
 * version in the path (jdk-17, java-runtime-gamma, ...) is verified with
 * `java -version`, so an old Oracle Java 8 from the javapath shim or from PATH
 * can never be returned by accident.
 */

const execFileP = promisify(execFile);

export const ADOPTIUM_URL =
  "https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jre/hotspot/normal/eclipse";
export const ADOPTIUM_PAGE = "https://adoptium.net/temurin/releases/?version=17";

/** Where this launcher keeps a downloaded runtime. */
export function installRoot() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "OtherworldLauncher", "jre", "temurin-17");
}

/** Runs `java -version` and parses the major version; -1 when unprobeable. */
export async function probeJavaMajor(javaPath) {
  try {
    const { stdout, stderr } = await execFileP(javaPath, ["-version"], { timeout: 6000, windowsHide: true });
    const m = `${stdout}${stderr}`.match(/version "(\d+)/);
    return m ? Number(m[1]) : -1;
  } catch (error) {
    const m = `${error?.stdout ?? ""}${error?.stderr ?? ""}`.match(/version "(\d+)/);
    return m ? Number(m[1]) : -1;
  }
}

/** Best existing candidate, probing the ones whose path does not announce 17+. */
export async function findJava({ preferred = "" } = {}) {
  if (preferred && fs.existsSync(preferred)) return preferred;
  for (const candidate of javaCandidates()) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    if (clearlyModern(candidate)) return candidate;
    if ((await probeJavaMajor(candidate)) >= 17) return candidate;
  }
  return "";
}

/** findJava, with a one-time Temurin 17 download as the last resort. */
export async function ensureJava({ preferred = "", onEvent = () => {} } = {}) {
  const found = await findJava({ preferred });
  if (found) return found;
  return downloadJava(onEvent);
}

export async function downloadJava(onEvent = () => {}) {
  const log = (text) => onEvent({ type: "log", text });
  const root = installRoot();
  const existing = findJavaExe(root);
  if (existing) return existing;

  const zipPart = `${root}.zip.part`;
  const tmpDir = `${root}.extract`;
  try {
    await fsp.mkdir(path.dirname(root), { recursive: true });
    log("no Java 17+ found on this machine - downloading a Temurin 17 JRE (about 45 MB, one time)");
    await downloadTo(ADOPTIUM_URL, zipPart, log);

    await fsp.rm(tmpDir, { recursive: true, force: true });
    const zip = new AdmZip(zipPart);
    zip.extractAllTo(tmpDir, true);

    // Flatten the archive's own top folder (jdk-17.x.y+z-jre/).
    const entries = await fsp.readdir(tmpDir, { withFileTypes: true });
    let inner = tmpDir;
    if (entries.length === 1 && entries[0].isDirectory()) inner = path.join(tmpDir, entries[0].name);
    const exe = findJavaExe(inner);
    if (!exe) throw new Error("the downloaded runtime contains no java.exe");

    await fsp.rm(root, { recursive: true, force: true });
    await fsp.rename(inner, root);
    await fsp.rm(tmpDir, { recursive: true, force: true });
    await fsp.rm(zipPart, { force: true });

    const major = await probeJavaMajor(path.join(root, "bin", "java.exe"));
    if (major < 17) throw new Error(`the downloaded runtime reports java ${major < 0 ? "??" : major}`);
    log(`java ${major} installed at ${root}`);
    return path.join(root, "bin", "java.exe");
  } catch (error) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(zipPart, { force: true }).catch(() => {});
    log(`java download failed: ${error?.message ?? error}`);
    log(`install Java 17 or newer yourself (${ADOPTIUM_PAGE}) and try again`);
    return "";
  }
}

async function downloadTo(url, target, log) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
  const total = Number(res.headers.get("content-length") || 0);
  const bytes = Buffer.from(await res.arrayBuffer());
  await fsp.writeFile(target, bytes);
  if (total > 0) log(`downloading Java: ${Math.round(total / 1048576)} MB`);
  else log(`downloading Java: ${Math.round(bytes.length / 1048576)} MB`);
}

function findJavaExe(dir) {
  try {
    if (!fs.existsSync(dir)) return "";
    const direct = path.join(dir, "bin", "java.exe");
    if (fs.existsSync(direct)) return direct;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const found = findJavaExe(path.join(dir, entry.name));
      if (found) return found;
    }
  } catch {
    /* unreadable dir */
  }
  return "";
}
