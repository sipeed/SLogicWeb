# slogicweb MSO - interface design

**Status: v2 target.** This document specifies what the user sees and does: layout,
controls, interaction, visible lifecycle, visual tokens, copy, accessibility and the
interface review gate. The current code implements the earlier LA-only interface; §17 is
the migration plan. Interface facts are normative here; engine and state facts are
normative in `docs/ARCHITECTURE.md`. `src/ui/NOTES.md` is historical measurement
evidence. A fact lives in exactly one file.

**Document map.** `docs/ARCHITECTURE.md` owns module boundaries, platform/WebUSB
constraints, LinkSession, DeviceProfile, SignalStore, TriggerPlan, the composite state
machine, the settings transaction, panel/view-model contracts, persistence, decoding
runtime, security (C1) and verification. This file owns the window/pointer model, shell,
channel rows, plot, touch grammar, trigger and acquisition UI, presenters, status,
visual system, copy and the UI review gate. C3 (migration) is §17 here; split it into
`docs/MIGRATION.md` when it outgrows this document.

## 1. Principles and scope

- **One instrument, one time axis.** Digital, analog and decoded signals share one
  timeline and one origin. A second axis is a bug.
- **Acquisition first.** Display, measurement, decoding and recording never block the
  capture path. A busy UI must not cost samples.
- **One primary action.** Capture/Stop is the only control that starts or stops an
  acquisition. It has exactly one instance per layout: top bar on wide, bottom action bar
  on compact.
- **One setting, one home.** A value has one editor. Elsewhere it may be read-only or
  directly manipulated; it never has a second editor.
- **Every control declares when it applies.** Live / next acquisition / view / preference.
  The UI shows which, especially while a capture or record runs.
- **Never silently reconfigure.** A change applies live, is staged, or is a named restart
  the interface announces. A running capture is never a hidden side effect.
- **State, not prose.** A lifecycle state is a chip, a badge, a disabled control or a
  short hint. Long explanations belong in tooltips and documentation.
- **One interaction mechanism per job.** Direct manipulation, row slot, popover, sheet,
  dialog or panel; not three of them for the same job.
- **Capability-driven.** Every offered value/action is validated against the
  `DeviceProfile` and the current platform; an unsupported action is disabled with the
  typed reason, never silently absent or failing later.
- **Touch and mouse are peers.** Every action is reachable on a phone with one hand; every
  gesture has a menu or keyboard equivalent. No hover-only information.
- **One source of truth.** Derived values are computed; view models are presentation-ready
  snapshots; panels do not reach App/Device/Store.
- **One time origin.** `displayOrigin()` is T when the current wave has a trigger, else
  the sweep start, else the held wave's T. All axes/readouts/measurements use it.
- **Colour has one job.** Channel/analog colours identify signals. Primary marks actions,
  focus and selection. Amber marks an armed/waiting trigger. Red marks errors and Stop.
- **Flat, tokenised, measured.** Surfaces are flat; tokens from §14; no raw component
  colours/sizes; no per-theme component override blocks.
- **Failures are visible.** Every async action ends in a state or a typed error in the
  top alert banner; nothing only reaches the console.
- **Tests describe behaviour.** UI tests assert view models/DOM/transitions, not source
  text.

## 2. Vocabulary

| Term | Meaning |
| --- | --- |
| **Acquisition** | One Capture→Stop run. It owns a session, sweeps, retention and display. |
| **Sweep** | One device RUN→STOP. Single one; Repeat one per Interval; Loop unbounded. |
| **Retention** | The display window kept in RAM: a finite duration or the Loop window. |
| **Record** | An archive in OPFS, independent of retention; may run while Loop rolls. |
| **Viewport** | The visible time range; policy FollowLive, Fixed or TriggerLocked. |
| **Signal / channel** | A digital channel (D0…) or an analog channel (A0…). |
| **Group** | Signals sharing one sample rate and position space. |
| **Bus** | A display construct built from signal bits; not a device channel. |
| **Analyzer / Decoder** | An attached protocol decoder instance / its protocol implementation. |
| **Profile** | The `DeviceProfile` that declares a device's capabilities. |
| **Link** | The USB session; its state is separate from acquisition/record/view. |
| **T** | The trigger sample; 0 s. Without a trigger the sweep start is 0 s. |
| **Pointer class** | Mouse, touch, pen or keyboard; the active input grammar. |
| **Window class** | Wide, Medium or Compact; the layout grammar. |

## 3. Layout and window classes

```
┌ shell ───────────────────────────────────────────────────────────────────────┐
│ [Device] [Capture ▾] │ [Open] [Save] │ [Panel] [Settings]                    │
├ corner cell ─┬───────────────────────────────────────────────────────────────┤
│ 100 MS/s     │ overview strip (retention / record ranges, viewport frame)    │
│ ⤢ 1.30 ms    │                                                               │
│ + Decoder  T │ ruler                                       ┬ presenter ──────┤
├ label column ┼ plot: grouped rows ─────────────────────────┤ Docked          │
│ D0  ◇ trigger│ digital / analog / math / bus / lanes      │ or Sheet/Dialog │
│ A0  ◇ trigger│ annotations / cursors / T / record band   │                 │
├──────────────┴───────────────────────────────────────────┴──────────────────┤
│ interaction hints for the area under the pointer (never status)              │
└──────────────────────────────────────────────────────────────────────────────┘
```

**Budgets (merge gates):** at most 8 top-bar commands; at most 4 sections per panel;
at most 2 inline actions per row; exactly one Capture/Stop instance per layout; one
presenter and one overlay open at a time. A new command/control must replace one, move
into a menu/section, or wait for a milestone.

### 3.1 Window classes

| Class | Width | Layout |
| --- | --- | --- |
| Wide | ≥ 1000 px | Docked presenter column; toolbar icon + label; plot keeps ≥ 480 px |
| Medium | 760–999 px | Docked presenter ≥ 280 px; toolbar icon + label; plot ≥ 480 px |
| Compact | < 760 px | Presenter is a bottom sheet (or full-height sheet for complex panels); top bar compacts; a bottom action bar holds Capture; labels 104 px; plot keeps ≥ 240 px (rows scroll horizontally below that) |

- The page never scrolls horizontally. Rows may scroll horizontally only when their
  minimum width cannot shrink further.
- Compact is not a shrunken desktop: controls reflow, labels truncate, secondary actions
  move into overflow menus, and the primary action moves to the bottom action bar.
- Safe areas: `env(safe-area-inset-*)` on the shell, bottom interaction bar and sheets.
  The bottom interaction bar sits above the system navigation area.
- Orientation: portrait and landscape are both supported; the sheet height is capped at
  `min(72dvh, viewport − 96px)` and can be dragged between peek and full.
- A persisted pane width is clamped so the other pane keeps its minimum (§15).

### 3.2 Pointer classes

| Class | Grammar |
| --- | --- |
| Mouse | Hover readout, wheel scroll/zoom, drag pan, double-click cursor, right-click context |
| Touch | Tap select, drag pan, two-finger pinch zoom, two-finger drag pan, long-press context, 48 px targets |
| Pen | Hover readout, barrel-button context, drag pan, pinch only when a second touch is present |
| Keyboard | Every action reachable by a shortcut or a focusable control; arrows/Enter/Esc |

The active class is detected from the event (`pointerType`), not from the device; a
hybrid laptop switches grammars per input. Touch layouts never require hover and never
show a control smaller than 48×48 CSS px (24 px for an in-row trigger slot with a 48 px
hit area).

### 3.3 Presenters

One panel view model is rendered by one of three presenters:

| Presenter | When | Behaviour |
| --- | --- | --- |
| Docked | Wide/Medium with mouse or pen | Column beside the plot, resizable; close button; panel switcher in the toolbar. |
| Sheet | Compact, or Medium touch | Bottom sheet over the plot, scrim, drag handle, Close and back; one sheet at a time; height persists per panel. |
| Dialog | A destructive/complex confirmation, or a panel that must block the plot | Centred modal; focus trap; Esc/back/Close; no nested dialogs. |

- The presenter owns placement, dismissal and focus; the panel owns content and callbacks.
  The same panel view model is used by all three.
- A sheet never opens a second sheet; it opens a dialog or a one-level menu.
- Android back closes the topmost overlay, then the sheet; if none is open it is left to
  the browser (never trapped).
- The panel switcher is the only way to change panels. It has one entry per layout:
  toolbar on wide/medium, a "Panels" control in the compact bottom action bar.

### 3.4 Corner cell

The cell where the label column meets the overview strip and the ruler (`#labels-spacer`,
`--labels-w` × `--overview-h + --axis-h`) is the view's own control point, not padding:

- **Overview half — capture summary and Fit.** First line: the displayed capture's rate and
  length (`100 MS/s · 20.0 ms`; the sample count and channel width in its tooltip). It is
  the readout the old status line carried; clicking it opens the Acquire panel. Second
  line: **Fit** with the current view span (`⤢ 1.30 ms`): click fits the viewport to
  retention (`F` is the same action), wheel/Ctrl+wheel over it zoom like the ruler. Fit
  exists only here and in the long-press/context menus — not in the top bar.
