# AGENTS.md

Guidance for coding agents working on **Gorka**, a Derail Valley mod forked from
Remote Dispatch 2.10. Read `HANDOFF.md` first — it is the detailed code map,
API list, dev loop and known pitfalls.

## What this project is

A UnityModManager mod (C#, `netstandard2.0`) plus an embedded web UI (Leaflet).
The mod runs an HTTP server inside the game and serves a dispatcher map with
cars, junctions, routes, jobs, destination marks and train info.

- Mod id / assembly: `Gorka` / `Gorka.dll`
- Default port: `7255`
- Deploy folder: `<Derail Valley>/Mods/Gorka`
- Log prefix: `[Gorka]`
- C# namespace: `DvMod.Gorka`

## Repository layout

- `src/Gorka/` — main mod assembly
  - `Main.cs`, `Settings.cs`
  - `Data/` — game data snapshots (`CarData`, `RailTracks`, `StationData`,
    `TrainInfo`, `DestinationFiles`, `JobData`, `PlayerData`)
  - `Engine/` — `RailRouter`, `Updater`, `CarUpdater`, `LocoControl`,
    `JunctionPatches`, `JunctionSafety`, `HumpYard`, `HumpRouting`
  - `Server/` — `HttpServer`, `Session`, `AsyncSet`
  - `Shims/` — reflection bridge to DVSignals
  - `frontend/` — `index.html`, `main.js`, `style.css`, icons (embedded in DLL)
- `src/Gorka.Signals/` — optional Signals bridge assembly, built with the mod
  and loaded by reflection only when the DVSignals mod (1.1.x) is installed
- `src/build/`, `src/dist/` — build output (gitignored)
- `src/package.ps1`, `src/Directory.Build.Targets` — packaging and deploy
- `src/smoke-test.ps1` — HTTP smoke test against a running game
- `src/release.ps1` — release helper (bump versions + build; `-Publish` to upload)
- `src/ROUTE-FEATURE.md` — feature history (Russian)
- `src/HANDOFF.md` — full handoff/code map (Russian)

## Build / test / deploy

```powershell
cd Q:\My AI Project\DV-Gorka\src

# Release build (also creates dist/Gorka.zip)
dotnet build Gorka\Gorka.csproj -c Release

# Debug build (auto-deploys to <DvInstallDir>\Mods\Gorka)
dotnet build Gorka\Gorka.csproj -c Debug
```

Notes:
- `src/Directory.Build.props` is gitignored and must contain `DvInstallDir`
  pointing at the Derail Valley install.
- SDK 8.0.404 here does not support `.slnx`; build the `.csproj` directly.
- `Gorka.Signals` uses reflection over DVSignals 1.1.x (`Signals.Game.dll` /
  `Signals.Common.dll`) and compiles without DVSignals installed. The build
  copies `Gorka.Signals.dll` to `build\` alongside `Gorka.dll`.
- After changing frontend files, rebuild: assets are embedded resources.
- Delete `*.cache` in the deploy folder after replacing the DLL.

Run the game for a live test:

```powershell
$env:DERAIL_VALLEY_DEV='1'
Start-Process "Q:\Steam\steamapps\common\Derail Valley\DerailValley.exe" `
  -ArgumentList "-continueGame:FreeRoam" `
  -WorkingDirectory "Q:\Steam\steamapps\common\Derail Valley"
```

Map: `http://Dek:555@localhost:7255/` (credentials from `Settings.xml`).
Logs: `%LOCALAPPDATA%Low\Altfuture\Derail Valley\Player.log`.

## Critical invariants

- **All Unity API access must run on the main thread** via
  `Updater.RunOnMainThread`. Calling Unity from the HTTP thread crashes the
  game on Build 99.
- Do not enable Gorka and RemoteDispatch at the same time: their Harmony
  patches target the same methods.
- Junction branch tracks (`junction.branches`) are not valid route endpoints.
- Route search must reject paths that cross the same junction twice.
- A switch occupied by cars must never be thrown (manual, route or hump) —
  `JunctionSafety`; the hump exempts only the pushed cut and the loco on the
  approach track.
- Only the dispatcher who started a hump may control/stop it; another hump
  (main/extra) is refused if it shares the start track or route switches.
- `MultiplayerCompatibility` is `Host`: Gorka is installed on the host only;
  clients open `http://<host-ip>:7255/` in a browser and do not run the mod.
- Releases are never published without the user's explicit permission.
- Handbrake, Route and Train Info modes are mutually exclusive.
- `frontend/main.js` is ~108 KB; prefer targeted edits and verify syntax after.

## Code style

- 4 spaces, no tabs; braces on the same line as control statements.
- C# naming: PascalCase methods/properties, camelCase parameters/locals,
  `_camelCase` private fields.
- Group `using` statements: standard, third-party, project.
- Prefer explicit null checks; nullable reference types are enabled.
- Wrap risky operations in try/catch and log with a descriptive message.
- Document public methods with XML comments; keep inline comments brief.
- JavaScript uses tabs (match the existing `main.js` style).

## Syntax safety checklist

- Never `replaceAll` a multi-line span without precise boundary matching.
- After an edit, re-read the affected file to confirm syntax integrity.
- Check for duplicated blocks after large replacements.
- Build before deploying; frontend syntax errors only show up in the browser.
