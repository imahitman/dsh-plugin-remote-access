# 13: Composer input cap

**What to build:** A long message stops growing the input box at `min(8 lines, 40 % of the
visual viewport)`; beyond that the input scrolls inside itself. With the keyboard closed the
transcript keeps at least half the viewport, and send stays visible at the cap. The 40 % is
measured against the visual viewport, so an open keyboard lowers the cap instead of hiding the
transcript.

**Blocked by:** 03 (composer row), 04 (keyboard visual-viewport handling).

**Status:** ready-for-agent

- [ ] A 20-line draft grows the input only to the cap and then scrolls inside it.
- [ ] At 412 with the keyboard closed, the transcript keeps at least 50 % of the viewport.
- [ ] With the keyboard open the cap recomputes and send stays visible.
- [ ] No horizontal scroll appears at any draft length.
- [ ] The four required cells pass, and the change is reviewed.