- **Ruler half — Add decoder and the trigger column.** `+ Decoder` (HSync's "Add
  decoder" place) opens the Decoders panel with the picker focused; it is enabled without
  a capture, because attached analyzers re-run when data arrives. At the right, a small
  `T` caption heads the column of per-row trigger slots below it.
- With no capture the summary reads "No capture" and Fit is disabled with a reason.
- Compact: the cell keeps only two 40 px icon buttons (Fit, Add decoder); the summary
  moves into the Acquire panel. The hint bar names the cell's gestures like any other area.

## 4. Shell and primary action

Target top bar, left to right (≤ 9 commands):

| Control | Appearance | Behaviour |
| --- | --- | --- |
| Device | Icon + short label; connected tint; connected label is the model and `· Connected` (the state word drops on compact). Disconnected (WebUSB present) it reads `Connect device` and is the bar's highlighted primary control, while Capture stays unhighlighted and disabled; any disabled command is plain grey, never filled | Idle: opens the WebUSB chooser. Connected: opens the device menu (model, serial, USB link — `unknown`, WebUSB reports no speed and throughput is not evidence; Disconnect, Connect another device, Firmware update ↗ which releases the board and opens the public updater). Target: the Link panel. Disabled, with a reason tooltip, when WebUSB is unsupported. |
| Capture / Stop | Primary split button; label/summary names mode and retention (`Single · 10 ms`, `Stream · 1.0 s`, `Record`) | The only start/stop action. Chevron: Single, Repeat, Stream, Autoset. Disabled with the same `canRun` guard for click, keyboard, host interface and debug. |
| Open | Icon + label | Imports a capture. Today it opens a two-row menu: Open file… (`.sr`/`.lwcap`) and Open example (a bundled UART `.sr`, inlined in every build, that loads through the same import path and auto-decodes, so the app can be tried without a device). While the displayed capture is unsaved (device data - running, or completed and not yet saved in any format; an opened file never counts) Open, the example and drag-drop first ask a destructive confirmation (`unsaved.*`; the button asks before the menu's file chooser), and leaving the page triggers the browser's `beforeunload` prompt; the listener exists only while something is unsaved. A confirmed Open stops a running acquisition first. Starting a new capture over unsaved data is deliberately not guarded. A `.sr`/`.lwcap` dropped anywhere on the window opens the same way; while files are dragged over the page the plot shows a dashed "Drop .sr / .lwcap to open" overlay (cleared on drop, leave or dragend), and the empty hint says files can be dragged in. |
| Save / Export | Icon + label | Saves the displayed capture or exports the record; opens the export sheet. Disabled without data. Today it opens a four-row format menu: `.lwcap` (first; lossless, keeps gaps), `.sr` (sigrok session for PulseView), `.vcd` (value change dump: one `$var wire` per channel, the largest exact timescale) and `.csv` (one row per transition: `time_s,sample,channel,level`, after one initial-level row per channel). `.sr`/`.vcd`/`.csv` write the enabled digital channels only. With the File System Access picker every type is offered (the chosen one first) and the picked extension decides the format; otherwise the file downloads. Default name: `<model>_<N>ch_<rate>_<local YYYYMMDD-HHMMSS>` (model = the device's reported name without spaces, `capture` without one), or the opened file's base name. |
| Panel | Icon + label | Shows/hides the presenter and opens the panel switcher. |
| Fullscreen | Icon; pressed tint | Enters/exits fullscreen; follows Save in the view group. |
| Settings | Icon | App preferences: density, shortcuts, about/diagnostics. |
| Agent | Icon; approval dot | Opens a compact dropdown anchored under this button and right-aligned like the Language/Theme menus: connection state, permission mode, pending approvals, the audit log, and one copyable prompt that bootstraps the agent. The setup stays collapsed to a single "Connect an agent" row with the Copy prompt action beside it. A dot badge means an agent action is waiting for approval. |
| Language / Theme | Icon | Right-edge switch group after the flexible spacer, in the order Agent, Language, Theme; Theme is the last command. |

Fullscreen and Settings follow Save in the view group; Agent, Language and Theme form the
right-edge switch group, so the theme toggle stays in the last toolbar slot.

**Compact bottom action bar:** one Capture/Stop split button, a Panels control and an
overflow menu (Open/Save/Settings; Fit is in the corner cell, §3.4). It has no duplicate Capture; the top bar on compact
shows Device and status only. The bar respects safe areas and stays reachable one-handed.

**Capture split menu:**

- Single: one finite-duration sweep; retention only.
- Repeat: one sweep per Interval; retention per wave; the previous wave is held when the
  next is waiting.
- Stream: one unbounded sweep; retention window L; recording may run independently.
- Autoset: a Capture variant that chooses a valid timebase and analog range for the
  current signals, then captures once. It never changes decoder/trigger configuration
  silently; the applied values are shown before start.

**Autoset and recording:**

- Recording is a toggle in the Capture menu and a control in the Record panel; both
  dispatch the same command, not two states. It is disabled with a typed reason when the
  profile or OPFS cannot record.
- A record can start/stop independently of the acquisition; stopping the acquisition
  pauses the record and offers "Finish record".
- No control starts two acquisitions. A second Capture click while running is Stop, never
  "start another".

## 5. Channel rows and analog signals

Rows are grouped: digital groups, analog groups, math/FFT, buses, then decoder lanes.
Every row is one horizontal band aligned with the plot; the label and plot halves share
one anatomy (band or inset card, one separator token).

### 5.1 Digital rows

- 5 px signal-colour strip; `D0` tag; editable name; trigger slot at the right; decoder
  lanes below; row height handle.
- Interactions: click trigger slot → condition menu; double-click name (the row entry;
  Enter/F2 from the keyboard) → settings popover with the name and the signal colour;
  drag label → reorder; drag bottom edge (mouse/pen) or row menu (touch) → height; tap
  decoder lane remove.
- A row's inline controls: trigger slot and row entry (settings/gear), at most two.
- Colour is editable from the row entry (HSV picker plus reset to the index colour of
  §14.2); it applies live and persists with the workspace like the name.
- Touch: the whole row is 48 px minimum; the trigger slot has a 48 px hit area even when
  its glyph is 24 px.

### 5.2 Analog rows (first-class)

Analog channels are not bus rows. Each analog signal has a row with:

- Signal colour strip; `A0` tag; editable name; probe/range chip; `V/div`; zero marker;
  overload badge; trigger preview. The range/V-div/zero/overload are readouts; the only
  row actions are the settings gear and the height grip. The trigger glyph is a
  read-only preview of the row's trigger (neutral when configured, bright only while it
  is the live source) and is never an editor. Dragging the ruler is direct manipulation
  of the same values, not a third action.
- **Range is hardware, scale is view.** Range (e.g. ±1 V, ±16 V) and coupling/attenuation
  are probe settings in the channel editor and require a profile capability. `V/div` and
  zero position are view state and can be changed without affecting the device.
- **Gain is declared, not set.** A group whose profile lists `gains` carries its one gain
  control inside the group's cell in the Acquire panel — the cell that replaces the eight
  D chips reads `A0 [±16 V ▾]`, the select holding the profile's preset ranges (`±16 V`,
  `±8 V`, `±4 V`, `±2 V`). There is no custom-ratio entry and no separate gain row. The
  cell's "?" tip names the declared ratio, says the gain must match the module's own
  setting, and gives bits and the calibrated step per code (`8-bit · 137.3 mV/code`). The
  official module's binary switch settings are 1×, 2×, 4× and 8×, listed in ascending
  gain: each step halves the range (±16, ±8, ±4, ±2 V), so the list is never reversed. The
  row label names the range ("±8 V"). Changing it rescales the display, V/div (reset to
  the gain's default, the finest 1-2-5 step showing the whole range) and trigger level,
  never the device, and is allowed while a capture runs without restarting it. A
  configured trigger level keeps its volts, re-snapped to the new code grid and moved to
  the range edge when outside it (not restored if the gain is changed back); a waiting or
  Loop trigger is retuned live, like a level drag, and a finished capture keeps its T.
  Because the host cannot read the module's switch, the first enable of each bank (and
  every re-enable) shows a confirmation row with the four range buttons; picking one
  declares the gain and dismisses it.
- The row's right ruler carries the graticule, `V/div` and the trigger level. Dragging
  the trigger line edits the same analog condition as the editor; it is not a second
  trigger.
- **The ADC module clock follows the analog input.** Firmware S/N 202611241007+ gates the
  100 MHz pin (R32 AUX 7): the session switches it on while an analog group is active and
  off otherwise, because the pin is an EMI source while it runs. The Advanced section
  shows the readback (`on · active`, `on · no activity`, `off`, or `always on` for a
  pre-gate image); there is no second switch. An analog capture whose clock could not be
  enabled is refused instead of recording flat codes.
- **The ADC clock noise filter is a per-session view/analysis option.** The Acquire
  panel's analog section carries one `ADC clock noise filter` checkbox (default off,
  persisted). It applies a zero-phase comb of 500 kHz notches (Q 100 at the 50 MHz line)
  at every multiple of 50 MHz -- the 50 MHz spur and the 100 MHz clock's harmonics --
  folded into 0..Nyquist for the actual sample rate: every 50 MHz from 50 to 400 MHz at
  800 MS/s, 50/100/150/200 at 400 MS/s, 50/100 at 200 MS/s, 50 at 100 MS/s and every
  10 MHz from 10 to 80 at 160 MS/s. It filters the reconstructed analog codes for every analog
  group: the trace, hover/cursor readings, measurement rows and FFT/XY read the filtered
  fractional codes, while the captured bytes, device/software triggers, raw exports and
  saved files stay unfiltered. The windowed readers pad by the filter's pole decay so a
  partial window matches the full capture. The trace envelope above 2^20 visible samples
  falls back to the raw envelope (the comb's time-domain change is far below one
  converter code), keeping a zoomed-out redraw bounded.
- An overload badge (amber/red, with text) appears when the ADC clips; it never auto-ranges
  silently. Autoset may choose a new range once, with the change shown. The row's own
  vertical autoset (`A` on the focused ruler, or the ruler's context menu, which also
  holds Reset = double-click/`Home`) is view state only, allowed while running: it fits
  the visible window's min..max into about 80% of the row's divisions with the finest
  1-2-5 V/div of the gain's steps and centres it (zero clamped to the row); a flat or
  empty window gets the gain's default. The ruler animates to and labels the new V/div.
- The trace is drawn as sampled: below one sample per pixel (and for holds at least
  8 px wide) a held code is a flat line to its last sample, then the one-sample step,
  never a ramp across the hold; denser data is the smooth curve through the samples.
- The analog trace uses the channel colour; the grid is a shared graticule token; 0 V is
  a solid line, other divisions dashed.
- No analog row exists without a profile analog group; the panel says why the control is
  disabled.
