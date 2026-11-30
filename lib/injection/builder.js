/**
 * @file Build prompt injection text from active arcs
 * @module injection/builder
 */

import { calculatePhase, getPacingDirective, phaseBoundaryMessage, shouldShowSecret } from './pacing.js';
import { selectPacingClock } from './clock.js';
import { arcTier, arcWorldFacts, beatRecognitionPath, currentMilestone, getChatSettings, isKnowledgeTrackerEnabled, secretHolders } from '../core/settings.js';
import { INJECTION_HEADER, TIER_TABLE } from '../core/constants.js';
import { estimateTokens } from '../context/chat-history.js';

/**
 * Build the complete prompt injection text from all active arcs.
 * @param {object[]} arcs - Active arcs
 * @returns {string}
 */
export function buildInjection(arcs) {
    if (!arcs.length) return '';

    const settings = getChatSettings();

    const sections = [`${INJECTION_HEADER}\n`];
    const ordered = [...arcs].sort((firstArc, secondArc) => sectionRank(firstArc) - sectionRank(secondArc));
    for (const arc of ordered) {
        const section = buildArcSection(arc);
        sections.push(section);
    }

    let body = sections.join('\n');

    const budget = settings.injectionBudget || 3000;
    const bodyTokens = estimateTokens(body);
    if (bodyTokens > budget) {
        body = trimToBudget(body, budget);
    }

    return body + '\n[END STORY ARC]';
}

/**
 * Section order: spotlight first so its list items are the last the budget
 * trim drops, then normal episodes, then everything else — storage order
 * within each group.
 * @param {object} arc
 * @returns {number}
 */
function sectionRank(arc) {
    if (arc.focus === 'spotlight') return 0;
    if (arc.focus === 'normal' && arcTier(arc) === 'episode') return 1;
    return 2;
}

/**
 * Pick the section for one arc by tier and focus. Focus decides prominence,
 * tier decides shape (ADR-0001).
 * @param {object} arc
 * @returns {string}
 */
function buildArcSection(arc) {
    const tier = arcTier(arc);
    if (arc.focus === 'paused') return buildPausedSection(arc);
    if (arc.focus === 'background') return buildBackgroundSection(arc);
    if (arc.focus === 'spotlight') return buildSpotlightSection(arc);
    if (tier === 'episode') return buildEpisodeSection(arc);
    return buildMilestoneSection(arc, STANDING_PRESSURE, { withLists: true });
}

/**
 * Injection section for a paused arc, any tier
 *
 * One line: the model is told the arc exists and is not being pursued. No
 * beats, no pressures — the arc is set aside for a tangent (GLOSSARY.md,
 * "Paused").
 *
 * @param {object} arc - An active, paused arc
 * @returns {string}
 */
function buildPausedSection(arc) {
    const summary = arc.premise || arc.title;
    return `=== PAUSED: "${arc.title}" ===\n${summary} — pending, not being pursued right now.\n`;
}

/**
 * Injection section for an act or saga in background focus
 *
 * Title and one sentence. The arc goes on off-screen: no premise, no
 * pressures, because a normal saga's standing pressures coloured every scene
 * with its thread (test chat, 2026-10-25). Its beats stay in the beat
 * check, so a milestone still completes when the user plays the thread
 * (GLOSSARY.md, "Background"). Episodes have no background focus (ADR-0001
 * amendment).
 *
 * @param {object} arc - An active act or saga in background focus
 * @returns {string}
 */
function buildBackgroundSection(arc) {
    return `=== BACKGROUND: "${arc.title}" ===\nRuns off-screen. Leave it out of scenes — no hints, sounds or clues — unless the user's character goes to it or brings it up.\n`;
}

/** Pressure block in spotlight: the world moves, no destination named. */
const ESCALATING_PRESSURE = {
    header: 'BRING TO A HEAD:',
    trailer: 'Let this pressure intensify over the coming scenes, and let the world act on its own interests.',
};

