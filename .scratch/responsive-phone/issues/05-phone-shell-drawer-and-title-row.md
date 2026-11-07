# 05: Phone shell: drawer and one title row

**What to build:** At 320–480 the drawer is a fixed 280 px — at 320 that leaves 40 px (12.5 %)
visible behind it. Every row stays on one line with an ellipsis, and open/close works from the
scrim, the hamburger and Escape. The top chrome shows one session title instead of two:
today the tab chip in the top bar and the header title below it show the same session name.
On compact the duplicate tab chip is hidden, while the header title and its actions stay.
Hamburger and new-session remain reachable.

Why the tab chip and not the header title: the header title is the authoritative one and
ellipsizes cleanly, while the tab chip cuts mid-word and carries a close button that is easy
to hit by accident. Session switching stays available in the drawer; tab switching is a
desktop affordance. If phone tab switching turns out to matter more, swap the choice: keep
the chip and hide only the header title text, keeping its action cluster.

**Blocked by:** 01 (evidence harness).

**Status:** ready-for-agent

- [ ] At 320 the open drawer leaves at least 12% of the viewport visible behind it.
- [ ] Every drawer row is one line, ellipsizes its title, and is at least 44 px high.
- [ ] Open and close work from the scrim, the hamburger and Escape; the scrim covers the page.
- [ ] Only one session title is visible at 360 and 412.
- [ ] Hiding the duplicate title does not break the hamburger or new-session actions.
