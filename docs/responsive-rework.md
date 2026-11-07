# Responsive rework — implementation notes

Status: **implemented 2026-11-05** (client-only, inside `client.js` → `PHONE_CSS` and the
layout controller). Originally parked on 2026-11-02; this pass ships the parts that were
measurable at 412×845 and leaves the rest listed under "Open".

Target and acceptance criteria: [responsive-spec.md](./responsive-spec.md). This file records
what shipped and why; the spec defines what "done" means.

## What shipped

| Area | Before (412 dp) | After |
|---|---|---|
| Composer trailing row | Model name clipped mid-glyph (`DeepSeek-V4.1-Flasl`); send sat ~100 px from the right edge | Model name ellipsizes; send pinned right |
| Permission control | Full-width row of `Permissions: …` under the composer, plus a second chip beside the official picker on desktop | New chat only: the official picker when DSH renders it, otherwise one control in the composer tool row (shield icon on phone, text chip on desktop). No plugin control in sessions. |
| Session header | Two desktop panel icons (`Open right sidebar`, `Expand bottom panel`) | Bottom-panel toggle hidden; one icon left |
| Scroll arrows | Floating up/down pair overlapped the transcript text | Hidden on compact/medium tiers |
| Wide content | Tables, `pre`, images could push past the centre column | Tables scroll horizontally, `pre` scrolls, media is capped at 100 % |
| Width tiers | One 720 px flip | `data-ra-tier` = compact (≤480) / medium (481–720) / wide (>720) on `<html>` |

The permission chip fix is two-part: it is only created when the endpoint returned a value
(`current`), and on phone it is appended to the composer slot on every pass instead of racing
the model button (the old code inserted it into the model row when that button existed, and
appended it under the card when it did not — the same control appeared in two places).

Verified visually at 412 dp: composer row, header icons, permission row. The table/`pre`/
media rules and the scroll-arrow hiding are code-level only — no long table or code block was
rendered in this pass, and the arrow labels were not read back.

## Evidence

Screenshots taken with the REA Playwright browser at 412×845 @ 2.625 (the Android
emulator that had the "before" captures was lost mid-pass):

- empty state: send pinned right, no permission row;
- drawer: 281 px, no overlap;
- session view: header shows one panel icon, transcript and question card fit;
- settings: tab strip still scrolls horizontally (see Open item 2).

Measured before the change (Android WebView, 411 dp): composer card `x=16 w=373`,
model button `w=152` showing `DeepSeek-V4.1-Flasl` (cut mid-glyph, no ellipsis), send
`x=250` (107 px short of the card edge), permission row `w=393` (`Permissions: …`), two
header icon buttons at `x=336` and `x=372`.

## Open

1. **Permission preset config was invalid.** `permission.defaultPreset: auto` was rejected by
   the host's preset catalog, which also failed new-session creation
   (`failed to create session: permission unknown default preset "auto"`). Set to
   `workspace-write` on 2026-11-06; the endpoint answers 200 and the pill shows the value.
   Switch to `read-only` or `danger-full-access` in the profile patch if the posture changes.
2. **Settings tab strip** still scrolls horizontally. The strip itself is this plugin's
   earlier settings rework (`flex-direction: row; overflow-x: auto`). A `flex-wrap: wrap`
   attempt did not reflow the inner track (verified with a temporary outline: the outer
   list matched, the cells did not wrap), so it was dropped rather than shipped dead.
3. **Native floating pill** (wrench + reload) belongs to the Android shell, not the page.
   It overlaps the composer's `+` and the drawer's cost card on 411 dp. It is not in the
   DOM, so CSS cannot move it.
4. **Top tab strip** comes from `dsh-better-sidebar`; it still renders a tab chip on phone.
   Hiding it would also hide its hamburger, which is the drawer entry point.
5. **Per-turn stats row** (turns / tokens / cost / percent) still ellipsizes each chip on
   411 dp: `1 turns 5 ste…`, `397K tok …`, `Co…`. It is driven by `performanceUsage:
   detailed`; switching the profile to `default` hides the row. A layout fix needs the row's
   own DOM contract, which was not captured this pass.
6. **Hero vertical rhythm** in the empty state is unchanged (composer stays centred).

## Test-setup notes (reusable)

- **Load the page from a non-loopback origin.** With `127.0.0.1`, DSH treats the page as
  local: `data-ra-layout` never becomes `phone` and `window.__dshRaBack` never mounts.
- The remote proxy listens on the tailnet address; a desktop browser can open
  `http://100.119.144.14:19388/` directly and unlock once with the access code.
- For scripted checks, REA's `capture_browser_scenario` can unlock, open the drawer and
  screenshot; `data-ra-tier` and the injected stylesheet can be confirmed by adding a
  temporary `outline` rule (done once while validating this pass).
- The Android emulator (`dsh-test` AVD) needs to be started outside the DSH file sandbox;
  it is the only way to see the native pill and true safe-area insets.
