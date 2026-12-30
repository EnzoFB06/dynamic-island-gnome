/* Dynamic Island -- GNOME Shell 50
 *
 * Turns the existing top panel INTO a macOS-style island rather than hiding it
 * and building a replacement alongside. That distinction matters: panelBox is
 * registered as chrome with `trackFullscreen: true`, and
 * LayoutManager._updateActorVisibility() reassigns `actor.visible` outright on
 * every visibility pass, so any hide() we apply is undone moments later.
 *
 * So instead:
 *   - the panel background goes fully transparent and keeps only its centre box,
 *     styled as a rounded island;
 *   - dateMenu and quickSettings both live in that centre box, so the clock and
 *     the wifi/battery/volume icons share one island and the screen corners stay
 *     free for window controls;
 *   - the panel actor becomes non-reactive, so clicks land on the window
 *     underneath everywhere except on the buttons themselves;
 *   - the panel's strut is dropped, so windows reclaim the full screen height
 *     and the island overlays them instead of reserving space.
 *
 * Dropping the strut has one consequence worth spelling out, because it drives
 * most of what follows: a maximized window then covers the monitor exactly, and
 * Mutter reports that monitor as being in fullscreen. Everything keyed on
 * `monitor.inFullscreen` reacts -- the shell hides the panel, and dash2dock-lite
 * refuses to slide its dock in and stops its render loop. Both are handled here
 * so a maximized window behaves like a maximized window.
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Mpris from 'resource:///org/gnome/shell/ui/mpris.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {PaneDeck} from './panes.js';
import {DarkModePane} from './darkmode.js';
import {SystemPane} from './system.js';
import {EventKind, EventMonitor} from './events.js';
import {CAPSULE_ACTOR_NAME, DetachedCapsule} from './capsule.js';
import {SearchPane} from './search.js';
import {AgentStrip, AgentsPane, AgentWatcher} from './agents.js';
import {neonIcon, rethemeIcons, setNeon} from './neon.js';
import {applyThemeClass, caps, paintArc, setTheme, theme, tracked} from './theme.js';

/* Indicators gathered into the island, in display order. */
const ISLAND_ROLES = ['dateMenu', 'quickSettings'];

const WATCHED_KEYS = [
    'style', 'bg-opacity', 'corner-radius', 'island-height', 'top-gap',
    'side-padding', 'reclaim-space', 'hide-activities',
    'island-blur', 'blur-radius', 'blur-brightness',
    'keep-in-fullscreen', 'fix-dock-fullscreen',
    'autohide-mode', 'reveal-edge', 'hide-delay', 'animation-duration',
    'expand-on-hover', 'expand-delay', 'shelf-width',
    'all-monitors', 'reveal-margin', 'concave-corners',
];

/* Blur My Shell paints its own full-width blurred strip behind the panel and
 * overrides the panel background, which would sit right through our
 * transparency. Suspend just that component while we are enabled. */
const BMS_UUID = 'blur-my-shell@aunetx';
const BMS_PANEL_SCHEMA = 'org.gnome.shell.extensions.blur-my-shell.panel';

const BLUR_EFFECT_NAME = 'dynamic-island-blur';

/* dash2dock-lite. Its dock actor carries this name (dock.js), which is how we
 * recognise it among the shell's tracked chrome. */
const D2D_UUID = 'dash2dock-lite@icedman.github.com';
const DOCK_ACTOR_NAME = 'dashtodockContainer';
const PANEL_ACTOR_NAME = 'panelBox';

/* Every actor this extension puts into the shell's chrome, by name. enable()
 * sweeps these before building: a disable() that throws part way through leaves
 * its actors behind, and an orphaned corner sits at full opacity with nothing
 * driving it -- two black tabs hanging off the top of the screen that no amount
 * of correct behaviour afterwards will remove. */
const OWN_CHROME_NAMES = new Set([
    'dynamicIslandRevealEdge',
    'dynamicIslandSatellite',
    'dynamicIslandCorner-left',
    'dynamicIslandCorner-right',
    CAPSULE_ACTOR_NAME,
]);

/* Timer surfaces. The two accents differ in lightness as well as hue, so the
 * running and paused states stay apart without relying on colour alone. */
/* The lengths people actually choose, after StudiesTimer's own quick picks. */
const PRESET_MINUTES = [5, 15, 25, 45, 60];

/* Wide enough for three fields, their captions and the two buttons. The island
 * widens to this while the editor is open and goes back afterwards. */
const TIMER_EDITOR_WIDTH = 470;

/* Larger than the ring itself: the glow needs room inside the drawing area,
 * which clips anything past its edge. */
const RING_SIZE = 74;
const DOT_SIZE = 7;
/* How long a fullscreen state must hold before the island reacts to it. */
const AUTOHIDE_SETTLE_MS = 250;
/* Album art runs to a few tens of kilobytes; well past this it is not a cover. */
const COVER_MAX_BYTES = 5 * 1024 * 1024;
/* A notification raised by the timer's own Main.notify() arrives right
 * behind the timer event and would say the same thing twice. */
const TIMER_ECHO_MS = 1500;
const EVENT_QUEUE_MAX = 3;

/* How insistently a finished session rings, and how far apart. */
const TIMER_CHIMES = 3;
const TIMER_CHIME_GAP = 900;

/* Freedesktop sound theme names, all present in the stock theme. There is no
 * entry the desktop plays for "a timer you set has run out", so the alarm is
 * the nearest honest one. */
const EVENT_SOUNDS = {
    notification: 'message',
    charging: 'power-plug',
    unplugged: 'power-unplug',
    bluetooth: 'device-added',
    timer: 'alarm-clock-elapsed',
};


