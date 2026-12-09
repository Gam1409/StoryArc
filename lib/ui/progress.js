/**
 * @file Progress display for the settings drawer and the wand popup
 * @module ui/progress
 *
 * One row per active arc in the Arc Manager's grammar: title, tier, phase
 * and a focus other than normal in text; the beat strip as squares by shape
 * (buildBeatStrip from beat-strip.js, read-only); the message gap to the next
 * phase while it holds the phase back; and the stall or overrule warning as
 * a sentence with its fixes, Re-plan and (for a stall) Ignore. Also holds
 * the stall rule (isStalled, isStallNudgeShown); its count start and the
 * ignore live in injection/clock.js.
 */

import { htmlLabel } from './i18n.js';
import { chat } from '/script.js';
import { escapeHtml } from '/scripts/utils.js';
import { getActiveArcs } from '../planning/storage.js';
import { calculatePhase, messagesUntilNextPhase, selectNonOptionalBeats } from '../injection/pacing.js';
import { arcTier, isEnabled } from '../core/settings.js';
import { TIER_TABLE } from '../core/constants.js';
import { stallCountStart } from '../injection/clock.js';
import { buildBeatStrip } from './beat-strip.js';

/**
 * Re-render the progress display in the settings drawer.
 * Safe to call at any time — no-ops if container is absent.
 */
export function updateProgress() {
    const $container = $('#story-arc-progress-container');
    if (!$container.length) return;

    try {
        const arcs = getActiveArcs();
        const progressHtml = renderProgressDisplay(arcs);
        $container.html(progressHtml);
        pruneReplanNotices(arcs);
    } catch (err) {
        // A broken stored arc: say so where the rows would be, details to the console
        console.error('[Story Arc] Failed to update progress display:', err);
        $container.html('<p class="story-arc-progress-error" role="alert"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i> '
            + 'The arcs could not be shown. Open the Arc Manager to check them; the browser console has the details.</p>');
    }
}

/** A focus other than normal, as the row names it */
const FOCUS_WORDS = { paused: 'paused', background: 'in the background', spotlight: 'in the spotlight' };

/**
 * Render the progress rows for a list of arcs.
 * @param {object[]} arcs - Active arcs
 * @returns {string} HTML string, empty for no arcs
 */
export function renderProgressDisplay(arcs) {
    if (!arcs || arcs.length === 0) {
        return '';
    }

    const rows = arcs.map(arc => {
        const { phase, label } = calculatePhase(arc);
        const tierLabel = TIER_TABLE[arcTier(arc)].label;
        const focusWord = FOCUS_WORDS[arc.focus] ? ` · ${htmlLabel(FOCUS_WORDS[arc.focus])}` : '';
        const title = escapeHtml(arc.title);

        // An episode's phase is the earlier of its active beat's phase and its
        // message count's, so a full beat strip can still sit in an early phase.
        // Show the message gap only while it is the thing holding the phase
        // back — 0 means the beats are the limit, and resolution has no phase
        // after it. An act or saga has no message brake, so it has no such line.
        const isHeldByMessages = arcTier(arc) === 'episode' && phase !== 'resolution';
        const remaining = isHeldByMessages ? messagesUntilNextPhase(arc, phase) : 0;
        const pacingLine = remaining > 0
            ? `<span class="am-cell-sub">~${remaining} ${remaining === 1 ? 'message' : 'messages'} to the next phase</span>`
            : '';

        // Player-facing only; nothing reaches the prompt. Ready-to-close wins
        // over open rulings and stalls so a finished act or saga always asks
        // whether to re-plan (keeping undisclosed secrets) or close.
        const warning = renderReadyToCloseWarning(arc) || renderRulingWarning(arc) || renderStallWarning(arc);

        return `
        <li class="story-arc-progress-arc">
            <div class="story-arc-progress-head">
                <span class="story-arc-progress-title" title="${title}">${title}</span>
                <span class="story-arc-progress-meta">${htmlLabel(tierLabel)} · ${htmlLabel(label)}${focusWord}</span>
            </div>
            ${buildBeatStrip(arc, [], false)}
            ${pacingLine}
            ${warning}
        </li>`;
    }).join('');

    return `<ul class="am story-arc-progress" aria-label="${htmlLabel("Active arcs")}">${rows}
    </ul>`;
}

/**
 * Alert shown when every non-optional milestone of an act or saga is closed
 * (`arc.readyToClose`): offers Re-plan first (preserving any undisclosed
 * secrets) and Close arc second, so acts and sagas never vanish silently.
 * @param {object} arc
 * @returns {string} HTML string
 */
