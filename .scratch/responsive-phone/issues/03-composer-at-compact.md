# 03: Composer at compact

**What to build:** At 320, 360, 412 and 480 the composer shows every control without clipping:
attach, model, and send, plus the permission control in a draft (ticket 02). The model name
truncates with an ellipsis. Send is at least 40×40 CSS px and pinned to the right edge. The
four-chip stats row under the composer — turn count, tokens, cost, cache percent — is hidden
on compact and replaced by one small stats button in the composer tool row, beside the attach
button, so it adds no line. Tapping it opens a popover listing all four values in full. Read
them from the hidden row's chips: CSS ellipsis truncates the rendering, not the DOM text.
Medium and wider keep the row and show no button.

**Blocked by:** 01 (evidence harness).

**Status:** ready-for-agent

- [ ] At 320, 360, 412 and 480 the document has no horizontal scroll and nothing in the composer overflows its box.
- [ ] Send is at least 40×40 and sits at the row's right edge.
- [ ] A truncated model name ends in an ellipsis, not a clipped glyph.
- [ ] Below 481 the stats row is hidden and one stats button sits in the tool row with a 44×44 hit area, adding no line.
- [ ] Tapping the button opens a popover with all four values, fully readable; an outside tap and Escape both close it.
- [ ] The popover stays inside the viewport and does not cover send.
- [ ] At 320 the tool row fits attach, the stats button, the model and send without overflow.
- [ ] At 600 the original stats row is visible and no stats button is shown.
- [ ] Evidence for all four widths is filed using ticket 01's procedure.
