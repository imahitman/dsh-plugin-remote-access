# One permission affordance per context

DSH renders its own session-permission picker at desktop widths, but not before a session
exists, and on phones it is squeezed out of the composer. The plugin used to add a
default-permission control everywhere, which duplicated the official picker on desktop and
misled inside a session. We decided: exactly one permission affordance per context. In a new
chat, when the official picker is absent, the plugin shows one control in the composer tool row
(a shield on phone, a `Default: …` text chip on desktop). In a session the plugin adds nothing
of its own: the official picker covers desktop, and ticket 11 surfaces that same official
picker on phone instead of building a second control. Auto review is never a default; it is a
per-session choice.

## Considered options

- Keep both controls. Rejected: two same-intent controls in one row read as a duplicate.
- Keep the default chip in sessions. Rejected: it reads as the session's permission, and the
  30 px shield compressed the model label at 412.
- Move the default into Settings only. Rejected: it hides a common action from the chat.

## Consequences

- Phone sessions rely on the official picker being surfaced; until that lands, `/permission`
  stays the fallback.
- The default control's menu excludes Auto, because DSH rejects Auto as a future-session
  default.
- Desktop keeps the default in Settings → General → Permission.
