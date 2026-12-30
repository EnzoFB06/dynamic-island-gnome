# Dynamic Island for GNOME

Turns the GNOME top bar into a floating, macOS-style island.

The clock and the control centre move into a rounded pill at the top centre of the
screen. The bar itself reserves no space, so windows use the full screen height and the
island simply floats over them. Hovering the island unfolds it into a panel with media
controls and a focus timer.

The island is the panel's own centre box, not a second widget drawn next to it, so it
carries the real `dateMenu` and `quickSettings`: clicking the clock opens the real
calendar, and clicking the icons opens the real control centre.

## Requirements

- GNOME Shell **50 or 51**
- Wayland or X11

Built and tested on Ubuntu 26.04 with GNOME Shell 50 under Wayland.

## Install

```bash
git clone https://github.com/EnzoFB06/dynamic-island-gnome.git
cd dynamic-island-gnome
make install
```

GNOME Shell only discovers a newly installed extension at startup:

- **Wayland** — log out and back in
- **X11** — <kbd>Alt</kbd>+<kbd>F2</kbd>, type `r`, <kbd>Enter</kbd>

Then enable it:

```bash
gnome-extensions enable dynamic-island@EnzoFB06.github.com
```

Open the settings with `gnome-extensions prefs dynamic-island@EnzoFB06.github.com`, or
from the Extensions app.

To remove it: `make uninstall`.

## What it does

**Collapsed** — a pill at the top centre with the time and the system indicators. Its
top corners flare into the screen edge with a concave curve, which `border-radius`
cannot express, so each corner is a small `St.DrawingArea` filled with Cairo and kept in
step with the island as it grows.

**Expanded** — hovering for half a second grows the island itself into a panel. It does
not spawn a second surface underneath: `Panel.vfunc_allocate()` pins the centre box to
the panel's height, so the panel's height is what grows, and the content is stacked
inside the island.

The expanded panel is a **deck of panes**, one at a time, and the wheel moves
between them, each one rising or descending into place as it fades, from the
side the wheel came from. A column of dots down the right edge carries the
position -- the wheel moves vertically, the panes move vertically, the indicator
agrees with both -- and the pane's name appears underneath, fading back once you
have landed. The island takes the size of
whichever pane is up -- height always, and width when a pane asks for more --
so each one gets the room it needs rather than the room the largest one needs.

The panes:

- **Now playing** — title, artist, cover art and transport controls for any MPRIS
  player. Remote cover art (Spotify serves an `https` URL) is downloaded once into
  `~/.cache/<uuid>/` and painted from there.
- **A focus timer** — a ring that empties as the session runs down. The length is set
  three ways, because none of them covers every case: presets for the lengths people
  actually pick, a scroll on the ring for a nudge of one minute, and an edit button
  that widens the island into three fields -- hours, minutes, seconds. Tab walks them,
  the arrow keys nudge the one under the cursor, Enter accepts. The length is stored in
  seconds, so a session can be ninety seconds long. While a session runs, a
  coloured dot sits next to the clock in the collapsed island: blue while running,
  amber while paused.
- **Agents** — one robot per Claude Code session that is doing something, each drawn rather than
  assembled from icons, because the state is the pose: a working agent bobs and
  its eyes scan, one waiting on you holds still with its eyes wide, one that has
  finished tilts its head with its eyes shut -- and then, a few seconds later,
  goes. A list of sessions that all finished an hour ago is not information. Up
  to three of them also sit beside the clock in the collapsed pill, so an agent
  working in the background is visible without opening anything. This needs the
  hook below.
- **Search** — the shell's own `SearchResultsView`, the object the overview uses,
  so everything the desktop can already find is found here too and ranked the
  same way. Click the field to type: the island lives in the shell's chrome, and
  chrome does not receive key events, so the pane takes a modal grab exactly as
  the overview does — on the click, never merely because the pane is on screen.
  Escape, or a press anywhere outside the island, gives the keyboard back: a
  modal grab swallows every click, so a field with no obvious way out of it is
  a session that looks frozen.
