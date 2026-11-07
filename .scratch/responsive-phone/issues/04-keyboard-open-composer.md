# 04: Keyboard-open composer

**What to build:** With the software keyboard open on a phone, the composer and send button
stay above the keyboard, the transcript keeps its scroll position, and closing the keyboard
restores the layout without a jump or a leftover gap. The page reacts to the visual viewport
shrinking, not only to the window resizing.

**Blocked by:** 03.

**Status:** done — portrait only, by user decision (landscape is out of scope).

Evidence (`docs/evidence/2026-11-07/`, emulator 1080×2400 @ 420 dpi ≈ 411×914 CSS):

- `keyboard-open-long-transcript.png` — IME shown, composer above the keyboard, transcript at the bottom.
- `keyboard-closed-long-transcript.png` — no gap, no second scrollbar.
- `keyboard-empty-session.png` — the same holds in a new chat.

- [x] On the emulator, opening the keyboard keeps send inside the visible area.
- [x] Opening the keyboard does not jump the transcript to the top.
- [x] Closing the keyboard leaves no gap and no second scrollbar.
- [x] The behaviour holds for an empty session as well as a long transcript.