function renderReadyToCloseWarning(arc) {
    if (!arc.readyToClose) return '';
    const undisclosed = (arc.secrets || []).filter(secret => !secret.disclosed).length;
    const secretNote = undisclosed > 0
        ? ` ${undisclosed} ${undisclosed === 1 ? 'secret is' : 'secrets are'} still undisclosed.`
        : '';
    const title = escapeHtml(arc.title);
    return `<div class="am-alert" role="group" aria-label="Ready to close ${title}">
                <i class="fa-solid fa-flag-checkered" aria-hidden="true"></i>
                <p>${htmlLabel("All milestones reached.")}${secretNote}</p>
                <div class="am-alert-actions">
                    <button type="button" class="menu_button story-arc-stall-btn" data-arc-id="${escapeHtml(arc.id)}" title="${htmlLabel("Re-plan to continue this arc and keep its undisclosed secrets")}"><i class="fa-solid fa-route" aria-hidden="true"></i> ${htmlLabel("Re-plan")}</button>
                    <button type="button" class="menu_button story-arc-close-arc-btn" data-arc-id="${escapeHtml(arc.id)}" title="${htmlLabel("Mark this arc completed and remove it from the prompt")}"><i class="fa-solid fa-check" aria-hidden="true"></i> ${htmlLabel("Close arc")}</button>
                </div>
            </div>`;
}

/**
 * Find the newest open ruling (without answeredAt) and the total open count.
 * Of two rulings from the same message, the one stored last wins.
 * @param {object} arc
 * @returns {{ newest: object, count: number }|null}
 */
function findNewestOpenRuling(arc) {
    const openRulings = (arc.rulings || []).filter(ruling => ruling.answeredAt === undefined);
    if (openRulings.length === 0) return null;

    let newest = openRulings[0];
    for (const ruling of openRulings) {
        if (ruling.at >= newest.at) newest = ruling;
    }
    return { newest, count: openRulings.length };
}

/**
 * The warning of an arc's open rulings (those without answeredAt): the
 * newest one quoted, the option a bare pick picked, "and N earlier" when
 * there are more, and Re-plan. Only the player's own words, the narrator's
 * out-of-character option and the count reach the row, never plan text;
 * nothing of it reaches the prompt. Empty without an open ruling.
 * @param {object} arc
 * @returns {string} HTML string
 */
function renderRulingWarning(arc) {
    const open = findNewestOpenRuling(arc);
    if (!open) return '';

    const newestRuling = open.newest;
    const earlierCount = open.count - 1;
    const earlierNote = earlierCount > 0 ? `, and ${earlierCount} earlier` : '';
    // A bare pick ("Option one") means nothing alone: the option it picked
    // follows, the narrator's out-of-character words the player has read.
    const choseNote = newestRuling.chose ? `, picking <q>${escapeHtml(newestRuling.chose)}</q>` : '';

    return buildWarning(arc, 'fa-gavel',
        `You overruled the plan: <q>${escapeHtml(newestRuling.text)}</q>${choseNote}${earlierNote}.`,
        'Re-plan the rest of this arc; the re-plan follows your rulings as binding', false);
}

/**
 * The stall warning while the player sees it (isStallNudgeShown): how long
 * no beat landed against how often one is due, Re-plan and Ignore. An arc
 * without a usable length or non-optional beat gets no "due every" part.
 * @param {object} arc
 * @returns {string} HTML string, empty while the arc is not stalled or the stall is ignored
 */
function renderStallWarning(arc) {
    if (!isStallNudgeShown(arc, chat.length)) return '';

    const beatWord = arcTier(arc) === 'episode' ? 'scene beat' : 'milestone';
    const nonOptionalCount = selectNonOptionalBeats(arc.beats).length;
    const messagesSince = Math.max(0, chat.length - 1 - stallCountStart(arc));
    const perBeat = nonOptionalCount > 0 ? Math.round(arc.estimatedLength / nonOptionalCount) : 0;
    const rhythm = Number.isFinite(perBeat) && perBeat > 0 ? ` — about one is due every ${perBeat}` : '';
    return buildWarning(arc, 'fa-triangle-exclamation',
        `No ${beatWord} in ${messagesSince} messages${rhythm}.`,
        'Re-plan the rest of this arc from where the story is now', true);
}

/**
 * A warning in the Arc Manager's form: icon, one sentence, the fixes.
 * @param {object} arc
 * @param {string} icon - Font Awesome icon class
 * @param {string} sentenceHtml - The sentence, escaped
 * @param {string} fixTitle - The Re-plan button's tooltip
 * @param {boolean} canIgnore - A stall can be ignored until the next beat; a ruling cannot
 * @returns {string} HTML string
 */
