import { demo, loadLocal, openLauncher, saveSetting, syncNow } from "./api.js";
import { createCharacter } from "./character.js";
import { bytes, clockTime, el, isNewer, prettyDate, shortPath } from "./format.js";

// The packaged app runs inside WebView2 (native WinForms shell); a browser preview does not.
const desktop = typeof window !== "undefined" && window.chrome && window.chrome.webview ? window.chrome.webview : null;
if (desktop) {
  document.documentElement.classList.add("electron");

  const send = (message) => desktop.postMessage(JSON.stringify(message));

  const bind = (id, action) => {
    const node = document.getElementById(id);
    if (node) node.addEventListener("click", () => send({ action }));
  };
  bind("win-min", "minimize");
  bind("win-max", "maximize");
  bind("win-close", "close");

  desktop.addEventListener("message", (event) => {
    let message = event.data;
    if (typeof message === "string") {
      try { message = JSON.parse(message); } catch { return; }
    }
    if (message && message.event === "instance-changed") window.location.reload();
  });

  const edgeHit = (x, y, w, h) => {
    const b = 6;
    let hit = 0;
    if (y <= b) hit |= 1;
    else if (y >= h - b) hit |= 2;
    if (x <= b) hit |= 4;
    else if (x >= w - b) hit |= 8;
    if (hit === 1) return 12;
    if (hit === 2) return 15;
    if (hit === 4) return 10;
    if (hit === 8) return 11;
    if (hit === 5) return 13;
    if (hit === 9) return 14;
    if (hit === 6) return 16;
    if (hit === 10) return 17;
    return 0;
  };

  document.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    const target = event.target;
    const interactive =
      target && target.closest && target.closest("button, a, input, textarea, select, [contenteditable], .no-drag");
    if (interactive) return;
    const hit = edgeHit(event.clientX, event.clientY, window.innerWidth, window.innerHeight);
    if (hit) {
      event.preventDefault();
      send({ action: "resize", hit });
      return;
    }
    if (target && target.closest && target.closest(".top")) {
      event.preventDefault();
      if (event.detail === 2) send({ action: "maximize" });
      else send({ action: "drag" });
    }
  });
}

const $ = (id) => document.getElementById(id);

const locateInstance = () => {
  if (desktop) desktop.postMessage(JSON.stringify({ action: "pick-instance" }));
};

const ui = {
  app: $("app"),
  packName: $("pack-name"),
  typeline: $("typeline"),
  vitals: $("vitals"),
  recent: $("recent"),
  play: $("play"),
  playLabel: $("play-label"),
  locate: $("locate"),
  sync: $("sync"),
  playerName: $("player-name"),
  status: $("status"),
  state: $("state"),
  settings: $("settings"),
  popover: $("popover"),
  popoverBody: $("popover-body"),
  canvas: $("viewer"),
  viewWrap: document.querySelector(".viewer-wrap"),
};

const state = { data: null, pending: false, changed: 0, phase: "idle", character: null };

function sizeParts(n) {
  const mb = (n || 0) / 1048576;
  if (mb >= 1024) return { num: (mb / 1024).toFixed(1), unit: "GB" };
  return { num: mb >= 100 ? String(Math.round(mb)) : mb.toFixed(1), unit: "MB" };
}

function vital(label, value, unit, delta, tone) {
  const cell = el("div", "vital");
  cell.append(el("dt", null, label));
  const dd = el("dd", null, value);
  if (unit) dd.append(el("small", null, unit));
  cell.append(dd);
  const d = el("div", "delta", delta);
  if (tone) d.dataset.tone = tone;
  cell.append(d);
  return cell;
}

