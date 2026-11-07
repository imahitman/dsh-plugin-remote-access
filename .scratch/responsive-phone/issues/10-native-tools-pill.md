# 10: Native tools pill as an edge handle

**What to build:** The shell's floating settings/reload pill collapses into a thin handle on
the screen edge. A tap expands it into the two buttons; an outside tap collapses it again.
Both functions survive: settings opens the server-address page and works offline, reload
re-opens the current page. The handle must not cover the composer's attach button, the
drawer's cost card, or send with the keyboard open. Ship a rebuilt, version-bumped APK and
install it on the test device.

**Blocked by:** None.

**Status:** implemented — handle built into `MainActivity`; APK `1.5.3-local.1` (versionCode 24)
compiles. On-device verification is open: the emulator had a debug-signed install, so the
release APK could not update it, and the reinstall lost the saved server address.

- [ ] At 412 portrait the collapsed handle does not overlap the composer's attach button.
- [ ] With the drawer open neither the handle nor its expanded capsule covers the cost card.
- [ ] With the keyboard open the expanded capsule does not cover send.
- [ ] A tap expands the capsule; an outside tap collapses it; settings and reload both work.
- [ ] On the error page the handle still opens settings.
- [ ] The APK is rebuilt with a higher version code, installed, and its screenshots filed.
