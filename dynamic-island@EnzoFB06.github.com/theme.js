/* The island's visual theme, as far as code has to know about it.
 *
 * Most of the look is CSS: each theme scopes its rules under a class on the
 * island's root actors (`di-theme-neon`), so the widgets themselves carry no
 * colour. What the stylesheet cannot reach is listed here -- the rings, which
 * are drawn with Cairo; the capsule's surface, which is set inline because it
 * changes on every frame of a morph; and the pane dots, which are eased.
 *
 * Neon follows the rules the research settled on: one accent (cyan), thin
 * strokes, and a single element glowing strongly at a time. */

const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);

export const THEMES = {
    neon: {
        rootClass: 'di-theme-neon',
        /* Small tracked capitals read as instrument labels; sentence case
         * reads as a form. */
        caps: true,
        captions: {hours: 'HRS', minutes: 'MIN', seconds: 'SEC'},
        ring: {
            running: hex('#00F0FF'),
            idle: hex('#00F0FF'),
            paused: hex('#FFA53D'),
            track: [1, 1, 1, 0.07],
            width: 5,
            glowLayers: 4,
            glowStep: 3,
            core: true,
            head: true,
        },
        gauge: {
            cpu: hex('#00F0FF'),
            ram: hex('#B48CFF'),
            disk: hex('#4ADE80'),
            track: [1, 1, 1, 0.07],
            width: 4,
            glowLayers: 2,
            glowStep: 3,
            core: true,
            head: false,
        },
        accentRunning: '#00F0FF',
        accentPaused: '#FFA53D',
        capsule: {
            base: '0, 0, 0',
            alphaFull: 1,
            alphaCompact: 1,
            edgeFull: 'rgba(0, 240, 255, 0.30)',
            edgeCompact: 'rgba(0, 240, 255, 0.20)',
            edgeWidth: 1,
            tileFull: '#111118',
            tileCompact: '#111118',
            shadow: '0 6px 18px rgba(0, 0, 0, 0.45)',
        },
        dots: {
            active: 'background-color: #00F0FF; box-shadow: 0 0 6px rgba(0, 240, 255, 0.6);',
            idle: 'background-color: rgba(255, 255, 255, 0.22);',
        },
    },
};

let current = 'neon';

export function theme() {
    return THEMES[current];
}

export function themeName() {
    return current;
}

export function caps(text) {
    return theme().caps ? text.toUpperCase() : text;
}

/* Capitals with air between them, for the short captions under a figure.
 * St's letter-spacing is applied after a label has been measured, so a
 * caption sized to its own text came out ellipsised ("C..." for CPU); thin
 * spaces are real characters and are measured with the rest. */
export function tracked(text) {
    return theme().caps ? [...text.toUpperCase()].join('\u2009') : text;
}

/* Put the theme's class on a root actor, removing any other theme's. */
export function applyThemeClass(actor) {
    if (!actor)
        return;
    for (const t of Object.values(THEMES))
        actor.remove_style_class_name(t.rootClass);
    actor.add_style_class_name(theme().rootClass);
}

/* The radius left for the stroke once room is kept for its glow, so the
 * halo stays inside the drawing area instead of being cut at its edge. */
export function ringRadius(size, spec) {
    const glow = spec.glowLayers * spec.glowStep / 2;
    return size / 2 - spec.width / 2 - glow - 1;
}

/* A glowing arc without a blur filter, which Cairo in GJS does not have:
 * wide faint strokes under the arc, from broad and pale to narrow and dense,
 * then the arc itself, then a thin white core that makes it read as lit.
 * Measured at about a millisecond per repaint on the target machine, and the
 * rings repaint once a second at most. */
export function paintGlowArc(cr, {size, fraction, rgb, spec, live = true}) {
    const half = size / 2;
    const radius = ringRadius(size, spec);
    const [r, g, b] = rgb;
    const start = -Math.PI / 2;
    const end = start + fraction * 2 * Math.PI;

    cr.setLineCap(1); /* Cairo.LineCap.ROUND */

    cr.setLineWidth(spec.width);
    cr.setSourceRGBA(...spec.track);
    cr.arc(half, half, radius, 0, 2 * Math.PI);
    cr.stroke();

    if (fraction <= 0.001)
        return;

    for (let i = spec.glowLayers; i >= 1; i--) {
        cr.setLineWidth(spec.width + i * spec.glowStep);
        cr.setSourceRGBA(r, g, b, 0.05 * (spec.glowLayers + 1 - i));
        cr.arc(half, half, radius, start, end);
        cr.stroke();
    }

    cr.setLineWidth(spec.width);
    cr.setSourceRGBA(r, g, b, 1);
    cr.arc(half, half, radius, start, end);
    cr.stroke();

    if (spec.core) {
        cr.setLineWidth(Math.max(1, spec.width * 0.35));
        cr.setSourceRGBA(1, 1, 1, 0.8);
        cr.arc(half, half, radius, start, end);
        cr.stroke();
    }

    /* The tip burns brighter while the session runs: it is the part that
     * moves, so it is where the eye should land. */
    if (spec.head && live) {
        const hx = half + radius * Math.cos(end);
        const hy = half + radius * Math.sin(end);
        const reach = spec.width * 1.5;
        cr.arc(hx, hy, reach, 0, 2 * Math.PI);
        cr.setSourceRGBA(r, g, b, 0.35);
        cr.fill();
        cr.arc(hx, hy, spec.width * 0.6, 0, 2 * Math.PI);
        cr.setSourceRGBA(1, 1, 1, 0.95);
        cr.fill();
    }
}
