# DSH Remote Access

The plugin that adapts the DSH Web UI for phones, plus its Android shell. This context covers
how a remote page is laid out and which control owns which permission state.

## Language

**Remote page**:
A DSH page served through the plugin's proxy from a non-loopback origin, and therefore
eligible for phone layout.
_Avoid_: mobile site, phone page

**Local page**:
The DSH page served on loopback. The plugin must not change its layout.
_Avoid_: desktop app (the shell is not the page)

**Layout mode**:
`phone` or `desktop`, the top-level split applied to a remote page.
_Avoid_: mobile view, responsive mode

**Tier**:
A width bucket inside phone mode: compact (≤480), medium (481–720), wide (>720).
_Avoid_: breakpoint, size class

**New chat**:
The composer state before the first message. No session exists yet, so only the default
permission applies.
_Avoid_: draft (internal only), new session

**Session**:
A conversation with at least one turn.
_Avoid_: chat, thread

**Permission preset**:
A named bundle of sandbox mode and approval policy: read-only, workspace-write,
danger-full-access, or Auto review.
_Avoid_: write permissions, access level, permission mode

**Default permission**:
The preset applied to the next new chat.
_Avoid_: default preset, global permission

**Session permission**:
The preset in force for the current session. `/permission` changes it; Auto is available only
here, never as a default.
_Avoid_: current permission, session mode

**Permission affordance**:
A control that shows or changes permission. Exactly one may be visible per context.
_Avoid_: permission chip, permission button

**Messenger composer**:
The remote-only single-row capsule shared by phone and desktop remote pages: blue `+` left,
message text aligned with the placeholder, compact permission and model icon buttons while the
input is empty (hidden once a draft starts), and send at right.
_Avoid_: compact toolbar, icon row, collapsed toolbar