export default class DynamicIslandExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        /* Before anything is built: widgets read the theme as they are made. */
        setTheme(this._settings.get_string('theme'));
        this._signals = [];
        this._origin = new Map();
        this._injections = new InjectionManager();

        const panel = Main.panel;
        this._panelStyleBackup = panel.get_style();
        this._panelReactiveBackup = panel.reactive;
        this._panelBoxReactiveBackup = Main.layoutManager.panelBox.reactive;

        this._revealed = true;
        this._hideTimer = 0;

        this._sweepOrphans();
        this._suspendBlurMyShellPanel();
        this._dropUnredirection();
        this._buildUnits();
        this._installVisibilityGuard();
        this._unguardDockFullscreen();
        /* The body has to exist before the indicators are gathered, or they
         * land straight in the centre box instead of the island's top row. */
        this._buildIslandBody();
        this._gatherIndicators();
        this._sweepOrphanBodies();
        this._layoutTopRow();
        this._setupMpris();
        this._trackFocusWindow();
        this._apply();

        /* The shell rebuilds the panel boxes on every session mode change
         * (lock, unlock, greeter), which puts quickSettings back in the right
         * box and re-shows what we hid. Reclaim it afterwards. */
        this._connect(Main.sessionMode, 'updated', () => {
            this._gatherIndicators();
            this._layoutTopRow();
            this._apply();
        });

        /* Mutter re-evaluates a monitor's fullscreen state on every stacking
         * change, and it can flip true for a fraction of a second with no
         * window actually entering fullscreen -- measured while a floating
         * Firefox window was used over a maximized one. Reacting to each flip
         * made the island hide and reappear in a loop. These signals are
         * therefore debounced: a state that does not survive a moment is not a
         * state worth animating. */
        this._connect(global.display, 'in-fullscreen-changed',
            () => this._queueSyncAutoHide());
        this._connect(global.display, 'notify::focus-window', () => {
            this._trackFocusWindow();
            this._queueSyncAutoHide();
        });
        /* The decision is now about what covers each monitor, so it has to be
         * retaken when any window is maximized or restored -- not only when
         * the focused one changes. Maximizing a window on the screen you are
         * not typing on is exactly the case the old focus-based test got
         * wrong, and nothing here would have noticed it. */
        this._connect(global.window_manager, 'size-change',
            () => this._queueSyncAutoHide());
        this._connect(global.display, 'window-created',
            () => this._queueSyncAutoHide());
        this._connect(global.display, 'restacked',
            () => this._queueSyncAutoHide());

        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._rebuildSatellites();
            this._placeUnits();
            this._syncAutoHide();
        });

        /* The overview is never something to hide from. */
        this._connect(Main.overview, 'showing', () => this._syncAutoHide());
        this._connect(Main.overview, 'hidden', () => this._syncAutoHide());

        for (const key of WATCHED_KEYS)
            this._connect(this._settings, `changed::${key}`, () => this._apply());

        this._connect(this._settings, 'changed::theme', () => this._applyTheme());

        /* The duration is edited from inside the island, so it changes often and
         * needs only the timer resynced -- not the whole layout. */
        this._connect(this._settings, 'changed::focus-seconds',
            () => this._onDurationChanged());

        /* Clicks in the top strip belong to the window underneath, and that
         * depends on two actors staying non-reactive. A one-shot assignment is
         * not enough: anything that re-enables them -- including the gap
         * between a disable() and the enable() that follows it -- hands the
         * whole strip back to the shell and the window's buttons stop
         * responding. Pin them instead.
         *
         * disable() disconnects these before restoring the saved values, so
         * teardown is unaffected. */
        for (const actor of [Main.panel, Main.layoutManager.panelBox]) {
            this._connect(actor, 'notify::reactive', () => {
                if (actor.reactive)
                    actor.reactive = false;
            });
        }

        /* The panel's transparency is an inline style, and the theme's own
         * "#panel { background-color: #131313 !important }" takes the panel
         * straight back as a solid black band the moment that inline style is
         * dropped. Reloading the theme is routine here -- light-style does it
         * on every colour-scheme change -- so rather than trusting a one-shot
         * assignment, reassert the whole look whenever the theme changes. */
        this._connect(St.ThemeContext.get_for_stage(global.stage), 'changed',
            () => this._apply());

        /* Listening does not depend on the island's shape, so the monitor
         * outlives every rebuild _apply() does and is torn down only in
         * disable(). Whether an event is worth showing is decided when it
         * arrives, from the settings, so the toggles are live. */
        /* One robot per Claude Code session. The extension cannot see inside
         * Claude Code, so the shipped hook reports to a state directory and
         * this watches it -- which means the feature works with no hook
         * installed too: it simply has nothing to draw. */
        this._agents = new AgentWatcher({
            onChanged: agents => this._onAgentsChanged(agents),
        });
        this._agents.start();

        /* Chrome of its own, above everything, tracking no fullscreen state:
         * the island may hide over a fullscreen window, the capsule does not.
         * That separation is the whole point of detaching it. */
        this._eventQueue = [];
        this._capsule = new DetachedCapsule({
            settings: this._settings,
            /* Stops the chimes that are still queued. The sound already
             * playing cannot be recalled, but the ones after it can. */
            onSilence: () => this._cancelChime(),
            onDone: () => {
                /* Let the island come back if it should -- the conditions may
                 * have changed while the capsule was up. */
                this._syncAutoHide();
                this._pumpEvents();
            },
        });
        Main.layoutManager.addTopChrome(this._capsule.actor, {trackFullscreen: false});

        this._events = new EventMonitor({
            onEvent: event => this._onEvent(event),
            enabledFor: kind => this._eventKindEnabled(kind),
        });
        this._events.start();

        this._soundSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.sound'});
        this._syncBannerBlocking();

        for (const key of ['replace-banners', 'event-capsules', 'events-notifications'])
            this._connect(this._settings, `changed::${key}`, () => this._syncBannerBlocking());
    }

    _onAgentsChanged(agents) {
        this._agentStrip?.update(agents);
        this._agentsPane?.update(agents, {hookInstalled: this._agents?.dirExists});
    }

    _eventKindEnabled(kind) {
        switch (kind) {
        case EventKind.NOTIFICATION:
            return this._settings.get_boolean('events-notifications');
        case EventKind.CHARGING:
        case EventKind.UNPLUGGED:
            return this._settings.get_boolean('events-power');
        case EventKind.BLUETOOTH:
            return this._settings.get_boolean('events-bluetooth');
        case EventKind.TIMER:
            return this._settings.get_boolean('events-timer');
        default:
            return false;
        }
    }

    disable() {
        /* enable() can fail part way through -- a broken schema, for one -- and
         * the shell still calls disable() on the half-built object. Every step
         * below has to tolerate the pieces it expects being absent. */
        for (const [obj, id] of this._signals ?? []) {
            try {
                obj.disconnect(id);
            } catch (e) {
                /* The object may already be finalised. */
            }
        }
        this._signals = [];

        const panel = Main.panel;

        this._cancelAllHideTimers();
        this._cancelSyncTimer();
        this._cancelExpandTimer();
        this._cancelChime();
        this._stopCollapseWatchdog();
        this._releaseGrabs();
        this._events?.stop();
        this._events = null;
        this._restoreBanners();
        this._soundSettings = null;
        this._agents?.stop();
        this._agents = null;
        this._eventQueue = [];

        if (this._capsule) {
            try {
                Main.layoutManager.removeChrome(this._capsule.actor);
            } catch (e) {
                /* Already gone, after an enable() that failed part way. */
            }
            this._capsule.destroy();
            this._capsule = null;
        }
        this._teardownMpris();
        this._untrackFocusWindow();
        this._setStrut(true);
        panel.remove_all_transitions();
        panel.height = -1; /* back to the theme's own height */
        panel.set_style(this._panelStyleBackup);
        panel.reactive = this._panelReactiveBackup;
        Main.layoutManager.panelBox.reactive = this._panelBoxReactiveBackup;
        panel._centerBox.set_style(null);
        panel._centerBox.margin_top = 0;
        panel._centerBox.remove_effect_by_name(BLUR_EFFECT_NAME);
        panel._leftBox.show();
        panel._rightBox.show();

        /* Put the island back where it belongs before we stop managing it. */
        panel._centerBox.remove_all_transitions();
        panel._centerBox.translation_y = 0;
        panel._centerBox.opacity = 255;
        panel._centerBox.reactive = false;

        this._destroyUnits();

        this._restoreUnredirection();
        /* Must come before _destroyIslandBody(): the real dateMenu and
         * quickSettings live in our top row, and destroying that subtree with
         * them still inside destroys the shell's own widgets for good. */
        this._restoreIndicators();
        this._destroyIslandBody();
        this._restoreBlurMyShellPanel();

        /* Drops every override in one go: the visibility guard and the
         * dash2dock-lite fullscreen shims. */
        this._injections?.clear();
        this._injections = null;

        this._origin?.clear();
        this._settings = null;

        /* Let the shell re-decide what should be hidden now that it is back in
         * charge of fullscreen visibility. */
        Main.layoutManager._updateVisibility();
    }

    _isOwnRow(actor) {
        return actor?.name === 'dynamicIslandTopRow' ||
            actor?.name === 'dynamicIslandBody';
    }

    /* Where the shell itself keeps each of these, for when we never saw them
     * there: the clock in the centre, the control centre on the right. Only
     * used when no genuine origin was recorded -- which happens when the
     * indicator was already inside an abandoned island when we found it. */
    _defaultHome(role) {
        const panel = Main.panel;
        return role === 'quickSettings' ? panel._rightBox : panel._centerBox;
    }

    /* The chrome sweep cannot see this one: the island body lives in the
     * panel's centre box, not in uiGroup. It runs after _gatherIndicators(),
     * not before, and that order is the whole point -- an abandoned body may
     * still be holding the shell's own clock and control centre, and
     * destroying it then would destroy them for good. Gathering moves them
     * into ours first; whatever is left behind is residue.
     *
     * The check is kept anyway. It costs nothing and the failure it guards
     * against is unrecoverable. */
    _sweepOrphanBodies() {
        const centerBox = Main.panel._centerBox;
        let swept = 0;

        for (const child of centerBox.get_children()) {
            if (child.name !== 'dynamicIslandBody' || child === this._islandBody)
                continue;

            const holdsTheShells = ISLAND_ROLES.some(role => {
                const container = Main.panel.statusArea[role]?.container;
                return container && child.contains(container);
            });

            if (holdsTheShells) {
                log('dynamic-island: an orphaned body still holds the shell\'s own ' +
                    'indicators; leaving it alone');
                continue;
            }

            centerBox.remove_child(child);
            child.destroy();
            swept++;
        }

        if (swept > 0)
            log(`dynamic-island: swept ${swept} orphaned island body/bodies`);
    }

    /* Nothing of ours should exist in the chrome before we build it. Anything
     * that does is a leftover from an instance that failed to tear down. */
    _sweepOrphans() {
        let swept = 0;

        for (const actor of Main.layoutManager.uiGroup.get_children()) {
            if (!OWN_CHROME_NAMES.has(actor.name))
                continue;

            try {
                Main.layoutManager.removeChrome(actor);
            } catch (e) {
                /* Not tracked as chrome; destroying it is still right. */
            }
            actor.destroy();
            swept++;
        }

        if (swept > 0)
            log(`dynamic-island: swept ${swept} orphaned actor(s)`);
    }

    _connect(obj, signal, cb) {
        this._signals.push([obj, obj.connect(signal, cb)]);
    }

    /* ---------------------------------------------------------------- style */

    _apply() {
        const panel = Main.panel;
        const s = this._settings;

        const floating = s.get_string('style') === 'floating';
        const opacity = s.get_double('bg-opacity');
        const radius = s.get_int('corner-radius');
        const height = s.get_int('island-height');
        const padding = s.get_int('side-padding');
        const gap = floating ? s.get_int('top-gap') : 0;

        /* The panel's transparency is NOT set here: it lives in the extension's
         * stylesheet, because Blur My Shell owns panel.set_style() and rewrites
         * it on every overview transition. See the #panel rule there. */

        /* The height is a Clutter property rather than a CSS one, because the
         * expansion eases it and a theme-node height would override the
         * animation at every frame. */
        if (!this._expanded)
            panel.height = height + gap;

        /* Empty areas must not swallow clicks; the buttons carry reactive:true
         * themselves, and Clutter still picks reactive children through a
         * non-reactive parent, so they keep working.
         *
         * panelBox matters as much as the panel: it is the layout manager's own
         * container, it spans the full monitor width, and it is reactive by
         * default -- which swallowed every click in the top strip, including a
         * maximized window's close and maximize buttons sitting under it. */
        panel.reactive = false;
        Main.layoutManager.panelBox.reactive = false;

        this._styleIslands();

        /* St does not apply CSS margins here, but Clutter honours this one and
         * Panel.vfunc_allocate() goes through clutter_actor_allocate(). */
        panel._centerBox.margin_top = gap;

        /* With both side boxes gone, vfunc_allocate() centres the island on the
         * work area and the screen corners stay clear for window controls. */
        panel._rightBox.hide();
        if (s.get_boolean('hide-activities'))
            panel._leftBox.hide();
        else
            panel._leftBox.show();

        /* Cached because the expansion reads these on every frame, and a
         * GSettings lookup 60 times a second for values that only change when
         * the user edits them is waste. */
        this._geom = {
            radius,
            concave: s.get_boolean('concave-corners') && !floating && theme().concave,
            collapsedHeight: height + gap,
            opacity,
        };

        this._applyBlur();
        this._setStrut(!s.get_boolean('reclaim-space'));
        this._syncProtectedVisibility();
        this._placeUnits();
        this._placeCorners();
        this._syncAutoHide();
    }

    /* ------------------------------------------------------ unredirection */

    /* The decisive piece. A genuinely fullscreen window gets unredirected:
     * Mutter scans it out directly and bypasses compositing, so nothing the
     * shell draws appears over it -- the island was neither hidden nor
     * occluded, it simply was not being composited. Mutter reference-counts
     * these calls, so ours is paired exactly once. */
    _dropUnredirection() {
        if (this._unredirectDropped)
            return;

        global.compositor.disable_unredirect();
        this._unredirectDropped = true;
    }

    _restoreUnredirection() {
        if (!this._unredirectDropped)
            return;

        global.compositor.enable_unredirect();
        this._unredirectDropped = false;
    }

    /* --------------------------------------------------------- auto-hide */

    /* --------------------------------------------------------- auto-hide */

    /* Each monitor gets a "unit": an island actor plus the thin strip that
     * brings it back. The primary monitor's island is the panel's own centre
     * box, carrying the real clock and control centre; the shell has only one
     * panel, so every other monitor gets a matching island with a clock of its
     * own, driven by the same GnomeDesktop.WallClock the shell uses. */
    _buildUnits() {
        this._units = [];
        this._clock = null;

        this._addUnit({
            island: Main.panel._centerBox,
            monitorIndex: Main.layoutManager.primaryIndex,
            isPrimary: true,
        });

        this._buildSatellites();
        this._trackMenus();
    }

    _buildSatellites() {
        if (!this._settings.get_boolean('all-monitors'))
            return;

        const lm = Main.layoutManager;
        const others = lm.monitors.filter(m => m.index !== lm.primaryIndex);
        if (others.length === 0)
            return;

        /* One clock for all satellites; the shell's own source, so the format
         * and the tick match the real one exactly. */
        this._clock = new GnomeDesktop.WallClock();

        for (const monitor of others) {
            const island = new St.BoxLayout({
                name: 'dynamicIslandSatellite',
                reactive: true,
                track_hover: true,
            });
            applyThemeClass(island);

            const label = new St.Label({
                style_class: 'di-satellite-clock',
                y_align: Clutter.ActorAlign.CENTER,
            });
            island.add_child(label);

            const sync = () => (label.text = this._clock.clock);
            this._clock.connectObject('notify::clock', sync, island);
            sync();

            Main.layoutManager.addTopChrome(island, {trackFullscreen: false});

            this._addUnit({island, monitorIndex: monitor.index, isPrimary: false});
        }
    }

    /* Only the satellites are rebuilt when the monitor layout changes -- the
     * primary unit is the panel's own centre box and outlives any reshuffle. */
    _rebuildSatellites() {
        const keep = [];

        for (const unit of this._units ?? []) {
            if (unit.isPrimary) {
                /* The primary unit survives a reshuffle, but the index it was
                 * built with does not: switching to mirrored displays, or
                 * changing which screen is primary, renumbers the monitors
                 * underneath it. A stale index makes _monitorOf() return
                 * nothing, and from there everything quietly stops working --
                 * _placeUnit() returns early so the reveal strip is left at
                 * its old coordinates, and _shouldAutoHide() answers false for
                 * want of a monitor, so the island never hides again. */
                unit.monitorIndex = Main.layoutManager.primaryIndex;
                keep.push(unit);
                continue;
            }

            this._cancelHideTimer(unit);
            unit.island.disconnectObject(unit.edge);
            Main.layoutManager.removeChrome(unit.edge);
            unit.edge.destroy();
            Main.layoutManager.removeChrome(unit.island);
            unit.island.destroy();
        }

        this._units = keep;

        this._clock = null;

        this._buildSatellites();
        this._styleIslands();
    }

    _addUnit({island, monitorIndex, isPrimary}) {
        const edge = new St.Widget({
            name: 'dynamicIslandRevealEdge',
            reactive: false,
            track_hover: true,
            /* Added hidden. The layout manager walks its chrome the moment the
             * actor joins it, and a visible actor with no allocation yet makes
             * it complain once per frame until the first layout pass. Hidden,
             * there is no stage view to update, and _placeUnit() shows it with
             * its geometry already set. */
            visible: false,
        });
        Main.layoutManager.addTopChrome(edge, {trackFullscreen: false});

        const unit = {island, edge, monitorIndex, isPrimary, revealed: true, hideTimer: 0};
        this._units.push(unit);

        /* The strip is added as top chrome, which would let it intercept clicks
         * on the island's topmost pixels. Tuck it underneath.
         *
         * The anchor is not the island itself for the primary unit: that island
         * is the panel's centre box, whose parent is the panel, not uiGroup --
         * and set_child_below_sibling() silently fails on a sibling that is not
         * a child of the container, leaving the strip on top of everything.
         * Its own chrome ancestor, panelBox, is the right anchor. A satellite
         * island is a uiGroup child in its own right. */
        Main.layoutManager.uiGroup.set_child_below_sibling(
            edge, isPrimary ? Main.layoutManager.panelBox : island);

        edge.connect('notify::hover', () => {
            if (edge.hover) {
                this._revealUnit(unit);
                /* While the island is tucked away the pointer rests on the
                 * strip, not on the island, so the expansion has to be armed
                 * from here as well -- and Clutter does not necessarily re-pick
                 * when the island slides in under a pointer that has not moved,
                 * so waiting for the island's own hover would never fire. */
                this._queueExpand(unit);
            } else {
                this._cancelExpandTimer();
                this._queueHideUnit(unit);
                this._queueCollapse();
            }
        });

        island.track_hover = true;
        island.connectObject('notify::hover', () => {
            if (island.hover) {
                this._revealUnit(unit);
                this._queueExpand(unit);
            } else {
                this._cancelExpandTimer();
                this._queueHideUnit(unit);
                this._queueCollapse();
            }
        }, edge);

        /* The island's width decides the strip's width, and it is still zero
         * before the first allocation. */
        island.connectObject('notify::width',
            () => this._placeUnit(unit), edge);

        /* Give it real geometry at once: the layout manager walks its chrome as
         * the actor is added, and a first pass with no allocation warns on
         * every frame until the next _placeUnits(). */
        this._placeUnit(unit);

        return unit;
    }

    _destroyUnits() {
        for (const unit of this._units ?? []) {
            this._cancelHideTimer(unit);

            unit.island.disconnectObject(unit.edge);
            Main.layoutManager.removeChrome(unit.edge);
            unit.edge.destroy();

            if (!unit.isPrimary) {
                Main.layoutManager.removeChrome(unit.island);
                unit.island.destroy();
            }
        }

        this._units = [];

        /* The satellites owned the clock's signals, so destroying them above
         * already severed them; dropping the reference is all that is left. */
        this._clock = null;
    }

    _monitorOf(unit) {
        return Main.layoutManager.monitors.find(m => m.index === unit.monitorIndex);
    }

    _placeUnits() {
        for (const unit of this._units ?? [])
            this._placeUnit(unit);
    }

    _placeUnit(unit) {
        const monitor = this._monitorOf(unit);
        if (!monitor)
            return;

        const height = this._settings.get_int('island-height');
        const gap = this._gap();

        /* A satellite island has no panel to live in, so it is positioned and
         * sized here. */
        if (!unit.isPrimary) {
            unit.island.set_height(height);
            const [, natWidth] = unit.island.get_preferred_width(height);
            unit.island.set_position(
                monitor.x + Math.round((monitor.width - natWidth) / 2),
                monitor.y + gap);
        }

        /* The strip spans the island, not the screen: the window buttons in the
         * top corners have to stay reachable.
         *
         * Measured on the COLLAPSED row, not the island's live width: the strip
         * only matters while the island is tucked away, and following the width
         * through the expansion would resize it on every frame -- which
         * invalidates its allocation each time and makes the layout manager
         * complain once per frame. */
        const base = unit.isPrimary
            ? this._topRow?.get_preferred_width(-1)[1] ?? unit.island.width
            : unit.island.width;
        const margin = this._settings.get_int('reveal-margin');
        const width = Math.round((base || 200) + 2 * margin);
        const edgeHeight = this._settings.get_int('reveal-edge');
        const x = monitor.x + Math.round((monitor.width - width) / 2);

        /* Only touch it when something actually changed. */
        if (unit.edge.width !== width || unit.edge.height !== edgeHeight)
            unit.edge.set_size(width, edgeHeight);
        if (unit.edge.x !== x || unit.edge.y !== monitor.y)
            unit.edge.set_position(x, monitor.y);

        unit.edge.show();

        /* The strip follows the island's width, so it moves out from under a
         * pointer that has not moved -- another way for the flag to end up
         * describing a position that is no longer true. */
        this._syncHover(unit.edge);
    }

    /* Opening the clock or the control centre moves the pointer off the island
     * and onto the menu, which would otherwise start the hide countdown and
     * pull the island away from under its own open menu. */
    _anyMenuOpen() {
        return this._expanded || ISLAND_ROLES.some(
            role => Main.panel.statusArea[role]?.menu?.isOpen);
    }

    _trackMenus() {
        for (const role of ISLAND_ROLES) {
            const menu = Main.panel.statusArea[role]?.menu;
            if (!menu)
                continue;

            this._connect(menu, 'open-state-changed', (_menu, isOpen) => {
                if (isOpen) {
                    this._units.forEach(u => this._revealUnit(u));
                    return;
                }

                /* Closing one used to ask only for a hide, and a hide is
                 * refused while the island is unfolded -- so an island you
                 * unfolded, then opened the control centre from, then closed
                 * again, simply stayed open. Nothing afterwards would have
                 * closed it either: collapsing is driven by hover transitions,
                 * and the pointer had not crossed anything since the menu took
                 * the input. You had to wave the pointer over the island and
                 * off again to give it the transition it was waiting for.
                 *
                 * The full pass instead. It re-derives hover from where the
                 * pointer actually is and asks for the collapse itself. */
                this._syncAutoHide();
            });
        }
    }

    /* Whether a given monitor's island should be out of the way. */
    _shouldAutoHide(unit) {
        const mode = this._settings.get_string('autohide-mode');
        if (mode === 'never' || Main.overview.visible)
            return false;

        const monitor = this._monitorOf(unit);
        if (!monitor)
            return false;

        if (monitor.inFullscreen)
            return true;

        if (mode !== 'fullscreen-and-maximized')
            return false;

        return this._monitorIsCovered(monitor.index);
    }

    /* Whether anything maximized is sitting on this monitor.
     *
     * This used to ask global.display.focus_window instead, and then check
     * whether that one window happened to be on this monitor. focus_window is
     * a single global notion, so with two screens the answer was inverted: an
     * island hid only while you were typing on its own screen, and popped back
     * out the moment you clicked something on the other one -- with the
     * maximized window still right underneath it. Each island was visible
     * exactly when you were not looking at it.
     *
     * The island overlaps whatever is under it, focused or not, so the
     * question belongs to the monitor. */
    _monitorIsCovered(monitorIndex) {
        const workspace = global.workspace_manager.get_active_workspace();

        return global.get_window_actors().some(actor => {
            const window = actor.meta_window;

            if (!window || window.minimized ||
                window.get_monitor() !== monitorIndex ||
                !window.located_on_workspace(workspace))
                return false;

            /* Normal windows only: the desktop-icons extension keeps a
             * desktop-type window the size of the screen, and counting it
             * would hide every island for good. */
            if (window.get_window_type() !== Meta.WindowType.NORMAL)
                return false;

            /* Both axes, so a window tiled to one half does not count. */
            return window.is_fullscreen() ||
                (window.maximized_horizontally && window.maximized_vertically);
        });
    }

    /* Collapses a burst of state changes into one decision. */
    _queueSyncAutoHide() {
        if (this._autoHideTimer)
            GLib.Source.remove(this._autoHideTimer);

        this._autoHideTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            AUTOHIDE_SETTLE_MS, () => {
                this._autoHideTimer = 0;
                this._syncAutoHide();
                return GLib.SOURCE_REMOVE;
            });
    }

    _cancelSyncTimer() {
        if (this._autoHideTimer) {
            GLib.Source.remove(this._autoHideTimer);
            this._autoHideTimer = 0;
        }
    }

    /* Four separate bugs now have had the same shape: the island stayed open
     * because a hover transition never arrived. The strip stopped being
     * reactive under the pointer; a menu took the input so nothing crossed a
     * boundary; a collapse finished with nobody left to ask; and clicking a
     * button inside the island leaves its hover latched, so moving away
     * afterwards produces no transition either.
     *
     * Each was fixed where it happened, and each time a new way to miss the
     * event turned up. So the condition is checked on a slow tick as well, for
     * as long as the island is open. One timer and a pointer read per second,
     * only while something is unfolded, and it ends the whole class: a missed
     * transition now costs up to a second instead of stranding the island for
     * good. */
    _startCollapseWatchdog() {
        if (this._watchdog)
            return;

        this._watchdog = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            if (!this._expanded) {
                this._watchdog = 0;
                return GLib.SOURCE_REMOVE;
            }

            this._syncAutoHide();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopCollapseWatchdog() {
        if (this._watchdog) {
            GLib.Source.remove(this._watchdog);
            this._watchdog = 0;
        }
    }

    _syncAutoHide() {
        if (!this._settings || !this._units)
            return;

        for (const unit of this._units) {
            const autoHide = this._shouldAutoHide(unit);

            /* The strip is armed only while hiding is in play, so it never
             * costs a click. The island, on the other hand, must always report
             * hover or the expansion could never arm while it is on screen.
             * Its own buttons stay reactive in their own right. */
            unit.edge.reactive = autoHide;
            unit.island.reactive = true;

            /* Reactivity has just changed under a pointer that may be
             * anywhere. Re-derive both flags rather than trusting what the
             * last crossing event left behind. */
            this._syncHover(unit.edge);
            this._syncHover(unit.island);

            if (!autoHide) {
                this._cancelHideTimer(unit);
                this._revealUnit(unit);
                continue;
            }

            if (unit.edge.hover || unit.island.hover)
                this._revealUnit(unit);
            else
                this._hideUnit(unit);
        }

        /* Self-correcting, deliberately. Collapsing is otherwise driven purely
         * by hover transitions, so a single missed transition strands the
         * island open until something else happens to move the pointer across
         * it. Checking the condition rather than the event means the island
         * recovers by itself. */
        const hovered = this._units.some(u => u.island.hover || u.edge.hover);
        if (this._expanded && !hovered)
            this._queueCollapse();
    }

    /* St.Widget tracks hover from crossing events, and an actor that stops
     * being reactive underneath the pointer never gets the leave event that
     * would clear the flag. _syncAutoHide() toggles the strip's reactivity
     * every time a window is maximized, so the strip latches "hovered" with
     * the pointer anywhere on screen -- and since a collapse is only ever
     * queued on a hover transition that will now never come, the island stays
     * unfolded for good and never hides over the maximized window either.
     *
     * St.Widget.sync_hover() is the documented remedy and it does not work
     * here: it asks Clutter which actor the pointer is over, and Clutter's own
     * answer is stale for exactly the actor this happened to. Measured --
     * pointer 600 px below the strip, sync_hover() left hover true, assigning
     * it false collapsed the island on the spot.
     *
     * So the question is answered from geometry, which cannot go stale. */
    _syncHover(actor) {
        if (!actor?.reactive) {
            if (actor)
                actor.hover = false;
            return;
        }

        const [pointerX, pointerY] = global.get_pointer();
        const [x, y] = actor.get_transformed_position();

        actor.hover =
            pointerX >= x && pointerX < x + actor.width &&
            pointerY >= y && pointerY < y + actor.height;
    }

    _revealUnit(unit) {
        /* A capsule is standing where this island stands. Whatever asked for
         * the island back -- a hover, a window closing -- has to wait, or the
         * two are drawn through each other. */
        if (unit.isPrimary && this._capsule?.showing)
            return;

        this._cancelHideTimer(unit);
        if (unit.revealed)
            return;

        unit.revealed = true;
        this._animateUnit(unit, 0, 255);
    }

    _hideUnit(unit) {
        if (!unit.revealed || this._anyMenuOpen())
            return;

        unit.revealed = false;

        /* Slide up by its own height: Clutter's translation moves the actor for
         * picking as well as for drawing, so an island that is out of sight is
         * also out of reach.
         *
         * The travel comes from the settings rather than the live allocation,
         * which is still the previous value when hiding right after a style
         * change and left the island a couple of pixels short. */
        const offset = -(this._settings.get_int('island-height') + this._gap() + 6);
        this._animateUnit(unit, offset, 0);
    }

    /* Panel.vfunc_allocate() recomputes the island's x from its width every
     * frame and passes it through Math.ceil, so a fractional width makes x
     * oscillate by a pixel -- and the concave corners, which are placed from
     * that x and width, drift in and out of alignment with the pill's edge.
     * That seam opening and closing is the tremble.
     *
     * So the geometry is stepped by hand instead of eased: whole pixels only,
     * and a width whose parity matches the panel's, which makes
     * (panelWidth - islandWidth) / 2 land exactly on an integer.
     */
    _alignWidth(value) {
        const parity = Math.round(Main.panel.width) % 2;
        const width = Math.round(value);
        return ((width % 2) + 2) % 2 === parity ? width : width + 1;
    }

    _animateGeometry(fromWidth, toWidth, fromHeight, toHeight, duration, mode, onDone) {
        this._stopGeometry();

        const apply = progress => {
            const width = this._alignWidth(
                fromWidth + (toWidth - fromWidth) * progress);
            const height = Math.round(
                fromHeight + (toHeight - fromHeight) * progress);

            this._expandedBox.set_size(width, height);
            /* Remembered because a pinned box reports its pinned height as its
             * preferred one, and _measureExpandedHeight() has to put the pin
             * back exactly as it found it. */
            this._pinnedSize = {width, height};
            Main.panel.height = this._collapsedHeight() + height;
        };

        if (duration <= 0) {
            apply(1);
            onDone?.();
            return;
        }

        const timeline = new Clutter.Timeline({duration, actor: this._expandedBox});
        timeline.set_progress_mode(mode);

        /* Clutter emits 'stopped' for an explicit stop() just as it does for a
         * natural end, and the two mean opposite things here. A collapse that
         * is cut short by an expand must NOT run its completion: that
         * completion hides the expanded box and drops its size pin, and it
         * would land after the expand has already shown and sized it. The
         * island then sits at full height with nothing in it, pinned to the
         * collapsed width -- because a hidden child contributes no preferred
         * width to the box above it. */
        let cancelled = false;

        timeline.connect('new-frame', () => apply(timeline.get_progress()));
        timeline.connect('stopped', () => {
            if (cancelled)
                return;

            this._geometry = null;
            apply(1);
            onDone?.();
        });

        this._geometry = {timeline, cancel: () => (cancelled = true)};
        timeline.start();
    }

    _stopGeometry() {
        if (!this._geometry)
            return;

        const {timeline, cancel} = this._geometry;
        this._geometry = null;

        cancel();
        timeline.stop();
        timeline.run_dispose();
    }

    _animateUnit(unit, translationY, opacity) {
        const duration = this._settings.get_int('animation-duration');

        /* A background blur under a translucent actor comes out blank, so
         * the blur is lifted while the island fades and laid again once it is
         * opaque. */
        if (unit.isPrimary && opacity < 255)
            unit.island.remove_effect_by_name(BLUR_EFFECT_NAME);

        unit.island.remove_all_transitions();
        unit.island.ease({
            translation_y: translationY,
            opacity,
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (unit.isPrimary && opacity === 255)
                    this._applyBlur();
            },
        });

        /* The corners are not eased in parallel: they mirror the island's
         * translation and opacity through notify handlers, so they follow it
         * frame by frame and cannot end up in a state of their own. */
    }

    _queueHideUnit(unit) {
        this._cancelHideTimer(unit);
        if (!this._shouldAutoHide(unit) || this._anyMenuOpen() ||
            this._searchPane?.hasGrab || this._timerEditorGrab)
            return;

        unit.hideTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            this._settings.get_int('hide-delay'), () => {
                unit.hideTimer = 0;

                /* The pointer may have moved between the island and the strip,
                 * or a menu may have opened, while this was pending. */
                if (!unit.edge.hover && !unit.island.hover && !this._anyMenuOpen())
                    this._hideUnit(unit);

                return GLib.SOURCE_REMOVE;
            });
    }

    _cancelHideTimer(unit) {
        if (unit?.hideTimer) {
            GLib.Source.remove(unit.hideTimer);
            unit.hideTimer = 0;
        }
    }

    _cancelAllHideTimers() {
        for (const unit of this._units ?? [])
            this._cancelHideTimer(unit);
    }

    _gap() {
        return this._settings.get_string('style') === 'floating'
            ? this._settings.get_int('top-gap')
            : 0;
    }

    /* One look for every island, the panel's own and the satellites alike. */
    _editorCaption(unit) {
        const fallback = {hours: 'heures', minutes: 'minutes', seconds: 'secondes'};
        return tracked(theme().captions?.[unit] ?? fallback[unit]);
    }

    /* A switch between themes, live. Most of it is the root class -- the
     * stylesheet does the rest -- but what code drew or set inline has to be
     * redone: icon files, captions, the rings, the capsule's surface, the
     * pane dots, and the island's tint and blur. */
    _applyTheme() {
        if (!setTheme(this._settings.get_string('theme')))
            return;

        applyThemeClass(this._topRow);
        applyThemeClass(this._expandedBox);
        for (const unit of this._units ?? []) {
            if (!unit.isPrimary)
                applyThemeClass(unit.island);
        }

        rethemeIcons();

        for (const label of this._editorCaptions ?? [])
            label.text = this._editorCaption(label._diUnit);
        this._systemPane?.retheme();
        this._deck?.retheme();
        this._capsule?.retheme();

        this._syncTimer();
        this._apply();
    }

    _styleIslands() {
        const s = this._settings;
        const floating = s.get_string('style') === 'floating';
        const radius = s.get_int('corner-radius');
        const padding = s.get_int('side-padding');

        /* A notch is flush with the screen edge, so only its bottom corners are
         * rounded. A floating pill is rounded all round and sits below the edge. */
        const corners = floating ? `${radius}px` : `0 0 ${radius}px ${radius}px`;

        /* Glass brings its own tint and a hairline rim; a notch has no rim
         * along the screen edge it is flush with. */
        const glass = theme().island;
        const style = [
            glass
                ? `background-color: rgba(${glass.base}, ${glass.alpha});` +
                  ` border: 1px solid ${glass.edge};` +
                  (floating ? '' : ' border-top-width: 0;')
                : `background-color: rgba(0, 0, 0, ${s.get_double('bg-opacity').toFixed(3)});`,
            `border-radius: ${corners};`,
            `padding: 0 ${padding}px;`,
        ].join(' ');

        for (const unit of this._units ?? [])
            unit.island.set_style(style);
    }

    _applyBlur() {
        const centerBox = Main.panel._centerBox;
        const s = this._settings;

        centerBox.remove_effect_by_name(BLUR_EFFECT_NAME);

        /* Glass is not glass without the blur, so that theme always has one,
         * tuned to its tint; neon keeps the user's switch and values. */
        const blur = theme().blur ?? (s.get_boolean('island-blur')
            ? {radius: s.get_int('blur-radius'), brightness: s.get_double('blur-brightness')}
            : null);
        if (!blur)
            return;

        try {
            centerBox.add_effect_with_name(BLUR_EFFECT_NAME, new Shell.BlurEffect({
                name: BLUR_EFFECT_NAME,
                mode: Shell.BlurMode.BACKGROUND,
                radius: blur.radius,
                brightness: blur.brightness,
            }));
        } catch (e) {
            logError(e, 'dynamic-island: blur effect unavailable');
        }
    }

    _setStrut(enabled) {
        const panelBox = Main.layoutManager.panelBox;
        const index = Main.layoutManager._findActor(panelBox);
        if (index === -1)
            return;

        const data = Main.layoutManager._trackedActors[index];
        if (this._strutBackup === undefined)
            this._strutBackup = data.affectsStruts;

        /* Struts come from the actor's allocation, not its visibility
         * (layout.js:_updateRegions), so this flag is the only way to give the
         * reserved strip back to the windows. */
        data.affectsStruts = enabled ? this._strutBackup : false;
        Main.layoutManager._queueUpdateRegions();
    }

    _installVisibilityGuard() {
        const self = this;
        const proto = Main.layoutManager.constructor.prototype;

        this._injections.overrideMethod(proto, '_updateActorVisibility',
            orig => function (actorData) {
                if (self._isProtected(actorData?.actor))
                    return undefined;
                return orig.call(this, actorData);
            });
    }

    _isProtected(actor) {
        if (!actor || !this._settings)
            return false;

        switch (actor.name) {
        case PANEL_ACTOR_NAME:
            return this._settings.get_boolean('keep-in-fullscreen');
        case DOCK_ACTOR_NAME:
            return this._settings.get_boolean('fix-dock-fullscreen');
        default:
            return false;
        }
    }

    _syncProtectedVisibility() {
        for (const data of Main.layoutManager._trackedActors) {
            if (this._isProtected(data.actor))
                data.actor.show();
        }

        /* Re-evaluates every tracked actor through the guard above, so actors
         * that just stopped being protected are hidden again if they should be. */
        Main.layoutManager._updateVisibility();
    }

    _unguardDockFullscreen() {
        const ext = Main.extensionManager?.lookup(D2D_UUID);
        if (!ext?.path)
            return;

        Promise.all([
            import(`file://${ext.path}/autohide.js`),
            import(`file://${ext.path}/dock.js`),
            import(`file://${ext.path}/animator.js`),
        ]).then(([autohide, dock, animator]) => {
            /* We may have been disabled while those imports resolved. */
            if (!this._injections)
                return;

            this._unguard(autohide?.AutoHide?.prototype, 'show',
                self => self.dock?._monitor);
            /* _checkOverlap() also returns "hide" outright on a fullscreen
             * monitor, before it ever looks at where the pointer is. Left
             * alone, a monitor that flickers into fullscreen slides the dock
             * out and back repeatedly. */
            this._unguard(autohide?.AutoHide?.prototype, '_checkOverlap',
                self => self.dock?._monitor);
            this._unguard(dock?.Dock?.prototype, '_onMotionEvent',
                self => self._monitor);
            this._unguard(dock?.Dock?.prototype, '_onEnterEvent',
                self => self._monitor);

            /* The fourth place that asks, and the one that was missed: the
             * render loop forces "the pointer is not over the dock" on a
             * fullscreen monitor, so the icons stop responding to the pointer
             * entirely while a window is merely maximized. This one runs every
             * frame, which is why the guard checks the flag before it does
             * anything -- outside fullscreen it costs a property read. */
            this._unguard(animator?.Animator?.prototype, 'animate',
                self => self.dock?.getMonitor?.());
        }).catch(e => {
            logError(e, 'dynamic-island: could not adapt dash2dock-lite');
        });
    }

    _unguard(proto, method, monitorOf) {
        if (typeof proto?.[method] !== 'function')
            return;

        this._injections.overrideMethod(proto, method, orig => function (...args) {
            const monitor = monitorOf(this);
            if (!monitor?.inFullscreen)
                return orig.call(this, ...args);

            Object.defineProperty(monitor, 'inFullscreen', {
                value: false,
                configurable: true,
            });
            try {
                return orig.call(this, ...args);
            } finally {
                /* Removing the own property uncovers the real getter again. */
                delete monitor.inFullscreen;
            }
        });
    }

    _trackFocusWindow() {
        this._untrackFocusWindow();

        const window = global.display.focus_window;
        if (!window)
            return;

        this._focusWindow = window;
        window.connectObject(
            'notify::maximized-horizontally', () => this._syncAutoHide(),
            'notify::maximized-vertically', () => this._syncAutoHide(),
            'notify::fullscreen', () => this._syncAutoHide(),
            'unmanaged', () => this._untrackFocusWindow(),
            this);
    }

    _untrackFocusWindow() {
        if (!this._focusWindow)
            return;

        try {
            this._focusWindow.disconnectObject(this);
        } catch (e) {
            /* The window may already be unmanaged. */
        }
        this._focusWindow = null;
    }

    /* ------------------------------------------------------------- expansion */

    /* The island does not spawn a panel beneath itself -- it becomes one. That
     * rules out a separate actor, because Panel.vfunc_allocate() pins the
     * centre box to the panel's height and would clip anything taller.
     *
     * So the panel's own height is what grows. The island's content is stacked
     * inside the centre box: a top row carrying the real clock and control
     * centre, and underneath it a box that is empty-sized when collapsed and
     * unfolds on hover. The centre box's natural width follows that content, and
     * vfunc_allocate() keeps it centred, so the pill widens and deepens as one
     * shape.
     */
    _buildIslandBody() {
        this._expanded = false;

        this._islandBody = new St.BoxLayout({
            name: 'dynamicIslandBody',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        /* Holds the reparented dateMenu and quickSettings. */
        this._topRow = new St.BoxLayout({name: 'dynamicIslandTopRow'});
        applyThemeClass(this._topRow);
        this._islandBody.add_child(this._topRow);

        /* The clock belongs on the left and the status icons on the right, the
         * way they sit in a real panel. Collapsed, the pill is exactly as wide
         * as this row and there is nothing to distribute; unfolded, the island
         * is far wider and the slack has to go somewhere. It goes here, between
         * the two, rather than onto the shell's own containers -- those are
         * borrowed, and giving them expansion flags would be one more thing to
         * put back in disable(). */
        this._topSpacer = new St.Widget({x_expand: true});
        this._topRow.add_child(this._topSpacer);

        this._expandedBox = new St.BoxLayout({
            name: 'dynamicIslandExpanded',
            orientation: Clutter.Orientation.VERTICAL,
            opacity: 0,
            visible: false,
            reactive: true,
        });
        applyThemeClass(this._expandedBox);

        /* The wheel moves between panes. Reactive children are picked through a
         * non-reactive parent, so this costs the panel nothing: clicks still
         * fall through to the window underneath everywhere else. A pane that
         * scrolls on its own -- the search results, the timer ring -- consumes
         * the event first and keeps it. */
        this._expandedBox.connect('scroll-event', (_actor, event) => {
            const direction = event.get_scroll_direction();

            if (direction === Clutter.ScrollDirection.DOWN)
                this._deck?.cycle(+1);
            else if (direction === Clutter.ScrollDirection.UP)
                this._deck?.cycle(-1);
            else
                return Clutter.EVENT_PROPAGATE;

            return Clutter.EVENT_STOP;
        });
        /* Clipped so the unfolding content never spills past the pill while it
         * is still growing. */
        this._expandedBox.clip_to_allocation = true;
        this._islandBody.add_child(this._expandedBox);

        Main.panel._centerBox.add_child(this._islandBody);

        this._buildExpandedContent();
        this._buildTimerDot();
        this._buildAgentStrip();
        this._buildCorners();

        /* _apply() rebuilds this subtree on a settings change, which leaves the
         * new strip and pane empty until the next hook fires. Ask again. */
        this._agents?.rescan();
    }

    /* The expanded island shows one pane at a time and the wheel moves between
     * them. What used to be stacked in the shelf all at once -- the player and
     * the timer together -- is now one pane each, so the island takes the height
     * of whatever is up rather than the height of the tallest thing it holds. */
    _buildExpandedContent() {
        this._deck = new PaneDeck({onChanged: () => this._onPaneChanged()});
        this._expandedBox.add_child(this._deck.actor);

        this._deck.add({id: 'media', name: 'Lecture', actor: this._buildMediaPane()});
        this._focusPane =
            this._deck.add({id: 'focus', name: 'Focus', actor: this._buildTimer()});

        this._systemPane = new SystemPane();
        this._agentsPane = new AgentsPane({
            onHeightChange: () => this._morphToContentHeight(),
        });
        this._deck.add({
            id: 'agents',
            name: 'Agents',
            actor: this._agentsPane.actor,
            onShow: () => this._agentsPane?.setVisible(true),
            onHide: () => this._agentsPane?.setVisible(false),
            onDestroy: () => {
                this._agentsPane?.destroy();
                this._agentsPane = null;
            },
        });

        this._searchPane = new SearchPane({
            onHeightChange: () => this._morphToContentHeight(),
            /* A keyboard grab has to outlast the hover that opened it, or the
             * island would close under the pointer while you are typing. */
            onGrabChanged: held => {
                this._cancelCollapseTimer();
                this._cancelAllHideTimers();

                /* Letting go has to leave the island able to close itself.
                 * Collapsing is blocked while the grab is held, so the pass
                 * that would normally tidy up was refused for the whole time
                 * the field was open -- and nothing repeats it afterwards. */
                if (!held)
                    this._syncAutoHide();
            },
        });
        this._deck.add({
            id: 'search',
            name: 'Recherche',
            actor: this._searchPane.actor,
            width: 560,
            onShow: () => this._searchPane?.start(),
            onHide: () => this._searchPane?.stop(),
            onDestroy: () => {
                this._searchPane?.destroy();
                this._searchPane = null;
            },
        });

        this._deck.add({
            id: 'system',
            name: 'Système',
            actor: this._systemPane.actor,
            onShow: () => this._systemPane?.start(),
            onHide: () => this._systemPane?.stop(),
            onDestroy: () => {
                this._systemPane?.destroy();
                this._systemPane = null;
            },
        });

        /* The switch for the Smart Dark extension, which has no shortcut of its
         * own. The pane copes with Smart Dark being absent. */
        this._darkModePane = new DarkModePane({
            onHeightChange: () => this._morphToContentHeight(),
        });
        this._deck.add({
            id: 'darkmode',
            name: 'Mode sombre',
            actor: this._darkModePane.actor,
            onShow: () => this._darkModePane?.start(),
            onHide: () => this._darkModePane?.stop(),
            onDestroy: () => {
                this._darkModePane?.destroy();
                this._darkModePane = null;
            },
        });

        /* Reopens on the pane you left, across a lock screen or a restart. */
        const saved = this._settings.get_string('active-pane');
        if (this._deck.has(saved))
            this._deck.activate(saved, {animate: false});
    }

    /* Each pane may ask for more width than the shelf setting -- search results
     * at 380 px are a column of truncated labels. Capped against the monitor so
     * a wide request cannot push the island off the screen. */
    _paneWidth() {
        const base = this._settings.get_int('shelf-width');
        const wanted = this._deck?.active?.width ?? base;
        const monitor = Main.layoutManager.primaryMonitor;
        const ceiling = monitor ? monitor.width - 40 : wanted;

        return Math.max(base, Math.min(wanted, ceiling));
    }

    /* For a pane whose own content changed height -- search results arriving,
     * an agent appearing. Same morph as a pane switch, without the switch. */
    _morphToContentHeight() {
        if (!this._expanded || !this._expandedBox)
            return;

        const width = this._expandedBox.width;
        const fromHeight = this._expandedBox.height;
        const toHeight = this._measureExpandedHeight(width);

        if (toHeight === fromHeight)
            return;

        this._animateGeometry(width, width, fromHeight, toHeight,
            Math.round(this._settings.get_int('animation-duration') * 0.8),
            Clutter.AnimationMode.EASE_OUT_CUBIC);
    }

    _buildMediaPane() {
        const pane = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        const row = new St.BoxLayout({style_class: 'di-row'});
        this._mediaRow = row;
        pane.add_child(row);

        this._cover = new St.Widget({style_class: 'di-cover'});
        row.add_child(this._cover);

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            style: 'padding: 0 12px;',
        });
        row.add_child(text);

        this._title = new St.Label({style_class: 'di-title'});
        this._title.clutter_text.ellipsize = 3; /* Pango END */
        this._artist = new St.Label({style_class: 'di-artist'});
        this._artist.clutter_text.ellipsize = 3;
        text.add_child(this._title);
        text.add_child(this._artist);

        this._controls = new St.BoxLayout({
            style_class: 'di-controls',
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.add_child(this._controls);

        this._prevButton = this._islandButton('skip-back',
            () => this._player?.previous());
        this._playButton = this._islandButton('play',
            () => this._player?.playPause());
        this._nextButton = this._islandButton('skip-forward',
            () => this._player?.next());

        this._emptyLabel = new St.Label({
            style_class: 'di-empty',
            x_align: Clutter.ActorAlign.CENTER,
        });
        pane.add_child(this._emptyLabel);

        return pane;
    }

    /* A pane change is a height change, and the island is one shape: the panel's
     * height, the pill's width and the concave corners all follow from the same
     * numbers. So the deck only reports the switch; the geometry is driven from
     * here, through the same stepped animation as the unfolding itself. */
    _onPaneChanged() {
        if (!this._expanded || !this._expandedBox)
            return;

        this._settings.set_string('active-pane', this._deck.activeId);
        this._morphToContent();
    }

    /* Both dimensions, from whatever the active pane now asks for. A pane can
     * change its own width while it is up -- the timer's editor does -- so this
     * is not only a pane-switch path. */
    _morphToContent() {
        if (!this._expanded || !this._expandedBox)
            return;

        const fromWidth = this._expandedBox.width;
        const fromHeight = this._expandedBox.height;
        const toWidth = this._paneWidth();
        const toHeight = this._measureExpandedHeight(toWidth);

        if (toHeight === fromHeight && toWidth === fromWidth)
            return;

        this._animateGeometry(fromWidth, toWidth, fromHeight, toHeight,
            Math.round(this._settings.get_int('animation-duration') * 0.8),
            Clutter.AnimationMode.EASE_OUT_CUBIC);
    }

    /* set_size() pins the box, and a pinned box reports its pinned height as its
     * preferred one -- asking it how tall it wants to be while it is held at 240
     * px answers 240. Release it, ask, pin it straight back: nothing is
     * allocated in between, so the release is never drawn. */
    _measureExpandedHeight(forWidth) {
        const pinned = this._pinnedSize;

        this._expandedBox.set_size(-1, -1);
        const [, natural] = this._expandedBox.get_preferred_height(forWidth);

        if (pinned)
            this._expandedBox.set_size(pinned.width, pinned.height);
        this._pinnedSize = pinned;

        return natural;
    }

    /* ----------------------------------------------------------- corners */

    /* The island meets the screen edge with a concave flare, the way the
     * notch does. border-radius only bends the other way, so each corner is a
     * small drawing area filled with Cairo: the square minus a quarter disc
     * centred on the corner that touches the island.
     *
     * They are separate chrome actors, so they have to be kept in step with the
     * island by hand -- its width is eased, and its position follows. */
    _buildCorners() {
        this._corners = [];

        for (const side of ['left', 'right']) {
            const corner = new St.DrawingArea({
                name: `dynamicIslandCorner-${side}`,
                reactive: false,
                /* Hidden until _placeCorners() has sized it, same reason as the
                 * reveal strip above. */
                visible: false,
            });
            corner._diSide = side;
            corner.connect('repaint', () => this._paintCorner(corner));

            Main.layoutManager.addTopChrome(corner, {trackFullscreen: false});
            /* Below the panel, like the reveal strip: never over the island. */
            Main.layoutManager.uiGroup.set_child_below_sibling(
                corner, Main.layoutManager.panelBox);

            this._corners.push(corner);
        }

        /* The corners are separate chrome actors, so they can only follow the
         * island. Copying its state at a few chosen moments is what let them
         * drift: once the two disagreed, _revealUnit() and _hideUnit() both
         * return early on the `revealed` flag and nothing ever recalled them --
         * which is how a hidden island left two corners hanging off the top of
         * the screen.
         *
         * So mirror every property they depend on, every time it moves. */
        for (const property of ['allocation', 'translation-y', 'opacity']) {
            this._connect(Main.panel._centerBox, `notify::${property}`,
                () => this._placeCorners());
        }

        /* Same reason as the reveal strip: real geometry before the layout
         * manager walks its chrome, or it warns on every frame until the first
         * _placeCorners(). */
        this._placeCorners();
    }

    _destroyCorners() {
        for (const corner of this._corners ?? []) {
            Main.layoutManager.removeChrome(corner);
            corner.destroy();
        }
        this._corners = [];
    }

    _placeCorners() {
        if (!this._corners?.length)
            return;

        const monitor = Main.layoutManager.primaryMonitor;
        const centerBox = Main.panel._centerBox;

        if (!monitor || !this._geom?.concave) {
            this._corners.forEach(c => c.hide());
            return;
        }

        const radius = this._geom.radius;
        const [islandX] = centerBox.get_transformed_position();
        const width = centerBox.width;

        for (const corner of this._corners) {
            /* Size and base position are set only when they really change.
             * Horizontal tracking goes through translation_x instead, because
             * a translation moves the actor without invalidating its
             * allocation -- set_position() every frame had the layout manager
             * warning on every frame of the expansion. */
            if (corner.width !== radius || corner.height !== radius) {
                corner.set_size(radius, radius);
                corner.queue_repaint();
            }
            if (corner.x !== 0 || corner.y !== monitor.y)
                corner.set_position(0, monitor.y);

            corner.translation_x = Math.round(corner._diSide === 'left'
                ? islandX - radius
                : islandX + width);
            /* Follows the island when it slides out of sight. */
            corner.translation_y = centerBox.translation_y;
            corner.opacity = centerBox.opacity;
            corner.show();
        }
    }

    _paintCorner(corner) {
        const cr = corner.get_context();
        const [w, h] = corner.get_surface_size();
        const opacity = this._geom?.opacity ?? this._settings.get_double('bg-opacity');

        cr.setSourceRGBA(0, 0, 0, opacity);

        if (corner._diSide === 'left') {
            /* Fill the square except a disc centred on its bottom-left corner,
             * which is the one touching the island. */
            cr.moveTo(0, 0);
            cr.lineTo(w, 0);
            cr.lineTo(w, h);
            cr.arcNegative(0, h, w, 0, -Math.PI / 2);
        } else {
            cr.moveTo(w, 0);
            cr.lineTo(0, 0);
            cr.lineTo(0, h);
            cr.arc(w, h, w, Math.PI, 1.5 * Math.PI);
        }

        cr.closePath();
        cr.fill();
        cr.$dispose();
    }

    /* ------------------------------------------------------------- timer */

    _buildTimer() {
        this._timerTick = 0;
        this._timerRunning = false;
        this._timerDeadline = 0;
        this._timerRemaining = this._focusSeconds();
        this._prevTotal = this._timerRemaining;

        const row = new St.BoxLayout({
            style_class: 'di-timer',
            x_expand: true,
        });

        /* The ring and its label share one cell: the ring is drawn, the time
         * sits on top of it. */
        const ringStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: RING_SIZE,
            height: RING_SIZE,
            reactive: true,
        });
        row.add_child(ringStack);

        /* Fine adjustment: one minute per notch, straight on the ring. */
        ringStack.connect('scroll-event', (_actor, event) => {
            const direction = event.get_scroll_direction();
            if (direction === Clutter.ScrollDirection.UP)
                this._nudgeDuration(+60);
            else if (direction === Clutter.ScrollDirection.DOWN)
                this._nudgeDuration(-60);
            else
                return Clutter.EVENT_PROPAGATE;

            return Clutter.EVENT_STOP;
        });

        this._ring = new St.DrawingArea({width: RING_SIZE, height: RING_SIZE});
        this._ring.connect('repaint', () => this._paintRing());
        ringStack.add_child(this._ring);

        /* A button rather than a label: the time is where you type a new one,
         * which is the only place anyone would look for it. */
        this._timerButton = new St.Button({
            style_class: 'di-timer-time',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            can_focus: true,
        });
        this._timerLabel = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this._timerButton.set_child(this._timerLabel);
        this._timerButton.connect('clicked', () => this._openTimerEntry());
        ringStack.add_child(this._timerButton);



        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            style: 'padding: 0 10px;',
        });
        row.add_child(text);

        this._timerState = new St.Label({style_class: 'di-timer-state', text: 'Focus'});
        text.add_child(this._timerState);

        /* Three ways to set the length, because none of them covers every case.
         * A pair of buttons stepping by five was the only one before, and it
         * could not reach one minute from forty-five without passing through
         * 26 and 31. Presets for the lengths people actually pick, a scroll on
         * the ring for a nudge, and the time itself is a field you type into. */
        const presets = new St.BoxLayout({style_class: 'di-presets'});
        text.add_child(presets);

        this._presetButtons = [];
        for (const minutes of PRESET_MINUTES) {
            const button = new St.Button({
                style_class: 'di-preset',
                label: minutes < 60 ? `${minutes}` : `${minutes / 60} h`,
                can_focus: true,
            });
            button._diMinutes = minutes;
            button.connect('clicked', () => this._setFocusSeconds(minutes * 60));
            presets.add_child(button);
            this._presetButtons.push(button);
        }

        /* Anything the presets do not cover. Pressing it widens the island into
         * a proper editor rather than trying to fit three fields into the hole
         * in the middle of the ring. */
        this._editButton = new St.Button({
            style_class: 'di-preset di-preset-edit',
            child: neonIcon('pencil-simple', 11),
            can_focus: true,
        });
        this._editButton.connect('clicked', () => this._openTimerEditor());
        presets.add_child(this._editButton);

        const buttons = new St.BoxLayout({
            style_class: 'di-controls',
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.add_child(buttons);

        this._timerToggle = new St.Button({
            style_class: 'di-button di-button-accent',
            child: neonIcon('play', 16),
            can_focus: true,
        });
        this._timerToggle.connect('clicked', () => this._timerToggleRun());
        buttons.add_child(this._timerToggle);

        const reset = new St.Button({
            style_class: 'di-button',
            child: neonIcon('arrow-counter-clockwise', 16),
            can_focus: true,
        });
        reset.connect('clicked', () => this._timerReset());
        buttons.add_child(reset);

        this._timerRow = row;

        const pane = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        pane.add_child(row);
        pane.add_child(this._buildTimerEditor());

        this._syncTimer();

        return pane;
    }

    /* Hours, minutes and seconds as three fields, the way a timer that lets you
     * set a length usually asks for it. It takes the pane's whole width, which
     * is why the island widens for it: three fields and their labels do not fit
     * beside a ring in 380 px. */
    _buildTimerEditor() {
        this._timerEditor = new St.BoxLayout({
            style_class: 'di-editor',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._timerFields = {};
        this._editorCaptions = [];

        const units = ['hours', 'minutes', 'seconds']
            .map(key => [key, this._editorCaption(key)]);

        units.forEach(([key, caption], index) => {
            if (index > 0) {
                this._timerEditor.add_child(new St.Label({
                    style_class: 'di-editor-colon',
                    text: ':',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            const column = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_align: Clutter.ActorAlign.CENTER,
            });

            const field = new St.Entry({
                style_class: 'di-editor-field',
                can_focus: true,
            });
            field.clutter_text.connect('key-press-event',
                (_actor, event) => this._onEditorKey(event, key));
            /* Digits only: the value is parsed on commit anyway, but letting
             * letters appear and then silently vanish is worse than refusing
             * them as they are typed. */
            field.clutter_text.connect('insert-text',
                (text, _added, length, _position) => {
                    if (!/^\d*$/.test(_added.slice(0, length)))
                        text.emit_stop_by_name?.('insert-text');
                });

            column.add_child(field);
            const captionLabel = new St.Label({
                style_class: 'di-editor-caption',
                text: caption,
                x_align: Clutter.ActorAlign.CENTER,
            });
            captionLabel._diUnit = key;
            column.add_child(captionLabel);
            this._editorCaptions.push(captionLabel);

            this._timerEditor.add_child(column);
            this._timerFields[key] = field;
        });

        const actions = new St.BoxLayout({
            style_class: 'di-editor-actions',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._timerEditor.add_child(actions);

        const accept = new St.Button({
            style_class: 'di-button di-button-accent',
            child: neonIcon('check', 15),
            can_focus: true,
        });
        accept.connect('clicked', () => this._closeTimerEditor(true));
        actions.add_child(accept);

        const cancel = new St.Button({
            style_class: 'di-button',
            child: neonIcon('x', 15),
            can_focus: true,
        });
        cancel.connect('clicked', () => this._closeTimerEditor(false));
        actions.add_child(cancel);

        return this._timerEditor;
    }

    /* Opening it widens the island: the pane asks for a width of its own and
     * the deck's usual morph carries the island there, the same path the
     * search pane uses. The modal grab is needed for the same reason too --
     * the island is chrome, and chrome receives no key events. */
    _openTimerEditor() {
        if (this._timerEditorGrab || this._timerRunning || !this._timerEditor)
            return;

        const grab = Main.pushModal(this._timerEditor, {
            actionMode: Shell.ActionMode.NORMAL,
        });
        if (!grab)
            return;

        this._timerEditorGrab = grab;
        this._cancelCollapseTimer();
        this._cancelAllHideTimers();

        /* Same trap as the search field: a modal grab swallows every click, so
         * without this, clicking away from the editor does nothing at all and
         * the session looks frozen. Its own buttons are children of the grabbed
         * actor and keep working. */
        this._editorCaptureId = this._timerEditor.connect('captured-event',
            (_actor, event) => {
                if (event.type() !== Clutter.EventType.BUTTON_PRESS)
                    return Clutter.EVENT_PROPAGATE;

                const island = Main.panel._centerBox;
                const [x, y] = event.get_coords();
                const [ix, iy] = island.get_transformed_position();

                if (x >= ix && x < ix + island.width &&
                    y >= iy && y < iy + island.height)
                    return Clutter.EVENT_PROPAGATE;

                this._closeTimerEditor(false);
                return Clutter.EVENT_STOP;
            });

        const total = this._focusSeconds();
        this._timerFields.hours.set_text(`${Math.floor(total / 3600)}`);
        this._timerFields.minutes.set_text(`${Math.floor((total % 3600) / 60)}`);
        this._timerFields.seconds.set_text(`${total % 60}`);

        this._timerRow.hide();
        this._timerEditor.show();

        if (this._focusPane)
            this._focusPane.width = TIMER_EDITOR_WIDTH;
        this._morphToContent();

        this._focusEditorField('minutes');
    }

    _closeTimerEditor(commit) {
        if (!this._timerEditorGrab)
            return;

        const grab = this._timerEditorGrab;
        this._timerEditorGrab = null;

        if (this._editorCaptureId) {
            this._timerEditor.disconnect(this._editorCaptureId);
            this._editorCaptureId = 0;
        }

        if (commit) {
            const value = key => parseInt(this._timerFields[key].get_text(), 10) || 0;
            const seconds = value('hours') * 3600 + value('minutes') * 60 + value('seconds');
            if (seconds > 0)
                this._setFocusSeconds(seconds);
        }

        this._timerEditor.hide();
        this._timerRow.show();

        if (this._focusPane)
            this._focusPane.width = undefined;

        Main.popModal(grab);
        global.stage.set_key_focus(null);

        this._morphToContent();
        this._queueCollapse();
    }

    _focusEditorField(key) {
        const field = this._timerFields?.[key];
        if (!field)
            return;

        global.stage.set_key_focus(field.clutter_text);
        field.clutter_text.set_selection(0, -1);
    }

    /* Tab walks the three fields, Enter accepts, Escape abandons. Up and down
     * nudge the field under the cursor, which is what makes it usable without
     * retyping a whole value to change one digit. */
    _onEditorKey(event, key) {
        const order = ['hours', 'minutes', 'seconds'];
        const index = order.indexOf(key);
        const state = event.get_state();
        const shift = (state & Clutter.ModifierType.SHIFT_MASK) !== 0;

        switch (event.get_key_symbol()) {
        case Clutter.KEY_Escape:
            this._closeTimerEditor(false);
            return Clutter.EVENT_STOP;

        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
        case Clutter.KEY_ISO_Enter:
            this._closeTimerEditor(true);
            return Clutter.EVENT_STOP;

        case Clutter.KEY_Tab:
        case Clutter.KEY_ISO_Left_Tab:
            this._focusEditorField(
                order[(index + (shift ? -1 : 1) + order.length) % order.length]);
            return Clutter.EVENT_STOP;

        case Clutter.KEY_Up:
        case Clutter.KEY_Down: {
            const field = this._timerFields[key];
            const delta = event.get_key_symbol() === Clutter.KEY_Up ? 1 : -1;
            const ceiling = key === 'hours' ? 23 : 59;
            const next = Math.max(0, Math.min(ceiling,
                (parseInt(field.get_text(), 10) || 0) + delta));

            field.set_text(`${next}`);
            field.clutter_text.set_selection(0, -1);
            return Clutter.EVENT_STOP;
        }

        default:
            return Clutter.EVENT_PROPAGATE;
        }
    }

    _nudgeDuration(deltaSeconds) {
        this._setFocusSeconds(this._focusSeconds() + deltaSeconds);
    }

    /* Clamped by the schema's own range, so the island can never write a value
     * the settings would reject. */
    _setFocusSeconds(seconds) {
        const key = this._settings.settings_schema.get_key('focus-seconds');
        const [, range] = key.get_range().deepUnpack();
        const [min, max] = range.deepUnpack();

        this._settings.set_int('focus-seconds',
            Math.max(min, Math.min(max, Math.round(seconds))));
    }

    _onDurationChanged() {
        const total = this._focusSeconds();

        /* Idle: the new length becomes the session. Mid-session: keep what is
         * left, but never more than the session now lasts. */
        if (!this._timerRunning && this._timerRemaining >= this._prevTotal)
            this._timerRemaining = total;
        else
            this._timerRemaining = Math.min(this._timerRemaining, total);

        this._prevTotal = total;
        this._syncTimer();
    }

    _focusSeconds() {
        return this._settings.get_int('focus-seconds');
    }

    /* A dot beside the clock, so a running session is visible while the island
     * is collapsed. Blue while it runs, amber while it is paused. */
    _buildTimerDot() {
        this._timerDot = new St.Widget({
            style_class: 'di-dot',
            width: DOT_SIZE,
            height: DOT_SIZE,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._topRow.add_child(this._timerDot);
    }

    /* Added plainly; _layoutTopRow() decides where it ends up. */
    _buildAgentStrip() {
        this._agentStrip = new AgentStrip();
        this._topRow.add_child(this._agentStrip.actor);
    }

    /* The row is assembled from three directions -- the dot and the strip are
     * ours, the clock and the control centre are the shell's and get reclaimed
     * on every session mode change -- so rather than each builder guessing at
     * an index, they all just add themselves and the order is settled here.
     *
     * Clock, slack, then everything else pushed against the right edge, with
     * the control centre last as it is in the panel this replaces. */
    _layoutTopRow() {
        if (!this._topRow)
            return;

        const panel = Main.panel;
        const order = [
            panel.statusArea.dateMenu?.container,
            this._topSpacer,
            this._timerDot,
            this._agentStrip?.actor,
            panel.statusArea.quickSettings?.container,
        ];

        let index = 0;
        for (const actor of order) {
            if (actor?.get_parent() !== this._topRow)
                continue;
            this._topRow.set_child_at_index(actor, index++);
        }
    }

    _timerToggleRun() {
        if (this._timerRunning) {
            this._timerStop();
        } else {
            if (this._timerRemaining <= 0)
                this._timerRemaining = this._focusSeconds();

            /* The session ends at a moment on the wall clock, not after so
             * many ticks. Ticks stop while the machine sleeps -- the shell is
             * frozen, and GLib's timeouts run on a clock that does not count
             * suspended time either -- so counting them down left a running
             * session paused for as long as the lid was shut. Reading the
             * wall clock on each tick makes the first one after resuming see
             * the real time left, and finish the session if it ran out
             * during the sleep. */
            this._timerDeadline =
                GLib.get_real_time() + this._timerRemaining * 1000000;
            this._timerRunning = true;
            this._timerTick = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                this._timerRemaining = this._timerLeft();
                this._syncTimer();

                if (this._timerRemaining === 0) {
                    this._timerTick = 0;
                    this._timerRunning = false;
                    this._timerDeadline = 0;
                    this._syncTimer();
                    const minutes = Math.round(this._focusSeconds() / 60);
                    this._events?.emitTimerDone(`${minutes} min de focus`);
                    return GLib.SOURCE_REMOVE;
                }

                return GLib.SOURCE_CONTINUE;
            });
        }

        this._syncTimer();
    }

    /* Whole seconds until the deadline, rounded up so the display reaches
     * 0:00 only when the time is really up. */
    _timerLeft() {
        const us = this._timerDeadline - GLib.get_real_time();
        return Math.max(0, Math.ceil(us / 1000000));
    }

    /* No tray notification for a finished session any more.
     *
     * It was posted so the session would still be findable later, then made
     * critical so it would not be aged out -- and critical is precisely what
     * makes GNOME show a banner that waits to be dismissed by hand, whatever
     * the banner-blocking says. Every test timer left one more card stacked up
     * for someone to close one at a time.
     *
     * The capsule already parks until clicked and rings while it waits. That
     * is the alert; a second one that has to be tidied up afterwards is not
     * worth what it costs. */

    _timerStop() {
        if (this._timerRunning && this._timerDeadline)
            this._timerRemaining = this._timerLeft();
        this._timerDeadline = 0;
        this._timerRunning = false;
        if (this._timerTick) {
            GLib.Source.remove(this._timerTick);
            this._timerTick = 0;
        }
    }

    _timerReset() {
        this._timerStop();
        this._timerRemaining = this._focusSeconds();
        this._syncTimer();
    }

    /* One place that pushes the timer's state into every surface that shows it:
     * the ring, the time, the labels, the button icon and the collapsed dot. */
    _syncTimer() {
        if (!this._timerLabel)
            return;

        const total = this._focusSeconds();
        const left = Math.min(this._timerRemaining, total);
        const minutes = Math.floor(left / 60);
        const seconds = left % 60;

        this._timerLabel.text =
            `${minutes}:${seconds.toString().padStart(2, '0')}`;

        const idle = !this._timerRunning && left === total;
        this._timerState.text = caps(this._timerRunning
            ? 'Focus · en cours'
            : (idle ? 'Focus' : 'En pause'));
        /* The label takes the ring's colour, so a glance at either says the
         * same thing. */
        this._timerState.remove_style_class_name('di-timer-state-running');
        this._timerState.remove_style_class_name('di-timer-state-paused');
        if (this._timerRunning)
            this._timerState.add_style_class_name('di-timer-state-running');
        else if (!idle)
            this._timerState.add_style_class_name('di-timer-state-paused');
        /* Changing the length mid-session would be confusing, so the presets
         * and the field are live only while the timer is idle. */
        const total_minutes = Math.round(total / 60);
        for (const button of this._presetButtons ?? []) {
            button.reactive = idle;
            button.remove_style_pseudo_class('checked');
            if (button._diMinutes === total_minutes && total % 60 === 0)
                button.add_style_pseudo_class('checked');
        }
        this._timerButton.reactive = idle;

        setNeon(this._timerToggle.child, this._timerRunning ? 'pause' : 'play');

        if (this._timerDot) {
            this._timerDot.visible = !idle;
            this._timerDot.style = `background-color: ${
                this._timerRunning ? theme().accentRunning : theme().accentPaused};`;
        }

        this._ring?.queue_repaint();
    }

    /* One continuous arc, not a count of dots: the session is a quantity of
     * time, and an arc that shortens says so without rounding to the nearest
     * dot. The remaining time is what is drawn, so the ring empties as the
     * session runs out. */
    _paintRing() {
        const cr = this._ring.get_context();

        const total = this._focusSeconds();
        const left = Math.min(this._timerRemaining, total);
        const spec = theme().ring;
        /* Orange means "stopped part-way", as the dot beside the clock does;
         * a session not started yet is calm, not a warning. */
        const idle = !this._timerRunning && left === total;

        const paused = !this._timerRunning && !idle;

        paintArc(cr, {
            size: RING_SIZE,
            fraction: total > 0 ? left / total : 0,
            rgb: this._timerRunning ? spec.running : (idle ? spec.idle : spec.paused),
            light: paused ? spec.pausedLight : spec.light,
            spec,
            live: this._timerRunning,
        });

        cr.$dispose();
    }

    _islandButton(iconName, onClick) {

        const button = new St.Button({
            style_class: 'di-button',
            child: neonIcon(iconName, 18),
            can_focus: true,
        });
        button.connect('clicked', onClick);
        this._controls.add_child(button);
        return button;
    }

    _destroyIslandBody() {
        /* Everything up to removing the body is best effort. One of these
         * throwing used to abandon the body inside the panel's centre box --
         * where the orphan sweep could not see it, since that sweep only walks
         * the shell's chrome -- and the next instance built a second island
         * beside the first. Measured: a centre box 627 px wide holding two. */
        try {
            this._closeTimerEditor(false);
        } catch (e) {
            logError(e, 'dynamic-island: could not close the timer editor');
        }

        this._cancelCollapseTimer();
        this._stopGeometry();
        this._timerStop();
        this._cancelCoverFetch();
        this._coverUrl = null;
        this._destroyCorners();
        this._timerLabel = null;
        this._timerDot = null;
        this._ring = null;

        /* Before the subtree goes: the panes own timers and watchers of their
         * own, and a destroyed actor does not stop a GLib source. */
        this._deck?.destroy();
        this._deck = null;


        this._agentStrip?.destroy();
        this._agentStrip = null;

        /* The indicators have to be out before this subtree goes, or they are
         * destroyed along with it. */
        if (this._islandBody) {
            Main.panel._centerBox.remove_child(this._islandBody);
            this._islandBody.destroy();
            this._islandBody = null;
        }

        this._topRow = null;
        this._topSpacer = null;
        this._expandedBox = null;
        this._expanded = false;
    }

    /* Collapsed height of the pill, which is also the panel's resting height. */
    _collapsedHeight() {
        return this._geom?.collapsedHeight ??
            this._settings.get_int('island-height') + this._gap();
    }

    _queueExpand(unit) {
        this._cancelExpandTimer();
        this._cancelCollapseTimer();

        if (!this._settings.get_boolean('expand-on-hover') || !unit.isPrimary)
            return;

        this._expandTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            this._settings.get_int('expand-delay'), () => {
                this._expandTimer = 0;
                if (unit.island.hover || unit.edge.hover)
                    this._expand();
                return GLib.SOURCE_REMOVE;
            });
    }

    _cancelExpandTimer() {
        if (this._expandTimer) {
            GLib.Source.remove(this._expandTimer);
            this._expandTimer = 0;
        }
    }

    _queueCollapse() {
        this._cancelCollapseTimer();
        if (!this._expanded)
            return;

        /* Somebody is typing -- in the search field, or in the timer's own.
         * The pointer wandering off is not a reason to take the island away
         * from them mid-word. */
        if (this._searchPane?.hasGrab || this._timerEditorGrab)
            return;

        this._collapseTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            this._settings.get_int('hide-delay'), () => {
                this._collapseTimer = 0;

                /* Asked again, not just when the timer was armed. Half a
                 * second is long enough to walk back to the island and click
                 * into the search field, and a collapse decided before that
                 * click would then close the field under the hands of whoever
                 * is typing in it. The guard above is only true at the moment
                 * it is read. */
                if (this._searchPane?.hasGrab || this._timerEditorGrab)
                    return GLib.SOURCE_REMOVE;

                const hovered = this._units.some(u => u.island.hover || u.edge.hover);
                if (!hovered)
                    this._collapse();

                return GLib.SOURCE_REMOVE;
            });
    }

    _cancelCollapseTimer() {
        if (this._collapseTimer) {
            GLib.Source.remove(this._collapseTimer);
            this._collapseTimer = 0;
        }
    }

    _expand() {
        if (!this._expandedBox || this._expanded)
            return;

        this._expanded = true;
        this._updateMedia();

        const duration = this._settings.get_int('animation-duration');
        const targetWidth = this._paneWidth();

        /* The pane is on screen from here on. onShow/onHide mean exactly that,
         * not "you are the selected pane": the system gauges must not sample,
         * and the search field must not hold a keyboard grab, merely because
         * their pane happens to be the current one inside a closed pill. */
        this._deck.setLive(true);
        this._startCollapseWatchdog();

        /* Measure the unfolded content before it is on screen, so the growth has
         * a real target rather than a guess. */
        this._expandedBox.show();
        const naturalHeight = this._measureExpandedHeight(targetWidth);
        const [, pillWidth] = this._topRow.get_preferred_width(-1);

        const collapsedWidth = pillWidth;
        const fromHeight = 0;

        this._expandedBox.set_size(collapsedWidth, fromHeight);

        /* The content fades in behind the growth, so nothing is drawn before
         * there is room for it. Opacity is safe to ease: it changes no layout. */
        this._expandedBox.remove_all_transitions();
        this._expandedBox.ease({
            opacity: 255,
            duration: Math.round(duration * 0.7),
            delay: Math.round(duration * 0.3),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });

        /* EASE_OUT_EXPO covered a quarter of the growth in its first frame --
         * measured at 98 px in one frame -- which read as a jolt rather than a
         * movement. Cubic ramps in gently and still settles softly. */
        this._animateGeometry(collapsedWidth, targetWidth, fromHeight, naturalHeight,
            duration, Clutter.AnimationMode.EASE_OUT_CUBIC);
    }

    _collapse() {
        if (!this._expandedBox || !this._expanded)
            return;

        /* Collapsing is already blocked while a field holds the keyboard, so
         * reaching here means both should be released already. Belt to those
         * braces. */
        this._releaseGrabs();

        this._expanded = false;
        this._stopCollapseWatchdog();

        /* Panes are off screen from here on: the gauges stop sampling and the
         * search field drops anything it was holding, including the keyboard.
         * Collapsing is blocked while that grab is live, so reaching here means
         * it was already released -- this is the belt to those braces. */
        this._deck.setLive(false);

        const duration = this._settings.get_int('animation-duration');

        const [, collapsedWidth] = this._topRow.get_preferred_width(-1);
        const fromWidth = this._expandedBox.width;
        const fromHeight = this._expandedBox.height;

        /* Faded out early: the content should be gone before the pill has
         * finished shrinking, not caught halfway. */
        this._expandedBox.remove_all_transitions();
        this._expandedBox.ease({
            opacity: 0,
            duration: Math.round(duration * 0.5),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });

        this._animateGeometry(fromWidth, collapsedWidth, fromHeight, 0,
            duration, Clutter.AnimationMode.EASE_IN_OUT_CUBIC, () => {
                this._expandedBox?.hide();
                /* Hand the sizing back to the top row so the pill settles on
                 * its natural collapsed width. */
                this._expandedBox?.set_size(-1, -1);
                this._pinnedSize = null;

                /* Hiding is refused while the island is unfolded, so a
                 * collapse that finishes over a maximized window leaves it
                 * sitting there in full view. Now that it is a pill again, ask
                 * the question that was refused a moment ago. */
                this._syncAutoHide();
            });
    }

    /* ------------------------------------------------------------- events */

    /* Four things are worth interrupting for, and each arrives with its own
     * motion. They no longer deform the island: the capsule is a chrome actor
     * of its own, floating below the top edge, which is what lets a
     * notification appear while the island itself is tucked away over a
     * fullscreen window -- the two hide independently.
     *
     * Events queue rather than overwrite. A charger plugged in while a
     * notification is still on screen is two pieces of news, and showing the
     * second in place of the first loses the first entirely. */
    _onEvent(event) {
        if (!this._capsule || !this._settings.get_boolean('event-capsules'))
            return;

        /* The timer raises a real notification as well, for the tray. It says
         * what the capsule has just said, so it is dropped. */
        if (event.kind === EventKind.NOTIFICATION && this._lastTimerEvent &&
            GLib.get_monotonic_time() - this._lastTimerEvent < TIMER_ECHO_MS * 1000)
            return;

        if (event.kind === EventKind.TIMER)
            this._lastTimerEvent = GLib.get_monotonic_time();

        /* The island hiding is no longer the question -- the capsule does not
         * hide with it. A genuinely fullscreen window still is, and it has to
         * be asked of the window rather than of the monitor: with the strut
         * gone a maximized window covers the monitor exactly, and Mutter
         * reports that monitor as fullscreen even though nothing is. */
        if (!this._settings.get_boolean('events-in-fullscreen') &&
            global.display.focus_window?.is_fullscreen())
            return;

        this._eventQueue ??= [];
        if (this._eventQueue.length >= EVENT_QUEUE_MAX)
            return;

        this._eventQueue.push(event);

        /* The finished-timer capsule waits indefinitely, so it would otherwise
         * sit on top of everything that happened afterwards. News still gets
         * through: it stands down, and the queue carries on. */
        if (this._capsule?.parked)
            this._capsule.dismiss();

        this._pumpEvents();
    }

    _pumpEvents() {
        if (!this._capsule || this._capsule.showing)
            return;

        const event = this._eventQueue?.shift();
        if (!event)
            return;

        /* The capsule takes the island's own place, eight pixels below the top
         * edge, so the island steps aside for it. That is the morph illusion
         * ActivSpot uses: one shape appears to become the other because they
         * never share the screen. */
        this._yieldIsland();
        this._capsule.show(event);
        this._playEventSound(event.kind);

        /* The capsule is this notification's banner, so it counts as seen.
         * MessageTray does this itself when it shows one; with its banners
         * blocked, nothing else will, and the unread badge on the clock would
         * keep climbing for notifications you have already read. */
        try {
            if (event.notification && !event.notification._destroyed)
                event.notification.acknowledged = true;
        } catch (e) {
            /* Destroyed between the queue and here. */
        }
    }

    /* Blocking the shell's banners silences them as well: MessageTray plays a
     * notification's sound from _updateShowingNotification(), which no longer
     * runs. So the capsule carries the sound, for every kind -- there was none
     * at all for a finished focus session, which had no banner to begin with. */
    _playEventSound(kind) {
        if (!this._settings.get_boolean('event-sounds'))
            return;

        /* The desktop's own master switch for interface sounds outranks ours. */
        if (!this._soundSettings?.get_boolean('event-sounds'))
            return;

        const name = EVENT_SOUNDS[kind];
        if (!name)
            return;

        /* One chime is a sound you can be looking the other way for. The end
         * of a focus session is the one event worth insisting on, so it rings
         * three times -- still short enough not to become an irritation. */
        const times = kind === EventKind.TIMER ? TIMER_CHIMES : 1;

        /* A previous alarm's cancellable must not silence this one. */
        this._cancelChime();
        this._chime(name, times);
    }

    _chime(name, remaining) {
        if (remaining <= 0)
            return;

        /* Every chime of a sequence shares one cancellable, and that is what
         * the mute button actually acts on. Cancelling the timer alone stopped
         * the chimes not yet started and nothing else -- and since
         * alarm-clock-elapsed runs for six seconds while the chimes are nine
         * tenths of a second apart, all three were already playing by the time
         * anyone could reach the button. The capsule vanished and the noise
         * carried on. */
        this._chimeCancel ??= new Gio.Cancellable();

        try {
            global.display.get_sound_player()
                .play_from_theme(name, 'Dynamic Island', this._chimeCancel);
        } catch (e) {
            logError(e, 'dynamic-island: could not play the event sound');
            return;
        }

        if (remaining <= 1)
            return;

        this._cancelChime();
        this._chimeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TIMER_CHIME_GAP,
            () => {
                this._chimeTimer = 0;
                this._chime(name, remaining - 1);
                return GLib.SOURCE_REMOVE;
            });
    }

    _cancelChime() {
        if (this._chimeTimer) {
            GLib.Source.remove(this._chimeTimer);
            this._chimeTimer = 0;
        }

        /* Stops what is already playing, not just what was still to come. */
        if (this._chimeCancel) {
            this._chimeCancel.cancel();
            this._chimeCancel = null;
        }
    }

    /* The capsule replaces the shell's banner rather than joining it. Without
     * this the two are drawn over each other -- GNOME's own banner lands on top
     * of the capsule, in the same corner of the screen, saying the same thing.
     *
     * Only while the capsule is actually going to show the notification: with
     * capsules off, or notifications off, blocking banners would leave no
     * notification UI at all. */
    _syncBannerBlocking() {
        const tray = Main.messageTray;
        if (!tray)
            return;

        const block = this._settings.get_boolean('replace-banners') &&
            this._settings.get_boolean('event-capsules') &&
            this._settings.get_boolean('events-notifications');

        if (block === !!this._bannersBlocked)
            return;

        if (block) {
            /* MessageTray declares a setter for this and no getter, so the
             * public name reads back as undefined. The backing field is the
             * only way to learn what it was before we touched it. */
            this._bannerBlockedBackup = tray._bannerBlocked ?? false;
            tray.bannerBlocked = true;
        } else {
            tray.bannerBlocked = this._bannerBlockedBackup ?? false;
        }

        this._bannersBlocked = block;
    }

    /* Nothing of ours may hold a modal grab once the island is shut or gone. A
     * grab routes every key and every click to its own actor, so one that
     * outlives the island leaves windows impossible to type into or click --
     * with nothing on screen to explain why. Both paths that close the island
     * call this; the cost of being wrong is a desktop that looks broken. */
    _releaseGrabs() {
        try {
            this._closeTimerEditor(false);
        } catch (e) {
            logError(e, 'dynamic-island: could not release the timer editor grab');
        }

        try {
            this._searchPane?.releaseKeyboard();
        } catch (e) {
            logError(e, 'dynamic-island: could not release the search grab');
        }
    }

    _restoreBanners() {
        if (!this._bannersBlocked)
            return;

        try {
            Main.messageTray.bannerBlocked = this._bannerBlockedBackup ?? false;
        } catch (e) {
            /* Tray already gone. */
        }
        this._bannersBlocked = false;
    }

    _yieldIsland() {
        const unit = this._units?.find(u => u.isPrimary);
        if (unit?.revealed)
            this._hideUnit(unit);
    }

    /* ---------------------------------------------------------------- media */

    _setupMpris() {
        this._player = null;

        try {
            this._mprisSource = new Mpris.MprisSource();
        } catch (e) {
            logError(e, 'dynamic-island: MPRIS unavailable');
            this._mprisSource = null;
            return;
        }

        this._mprisSource.connectObject(
            'player-added', () => this._pickPlayer(),
            'player-removed', () => this._pickPlayer(),
            this);

        this._pickPlayer();
    }

    _teardownMpris() {
        this._bindPlayer(null);

        if (this._mprisSource) {
            this._mprisSource.disconnectObject(this);
            this._mprisSource = null;
        }
    }

    /* Prefer whatever is actually playing, else the first player that can. */
    _pickPlayer() {
        const players = this._mprisSource?.players ?? [];
        const playing = players.find(p => p.status === 'Playing');
        this._bindPlayer(playing ?? players[0] ?? null);
    }

    _bindPlayer(player) {
        if (this._player === player) {
            this._updateMedia();
            return;
        }

        this._player?.disconnectObject(this);
        this._player = player;
        this._player?.connectObject('changed', () => {
            /* A track change can also mean another player took over. */
            this._updateMedia();
        }, this);

        this._updateMedia();
    }

    _updateMedia() {
        if (!this._expandedBox)
            return;

        const player = this._player;
        const hasMedia = !!player;

        this._mediaRow.visible = hasMedia;
        this._emptyLabel.visible = !hasMedia;

        if (!hasMedia) {
            this._emptyLabel.text = 'Rien en lecture';
            return;
        }

        this._title.text = player.trackTitle || 'Titre inconnu';
        this._artist.text = (player.trackArtists ?? []).join(', ');

        const playing = player.status === 'Playing';
        setNeon(this._playButton.child, playing ? 'pause' : 'play');

        this._prevButton.reactive = player.canGoPrevious;
        this._nextButton.reactive = player.canGoNext;

        this._setCover(player.trackCoverUrl);
    }

    /* St paints a background-image from a local file only, and Spotify hands
     * out an https URL (i.scdn.co). So a remote cover is fetched once into the
     * cache and painted from there; the next track that reuses it is instant. */
    _setCover(url) {
        if (this._coverUrl === url)
            return;

        this._coverUrl = url;
        this._cancelCoverFetch();

        if (!url) {
            this._cover.set_style(null);
            return;
        }

        if (url.startsWith('file://')) {
            this._cover.set_style(`background-image: url("${url}");`);
            return;
        }

        if (!url.startsWith('http://') && !url.startsWith('https://')) {
            this._cover.set_style(null);
            return;
        }

        const path = this._coverCachePath(url);
        const file = Gio.File.new_for_path(path);

        if (file.query_exists(null)) {
            this._cover.set_style(`background-image: url("file://${path}");`);
            return;
        }

        /* Nothing to show until it arrives. */
        this._cover.set_style(null);
        this._fetchCover(url, file);
    }

    _coverCachePath(url) {
        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), this.uuid]);
        const name = GLib.compute_checksum_for_string(
            GLib.ChecksumType.SHA256, url, -1);
        return GLib.build_filenamev([dir, name]);
    }

    _fetchCover(url, file) {
        try {
            GLib.mkdir_with_parents(file.get_parent().get_path(), 0o755);
        } catch (e) {
            logError(e, 'dynamic-island: could not create the cover cache');
            return;
        }

        this._coverSession ??= new Soup.Session();
        this._coverCancellable = new Gio.Cancellable();

        const cancellable = this._coverCancellable;
        const message = Soup.Message.new('GET', url);

        this._coverSession.send_and_read_async(message, GLib.PRIORITY_DEFAULT,
            cancellable, (session, result) => {
                let bytes;
                try {
                    bytes = session.send_and_read_finish(result);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        logError(e, `dynamic-island: cover download failed`);
                    return;
                }

                if (message.get_status() !== Soup.Status.OK || !bytes?.get_size())
                    return;

                /* Artwork is tens of kilobytes; anything far larger is not a
                 * cover and is not worth caching. */
                if (bytes.get_size() > COVER_MAX_BYTES)
                    return;

                file.replace_contents_bytes_async(bytes, null, false,
                    Gio.FileCreateFlags.REPLACE_DESTINATION, cancellable,
                    (target, writeResult) => {
                        try {
                            target.replace_contents_finish(writeResult);
                        } catch (e) {
                            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                                logError(e, 'dynamic-island: could not cache the cover');
                            return;
                        }

                        /* The track may have moved on while this was in flight. */
                        if (this._coverUrl !== url || !this._cover)
                            return;

                        this._cover.set_style(
                            `background-image: url("file://${target.get_path()}");`);
                    });
            });
    }

    _cancelCoverFetch() {
        if (this._coverCancellable) {
            this._coverCancellable.cancel();
            this._coverCancellable = null;
        }
    }

    /* --------------------------------------------- blur-my-shell conflict */

    _blurMyShellPanelSettings() {
        const ext = Main.extensionManager?.lookup(BMS_UUID);
        if (!ext?.path)
            return null;

        try {
            const source = Gio.SettingsSchemaSource.new_from_directory(
                `${ext.path}/schemas`, Gio.SettingsSchemaSource.get_default(), false);
            const schema = source.lookup(BMS_PANEL_SCHEMA, true);
            return schema ? new Gio.Settings({settings_schema: schema}) : null;
        } catch (e) {
            return null;
        }
    }

    _suspendBlurMyShellPanel() {
        const bms = this._blurMyShellPanelSettings();
        if (!bms)
            return;

        if (bms.get_boolean('blur')) {
            this._bmsBlurBackup = true;
            bms.set_boolean('blur', false);
        }
    }

    _restoreBlurMyShellPanel() {
        if (!this._bmsBlurBackup)
            return;

        const bms = this._blurMyShellPanelSettings();
        bms?.set_boolean('blur', true);
        this._bmsBlurBackup = undefined;
    }

    /* ----------------------------------------------------------- indicators */

    _gatherIndicators() {
        const centerBox = this._topRow ?? Main.panel._centerBox;

        ISLAND_ROLES.forEach((role, position) => {
            const indicator = Main.panel.statusArea[role];
            if (!indicator)
                return;

            const container = indicator.container;
            const parent = container.get_parent();

            if (parent !== centerBox) {
                /* Remember the original box and index so disable() puts it back
                 * exactly where the shell had it.
                 *
                 * Never remember one of our own rows as the origin. A previous
                 * instance that failed to tear down leaves the real clock
                 * sitting in its abandoned top row, and recording that as
                 * "where the shell had it" hands the clock back to a dead actor
                 * on the next disable -- the panel then has no clock at all
                 * until the shell is restarted. Measured: after one such cycle,
                 * dateMenu's parent was dynamicIslandTopRow, not panelCenter. */
                if (parent && !this._origin.has(role) && !this._isOwnRow(parent)) {
                    this._origin.set(role, {
                        parent,
                        index: parent.get_children().indexOf(container),
                        expand: container.x_expand,
                    });
                }
                parent?.remove_child(container);
                centerBox.insert_child_at_index(container, position);
            }

            /* In the panel these containers expand, which is how the clock ends
             * up centred in a box the width of the screen. In the island that
             * same flag makes them share the slack with our spacer, so the
             * clock drifts towards the middle as the island grows instead of
             * staying against the left edge. The original value is remembered
             * and put back in _restoreIndicators(). */
            container.x_expand = false;

            container.show();
        });
    }

    _restoreIndicators() {
        for (const role of ISLAND_ROLES) {
            const indicator = Main.panel.statusArea[role];
            if (!indicator)
                continue;

            /* A saved parent box can already be finalised by now (session mode
             * churn, shutdown), and touching a dead GObject throws in GJS. */
            try {
                const container = indicator.container;
                const host = this._topRow ?? Main.panel._centerBox;
                if (container.get_parent() === host)
                    host.remove_child(container);

                const origin = this._origin.get(role);
                if (origin)
                    container.x_expand = origin.expand;

                if (container.get_parent())
                    continue;

                /* A recorded origin whose box has since been destroyed is no
                 * better than none: hand the indicator to the panel instead of
                 * to a dead actor. */
                const home = origin?.parent && !this._isOwnRow(origin.parent)
                    ? origin.parent
                    : this._defaultHome(role);

                if (origin?.parent === home)
                    home.insert_child_at_index(container, origin.index);
                else
                    home.add_child(container);
            } catch (e) {
                logError(e, `dynamic-island: could not restore ${role}`);
            }
        }
    }
}