/** Three facts decide the task: what version, how big, how current. */
function renderVitals(d) {
  const { num, unit } = sizeParts(d.overlay.bytes);
  const installed = d.overlay.installedVersion;
  const feedVersion = d.feed?.version ?? null;
  const deltaMb = ((d.overlay.bytes * 0.19) / 1048576).toFixed(1);

  ui.vitals.replaceChildren(
    vital("Addon", installed, null, state.pending ? `+${feedVersion}` : "current", state.pending ? "up" : "ok"),
    vital("Files", String(d.overlay.files), null, state.pending ? `${state.changed} changing` : "all match", state.pending ? "up" : "ok"),
    vital("Size", num, unit, state.pending ? `+${deltaMb} MB` : `${d.overlay.mods} jars`, state.pending ? "up" : undefined),
  );
}

function renderRecent(d) {
  const installed = d.overlay.installedVersion;
  const rows = [];

  const head = el("h2", null, "Last few releases");
  rows.push(head);

  if (state.pending && d.feed?.version) {
    const row = el("div", "rel");
    row.dataset.next = "true";
    row.append(el("dt", null, d.feed.version), el("dd", null, "Not downloaded yet"), el("time", null, "now"));
    rows.push(row);
  }

  for (const release of (d.changelog ?? []).slice(0, state.pending ? 2 : 3)) {
    const row = el("div", "rel");
    const note = release.notes?.[0]?.text ?? "No notes recorded";
    row.append(
      el("dt", null, release.version),
      el("dd", null, note.length > 96 ? `${note.slice(0, 93).trimEnd()}…` : note),
      el("time", null, prettyDate(release.date)),
    );
    rows.push(row);
  }

  ui.recent.replaceChildren(...rows);
}

function renderStatus(d) {
  const left = el("span");
  left.append(document.createTextNode(d.instance.path ? shortPath(d.instance.path, 56) : "instance not located"));

  const right = el("span", "push");
  right.textContent = "saves untouched · hand-off";

  ui.status.replaceChildren(left, right);
}

function renderPopover(d) {
  const rows = [
    ["instance", d.instance.path ?? "—"],
    ["account", d.identity ? `${d.identity.name}` : "not found"],
    ["feed", d.feed?.version ?? "no feed"],
    ["pack", d.packUrl ?? "local feed"],
    ["java", d.java.version ?? "not found"],
  ];
  const nodes = [];
  for (const [k, v] of rows) nodes.push(el("dt", null, k), el("dd", null, v));
  ui.popoverBody.replaceChildren(...nodes);
  if (desktop) {
    const btn = el("button", "locate", "Locate instance…");
    btn.type = "button";
    btn.addEventListener("click", (event) => { event.stopPropagation(); locateInstance(); });
    ui.popoverBody.append(btn);
  }

  // Memory for the game JVM. The pack is heavy: 8 GB is the recommendation,
  // and the setting beats whatever the instance profile says. Slider steps in
  // gigabytes; 0 means "no preference" (profile / 4 G default applies).
  const recommended = 8;
  const currentGb = d.memoryMb > 0 ? Math.max(1, Math.round(d.memoryMb / 1024)) : 0;
  const wrap = el("div", "memory-row");
  const label = el("dt", null, "memory");
  const value = el("dd", "memory-value", currentGb === 0 ? `default (rec. ${recommended} GB)` : `${currentGb} GB`);
  wrap.append(label);

  const slider = el("input", "memory-slider");
  slider.type = "range";
  slider.min = "0";
  slider.max = "16";
  slider.step = "1";
  slider.value = String(currentGb);
  slider.setAttribute("aria-label", "Memory for Minecraft");
  slider.addEventListener("input", () => {
    const gb = Number(slider.value);
    value.textContent = gb === 0 ? `default (rec. ${recommended} GB)` : `${gb} GB`;
  });
  slider.addEventListener("change", async () => {
    const gb = Number(slider.value);
    value.textContent = gb === 0 ? `default (rec. ${recommended} GB)` : `${gb} GB`;
    const saved = await saveSetting({ memoryMb: gb * 1024 });
    if (saved?.ok) {
      state.data = { ...state.data, memoryMb: gb * 1024 };
      setSync(gb === 0 ? `memory: launcher default` : `memory: ${gb} GB`, "up");
    } else {
      setSync(saved?.reason ?? "could not save memory setting", "warn");
    }
  });
  wrap.append(slider, value);
  ui.popoverBody.append(wrap);
}