- **Row layout: Stacked (default) or Overlay.** The analog row's settings dialog (its
  last field, an Overlay checkbox) and the ruler's context menu switch one shared setting.
  Stacked keeps one row per analog source. Overlay draws the ADC groups into one band: the
  band is as tall as its tallest participant, and each group keeps its own colour,
  calibration, V/div and 0 V position.
  Bus rows that are not ADC groups keep their own row in both layouts. Only the focused
  group's left cell is shown for the merged band, which has no per-row height grip
  (there is no single row to resize); a single-source row keeps its grip. Switching back
  to Stacked restores every source's row exactly as it was. The layout is saved with the
  workspace; focus is not.
- **Focus owns the ruler.** Exactly one ADC group is focused. It owns the visible voltage
  ruler, the trigger handle, Autoset, the wheel/drag/keyboard vertical edits and the
  hover readout; focusing another group retargets all of them without touching that
  group's configuration or the acquisition. A focus whose bus disappears (removed, or
  outside the selected width) is pruned and falls back to the first group.
- **The plot corner carries the source chips.** In Overlay, a chip strip at the plot's
  top-left, sibling to the ruler surface and never inside the left label cells, lists
  the merged band's groups in row order: colour swatch plus name, the focused chip
  pressed, and a localized focus action as its accessible name. Chips are keyboard
  reachable; clicking, Enter or Space focuses that source only. Stacked draws no strip:
  there every row is its own source, so neither focus nor visibility needs a chip.
- **Display visibility is a session-only Overlay state.** Each Overlay chip carries its
  own visibility button next to the focus chip, with a localized show/hide action as its
  accessible name and its pressed state as the source's display state; the eye glyph is
  slashed when hidden, so the state is never colour alone. A hidden group keeps its chip,
  its name and its row slot but is not drawn. Hiding the focused group retargets focus to
  the first remaining visible group; hiding the last visible group keeps the band, its
  height and its focused ruler and paints an all-hidden note in the band and a disclosure
  line in the strip instead of an empty chart; focusing a hidden group shows it; showing
  a group never steals focus. The set is session state: it is not written to the
  workspace, is pruned when its bus disappears, and never reuses a bus view's
  `hideSources`. Stacked ignores it entirely.
- **Each chip reads its source's cursor voltage.** While Overlay is shown and a cursor is
  placed, the focused cursor's sample — the active cursor, or the first placed one — is
  read from the current acquisition wave through the exact single-point reader, one code
  per visible group, and each chip shows that number in the group's own calibration
  beside its name. The value is text on the chip,
  so it never depends on colour, and its accessible name carries the cursor it belongs
  to. A gap, a sample outside the current wave, a group missing from the loaded capture,
  or a held previous wave shows `--` with the reason disclosed (the strip states the
  previous-wave case once); no old Repeat composite sample is ever read as current data.
  The readout refreshes in place on the cursor refresh path, never from a drawing frame,
  and it changes neither the cursor positions nor `1/Δt`.

- **Reference traces compare live data with a saved snapshot.** Each analog source saves
  at most one reference through its own ruler context menu (`Save reference`, reachable by
  pointer and by the keyboard context-menu key / `Shift+F10` on the focused ruler); the
  same menu removes it, and it lists references whose group is no longer available with
  an unavailable state so they remain removable. A save copies the exact codes and unknown
  masks of the visible window out of the current acquisition wave — never the Repeat
  composite's old layer, which is cropped away and disclosed (a held previous wave refuses
  the save outright, because its viewport is that wave's coordinates), and never a render
  frame or the display copy — together with the capture rate's sample period, the start relative to
  the displayed trigger origin, the source's gain, zero code and volts-per-code, its
  colour, its group and its name. The window is bounded to 1,048,576 samples per trace and
  four traces per session (about 8 MiB outside the capture budget); an oversized, empty or
  previous-wave window is refused with a stated reason and nothing is saved — never
  silently decimated. A reference draws in its own source band, time-aligned through its
  saved sample period, dashed and dimmed beneath the live trace, converted by the
  calibration saved with it (a later live gain or V/div never rewrites its volts), clipped
  by the band and broken at unknown samples. It owns no graticule, ruler or trigger, and
  hiding its Overlay source hides it without deleting it. References are session-only:
  they survive a capture replacement while their group exists, vanish on reload, and are
  never an input to measurement, statistics, Persistence, FFT or XY.
- **The persistence trail is display, never data.** A band can retain the traces of the
  waves that just completed: on every unique eligible completed Single/Repeat wave (the
  shared acquisition predicate) the band's offscreen surface is attenuated by `1 - 1/N` —
  an exponential trail whose weight decays by that factor per wave — and the current
  visible band traces are drawn into it once, then it is blitted under the live trace and
  above the graticule. N is a trail time constant, not a ring of
  exactly N kept frames: the N+1th wave does not delete the oldest one, it decays it.
  Never a ring, never an animation frame, never a missed or empty wave, and never a
  reference - references, chrome, rulers and the trigger keep out of the surface, so live
  traces and saved references stay visually distinct. The trail is a picture of what was
  drawn; nothing reads its pixels back.
- **The trail length is global.** One Off/8/16/32 control sets it for every analog band
  and lives in the **Automatic measurements** section (§6.3), not in a ruler menu and not
  per source. It changes no acquisition setting, and Loop disables it, because a
  continuous rolling window has no finite wave boundary to count. Stop freezes whatever
  is on the surface; a new capture session or replacement, Clear, a removed band and any
  display/calibration change clear it and say why. A pan or zoom gesture is an explicit
  viewport change and clears too, while a following live window only advances the
  position: it never clears, so a Repeat session accumulates its trail in FollowLive.

### 5.3 Buses, math and decoder lanes

- A bus row is a display construct built from signal bits; its editor owns wiring, clock,
  encoding, style, height and hide-sources. The row shows status and one edit entry.
- Math/FFT rows are derived signals (A+B, A−B, ×, FFT magnitude/phase, etc.). Their
  sources are signals, not device channels; they have no trigger slot. Math/FFT runs on
  the visible retention window (or a selected window), never on an unbounded capture.
- Decoder lanes sit under the signal that carries them; the analyzer label, status and
  remove action are in the row. Decoding follows the retention window and states whether
  it is a snapshot.
- The analyzer form lists channel mapping first, then the decoder's main options, then the
  Attach/Apply action; the remaining options sit in a collapsed "Advanced options"
  disclosure under the action. A decoder whose channels are all optional (UART) starts
  with its first channel mapped, and a mapping that reads no channel is refused in the
  form. Clicking an attached analyzer's name loads its mapping and current options into
  the same form ("Edit UART", decoder locked); Apply replaces the old result by
  re-decoding with the new options.
- The decoder picker shows sigrok's short name and the localized long name
  ("UART - 通用异步收发器"); the stored value is the id. Its search ranks protocol aliases
  first (串口 → uart, IIC/I²C → i2c, 单总线/1-Wire → onewire_link, 红外/IR → ir_*; a prefix
  of a shown name counts as an alias), one alias table for every locale; then the fuzzy
  match on name, localized long name and id. Common protocols (uart, i2c, spi,
  onewire_link, can, usb_signalling, ...) rank first among hits of one tier.
- Channels are matched by name when the form seeds a mapping: a capture channel whose
  name, or one word of it, is a decoder channel's id, name or a common synonym
  (UART_TX → TX, I2C_SDA → SDA, MOSI0 → MOSI, SCK → CLK) is prefilled and the form says
  "Matched by channel name". A channel the user set by hand is never moved again.
- sigrok's "-1 = off" for a free integer option (UART packet delimiter/length) shows as
  an empty field reading "off"; the stored value stays -1.
- **New data re-decodes.** With "Auto-decode" on (per session, default on), every attached
  analyzer re-runs after a capture stops and after a file opens — never during ingest;
  Repeat waves between intervals are not decoded, the session's last wave is. Opening a
  file keeps an analyzer only when every channel it maps exists in the file; the others
  are removed and named in a dismissible panel note. Channel names are not compared
  (sigrok files usually carry generic D0..Dn names). A decode that finds nothing says
  "no annotations" on the row.
- **Bus views** are a section whose header row carries one `Add` button at its right; Add
  opens the bus editor in a dialog (the presenter's Dialog form), not an inline form. Each
  listed bus view has exactly two inline actions, `Edit` (the same dialog, prefilled) and
  `Remove`; bit-order swap lives in the editor. An analog bank's row is managed by its
  Analog button and shows `Remove` only.
- A bus/decoder never changes capture channels or trigger conditions.

### 5.4 Row height and groups

- Wide: digital rows 26–34 px, analog 80–480 px, lane rows 18–26 px; compact touch:
  digital 48 px, analog 96–480 px, lanes 32 px. Analog heights snap to 80, 120, 160, 240,
  320, 400, 480 px (handle drag, arrow keys); a new analog row starts at 160 px.
- **An analog row's graticule follows its height**: about 38 px per division, an even
  count from 4 to 8 (≤ 160 px: 4, 240 px: 6, ≥ 320 px: 8), so 0 V stays on a line. Resizing
  keeps V/div and the zero position; a taller row shows more divisions and a wider range,
  exactly like a scope with a bigger screen. A gain's default V/div is the finest 1-2-5
  step showing the whole range on the row's current division count. In Overlay the merged
  band takes the tallest participant's height on that same division rule, and the
  per-row height grips are hidden: the focused ruler is the only editable scale there.
- Row height is per-channel view/workspace state; double-click/row menu restores the
  default. Group headers are 32 px (compact 40 px) and collapse their rows.
- Group headers show the group's rate and channel range; an analog group shows its
  hardware range and resolution.
- Reordering never changes signal identity or capture indices.
- **Row density.** Digital rows auto-fit the plot between a 48 px floor and 72 px; when
  that floor does not fit, the stack scrolls. Settings → **Compact rows** (persisted
  workspace preference, default off) lowers the digital floor to 24 px: the cell keeps
  only its head line (name, original id, trigger slot) and drops the reserved decoder
  strip — an attached decoder keeps its own 20 px lane — so 32 channels fit a 768 px
  plot. Analog rows and lanes keep their sizes. It is an opt-in mouse density: it gives
  up the 48 px touch row (§5.1), which is why it is off by default.
- **Hide idle channels.** Settings → **Hide idle channels**
  (persisted, default off) hides rows whose channel has no edge anywhere in the capture
  on screen (one whole-capture summary column per channel, `low ≠ high`). A note row
  after the last row, pinned to the bottom of the stack, says how many are hidden
  ("12 idle channels hidden (no edges) · Show"); clicking it turns the setting off.
  Unsupported/assumed: the filter applies only to a capture at rest — while an
  acquisition runs or stops every row shows; a channel carrying a decoder lane is never
  hidden; a capture with no edges anywhere hides nothing; rows the capture does not have
  (a widened width) are not idle, they are blank.
- **Capture-panel channel chips show/hide rows; they never change what is acquired**
  (the channel width does). Each chip's tooltip and accessible name say so
  ("D3: click to show/hide (does not affect capture)"); a hidden chip has a dashed
  outline in its channel colour and a muted, struck-through label.
- **A band's trail surface is the band's box.** It is allocated per current analog band at
  the plot's CSS width and the band's height, at the device ratio, so resizing a row,
  switching Stacked/Overlay, or changing the device ratio reallocates and clears it like
  any other display change; removing the band releases its surface. Surfaces never
  outnumber the bands and never grow with time.
- **The ruler, overview and corner stay pinned while rows scroll.** The label and plot
  columns grow to the row stack's height (`#scroll-area` `align-items: flex-start`, both
  columns `min-height: 100%`): a sticky box only pins inside its containing block, and a
  column capped at the viewport height let them scroll away past the first screen.

