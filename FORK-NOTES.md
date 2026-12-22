# Local fork: security hardening

This checkout is a fork of [Mzy123l/dsh-plugin-remote-access](https://github.com/Mzy123l/dsh-plugin-remote-access),
based on tag `v1.5.0`. It exists because the upstream release has one verified
authentication bypass and two smaller gate defects. It is installed from
`C:\Workspace\deepseek-harness\third_party\dsh-plugin-remote-access` into the
`desktop` DSH profile as a linked bundle.

### Fourth round: loopback links

A chat link such as `http://127.0.0.1:5173/` names the computer. On a remote page it
resolves against the phone, so it opened nothing (and the Android shell blocks `window.open`
outright, so the tap did nothing at all). The remote page now takes that click over.

- The page asks `POST /__remote_access__/loop` for a destination. The answer is a per-port
  **mirror listener** on the host's own remote interface, plus a token bound to that
  scheme+port, the peer address and this run of the listener. The first visit trades the
  token for a cookie and redirects to the original path.
- A mirror is a real origin, not a path prefix under the remote entry. That is the whole
  point: a path prefix breaks every root-absolute URL a dev server emits (`/src/main.tsx`,
  `/@vite/client`) and cannot carry a WebSocket honestly. The cost is one listener per
  target port, capped (`loopbackMaxPorts`) and closed when idle (`loopbackIdleMinutes`).
- The cookie is signed with the same persisted secret and access code as the unlock cookie,
  names one port and one peer, and expires after 12 h; a listener restart voids it. A token
  for 5173 is refused by the mirror for 8080, and a leaked URL is useless from another
  address. HTTP and WebSocket both pass; the mirror keeps `Connection`/`Upgrade` for the
  handshake and pipeline the response so a dying target cannot hang the phone.
- Cookies are host-scoped in a browser, so a mirror origin receives the remote entry's
  cookies too: `dsh-ra-ok`, every `dsh-auth-*` and the mirror cookie itself are stripped
  before a request reaches the target. DSH's ticket is never sent to a target.
- Where it opens: the in-app Browser tab when that tab type exists (no popup, so it works in
  the Android shell too), then a new tab, then the current page.
- Off by default (`loopbackLinks: false`): it puts local services other than DSH in reach of
  the allowed subnet. `loopbackPorts` narrows it to a list.
- Links to the upstream port are answered as `sameOrigin` and need no mirror at all.
- Tested by 25 checks in `tools/test-remote-access.mjs` (token binding to port and peer,
  allowlist, 401 without the cookie, cookie stripping, Host/Origin rewrite, 302 handshake,
  WebSocket 101, plus four regression checks for the reviewed defects) and 9 in
  `tools/test-client.mjs` (interception, in-app tab, fallback, same-origin).
  `tools/e2e-loopback.mjs --verify` walks the whole chain against the live DSH.

### Second hardening round (after the first audit)

- The unlock cookie is per device and server-checked: `v2.<issued>.<nonce>.<mac>`, signed
  with `HMAC(secret, current access code)`, rejected after 30 days. Changing the access
  code now **signs every device out** — the earlier design deliberately did not, so a
  leaked cookie outlived every password change. Existing devices unlock once more.
- `/__remote_access__/permission` is answered 403 on the proxy mount: the default
  permission preset is host-wide, so only the computer changes it.
- A wrong access code blocks the address for 15 minutes after three misses (memory only);
  it no longer writes `denyCidrs`. Manual entries there stay authoritative.
- The proxy's config mount accepts appearance, cache and notification keys only; the
  upstream is pinned to loopback; the instance ticket is never appended for a non-loopback
  target.

### Third round: the remaining cheap fixes

- Status-file writes are coalesced (250 ms) and a stopped instance no longer writes one:
  a rejected request used to trigger a full render plus a synchronous write.
- `X-Forwarded-For` is replaced with the peer instead of appended; `X-Forwarded-Proto`
  follows the upstream protocol.
- An unauthenticated request may not push more than 1 MiB of body through the proxy.
- `GET /__remote_access__/unlock` answers 405 instead of being proxied.
- `withTicket()` edits the query parameter list, so `?a=1&token=X&b=2` stays `?a=1&b=2`
  instead of collapsing into `?a=1b=2`.
- The terminal catch of the unlock chain can no longer raise an unhandled rejection.

## Why the fork

A forged `Cookie: dsh-auth-x=1` header satisfied `gate.authorize()`, which trusted
the cookie **name** only. The plugin answers `/__remote_access__/config`,
`/notify` and `/cache` itself, so those requests never reached DSH and no other
component validated the cookie. Against the live instance, that returned the
access code in clear text to any peer inside the allowed range.

Reproduction before the fix, from a host inside `100.64.0.0/10`:

```
GET /__remote_access__/config            -> 401 {"ok":false,"error":"unauthorized"}
GET /__remote_access__/config
    Cookie: dsh-auth-forged=1            -> 200, config.accessCode = "<8 chars>"
```

## What changed

| Commit | Fix |
|---|---|
| `i18n: carry the English UI localization pass` | Keeps the English strings this profile already used. No logic change. |
| `security: close the forged-cookie gate bypass` | `authorizeStrict()` verifies `dsh-auth` cookies against the upstream; `/config`, `/notify`, `/cache` and WS use it. Config GET masks the code. WS upgrades require the gate. Constant-time code compare. |
| `security: close the two bypasses the first pass missed` | (1) Ticket auto-repair now needs the current ticket or the unlock cookie — a forged cookie name used to mint a real session through it. (2) Plugin endpoints match on the normalized path, and the whole `/__remote_access__/` namespace is refused over HTTP and WS. (3) Socket `error` handler attached before the first WS await. (4) The probe replays the whole Cookie header. (5) Probe accepts only 2xx/3xx, caches definitive answers only, keys by upstream, honours `rewriteHost`, caps in-flight probes and evicts the oldest verdict. (6) Blank `accessCode` in a patch means keep; `clearAccessCode: true` clears. (7) `/notify` bails out if the client vanished during the probe. |

`authorize()` (pass-through traffic) is unchanged in intent: the upstream still
validates those requests. The ticket repair is the only place that injects a
credential, so it now demands one that can be checked without the upstream.

## Reinstall / upgrade

The profile entry is a link, not a copy:

```
dsh-plugin-remote-access -> link:C:/Workspace/deepseek-harness/third_party/dsh-plugin-remote-access
```

So an edit here is the installed code. `index.js` (host half) is read when the
plugin mounts, so reinstall or restart DSH after changing it; `client.js` needs a
page refresh only.

If dshmarket offers `1.5.0` again, it is the upstream package, not this fork. Do not
let it overwrite the link: remove the entry first, or reinstall from this folder and
re-apply the commits.

Pulling upstream later: `git fetch origin && git rebase origin/main`, then re-apply the
security commit (the localization commit will conflict on any file upstream also
translated).

## Live verification (2026-10-31, this machine)

```
GET /__remote_access__/config
  no cookie                              -> 401
  Cookie: dsh-auth-forged=1              -> 401   (was 200 + access code)
  Cookie: dsh-auth-nope=1                -> 401
  Cookie: <real dsh-auth cookie>         -> 200, accessCode '', hasAccessCode true
  Cookie: dsh-auth-stale=1; <real>       -> 200   (whole Cookie header replayed)
  Cookie: dsh-ra-ok=<unlock cookie>      -> 200, accessCode '', hasAccessCode true
  Cookie: xdsh-ra-ok=<unlock cookie>     -> 401   (exact name)

GET / with Cookie: dsh-auth-forged=1     -> 200 unlock page, no Set-Cookie, no 303
GET /__remote_access__/./config          -> 401
GET /__remote_access__/%2e/config        -> 401
GET /__remote_access__/presence          -> 404   (namespace never proxied)
```

`WebSocket` upgrade with a forged cookie answers `401`; with a real cookie (or the
unlock cookie) it is forwarded and the upstream decides.

## Android shell build

The APK in this fork is built locally from `android/`, not the upstream release.

- Toolchain: JDK 21 (Corretto), Gradle 8.13, Android SDK platform 35, build-tools 36.0.0
  (already what `app/build.gradle` pins).
- Behaviour change: the system back gesture never uses WebView history. It closes the
  in-page overlays (drawer, right panel, settings), then backgrounds the app. Upstream
  1.4.1 stepped back through page history before backgrounding.
- `targetSdk 34`, not 35: Android 15 forces edge-to-edge for apps targeting 35, and this
  shell has no inset handling, so the WebView drew under the status bar. Target 34 keeps
  the legacy "system bars reserve space" behaviour. `compileSdk` stays 35.
- Version: `versionCode 21`, `versionName 1.5.0-local.5`.
- Launcher icon: the DeepSeek whale, generated from the desktop app's `resources/icon.png` (1024 px) into every density plus the adaptive foreground.
- Signing key: `android/dsh-remote-local.jks` with `android/keystore.properties`
  (both gitignored). This is **not** the upstream key, so Android refuses to install the
  first build over the released app — uninstall the old DSH once. Later builds signed
  with the same key install as updates. Keep the `.jks`.
- Output: `android/app/build/outputs/apk/release/app-release.apk`; a copy is kept at
  `C:\Workspace\deepseek-harness\dist\dsh-remote-1.5.0-local.5.apk`.
- Debug builds enable `WebView.setWebContentsDebuggingEnabled` (release builds do not), so a
  test build can be inspected over CDP (`adb forward` to `webview_devtools_remote_<pid>`).

## Default permission chip (fork addition)

> **2026-12-22:** the remote composer now hides this inline chip (and the stock model and
> permission triggers) on both phone and remote desktop layouts. The same pickers are reached
> from the native `+` list's **Permission** and **Model** entries. The endpoint and host-side
> permission logic below are unchanged.

DSH renders its permission picker only when a session projection exists, so a brand-new
session cannot choose write access. The fork adds a `Permissions: …` chip in the composer:

- Read: `GET /__remote_access__/permission` (catalog + current default). Guarded by the
  same strict gate as `/config`.
- Write: the client's `remote.settings.mutate('permission', defaultPreset)`, the official
  path. Writing through the Host service from the plugin's own fiber fails with
  `HMR transactions cannot be nested`, so the host endpoint is read-only in practice.
- The client declares `remote.settings` in its `inject`; without that declaration the
  namespace is absent (`ctx.remote.settings` undefined).
- Verified on the Android 36 emulator: menu shows Read-only / Workspace write / Full access /
  Auto, choosing one changes the chip and the Host's `permission.defaultPreset`.

## Remote composer and phone chrome (2026-12-22)

- `REMOTE_CSS` in `client.js` is the shared remote-phone + remote-desktop chrome. Its selectors
  are scoped to `html[data-ra-layout]`; local pages never get that attribute or the style tag.
  It turns the composer into one grid row (`+` left, input centre, send right) by making the
  native `.row` wrapper `display: contents`.
- The inline permission/model slots are hidden only to move their entry points: DSH's own `+`
  listbox already contains **Permission** and **Model**, and those open the official pickers.
  Both were exercised on phone and desktop; no settings were changed.
- Keep `REMOTE_CSS` **before** `phoneCss(...)` in the style tag's text. The conservative
  `phoneCss` split can end in an incomplete `@media` block on desktop; rules appended after it
  are swallowed by the CSS parser. `tools/check-phone-css-scope.mjs` now validates both
  `PHONE_CSS` (phone-scoped) and `REMOTE_CSS` (remote-wide) templates.
- Phone-only additions in `PHONE_CSS`: single-line header controls moved into the task-progress
  row and hidden while a native picker overlaps; message action rows hidden with long-press
  action sheet + swipe-left timestamp; 44px invisible hit areas on `+`/send; short localized
  phone placeholder for the editable composer; phone draft cap `min(6em, 24dvh)`.
- `syncRemoteChrome()` runs on both remote layouts (desktop sync is now scheduled too) to update
  the `+` accessible name and the phone-only short placeholder. It leaves an inert composer
  alone, so the workspace chooser keeps DSH's own "Choose a workspace to start" instruction
  instead of rendering a clipped input placeholder on Android WebView. `syncOverlayChrome()`
  toggles `data-ra-overlay-open` for visible native dialogs/listboxes/menus.
- Evidence for the change lives in the workspace at
  `.scratch/remote-access-messenger-composer/` (four required cells, picker routes, gestures,
  320px and `review-fixes.md`). Mobile evidence is Playwright Chrome at 412×845 touch because
  the Android emulator was not available. The follow-up Android 1.5.8-local.1 emulator run
  caught the broken inert placeholder. `.scratch/remote-access-emulator/` holds the before
  capture, the DevTools probe, and an after capture of the active `Message…` state; the inert
  chooser guard is covered by the client DOM-stub checks, not by a second real-device capture.
  The Android native tools handle still overlaps content near the vertical centre of the
  viewport; that predates the composer change.

## Back gesture verification

Tested on a genuinely remote page (`http://10.0.2.2:19388` from the emulator):

- drawer open → back closes it, app stays in the foreground;
- model popover open → back closes it, app stays;
- nothing open → back backgrounds the app (no WebView history).

The earlier "back backgrounds with the drawer open" finding was a test artifact: connecting
through `127.0.0.1` makes DSH treat the page as **local**, so the phone layout and
`window.__dshRaBack` never mount. Use a non-loopback host for remote-UI tests.

Build command:

```
$env:JAVA_HOME="$env:USERPROFILE\scoop\apps\corretto21-jdk\current"
$env:ANDROID_HOME="$env:LOCALAPPDATA\Android\Sdk"
C:\Workspace\deepseek-harness\tmp\gradle-8.13\bin\gradle.bat -p android assembleRelease --no-daemon
```


## Verification

```
node tools/test-remote-access.mjs   # 267 checks
node tools/test-client.mjs          # 68 checks
node tools/check-config-schema.mjs  # 14 checks
node tools/check-dsh-compat.mjs     # needs an unpacked DSH runtime
```

## Known remaining issue (not fixed here)

`matchAny()` compares IPv6 entries by text prefix, not by prefix bits. With
`allowCidrs: ["100.64.0.0/10"]` (this machine) it does not apply, because IPv4
matching uses exact integer arithmetic. A tailnet configured with an IPv6 range
should not rely on this fork until that is rewritten.

## Operational trap: no listener when the tailnet is late (upstream behaviour)

Observed 2026-11-02: config said `enabled: true`, Tailscale was up, DSH was up, and
nothing listened on `19388`. The status file said `Remote access URL: (not generated
yet)`.

Cause: `start()` binds only the local interface addresses that fall inside
`allowCidrs` at that moment. If Tailscale has no address yet when DSH starts (boot
order, reconnect), the address list is empty and nothing retries when the interface
appears. Saving the config or remounting the plugin runs `start()` again.

Recovery (no restart of DSH needed):

1. reload the bundle (`plugin_manager` remove + install), or save the settings page;
2. confirm a listener exists: `Get-NetTCPConnection -State Listen -LocalPort 19388`;
3. confirm the status file has a URL line again.

A proper fix is a short retry while no listener exists, or re-running `start()` when the
interface set changes. **This fork now does the former**: while no allowed address exists it
rescans the interfaces every 5 s and starts listening the moment one appears (see the README
diagnostics section, `No allowed local address yet`).

## Limits of the fix

- The upstream probe treats only 2xx/3xx as "cookie accepted". That holds for this
  DSH; a deployment that serves its login page with 200 would make the probe too
  lenient.
- A verdict is cached for 30 seconds, so a cookie revoked upstream stays usable for
  at most that long.
- When the upstream is unreachable, a request that relies on the DSH cookie (rather
  than the unlock cookie) gets 401 after the 5 s probe timeout.
- Clearing the access code from the settings UI is not wired yet: the page can set a
  new code, and `clearAccessCode: true` clears it through the endpoint or the JSON
  file. `hasAccessCode` is returned for a future hint in the page.


## Docs

- [`docs/responsive-rework.md`](docs/responsive-rework.md) — parked responsive-rework findings,
  the six-item plan, and the emulator/CDP test notes, including the loopback-origin trap.

## Upstream

The upstream repository had no issue for the bypass when this fork was made.
The intended path is a single security commit on top of `v1.5.0` that does not
carry the localization commit.
