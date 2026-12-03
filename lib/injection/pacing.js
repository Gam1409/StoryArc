/**
 * @file Phase calculation and pacing directives
 * @module injection/pacing
 */

import { chat } from '/script.js';
import { ARC_PHASES, PHASE_ORDER, PACING_DIRECTIVES } from '../core/constants.js';
import { arcMessageStart, arcTier, currentMilestone, isBeatOpen } from '../core/settings.js';

/**
 * Calculate the current phase of an arc.
 *
 * The phase is the one the plan gave the beat the arc is working on
 * (plannedPhase). An episode is also held back by its message count: both
 * must have reached a phase (the minimum), which is the brake of the pacing
 * clock. An act or saga has no clock and no brake, so the message count does
 * not hold its phase back.
 * @param {object} arc
 * @returns {{ phase: string, label: string, messageCount: number, messageRatio: number }}
 */
export function calculatePhase(arc) {
    const currentMessage = chat?.length || 0;
    // A chat shorter than messageStart (messages deleted after planning) counts
    // as the arc's start; a negative count would match no phase range and fall
    // through to resolution, lifting the message brake.
    const messagesSinceStart = currentMessage - arcMessageStart(arc);
    const messageCount = Math.max(0, messagesSinceStart);
    const messageRatio = arc.estimatedLength > 0
        ? messageCount / arc.estimatedLength
        : 0;

    let phase = plannedPhase(arc);
    if (arcTier(arc) === 'episode') {
        const phaseFromMessages = ratioToPhase(messageRatio);
        const beatIndex = PHASE_ORDER.indexOf(phase);
        const messageIndex = PHASE_ORDER.indexOf(phaseFromMessages);
        phase = PHASE_ORDER[Math.min(beatIndex, messageIndex)];
    }
    const label = ARC_PHASES[phase].label;

    return {
        phase,
        label,
        messageCount,
        messageRatio,
    };
}

/**
 * The phase the plan gave the beat the arc is working on: an episode's
 * active scene beat, an act's or saga's current milestone.
 *
 * Until 2026-12-03 the phase was counted from the share of closed beats.
 * That count disagreed with the plan at several beat counts: with six or
 * seven milestones the arc stayed in setup while its second milestone,
 * planned for development, was current, so that milestone's secret and its
 * gated trigger were never sent (Luther Arkwright chat, replies 35 to 49);
 * with three milestones the arc never reached climax while one was open.
 * The planner writes a secret's revealPhase in the same words as the
 * beats' phases, so the beat's own phase is the one that fits.
 *
 * The phase never goes backwards: a closed beat's phase counts too, so a
 * later beat planned for an earlier phase does not hide what was shown. A
 * skipped milestone counts like a completed one: the story moved past it.
 * With every non-optional beat closed the arc is in resolution.
 * @param {object} arc
 * @returns {string} A phase name
 */
function plannedPhase(arc) {
    const beats = arc.beats || [];
    const nonOptionalBeats = selectNonOptionalBeats(beats);
    const isEveryRequiredBeatClosed = nonOptionalBeats.length > 0 && !nonOptionalBeats.some(isBeatOpen);
    if (isEveryRequiredBeatClosed) return 'resolution';

    const reachedBeats = beats.filter(beat => !isBeatOpen(beat));
    const currentBeat = arcTier(arc) === 'episode'
        ? beats.find(beat => beat.status === 'active')
        : currentMilestone(arc);
    if (currentBeat) reachedBeats.push(currentBeat);

    let phaseIndex = 0;
    for (const beat of reachedBeats) {
        phaseIndex = Math.max(phaseIndex, plannedPhaseIndex(beat));
    }
    return PHASE_ORDER[phaseIndex];
}

/**
 * Where a beat's phase stands in PHASE_ORDER. A beat without a known phase
 * counts as development, the phase validation gives such a beat
 * (validateArcPlan); only a hand-edited arc can hold one.
 * @param {object} beat
 * @returns {number}
 */
function plannedPhaseIndex(beat) {
    const index = PHASE_ORDER.indexOf(beat.phase);
    return index >= 0 ? index : PHASE_ORDER.indexOf('development');
}

/**
 * The beats an arc must fulfill to complete: every beat not marked optional.
 * Phase, progress and arc completion all count these.
 * @param {object[]} beats
 * @returns {object[]}
 */
export function selectNonOptionalBeats(beats) {
    return beats.filter(beat => !beat.optional);
}

/**
 * Convert a ratio (0-1) to a phase name
 * @param {number} ratio
 * @returns {string}
 */
function ratioToPhase(ratio) {
    for (const name of PHASE_ORDER) {
        const { min, max } = ARC_PHASES[name];
        if (ratio >= min && ratio < max) return name;
    }
    return 'resolution';
}

/**
 * Secret gating: a secret is shown once the arc's phase has reached its
 * revealPhase. Shared by every section that lists secrets.
 * @param {string} revealPhase - 'any' or a phase name
 * @param {string} currentPhase
 * @returns {boolean}
 */
export function shouldShowSecret(revealPhase, currentPhase) {
    if (revealPhase === 'any') return true;
    return PHASE_ORDER.indexOf(currentPhase) >= PHASE_ORDER.indexOf(revealPhase);
}

/**
 * Get the pacing directive text for a phase
 * @param {string} phase
 * @returns {string}
 */
export function getPacingDirective(phase) {
    return PACING_DIRECTIVES[phase] || PACING_DIRECTIVES.development;
}

/**
 * The arc-relative message number at which the current phase gives way to the
 * next one. Depends only on the phase and the arc's fixed metadata, never on
 * the current chat length — that is what makes it safe to put in the prompt.
 * Returns 0 when the boundary cannot be computed — arcs planned before
 * estimatedLength existed have no message-based pacing at all.
 * @param {object} arc
 * @param {string} currentPhase
 * @returns {number}
 */
export function phaseBoundaryMessage(arc, currentPhase) {
    const phaseConfig = ARC_PHASES[currentPhase];
    if (!phaseConfig || !(arc.estimatedLength > 0)) return 0;
    return Math.floor(phaseConfig.max * arc.estimatedLength);
}

/**
 * Calculate how many messages remain before the next phase transition.
 * Returns 0 when the boundary cannot be computed — arcs planned before
 * estimatedLength existed have no message-based pacing at all.
 * @param {object} arc
 * @param {string} currentPhase
 * @returns {number}
 */
export function messagesUntilNextPhase(arc, currentPhase) {
    // Guard on the inputs, not on the boundary: a legitimately computed
    // boundary of 0 (tiny estimatedLength) is not the same as "cannot compute".
    if (!ARC_PHASES[currentPhase] || !(arc.estimatedLength > 0)) return 0;
    const targetMessage = phaseBoundaryMessage(arc, currentPhase) + arcMessageStart(arc);
    const currentMessage = chat?.length || 0;
    return Math.max(0, targetMessage - currentMessage);
}
