import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/**
 * The official Minecraft launcher keeps the player's Microsoft account in
 * launcher_msa_credentials.bin, protected with Windows DPAPI for the current user
 * (launcher_msa_credentials.bin). We decrypt it locally and use the same chain the
 * launcher uses:
 *
 *   MSA access token (scope mbi_ssl, or refreshed with the cached refresh token)
 *     -> Xbox user.authenticate (RPS)
 *     -> XSTS authorize for rp://api.minecraftservices.com/
 *     -> Minecraft login_with_xbox -> Minecraft access token + profile
 *
 * Nothing is sent anywhere except Microsoft/Xbox/Minecraft's own endpoints.
 */

const MSA_CLIENT_ID = "00000000402b5328"; // the official Minecraft launcher's Xbox Live id
const MSA_SCOPE = "service::user.auth.xboxlive.com::mbi_ssl";
const MSA_TOKEN_URL = "https://login.live.com/oauth20_token.srf";

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function runPowerShell(script) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const { stdout } = await execFileP(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { maxBuffer: 32 * 1024 * 1024, windowsHide: true, timeout: 30000 }
  );
  return stdout;
}

async function readCredentialJson(file) {
  const script = [
    "Add-Type -AssemblyName System.Security;",
    `$b=[IO.File]::ReadAllBytes(${psQuote(file)});`,
    "$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
    "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($p))",
  ].join(" ");
  return JSON.parse(await runPowerShell(script));
}

/** Writes a refreshed token back so the official launcher stays in sync too. */
async function writeCredentialJson(file, store) {
  const cacheDir = path.join(process.env.LOCALAPPDATA || process.env.TEMP || ".", "RollAndCraft", "cache");
  await fsp.mkdir(cacheDir, { recursive: true });
  const tmpJson = path.join(cacheDir, `msa-${process.pid}.json`);
  await fsp.writeFile(tmpJson, JSON.stringify(store), "utf8");
  const script = [
    "Add-Type -AssemblyName System.Security;",
    `$text=[IO.File]::ReadAllText(${psQuote(tmpJson)},[Text.Encoding]::UTF8);`,
    "$bytes=[Text.Encoding]::UTF8.GetBytes($text);",
    "$enc=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
    `$tmp=${psQuote(`${file}.tmp`)};`,
    "[IO.File]::WriteAllBytes($tmp,$enc);",
    `Copy-Item -LiteralPath ${psQuote(file)} -Destination ${psQuote(`${file}.bak`)} -Force -ErrorAction SilentlyContinue;`,
    `Move-Item -LiteralPath $tmp -Destination ${psQuote(file)} -Force;`,
  ].join(" ");
  try {
    await runPowerShell(script);
  } finally {
    await fsp.rm(tmpJson, { force: true }).catch(() => {});
  }
}

function formatXalExpiry(ms) {
  const iso = new Date(ms).toISOString(); // 2026-12-15T14:09:00.385Z
  return iso.replace(/\.(\d{3})Z$/, ".$1" + "0000Z"); // 2026-12-15T14:09:00.3850000Z
}

function findMsaEntry(store) {
  const creds = store.credentials?.[store.activeUserXuid];
  if (!creds) return null;
  for (const [key, value] of Object.entries(creds)) {
    if (!/\.Msa\./i.test(key)) continue;
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      continue;
    }
    const tokens = Array.isArray(parsed?.access_tokens) ? parsed.access_tokens : [];
    const token = tokens.find(
      (t) => typeof t?.access_token === "string" && /user\.auth\.xboxlive\.com/i.test(t.scopes || "")
    );
    if (!token) continue;
    const expiresAt = Date.parse(token.xal_expires || "");
    return {
      accessToken: token.access_token,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
      refreshToken: parsed.refresh_token || "",
    };
  }
  return null;
}

function updateMsaEntries(store, accessToken, refreshToken, expiresAt) {
  const creds = store.credentials?.[store.activeUserXuid];
  if (!creds) return false;
  let changed = false;
  for (const [key, value] of Object.entries(creds)) {
    if (!/\.Msa\./i.test(key)) continue;
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed.access_tokens)) continue;
    for (const token of parsed.access_tokens) {
      if (typeof token?.access_token !== "string") continue;
      token.access_token = accessToken;
      token.xal_expires = formatXalExpiry(expiresAt);
    }
    if (refreshToken) parsed.refresh_token = refreshToken;
    creds[key] = JSON.stringify(parsed);
    changed = true;
  }
  return changed;
}

