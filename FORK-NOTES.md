# Local fork: security hardening

This checkout is a fork of [Mzy123l/dsh-plugin-remote-access](https://github.com/Mzy123l/dsh-plugin-remote-access),
based on tag `v1.5.0`. It exists because the upstream release has one verified
authentication bypass and two smaller gate defects. It is installed from
`C:\Workspace\deepseek-harness\third_party\dsh-plugin-remote-access` into the
`desktop` DSH profile as a linked bundle.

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
| `security: verify dsh-auth cookies before trusting them` | New `gate.authorizeStrict()`: a `dsh-auth-*` cookie counts only after the upstream itself answers non-401 to a replay. Verdicts are cached per cookie value for 30 s (max 64 entries). Used by `/config`, `/notify`, `/cache`, and WebSocket upgrades. |
| `security: make the access code write-only` | `GET /config` returns `accessCode: ''` and `hasAccessCode: true/false`. A patch may still set a new code; leaving it blank keeps the current one. |
| `security: require the gate on WebSocket upgrades` | `handleUpgrade` now calls `authorizeStrict` and answers `401` instead of proxying. HTTP and WS no longer diverge. |
| `security: compare access codes in constant time` | `sameSecret()` hashes both sides and uses `timingSafeEqual`. |

`authorize()` (pass-through traffic) is unchanged in intent: the upstream still
validates those requests, and the unlock cookie is now matched by exact name
rather than by substring.

## Reinstall / upgrade

```powershell
# after editing this checkout
# Settings → Plugins → dsh-plugin-remote-access → reinstall from this folder,
# or: dsh plugin --profile desktop add C:\Workspace\deepseek-harness\third_party\dsh-plugin-remote-access
```

Host-half changes (`index.js`) need a DSH restart; `client.js` changes need a page
refresh. Pulling upstream later: `git fetch origin && git rebase origin/main`,
then re-run the security commits over the new base.

## Verification

```
node tools/test-remote-access.mjs
node tools/test-client.mjs
node tools/check-config-schema.mjs
node tools/check-dsh-compat.mjs
```

Plus the live check: `GET /__remote_access__/config` with a forged
`dsh-auth-*` cookie must answer 401.

## Known remaining issue (not fixed here)

`matchAny()` compares IPv6 entries by text prefix, not by prefix bits. With
`allowCidrs: ["100.64.0.0/10"]` (this machine) it does not apply, because IPv4
matching uses exact integer arithmetic. A tailnet configured with an IPv6 range
should not rely on this fork until that is rewritten.

## Upstream

The upstream repository had no issue for the bypass when this fork was made.
The intended path is a single security commit on top of `v1.5.0` that does not
carry the localization commit.
