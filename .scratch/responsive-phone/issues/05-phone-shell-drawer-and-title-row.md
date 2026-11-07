# 05: Phone shell: drawer and compact chrome

**What to build:** At 320–480 the drawer is a fixed 280 px — at 320 that leaves 40 px (12.5 %)
visible behind it. Every row stays on one line with an ellipsis, and open/close works from the
scrim, the hamburger and Escape.

Compact chrome is one decision (2026-11-07, revised): keep the session tabs, hide the header
title text, and hide the Chat/Trajectory row. The title and the tabs say the same thing, and
the tab chips switch sessions directly. DSH collapses the header's 76 px min-height when its
tabs row is gone, so the header reduces to its action row (workspace, more, panel, stats).
Trajectory is not reachable on the phone after this; that is accepted.

**Blocked by:** 01 (evidence harness).

**Status:** in progress — chrome verified on the emulator (411 CSS). The 320 drawer checks are
open.

- [ ] At 320 the open drawer leaves at least 12% of the viewport visible behind it.
- [ ] Every drawer row is one line, ellipsizes its title, and is at least 44 px high.
- [ ] Open and close work from the scrim, the hamburger and Escape; the scrim covers the page.
- [x] Session tabs stay visible on compact; the header title text is hidden.
- [x] The Chat/Trajectory row is hidden; the header collapses to its action row.
- [x] The hamburger and new-session actions still work.
- [x] The action row is one icon row: the "Open in File Explorer" split (desktop-only), the
  "Creator mode" label, and the empty tab-row height are gone. Measured header height 76 → 46
  CSS px; the row keeps subagents, the job status, stats, and more.
- [ ] At 320 the action row does not overlap itself and its rightmost control is reachable.
