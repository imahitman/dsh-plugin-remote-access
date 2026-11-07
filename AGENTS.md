# Testing contract

Every user-visible change in this plugin passes this matrix before it is reported as done.

## Required cells

| # | Mode | State | Viewport |
|---|---|---|---|
| 1 | Desktop | New chat (no session yet) | 1280×800 |
| 2 | Desktop | Existing session (at least one turn) | 1280×800 |
| 3 | Mobile | New chat (phone layout) | 412×845 |
| 4 | Mobile | Existing session (phone layout, at least one turn) | 412×845 |

Mobile cells come from the Android emulator when it is running; Playwright at 412 is the
fallback, and the evidence records that limitation. Each cell needs a screenshot at device
scale factor 1 plus the computed geometry for the controls the change touches. A missing cell
is a failed run, not a pass with a caveat.

## Review gate

After the four captures, dispatch one review subagent with:

- the change summary,
- the four screenshots,
- the spec's acceptance checks that apply.

The reviewer reports concrete defects only, ordered by severity, with the cell number. Fix
each finding or state why it is rejected. The reviewer does not rewrite code.

## Why

The permission-control work showed the failure mode: desktop new chats, desktop sessions,
mobile new chats and mobile sessions each render different chrome, and a fix that passes one
cell can duplicate a control or push the composer up in another. Testing one cell is not
evidence for the others.