function renderStateChip(d) {
  if (state.pending && d.feed?.version) {
    ui.state.hidden = false;
    ui.state.textContent = `${d.feed.version} available`;
    ui.state.dataset.synthetic = d.synthetic ? "true" : "false";
    if (d.synthetic) ui.state.textContent = `${d.feed.version} available · demo`;
  } else {
    ui.state.hidden = true;
  }
}

function setBusy(busy, label) {
  ui.play.dataset.busy = String(busy);
  ui.play.disabled = busy && state.phase === "sync";
  if (label) ui.playLabel.textContent = label;
}

function setSync(text, tone) {
  ui.sync.replaceChildren();
  const b = el("b", null, text);
  if (tone) b.dataset.tone = tone;
  ui.sync.append(b, el("br"), document.createTextNode(clockTime()));
}

async function runSyncAnimation(totalMs) {
  return new Promise((resolve) => {
    const start = performance.now();
    const frame = (now) => {
      const p = Math.min(1, (now - start) / totalMs);
      setSync(`dry run ${Math.round(p * 100)}%`, "up");
      if (p < 1) requestAnimationFrame(frame);
      else resolve();
    };
    requestAnimationFrame(frame);
  });
}

/**
 * Real sync: Cloudflare pack index -> packwiz -> prune -> state.
 * Only the latest line is shown, because packwiz is chatty; failures surface as
 * an error event and abort the launch instead of pretending it worked.
 */
async function runRealSync() {
  return syncNow((event) => {
    if (event.type === "log" || event.type === "phase") {
      const text = String(event.text ?? "").trim();
      if (text) setSync(text.length > 64 ? `${text.slice(0, 61)}…` : text, "up");
    } else if (event.type === "error") {
      setSync(event.text ?? "sync failed", "warn");
    } else if (event.type === "done") {
      setSync(`updated to ${event.version}`, "up");
    }
  });
}

async function activate() {
  if (state.phase !== "idle" || !state.data) return;
  const d = state.data;

  if (state.pending) {
    state.phase = "sync";
    setBusy(true, "Syncing");

    try {
      if (d.synthetic) {
        await runSyncAnimation(2100);
        setSync("dry run complete", "up");
      } else {
        await runRealSync();
      }

      // Re-read the machine state so the sheet shows what is actually installed now.
      state.data = await loadLocal();
      state.pending = false;
      state.changed = 0;
      renderVitals(state.data);
      renderStateChip(state.data);
      state.character?.cheer();
    } catch (error) {
      state.phase = "idle";
      setBusy(false, "Retry update");
      setSync(String(error?.message ?? error), "warn");
      return;
    }

    state.phase = "launch";
    setBusy(false, "Opening");
  } else {
    state.phase = "launch";
    setBusy(true, "Opening");
  }

  const result = await openLauncher();

  if (result.ok) {
    state.phase = "done";
    const viaLauncher = result.method === "launcher";
    const viaCurseForge = result.method === "curseforge";
    const direct = result.method === "minecraft" || viaLauncher || viaCurseForge;
    setBusy(false, direct ? "Starting Minecraft" : "Opened CurseForge");
    if (viaCurseForge) {
      // Bootstrap: no token of our own yet, so this launch rides through
      // CurseForge (which verifies files). Its launch gets harvested, so the
      // next Play is direct - say so, or the verification looks like a bug.
      setSync("first launch goes via CurseForge to sign you in - next Play is direct", "warn");
    } else {
      setSync(
        viaLauncher
          ? "launching via Minecraft Launcher"
          : direct
            ? `launching ${result.version ?? "Minecraft"}`
            : result.warning
              ? `CurseForge: ${result.warning}`
              : "handed off",
        direct ? "up" : "warn"
      );
    }
    state.character?.cheer();
    setTimeout(reset, 3200);
  } else {
    state.phase = "idle";
    setBusy(false, state.pending ? "Update & Play" : "Play");
    setSync(result.reason ?? "launcher not found", "warn");
  }
}

