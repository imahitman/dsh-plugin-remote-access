# 06: Transcript pass

**What to build:** Long transcript content stays inside the centre column at 320–480. Tables
scroll inside their own box, code blocks scroll without widening the page, images cap at the
column width, diagrams fit or scroll without clipped labels, tool cards wrap, and status
lines end in an ellipsis instead of cutting mid-sentence. A fixture prompt that produces the
wide content is checked in at `tools/fixtures/transcript-prompt.txt`.

**Blocked by:** 01 (evidence harness).

**Status:** in progress — table and status CSS shipped; 412 verified with the fixture prompt.
Code blocks now force a single line with their own horizontal scroll. Status containment was
tightened (the turn-process flow item and button can shrink). Both await a capture.

- [x] At 412 a session with a 6-column table and a 120-character code line has no document horizontal scroll.
- [x] The table scrolls inside its own box (3 of 6 columns visible; the page did not widen).
- [ ] Code blocks scroll horizontally instead of wrapping (CSS forces `white-space: pre` and `overflow-x: auto`; not captured yet).
- [ ] Status lines end with an ellipsis (flow item + button + label can now shrink; not captured with a long status).
- [ ] Diagram labels are not clipped at 360.
- [ ] Images and tool cards verified at 360.
- [x] The fixture prompt is checked in so the session can be rebuilt.
