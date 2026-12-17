/**
 * End-to-end test of the direct-launch pipeline. `node scripts/launch-test.mjs`
 *
 * Dry run (default): detects the instance, resolves the version chain, checks
 * every library, exchanges a fresh Minecraft token through the launcher's own
 * account cache, and prints the java command with the token redacted.
 *
 * `--go`: actually spawns the game, logging stdout/stderr to
 * <instance>/.launcher/last-launch.log.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildLaunch } from "../server/launch.js";
import { detectInstallRoot } from "../server/config.js";

const appDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const configPath = process.env.OW_CONFIG ?? path.join(appDir, "launcher.config.json");
const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
const go = process.argv.includes("--go");
const quiet = process.argv.includes("--quiet");

const instancePath = cfg.instancePath;
const installRoot = cfg.installPath || detectInstallRoot(instancePath);

console.log("instance:    ", instancePath, fs.existsSync(instancePath) ? "(found)" : "(MISSING)");
console.log("install root:", installRoot, installRoot ? "(found)" : "(MISSING)");
console.log("java:        ", cfg.javaPath, fs.existsSync(cfg.javaPath) ? "(found)" : "(MISSING)");
console.log();

const launch = await buildLaunch({
  instancePath,
  installRoot,
  javaPath: cfg.javaPath,
  launcherVersion: cfg.version ?? "0.12.2",
});

// Print every arg, but keep the fresh access token out of the transcript.
const printable = launch.args.map((arg, i) =>
  launch.args[i - 1] === "--accessToken" ? `${String(arg).slice(0, 6)}…<redacted>` : arg,
);

const memory = launch.args.find((a) => a.startsWith("-Xmx")) ?? "";
console.log("version id:  ", launch.versionId);
console.log("main class:  ", launch.mainClass);
console.log("classpath:   ", `${launch.classpathCount} jars`);
console.log("memory:      ", memory);

if (quiet) {
  console.log(); // the full command stays in the dry-run output below
} else {
  console.log("\ncommand (dry):");
  for (const arg of printable) console.log(`  ${arg}`);
}

if (!go) {
  console.log("\ndry run only — pass --go to start the game");
  process.exit(0);
}

const logPath = path.join(instancePath, ".launcher", "last-launch.log");
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const out = fs.openSync(logPath, "w");
const child = spawn(launch.javaPath, launch.args, {
  cwd: launch.cwd,
  detached: true,
  stdio: ["ignore", out, out],
  windowsHide: false,
});
child.unref();
fs.closeSync(out);
console.log(`\ngame spawned (pid ${child.pid})`);
console.log(`log: ${logPath}`);