- **System** — processor, memory and disk as rings, with network throughput and
  uptime beside them, sampled only while the pane is on screen. A button opens
  the full system monitor, because three rings can say that something is wrong
  but not what.
- **Dark mode** — the switch for the companion Smart Dark extension, which darkens
  a window with a shader (web pages, PDFs) and leaves photos and already-dark areas
  alone. It acts on the last application window that had the focus, since the
  island itself never takes it: one button for that window, a chip to make it the
  default for the whole application, and the choice between the smart mode and a
  plain inversion. Smart Dark has no shortcut; this pane is its only control, and
  it says so when that extension is not enabled.

## Events

Four things are worth interrupting for, each with its own motion: a notification
ripples outward, a charger fills a ring, a Bluetooth device sends arcs, and a
finished focus session throws its ring's dots off the edge.

They do not deform the island. Each gets a **detached capsule** -- a pill of its
own, eight pixels below the top edge, where the island itself sits. The island
steps aside while a capsule is up, so one shape appears to become the other;
they never share the screen. Being a separate chrome actor is also what lets a
notification appear while the island is tucked away over a fullscreen window --
only one of the two is hiding.

The capsule plays in three acts, after
[ActivSpot](https://github.com/Devvvmn/ActivSpot)'s notification island:

1. **full** — wide, with the icon, the title and the body, held long enough to
   read;
2. **compact** — it draws in to a small pill carrying the icon and one line, and
   lingers there, the part you catch out of the corner of your eye after you
   have stopped reading;
3. **away** — it lifts, shrinks and fades.

A finished focus session is the exception: it rings three times and then parks
in its compact form until clicked, instead of leaving on its own. It carries
the only control a capsule has -- a mute button that stops the alarm, the part
already playing included, and puts the capsule away. It leaves nothing in the
message list: the capsule waits for you, so a second alert that has to be
dismissed by hand afterwards would only be something else to tidy up. Every other
event is news you either caught or did not; that one is the end of something
you asked to be told about, and announcing it to an empty chair is the same as
not announcing it. Anything that happens afterwards still gets through -- the
parked capsule stands down for it.

The capsule **replaces** the shell's banner rather than joining it: without
that the two are drawn over each other, in the same corner, saying the same
thing. Blocking GNOME's banners also silences them -- MessageTray plays a
notification's sound as it shows one -- so the capsule carries the sound
itself, from the freedesktop theme, following the desktop's own switch for
interface sounds. A finished focus session had no banner to begin with and so
had never made a sound at all.

Hovering holds whichever act it is in; clicking activates the notification the
way clicking the shell's own banner does. Events queue rather than overwrite,
and the capsule shows exactly the set the shell would have bannered -- the same
policy tests, so a muted application or a low-urgency background update stays
quiet here too.

The measurements and the palette are ActivSpot's, from
`scripts/quickshell/notifications`: 8 px from the top, 420x110 and 180x44, a
380 ms shape animation on `cubic-bezier(0.16, 1, 0.3, 1)`, content fading over
280 ms and rising its last eight pixels with a small overshoot, a background at
0.95 opacity expanded and 0.88 compact, a one-pixel hairline in mauve then in
white at 0.08, and Catppuccin Mocha throughout -- which is why the capsule does
not match the island's flat black. It is a different object and is allowed to
look like one. The font is the desktop's own: the reference sets JetBrains
Mono, but a shell extension has no business overriding that.

## Claude Code agents

The extension cannot see inside Claude Code, so Claude Code reports to it: a
hook writes one small JSON file per session into `$XDG_RUNTIME_DIR/dynamic-island/agents/`,
and the island watches that directory. No polling of processes, no reading of
logs.

```bash
make show-hooks     # print what would be written, change nothing
make install-hooks  # register in ~/.claude/settings.json
make uninstall-hooks
```

### T3 Code

T3 Code has no hooks, so nothing can be asked to announce itself. It does keep
its own state in SQLite, and one table answers the question directly:
`orchestration_v2_projection_runs` holds a row per agent turn, with its
provider and a status that reads `running` while the agent works.

`tools/di-t3-bridge` polls that table every two seconds and writes the same
per-agent files the Claude hook writes, so the island needs to know nothing
about T3. The database is opened read-only, and nothing is reported once the T3
server is gone, since a crash leaves its runs marked as running.

```bash
make install-t3     # copy the bridge and start it as a user service
make uninstall-t3
```

Antigravity agents are drawn with the Antigravity mark, which bobs while one is
working; other T3 providers get the robot in violet. The mark is from
[lobe-icons](https://github.com/lobehub/lobe-icons) (MIT) and is a trademark of
its owner, used here only to say whose agent is running.

It merges into whatever that file already holds and backs it up first. The state
directory lives under `XDG_RUNTIME_DIR`, so it is wiped on reboot, and the island
ages out any session that stops reporting. Entirely optional — every other pane
works without it.

**Auto-hide** — by default the island tucks itself away over a fullscreen window and
comes back when the pointer reaches the top. The trigger strip spans the island's width
only, never the whole screen, so the window buttons in the top corners stay clickable.

## Settings

| Group | What it covers |
| --- | --- |
| Shape | Notch or floating pill, corner radius, height, inner padding, top gap |
| Appearance | Background opacity, frosted-glass blur, concave corners, island on every monitor |
| Auto-hide | When to hide (never / fullscreen / fullscreen and maximized), trigger strip size, delays, animation duration |
| Timer | Session length, step of the − and + buttons, number of dots on the ring |
| Behaviour | Reclaim the panel's reserved space, keep the island over fullscreen windows, repair the dock in fullscreen, hide the Activities button |

## Interoperability

Two other extensions overlap with this one, and both are handled automatically when they
are installed — nothing to configure:

- **Blur My Shell** owns `panel.set_style()` and rewrites it on every overview
  transition. The island's transparency therefore lives in this extension's stylesheet
  rather than in an inline style, so the two never fight over the same property. Blur My
  Shell's own panel blur is suspended while this extension is enabled, and restored when
  it is disabled.
- **Dash to Dock Lite** refuses to slide its dock in, and stops its render loop, whenever
  the monitor counts as fullscreen — which leaves the dock invisible but still clickable.
  Those guards are neutralised for the duration of each call, through GNOME's own
  `InjectionManager`. That extension's files are never modified, so its updates are safe.

## Known limitations

- **The interface strings are in French.** There is no gettext setup yet; translations
  are welcome.
- **Secondary monitors get a clock only.** The shell has a single panel, so only the
  primary monitor can host the real clock and control centre. Other monitors get a
  matching island driven by the same `GnomeDesktop.WallClock`, with the same hover
  behaviour. This path is written but has not been tested on a real multi-monitor setup.
- **Compositing stays on over fullscreen windows.** A fullscreen window is normally
  unredirected by Mutter, which bypasses compositing entirely and means nothing the shell
  draws appears over it — the island included. This extension calls
  `disable_unredirect()` so the island can be shown, at some cost in power and
  performance during fullscreen video.
- **Cover art accumulates** in `~/.cache/<uuid>/`, roughly 60 kB per album, with no
  pruning yet.

## Licence

GPL-2.0-or-later. See [LICENSE](LICENSE).

The island's icons are [Phosphor](https://phosphoricons.com) Bold (MIT, see
`icons/neon/LICENSE`), coloured and given their glow by the stylesheet.

Two themes, switched live from the preferences (Appearance → Theme):

- **Neon**: black pill, cyan glowing lines, figures in
  [Oxanium](https://github.com/sevmeyer/oxanium) and typed text in
  [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono).
- **Glass**: smoked glass over a blur, white veils, one blue action, frosted
  rings, type in [Inter](https://github.com/rsms/inter), and colour icons from
  [withicons Glass](https://github.com/withevergrow/withicons) (MIT, see
  `icons/glass/LICENSE`) for devices, the alarm and the battery.

The three fonts are under the SIL Open Font License 1.1 (see `fonts/`).
`make install` copies them to `~/.local/share/fonts/dynamic-island`; the shell
picks them up at the next login.
