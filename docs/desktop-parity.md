# Desktop parity

The phone-only CSS must never reach the local desktop page. Two guards enforce that:

1. **Runtime** — `startLayoutController` returns a no-op for loopback pages, so local pages get
   neither `data-ra-layout` nor the layout `<style>`. Phone-only rules match
   `html[data-ra-layout="phone"]`.
2. **Static** — `node tools/check-phone-css-scope.mjs` parses both templates in `client.js`:
   - `PHONE_CSS` selectors must start with `html[data-ra-layout="phone"]`. The only exceptions
     are nodes created solely in phone mode: `#dsh-ra-stats-pop` and `#dsh-ra-scrim`.
   - `REMOTE_CSS` selectors must start with `html[data-ra-layout]`. These styles intentionally
     apply to remote pages in both phone and desktop layouts — the shared single-row composer
     is the current example. The attribute is still set only by the remote layout controller,
     so local pages never match.

Run the static check after touching `client.js`:

```
node tools/check-phone-css-scope.mjs [client.js]
```

Exit codes: `0` every selector is scoped or phone-only, `1` a leak was found (the offending
selectors are printed), `2` a stylesheet template could not be parsed.

A browser screenshot diff was rejected as the primary guard: the pages carry dynamic times and
token counts, so a pixel comparison drifts for reasons unrelated to the phone CSS. The four
required cells in `AGENTS.md` remain the visual complement.