## 6. Time, plot, overview and measurements

### 6.1 One timeline

- The ruler is sticky and shows time relative to `displayOrigin()`. T is labelled; time
  before T is negative. The unit appears once per axis.
- Tick labels are absolute, signed times ("-100 ms", "0 ms", "1.4 ms"), all in one unit
  with one decimal count derived from the labelled step; no label is relative to another
  tick. A unit is promoted before a label needs four integer digits. Only a fine step far
  from T (e.g. 100 µs at 4.97 s) shows a single base at the left ("4.972 s") with signed
  offsets ("+0.4 ms"). Labels are placed by measured width and dropped, never
  overprinted, when they would collide (`axisLabels.ts`, `timeAxis.ts`).
- Multi-rate groups share the time axis; group headers show rates. A digital edge is drawn
  at its exact position; an analog group is resampled by time for the viewport, never by
  raw index.
- The trigger marker and T marker are distinct: the trigger marker is the configured
  condition; T is the matched sample. Both can be shown, never conflated.
- The viewport is bounded by retention; panning cannot leave it. A Fixed viewport that no
  longer fits falls back to the mode default, never a silent Fit.

### 6.2 Overview strip

- Shows the whole retention window, or the fixed Loop D window while locked; in Loop it
  never follows the retained length. Its scale and ticks are stable.
- The viewport is a 1.5 px frame; the record range is a separate band when recording.
- Click/tap centres; drag pans; pinch/wheel zooms. A gesture sets Fixed (except under a
  trigger lock, where it moves only V inside D).
- While locked, the true start is `T − f·L`; the 64-sample front-drop residue cannot
  shift it. A manual pan/zoom keeps coordinates in D, so a sub-window stays put while
  the waveform updates in place.
- The record band shows recorded ranges and gaps; it is not the same as the viewport.

### 6.3 Cursors and measurements

- The Measure panel has an explicit **Add cursor**; plot double-click/double-tap is an
  accelerator only. One command has one implementation: the button, double-click,
  double-tap and the long-press menu all dispatch "add cursor here"; none is a separate
  editor. A cursor is dragged by its handle (48 px touch target); per-row
  delete; no global destructive Esc.
- A cursor's numbered chip on the ruler is a handle too: a press on a chip (its painted
  box; 48 px target on touch, nearest chip wins where targets overlap) drags that cursor
  instead of panning, through the same grab/move path as the plot — the drag keeps the
  press offset (no jump), and snaps to edges of the row under the pointer once it is
  dragged down over the plot. Over a chip the ruler shows a grab pointer; elsewhere a
  ruler drag still pans.
- Cursors are session state and say "Session only"; they are not restored on reload. A
  new acquisition clears them with a visible notice; a Repeat wave inside the same
  session remaps them by the display-origin delta and keeps them.
- Measurement rows reference named cursors; missing references are empty selects.
- The Measure surface keeps four sections in one order: Cursors, Cursor distance, Edges,
  **Automatic measurements**. Automatic measurements is the last section of
  that page and the surface stays inside the four-section panel budget of §10: no sidebar
  page, tab or fifth section is added.
- Automatic measurements read one real active ADC group as the source — a group exists
  only where its eight-bit bank bus view does, which at 32 channels is A0–A3 and at 16
  A0–A1; with no such bus view the source list is empty, the source select is disabled and
  the rows read "no analog group selected" — a window of Viewport or a chosen pair of
  existing cursors, and eight catalog parameters of which Frequency, Vpp and RMS are the
  default rows of the first group and the other five are added on demand. A Source select
  narrows the list to one group or to All and changes no row. The section names the
  resolved window's length in samples on its own line ("Window: 300,000 samples") under the
  range controls whenever a window resolves, and omits the line when none does; a truncated
  scan still states the whole window there and discloses its analyzed prefix on each row;
  the interactive scan starts with the 65,536-sample prefix and re-reads the whole window
  (up to 1,048,576 samples) when that prefix holds fewer than two qualified crossings, so
  a low-frequency wave is measured over a full period instead of a partial cycle.
  Rows are managed from the section's own footer: each row removes itself, "Add
  measurement…" opens one modal catalog of the eight parameters grouped Vertical and
  Horizontal — each row naming its method in a sentence that carries no live count — and
  toggles one parameter on the catalog's source, which is the section's Source select,
  without closing the dialog; Done, Escape and a backdrop press close it and return focus to
  the section's rebuilt Add button. "Clear all" asks through the shared confirmation first,
  clears every row whatever the filter shows, and returns the Source select to All; one
  Undo then restores the rows in their exact order and ids without re-applying the old
  filter, and its notice is a status line rather than a live region on the value rows. The
  section says so when no row is left.
- Every collapsed row states its parameter and its value with unit (or "–"); the method
  and the resolved window live in the row's expandable details, which names what is
  measured — the mean period of its qualified crossings for Frequency, exact code extrema
  for Vpp, DC-coupled RMS of exact samples for RMS. A qualification that changes the value
  ("partial: x of y samples", a clipped window, missing samples, …) stays on the collapsed
  row, joined by the readout dot; a healthy row with no qualification shows no status line
  at all, and a row with no value states its reason there instead. Opening the details
  never repeats the collapsed row's text.
- **The analog row carries its measurements like a scope.** Each visible measurement row
  also paints a small opaque, trace-coloured chip at the bottom-left of its group's
  waveform row ("Vpp 3.3 V"), left to right in panel order; a merged band shows each
  group's chips in its own colour. Chips reuse the panel's exact value text, so the two
  readouts cannot disagree, and stop before the V/div readout instead of overlapping it.
  They stay visible while the time view shows a traced analog group, whichever sidebar
  page is open; only an FFT/XY view hides them. The panel remains the complete,
  accessible record.
- No value is shown for no source, no window, a window with no usable sample (empty or
  wholly unknown), an older capture on screen, or a Frequency row with no qualified
  crossing or only one. A value that exists carries its qualifications instead: a window
  clipped to captured samples, missing samples, a sustained endpoint run at code 0 or 255,
  a sample touching either ADC rail, a period near the sample limit, or a crossing cap. The
  FFT summary carries the same rail warning, so a clipped amplitude is never reported as a
  clean peak. No state leaves an earlier value or an earlier qualification up.
- Cursor `1/Δt` stays the manual reciprocal it always was: automatic measurements are a
  separate readout with their own source, window and status, and never restyle it.
- The analog row layout never changes what is measured: automatic measurements still
  read each ADC bank's own current-wave codes, and every vertical view edit (Autoset,
  V/div, zero) follows the focused source in Overlay.
- **Per-source cursor voltages are a third, separate readout.** The Overlay chip strip
  prints, on each visible group's chip, that group's own code at the focused cursor,
  converted with its own gain, and it covers every visible group rather than the focused
  one alone. The sample comes from the current acquisition wave through the exact
  single-point reader: a gap, a position outside the current wave, a group absent from
  the loaded capture and a held previous wave all read `--`, with the reason disclosed on
  the chip or, for the previous-wave case, once in the strip. Hiding a group removes its
  value with the trace, Stacked shows none, and the readout is text so it never relies on
  colour. It moves no cursor, restyles neither the position text nor `1/Δt`, and starts no
  clock of its own: the values are recomputed only when a cursor, the wave or the
  visibility changes.
- **Capture** is the third range and the one deliberate exception to window-bounded
  scanning: it analyses the whole retained current wave (`[0, length)`) instead of what the
  viewport shows, and says so — its window line reads "Window: 300,000 samples (captured
  1,200,000 – 1,500,000)", naming the absolute captured range beside the sample count. It
  runs as one user-requested, cancellable job in fixed 16,384-sample chunks inside the
  existing frame callback: no new clock, no progress while the Cursors surface is hidden,
  and nothing published unless every requested sample was read. The section states
  "Analyzing capture: 98,304 / 300,000 samples (32%)" as a progress bar with its own
  Cancel, and a cancelled job says so and offers Analyze again; rows carry no value until
  the job completes. Loop captures and a still-running Single/Repeat capture report that a
  completed capture is required instead of restarting an unbounded job, and an ordinary
  Repeat wave inside a stopped session is a stable capture. Cancelling or replacing the
  job (source, parameter, range, gain, trigger, rate, store, row set) discards its partial
  aggregates; only a completed job feeds the rows.
