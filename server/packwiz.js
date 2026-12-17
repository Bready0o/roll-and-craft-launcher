import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

/**
 * Drives packwiz-installer: it reads pack.toml, resolves every entry in index.toml
 * (plain files and `.pw.toml` metafiles that point at Modrinth), downloads what is
 * missing, verifies hashes and writes the files.
 *
 * We fetch the installer jar directly from GitHub *Releases* rather than using
 * packwiz-installer-bootstrap. The bootstrap re-checks `api.github.com` for a new
 * version on every run, and that endpoint returns 403 once the unauthenticated
 * rate limit is hit - which takes the whole launcher down with it. Releases URLs
 * are static, so a pinned version plus a pinned hash is both simpler and safer.
 */

export const INSTALLER_VERSION = "v0.5.14";
export const INSTALLER_URL = `https://github.com/packwiz/packwiz-installer/releases/download/${INSTALLER_VERSION}/packwiz-installer.jar`;
export const INSTALLER_SHA256 =
  "c9f646908d340d84773948a9a7d98bc1dae250d35e1016dc6e2b8459760b5598";

/** Download the installer once and verify it; reuse the cached copy afterwards. */
export async function ensureInstaller(jarPath, { fetchImpl = fetch, log = () => {} } = {}) {
  try {
    const st = fs.statSync(jarPath);
    if (st.size > 1_000_000) return jarPath;
  } catch {
    /* not cached yet */
  }

  await fsp.mkdir(path.dirname(jarPath), { recursive: true });
  log(`fetching packwiz-installer ${INSTALLER_VERSION}`);

  const res = await fetchImpl(INSTALLER_URL, { redirect: "follow" });
  if (!res.ok) throw new Error(`installer download failed (HTTP ${res.status})`);

  const bytes = Buffer.from(await res.arrayBuffer());

  // It is a jar, i.e. a zip.
  if (bytes.length < 100_000 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error("installer download is not a jar");
  }

  const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  if (digest !== INSTALLER_SHA256) {
    throw new Error(
      `installer hash mismatch: expected ${INSTALLER_SHA256}, got ${digest}. ` +
        "Refusing to run it - either GitHub served something else, or a new version was published " +
        "and INSTALLER_VERSION/INSTALLER_SHA256 need updating together.",
    );
  }

  // Write atomically, then fall back to the temp directory if the configured
  // location is blocked (EPERM/EACCES) by a policy or another process.
  const fallback = path.join(os.tmpdir(), "RollAndCraft", "packwiz-installer.jar");
  const targets = [jarPath];
  if (path.resolve(fallback).toLowerCase() !== path.resolve(jarPath).toLowerCase()) targets.push(fallback);

  let lastError = null;
  for (const target of targets) {
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(tmp, bytes);
      await fsp.rename(tmp, target);
      log(`installer saved (${Math.round(bytes.length / 1024)} KB)`);
      return target;
    } catch (error) {
      lastError = error;
      await fsp.rm(tmp, { force: true }).catch(() => {});
      log(`could not save installer to ${target}: ${error.message}`);
    }
  }
  throw lastError;
}

/**
 * Runs `java -jar packwiz-installer.jar -g <pack.toml>` with the instance as the
 * working directory - packwiz resolves every path relative to cwd.
 */
export function runPackwiz({ javaPath, jarPath, packUrl, cwd, onLine }) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(javaPath)) {
      reject(new Error(`java not found at ${javaPath}`));
      return;
    }
    if (!fs.existsSync(cwd)) {
      reject(new Error(`instance folder not found: ${cwd}`));
      return;
    }

    // The jar's default main() is `RequiresBootstrap`, which refuses to run when it was
// not launched by the bootstrapper. `link.infra.packwiz.installer.Main` is the real
// entry point and is explicitly supported "if you have your own update mechanism".
    const child = spawn(javaPath, ["-cp", jarPath, "link.infra.packwiz.installer.Main", "-g", packUrl], {
      cwd,
      windowsHide: true,
      // packwiz asks questions on stdin when it wants a decision; a closed stdin
      // would hang the launcher forever, so give it EOF.
      stdio: ["ignore", "pipe", "pipe"],
    });

    const tail = [];
    const handle = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        tail.push(line);
        if (tail.length > 40) tail.shift();
        onLine?.(line.trimEnd());
      }
    };

    child.stdout?.on("data", handle);
    child.stderr?.on("data", handle);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const lines = tail.map((l) => l.trim()).filter(Boolean);
      const nonStack = lines.filter((l) => !/^at\s/.test(l));
      const hasFailure = nonStack.some((l) => /Failed to download|Exception|denied|EPERM|EACCES/i.test(l));
      const detailLines = hasFailure ? nonStack.slice(-5) : lines.slice(-4);
      const detail = detailLines.length ? `: ${detailLines.join(" | ")}` : "";
      const locked = /AccessDeniedException|EPERM|EACCES|Access is denied/i.test(lines.join("\n"));
      const hint = locked
        ? " (the files could not be written - if this launcher was opened from a sandbox/chat preview, close it and run the .exe directly from Explorer)"
        : "";
      reject(new Error(`packwiz exited with ${code}${detail}${hint}`));
    });
  });
}
