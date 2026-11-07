# 09: Desktop parity guard

**What to build:** A regression check that proves the phone-only CSS never changes desktop
mode. It loads a remote page at 1280×800 and 1024×768 twice — once with the phone layout
forced off (`?ra=off`), once with the plugin active — and compares the node boxes and the
screenshot, failing when they differ. It also records the reading-width decision in the
spec: keep stock (default) or cap the column in a later ticket.

**Blocked by:** 01 (evidence harness).

**Status:** ready-for-agent

- [ ] The check runs against a remote page and exits non-zero on drift greater than 1%.
- [ ] It passes today at 1280×800 and 1024×768.
- [ ] Its invocation is documented next to the audit procedure.
- [ ] The spec's desktop open decision records "keep stock" and the check as the guard.
