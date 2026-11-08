# 11: Session permission control on phone

**What to build:** In a phone session the current permission mode should be usable. DSH already
ships the authoritative control (`conversation.input.permission`): it reads the live session,
offers the configured presets plus Auto, and submits `/permission <preset>`. The plugin's job
is to make that control visible and icon-sized in the phone tool row, not to add a second one.
Its container query already hides the label below 460 px; the plugin forces the trigger to stay
`inline-flex` with the label hidden. If the picker is absent from the phone DOM, do not fake it:
the plugin adds nothing rather than a control that cannot change the session.

**Blocked by:** 02 (permission menu and preset plumbing), 03 (composer row layout).

**Status:** in progress — the picker was not hidden by DSH. The `dsh-qol` plugin's
`composer-permission` option ("Hide permission dropdown", default on) hides exactly that
trigger through a higher-specificity `!important` rule. The plugin now overrides it on phone
pages with an equal-but-more-specific selector (2026-11-08). Confirmation in a live phone
session is pending; the draft capture had no trigger in the DOM because the composer was inert
(no workspace selected).

- [ ] In a live phone session a shield control opens the official picker; choosing a preset changes the live session.
- [ ] The control is the official one; the plugin does not add a duplicate.
- [ ] Auto review is offered per session; the default control in a new chat still excludes it.
- [ ] No session control appears in a new chat; the default control from ticket 02 remains there.
- [ ] The four required cells pass, and the change is reviewed.
