# 12: Compact composer toolbar (model + permission icons)

**What to build:** When the composer row cannot show the model label without clipping, the
model and permission controls collapse into two icon buttons in the left tool row: attach,
permission, model, then send at the far right. Each icon keeps its current popover. When the
row widens, the text forms return. The switch is driven by the composer's own width, not the
viewport, so opening a side panel does not lie about available space.

Placement uses approach A: the official model trigger stays in React's tree and CSS positions
it beside `+` in the compact state; its popover anchors to the button's new rect. No node is
moved.

**Blocked by:** 02 (permission control), 03 (composer row work), 11 (session permission
control — without it the session state has only one icon).

**Status:** ready-for-agent

- [ ] At 360 and 412 the row shows attach, permission icon, model icon and send without clipping; each icon has a 44×44 hit area.
- [ ] The model trigger stays a child of its original container; only CSS position changes.
- [ ] Each icon opens the same menu its text form opens; choosing an item applies.
- [ ] At 1280 the text labels show; at 412 the icons show. Narrowing the row without crossing a viewport breakpoint (opening the sidebar) also collapses it.
- [ ] The switch changes no row height and causes no horizontal scroll.
- [ ] If the model menu cannot anchor to the positioned trigger, the fallback (model icon on the right) ships and the spec records it.
- [ ] The four required cells pass, and the change is reviewed.