/**
 * Injection section for a spotlit arc
 *
 * An episode in spotlight is the full episode section (it differs only by
 * being the pacing clock). An act or saga in spotlight is the milestone
 * section with its current milestone's pressure moved under BRING TO A HEAD,
 * one sentence asking it to intensify, and its secrets, triggers and
 * foreshadowing, which normal focus leaves out. No milestone is ever named as a target:
 * a named goal gets resolved in two messages (ADR-0002). If live play finds
 * this too soft, the next step is a tempo phrase, not a target.
 *
 * @param {object} arc - An active, spotlit arc
 * @returns {string}
 */
function buildSpotlightSection(arc) {
    if (arcTier(arc) === 'episode') return buildEpisodeSection(arc);
    return buildMilestoneSection(arc, ESCALATING_PRESSURE, { withLists: true });
}

/**
 * Injection section for an episode in normal focus
 *
 * The full section: premise, world facts, the active beat's pressure, pacing
 * rules, then the long lists. Tone, directives and anti-patterns are not
 * sent: a plan states the situation, never how to narrate (ADR-0009). The
 * header word stays from the pre-tier foreground section.
 *
 * @param {object} arc - An active episode
 * @returns {string}
 */
function buildEpisodeSection(arc) {
    const { phase, label } = calculatePhase(arc);
    const pacing = getPacingDirective(phase);

    const lines = [];
    lines.push(`=== FOREGROUNDED: "${arc.title}" ===`);
    lines.push(`[Phase: ${label} | Pacing: Do not rush]\n`);

    if (arc.premise) {
        lines.push(`PREMISE: ${arc.premise}\n`);
    }
    pushWorldFacts(lines, arcWorldFacts(arc));

    // Only the active beat is shown, and only as a pressure — a force acting
    // on the scene, never a destination. Listing pending beats turned the plan
    // into a visible task list and the model raced through it.
    const activeBeat = arc.beats.find(candidate => candidate.status === 'active');
    if (activeBeat) {
        // Arcs planned before the pressure field existed only have intentions.
        const pressureText = activeBeat.pressure || activeBeat.intention;
        lines.push('CURRENT PRESSURE:');
        lines.push(pressureText);
        lines.push('');
    } else {
        // Linger: the gap between a completed beat and the next user message.
        lines.push('CURRENT FOCUS:');
        lines.push('Develop the consequences of recent events. Let characters breathe and react. Do not introduce new major developments this scene.');
        lines.push('');
    }

    // Guardrail sections come before the long content lists: when the budget
    // trim drops trailing lines, foreshadowing items die first and the pacing
    // rules never do.
    lines.push('PACING RULES:');
    lines.push(`- You are in ${label.toUpperCase()} phase. ${pacing}`);
    if (phase !== 'climax' && phase !== 'resolution') {
        lines.push('- If tempted to resolve something — add a complication instead.');
    }
    lines.push('');

    pushPlanLists(lines, arc, phase);

    return lines.join('\n');
}

/**
 * Append the world facts block: what is true in the arc's world, one line
 * each, '' when the arc has none. The header wording is the one tested in the
 * Amy chat (plan 2026-11-09); its lines are never trimmed (TRIMMABLE_LIST_HEADER).
 * @param {string[]} lines - Section lines, appended to in place
 * @param {string[]} worldFacts - The facts to print
 */
function pushWorldFacts(lines, worldFacts) {
    if (!worldFacts.length) return;
    lines.push('WORLD FACTS (true in this story; keep every scene consistent with them):');
    for (const fact of worldFacts) {
        lines.push(`- ${fact}`);
    }
    lines.push('');
}

/**
 * Append the secrets, triggers and foreshadowing blocks the arc still has
 * open: secrets visible in this phase, unfired triggers, unplanted clues. The
 * spotlit act or saga section (buildMilestoneSection) prints the same blocks.
 * @param {string[]} lines - Section lines, appended to in place
 * @param {object} arc
 * @param {string} phase - The arc's current phase, for secret gating
 */
