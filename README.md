# Roll & Craft — launcher

One-file Windows launcher for the **Otherworld Addon** modpack. It recognises the
player's account from the official Minecraft launcher's own cache, syncs the addon
overlay with packwiz, and starts the game directly — no other launcher in the loop.

## Build

```powershell
npm install
npm run build:exe
```

Produces `owbuild/Roll and Craft.exe` — a single file; players need nothing else
installed. `scripts/build-exe.mjs` does the whole pipeline:

1. `vite build` bundles the UI into `dist/`
2. the local API server plus all of `dist/` are baked into one CommonJS file with
   esbuild (`server/embedded.generated.js` — generated, gitignored)
3. a Node SEA blob is generated and injected into a copy of `node.exe` with postject
4. rcedit stamps the icon (built from `public/brand/`) and the version

- `OW_BUILD=<dir>` overrides the output directory.
- If `addon.json` and `CHANGELOG.md` sit next to the repo, they are embedded too
  (version stamp + in-app changelog). Without them the exe still builds and uses
  the `package.json` version.

## Developing the UI

```powershell
npm run dev        # http://localhost:5178
npm run build      # production bundle in dist/
```

`launcher.config.json` ships portable — machine paths are detected at request time
(CurseForge/vanilla launcher runtimes, registry JavaHome entries, vendor installs,
PATH; a Temurin 17 JRE is downloaded once when no Java 17+ exists anywhere). Point
`instancePath` at another instance and everything follows.

## Licences

- [game-icons.net](https://game-icons.net) icons by Lorc,
  [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) — full list in
  [`public/art/CREDITS.md`](public/art/CREDITS.md). The credit must travel with the app.
- Fonts: Literata, Archivo, Spline Sans Mono (SIL OFL).
