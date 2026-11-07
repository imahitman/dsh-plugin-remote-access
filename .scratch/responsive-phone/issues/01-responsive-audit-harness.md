# 01: Responsive audit harness

**What to build:** A repeatable way to capture the evidence the spec requires. For any width,
height and page state it produces a screenshot at device scale 1 and a JSON record of every
visible node (selector, rect, scroll width, client width, overflow-x), plus the document's
layout mode, width tier and horizontal-scroll flag. It works from a phone WebView and from a
desktop browser, stores no credentials, and ships with a one-page procedure covering the four
required cells: 1280×800 and 412×845, each in a new chat and in an existing session.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] Auditing 412×845 and 1280×800 returns JSON containing mode, tier, document scroll width, and per-node rects.
- [ ] The procedure covers all four required cells (desktop/mobile × new chat/session) and names the review step.
- [ ] Two audits of the same unchanged state return identical JSON.
- [ ] The screenshot uses one CSS pixel per pixel and matches the JSON state.
- [ ] The audit leaves the page unchanged: no nodes added or removed, no DSH attribute written.
- [ ] The procedure is documented, including where evidence is stored.