function pushPlanLists(lines, arc, phase) {
    const visibleSecrets = arc.secrets.filter(secret =>
        !secret.disclosed && shouldShowSecret(secret.revealPhase, phase)
    );
    if (visibleSecrets.length) {
        lines.push('SECRETS (guard these carefully — do not reveal directly):');
        // While the knowledge tracker is on, a secret names its holders, so
        // the narrator does not hand it to a character who could not know it.
        const withHolders = isKnowledgeTrackerEnabled();
        for (const secret of visibleSecrets) {
            lines.push(`- ${secret.content}${withHolders ? holderSuffix(secret) : ''}`);
        }
        lines.push('');
    }

    const unfired = arc.triggers.filter(trigger => !trigger.fired && isTriggerShown(arc, trigger, phase));
    if (unfired.length) {
        // A generated trigger action once restated a secret it should only
        // react to, and the model narrated it as a confession (Paragon chat,
        // 2026-10-30) — the header says which rule wins.
        lines.push('TRIGGERS (check narrative conditions each message — a trigger changes how characters act, it never discloses a SECRET):');
        for (const trigger of unfired) {
            lines.push(`- IF ${trigger.condition} → ${trigger.action}`);
        }
        lines.push('');
    }

    const unplanted = arc.foreshadowing.filter(foreshadowing => !foreshadowing.planted);
    if (unplanted.length) {
        lines.push('FORESHADOWING TO PLANT:');
        for (const foreshadowing of unplanted) {
            lines.push(`- ${foreshadowing.clue} (foreshadows: ${foreshadowing.target})`);
        }
        lines.push('');
    }
}

/**
 * The " (known only to: …)" ending of a SECRETS line, or '' for a secret
 * without holders (arcs planned before holders existed).
 * @param {object} secret
 * @returns {string}
 */
function holderSuffix(secret) {
    const holders = secretHolders(secret);
    return holders.length ? ` (known only to: ${holders.join(', ')})` : '';
}

/**
 * Whether a trigger may be shown in this phase. A trigger tied to a secret
 * waits for that secret: until the secret is shown or disclosed, the trigger's
 * action would carry the secret past the phase gate (a re-planned act's
 * climax-secret trigger sat in the prompt at escalation, Paragon chat,
 * 2026-10-30). A trigger without a link, or with a link to no known secret,
 * is always shown — bad data never hides a trigger.
 * @param {object} arc
 * @param {object} trigger
 * @param {string} phase - The arc's current phase
 * @returns {boolean}
 */
function isTriggerShown(arc, trigger, phase) {
    const linkedSecret = trigger.secret && (arc.secrets || []).find(secret => secret.id === trigger.secret);
    if (!linkedSecret) return true;
    if (linkedSecret.disclosed) return true;
    return shouldShowSecret(linkedSecret.revealPhase, phase);
}

/**
 * Pressure block in normal focus: weather that colours scenes. The pressure
 * turns into an event only when the user's character goes toward it, the
 * softer sibling of the background rule: with "let them colour scenes" alone,
 * a preset that asks for a complication every turn had a pressure's people
 * barge into whatever moment the user was steering (Paragon, 2026-11-01).
 * One pressure, the current milestone's: the list of every open one had a
 * later milestone press from the first message (Paragon, 2026-11-09, ADR-0010).
 * The line in passing goes only to a character who could know: a pressure
 * about a recovery kept under wraps had a patient just off the roof pad
 * joke about it (Aegis chat, 2026-11-21, message 387).
 */
const STANDING_PRESSURE = {
    header: 'STANDING PRESSURE (the force at work in this stretch of the story — let it colour scenes as a mood, a detail or a line in passing, '
        + 'and give that line only to a character the story has let know about it; '
        + 'it becomes an event — an arrival, an interruption, a new agenda — only when the user\'s character goes toward it or brings it up; '
        + 'do not resolve it; what the story has already established always wins over it):',
    trailer: '',
};

