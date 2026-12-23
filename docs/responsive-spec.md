# Responsive specification — DSH Remote pages

Status: **v1.1 — approved 2026-11-07**. Owner: `dsh-plugin-remote-access`.
Companion: [responsive-rework.md](./responsive-rework.md) records what shipped and why.
This file defines the target; the companion records the diff.

> **Superseded on 2026-12-22** for the composer, session controls and message actions. Current
> behavior lives in [`../README.md`](../README.md#手机布局远程ui布局): remote phone and desktop
> pages share a Messenger-style single-row capsule with visible compact permission/model icons;
> phone session controls sit beside the task-progress row; message actions use long-press and a
> left-swipe timestamp. Treat the affected sections below as historical v1.1 decisions.

Evidence tags used below: **[O]** observed in a capture, **[I]** inferred from DOM/code,
**[U]** unverified.

## 1. Scope

This spec covers the DSH Web UI as served to a phone or tablet through the remote-access
proxy — a **remote page**. It does not cover the local desktop window, and it does not
redesign stock DSH for desktop.

Goals:

- Every interactive control is reachable and readable at 320–1024 CSS px.
- No horizontal document scroll, no clipped label without an ellipsis, no two widgets
  sitting on top of each other.
- The page is usable one-handed on a phone, with the keyboard open, in portrait.

Non-goals:

- Reworking DSH's own component styles for desktop.
- Replacing the third-party chrome (tab strip, cost meter) with bespoke UI.
- RTL and full a11y certification in v1 (checks are listed, implementation is later).

## 2. Definitions

| Term | Meaning |
|---|---|
| **Remote page** | Page served through the proxy from a non-loopback origin. `ctx.remote.$host.isLoopback === false`. |
| **Layout mode** | `phone` or `desktop`, set as `data-ra-layout` on `<html>`. Only the phone mode receives the plugin's phone CSS. |
| **Tier** | Width bucket **within phone mode**: `compact` ≤480, `medium` 481–720, `wide` >720. Set as `data-ra-tier`. |
| **Owner** | The layer allowed to change a surface: this plugin, stock DSH, another plugin, or the Android shell. |

Mode and tier are separate. A 900 px tablet with a coarse pointer is **phone mode, wide
tier**; a 900 px desktop browser is **desktop mode**. The spec must be tested in both.

Domain terms — **new chat**, **session**, **permission preset**, **default permission**,
**session permission**, **compact toolbar** — are defined in [GLOSSARY.md](../GLOSSARY.md).

## 3. Breakpoints

| Width (CSS px) | Fine pointer | Coarse pointer | Tier |
|---|---|---|---|
| 320–480 | phone | phone | compact |
| 481–720 | phone | phone | medium |
| 721–900 | **desktop** | phone | wide |
| 901–1024 | desktop | phone | wide |
| >1024 | desktop | phone | wide |

Rules:

1. Mode flips only at 720 px, or when the pointer is coarse. No other mode flip is allowed.
2. A resize across 720 must re-apply the mode and re-run the layout controller.
3. Tier changes must not move the mode, and must be cheap: attribute write only.
4. `?ra=off` forces desktop mode; `?ra=safe` forces the conservative phone block. Both are
   acceptance tools, not user features.

## 4. Ownership

| Surface | Owner | May this spec change it? |
|---|---|---|
| Shell grid, sidebar, centre, right bar, overlay layer | DSH (`BynINW_*`) | Only through the phone-mode CSS in this plugin |
| Session header, conversation tabs, transcript, composer | DSH (`Dc7zOa_*`, `RlGAzG_*`) | Only in phone mode |
| Settings panel | DSH (`wCInkW_*`) | Only in phone mode |
| Tab strip, hamburger, scroll arrows | `dsh-better-sidebar` (`astb-*`) | Hide a control, never restyle its internals |
| Cost card, usage card | cost-meter plugin | Read-only |
| Wrench/reload pill, safe-area insets | **Android shell** | Not reachable from CSS |
| Startup unlock and error pages | this plugin (server HTML) | Yes |

## 5. Surface contracts

Each contract lists the anchor, the requirement, and the check. Selectors are the ones
already used by the plugin: `data-slot`, `data-ra-*`, and `[class*="_suffix"]` for hashed
names.

### 5.1 Top bar and tab strip

- Anchor: `.astb-bar` inside `[data-ra-center]`.
- Must show exactly one drawer entry point (hamburger) and one new-session action.
- A tab chip should end in an ellipsis when it truncates; at 412 it is cut mid-word
  (`Pixel rules anc`) [O]. The strip is owned by `dsh-better-sidebar`, so this plugin reports
  it (R-15) instead of patching it.
- The strip should not exceed 56 px in compact [U]; a session tab must not push the
  hamburger off-screen (holds at 412 [O]).

### 5.2 Session header

- Anchor: `[data-slot="conversation.header"]`.
- On phone: one title line (truncating with ellipsis), the workspace chip, the overflow
  menu, and **one** panel icon. The bottom-panel toggle is removed. [O: 412 fixed]
- Title truncation must keep the workspace chip and icons visible at 320. [U]

### 5.3 Conversation tabs

- Anchor: Chat / Trajectory tab row.
- Both tabs visible without scrolling at 320. [U]

### 5.4 Drawer

- Anchor: `[data-ra-sidebar]`, `#dsh-ra-scrim`.
- Measured width 280 px with the current sidebar plugin (the phone CSS declares 340 px, but
  the sidebar plugin's own width wins). At 320 px that leaves 40 px, 12.5 %, visible. [O/I]
- Requirement: a fixed 280 px at every phone width. Do not use `min()` or `vw`: the
  compositor bug documented in the companion re-appears with it.
- Rows: one line, 44 px high, title ellipsizes; no row wider than the drawer. [O: 412]
- Open and close must both work from the scrim, the hamburger, and Escape. [O: open; close U]
- The drawer must paint an opaque surface when the wallpaper engine is active. [O: fixed]

### 5.5 Right panel

- Anchor: `[data-ra-right]`, `[data-sidebar-right-panel]`.
- Phone: full-screen overlay, above the transcript, with a visible close path. [O]
- Split and exit-fullscreen controls are hidden. [O]
- The panel must not leave a 0 px centre column (failure mode from earlier device notes). [I]

### 5.6 Bottom panel

- Phone: the "Expand bottom panel" toggle is hidden. [O: 412 fixed]
- If the panel is open through another path, "Collapse bottom panel" must remain
  visible (the hide pass restores the mark when the label flips). [I]

### 5.7 Settings

- Anchor: `[data-ra-settings-panel]`, `[data-ra-settings-nav]`.
- Phone: full-screen; the tab strip sits above the scrolling content. [O]
- The fourth tab is cut mid-word at 412 (`Built-in p…`). Keep the horizontal scroll strip and
  add a right-edge fade so the cut reads as "more". No wrap. [O: 412]
- Every setting row must remain editable at 320 with the keyboard open. [U]

### 5.8 Transcript

| Element | Requirement | State |
|---|---|---|
| Body text | Wraps; no horizontal overflow | shipped, [U] |
| Tables | Scroll inside their own box; header stays visible | shipped, [U] |
| Code blocks | Scroll horizontally, never widen the column | shipped, [U] |
| Images and video | Max width 100 %, aspect preserved | shipped, [U] |
| Mermaid / diagrams | Fit width or scroll; no clipped labels | [U], not addressed |
| Tool cards | Full width of the column, internal scroll | [U] |
| Question cards | Options legible at 320; submit bar reachable | [O] 412, [U] 320 |
| Status lines | Truncate with ellipsis, never raw-cut | Cut mid-sentence at 412 [O] — R-16 |

### 5.9 Composer

- Anchor: `[data-slot="conversation.composer.bar"]`.
- Row 1: input. Row 2: `+`, model, send. Model will ellipsize, send is pinned right. [O: 412]
- Permission control: exactly one affordance per context, and only **in a new chat**. When
  DSH's official picker is present the plugin adds nothing; in a new chat without it (phone, or
  desktop before a workspace is chosen) one control stands in, in the composer tool row: a
  shield icon on phone, a `Default: …` text chip on desktop. In an existing session the
  plugin shows no default control; the session control arrives with ticket 11. A default
  control there is misleading and compressed the model label at 412. It must not add a row
  below the composer. Auto is excluded from its menu. [O: 1280, 412]
- Stats row: on compact the four-chip dock is hidden and one icon button in the session header
  actions opens a popover with the four values. Header, not the composer tool row: a button
  there pushed the model label into its icon state at 412. See R-02.
- Input height: the text area grows with the text up to `min(8 lines, 40 % of the visual
  viewport)`, then scrolls inside itself; with the keyboard closed the transcript keeps at
  least half the viewport. R-23, ticket 13.
- At 320: row 2 must not overflow; model chip max 52 vw is the current guard. [U]
- Keyboard open: the composer stays above the keyboard; no double scrollbar. [U]
- Send button ≥40 px; it is 34 px at 412 today [O] → R-12.

### 5.9.1 Compact toolbar (accepted, ticket 12)

When the row cannot show the model label without clipping, collapse the model and permission
controls into two icon buttons in the left tool row: `+`, permission, model, then send at the
far right. Each icon opens the same popover its text control opens today. Measure the composer
container (ResizeObserver), not the viewport — panels change the available width.

- Icons: 32 px visible, 44 px hit area, one glyph each (shield; model glyph), `aria-label`.
- Expanded state keeps today's layout. The switch removes text only; row height does not change.
- Permission semantics follow §5.9: default control in a new chat, session control in a session
  after ticket 11.
- If the model menu cannot anchor to the positioned trigger, fall back to the model icon on the
  right and the permission icon beside `+`; record which one shipped.

**Chosen: approach A — absolute positioning.** The official model trigger stays in React's
tree; CSS places it beside `+` in the compact state, and its popover anchors to the button's
new rect. No node moves, so reconciliation cannot orphan it. The spike must confirm the menu
anchor, the focused/hover states, and that the trigger leaves no gap in the right-hand group.
Alternatives kept for reference: (B) move the trigger node with a reconciliation guard;
(C) an upstream composer slot (outside this repo).

### 5.10 Overlays and menus

- Menus position inside the viewport (clamped 8 px), and open above the composer when
  there is room. [I]
- Dialogs and sheets must respect safe areas and keep the primary action visible. [U]

### 5.11 Safe areas

- Phone padding: `env(safe-area-inset-*)` on the drawer, right panel, composer seat, and
  settings panel. [I]
- The Android shell insets the WebView already; verify no double inset. [U]

### 5.12 Unlock and error pages

- Anchor: the server-rendered HTML in `index.js` (`unlockPageHtml`, `noCredentialPageHtml`).
- Fit 320–1024 with no horizontal scroll; input font ≥16 px (avoids iOS auto-zoom);
  the submit button spans the card width. [O: 412 correct]

## 6. State matrix

| State | compact | medium | wide (phone) | desktop |
|---|---|---|---|---|
| Hero / empty | required | required | required | stock |
| Streaming reply | required | required | required | stock |
| Error / retry | required | required | required | stock |
| Long transcript (10k chars) | required | required | required | stock |
| Question card | required | required | required | stock |
| Settings open | required | required | required | stock |
| Drawer open | required | required | required | n/a |
| Right panel open | required | required | required | stock |
| Keyboard open | required | required | required | n/a |
| Landscape | not supported (portrait only) | not supported | not supported | stock |
| 200 % text zoom | required | required | required | stock |
| Dark and light theme | required | required | required | stock |

Compact chrome (2026-11-07): the session tabs stay, the header title text is hidden, and the
Chat/Trajectory row is hidden. The header collapses to its action row. Trajectory is not
reachable on the phone.

## 7. Acceptance checks

Run every check at each tested width in §8 unless marked otherwise.

1. **No horizontal scroll**: `document.scrollingElement.scrollWidth <= innerWidth + 1`.
2. **No hard clip**: no element with text has `scrollWidth > clientWidth + 1` and
   `overflow-x: hidden` unless `text-overflow: ellipsis` applies. Exclude tables, `pre`, and
   elements declared as horizontal scrollers.
3. **No overlap**: for every pair of page-owned visible floating widgets (arrows, stats,
   pills) and content boxes, intersection area is 0, except intentional overlays (drawer,
   scrim). The native Android pill is excluded; see R-03.
4. **Tap size**: buttons and links in phone mode are ≥40×40 CSS px; 44 recommended.
5. **Composer reachable**: with the keyboard open, the send button is inside the visual
   viewport and not covered by a floating widget.
6. **Safe area**: composer bottom edge ≥ `safe-area-inset-bottom` from the viewport bottom;
   drawer left edge ≥ `safe-area-inset-left`.
7. **Text zoom**: at 200 % browser font size, checks 1, 2, and 5 still pass.
8. **Desktop parity**: on desktop mode, layout with the plugin disabled (`?ra=off`) and
   enabled must match (screenshot diff < 1 % pixels).
9. **Streaming stability**: appending a 2k-char reply causes no horizontal shift; composer
   stays anchored.
10. **Theme**: pill, borders, and overlays keep ≥4.5:1 body contrast in dark and light.

## 8. Test matrix and evidence

### Required cells

Every user-visible change passes these four cells before it is reported (see `AGENTS.md`).
A missing cell is a failed run, not a pass with a caveat.

| # | Mode | State | Viewport |
|---|---|---|---|
| 1 | Desktop | New chat (no session yet) | 1280×800 |
| 2 | Desktop | Existing session (one turn) | 1280×800 |
| 3 | Mobile | New chat (phone layout) | 412×845 |
| 4 | Mobile | Existing session (phone layout, one turn) | 412×845 |

After the captures, dispatch one review subagent with the change summary, the four images,
and the applicable acceptance checks. It reports defects only, with the cell number. Fix each
or state why it is rejected.

### Additional widths

| Width × height | Mode under test | Tier | Tool |
|---|---|---|---|
| 320×640 | phone | compact | Playwright, emulator |
| 360×800 | phone | compact | Playwright |
| 412×845 | phone | compact | emulator (reference device) |
| 480×800 | phone | compact | Playwright |
| 600×900 | phone | medium | Playwright |
| 720×900 | phone | medium | Playwright |
| 721×900 | desktop | n/a | Playwright |
| 820×1180 | desktop + phone (coarse) | wide | Playwright + emulator |
| 1024×768 | desktop + phone | wide | Playwright + emulator |
| 1280×800 | desktop | n/a | Playwright |

States per width: hero, session with a table, session with code, question card, settings,
drawer open, right panel open, keyboard open (phone only).

Evidence per run: one PNG at device scale factor 1, plus a JSON dump of
`{selector, rect, scrollWidth, clientWidth, computedOverflowX}` for every visible node.
Store under `docs/evidence/<YYYY-MM-DD>/`.

Known tool limits:

- Mobile cells come from the Android emulator when it is running; Playwright at 412 is the
  fallback, and the evidence records that limitation.
- Playwright cannot set a coarse pointer, so 820 and 1024 in Playwright exercise **desktop
  mode**. Coarse-pointer rows need the Android emulator.
- The emulator must start outside the DSH file sandbox; it is the only source for safe-area
  insets and the native pill.

## 9. Issue register

| ID | Sev | Surface | Finding | Evidence | Status |
|---|---|---|---|---|---|
| R-01 | S2 | Composer | Default permission preset `auto` was rejected; endpoint returned 500 and new sessions failed | [O] 500 body | Fixed — `workspace-write`, 2026-11-06 |
| R-02 | S2 | Composer | Stats row ellipsizes four chips at 412: `1 turns 5 ste…`, `397K tok …`, `Co…` | [O] 412 | Open |
| R-03 | S2 | Shell | Native wrench/reload pill covers composer `+` and drawer cost card; not in DOM | [O] 411 | Open — Android shell |
| R-04 | S3 | Settings | Fourth nav tab cut mid-word; horizontal-only strip | [O] 412 | Resolved — scroll + fade (ticket 07) |
| R-05 | S3 | Hero | Hero block centred with ~280 px dead space above and below at 360 and 412; 820 similar | [O] 360/412/820 | Won't fix — centred hero chosen |
| R-06 | S2 | Chrome | Three stacked bars (tab strip, header, conversation tabs) take ~130 dp before content | [O] 412 | Deferred — accepted for v1; revisit with the input cap |
| R-07 | S2 | Transcript | Floating up/down arrows overlap transcript text | [O] 412; hide shipped | Fixed [U] |
| R-08 | S3 | Composer | Desktop-mode composer spans 710 px at 820; no reading max-width | [O] 820 | Won't fix — full width chosen |
| R-09 | S3 | Drawer | 280 px drawer is 87.5 % of a 320 px viewport; leaves 12.5 % visible | [O] 281 measured | Resolved — fixed 280 px meets the 12 % target (ticket 05) |
| R-10 | S2 | Composer | Keyboard-open behaviour never captured; VisualViewport not used | [U] | Open |
| R-11 | S2 | All | 200 % text zoom never tested | [U] | Open |
| R-12 | S3 | Composer | Send button 34×34 CSS px, below the 40 px target | [O] 412 | Open |
| R-13 | S2 | Chrome | Empty 48 px rail when the sidebar is out of flow | [O] rail-fix README | Fixed by `dsh-remote-rail-fix` |
| R-14 | S3 | Transcript | Mermaid/diagram blocks unverified at compact | [U] | Open |
| R-15 | S3 | Chrome | Session tab chip cuts mid-word at 412 (`Pixel rules anc`), no ellipsis | [O] 412 | Open — upstream better-sidebar |
| R-16 | S3 | Transcript | Status line cuts mid-sentence at 412 (`Analyzing the request · The`) | [O] 412 | Open |
| R-17 | S2 | Composer | Permission chip mounted full-width under the card when the model button was not yet present | [O] 412 | Fixed in this pass |
| R-18 | S2 | Header | Two panel icons shown on phone | [O] 412 | Fixed in this pass |
| R-19 | S2 | Composer | Model name clipped mid-glyph; send 107 px from the card edge | [O] 411 | Fixed in this pass |
| R-20 | S2 | Composer | Two permission affordances in one row on desktop (official picker + plugin chip); the plugin chip stacked above the model | [O] 1280, 2117 | Fixed — one affordance per context; chip sits in the tool row |
| R-21 | S2 | Composer | Phone sessions have no permission control: the official picker is not rendered at that width, and the plugin control is new-chat-only | [O] 412 | Open — ticket 11 |
| R-22 | S3 | Composer | The phone shield compressed the model label to an icon inside a session | [O] 412 | Fixed — control renders in a new chat only |
| R-23 | S2 | Composer | The input grows without a max height; a long message squeezes the transcript to a sliver | [O] user report, 2026-11-06 | Open — ticket 13 (cap: min(8 lines, 40 %)) |

Severity: **S1** blocks the task, **S2** degrades or misleads, **S3** polish.

## 10. Delivery phases

1. **P0 — decide and measure.** R-01 is closed. Capture the four required cells for every
   change and the additional widths for layout work; file the JSON dumps.
2. **P1 — chrome and composer.** R-02 (stats control in the tool row), R-09, R-10, R-12,
   R-21 (ticket 11), R-23 (input cap). Keep changes inside phone mode.
3. **P2 — transcript.** R-14, R-16 plus the table/code/tool-card checks from §5.8.
4. **P3 — desktop.** Parity check only; R-08 is closed as won't-fix (full width chosen).

## 11. Open decisions

1. **Permission preset — resolved 2026-11-06.** Default stays `workspace-write`. Auto review
   is a per-session choice only: DSH rejects it as a future-session default, so the default
   must name a configured preset.
2. **Stats row — resolved 2026-11-06, placement revised 2026-11-07.** On compact the four-chip
   row is hidden and one stats button opens a popover with the four values. The button lives in
   the session header actions, not the composer tool row: a button there collapsed the model
   label at 412. The row returns at medium and wider.
3. **Hero rhythm — resolved 2026-11-06.** Keep DSH's centred hero; do not anchor the composer
   to the bottom. R-05 closes as won't-fix for v1.
4. **Desktop max width — resolved 2026-11-06.** Use the full window width; no reading cap.
   R-08 closes as won't-fix. Guard: `tools/check-phone-css-scope.mjs` proves the phone CSS
   selectors stay scoped; see `docs/desktop-parity.md`.
5. **Settings nav — resolved 2026-11-06.** Keep the horizontal scroll strip and add a
   right-edge fade. No wrap and no mobile redesign for v1. R-04 closes.
6. **Testing contract — resolved 2026-11-06.** Four cells (desktop/mobile × new/existing)
   plus one reviewer, recorded in `AGENTS.md`.
7. **Compact toolbar — accepted 2026-11-07.** Model and permission collapse to two icons beside
   `+` when the row is tight (ticket 12). Approach A: absolute positioning of the official
   trigger, no node moves.
8. **Vocabulary — resolved 2026-11-06.** `GLOSSARY.md` names the terms: permission preset,
   default permission, session permission, new chat, session, compact toolbar.
9. **Native tools pill — resolved 2026-11-07.** Keep both functions (settings, reload) and
   collapse the pill to an edge handle that expands on tap (ticket 10).
10. **Composer input growth — resolved 2026-11-07.** Cap at `min(8 lines, 40 % of the visual
    viewport)`, then scroll inside; the transcript keeps half the viewport (R-23, ticket 13).
11. **Orientation — resolved 2026-11-07.** Phone layout targets portrait only. Landscape is not
    supported, not tested, and carries no acceptance checks; ticket 08 covers 200 % text zoom
    only.
12. **Access-mode picker — resolved 2026-11-08.** The dsh-qol `composer-permission` option
    ("Hide permission dropdown", default on) hides the official trigger with a
    higher-specificity `!important` rule. The plugin overrides it on phone pages with an
    equally specific selector, so the official picker stays visible as an icon; it is never
    duplicated (ticket 11, commit `d0daadd`).
