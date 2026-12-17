/**
 * electron-builder afterPack hook.
 *
 * Chromium's sandbox crashes at startup (0x80000003) on some Windows setups, so the
 * real Electron binary is renamed to "Roll and Craft Runtime.exe" and a tiny
 * launcher ("Roll and Craft.exe", compiled from electron/launcher.cs) starts it
 * with ELECTRON_DISABLE_SANDBOX=1. The published exe therefore still shows the
 * logo and works on a plain double-click.
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

exports.default = async function afterPack(context) {
  const appOutDir = context.appOutDir;
  const appDir = context.packager.projectDir;
  const productName = context.packager.appInfo.productFilename;

  const exe = path.join(appOutDir, `${productName}.exe`);
  const runtime = path.join(appOutDir, `${productName} Runtime.exe`);

  if (fs.existsSync(runtime)) {
    // Already processed on an earlier pass.
    return;
  }
  if (!fs.existsSync(exe)) {
    throw new Error(`afterPack: ${exe} not found`);
  }

  fs.renameSync(exe, runtime);

  const csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
  if (!fs.existsSync(csc)) {
    throw new Error("afterPack: csc.exe not found - cannot build the launcher wrapper");
  }

  const source = path.join(appDir, "electron", "launcher.cs");
  const icon = path.join(appDir, "build", "icon.ico");
  const tmp = path.join(os.tmpdir(), `rollcraft-launcher-${Date.now()}.exe`);

  try {
    // csc mis-parses /out: paths containing spaces, so build somewhere neutral first.
    execFileSync(csc, ["/nologo", "/target:winexe", `/win32icon:${icon}`, `/out:${tmp}`, source], {
      stdio: "inherit",
    });
    fs.copyFileSync(tmp, exe);
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  console.log(`  afterPack: launcher wrapper -> ${path.basename(exe)}, runtime -> ${path.basename(runtime)}`);
};
