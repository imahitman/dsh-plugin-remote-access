# 06: Transcript pass

**What to build:** Long transcript content stays inside the centre column at 320–480. Tables
scroll inside their own box, code blocks scroll without widening the page, images cap at the
column width, diagrams fit or scroll without clipped labels, tool cards wrap, and status
lines end in an ellipsis instead of cutting mid-sentence. A fixture prompt that produces the
wide content is checked in at `tools/fixtures/transcript-prompt.txt`.

**Blocked by:** 01 (evidence harness).

**Status:** in progress — table, code block, and status CSS shipped. The 412 fixture capture shows
the table scrolling inside its box and the code block on one line, cut at the edge with its own
horizontal scroll. Status ellipsis still needs a long-status capture.

- [x] At 412 a session with a 6-column table and a 120-character code line has no document horizontal scroll.
- [x] The table scrolls inside its own box (3 of 6 columns visible; the page did not widen; on-device scrollbar in 	ranscript-scrollbars-device.png).
- [x] Code blocks stay on one line with their own horizontal scroll (`docs/evidence/2026-11-07/transcript-table-code-412.png`).
- [ ] Status lines end with an ellipsis (flow item + button + label can now shrink; not captured with a long status).
- [ ] Diagram labels are not clipped at 360.
- [ ] Images and tool cards verified at 360.
- [x] The fixture prompt is checked in so the session can be rebuilt.

