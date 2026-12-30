/* Dynamic Island -- the dark mode pane.
 *
 * A remote control for the Smart Dark extension, which darkens a window with a
 * shader (pages, PDFs) while leaving photos and already-dark areas alone. That
 * extension has no keyboard shortcut on purpose: this pane is its only switch.
 *
 * The two extensions only meet through Smart Dark's public object, looked up
 * through the extension manager each time the pane comes on screen. Either can
 * be enabled, disabled or reloaded without the other; when Smart Dark is
 * missing the pane says so instead of offering buttons that do nothing.
 *
 * The window it acts on is Smart Dark's choice: the last application window
 * that had the focus. Hovering or clicking the island is shell chrome and does
 * not move the focus, so that is the window you were looking at.
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {neonIcon, setNeon} from './neon.js';

const SMART_DARK_UUID = 'smart-dark@EnzoFB06.github.com';

/* While the pane is on screen and Smart Dark is not there, look again now and
 * then: it may be enabled while you watch, and the pane should notice. */
const RETRY_MS = 2000;

export class DarkModePane {
    constructor({onHeightChange} = {}) {
        this._onHeightChange = onHeightChange;
        this._api = null;
        this._unsubscribe = null;
        this._retryTimer = 0;
        this._live = false;

        this.actor = new St.BoxLayout({
            style_class: 'di-darkmode',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        /* Window row: whose window it is, which one, and the switch. */
        this._row = new St.BoxLayout({style_class: 'di-row', x_expand: true});
        this.actor.add_child(this._row);

        this._appIcon = new St.Icon({
            style_class: 'di-darkmode-app',
            icon_size: 32,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._row.add_child(this._appIcon);

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            style: 'padding: 0 12px;',
        });
        this._row.add_child(text);

        this._title = new St.Label({style_class: 'di-title'});
        this._title.clutter_text.ellipsize = 3; /* Pango END */
        this._subtitle = new St.Label({style_class: 'di-artist'});
        this._subtitle.clutter_text.ellipsize = 3;
        text.add_child(this._title);
        text.add_child(this._subtitle);

        this._toggleIcon = neonIcon('sun', 20);
        this._toggle = new St.Button({
            style_class: 'di-button di-darkmode-toggle',
            child: this._toggleIcon,
            y_align: Clutter.ActorAlign.CENTER,
            can_focus: true,
        });
        this._toggle.connect('clicked', () => this._api?.toggleWindow());
        this._row.add_child(this._toggle);

        /* Options row: "always" for the application, then the two modes. */
        this._options = new St.BoxLayout({
            style_class: 'di-presets di-darkmode-options',
            x_expand: true,
        });
        this.actor.add_child(this._options);

        this._always = this._chip('', () => this._api?.toggleApp());
        this._options.add_child(this._always);

        this._options.add_child(new St.Widget({x_expand: true}));

        this._modeButtons = {
            smart: this._chip('Intelligent', () => this._api?.setMode('smart')),
            invert: this._chip('Inversion', () => this._api?.setMode('invert')),
        };
        this._options.add_child(this._modeButtons.smart);
        this._options.add_child(this._modeButtons.invert);

        this._empty = new St.Label({
            style_class: 'di-empty',
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._empty.clutter_text.line_wrap = true;
        this.actor.add_child(this._empty);

        this._refresh();
    }

    _chip(label, onClick) {
        const chip = new St.Button({
            style_class: 'di-preset',
            label,
            toggle_mode: false,
            can_focus: true,
        });
        /* A long application name must not push the mode chips out of the
         * island: the label may be cut, the island's width may not. */
        const text = chip.get_child()?.clutter_text;
        if (text)
            text.ellipsize = 3; /* Pango END */
        chip.connect('clicked', onClick);
        return chip;
    }

    /* The pane is on screen. */
    start() {
        this._live = true;
        this._connect();
        this._refresh();
    }

    /* The pane left the screen (other pane, island closed). */
    stop() {
        this._live = false;
        this._cancelRetry();
        this._disconnect();
    }

    _lookup() {
        const ext = Main.extensionManager.lookup(SMART_DARK_UUID);
        const api = ext?.stateObj;
        return api && typeof api.getState === 'function' && api._settings ? api : null;
    }

    _connect() {
        const api = this._lookup();
        if (api !== this._api) {
            this._disconnect();
            this._api = api;
            this._unsubscribe = api?.subscribe(() => this._refresh()) ?? null;
        }

        this._cancelRetry();
        if (!this._api) {
            this._retryTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RETRY_MS, () => {
                this._retryTimer = 0;
                this._connect();
                this._refresh();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _disconnect() {
        this._unsubscribe?.();
        this._unsubscribe = null;
        this._api = null;
    }

    _cancelRetry() {
        if (this._retryTimer) {
            GLib.Source.remove(this._retryTimer);
            this._retryTimer = 0;
        }
    }

    _refresh() {
        if (!this.actor)
            return;

        /* Smart Dark disabled since we subscribed: its object stays but is
         * hollow, and a later enable() starts it with no subscribers. Let go
         * and keep looking, so the pane comes back by itself. */
        if (this._api && !this._api._settings) {
            this._disconnect();
            if (this._live)
                this._connect();
        }

        const state = this._api?.getState() ?? null;
        const wasEmpty = this._empty.visible;

        if (!this._api || !state) {
            this._row.visible = false;
            this._options.visible = false;
            this._empty.visible = true;
            this._empty.text = this._api
                ? 'Aucune fenêtre à assombrir'
                : 'Extension Smart Dark non activée';
        } else {
            this._row.visible = true;
            this._options.visible = true;
            this._empty.visible = false;

            const icon = state.app?.get_icon();
            /* Not both: setting icon_name, even to null, replaces the gicon. */
            if (icon)
                this._appIcon.gicon = icon;
            else
                this._appIcon.icon_name = 'application-x-executable-symbolic';
            this._title.text = state.title || state.appName;
            this._subtitle.text = state.on ? 'Mode sombre activé' : 'Affichage normal';

            setNeon(this._toggleIcon, state.on ? 'moon' : 'sun');
            if (state.on)
                this._toggle.add_style_class_name('di-button-accent');
            else
                this._toggle.remove_style_class_name('di-button-accent');

            this._always.label = `Toujours pour ${state.appName}`;
            this._always.checked = state.always;
            for (const [mode, chip] of Object.entries(this._modeButtons))
                chip.checked = state.mode === mode;
        }

        if (wasEmpty !== this._empty.visible)
            this._onHeightChange?.();
    }

    destroy() {
        this.stop();
        this.actor?.destroy();
        this.actor = null;
    }
}
