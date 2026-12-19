# Startup performance

How to measure how fast the desktop app starts and how large it is, and what is known about slow first launches.

## Measure startup

Package the app (`pnpm --filter @buildwarden/desktop exec electron-builder --win --dir` after `electron-vite build` and `pnpm build:web`), then run:

```bash
pnpm benchmark:startup apps/desktop/release/win-unpacked/BuildWarden.exe --runs=5
```

The populated scenario adds 5,000 completed runs and 2,000 chats to the isolated warm profile. Content timing waits for a successful first snapshot and the page inside its Suspense boundary. Earlier measurements based on the shell alone may understate that time.

Each run starts the packaged archive with a fresh profile and prints, in milliseconds from the main process's first module:

| Field | Moment |
| --- | --- |
| `readyMs` | Electron's `ready` event |
| `windowMs` | first window paint from `ready-to-show` or browser paint timing when available |
| `contentMs` | the first page committed to the DOM after hydration, independent of paint |
| `interactiveMs` | the page answers within 50 ms, so typing is not held up by startup work |
| `refreshMs` | median time for one of five consecutive snapshot reads after startup, including Electron transfer and decoding, excluding the React update (populated profile only) |

The scenarios are a fresh profile without the compile cache (`disabled`), the same profile again (`disabled-warm-profile`), and a fresh profile that fills the compile cache (`cold`) before a second start reuses it (`warm`). With `--runs=N` each line is the median of N runs.

The window stays hidden during the benchmark. Process creation and the time before the main process runs its first module are not included; see [Slow first launch on Windows](#slow-first-launch-on-windows) for why that matters.

### Windows comparison, December 2026

Five alternating runs per build on the same machine, using the packaged archives with Electron's executable as described below. The baseline was `630ace6d`. Both builds used the same benchmark script, which suppresses registration of the installed app's deep links.

| Median elapsed time | Baseline | Updated |
| --- | ---: | ---: |
| Fresh profile to interactive | 469 ms | 337 ms |
| Empty warm profile to interactive | 244 ms | 244 ms |
| Populated profile to first page | 480 ms | 368 ms |
| Populated profile to interactive | 1,178 ms | 380 ms |
| Populated snapshot read | 71 ms | 62 ms |

The fixture puts all 5,000 completed runs in the sidebar's recent window. The largest gain came from mounting only nearby pages of a long list. Profiles with fewer recent runs should see a smaller gain. The benchmark does not measure Git operations, provider response time or sustained streaming.

## Check bundle sizes

```bash
pnpm check:size
```

compares the built bundles with the limits in `scripts/bundle-size-limits.json`: the main and preload bundles, the JavaScript the renderer loads before its first page, the renderer CSS and, when the app is packaged, `app.asar` (its limit is per target platform, since the archive holds that platform's native modules; the platform comes from the output folder electron-builder wrote, such as `win-unpacked`, so a Windows package built on Linux is checked against the Windows limit). CI runs it after the build. When a change grows the app on purpose, run `node scripts/check-bundle-size.mjs --update` to reset the limits to the current sizes plus 5%, and commit the file.

`--update` only changes the limits of what is built locally, so it leaves the `app.asar` limit of every other platform as it was. CI packages for Linux, so a change that grows the archive also needs a new `appAsar-linux` limit: package for Linux (for example in WSL) and run `--update` there, or take the value from CI, whose failing size check prints the limit to set for each archive that grew. Do the same for any other platform you package.

## Slow first launch on Windows

The first start of a newly built `BuildWarden.exe` can take several seconds (about 8 s was observed) before any app code runs, while later starts take well under a second. The time is spent before the main process starts, so the app cannot shorten it.

Windows reputation checks can delay unsigned builds. With Smart App Control on, Windows asks the cloud about the file on its first start, which costs the delay, and can block it instead: `Start-Process` then reports that "an application control policy has blocked this file", and Node's `spawn` fails with `UNKNOWN`. The `Microsoft-Windows-CodeIntegrity/Operational` event log shows the block (events 3033 and 3077). Whether Smart App Control is on is in `HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy`, value `VerifiedAndReputablePolicyState` (0 off, 1 on, 2 evaluation).

### Windows signing

Set the Windows release secrets `WIN_CSC_LINK` (base64-encoded PFX) and `WIN_CSC_KEY_PASSWORD` (its password). The same environment variables work with local Windows builds. Keep both out of the repository. With a certificate, the release workflow verifies the package, app executable and unpacked node-pty binaries using the Windows SDK. Verification failure stops artifact upload. Without a certificate the workflow warns and preserves unsigned builds.

Measure first launch on a newly signed package separately from the in-process benchmark. Signing alone does not guarantee a specific launch time.

For benchmarks on a machine that blocks the build, copy `release/win-unpacked` elsewhere and replace `BuildWarden.exe` with `node_modules/electron/dist/electron.exe` of the same Electron version, renamed. It starts the same `resources/app.asar`, still counts as packaged, and Windows already knows the file. The figures above were measured this way.
