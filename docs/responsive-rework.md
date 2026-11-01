# Responsive rework — findings and plan (parked)

Status: **not implemented**. The user asked for a full responsive rework on 2026-11-02 and then
parked it ("nevermind, document as needed"). Two decisions are still open; see the end.

## What the current UI looks like

Captured on the Android 36 emulator (1080×2400, 420 dpi, debug build, page served from
`http://10.0.2.2:19388`).

| Width | Layout | Observations |
|---|---|---|
| 411 dp (portrait) | phone | Composer shows `+`, a truncated model name (`DeepSeek-V4.1-Flasl`), send. **No official permission control.** Our `Permissions: Workspace write` bar is full width under the composer. Two panel-toggle icons float at the top right. The hero (“Into the Unknown”) sits mid-screen with a large empty area above. The wrench/refresh pill overlaps content at the bottom left. |
| ~914 dp (landscape) | desktop | Left rail appears. The **official** permission chip appears (“Full access”, shield glyph) beside the model and effort. Our bar remains below, so two controls show different values. |

A tablet capture (1600×2560 at 240 dpi) returned the loading screen, so it is not evidence yet.

## Why the two permission controls disagree

- The official control renders the **session** projection (`permissions`); it exists only when a
  session record does, which is why a draft composer could not show it.
- Our chip (added earlier) renders the **deployment default** (`permission.defaultPreset`).
- In phone layout DSH's composer omits the permission slot entirely; at desktop widths it renders.
  So the contradiction appears exactly when the layout is wide enough for the official chip.

## Rework plan

1. **One permission control.** Pick one of:
   - drop our chip and accept “default lives in Settings → General → Permissions”;
   - keep a compact, clearly labelled “Default: …” control;
   - patch the DSH client so the official session picker renders in a new session (deepest).
2. **Composer**: one wrapping row; model name truncates with an ellipsis; permission becomes a
   compact chip; send stays pinned right.
3. **Vertical rhythm**: hero top-aligned with a max width; composer anchored to the bottom with
   safe-area padding.
4. **Chrome**: hide desktop-only panel toggles below 900 px; move the floating pill out of the
   content area or collapse it into the top bar.
5. **Breakpoints**: three tiers (≤480, 481–900, >900) instead of the single 900 px flip; prefer
   container queries over viewport media queries where the composer is embedded.
6. **Verification**: screenshots at 360 / 411 / 600 / 900 / 1200 px plus Maestro flows for drawer
   and composer states.

## Test-setup notes (reusable)

- **Load the page from a non-loopback origin.** With `127.0.0.1`, DSH treats the page as local:
  `data-ra-layout` never becomes `phone` and `window.__dshRaBack` never mounts, so every back and
  layout test misleads. From the emulator use `10.0.2.2:19388` (the host loopback alias).
- To let the emulator reach the proxy, temporarily bind loopback too:
  `allowCidrs += 127.0.0.0/8`, `listen += 127.0.0.1`; restore afterwards.
- Debug builds enable WebView remote debugging. Get the socket with
  `adb shell cat /proc/net/unix | grep webview_devtools`, forward it to `tcp:9222`, then run CDP
  expressions (`tmp/cdp-eval.mjs` in the workspace is the pattern used here).
- Changing `wm size` while the app runs can drop the devtools socket; re-derive it after a resize.

## State at parking

- Proxy bindings restored to tailnet-only (`100.119.144.14:19388`); default preset `workspace-write`.
- APK `1.5.0-local.5` (versionCode 21) delivered: `dist/dsh-remote-1.5.0-local.5.apk`, posted to
  Pulse `#apk-drops`.
- The permission chip and the back-gesture fix remain as committed; this document adds no code.
