# 09: Desktop parity guard

**What to build:** A regression check that proves the phone-only CSS never changes desktop mode.
It parses `PHONE_CSS` and fails when a selector is not scoped to
`html[data-ra-layout="phone"]` or is not one of the nodes the plugin creates only in phone
mode. It runs with plain Node and no browser, so it also works in CI.

A browser screenshot diff was rejected as the primary guard: the pages carry dynamic times and
token counts, so the diff drifts for reasons unrelated to the phone CSS, and this sandbox
cannot launch Chrome. The four-cell capture remains the visual check.

**Blocked by:** None.

**Status:** done — 2026-11-07.

- [x] `node tools/check-phone-css-scope.mjs` exits 0 today.
- [x] The parser reports unscoped selectors as leaks (observed while building it: the `:where(...)` list was flagged until the selector split respected parentheses).
- [x] Invocation and limits documented in `docs/desktop-parity.md`.
- [x] The spec records "keep stock" and names this check as the guard.
