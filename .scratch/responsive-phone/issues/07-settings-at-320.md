# 07: Settings at 320

**What to build:** The settings panel works at 320. The navigation stays a horizontal scroll
strip, with a right-edge fade so a cut tab reads as "more" rather than broken. Rows stack and
stay editable, inputs use at least 16 px text so iOS does not zoom, and the panel scrolls
while the keyboard is open.

**Blocked by:** 01 (evidence harness).

**Status:** in progress — captured at 411 on the emulator (`settings-411.png`,
`settings-411-swiped.png`). The fade is visible, but two swipes on the nav did not move it:
"Built-in plugins" stays clipped at the right edge, so the last tabs are not reachable by
scrolling. The nav rules (`overflow-x: auto`, mask) are applied, so the scroll is not taking
touch. Open: fix the nav scroll, then the 320 decision (the header action row also overflows
at 320; the ticket 05 report has the detail).

- [ ] At 320 every navigation tab is reachable by scrolling; the right edge fades rather than cutting a label hard.
- [x] The right edge fades rather than cutting a label hard (visible at 411).
- [ ] The nav actually scrolls to the last tab (swiped twice at 411; no movement).
- [ ] Every setting row is editable and the content area has no horizontal scroll.
- [ ] Text inputs use at least 16 px.
- [ ] With the keyboard open the panel scrolls and the focused field stays visible.
- [ ] The closed panel leaves no stale marker on the next page.