async function refreshMsaToken(refreshToken) {
  const body = new URLSearchParams({
    client_id: MSA_CLIENT_ID,
    scope: MSA_SCOPE,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const res = await fetch(MSA_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`MSA token refresh failed (${res.status})`);
  const data = await res.json();
  if (!data.access_token) throw new Error("MSA token refresh returned no access token");
  const expiresIn = Number(data.expires_in) || 86400;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

async function xstsFromMsa(accessToken) {
  const xblRes = await fetch("https://user.auth.xboxlive.com/user/authenticate", {
    method: "POST",
    headers: { "content-type": "application/json", "x-xbl-contract-version": "1", accept: "application/json" },
    body: JSON.stringify({
      Properties: { AuthMethod: "RPS", SiteName: "user.auth.xboxlive.com", RpsTicket: accessToken },
      RelyingParty: "http://auth.xboxlive.com",
      TokenType: "JWT",
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!xblRes.ok) throw new Error(`Xbox user authentication failed (${xblRes.status})`);
  const xbl = await xblRes.json();

  const xstsRes = await fetch("https://xsts.auth.xboxlive.com/xsts/authorize", {
    method: "POST",
    headers: { "content-type": "application/json", "x-xbl-contract-version": "1", accept: "application/json" },
    body: JSON.stringify({
      Properties: { SandboxId: "RETAIL", UserTokens: [xbl.Token] },
      RelyingParty: "rp://api.minecraftservices.com/",
      TokenType: "JWT",
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!xstsRes.ok) throw new Error(`Xbox XSTS authorization failed (${xstsRes.status})`);
  const xsts = await xstsRes.json();
  const uhs = xsts.DisplayClaims?.xui?.[0]?.uhs;
  if (!xsts.Token || !uhs) throw new Error("Xbox XSTS response was incomplete");
  return { xsts: xsts.Token, uhs };
}

function pickCachedXsts(store) {
  const xuid = store.activeUserXuid;
  const creds = xuid ? store.credentials?.[xuid] : null;
  if (!creds) throw new Error("No Xbox account is signed in to the Minecraft launcher");
  const userKey = Object.keys(creds).find((key) => /User/i.test(key));
  if (!userKey) throw new Error("The launcher credential cache has no user token");
  const inner = JSON.parse(creds[userKey]);
  const tokens = Array.isArray(inner?.tokens) ? inner.tokens : [];
  const minecraft = tokens.find(
    (t) => t.RelyingParty === "rp://api.minecraftservices.com/" && t.IdentityType === "Xtoken"
  );
  const token = minecraft?.TokenData?.Token;
  const uhs = minecraft?.TokenData?.DisplayClaims?.xui?.[0]?.uhs;
  if (!token || !uhs) throw new Error("The Minecraft launcher has no Minecraft-services token");
  return { xsts: token, uhs };
}

const cache = new Map();

/** Exchange the launcher's cached account for a Minecraft access token + profile. */
export async function getMinecraftAuth(installRoot) {
  const cached = cache.get(installRoot);
  if (cached && cached.expiresAt - 120000 > Date.now()) return cached;

  const files = [];
  if (installRoot) files.push(path.join(installRoot, "launcher_msa_credentials.bin"));
  if (process.env.APPDATA) files.push(path.join(process.env.APPDATA, ".minecraft", "launcher_msa_credentials.bin"));

  let store = null;
  let fileUsed = null;
  let lastError = null;
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = await readCredentialJson(file);
      if (parsed?.activeUserXuid) {
        store = parsed;
        fileUsed = file;
        break;
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (!store?.activeUserXuid) {
    throw lastError ?? new Error("No Microsoft account is signed in to the Minecraft launcher");
  }

  let session = null;
  let msaError = null;

  const msa = findMsaEntry(store);
  if (msa) {
    try {
      let accessToken = msa.accessToken;
      let expiresAt = msa.expiresAt;
      if (!expiresAt || expiresAt - 60000 <= Date.now()) {
        if (!msa.refreshToken) {
          throw new Error("The launcher's Microsoft token expired and no refresh token is cached");
        }
        const refreshed = await refreshMsaToken(msa.refreshToken);
        accessToken = refreshed.accessToken;
        expiresAt = refreshed.expiresAt;
        if (updateMsaEntries(store, accessToken, refreshed.refreshToken, expiresAt)) {
          await writeCredentialJson(fileUsed, store).catch(() => {});
        }
      }
      session = await xstsFromMsa(accessToken);
    } catch (error) {
      msaError = error;
    }
  }

  if (!session) {
    try {
      session = pickCachedXsts(store);
    } catch (error) {
      msaError = msaError ?? error;
    }
  }
  if (!session) {
    throw new Error(
      `Minecraft session expired: ${msaError?.message ?? "sign in with the official Minecraft launcher once"}`
    );
  }

  const loginRes = await fetch("https://api.minecraftservices.com/authentication/login_with_xbox", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ identityToken: `XBL3.0 x=${session.uhs};${session.xsts}` }),
    signal: AbortSignal.timeout(20000),
  });
  if (!loginRes.ok) throw new Error(`Minecraft login failed (${loginRes.status})`);
  const login = await loginRes.json();
  if (!login.access_token) throw new Error("Minecraft login returned no access token");

  const profileRes = await fetch("https://api.minecraftservices.com/minecraft/profile", {
    headers: { authorization: `Bearer ${login.access_token}`, accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (!profileRes.ok) throw new Error(`Minecraft profile unavailable (${profileRes.status})`);
  const profile = await profileRes.json();

  const auth = {
    accessToken: login.access_token,
    uuid: String(profile.id || "").replace(/-/g, ""),
    name: profile.name,
    xuid: store.activeUserXuid,
    expiresAt: Date.now() + (Number(login.expires_in) || 3600) * 1000,
  };
  cache.set(installRoot, auth);
  return auth;
}
