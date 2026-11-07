# 02: Permission control restored

**What to build:** The new-chat default-permission control works end to end again. The
deployment default is `workspace-write` (decided 2026-11-06), the host endpoint answers 200,
the control shows the preset (text chip on desktop, shield with tooltip on phone), and picking
another preset updates the default for sessions started next. Auto review is not a
future-session default — DSH reserves it as a per-session choice — so this control offers
configured presets only; Auto stays reachable through the session picker or `/permission`
(ticket 11). When the endpoint cannot answer, the control is absent and the page shows no
"Permissions: …" placeholder.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] The permission endpoint answers 200 with its options and current preset.
- [ ] The default resolves to `workspace-write`; in a new chat the control shows in the composer tool row (shield on phone, text chip on desktop) and never adds a row below the composer.
- [ ] In an existing session the plugin shows no default control; the phone keeps `/permission` until ticket 11 ships its session control.
- [ ] Exactly one permission affordance per context: when DSH's official picker is rendered, the plugin chip is absent.
- [ ] The default menu lists only configured presets; Auto and custom are excluded because they cannot be persisted as a default.
- [ ] Choosing a preset persists it; a reload shows the new value.
- [ ] With an invalid preset configured, no pill is rendered and no placeholder text appears.
- [ ] The endpoint still answers 200 after a host restart.
