# 03: Composer at compact

**What to build:** At 320, 360, 412 and 480 the composer shows every control without clipping:
attach, model, and send, plus the permission control in a draft (ticket 02). The model name
truncates with an ellipsis. Send is at least 40×40 CSS px and pinned to the right edge. The
four-chip stats row under the composer — turn count, tokens, cost, cache percent — is hidden
on compact and replaced by one icon button in the **session header actions**, not the composer
tool row: a 34 px button in that row pushed the model name into its icon state at 412. Tapping
the header button opens a popover listing all four values in full, read from the hidden row's
chips. Medium and wider keep the row and show no button.

**Blocked by:** 01 (evidence harness).

**Status:** in progress — 412 verified; 320/360/480/600 sweep pending.

- [ ] At 320, 360, 412 and 480 the document has no horizontal scroll and nothing in the composer overflows its box.
- [ ] Send is at least 40×40 and sits at the row's right edge.
- [ ] A truncated model name ends in an ellipsis, not a clipped glyph.
- [ ] Below 481 the stats row is hidden and one stats button sits in the header actions (30×30 minimum), adding no line.
- [ ] At 412 the model label stays visible, not collapsed to an icon.
- [ ] Tapping the button opens a popover with all four values, fully readable; an outside tap and Escape both close it.
- [ ] The popover stays inside the viewport and does not cover send.
- [ ] At 600 the original stats row is visible and no stats button is shown.
- [ ] Evidence for all four widths is filed using ticket 01's procedure.
