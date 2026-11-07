# 04: Keyboard-open composer

**What to build:** With the software keyboard open on a phone, the composer and send button
stay above the keyboard, the transcript keeps its scroll position, and closing the keyboard
restores the layout without a jump or a leftover gap. The page reacts to the visual viewport
shrinking, not only to the window resizing.

**Blocked by:** 03 (composer layout must be final).

**Status:** ready-for-agent

- [ ] On the emulator at 412×845, opening the keyboard keeps send inside the visible area.
- [ ] Opening the keyboard does not jump the transcript to the top.
- [ ] Closing the keyboard leaves no gap and no second scrollbar.
- [ ] The behaviour holds for an empty session and for a long transcript.
- [ ] Landscape with the keyboard open keeps send reachable.