function reset() {
  if (!state.data) return;
  state.phase = "idle";
  setBusy(false, state.pending ? "Update & Play" : "Play");
  setSync(state.pending ? `${state.data.feed?.version} ready` : "up to date", state.pending ? "up" : undefined);
}

function wireChrome() {
  ui.settings.addEventListener("click", () => {
    const open = ui.popover.hidden;
    ui.popover.hidden = !open;
    ui.settings.setAttribute("aria-expanded", String(open));
  });

  document.addEventListener("click", (event) => {
    if (ui.popover.hidden) return;
    if (ui.popover.contains(event.target) || ui.settings.contains(event.target)) return;
    ui.popover.hidden = true;
    ui.settings.setAttribute("aria-expanded", "false");
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !ui.popover.hidden) {
      ui.popover.hidden = true;
      ui.settings.setAttribute("aria-expanded", "false");
    }
  });

  ui.play.addEventListener("click", activate);
}

function bootEntrance() {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      ui.app.dataset.entered = "true";
    });
  });
}

async function init() {
  wireChrome();
  if (ui.locate) ui.locate.addEventListener("click", locateInstance);

  const characterPromise = createCharacter({
    canvas: ui.canvas,
    wrap: ui.viewWrap,
    skinUrl: "/api/skin",
    skipIntro: new URLSearchParams(window.location.search).has("skipintro"),
    onMood: (mood) => {
      ui.app.dataset.mood = mood;
    },
  })
    .then((instance) => {
      state.character = instance;
      ui.canvas.classList.add("ready");
      return instance;
    })
    .catch((error) => {
      console.warn("character unavailable", error);
      ui.canvas.style.display = "none";
      const msg = document.createElement("p");
      msg.className = "status";
      msg.textContent = "Character unavailable";
      ui.viewWrap.append(msg);
      return null;
    });

  let data;
  try {
    data = await loadLocal();
  } catch (error) {
    ui.typeline.textContent = `Local state unavailable — ${String(error?.message ?? error)}`;
    return;
  }

  state.data = data;
  if (ui.locate) ui.locate.hidden = !(desktop && !(data.instance?.path && data.instance.exists));
  const installed = data.overlay.installedVersion;
  const feedVersion = data.feed?.version ?? null;
  // Hash mismatch counts as an update even when the version string was not bumped -
  // otherwise a forgotten bump makes the launcher say "up to date" and never sync.
  const pendingFiles = data.feed?.changedPaths?.length ?? 0;
  state.pending = pendingFiles > 0 || Boolean(feedVersion && isNewer(feedVersion, installed));
  state.changed = data.feed?.changedPaths?.length ?? (state.pending ? 2 : 0);

  // split "Otherworld [Dungeons & Dragons]" into title and qualifier
  const raw = data.instance.name ?? "Instance";
  const match = /^(.*?)\s*\[(.+)\]$/.exec(raw);
  const title = match ? match[1] : raw;
  const qualifier = match ? match[2] : "";

  ui.packName.textContent = title;
  ui.typeline.textContent = [
    qualifier,
    `Minecraft ${data.instance.minecraft ?? "1.20.1"}`,
    `Forge ${data.instance.forge ?? "47.4.20"}`,
    `${data.instance.jars} mods`,
  ]
    .filter(Boolean)
    .join(" · ");

  if (data.identity?.name) {
    const b = document.createElement("b");
    b.textContent = data.identity.name;
    ui.playerName.replaceChildren(b);
  } else {
    ui.playerName.textContent = "not signed in";
  }

  renderVitals(data);
  renderRecent(data);
  renderStatus(data);
  renderPopover(data);
  renderStateChip(data);
  reset();
  bootEntrance();

  if (data.feedError && data.packUrl) {
    setSync(data.feedError, "warn");
  }

  await characterPromise;
  state.character?.sync();
}

init();
