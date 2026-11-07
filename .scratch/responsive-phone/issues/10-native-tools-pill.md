# 10: Native tools pill as an edge handle

**What to build:** The shell's floating settings/reload pill collapses into a thin handle on
the screen edge. A tap expands it into the two buttons; an outside tap collapses it again.
Both functions survive: settings opens the server-address page and works offline, reload
re-opens the current page. The handle must not cover the composer's attach button, the
drawer's cost card, or send with the keyboard open. Ship a rebuilt, version-bumped APK and
install it on the test device.

**Blocked by:** None.

**Status:** in progress — handle and gesture exclusion built (`1.5.4-local.1`, versionCode 25);
collapsed state verified on the emulator; expand/collapse not verified there because the shared
emulator hands focus to another app on edge taps.

Evidence (`docs/evidence/2026-11-07/`):

- `handle-collapsed.png` — the 14×48 dp handle at the middle-left edge; the composer's attach
  button is at the bottom, untouched.
- `handle-on-unlock-page.png` — the handle is present on the server-rendered unlock page.

- [x] At 412 portrait the collapsed handle does not overlap the composer's attach button.
- [ ] With the drawer open neither the handle nor its expanded capsule covers the cost card.
- [ ] With the keyboard open the expanded capsule does not cover send.
- [ ] A tap expands the capsule; an outside tap collapses it; settings and reload both work.
  The emulator switched to another app on each edge tap, so this is unverified; the handle now
  declares a `SystemGestureExclusionRect` so taps do not become the back gesture.
- [ ] On the error page the handle still opens settings.
- [x] The APK is rebuilt with a higher version code and installed on the emulator.

Open: verify expansion on the phone, or on an emulator that is not in use by another app.
