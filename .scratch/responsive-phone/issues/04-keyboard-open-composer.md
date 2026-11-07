# 04: Keyboard-open composer

**What to build:** With the software keyboard open on a phone, the composer and send button
stay above the keyboard, the transcript keeps its scroll position, and closing the keyboard
restores the layout without a jump or a leftover gap. The page reacts to the visual viewport
shrinking, not only to the window resizing.

**Blocked by:** 03.

**Status:** in progress — portrait verified in a long transcript and in an empty session.
Landscape exposed a real defect: the keyboard covers the composer and send (evidence:
`landscape-keyboard-clipped.png`). A `VisualViewport` handler now sets `--ra-kb-offset` and the
composer card translates by it; the landscape re-test is pending.

Evidence (`docs/evidence/2026-11-07/`, emulator 1080×2400 @ 420 dpi ≈ 411×914 CSS):

- `keyboard-open-long-transcript.png` — IME shown, composer above the keyboard, transcript at the bottom.
- `keyboard-closed-long-transcript.png` — no gap, no second scrollbar.
- `keyboard-empty-session.png` — the same holds in a new chat.
- `landscape-keyboard-clipped.png` — landscape defect: only the input line is visible; send is behind the IME.

- [x] On the emulator, opening the keyboard keeps send inside the visible area (portrait).
- [x] Opening the keyboard does not jump the transcript to the top.
- [x] Closing the keyboard leaves no gap and no second scrollbar.
- [x] The behaviour holds for an empty session as well as a long transcript.
- [ ] Landscape with the keyboard open keeps send reachable. Still open: the VisualViewport
  offset is 0 there, and an `ime()` inset listener produced no change. The fullscreen IME is not
  delivering resizes or insets to this window. Needs an edge-to-edge/inset-animation approach,
  or a native scroll of the WebView above the keyboard.
