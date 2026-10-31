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

The profile entry is a link, not a copy:

```
dsh-plugin-remote-access -> link:C:/Workspace/deepseek-harness/third_party/dsh-plugin-remote-access
```

So an edit here is the installed code. `index.js` (host half) is read when the plugin
mounts, so restart DSH after changing it; `client.js` needs a page refresh only.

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
  Cookie: dsh-ra-ok=<unlock cookie>      -> 200, accessCode '', hasAccessCode true
```

`WebSocket` upgrade with a forged cookie now answers `401`; the same upgrade with the
unlock cookie is forwarded and the upstream decides.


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

## Limits of the fix

- The upstream probe treats any answer other than 401/403 as "cookie accepted". That
  holds for this DSH (an unauthenticated request gets 401), but a deployment that
  redirects unauthenticated requests to a login page would make the probe too lenient.
- A verdict is cached for 30 seconds, so a cookie revoked upstream stays usable for
  at most that long.
- When the upstream is unreachable, a request that relies on the DSH cookie (rather
  than the unlock cookie) gets 401 after the 5 s probe timeout.
- If `rewriteHost` is false, the probe still rewrites Host, which can disagree with
  how the proxy forwards that deployment's traffic.


## Upstream

The upstream repository had no issue for the bypass when this fork was made.
The intended path is a single security commit on top of `v1.5.0` that does not
carry the localization commit.