function buildWarning(arc, icon, sentenceHtml, fixTitle, canIgnore) {
    const beatWord = arcTier(arc) === 'episode' ? 'scene beat' : 'milestone';
    const ignoreButton = canIgnore
        ? `<button type="button" class="menu_button story-arc-ignore-stall-btn" data-arc-id="${escapeHtml(arc.id)}" title="Hide this warning until the next ${beatWord} lands or the arc is re-planned">${htmlLabel("Ignore")}</button>`
        : '';
    return `<div class="am-alert" role="group" aria-label="Warning for ${escapeHtml(arc.title)}">
                <i class="fa-solid ${icon}" aria-hidden="true"></i>
                <p>${sentenceHtml}</p>
                <div class="am-alert-actions">
                    <button type="button" class="menu_button story-arc-stall-btn" data-arc-id="${escapeHtml(arc.id)}" title="${fixTitle}"><i class="fa-solid fa-route" aria-hidden="true"></i> ${htmlLabel("Re-plan")}</button>
                    ${ignoreButton}
                </div>
            </div>`;
}

/**
 * Stall rule (spec §4, #33): an arc of any tier has gone more than three
 * times its expected per-beat length without a fulfillment. The per-beat
 * length is its estimated length divided by its non-optional beats (an
 * act's or saga's milestones). Never while paused, and never in background
 * focus: no fulfillment is expected of an arc kept off-screen, though its
 * clock still runs. An arc without non-optional beats or an estimated
 * length never stalls.
 *
 * The count starts at stallCountStart: the latest of messageStart,
 * lastFulfilledAt, replannedAt, reactivatedAt and spotlitAt (the chat length
 * when the arc last went into the spotlight, spotlightArc). lastFulfilledAt is the chat index of the last fulfilling
 * message (set to messageStart at planning); migrated arcs may carry 0 or
 * nothing there, so the count then starts at messageStart. replannedAt is
 * the chat length when the last re-plan was applied (applyReplan), absent
 * on arcs never re-planned; a rollback cannot move it. reactivatedAt is
 * the chat length when a past arc was reactivated (reactivateArc in
 * injection/clock.js), absent on arcs never reactivated. A chat shorter than
 * the stamp counts negative, so nothing lights until it grows past it.
 * @param {object} arc
 * @param {number} chatLength - Current chat length
 * @returns {boolean}
 */
export function isStalled(arc, chatLength) {
    if (arc.focus === 'paused' || arc.focus === 'background') return false;

    const nonOptionalCount = selectNonOptionalBeats(arc.beats).length;
    if (nonOptionalCount === 0 || !arc.estimatedLength) return false;

    const allowance = 3 * arc.estimatedLength / nonOptionalCount;
    const messagesSinceFulfillment = chatLength - stallCountStart(arc);
    return messagesSinceFulfillment > allowance;
}

/**
 * Whether the player sees the arc's stall nudge: the arc is stalled and the
 * player has not ignored this stall (ignoreStall). An ignored stall is the
 * one counted from the start stored at the ignore; the next beat landing, a
 * re-plan or a reactivation moves the count's start, so a stall after it
 * shows again.
 * @param {object} arc
 * @param {number} chatLength - Current chat length
 * @returns {boolean}
 */
export function isStallNudgeShown(arc, chatLength) {
    if (!isStalled(arc, chatLength)) return false;
    return arc.stallIgnoredFrom !== stallCountStart(arc);
}

// ─── Re-plan notices (persistent toasts) ───

/** Open re-plan toasts by arc id: cleared on chat change or resolution. */
const replanToasts = new Map();

/** Notice keys already shown in this chat session, by arc id (resets on chat change or rollback). */
const notifiedNoticeKeys = new Map();

/** Clickable button rendered inside the persistent re-plan toast (toastr needs escapeHtml: false). */
const REPLAN_BUTTON_HTML = '<br><button type="button" class="menu_button" style="margin-top: 8px;"><i class="fa-solid fa-route" aria-hidden="true"></i> Open Re-plan</button>';

/**
 * Decide whether an active arc should raise a persistent "needs re-planning"
 * notice, matching the progress card's priority order: readyToClose, then open
 * rulings, then an unignored stall. Returns a stable deduplication key so each
 * state notifies at most once until the arc's state genuinely changes.
 * @param {object} arc
 * @param {number} chatLength
 * @returns {{ key: string, reason: 'readyToClose'|'ruling'|'stall', html: string }|null}
 */
