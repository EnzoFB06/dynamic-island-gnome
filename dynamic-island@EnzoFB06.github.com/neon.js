/* The island's own icons: Phosphor Bold (MIT, see icons/neon/LICENSE),
 * drawn as coloured lines with a glow; and, in the glass theme, withicons
 * Glass (MIT, see icons/glass/LICENSE) for the icons that name a thing.
 *
 * The files are named *-symbolic.svg on purpose. St recolours a symbolic
 * icon with the CSS `color` of the actor showing it, even when it comes from
 * a file rather than the icon theme, so the colour and the glow (an
 * icon-shadow) live in the stylesheet like everything else, and a button
 * going insensitive can grey its icon out with a rule instead of code. */

import Gio from 'gi://Gio';
import St from 'gi://St';

import {theme} from './theme.js';

const ICONS = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('icons');
const DIR = ICONS.get_child('neon');
const GLASS_DIR = ICONS.get_child('glass');

/* Glass draws in colour only what names a thing -- a device, the alarm, the
 * battery. Actions (play, check, the arrows) stay line glyphs, white on the
 * glass, so the one tinted button is still the one that stands out. These
 * files are deliberately not *-symbolic: St would flatten them to one colour. */
const GLASS = new Set([
    'headphones', 'speaker-hifi', 'bluetooth', 'mouse', 'keyboard',
    'game-controller', 'device-mobile', 'laptop', 'pen-nib', 'alarm',
    'battery-charging', 'battery-full', 'bell-ringing', 'cpu',
]);

/* Every icon currently showing one of ours, so a change of theme can point
 * each at the other set: CSS can recolour an icon but not swap its file. */
const LIVE = new Set();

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
    'moon': 'violet',
    'sun': 'orange',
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

    const glass = theme().icons === 'glass' && GLASS.has(name);
    const file = glass
        ? GLASS_DIR.get_child(`${name}.svg`)
        : DIR.get_child(`${name}-symbolic.svg`);
    icon.gicon = new Gio.FileIcon({file});

    if (!LIVE.has(icon)) {
        LIVE.add(icon);
        icon.connectObject('destroy', () => LIVE.delete(icon), icon);
    }
    icon._diNeonName = name;
}

/* After a change of theme: every live icon, in the new theme's set. */
export function rethemeIcons() {
    for (const icon of [...LIVE])
        setNeon(icon, icon._diNeonName);
}

/* Undo setNeon, for an icon about to show something that is not ours -- an
 * application's own icon on a notification. */
export function clearNeon(icon) {
    for (const tone of TONES)
        icon.remove_style_class_name(`di-neon-${tone}`);
    icon.remove_style_class_name('di-neon');
    LIVE.delete(icon);
    icon.disconnectObject(icon);
    delete icon._diNeonName;
}

export function neonIcon(name, size, params = {}) {
    const icon = new St.Icon({icon_size: size, ...params});
    setNeon(icon, name);
    return icon;
}
