# Geometry audit

Ticket 01's capture harness. It records what the page actually renders, from the phone itself:

1. Open the remote page with `?ra=audit` appended to the URL (add `&ra=audit` when a token is
   already in the query string).
2. After layout settles, the page collects every visible node's selector, rect, `scrollWidth`,
   `clientWidth`, and `overflowX`, plus the layout mode, tier, viewport size, and document
   scroll width.
3. It posts that JSON to `/__remote_access__/audit`; the host writes one file per run under
   `<DSH_HOME>/remote-access-audit/audit-<timestamp>.json`.

The payload contains geometry only: no text, no cookies, no tokens. If the endpoint is absent
(old host), the page logs a failure and carries on; nothing else breaks.

A run needs the host to serve the endpoint, so restart DSH after updating the plugin.

The screenshot half of the evidence stays manual: take one phone screenshot at device scale 1
per required cell (see `AGENTS.md`), and file it beside the JSON.
