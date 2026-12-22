/* The island's own icons: Phosphor Bold (MIT, see icons/neon/LICENSE),
 * drawn as coloured lines with a glow.
 *
 * The files are named *-symbolic.svg on purpose. St recolours a symbolic
 * icon with the CSS `color` of the actor showing it, even when it comes from
 * a file rather than the icon theme, so the colour and the glow (an
 * icon-shadow) live in the stylesheet like everything else, and a button
 * going insensitive can grey its icon out with a rule instead of code. */

import Gio from 'gi://Gio';
import St from 'gi://St';

const DIR = Gio.File.new_for_uri(import.meta.url)
    .get_parent().get_child('icons').get_child('neon');

/* One tone per meaning, not per icon: everything about sound is blue,
 * everything about time orange, and so on. The capsule and the panes then
 * agree on what a colour says. */
const TONE = {
    'headphones': 'blue',
    'speaker-hifi': 'blue',
    'bluetooth': 'blue',
    'mouse': 'blue',
    'keyboard': 'blue',
    'game-controller': 'blue',
    'device-mobile': 'blue',
    'laptop': 'blue',
    'pen-nib': 'blue',
    'alarm': 'orange',
    'battery-charging': 'green',
    'battery-full': 'green',
    'bell-ringing': 'pink',
    'play': 'cyan',
    'pause': 'cyan',
    'skip-back': 'white',
    'skip-forward': 'white',
    'magnifying-glass': 'cyan',
    'pencil-simple': 'cyan',
    'arrow-counter-clockwise': 'cyan',
    'speaker-slash': 'cyan',
    'check': 'green',
    'x': 'red',
    'cpu': 'violet',
    'arrow-down': 'blue',
    'arrow-up': 'violet',
};

const TONES = [...new Set(Object.values(TONE))];

/* GNOME Bluetooth reports a device by an icon-theme name. These are the ones
 * it uses for what tends to be paired with a laptop; anything else gets the
 * Bluetooth mark itself. */
const DEVICE = [
    [/headphone|headset/, 'headphones'],
    [/speaker/, 'speaker-hifi'],
    [/mouse/, 'mouse'],
    [/keyboard/, 'keyboard'],
    [/gaming|joystick/, 'game-controller'],
    [/phone/, 'device-mobile'],
    [/computer/, 'laptop'],
    [/tablet/, 'pen-nib'],
];

export function deviceIcon(themeName) {
    for (const [pattern, name] of DEVICE) {
        if (pattern.test(themeName ?? ''))
            return name;
    }
    return 'bluetooth';
}

/* Point an existing St.Icon at a neon glyph -- used both at creation and
 * when an icon changes meaning, play turning into pause. */
export function setNeon(icon, name) {
    for (const tone of TONES)
        icon.remove_style_class_name(`di-neon-${tone}`);
    icon.add_style_class_name('di-neon');
    icon.add_style_class_name(`di-neon-${TONE[name] ?? 'white'}`);
    icon.gicon = new Gio.FileIcon({file: DIR.get_child(`${name}-symbolic.svg`)});
}

/* Undo setNeon, for an icon about to show something that is not ours -- an
 * application's own icon on a notification. */
export function clearNeon(icon) {
    for (const tone of TONES)
        icon.remove_style_class_name(`di-neon-${tone}`);
    icon.remove_style_class_name('di-neon');
}

export function neonIcon(name, size, params = {}) {
    const icon = new St.Icon({icon_size: size, ...params});
    setNeon(icon, name);
    return icon;
}
