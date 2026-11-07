# 04: Keyboard-open composer

**What to build:** With the software keyboard open on a phone, the composer and send button
stay above the keyboard, the transcript keeps its scroll position, and closing the keyboard
restores the layout without a jump or a leftover gap. The page reacts to the visual viewport
shrinking, not only to the window resizing.

**Blocked by:** 03.

**Status:** in progress — verified on the emulator with a long transcript. Empty session and
landscape with the keyboard open are still open.

Evidence (`docs/evidence/2026-11-07/`, emulator 1080×2400 @ 420 dpi ≈ 411×914 CSS):

- `keyboard-open-long-transcript.png` — IME shown, composer and stop button sit directly above
  the keyboard, transcript is still at the bottom of the conversation.
- `keyboard-closed-long-transcript.png` — no leftover gap, no second scrollbar, composer back at
  the bottom.

- [x] On the emulator, opening the keyboard keeps send inside the visible area.
- [x] Opening the keyboard does not jump the transcript to the top.
- [x] Closing the keyboard leaves no gap and no second scrollbar.
- [ ] The behaviour holds for an empty session as well as a long transcript (long transcript verified).
- [ ] Landscape with the keyboard open keeps send reachable.
