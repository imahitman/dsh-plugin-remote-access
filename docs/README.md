# Documentation index

Start here when you need to find what this project is or why something behaves the way it does.

## Where the code lives

| What | Where |
|---|---|
| Local checkout | `third_party/dsh-plugin-remote-access` in the DSH workspace |
| GitHub | https://github.com/Mzy123l/dsh-plugin-remote-access |
| Active branch | `feat/dsh-0.3-compat` (fork line; see `git status` / remotes for the current push state) |

## Documents

| Document | Covers | Read it when |
|---|---|---|
| [`../README.md`](../README.md) | Install, configuration, phone layout, notifications, troubleshooting | You want to use the plugin |
| [`../android/README.md`](../android/README.md) | Android shell: WatchService, notification channels, local build | You work on the app or its notifications |
| [`responsive-spec.md`](responsive-spec.md) | Historical phone layout spec v1.1 and resolved decisions (superseded on composer/message controls by README and current code) | You need the earlier decisions or reasoning |
| [`responsive-rework.md`](responsive-rework.md) | The research and work log behind the rework | You need the reasoning, not the rules |
| [`desktop-parity.md`](desktop-parity.md) | What the parity guard checks and why | You touch shared CSS |
| [`audit.md`](audit.md) | Geometry audit harness (`?ra=audit`) | You need measured layout evidence |
| [`adr/0001-one-permission-affordance.md`](adr/0001-one-permission-affordance.md) | Why each context shows exactly one permission control | You touch the permission UI |
| [`evidence/`](evidence/) | Dated screenshots and captures | You need proof of a state |
| [`release-notes/`](release-notes/) | GitHub Release bodies | You publish a version |
| [`../.scratch/responsive-phone/issues/`](../.scratch/responsive-phone/issues/) | Tracer-bullet tickets 01–13 with status and evidence | You continue the responsive work |
| [`../.scratch/notifications/issues/`](../.scratch/notifications/issues/) | Notification ticket | You continue the notification work |

## Current state at a glance

- The phone layout targets **portrait only**; landscape is out of scope by decision.
- Compact chrome: session tabs stay with a top-aligned sidebar opener; the DSH session
  header is out of the flow and its controls sit beside the task-progress row above the
  composer (fallback: a slim row above the composer). Mode/branch labels are not part of
  that control row, and QoL's previous/next-message arrows are hidden on narrow phones.
- A full-width 40px phone top bar holds the sidebar opener, the active workspace/folder
  and chat names, and the right-sidebar button. Session statistics, panel, Dashboard
  and More stay above the composer. The bar and scroll compensation include the top safe
  area, and only activate when the QoL session bar or a blank new-chat header is present.
  Dark mode uses a deeper surface color (about `#1d1d1e`); light mode is unchanged.
- On new chats, the workspace and mode pickers share the first row. The branch picker
  and New worktree toggle sit together in a centered, wrap-capable second row. The
  worktree context badge (for example `pulse-chronos (main)`) repeats the workspace
  and branch already shown on phone, so the phone layout hides it; desktop keeps it.
- Feedback and Sign out live in the sidebar footer next to Settings, so account actions do
  not take space in the phone session-control row.
- Notifications use three channels: `DSH watching` (silent, can be muted), `Waiting for you`,
  `Task finished`.
- Remote phone **and desktop** pages share a Messenger-style single-row capsule: blue `+` on the
  left, `Message` text aligned with the caret, compact permission and model icons while the input
  is empty (hidden once typing starts, restored when cleared), send on the right. The local page
  stays unchanged.
- On phone messages, the persistent action row is hidden. Long-press opens the action sheet;
  swipe left reveals the timestamp briefly.
- Open work lives in the tickets above, not in this file.