export function buildReplanNotice(arc, chatLength) {
    if (!arc || arc.status !== 'active') return null;

    const title = escapeHtml(arc.title || 'Untitled arc');

    if (arc.readyToClose) {
        const undisclosed = (arc.secrets || []).filter(secret => !secret.disclosed).length;
        const secretNote = undisclosed > 0
            ? ` (${undisclosed} undisclosed ${undisclosed === 1 ? 'secret' : 'secrets'})`
            : '';
        return {
            key: `readyToClose:${arc.lastFulfilledAt ?? ''}`,
            reason: 'readyToClose',
            html: `\u201c${title}\u201d reached all milestones${secretNote}.${REPLAN_BUTTON_HTML}`,
        };
    }

    const openRuling = findNewestOpenRuling(arc);
    if (openRuling) {
        const rulingStamp = openRuling.newest.id ?? openRuling.newest.at ?? '';
        return {
            key: `ruling:${rulingStamp}:${openRuling.count}`,
            reason: 'ruling',
            html: `\u201c${title}\u201d needs re-planning (you overruled the plan).${REPLAN_BUTTON_HTML}`,
        };
    }

    if (isStallNudgeShown(arc, chatLength)) {
        const countStart = stallCountStart(arc);
        const messagesSince = Math.max(0, chatLength - 1 - countStart);
        const beatWord = arcTier(arc) === 'episode' ? 'scene beat' : 'milestone';
        const messageWord = messagesSince === 1 ? 'message' : 'messages';
        return {
            key: `stall:${countStart}`,
            reason: 'stall',
            html: `\u201c${title}\u201d needs re-planning (no ${beatWord} in ${messagesSince} ${messageWord}).${REPLAN_BUTTON_HTML}`,
        };
    }

    return null;
}

/** Clear one open re-plan toast by arc id, if present. */
function clearReplanToast(arcId) {
    const entry = replanToasts.get(arcId);
    if (!entry) return;
    if (typeof toastr !== 'undefined') toastr.clear(entry.toast);
    replanToasts.delete(arcId);
}

/**
 * Close any open re-plan toast whose arc is no longer active or no longer
 * carries the same notice (after re-plan, ignore, close, beat completion, or
 * rollback). Also clears the session memory for arcs that have left the
 * notified state, so a later stall or ruling in the same session notifies again.
 * @param {object[]} [arcs]
 */
export function pruneReplanNotices(arcs = getActiveArcs()) {
    const activeArcs = arcs || [];
    const activeById = new Map(activeArcs.map(arc => [arc.id, arc]));

    for (const [arcId, entry] of [...replanToasts.entries()]) {
        const arc = activeById.get(arcId);
        const current = arc ? buildReplanNotice(arc, chat.length) : null;
        if (!current || current.key !== entry.key) {
            clearReplanToast(arcId);
        }
    }

    for (const arcId of [...notifiedNoticeKeys.keys()]) {
        const arc = activeById.get(arcId);
        const current = arc ? buildReplanNotice(arc, chat.length) : null;
        if (!current) {
            notifiedNoticeKeys.delete(arcId);
        }
    }
}

/**
 * Show persistent toasts (matching showRewriteOffer) for any active arc that
 * needs re-planning and has not already notified for this state in the current
 * chat session, and prune stale ones. Dismissing with `×` keeps it quiet for
 * the rest of the session; reloading reminds again until the player re-plans or
 * clicks Ignore. Clicking the toast or button opens the Re-plan dialog.
 * @param {(arcId: string) => (void|Promise<void>)} onReplan
 */
export function syncReplanNotices(onReplan) {
    const activeArcs = getActiveArcs();
    pruneReplanNotices(activeArcs);
    if (typeof toastr === 'undefined') return;

    for (const arc of activeArcs) {
        const notice = buildReplanNotice(arc, chat.length);
        if (!notice) continue;
        if (notifiedNoticeKeys.get(arc.id) === notice.key) continue;

        notifiedNoticeKeys.set(arc.id, notice.key);
        clearReplanToast(arc.id);

        const arcId = arc.id;
        const toast = toastr.info(notice.html, 'Story Arc', {
            timeOut: 0,
            extendedTimeOut: 0,
            closeButton: true,
            escapeHtml: false,
            onCloseClick: event => {
                event?.stopPropagation?.();
                replanToasts.delete(arcId);
            },
            onclick: event => {
                if (event?.target?.closest?.('.toast-close-button')) return;
                replanToasts.delete(arcId);
                if (!isEnabled()) return;
                if (!getActiveArcs().some(active => active.id === arcId)) return;
                Promise.resolve(onReplan(arcId))
                    .catch(err => console.warn('[Story Arc] Re-plan dialog failed:', err));
            },
        });
        replanToasts.set(arcId, { key: notice.key, toast });
    }
}

/**
 * Close all open re-plan notices and reset per-session deduplication (on chat
 * change or when Story Arc is disabled).
 */
export function closeReplanNotices() {
    notifiedNoticeKeys.clear();
    if (replanToasts.size === 0) return;
    if (typeof toastr !== 'undefined') {
        for (const entry of replanToasts.values()) {
            toastr.clear(entry.toast);
        }
    }
    replanToasts.clear();
}