- Selecting a row's parameter-and-value region expands one details block in place (a
  down chevron marks it closed, an up chevron open) without making every numeric update a
  live-region announcement. The block names the row's method and window and lists Current,
  Mean, Min, Max, sample StdDev (N−1 denominator, "–" while fewer than two samples exist),
  Count, and the number of results excluded from the aggregates, plus Reset for this row and
  Reset all. Statistics are explicitly cross-acquisition: one valid result per eligible
  completed Single or Repeat wave measured while the Cursors surface is visible. A Loop
  reports them unavailable, a wave that finishes while the surface is hidden is counted as a
  skipped visibility interval instead of being scanned in the background, and an animation
  frame, a cursor move, or a duplicate completion notification never increments Count.
  Invalid, clipped, gapped, truncated or range-clipped results are excluded and counted,
  and a row whose analysis is still pending offers neither a sample nor an exclusion.
  Eligibility is the shared acquisition predicate — completed, non-Loop, non-empty, not a
  missed trigger — so a memory-aborted wave never counts. The population is identified by
  source, parameter, range selection (kind plus the two cursor identities, never the live
  viewport window), calibration, threshold and slope, hysteresis and artifact window, and
  sample rate inside one capture session; a Repeat wave or a store replacement keeps the
  population, while a new session, a file or device replacement, or a row removal and
  re-add starts a new one. Welford accumulation keeps Count, Mean, M2, Min and Max in
  constant memory, stops at 512 samples, and then reads "512 (capped at 512)" instead of
  sliding. Reset clears history without touching the current value, the rows, the range,
  the cursors or the acquisition, and the whole model stays session-only.
- Rise/fall, overshoot, top/base and amplitude remain future parameters under the same row
  contract. Period and Duty are catalog rows: Period is the same mean same-slope qualified
  interval divided by the sample rate (never a transform of a rounded Frequency), and Duty
  counts known samples at or above the trigger level over complete qualified periods only,
  excluding and counting the periods that contain gaps or clipping. Nothing scans on a
  clock while the Cursors surface is hidden: Viewport and cursor-pair windows recompute on
  settled input changes and on that surface's own live refresh, and the Capture job
  advances a chunk only on a frame drawn while the surface is visible.
- Math/FFT rows are measurements too: they state their sources, window function, bins and
  units; they never silently change the acquisition.

- Reference traces are a display-only comparison, never an analysis input: they add no
  source to the automatic-measurement list, contribute no sample to statistics,
  Persistence, FFT or XY, and saving or removing one leaves every measurement row and
  statistic byte-identical.
- **Persistence is a display-only trail of completed waves.** One Off/8/16/32 control in
  this section sets the trail length for every analog band and changes no acquisition
  setting. Each unique eligible completed Single or Repeat wave — the shared predicate
  above: completed, non-Loop, non-empty, not a missed trigger — attenuates every band
  surface by `1 - 1/N` and repaints the current visible band traces once, so the shortest
  setting is the fast trail and the longest is the slow one. Stop freezes the surface:
  the last wave stays visible and nothing more is submitted until another wave completes.
  Loop has no finite wave boundary, so the control is disabled with that reason and no
  history accumulates behind it. A new capture session or capture replacement, Clear, a
  removed band, and every viewport-span, size, DPR, `analogLayout`, sample-rate, V/div,
  zero, gain, calibration or source-visibility change clear the surface and state the
  reason; a pan or zoom gesture is an explicit viewport change and clears at once, while a
  following live window only advances the position and never clears, so a FollowLive
  Repeat session keeps accumulating; an ordinary Repeat wave inside the session never
  clears, and Stop clears nothing.
  `viewMode` is deliberately absent from that key: an analysis view hides the retained
  surface and pauses new commits, and returning to Time resumes them without clearing.
  Persistence is session-only (never in the workspace snapshot) and never an input to
  automatic measurements, statistics, References, FFT, XY or a saved capture; toggling it
  or its length leaves every measurement row and statistic byte-identical.
- **The analysis view is a display mode of the same measurement section.** One
  Time/FFT/XY switch in the measurement section chooses it; FFT or XY replaces the visible
  plot with one analysis canvas while the Time DOM and canvases keep their state hidden.
  The switch changes visibility only: it never starts, stops or reconfigures an
  acquisition, moves a cursor, rewrites the viewport, T, trigger, source vertical settings,
  References or Persistence, and returning to Time redraws the retained surface. The
  analysis canvas occupies the visible plot column — the scroll viewport below the sticky
  overview and axis strips — not the channel-row content height, so its labels stay on
  screen while rows overflow; a window/sidebar resize, a row-count change and a scroll of
  the stack reposition it on the ordinary frame path. FFT reads one real ADC group at a
  time and reuses the same Viewport, cursor-pair and whole-capture range as the rows
  above it; XY reads two.
- **FFT input is exact and bounded.** It reads contiguous calibrated codes from the
  current acquisition wave (`captureStore`) only; a Repeat composite's older-layer
  coverage is cropped and disclosed, never treated as current data. An internal gap
  refuses the transform instead of filling it, and N is the largest power of two no
  greater than the bounded span anchored at the window start — no zero padding and no
  decimation — with 65,536 samples as the initial main-thread cap. Hann is the default
  window; Rectangular, Hamming and Blackman remain selectable.
- **FFT normalization and disclosure.** One-sided amplitudes use the coherent window gain
  with no factor two at DC or Nyquist, and dBFS references a nominal 127.5-code
  full-scale sine (the quantized endpoints cannot represent an ideal unclipped sine at
  exactly that amplitude); linear voltage peak is printed beside it. The section states
  source, sample rate, N, analyzed and requested spans, delta-f, ENBW and RBW, Nyquist,
  window, the dBFS reference, the 8-bit quantization floor and the transform bound. DC is
  reported separately in text and is never a point on the logarithmic axis, whose minimum
  defaults to the first usable bin so the whole spectrum is on axis until the operator
  pans, zooms or picks a preset.
- **FFT axis and inspection are analysis-only.** The frequency axis is logarithmic with
  1-2-5 ticks; each device column shows the maximum covered bin, and a column with no
  exact bin shows only a nearest-bin point, never a connecting segment. Wheel, drag and
  keyboard pan/zoom change display bounds only. Peak frequency is labeled with parabolic
  log-magnitude interpolation between bins, with the raw bin stated beside it; hover names
  the nearest bin. Running updates use the section's own 500 ms
  `analysisPanelAt` branch inside the frame callback, stopped updates are event-driven,
  and no second rAF or timer is added. While FFT is shown the automatic-measurement
  surface is not presented at all: no measurement rows, source filter, range, cursor pair,
  Persistence or capture-progress controls, and no section legend, so the Time/FFT/XY
  switch, the FFT controls and its summary are what remain. The row model still reports
  `paused` internally and scans nothing; statistics and Persistence commit only in Time
  mode. FFT is never an input to or output from References, Persistence or an acquisition.
- **XY view is a relationship of two real analog groups.** X and Y selects name two
  different active ADC groups; both read the same current-wave window as the rows above
  (Viewport, cursor pair or whole capture), and Repeat composite coverage from an older
  layer is cropped and disclosed rather than paired with current data. Pairing is
  same-index only: pair i is drawn only when sample i is known on both sources, with no
  interpolation, resampling or carried value across a gap. Requested, plotted and
  gap-excluded pair counts are printed, and fewer than two known pairs, one unavailable
  source or the same source on both axes is a stated refusal instead of an empty plot.
  The analysis reads at most 65,536 pairs (`XY_MAX_ANALYZED`, the same bound as the
  automatic rows and FFT) of the requested window as an exact prefix; a wider window states
  the analysed and requested counts together, and the pair and gap counts stay exact inside
  that prefix.
- **XY axes and density are display-only.** X and Y are independent calibrated voltage
  axes with source and gain labels, linear 1-2-5 ticks, the exact 0 V lines emphasized and
  Y pointing up. Ranges default to each source's full calibrated code span; Fit samples is
  an explicit display command that pads the observed pair extrema onto a 1-2-5 range. V/div
  and zero changes stay Time-only settings and are not edited from XY. Points render into
  a bounded density buffer with no connecting lines and no time order; the plot ceiling is
  2^18 points, above that analysis bound, so every analysed pair is plotted and a lower
  requested ceiling would use a stated uniform display stride rather than truncation. The
  per-pixel density ceiling, saturated pixel count and 8-bit quantization step are disclosed
  in text.
- **XY is orthogonal to the acquisition.** It never creates or moves a time cursor or T,
  never edits trigger, acquisition or viewport state, and never writes References or
  Persistence; returning to Time restores every field unchanged and redraws the retained
  surface. Its source, range and fit choices are session-only. Running updates use the
  same separate 500 ms `analysisPanelAt` branch as FFT, stopped updates are event-driven,
  and no second rAF or timer is added; the automatic-measurement surface is not presented
  in the XY view either (the switch, the XY source/range/Fit controls and its summary are
  what remain), the row model still reports `paused` internally, and statistics and
  Persistence commit only in Time mode.

### 6.4 Plot painting

- Digital: 1 px traces, channel-colour wash below high; dense transitions become byte
  blocks; a busy line omits the wash.
- Analog: 1.5 px trace with a min/max envelope when zoomed out; dots when samples are far
  apart; clipping at row edges; overload badge. Below four samples per device-pixel column
  the trace is a monotone cubic through the samples (no overshoot, never folds back in x),
  not an envelope; an envelope column is the min/max of the samples timestamped inside it.
- Gaps: a hatched neutral pattern with a text/tooltip reason; pending data: a dotted
  neutral pattern. Neither is drawn as a level.
- Decode blocks use role colours (framing, address, command, control, data, check,
  handshake, line, error) and never guess protocol meaning. Errors are red and shaped,
  not colour alone.
- Cursors, T, trigger line and record band are overlay layers; the waveform moves under
  them in the same frame.

### 6.5 Decoded results

- The Analyze panel lists the events of the selected decoder: time, kind and fields, one
  row per event; the list states its window (retention or record) and whether it is a
  snapshot.
- Implemented as "Decode results" on the decoders page (`decodeResultsPanel.ts`): time
  from the displayed origin (T, else the capture start; negative before T), annotation
  class, text. Rows default to the decoder's main rows (per-bit rows left out, as on the
  lanes). A Text view joins consecutive annotations of a row into lines (UART ascii
  "H" "e" "l" "l" "o" reads "Hello"; `[0A]` ends a line, framing start/stop bits are left
  out, an idle gap starts a new line). The list is virtual and filtering runs in slices,
  so a million-annotation result does not block the page. Copy (selected/all, capped at
  100 k lines) and Export CSV/TXT write the listed lines; the range is the whole decode or
  the visible window at the time it is chosen. Selecting a row pans its block into view;
  selecting a block on the plot does not yet select the row.
