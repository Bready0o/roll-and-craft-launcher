# Roll & Craft — launcher

The desktop launcher for the **Otherworld Addon** modpack. One window: it recognises
you from your own machine, tells you whether your addon overlay is current, shows what
a pending release changes, and gets you into the game.

## Run it (dev)

```powershell
npm install
npm run dev          # http://localhost:5178
```

The dev server serves the UI and the same local API the packaged app uses. A portable
`launcher.config.json` ships in the repo with the paths left empty: at request time the
server detects the CurseForge/vanilla instance and a Java 17+ runtime the same way the
packaged app does, so nothing machine-specific is committed. Point `instancePath` at
another instance and everything follows. The direct-launch pipeline runs without the UI:

```powershell
npm run test:launch              # dry run: prints the full java command, token redacted
npm run test:launch -- --go      # actually starts the game
```

Review flags, appended to the URL:

| Flag | Shows |
|---|---|
| `?demo=update` | The "an update is waiting" state, with synthetic data marked `· demo` |
| `#skipintro` | Skips the walk-in, so the settled pose can be captured |
| `#walk` | Freezes the entrance mid-stride, to check the walk and the turn |
| `#asleep` | Drops straight into the doze-off state |

## Builds

| Command | Produces |
|---|---|
| `npm run dist:win` | Electron portable `.exe` (`app:config` → `vite build` → `electron-builder`; the `afterPack` hook swaps in the small C# wrapper from `electron/launcher.cs`, so the published exe shows the logo and survives the Chromium sandbox crash some Windows setups hit) |
| `npm run build:exe` | Single-file `.exe` via Node's Single Executable Application support: the server and the whole built UI are bundled with esbuild into one CommonJS file, injected into `node.exe` with postject, then patched with rcedit. No Node install needed to run it |
| `npm run app:config` | Refreshes `electron/app.config.json` (pack URL, account stores, addon/changelog text) from `launcher.config.json` |

`scripts/build-exe.mjs` writes `server/embedded.generated.js` at build time; it is
generated, so it stays out of git. Dev-only absolute paths never reach the packaged
exe: `make-app-config.mjs` keeps only portable (`%ENV%`) entries and the exe detects
instance and Java at runtime.

## What it reads from this machine

A small dev-server endpoint (`vite.config.js` → `/api/local`) reads these at request
time. Nothing is uploaded, and nothing outside the paths below is touched.

| Source | Used for |
|---|---|
| `%APPDATA%\.minecraft\launcher_accounts_microsoft_store.json`, CurseForge `Install\launcher_accounts.json` | Name and UUID, so the launcher knows who you are |
| `Install\launcher_msa_credentials.bin` | The signed-in Microsoft account. Decrypted with Windows DPAPI (current-user scope, never leaves the machine) only to mint a fresh Minecraft access token at launch |
| `addon.json` / `CHANGELOG.md` next to the pack config | Installed addon version and the three release rows |
| Cloudflare pack (`packUrl`) | Version, per-file hashes, and which files the new release drops |
| Instance `mods\*.jar` | Base pack jar count |
| `runtime\java-runtime-gamma` | Java version, in the details popover |

Java detection walks every place a JVM can plausibly live: the CurseForge and
vanilla launcher runtimes, the Windows registry's JavaHome entries, vendor installs
under Program Files (Adoptium, Zulu, Corretto, ...), the harvested CurseForge java,
and PATH. Anything that does not announce Java 17+ in its path is probed with
`java -version`, so an old Java 8 can never be picked. When a machine has no usable
Java at all, the launcher downloads a Temurin 17 JRE once
(`%LOCALAPPDATA%\RollAndCraft\jre` in the native exe, `%LOCALAPPDATA%\OtherworldLauncher\jre`
in the Node/electron builds) and remembers it in the user's `launcher.config.json`.

The character is `public/skin/skin.png` — the real skin resolved from the account UUID
through Mojang's session server. Replace that file to change the figure.

## What is real, and what is designed

Being precise about this matters more than looking finished.

- **Real:** identity detection, version comparison against the Cloudflare pack, file/size/jar
  counts, changelog parsing, java detection, the hand-off, and the **sync itself**: `/api/sync`
  runs packwiz against the published pack, streams its output, deletes files the new version
  dropped, and records what it installed in `<instance>/.launcher/state.json`.
- **Simulated:** `?demo=update` only — it fakes a release so the update state can be reviewed
  without publishing anything.
- **Real:** direct launch. Play does not hand off to another launcher: `server/launch.js` rebuilds
  the official launcher's java command from the instance's version JSON — inheritsFrom chain merge,
  OS rules, natives extraction, assets, JVM + game arguments — and `server/auth.js` decrypts the
  official launcher's DPAPI-protected account cache, refreshes the Microsoft token if it expired,
  then walks XBL → XSTS → `login_with_xbox` for a fresh access token. Verify without launching
  with `npm run test:launch`.

## The character

`skin3d` renders the model; the behaviour is ours (`src/director.js`), driven by one long-lived
`FunctionAnimation` so state changes damp rather than cut:

- walks in from off-stage on open, facing the direction of travel and turning to meet you, then waves
- breathes, shifts weight, follows your pointer, glances aside every 5–11 seconds
- after **26s** of stillness it gets drowsy; after **48s** it is asleep, with a nod-catch and
  `z z z` drifting up
- any pointer move, click or keypress wakes it with a small startle
- clicking the figure waves; handing off to the launcher cheers
- `prefers-reduced-motion` holds a neutral pose and suppresses all of it

`skin3d`'s own animations are unused: `WaveAnimation` sets `rotation.x` to `180` (radians, not
degrees) and flips the arm, and its idle is arm-sway only.

## Files

```
├─ index.html            the window
├─ launcher.config.json  portable paths; instance and Java are detected when empty
├─ vite.config.js        dev server, /api/local, /api/open-launcher
├─ src/                  the UI (main, character, director, api, format, styles)
├─ server/               the local API: sync, direct launch, auth, java detection
├─ electron/             the Electron shell + the C# launcher wrapper (launcher.cs)
├─ scripts/              build + self-test tooling
├─ public/brand          the ROLL & CRAFT mark
├─ public/art            dungeon backdrop, pattern, credits
├─ public/fonts          Literata, Archivo, Spline Sans Mono (self-hosted)
├─ public/skin           the rendered skin
└─ build/icon.ico        app icon (referenced by electron-builder and the window)
```

## Credits and licences

The background icon field is composed from **[game-icons.net](https://game-icons.net) icons by
Lorc**, used under **[CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)**. That credit has
to travel with the app — put a "Licences" line in the About screen before this ships anywhere.
Full list: [`public/art/CREDITS.md`](public/art/CREDITS.md).

Fonts are OFL (Literata, Archivo, Spline Sans Mono). The brand mark and dungeon backdrop were
supplied by the project.
