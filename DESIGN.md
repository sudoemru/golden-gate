# Design — Golden Gate panel

<!-- Written at finish from the built world (src/panel-page.ts), 24.09.2026. -->

## World
A flight-recorder readout station. The ledger is the recording; the panel is the desk where it is played back.
The page is oscillograph paper (a measurement surface: a 40 px major / 8 px minor grid), activity is drawn as
ink traces, and exactly one signal colour — recorder orange (the real colour of a "black box") — marks what
the gate stopped and what the operator has selected. At night the paper becomes a cockpit panel; the orange stays.

## Tokens (CSS custom properties on :root, dark via prefers-color-scheme and data-theme)
| Role | Light | Dark |
|---|---|---|
| paper / paper-2 / paper-3 / sheet | #edf0ea / #e4e9e2 / #dbe1d8 / #f6f8f4 | #0e1311 / #141b18 / #1a231f / #111815 |
| ink / ink-2 / ink-3 | #131c17 / #46534b / #5c6a61 | #dde6e0 / #a8b5ad / #8b998f |
| rule / rule-2 | #c5cec3 / #d6ddd3 | #27322d / #1f2924 |
| signal / signal-ink / signal-wash | #e8490f / #b23508 / 10% | #ff6a2c / #ff8d5c / 12% |
| lane / lane-soft (trace ink, brain bars) | #26332b / #8c9a90 | #c9d5cd / #5d6c63 |

Signal is reserved: gate deny/ask/route marks, receipt rings and wires, the "now" pen, the active channel dot,
golden-rule tag, destructive confirm. Nothing decorative is orange.

## Type
System stacks only (zero dependencies): UI `-apple-system … system-ui`; data `ui-monospace, SF Mono …` for
numbers, ids, paths and times — never as costume. Scale: 11 / 12.5 / 13.5 (base) / 17 (section) / 16 (claim).

## Components
- **HUD** (48 px, sticky): recorder-box mark, chain lamp, live pen tail, range segment, theme switch.
- **Channel rail**: names + tabular counts; active = orange dot + weight. Becomes a horizontal strip ≤ 820 px.
- **Trace**: SVG strip chart, one lane per agent (sqrt-scaled bars), a dashed gate lane with triangle/diamond
  marks, a brain lane (learned bars, hint/recall dots, distill ticks), time axis in mono. Hover = readout
  cursor + dark readout card; click a bucket = log filtered to that window. Draws in with a pen reveal.
- **Readings band**: ruled rows with dotted leaders (label ····· value), never hero numbers; auto-fit columns.
- **Event log**: grid rows (time · agent · what); allow-decisions hidden; new rows flip in (split-flap).
- **Drawer** (440 px, pushes main aside on desktop, bottom sheet on phones): fact, standing, receipts;
  receipts inside the window are ringed on the trace and wired to the list with orthogonal dashed current.
- Buttons: ink solid (primary), ghost (secondary), signal (irreversible retire). Chips: pill, ink when pressed.

## Motion
One authored moment per surface: the trace pen reveal; plus the flap of a live row and the current along a
receipt wire. Exponential ease-out; everything off under prefers-reduced-motion.

## Deliberate exceptions to the detector
- Grid background: it IS the measurement surface of this world, not decoration.
- Dense type scale: an Operate surface read at arm's length next to a terminal.
