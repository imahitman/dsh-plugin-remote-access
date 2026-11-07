# 10: Native tools pill as an edge handle

**What to build:** The shell's floating settings/reload pill collapses into a thin handle on
the screen edge. A tap expands it into the two buttons; an outside tap collapses it again.
Both functions survive: settings opens the server-address page and works offline, reload
re-opens the current page. The handle must not cover the composer's attach button, the
drawer's cost card, or send with the keyboard open. Ship a rebuilt, version-bumped APK and
install it on the test device.

**Blocked by:** None.

**Status:** in progress — `1.5.6-local.1` (versionCode 27). Collapsed, expanded, settings, and
reload are verified on the emulator. Drawer, keyboard, and error-page checks remain.

Evidence (`docs/evidence/2026-11-07/`):

- `handle-collapsed.png` — 14×48 dp handle, 24 dp in from the edge; composer untouched.
- `handle-expanded.png` — tap opens the settings/reload capsule beside the handle.
- `handle-on-unlock-page.png` — handle present on the unlock page.
- `handle-settings.png` — the wrench opens the shell's server-address page.
- handle-reload.png — the arrow reloads the page (loading screen captured).
- handle-drawer-open.png — drawer open: the cost card at the bottom is clear of the handle.

- [x] At 412 portrait the collapsed handle does not overlap the composer's attach button.
- [x] With the drawer open neither the handle nor its expanded capsule covers the cost card (`handle-drawer-open.png`).
- [ ] With the keyboard open the expanded capsule does not cover send.
- [x] A tap expands the capsule; an outside tap collapses it; settings and reload both work.
- [ ] On the error page the handle still opens settings.
- [x] The APK is rebuilt, installed on the emulator, and its screenshots filed.

Note: the handle sits 24 dp from the left edge, outside the system back-gesture inset; at 0 dp
the edge tap was consumed by the back gesture and the page closed.