- Selecting a row highlights the matching block and pans it into view; selecting a block
  selects the row. A search/filter uses the same field model.
- Copy/export writes the listed fields; the range control offers the visible window or
  the whole decoded window.
- Decoder errors are rows with the error role, not a traceback; unsupported fields are
  shown as text, never silently dropped.
- A running Loop's decode result does not claim to track every roll; it says "snapshot at
  …" and can be refreshed.

## 7. Input grammar

The plot, axis and overview share one grammar; the target under the pointer selects the
object. Every gesture has a visible equivalent.

| Input | Plot | Axis / ruler | Overview | Keyboard |
| --- | --- | --- | --- | --- |
| Mouse drag | Pan; drag a cursor/trigger handle | Pan; drag a cursor's chip moves that cursor | Pan frame | Arrows pan |
| Mouse wheel | Scroll rows (zoom with "wheel zooms" on) | Same | Same | — |
| Ctrl/⌘ wheel, pinch | Zoom at pointer | Zoom at pointer | Zoom at pointer | `+` / `=` / `-` |
| Shift wheel | Pan | Pan | Pan | `←` / `→` (Shift: half a screen) |
| Mouse double-click | Add cursor | Reset analog scale over a ruler | No action; use Fit | — |
| Touch double-tap | Add cursor | Reset analog scale over a ruler | No action; use Fit | — |
| Right-click | Context menu | Context menu | Context menu | Context-menu key / long-press |
| Touch tap | Select row/nearest edge; tap a trace shows the readout | Select/centre | Centre | Enter |
| Touch drag | Pan | Pan | Pan frame | Arrows |
| Two-finger pinch | Zoom at midpoint | Zoom | Zoom | `+` / `-` |
| Two-finger drag | Pan | Pan | Pan | Arrows |
| Long-press | Context menu (Add cursor, Measure, Fit, Trigger level) | Context menu | Context menu | Context-menu key |
| Pen hover | Readout; barrel button context | Readout | Readout | Focus readout |
| Pen double-tap | Add cursor | Reset analog scale | No action | — |

Wheel rules (one decision, `wheelGesture.ts` `wheelAction`, shared by the plot, axis,
overview and the hint bar):

- Default: a plain wheel only scrolls the rows (when every row fits it does nothing; it
  never zooms) and Ctrl/⌘+wheel zooms. Shift+wheel always pans.
- Settings > "Wheel zooms" (PulseView habit, persisted in the
  workspace, off by default): a plain wheel always zooms and Ctrl/⌘+wheel scrolls rows.
- Ctrl/⌘+wheel is always swallowed over these areas, so the page itself never zooms.
- Keyboard `+`/`=`/`-` zoom one wheel notch about the view centre; `←`/`→` pan a tenth of
  the view, Shift half of it. Ctrl/⌘/Alt chords stay the browser's.

Rules:

- One active gesture at a time. A drag that moves more than 3 px is not a tap. A pinch
  cancels a pan; a second finger never starts a second action.
- Touch targets: 48×48 CSS px; in-row trigger slots 24 px visually but 48 px hit area.
  Row height handles have a 24 px visible band and a 48 px touch band.
- No hover-only information: every hover readout is available by tap/long-press/focus.
- Browser gestures that would reload/scroll the page are suppressed only on the plot and
  only when the gesture is ours; text inputs, accessibility gestures and system back
  still work. `touch-action` and `overscroll-behavior` are scoped.
- Android back: close the topmost overlay, then the sheet; never trap it. A destructive
  dialog requires an explicit choice; back cancels it.
- The magnifier (touch/pen) shows the sample under the finger at 2× while dragging a
  cursor or trigger level; it never changes the data.
- Micro-adjust: after a tap selects a cursor/trigger, +/− buttons or arrow keys step one
  sample/one ADC code; a long drag is coarse.

## 8. Trigger UI

- **Conditions are owned by rows.** A digital row's gear opens the six modes; an analog
  row's gear opens its row dialog, which offers None/rising/falling plus the level inside
  the declared gain's range (the crossing qualification is profile-dependent and is not a
  control). The Trigger panel previews, removes and explains; it is not a second editor.
- **Trigger panel:** enable, source/summary, condition list, pre-trigger, execution owner
  (read-only), state chip. For a profile with `mixed: false`, a Digital/Analog family
  choice is shown; switching retains the other family's stored conditions but they are
  not armed. For `mixed: true`, both families' conditions are ANDed and no family switch
  is shown.
- **States:** configured (neutral), armed (warning), filling (pre-fill holdoff), waiting,
  triggered, auto (an analog sweep - Single, Repeat or Loop - that forced after one window without a crossing: shows
  the untriggered data, labelled "Auto (not triggered)", no T marker), released, pending
  (Next badge), not-found (digital only: analog never ends as not-found). Only one family/state is bright;
  the other family is neutral, never falsely armed.
- **Enable:** turning it off leaves conditions stored and neutral; removing a condition
  never turns it off. Configuring the *first* condition while the trigger is off (a
  digital edge mode, or an analog rising/falling crossing) turns it on: that is the
  user's intent to arm (`edgeTriggerAutoArms`, `analogTriggerAutoArms`). Level and
  don't-care modes do not auto-arm. While a capture is running free (the mask was off at
  start), enabling it — explicitly or through that auto-arm — restarts the capture so the
  matcher can begin waiting, and the panel shows "Restarting…" while it does. Matching
  cannot begin mid-stream, so there is no deferred next-capture state.
- **Pre-trigger:** percentage/time, with the profile cap and the resulting history;
  per-group sample counts are read-only. The panel never promises more history than the
  ring can hold. The trigger waits until that window has filled (pre-fill holdoff), so a
  triggered capture holds the full window; if it ever holds less, the status shows the
  actual pre-trigger obtained. During the holdoff the status says "Filling the
  pre-trigger window (elapsed / total)… the trigger cannot fire" instead of "Waiting";
  the elapsed time is estimated from wall time since the stream armed at the capture
  rate (the page receives nothing from the matcher while it waits). Loop shows it only
  before its first match.
- **Retune/restart:** while waiting, edits retune and say "Retuned"; after a match they
  are pending for the next acquisition. A restart is a named "Restart to apply" action
  and never a hidden side effect. A Loop analog display detector may retune live; the
  chip says "Live detector".
- **Loop:** D/V are visible in the panel and overview; a digital one-shot lock says
  "Released" and how to re-arm; an analog detector says "Live". The UI never implies a
  released digital lock can re-lock.
- **Execution:** device vs host is a read-only fact in the panel; the user edits the plan,
  not the execution path.

## 9. Acquisition, retention and recording UI

- **Modes:** Single/Repeat/Stream in the Capture split menu; the Acquire panel shows the
  mode read-only plus duration/interval/window and retention.
- **Lifecycle:** every editable control displays Live/Next/View/Preference according to
  `ARCHITECTURE.md` §5.3. While running, the panel lists "Pending for next capture" when
  any Next edit exists. A restart action is explicit.
