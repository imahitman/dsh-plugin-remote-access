# 01: Finish and approval notifications

**What to build:** Phone notifications say which chat finished and read in English. On every
turn end the notification title is the session title, and the body is `Finished in 49 s. Tap to
open.` or `Failed: reason — detail. Tap to open.`. When DSH needs approval (`approval/request`),
the phone shows a high-priority "Approval needed" notification naming the chat, and it clears
once the decision is made. Question and approval wording, channel names, and the ongoing
notification are English. Two pending items with identical wording each alert, because the
dedup key includes the pending id.

**Blocked by:** None. Code and APK are in place.

**Status:** implemented — awaiting install and on-device verification.

**Channels (2026-11-08, documented):** three independent channels — `DSH watching` (silent
ongoing), `Waiting for you` (questions and approvals), `Task finished` (end of turn). Muting
`DSH watching` removes the ongoing notification while the service and the other two channels
keep working; that is how the user turned it off. 1.5.8 drops the "DSH window is open" line
from the ongoing notification and falls back to `Alerts appear here when the model needs you`.
Both READMEs now list the three channels and the mute path.

- [ ] On a finished turn the notification title is the session title and the body is English.
- [ ] An approval request shows "Approval needed" with the session title; the notification clears after allow or deny.
- [ ] Two approvals in the same chat with identical wording each alert.
- [ ] Question, ongoing, and channel text are English; no Chinese remains in the notification shade.
- [ ] On the phone: install 1.5.2, restart DSH, background the app; both alerts observed.
- [x] `android/README.md`'s notification section is updated to match (three channels, English strings, no desktop-window line).