/**
 * Injection section for an act or saga in normal focus
 *
 * Premise, every world fact, and the current milestone's pressure
 * (currentMilestone: the first open one in the planner's order, ADR-0010) as
 * standing weather. Later milestones stay out of the prompt until the story
 * reaches them, but stay in recognition (the beat check, the extraction).
 * Nothing else in normal focus: secrets, triggers and foreshadowing ask for a
 * hint or a check every message, and a background saga carrying them pulled
 * the whole story into its intrigue (test chat, 2026-10-19). No pacing
 * rules, no brake: milestones complete by recognition, so there is nothing
 * to pace toward (design spec §1, ADR-0001).
 *
 * The spotlight section is this section with the pressures block swapped and
 * the lists added (buildSpotlightSection), under the same phase gating as the
 * episode section. The phase feeds secret gating only and is not printed,
 * which keeps the section byte-identical between messages.
 *
 * @param {object} arc - An active act or saga
 * @param {{header: string, trailer: string}} [pressure] - Header line above the
 *   pressure and an optional sentence after it; defaults to standing weather
 * @param {{withLists?: boolean}} [options] - withLists adds secrets, triggers
 *   and foreshadowing (spotlight only)
 * @returns {string}
 */
function buildMilestoneSection(arc, pressure = STANDING_PRESSURE, { withLists = false } = {}) {
    // No fallback: buildArcSection and buildSpotlightSection send only acts and sagas here
    // (arcTier), so a tier missing from TIER_TABLE is a stored-data bug and
    // throws instead of printing a wrong label.
    const label = TIER_TABLE[arc.tier].label.toUpperCase();

    const lines = [];
    lines.push(`=== ${label}: "${arc.title}" ===`);
    if (arc.premise) {
        lines.push(`PREMISE: ${arc.premise}`);
    }
    lines.push('');

    // Every fact, as in an episode: the section carries one pressure since
    // ADR-0010, so the old cut to three is gone (Stefan, 2026-11-09).
    pushWorldFacts(lines, arcWorldFacts(arc));

    // The current milestone only, pressure only — a force at work in the
    // world, not a destination. Never the intention: that is the fulfillment,
    // and under BRING TO A HEAD it would name a target (ADR-0002, #13).
    // Validation rejects pressure-less milestones; one that slipped through
    // prints no block rather than a substitute.
    const current = currentMilestone(arc);
    if (current?.pressure) {
        lines.push(pressure.header);
        lines.push(current.pressure);
        if (pressure.trailer) lines.push(pressure.trailer);
        lines.push('');
    }

    if (!withLists) return lines.join('\n');

    const { phase } = calculatePhase(arc);
    pushPlanLists(lines, arc, phase);

    return lines.join('\n');
}

/**
 * Headers of the long lists the budget trim may shorten (the section
 * builders above). The view of what the narrator gets hides the lists under
 * them until the player reveals the plan.
 */
