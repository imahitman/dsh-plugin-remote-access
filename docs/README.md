# Documentation index

Start here when you need to find what this project is or why something behaves the way it does.

## Where the code lives

| What | Where |
|---|---|
| Local checkout | `third_party/dsh-plugin-remote-access` in the DSH workspace |
| GitHub | https://github.com/Mzy123l/dsh-plugin-remote-access |
| Active branch | `responsive-design` (local; not pushed as of 2026-11-08) |

## Documents

| Document | Covers | Read it when |
|---|---|---|
| [`../README.md`](../README.md) | Install, configuration, phone layout, notifications, troubleshooting | You want to use the plugin |
| [`../android/README.md`](../android/README.md) | Android shell: WatchService, notification channels, local build | You work on the app or its notifications |
| [`responsive-spec.md`](responsive-spec.md) | Phone layout spec v1.1 and the resolved decisions | You change the phone layout |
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
- Compact chrome: session tabs stay, the header title text and the Chat/Trajectory row are
  hidden, and the header collapses to one action row.
- Notifications use three channels: `DSH watching` (silent, can be muted), `Waiting for you`,
  `Task finished`.
- The access-mode picker is visible on phone pages; the plugin overrides `dsh-qol`'s
  "Hide permission dropdown" rule.
- Open work lives in the tickets above, not in this file.
