# 01: Responsive audit harness

**What to build:** A repeatable way to capture the evidence the spec requires. The remote page
itself collects the geometry when opened with `?ra=audit`: every visible node's selector, rect,
`scrollWidth`, `clientWidth`, and `overflowX`, plus the layout mode, tier, viewport, and document
scroll width. It posts the JSON to `/__remote_access__/audit`; the host writes one file per run
under `<DSH_HOME>/remote-access-audit/`. No console, no desktop browser, no credentials. The
procedure covers the four required cells (1280×800 and 412×845, new chat and session).

**Blocked by:** None.

**Status:** implemented — client collector and host sink are written; the endpoint needs a DSH
restart to go live, so no run has been recorded yet.

- [ ] Auditing 412×845 and 1280×800 returns JSON with mode, tier, document scroll width, and per-node rects.
- [ ] The procedure covers all four required cells and names the review step.
- [ ] Two audits of the same unchanged state return identical JSON apart from timestamps.
- [ ] The screenshot uses one CSS pixel per pixel and matches the JSON state.
- [ ] The audit leaves the page unchanged: no nodes added or removed, no DSH attribute written.
- [x] The procedure is documented in `docs/audit.md`, including where evidence is stored.
