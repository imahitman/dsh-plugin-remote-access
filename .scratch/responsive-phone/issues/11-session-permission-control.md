# 11: Session permission control on phone

**What to build:** In a phone session the current permission mode is invisible and can only be
changed by typing `/permission`. Add one session-scoped control to the phone composer: it
shows the session's current preset and opens a menu of configured presets plus Auto review.
Choosing a preset switches the live session by running the session's `/permission <preset>`
command, the same path the official picker uses. It appears only once the session is
materialized; new chats keep the default control from ticket 02. If the command channel is
unavailable, the control is absent rather than broken.

**Blocked by:** 02 (permission menu and preset plumbing), 03 (composer row layout — the
control shares the tool row with the stats button).

**Status:** ready-for-agent

- [ ] In a live phone session a control shows the session's current preset.
- [ ] Choosing another preset runs `/permission <value>` and the projection updates without a reload.
- [ ] Auto review is offered per session; the default control in a new chat still excludes it.
- [ ] No session control appears in a new chat; the default control from ticket 02 remains there.
- [ ] With no command channel the control is absent and no error is shown.
- [ ] The four required cells pass, and the change is reviewed.
