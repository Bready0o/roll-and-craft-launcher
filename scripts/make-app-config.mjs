/**
 * Bakes the runtime defaults into what the packaged app reads at startup.
 *
 *   node scripts/make-app-config.mjs
 *
 * Produces electron/app.config.json: the pack URL, the account stores, and the
 * addon/changelog text. Dev-only absolute paths are dropped - the app detects the
 * instance and Java on the player's machine instead.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(APP, "..");

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

const source = readJson(path.join(APP, "launcher.config.json")) ?? {};
const addon = readJson(path.join(ROOT, "addon.json")) ?? {};

let changelog = "";
try {
  changelog = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
} catch {
  changelog = "";
}

// Only portable entries belong in the shipped config: %ENV% placeholders or relative
// paths. Any absolute path here is a leftover from the developer's machine.
const portable = (list) =>
  (Array.isArray(list) ? list : []).filter(
    (value) =>
      typeof value === "string" &&
      value.length > 0 &&
      (value.startsWith("%") || (!/^[A-Za-z]:[\\/]/.test(value) && !value.startsWith("/"))),
  );

const payload = {
  config: {
    instanceName: source.instanceName ?? "",
    instancePath: "",
    packUrl: source.packUrl ?? "",
    installerJar: "",
    feedPath: "",
    addonJsonPath: "",
    changelogPath: "",
    overlaySourcePath: "",
    javaPath: "",
    accountStores: portable(source.accountStores),
    launcherExes: portable(source.launcherExes),
  },
  addon,
  changelog,
};

fs.writeFileSync(
  path.join(APP, "electron", "app.config.json"),
  `${JSON.stringify(payload, null, 2)}\n`,
  "utf8",
);

const packUrl = payload.config.packUrl || "(unset - the launcher will report the pack unreachable)";
console.log(`  app.config.json written   packUrl: ${packUrl}`);
console.log(`  addon ${addon.version ?? "?"}, changelog ${changelog.length} chars`);
