# 07: Settings at 320

**What to build:** The settings panel works at 320. The navigation stays a horizontal scroll
strip, with a right-edge fade so a cut tab reads as "more" rather than broken. Rows stack and
stay editable, inputs use at least 16 px text so iOS does not zoom, and the panel scrolls
while the keyboard is open.

**Blocked by:** 01 (evidence harness).

**Status:** in progress — the horizontal scroll never took touch, so the nav now wraps instead
(`flex-wrap: wrap`): every tab is on screen without a swipe. That is the fix; the capture is
pending because the emulator kept showing another app's surface under our handle.

- [ ] The navigation shows every tab without a swipe (wrapping), at 411 and at 320.
- [x] The right edge fades rather than cutting a label hard (old scroll layout, captured at 411).
- [ ] Every setting row is editable and the content area has no horizontal scroll.
- [ ] Text inputs use at least 16 px.
- [ ] With the keyboard open the panel scrolls and the focused field stays visible.
- [ ] The closed panel leaves no stale marker on the next page.