export const TRIMMABLE_LIST_HEADER = /^(SECRETS \(|TRIGGERS \(|FORESHADOWING TO PLANT:)/;

/**
 * How a BEAT CHECK line of the signal directive starts (buildSignalDirective).
 * It quotes a fulfillment, so the view of what the narrator gets hides it
 * until the player reveals the plan.
 */
export const BEAT_CHECK_LINE_START = 'If the story has already brought this about — "';
/** How a PLANT CHECK line for a clue starts; it quotes the clue, hidden like a BEAT CHECK line. */
export const CLUE_CHECK_LINE_START = 'If the story has already planted this clue — "';
/** How a PLANT CHECK line for a trigger starts; it quotes the trigger's action, hidden like a BEAT CHECK line. */
export const TRIGGER_CHECK_LINE_START = 'If the story has already shown this happen — "';

/**
 * Trim an over-budget injection by dropping whole list items — secrets,
 * triggers and foreshadowing — from the last one backwards, across all
 * sections. Every other line is kept, so the guardrail sections (world
 * facts, pacing rules) survive whatever the order of the arcs, and the
 * spotlit arc's items, ordered first, drop last. A list header goes with its
 * last item. If the body is still over budget with every item gone, it is
 * returned over budget rather than cut into its guardrails.
 * @param {string} body
 * @param {number} budget - Token budget
 * @returns {string}
 */
function trimToBudget(body, budget) {
    const lines = body.split('\n');
    const listItems = [];
    const headerOf = new Map();
    let header = null;
    lines.forEach((line, index) => {
        if (TRIMMABLE_LIST_HEADER.test(line)) {
            header = index;
        } else if (header !== null && line.startsWith('- ')) {
            listItems.push(index);
            headerOf.set(index, header);
        } else {
            header = null;
        }
    });

    const dropped = new Set();
    const assemble = () => {
        const kept = lines.filter((line, index) => !dropped.has(index));
        while (kept.length) {
            const lastLine = kept[kept.length - 1].trim();
            if (lastLine) break;
            kept.pop();
        }
        return kept.join('\n');
    };
    while (listItems.length) {
        const assembledTokens = estimateTokens(assemble());
        if (assembledTokens <= budget) break;
        const item = listItems.pop();
        dropped.add(item);
        const itemHeader = headerOf.get(item);
        if (item === itemHeader + 1) {
            // The header's last item went: drop the header and the blank
            // line that closed its list.
            dropped.add(itemHeader);
            let next = item + 1;
            while (dropped.has(next)) next++;
            if (next < lines.length && !lines[next].trim()) dropped.add(next);
        }
    }

    const trimmed = assemble();
    const trimmedTokens = estimateTokens(trimmed);
    const overBudget = trimmedTokens > budget ? ', still over budget without any list item' : '';
    console.warn(`[Story Arc] Injection over ${budget}-token budget: dropped ${dropped.size} lines${overBudget}`);
    return trimmed;
}

/**
 * Build the in-chat injection: the phase brake plus the signal directive.
 * Injected in-chat near the generation point (not with the plan at IN_PROMPT)
 * because models reliably ignore the marker instruction when it sits thousands
 * of tokens back in the system prompt.
 *
 * Everything here must be byte-identical from message to message within a
 * phase — it sits at the very end of the prompt, where a single changed byte
 * costs the entire cached prefix.
 * @param {object[]} arcs - Active arcs
 * @returns {string} Injection text, or '' when there is nothing to say
 */
export function buildSignalInjection(arcs) {
    if (!arcs.length) return '';
    const pacingBlock = buildPacingBlock(arcs);
    const signalDirective = buildSignalDirective(arcs);
    const nonEmptyParts = [pacingBlock, signalDirective].filter(Boolean);
    return nonEmptyParts.join('\n');
}

/**
 * The phase brake, phrased as a fixed boundary rather than a countdown.
 *
 * This block used to carry "<N> messages into this arc" and "for at least <M>
 * more messages" — both recomputed from chat.length, so both changed every
 * single message and destroyed the provider's prefix cache. The current count
 * now rides on the messages themselves (see injection/stamping.js), and what
 * is left here changes only when the phase does.
 *
 * One line, for the pacing clock only: "arc message N" is the number the
 * stamps carry, and the stamps count one episode (stamping.js). A brake line
 * for any other episode would point at a counter the model never sees.
 * @param {object[]} arcs - Active arcs
 * @returns {string}
 */
function buildPacingBlock(arcs) {
    const arc = selectPacingClock(arcs);
    if (!arc) return '';
    const { phase } = calculatePhase(arc);
    const boundary = phaseBoundaryMessage(arc, phase);
    const line = boundary > 0
        ? `- "${arc.title}": do not advance to the next phase before arc message ${boundary}.`
        : `- "${arc.title}": do not advance to the next phase early.`;
    return ['ARC PACING:', line, ''].join('\n');
}

/**
 * The in-chat signal directive
 *
 * Continuation guard and confidentiality clause on every generation with an
 * active arc, whatever `autoTrack` says. `autoTrack` switches automatic
 * recognition only; by beatRecognitionPath:
 *
 * - 'off': no BEAT CHECK and no PLANT CHECK;
 * - 'extraction' (knowledge tracker on): the PLANT CHECK only. Beats are
 *   recognised by the knowledge extraction, so the narrator never sees a
 *   fulfillment;
 * - 'marker' (knowledge tracker off): the BEAT CHECK and the PLANT CHECK.
 *
 * The BEAT CHECK has one recognition line per active beat of every arc that
 * is not paused: every open milestone of an act or saga, not only the
 * current one, so a story that fulfils a later one is recognised (ADR-0010). A paused arc's beats are not checked (GLOSSARY.md,
 * "Paused"). The PLANT CHECK has one line per unplanted clue and unfired
 * trigger of every arc whose section shows them. Secrets get no line: it
 * would have to state the secret right before the reply is written.
 *
 * Both switches are settings, not per-message values, so the block stays
 * byte-identical from message to message within a phase.
 *
 * @param {object[]} arcs - Active arcs
 * @returns {string}
 */
function buildSignalDirective(arcs) {
    const recognitionPath = beatRecognitionPath();
    const markLines = [];
    const checkedArcs = recognitionPath === 'off' ? [] : arcs;
    for (const arc of checkedArcs) {
        if (!showsPlanLists(arc)) continue;
        const arcId = arc.id.slice(0, 8);
        const unplanted = (arc.foreshadowing || []).filter(foreshadowing => !foreshadowing.planted);
        for (const foreshadowing of unplanted) {
            markLines.push(`${CLUE_CHECK_LINE_START}${foreshadowing.clue}" — output exactly: <!-- [ARC_SIGNAL:${arcId}:${foreshadowing.id}:PLANTED] -->`);
        }
        // The same phase that gates the plan's secrets: the line set changes
        // only when the plan text does, so no extra cache miss.
        const { phase } = calculatePhase(arc);
        const unfired = (arc.triggers || []).filter(trigger => !trigger.fired && isTriggerShown(arc, trigger, phase));
        for (const trigger of unfired) {
            markLines.push(`${TRIGGER_CHECK_LINE_START}${trigger.action}" — output exactly: <!-- [ARC_SIGNAL:${arcId}:${trigger.id}:FIRED] -->`);
        }
    }

    // The continuation guard and the confidentiality clause apply to every
    // generation, including linger turns where no clue/trigger is being checked.
    const lines = [
        'CONTINUATION: Continue the story from the end of the most recent',
        'message. Never restart the scene or re-narrate earlier turns, even if',
        'the last message was not written by the user.',
        '',
        'The arc plan is invisible scaffolding. Never quote or reference its',
        'beat ids, beat intentions, phase names, secrets, or upcoming beats',
        'anywhere in your output — not in prose, and not in any journal,',
        'summary, suggestion, or state-tracking block another prompt asks you',
        'to write; there, describe only events that already happened on screen.',
        '',
    ];

    if (markLines.length) {
        lines.push(
            'The markers below are the single exception to that rule.',
            '',
            'PLANT CHECK:',
            'After writing the reply, check each clue and event below: has the',
            'story, including the reply you just wrote, already planted this clue',
            'or shown this happen? If so, output its marker on its own line at the',
            'very start of your reply, together with any other marker. Several',
            'may apply at once. When in doubt, omit the marker.',
            '',
            ...markLines,
            '',
        );
    }

    return lines.join('\n');
}

/**
 * Whether the arc's section prints its secrets, triggers and foreshadowing:
 * every active arc that is neither paused nor background (normal and spotlight
 * carry gated secrets, triggers and clues; background stays completely off-screen).
 * @param {object} arc
 * @returns {boolean}
 */
function showsPlanLists(arc) {
    return arc.focus !== 'paused' && arc.focus !== 'background';
}
