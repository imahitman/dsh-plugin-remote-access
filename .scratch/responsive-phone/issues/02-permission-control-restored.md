# 02: Permission control restored

**What to build:** The new-chat default-permission control works end to end again. The
deployment default is `workspace-write` (decided 2026-11-06), the host endpoint answers 200,
the control shows the preset (text chip on desktop, shield with tooltip on phone), and picking
another preset updates the default for sessions started next. Auto review is not a
future-session default — DSH reserves it as a per-session choice — so this control offers
configured presets only; Auto stays reachable through the session picker or `/permission`
(ticket 11). When the endpoint cannot answer, the control is absent and the page shows no
"Permissions: …" placeholder.

**Blocked by:** None.

**Status:** in progress — endpoint, persistence, and the single-affordance rule verified
2026-11-07; the new `auto` rejection guard awaits a host restart; the invalid-preset and
restart checks are open.

- [x] The permission endpoint answers 200 with its options and current preset (`GET /__remote_access__/permission` → `current: workspace-write`).
- [x] The default resolves to `workspace-write`; in a new chat the control shows in the composer tool row (shield on phone, text chip on desktop) and never adds a row below the composer.
- [x] In an existing session the plugin shows no default control.
- [x] Exactly one permission affordance per context: when DSH's official picker is rendered, the plugin chip is absent.
- [x] The default menu lists only configured presets; Auto and custom are filtered in the client.
- [x] Choosing a preset persists it: `POST {defaultPreset: "read-only"}` → `GET` reports `read-only` with `revision: 1`; restoring `workspace-write` → `revision: 2`.
- [ ] Auto cannot be set as a default through the endpoint: the guard is added; the host must restart to serve it.
- [ ] With an invalid preset configured, no pill is rendered and no placeholder text appears.
- [ ] The endpoint still answers 200 after a host restart.