- **Link bandwidth:** a profile's `RateTier.recommendedHz` is the rate the USB link was
  measured to sustain at that width (5 Gbit/s: 200 MB/s, so 4/8/16/32 ch =
  400/200/100/50 MS/s; 400 MB/s aborts at every width). It is the connect default, never
  a ceiling. When the effective rate is above it — chosen by the user or forced by an
  analog group — the Acquire panel shows a warning under the rate ("32 CH @ 100 MS/s may
  exceed the USB link bandwidth (sustains 50 MS/s)"). **At-risk combination:** an
  analog group needs an ADC rate of at least 100 MS/s, so 32 channels plus analog on a
  5 Gbit/s link cannot stay inside the recommendation; the warning says the analog input
  forced the rate and that fewer channels lower the load. The UI never narrows the
  channel selection to avoid it. WebUSB cannot name the link class, so a 10 Gbit/s link
  gets the same (conservative) warning.
  The rate list marks every option above the recommendation ("200 MS/s (may exceed
  bandwidth)") so the risk is visible before choosing; the options stay selectable.
  Every rate the app moves on the user's behalf is announced under the rate ("Sample rate
  raised from 10 MS/s to 100 MS/s (required by the analog input)"). Turning the last
  analog group off restores the rate the first one replaced, re-clamped, unless the user
  picked a rate in between.
- **Memory ceiling:** Single/Repeat stores share the Loop window's 2 GiB packed-sample
  budget (`maxCaptureSamples`: 8 ch 2^31 - 1, 16 ch 2^30, 32 ch 2^29 samples). A finite
  request that would exceed it is cut at the ceiling; while a capture runs, the panel shows
  the ceiling readout as "about x s left at this rate" on the 500 ms panel clock, in
  warning style within 10% of it. Reaching it ends the capture with the samples kept and
  prints nothing; only a failed allocation raises the banner's plain "out of memory"
  notice. Neither crashes the tab. A big .lwcap save streams bounded parts with
  "Saving… x%" and fails with a plain "out of memory" notice, not the raw allocation
  error.
- **Retention:** the panel shows kept bytes/time, the limit and the loop window; when the
  limit binds, a warning names the consequence. It never silently trims the trigger lock.
- **Record:** a separate state (`off/armed/recording/paused/exporting/error/full`), with
  bytes, duration, OPFS quota and a "Recover unfinished record" action. Recording is
  independent of the capture mode; a Loop may record while rolling.
- **Suspended/lost:** a backgrounded page shows `Suspended` with a resume action; a lost
  device shows `Lost` with reconnect, never a fake running state. A record in progress is
  marked paused/recoverable.
- **Progress:** one progress line per active operation (capture, record, export, import);
  cancel is offered unless the operation cannot be interrupted (then it says so).
- **Autoset:** a Capture variant; it shows the chosen timebase/range in a review line
  before starting. It does not change trigger/decoder configuration silently.

## 10. Panels and presenters

Target panels (each with at most four sections):

| Panel | Sections |
| --- | --- |
| Device | Link, Profile, Notes |
| Acquire | Acquisition, Retention, Notes |
| Trigger | Enable/source, Conditions preview, Pre-trigger, State |
| Measure | Cursors, Cursor distance, Edges, Automatic measurements (range, row management, whole-capture analysis) |
| Analyze | Analyzers, Buses, Results, Status |
| Record | State, Capacity, Export, Recovery |
| Settings | Appearance, Behaviour, Shortcuts, About |
| Diagnostics | Test mode (Normal, test pattern, Software test, USB max-speed — Software test is host-generated and needs the 32-channel board), USB register console (only with Settings > Developer tools on; persisted, off by default), Loop/decoder metrics |

On a platform without WebUSB, the Device panel states the typed reason and offers file
replay/Demo; Capture is disabled. The rest of the interface still works on imported data.
Until that panel exists, a dismissible browser-support notice (neutral surface, warning
icon, `role=status`, below the error banner) says the browser can only view and decode
files and names Chrome/Edge; it mentions HTTPS/localhost only when the cause is an
insecure context. The empty-state hint then offers files only; with a device connected it
prompts Capture instead of inviting a connection.

Settings › About shows the app version, PWA/update state, licenses and the storage
clear-data action; an update is an explicit prompt, never a silent reload. Today it is a
modal dialog from the Settings menu: name, version and build id (package version and
short git hash, `dev` when absent), `GPL-3.0-or-later · no warranty`, the copyright, and
plain links to the source repository, LICENSE and NOTICE.md.
The update state
comes from `getUpdateState()` / `onUpdateStateChange()` / `applyUpdate()` in
`src/ui/pwaUpdate.ts` (`off` without a service worker, `idle`, `ready`). A waiting version
also shows a notice under the platform notice — "A new version is ready. Reload to use it."
with Reload and Later; Later hides it for this page load, the state stays `ready`.

- One panel at a time; one presenter. The panel switcher opens it; the same control closes
  it. A collapsed panel leaves a full-height 24 px reopen strip at the right edge (in flow,
  covering no plot; 32 px with a 48 px hit area on touch).
- Each panel has exactly one header naming its scope; a panel never renders another
  panel's header or two headers.
- Panels never contain the primary Capture action or a second editor for a row-owned
  value.
- A panel's view model is presentation-ready; the presenter does not re-derive values.
- On compact, the panel switcher is in the compact bottom action bar and the sheet is
  the presenter; on wide, the switcher is in the top bar and the presenter is docked.
- There is no Assistant chat and no provider key in the page. External AI agents connect
  over CDP with the repository `slogicweb` Skill. The toolbar Agent button opens a
  dropdown anchored under it and right-aligned to the button, like Language and
  Theme: connection state (`agentHello`/`agentPing`/tool calls,
  stale after 20 s), action permission (ask / allow / read-only), the approval queue for
  capture and decoder actions (60 s unanswered = denied), and a 24-entry audit log.
  The same dropdown teaches the setup with one copyable prompt, collapsed by default to
  a single row (title plus Copy prompt): it carries the page URL, a platform-appropriate
  CDP launch command, the `debug`/`agentHost()` surface and the approval/USB guardrails,
  so the agent performs every step and the user only pastes the prompt. The optional
  repository skill (`~/.claude/skills/slogicweb/SKILL.md`) is named in the prompt when
  present.
  Reads and view moves always run; capture/attach/stop ask first unless allowed, and
  read-only refuses every mutating host call. The top alert banner remains a first-class
  UI surface.

## 11. Interaction hints, errors and progress

The bottom bar is a context-sensitive mouse hint bar. It names the area under the
pointer and lists only the gestures that area's handlers implement, each with a small
inline mouse glyph (the used wheel or button lit) and any Ctrl/Shift keycaps. It is a
polite live region, so assistive technology reads the area and hints when they change.

| Area | Hints |
| --- | --- |
| Waveform | wheel per §7 (scroll rows, or zoom with "wheel zooms" on); the other of Ctrl+wheel; Shift+wheel pans time; drag pans; double-click adds a cursor |
| Time axis | wheel per §7; Shift+wheel pans; drag pans; dragging a cursor's numbered chip moves that cursor |
| Overview | wheel per §7; Shift+wheel pans the timeline; click or drag centers the view |
| Channel labels | wheel scrolls rows; the row gear opens that row's settings, the trigger glyph is a read-only state preview |
| Side panel | wheel scrolls the panel |
| Toolbar | click activates the command |

- Hints are mapped from handler behaviour, not from aspirational documentation: an
  area never advertises a gesture its code does not implement.
- With no capture, zoom/pan/cursor gestures are omitted because their handlers no-op.
  The bar keeps the gestures that still work (scrolling, opening a file) and says how
  to get a capture.
- A fatal error appears only in the prominent top alert banner; the bottom bar does
  not summarize errors. The banner has a dismiss action and uses the destructive
  token pair in both themes.
- A capture ended by a device or link failure is reported in the banner with its cause,
  never as a completed capture. For a failure with a known remedy the banner leads with
  the plain conclusion and what to do, keeps the diagnostic under a collapsed
  "Technical details", and may offer one remedy button that only changes settings (e.g.
  lower the rate); Capture/Stop still starts the next capture.
- The same plain-first-sentence rule covers a file that will not open (wrong type,
  unsupported content, damaged), a failed or oversized decode, the decoders failing to
  load, and a capture the board ended with no data or a dead USB transfer
  (`failureNotice.ts`); the raw diagnostic stays under "Technical details".
- Errors are typed (`unsupported-platform`, `permission`, `busy`, `handshake`,
  `profile`, `transfer`, `lost`, `suspended`, `memory`, `quota`, `record-full`, ...) and
  actionable; the diagnostic code stays in the console prefix.
- A failed device acquisition (Connect, the silent re-acquire, Retry) is classified as
  busy (another tab or program such as PulseView/DSView holds the interface; narrowed to
  "another slogicweb tab" when one answers a same-origin presence probe), permission
  (udev rule / exclusive holder), lost or unsupported. The banner shows the diagnostic,
  then the remedy on its own line, and a Retry action (granted device first, then the
  chooser) for every kind except unsupported. There is no forced takeover.
- Every async operation has a busy and terminal state; no silent catch.
- The bar never becomes a log; diagnostics go to the Diagnostics panel.

## 12. Menus, popovers, sheets and dialogs

| Surface | Use | Rules |
| --- | --- | --- |
| Menu | Choose one of a short list (device, capture mode, panel, export) | Anchored; one level; Esc/back/outside closes; focus returns. |
| Popover | Small anchored editor for one control (colour, distance readout, select list) | No scrim; one at a time; Enter commits, Esc/back discards; focus returns. |
| Sheet | A panel on medium/compact touch | Scrim, handle, Close/back; one sheet; height persisted. |
| Dialog | Complex/destructive edits or confirmations | Focus trap; Esc/back/Close; title names the object; primary action explicit. |
| Inline section | A panel value that applies immediately or next | No overlay; lifecycle badge rules apply. |

- One `OverlayController` (ARCHITECTURE §6) owns the stack: opening a transient surface
  closes its siblings; Escape/back closes the topmost; focus returns by token.
- No nested popovers or sheets. A second chooser is a dialog or a one-level menu.
- A menu item that opens another surface ends in a chevron; a checkmark is a choice.
- Destructive actions name the object and consequence; they are never adjacent to a
  primary action without confirmation.
- A control titled "Toggle" toggles; a three-way choice is a menu with a chevron/checked
  items.
- Replacing an interaction deletes its old markup, CSS, test selectors and docs in the
  same change.

## 13. Accessibility and keyboard

- Every icon button has `aria-label`; toggles `aria-pressed`; menus
  `aria-expanded`/`aria-controls`; sheets/dialogs trap focus and restore it; the resizer
  is a separator with keyboard steps.
- Focus ring 2 px `--ring`, offset 2 px; never removed without a replacement.
- Keyboard: `Space` Capture/Stop, `F` Fit, `Esc` close/cancel, `+`/`=`/`-` zoom, `←`/`→`
  pan (Shift: half a screen),
  `Tab` moves focus, `Enter` activates. Shortcuts never fire in a text field, the
  debug/test composer or a dialog.
- Touch: 48 px targets, visible labels, no gesture-only action; TalkBack labels for rows,
  trigger slots, cursors and charts; back closes the top layer.
- Screen reader: charts expose a summary and the focused cursor/measurement; the decoded
  list is a table/list with headings; errors are live regions.
- Reduced motion collapses transitions to 1 ms; no viewport glide.
- Contrast: text ≥ 4.5:1, graphical marks ≥ 3:1; colour is never the only encoding for
  gap/pending/error/armed.
- Orientation change preserves the viewport and focus where possible; sheets reflow.

## 14. Visual system

### 14.1 Surfaces and text

| Token | Use |
| --- | --- |
| `--canvas` | plot background and waveform field |
| `--chrome` | shell, label column, bottom interaction bar |
| `--raise` | dialogs and sheets |
| `--menu` | menus/popovers |
| `--control` / `--control-hover` | inputs and buttons |
| `--line` / `--line-2` | dividers and rules |
| `--ink` / `--ink-2` / `--ink-3` | primary/secondary/caption text |
| `--primary` | actions, focus, selection |
| `--warning` | armed/waiting trigger; overload warning |
| `--alert` / `--alert-wash` | errors, Stop, destructive |
| `--grid` / `--veil` | graticule and segment/record bands |
| `--analog` | analog signal accent, distinct from primary/warning |

- One semantic token contract; no per-theme component override blocks; theme switching
  changes values only. The canvas reads the same palette source as CSS.
- Light and dark are selected pairs, not an automatic flip; each meets contrast.
- Chrome metrics (`--toolbar-h`, `--axis-h`, `--overview-h`, `--status-h`, `--labels-w`,
  `--panel-w`) are shared by CSS and canvas layout.

### 14.2 Signal and role colours

- Digital channels cycle through eight probe-wire colours; the cycle is by channel index,
  not by display order. Analog channels have their own cycle/accent (`--analog` family).
- Channel 0's red is a data colour, never the error red. Errors, Stop and destructive
  actions use `--alert`.
- Decode roles: framing (neutral), address (blue), command (violet), control (green),
  data (teal), check (magenta), handshake (olive), line (ink/pattern), error (red).
  Roles are protocol-independent; a block's lane names its decoder.
- Gaps use a neutral hatch; pending uses a dotted neutral; neither uses a channel colour.
- Armed/waiting uses amber; a configured but inactive condition is neutral.

### 14.3 Type and density

| Role | Size / weight | Use |
| --- | --- | --- |
| Page title | 18 / 600 | sheet/dialog/panel title |
| Section | 14 / 600 | section header |
| Body | 13 / 400 | controls, labels |
| Metadata | 11 / 500 | ticks, captions, chips |
| Eyebrow | 10 / 600 uppercase | group labels |

- Touch density: body 14 px, controls 48 px high, minimum 16 px gutters; desktop density:
  body 12–13 px, controls 28–32 px. Density is a token, not a per-component choice.
- Numbers use tabular figures; no text below 10 px; labels that would collide are omitted.
- Radii: 4 px controls, 8 px containers, 999 px pills. Spacing 4 px scale.
- Exactly one implementation per control class: input, select, segmented control,
  checkbox, toggle, menu, chip.

### 14.4 Motion

- 120 ms enter, 100 ms exit, ease; sheets slide, menus/popovers pop/fade, dialogs fade the
  backdrop. No motion for viewport gestures, waveform draw, hover readout or while the
  canvas is busy.
- Reduced motion sets durations to 1 ms and removes glides.
- The waveform, annotations, ruler and overlays move together in every frame; a panel
  opening does not stretch the old canvas.

## 15. Copy, numbers and i18n

- Locales: `en`, `zh-CN`, `fr`, `ru`; default follows the browser, stored choice wins.
- Every user-visible string, including accessible names/titles, comes from the catalog at
  render time; static HTML carries only a bootstrap fallback with the same key. No
  concatenation; whole sentences with parameters.
- Terms: Capture (not Start), Stop, Interval, Duration, Window, Retention, Record,
  Trigger condition, Cursor, Measurement, Analyzer/Decoder, Bus, Signal, Profile, Link.
- Units: ns/µs/ms/s, Hz/kHz/MHz/GHz, MS/s, V, A, dB, CH. One space between value/unit;
  locale grouping; times at the origin are negative before T.
- Touch copy says "Tap", mouse copy says "Click"; shared copy avoids both. A hint never
  relies on hover alone.
- Decoder-produced names/fields pass through untranslated; surrounding labels localise.
  Annotation row and class names ("RX data", "Address write") are metadata and localize
  through `decoder.<id>.row.<rowId>` / `decoder.<id>.ann.<classId>` (uart, i2c, spi,
  onewire_link, can; others show sigrok's English), in the results list and the lane
  labels. The annotation payload text stays English: the decoder builds it at run time
  with values spliced in, and it must match sigrok/PulseView output and exported files.
- `<html lang>` and the tab title (`app.title`) follow the active locale. The label column,
  the plot (waveforms, annotations, scales) and numeric readouts carry `translate="no"` so
  browser page translation never rewrites data; the empty hint opts back in.
- Every key switch (channel width, Analog, trigger enable/source, capture mode, test mode)
  carries one plain sentence: what it does, when to use it, its effect. Longer detail goes
  in a "?" help tip (`.help-tip`, tooltip on hover/focus/tap), never a panel paragraph.
  Every Settings → Appearance row carries one such circled `?` beside its short label and
  explains itself on hover and on keyboard focus, so the option names stay scannable.
  No implementation terms ("matcher", "local step", "wave"): say "trigger", "capture",
  "previous capture". Test mode 2 is a "test pattern", never "simulator" (confusable with
  Analog). The host-generated mode is "Software test": it needs the 32-channel board, the
  board only arms the capture (no data is read from it), it runs untriggered, and it is a
  demonstration rather than a measurement.
- Threshold choices name the logic family they suit (`thresholdOptions.ts`), e.g.
  "1.65 V (3.3 V logic)"; every choice is annotated, including the higher switching
  points 1.8 V (3.3 V logic) and 3.3 V (5 V logic) for noisy signals. The plain voltage is
  still what the device receives. The official ADC module's output bus is 3 V logic, so
  1.5 V is annotated "3 V logic, official ADC" (not TTL), and while any analog group is
  active with another threshold chosen, the Acquire panel states the matching choice.
- The Shortcuts dialog lists the keyboard keys and the mouse/touch gestures, following the
  "wheel zooms" setting; the hint bar and the dialog never disagree with the handlers.
- Errors name the operation and keep the diagnostic code in the console prefix.

## 16. Interface review gate

### 16.1 Anti-patterns

Review blockers:

- A second Capture/Stop, or a panel control that starts an acquisition.
- A setting that silently restarts/reconfigures a running acquisition or record.
- A lifecycle state explained only by prose while the control looks unchanged.
- A new top-level command without removing one; a new always-open section without a
  group/collapse; a second editor for a row/plot value.
- A raw colour/size in a component rule; a per-theme component override block.
- A touch action that requires hover, or a target below 48 px.
- Dead markup/CSS/tests/docs for a replaced interaction.
- A hint bar that advertises a gesture the area does not implement, or does not wrap
  at compact widths.
- A label that promises behaviour the code does not implement.
- A panel with two headers, or a mode that hides link/capture/trigger state.
- A console-only failure.

State/commit/persistence/test anti-patterns are in `ARCHITECTURE.md` §10.

### 16.2 Feature admission checklist

1. **Home** — which window class/presenter/panel owns it? Which existing control moves or
   goes away to stay within the budgets?
2. **Profile** — which capability key gates it? What is the disabled reason when absent?
3. **Source of truth** — which field stores it? What is derived? (`ARCHITECTURE.md` §4-5)
4. **Lifecycle** — live/next/view/preference? What does the badge say while running,
   waiting, matched, recording, suspended, lost?
5. **Running state** — restart/retune/stage? Is the restart named? Does it discard data?
6. **Trigger/record** — arm/disarm/retune, record start/pause, Single/Repeat/Loop.
7. **Persistence** — workspace, record, preferences, session only, or none? Migration?
8. **View model/presenter** — which view field/callback? Does the panel stay unable to
   reach App/Device/Store? Does it work in Docked, Sheet and Dialog?
9. **Input parity** — mouse, touch, pen, keyboard; 48 px targets; no hover-only.
10. **Accessibility** — label, role, focus return, back behaviour, screen reader.
11. **Copy** — all locales, whole sentences, terms match §2/§15.
12. **Security/platform** — any new network/file/USB behaviour updates the security
    contract (`ARCHITECTURE.md` §9).
13. **Tests** — behaviour/view-model tests, SimDriver where relevant; typecheck/build.
14. **Docs** — this file and `ARCHITECTURE.md` updated as owners require.

### 16.3 Definition of done

- Interface rules satisfied; engineering checks (`ARCHITECTURE.md` §10) pass.
- Checked at 1400 px (mouse), 900 px (pen/mouse) and 360 px (touch), portrait and
  landscape, dark/light, `en`/`zh-CN`, reduced motion.
- Touch path tested on Android with OTG (or SimDriver until hardware exists); back
  behaviour verified.
- Keyboard and screen reader path exercised; focus returns.
- No new console error/unhandled rejection; CSP has no new violations.
- This document matches the shipped interface.

## 17. Migration (C3)

The current code is the pre-v2 LA interface. Migration is staged; each stage keeps the app
runnable and updates the owning contract first.

| Stage | Work | Owner document |
| --- | --- | --- |
| 0 | Docs split and cross-links; v2 contracts accepted | ARCHITECTURE/DESIGN |
| 1 | `platform/` probes, `LinkSession`, `DeviceProfile`, SimDriver; no model branches | ARCHITECTURE §1-3 |
| 2 | `SignalStore` digital + gaps + float64 positions; old `SampleStore` adapter | ARCHITECTURE §4 |
| 3 | `TriggerPlan` single source; composite state machine; `mayEdit`; one settings transaction | ARCHITECTURE §5 |
| 4 | Shell/presenters: Docked/Sheet/Dialog; bottom action bar; panel registry | DESIGN §3-4, §10 |
| 5 | Analog signals as first-class rows; range vs scale; overload; multi-rate timeline | DESIGN §5-6; ARCHITECTURE §4 |
| 6 | Mixed TriggerPlan P1; analog trigger UI; Loop D/V under the new model | ARCHITECTURE §5.1; DESIGN §8 |
| 7 | Recording/OPFS; export/recovery; retention vs record UI | ARCHITECTURE §4.3, §7; DESIGN §9 |
| 8 | Touch grammar, magnifier, long-press/back, 48 px audit | DESIGN §3, §7, §13 |
| 9 | First-party decode default, Pyodide optional; worker protocol | ARCHITECTURE §8 |
| 10 | PWA/offline, CSP/security, T0/T1/T2, Android/device matrix | ARCHITECTURE §9-10 |
| 11 | Remove Assistant entry; keep host interface debug/test only | ARCHITECTURE §6; DESIGN §10 |
| 12 | Delete replaced generations (CSS, selectors, docs, tests) and finish the migration | both |

The 23-item current-interface debt list is superseded by this table; keep the item-level
detail in `src/ui/NOTES.md` and the issue tracker, not in this contract. A stage is done
only when its contract tests and the UI/migration checklist pass.

M0 also carries the current-interface debt that the new contracts expose: one trigger
condition store; one `commitSettings`; `AcquisitionState` + `mayEdit`; explicit cursor
add and session-only label; one viewport owner; one panel render/update path; one bus
editor; one semantic token layer; behavioural tests instead of source-text suites; delete
the replaced channel-dialog generation; move panel logic out of `app.ts`; one persistence
registry. These are prerequisites for stages 3–4, not separate product features.
