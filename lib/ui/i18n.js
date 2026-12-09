/** SillyTavern's manifest loader supplies our namespaced UI translations. */
import { translate } from '/scripts/i18n.js';

function key(text) {
    return `storyArc.${text.replace(/\s+/g, ' ')}`;
}

export function uiLabel(text) {
    return translate(text, key(text));
}

/**
 * For static text and quoted attributes in HTML. Preserve the existing
 * English markup (including entities), but treat translations as plain text.
 */
export function htmlLabel(text, fallback = text) {
    const translated = uiLabel(text);
    return translated === text ? fallback : escapeLabel(translated);
}

function escapeLabel(text) {
    const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return text.replace(/[&<>"']/g, char => entities[char]);
}

/** Interpolate positional values after translation, never into its key. */
export function uiFormat(strings, ...values) {
    const text = strings.reduce((result, part, index) => result + part
        + (index < values.length ? '${' + index + '}' : ''), '');
    return uiLabel(text).replace(/\$\{(\d+)\}/g, (original, index) =>
        Number(index) < values.length ? String(values[index]) : original);
}
