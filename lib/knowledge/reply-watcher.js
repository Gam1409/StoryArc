/**
 * @file Process A: Per-reply continuity watcher
 * @module knowledge/reply-watcher
 *
 * Small, fast background call after each narrator reply (on the tracker
 * profile). Only includes the tasks that actually apply to this turn:
 * 1. `present` — who is physically present in the reply (creates minimal
 *    character records on first presence so StoryImage never drops a present id)
 * 2. `fulfilled` — open beats/milestones whose change has taken hold (uptake):
 *    two verbatim quotes, the event and a reaction to it in a later message,
 *    checked in code (findUptake); read over the covered messages and the
 *    four story messages before them
 * 3. `revealedSecrets` — undisclosed arc secrets explicitly stated or discovered
 *    on screen, verified via a verbatim quote
 * 4. `plantedClues` — verifies narrator :PLANTED clue claims from this reply (#87)
 * 5. `rewrite` — C4 detection, ONLY when a preceding user message was OOC
 */

import { chat, chat_metadata, saveMetadata } from '/script.js';
import { getStringHash } from '/scripts/utils.js';
import { HOLDER_HOW } from '../core/constants.js';
import {
    arcMessageStart, arcTier, beatHistory, beatRecognitionPath, isBeatOpen, isEnabled,
    isKnowledgeTrackerEnabled, getKnowledgeLedger, trackerConnectionProfile,
} from '../core/settings.js';
import { getActiveArcs } from '../planning/storage.js';
import { callLlm, fillTemplate, loadTemplate } from '../planning/generator.js';
import { parseLlmJson } from '../planning/validation.js';
import { completeBeats, reopenCompletionsAt } from '../planning/beat-completion.js';
import { calculatePhase } from '../injection/pacing.js';
import { isTriggerShown, showsPlanLists } from '../injection/builder.js';
import { flushPendingMarks, queueWatcherMarks } from '../injection/signals.js';
import {
    assignCoveredMessageIds, isMarkedOutOfCharacter, isRejectedMessage,
    messageIdOf, REWRITE_OFFERED_KEY,
} from './message-ids.js';
import {
    ensureCharacterRecord, findCharacterByRef,
    findQuoteInText, migrateKnowledgeLedger, withoutTaggedElements,
} from './ledger-ops.js';

/** Stored on `message.extra` so edit handlers skip no-op edits. */
export const READ_TEXT_HASH_KEY = 'story_arc_read_text_hash';

/** Cap on stored earlier scenes in `sceneHistory`. */
const SCENE_HISTORY_CAP = 20;

/**
 * How many story messages before the covered ones the beat check also reads,
 * so that it can see a change and a later reaction to it (findUptake). Four
 * is the number the replay of 2026-12-03 ran with; a smaller one is untested.
 */
const EARLIER_MESSAGES_FOR_BEATS = 4;

let watcherRunning = false;
let watcherInFlight = null;

/**
 * Whether a per-reply watcher call is currently in flight.
 * @returns {boolean}
 */
export function isWatcherRunning() {
    return watcherRunning;
}

/**
 * @typedef {object} WatchResult
 * @property {boolean} ledgerChanged
 * @property {boolean} beatsChanged
 * @property {{ requestMessageId: string, newVersionMessageId: string }|null} rewriteOffer
 */

const EMPTY_RESULT = { ledgerChanged: false, beatsChanged: false, rewriteOffer: null };

/**
 * Run the per-reply watcher after a narrator reply arrives.
 * @param {number} messageIndex - Index of the reply in ST's `chat`
 * @returns {Promise<WatchResult>}
 */
export async function watchAfterReply(messageIndex) {
    if (!isEnabled()) return { ...EMPTY_RESULT };
    const trackerOn = isKnowledgeTrackerEnabled();
    const beatsOn = beatRecognitionPath() === 'extraction';
    if (!trackerOn && !beatsOn) return { ...EMPTY_RESULT };

    const reply = chat[messageIndex];
    if (!reply || reply.is_user || reply.is_system || isRejectedMessage(reply)) {
        return { ...EMPTY_RESULT };
    }
    if (isMarkedOutOfCharacter(reply.mes)) return { ...EMPTY_RESULT };
    if (watcherRunning) return { ...EMPTY_RESULT };

    return runWatchForMessage(messageIndex, { trackerOn, beatsOn });
}

/**
 * Roll back watcher state (scene, sceneHistory, meetings, lastUpdatedAt,
 * fact holders from removed messages, lastBatchAt) when messages from
 * `firstGoneIndex` on are deleted, swiped, or cut by a branch.
 * Preserves user-entered (`at: null`) facts/holders and character records.
 * @param {number} firstGoneIndex - First message index that is gone (or `chat.length`)
 * @returns {Promise<boolean>} True when the ledger changed
 */
export async function rollBackWatcherFrom(firstGoneIndex) {
    const ledger = chat_metadata.story_arc?.knowledge;
    if (!ledger) return false;

    const indexByMessageId = new Map();
    for (let index = 0; index < Math.min(firstGoneIndex, chat.length); index++) {
        const messageId = messageIdOf(chat[index]);
        if (messageId) indexByMessageId.set(messageId, index);
    }

    /** Return updated index if the message still survives before `firstGoneIndex`, else null. */
    const resolveSurvivingAt = (at, messageId) => {
        if (at === null || at === undefined) return at;
        if (messageId) {
            return indexByMessageId.has(messageId) ? indexByMessageId.get(messageId) : null;
        }
        return at < firstGoneIndex ? at : null;
    };

    let changed = false;

    // 1. Roll back facts' holders and drop facts that lose all holders.
    const nextFacts = [];
    for (const fact of ledger.facts || []) {
        let factChanged = false;
        const keptHolders = [];
        for (const holder of fact.holders || []) {
            if (holder.at === null || holder.at === undefined) {
                keptHolders.push(holder);
                continue;
            }
            const nextAt = resolveSurvivingAt(holder.at, holder.messageId);
            if (nextAt === null) {
                factChanged = true;
                continue;
            }
            if (nextAt !== holder.at) {
                keptHolders.push({ ...holder, at: nextAt });
                factChanged = true;
            } else {
                keptHolders.push(holder);
            }
        }
        if (factChanged) changed = true;
        if (fact.public || keptHolders.length > 0) {
            nextFacts.push(factChanged ? { ...fact, holders: keptHolders } : fact);
        }
    }
    if (nextFacts.length !== (ledger.facts || []).length) changed = true;
    ledger.facts = nextFacts;

    // 2. Roll back non-user character detail/appearance entries and lastSeenAt.
    for (const character of ledger.characters || []) {
        if (character.details && typeof character.details === 'object') {
            for (const kind of Object.keys(character.details)) {
                const history = character.details[kind];
                if (!Array.isArray(history)) continue;
                let detailChanged = false;
                const kept = [];
                for (const entry of history) {
                    if (entry?.by === 'user' || entry?.at === null || entry?.at === undefined) {
                        kept.push(entry);
                        continue;
                    }
                    const nextAt = resolveSurvivingAt(entry.at, entry.messageId);
                    if (nextAt === null) {
                        detailChanged = true;
                        continue;
                    }
                    if (nextAt !== entry.at) {
                        kept.push({ ...entry, at: nextAt });
                        detailChanged = true;
                    } else {
                        kept.push(entry);
                    }
                }
                if (detailChanged) {
                    changed = true;
                    if (kept.length > 0) character.details[kind] = kept;
                    else delete character.details[kind];
                }
            }
        }
        if (typeof character.lastSeenAt === 'number' && character.lastSeenAt >= firstGoneIndex) {
            delete character.lastSeenAt;
            changed = true;
        }
    }

    // 3. Roll back sceneHistory & meetings.
    const filterScenes = (scenes) => {
        const kept = [];
        for (const scene of scenes || []) {
            const nextAt = resolveSurvivingAt(scene.at, scene.messageId);
            if (nextAt === null) {
                changed = true;
                continue;
            }
            if (nextAt !== scene.at) {
                kept.push({ ...scene, at: nextAt });
                changed = true;
            } else {
                kept.push(scene);
            }
        }
        return kept;
    };

    ledger.sceneHistory = filterScenes(ledger.sceneHistory);
    if (Array.isArray(ledger.meetings)) {
        ledger.meetings = filterScenes(ledger.meetings);
    }

    // 3. Roll back current scene & lastUpdatedAt.
    if (ledger.scene && ledger.scene.at !== null) {
        const nextSceneAt = resolveSurvivingAt(ledger.scene.at, ledger.scene.messageId);
        if (nextSceneAt === null) {
            const previous = ledger.sceneHistory.pop() || { at: null, present: [] };
            ledger.scene = previous;
            changed = true;
        } else if (nextSceneAt !== ledger.scene.at) {
            ledger.scene = { ...ledger.scene, at: nextSceneAt };
            changed = true;
        }
    }

    if (ledger.lastUpdatedAt !== null && ledger.lastUpdatedAt !== undefined) {
        const nextUpdatedAt = resolveSurvivingAt(ledger.lastUpdatedAt, ledger.lastUpdatedMessageId);
        if (nextUpdatedAt === null) {
            ledger.lastUpdatedAt = ledger.scene?.at ?? null;
            if (ledger.scene?.messageId) ledger.lastUpdatedMessageId = ledger.scene.messageId;
            else delete ledger.lastUpdatedMessageId;
            changed = true;
        } else if (nextUpdatedAt !== ledger.lastUpdatedAt) {
            ledger.lastUpdatedAt = nextUpdatedAt;
            changed = true;
        }
    }

    if (typeof ledger.lastBatchAt === 'number' && ledger.lastBatchAt >= firstGoneIndex) {
        ledger.lastBatchAt = firstGoneIndex > 0 ? firstGoneIndex - 1 : null;
        changed = true;
    }

    if (changed) await saveMetadata();
    return changed;
}

/**
 * Handle a message swipe: synchronously rolls back watcher state from
 * `swipedIndex` on, then re-watches if the swiped slot already holds text
 * (user switched to an existing swipe).
 * @param {number} swipedIndex
 * @returns {Promise<WatchResult>}
 */
export async function watchAfterSwipe(swipedIndex) {
    if (watcherInFlight) await watcherInFlight.catch(() => {});
    const rolledBack = await rollBackWatcherFrom(swipedIndex);
    const swipedMessage = chat[swipedIndex];
    if (!swipedMessage?.mes || swipedMessage.is_user || swipedMessage.is_system) {
        return { ledgerChanged: rolledBack, beatsChanged: false, rewriteOffer: null };
    }
    const result = await watchAfterReply(swipedIndex);
    return {
        ledgerChanged: rolledBack || result.ledgerChanged,
        beatsChanged: result.beatsChanged,
        rewriteOffer: result.rewriteOffer,
    };
}

/**
 * Handle an edited narrator message: if its text changed since the watcher
 * last read it, reopens any beats completed at `editedIndex` and re-watches.
 * @param {number} editedIndex
 * @returns {Promise<WatchResult>}
 */
export async function watchAfterEdit(editedIndex) {
    if (!isEnabled()) return { ...EMPTY_RESULT };
    const message = chat[editedIndex];
    if (!message || message.is_user || message.is_system || isRejectedMessage(message)) {
        return { ...EMPTY_RESULT };
    }
    const textHash = getStringHash(withoutTaggedElements(message.mes));
    if (message.extra?.[READ_TEXT_HASH_KEY] === textHash) return { ...EMPTY_RESULT };

    if (watcherInFlight) await watcherInFlight.catch(() => {});
    const reopened = reopenCompletionsAt(editedIndex);
    if (reopened.length) await saveMetadata();
    const result = await watchAfterReply(editedIndex);
    return {
        ledgerChanged: result.ledgerChanged,
        beatsChanged: reopened.length > 0 || result.beatsChanged,
        rewriteOffer: result.rewriteOffer,
    };
}

/**
 * Re-watch one specific message (used by C4 rejected-span take-out on the new
 * version that replaces a rejected reply).
 * @param {number} messageIndex
 * @returns {Promise<WatchResult>}
 */
export async function rewatchMessage(messageIndex) {
    const trackerOn = isKnowledgeTrackerEnabled();
    const beatsOn = beatRecognitionPath() === 'extraction';
    if (!trackerOn && !beatsOn) return { ...EMPTY_RESULT };
    if (watcherInFlight) await watcherInFlight.catch(() => {});
    return runWatchForMessage(messageIndex, { trackerOn, beatsOn, allowRewriteCheck: false });
}

// ─── Core watcher pipeline ───

/**
 * Execute one per-reply watcher LLM call and apply its verified answer.
 * @param {number} messageIndex
 * @param {{ trackerOn: boolean, beatsOn: boolean, allowRewriteCheck?: boolean }} options
 * @returns {Promise<WatchResult>}
 */
async function runWatchForMessage(messageIndex, { trackerOn, beatsOn, allowRewriteCheck = true }) {
    const ledger = getKnowledgeLedger();
    migrateKnowledgeLedger(ledger);

    const activeArcs = getActiveArcs().filter(arc => arc.focus !== 'paused');
    const recognisableArcs = beatsOn ? listRecognisableBeats(activeArcs) : [];
    const undisclosedSecrets = trackerOn ? listUndisclosedSecrets(activeArcs) : [];
    const openClues = beatsOn ? listOpenClues(activeArcs) : [];
    const openTriggers = beatsOn ? listOpenTriggers(activeArcs) : [];

    // C4 rewrite check only runs when a user message since the previous story
    // reply was OOC, and we haven't already offered a rewrite on this message.
    const oocRequestIndex = allowRewriteCheck && !chat[messageIndex]?.extra?.[REWRITE_OFFERED_KEY]
        ? findPrecedingOocUserMessage(chat, messageIndex)
        : null;

    const tasks = {
        present: trackerOn,
        fulfilled: recognisableArcs.length > 0,
        revealedSecrets: trackerOn && undisclosedSecrets.length > 0,
        plantedClues: openClues.length > 0,
        firedTriggers: openTriggers.length > 0,
        rewrite: oocRequestIndex !== null,
    };

    if (!Object.values(tasks).some(Boolean)) return { ...EMPTY_RESULT };

    // Covered window: the preceding user/OOC turn(s) + this reply. The beat
    // check also reads the story messages before it.
    const { coveredFrom: fromIndex, beatCheckFrom } = findWatchWindow(chat, messageIndex, oocRequestIndex, tasks.fulfilled);
    const coveredIds = assignCoveredMessageIds(chat, fromIndex, messageIndex);
    const replyMessageId = coveredIds.get(messageIndex) || messageIdOf(chat[messageIndex]);
    const oocRequestMessageId = oocRequestIndex !== null
        ? (coveredIds.get(oocRequestIndex) || messageIdOf(chat[oocRequestIndex]) || null)
        : null;

    const variables = buildWatchReplyVariables({
        ledger,
        chatMessages: chat,
        fromIndex,
        beatCheckFrom,
        messageIndex,
        recognisableArcs,
        undisclosedSecrets,
        openClues,
        openTriggers,
        oocRequestIndex,
        tasks,
    });

    const chatStateBefore = chat_metadata.story_arc;
    const replyRef = chat[messageIndex];
    const replyHash = getStringHash(withoutTaggedElements(replyRef.mes));

    watcherRunning = true;
    const runPromise = (async () => {
        try {
            const { text: template, fromEdit } = await loadTemplate('watch-reply.txt');
            const prompt = fillTemplate(template, variables);
            const response = await callLlm(prompt, {
                profileId: trackerConnectionProfile(),
                template: 'watch-reply.txt',
                fromEdit,
                purpose: `watching reply #${messageIndex}`,
            });

            // Chat changed or message was deleted/replaced while the call was out.
            if (chat_metadata.story_arc !== chatStateBefore || chat[messageIndex] !== replyRef) {
                return { ...EMPTY_RESULT };
            }

            const parsed = parseLlmJson(response);
            if (!parsed || typeof parsed !== 'object') {
                console.warn(`[Story Arc] Reply watcher answered no JSON for reply #${messageIndex}`);
                return { ...EMPTY_RESULT };
            }

            if (!replyRef.extra || typeof replyRef.extra !== 'object') replyRef.extra = {};
            replyRef.extra[READ_TEXT_HASH_KEY] = replyHash;

            const beatCheckTexts = collectStoryTexts(chat, beatCheckFrom, messageIndex);
            const coveredText = beatCheckTexts.filter(entry => entry.index >= fromIndex).map(entry => entry.text).join('\n');
            const applied = await applyWatchAnswer({
                ledger,
                activeArcs,
                answer: parsed,
                messageIndex,
                messageId: replyMessageId,
                coveredText,
                beatCheckTexts,
                openClues,
                openTriggers,
                oocRequestIndex,
                oocRequestMessageId,
                tasks,
            });

            if (applied.beatsChanged || applied.ledgerChanged) {
                await flushPendingMarks(messageIndex, applied.beatsChanged);
            }
            if (applied.rewriteOffer) {
                replyRef.extra[REWRITE_OFFERED_KEY] = true;
            }
            if (applied.ledgerChanged || applied.beatsChanged || applied.rewriteOffer) {
                await saveMetadata();
            }
            return applied;
        } catch (err) {
            console.warn(`[Story Arc] Reply watcher failed on reply #${messageIndex}:`, err?.message ?? err);
            return { ...EMPTY_RESULT };
        } finally {
            watcherRunning = false;
            if (watcherInFlight === runPromise) watcherInFlight = null;
        }
    })();
    watcherInFlight = runPromise;
    return runPromise;
}

/**
 * Active arcs with open beats/milestones that can be recognised right now.
 * Episodes offer their active scene beat(s); acts and sagas offer every open
 * milestone (so jumping ahead skips earlier obsolete milestones).
 * @param {object[]} activeArcs - Non-paused active arcs
 * @returns {{ arcId: string, shortId: string, title: string, done: string[], active: { developmentId: string, beatId: string, intention: string, flexibility: string }[] }[]}
 */
export function listRecognisableBeats(activeArcs) {
    const result = [];
    for (const arc of activeArcs || []) {
        if (arc.status !== 'active' || arc.focus === 'paused') continue;
        const shortId = String(arc.id || '').slice(0, 8);
        const isEpisode = arcTier(arc) === 'episode';
        const openBeats = (arc.beats || []).filter(beat =>
            (isEpisode ? beat.status === 'active' : isBeatOpen(beat)) && beat.intention);
        if (openBeats.length === 0) continue;

        const done = beatHistory(arc)
            .filter(beat => beat.status === 'completed' && beat.intention)
            .map(beat => beat.intention);

        result.push({
            arcId: arc.id,
            shortId,
            title: arc.title || 'Untitled Arc',
            done,
            active: openBeats.map(beat => ({
                developmentId: `${shortId}:${beat.id}`,
                beatId: beat.id,
                intention: beat.intention,
                flexibility: String(beat.flexibility || '').trim(),
            })),
        });
    }
    return result;
}

/**
 * Undisclosed secrets of non-paused active arcs, formatted for reveal check.
 * @param {object[]} activeArcs
 * @returns {{ ref: string, arcId: string, secretId: string, content: string }[]}
 */
export function listUndisclosedSecrets(activeArcs) {
    const secrets = [];
    for (const arc of activeArcs || []) {
        if (arc.status !== 'active' || arc.focus === 'paused') continue;
        const shortId = String(arc.id || '').slice(0, 8);
        for (const secret of arc.secrets || []) {
            if (secret.disclosed || !secret.content) continue;
            secrets.push({
                ref: `${shortId}:${secret.id}`,
                arcId: arc.id,
                secretId: secret.id,
                content: secret.content,
            });
        }
    }
    return secrets;
}

/**
 * Unplanted clues of onstage active arcs (excluding clues already queued in
 * `pendingMarks`) for watcher recognition.
 * @param {object[]} activeArcs
 * @returns {{ ref: string, arcId: string, id: string, clue: string }[]}
 */
export function listOpenClues(activeArcs) {
    const pending = chat_metadata.story_arc?.pendingMarks || [];
    const clues = [];
    for (const arc of activeArcs || []) {
        if (arc.status !== 'active' || !showsPlanLists(arc)) continue;
        const shortId = String(arc.id || '').slice(0, 8);
        for (const clue of arc.foreshadowing || []) {
            if (clue.planted || !clue.clue) continue;
            if (pending.some(m => m.arcId === arc.id && m.list === 'foreshadowing' && m.id === clue.id)) continue;
            clues.push({ ref: `${shortId}:${clue.id}`, arcId: arc.id, id: clue.id, clue: clue.clue });
        }
    }
    return clues;
}

/**
 * Unfired, currently phase/secret-visible triggers of onstage active arcs
 * (excluding triggers already queued in `pendingMarks`) for watcher recognition.
 * @param {object[]} activeArcs
 * @returns {{ ref: string, arcId: string, id: string, condition: string, action: string }[]}
 */
export function listOpenTriggers(activeArcs) {
    const pending = chat_metadata.story_arc?.pendingMarks || [];
    const triggers = [];
    for (const arc of activeArcs || []) {
        if (arc.status !== 'active' || !showsPlanLists(arc)) continue;
        const shortId = String(arc.id || '').slice(0, 8);
        const { phase } = calculatePhase(arc);
        for (const trigger of arc.triggers || []) {
            if (trigger.fired || !trigger.action || !isTriggerShown(arc, trigger, phase)) continue;
            if (pending.some(m => m.arcId === arc.id && m.list === 'triggers' && m.id === trigger.id)) continue;
            triggers.push({
                ref: `${shortId}:${trigger.id}`,
                arcId: arc.id,
                id: trigger.id,
                condition: trigger.condition || '',
                action: trigger.action,
            });
        }
    }
    return triggers;
}

/**
 * Find the earliest OOC user message between the previous narrator story reply
 * and `replyIndex`. Returns null when no user message in that gap is OOC.
 * @param {object[]} chatMessages
 * @param {number} replyIndex
 * @returns {number|null}
 */
export function findPrecedingOocUserMessage(chatMessages, replyIndex) {
    let oocIndex = null;
    for (let index = replyIndex - 1; index >= 0; index--) {
        const msg = chatMessages[index];
        if (!msg || msg.is_system || isRejectedMessage(msg)) continue;
        if (!msg.is_user && !isMarkedOutOfCharacter(msg.mes)) break;
        if (msg.is_user && isMarkedOutOfCharacter(msg.mes)) {
            oocIndex = index;
        }
    }
    return oocIndex;
}

/**
 * First message index to include in the watcher's covered window: includes the
 * preceding user message (or back to the OOC request if C4 check is active).
 * @param {object[]} chatMessages
 * @param {number} replyIndex
 * @param {number|null} oocRequestIndex
 * @returns {number}
 */
function findCoveredStart(chatMessages, replyIndex, oocRequestIndex) {
    if (oocRequestIndex !== null) return Math.max(0, oocRequestIndex - 1);
    for (let index = replyIndex - 1; index >= Math.max(0, replyIndex - 2); index--) {
        const msg = chatMessages[index];
        if (msg && !msg.is_system && !isRejectedMessage(msg) && msg.is_user) return index;
    }
    return replyIndex;
}

/**
 * The messages one watcher call reads: the covered window every task reads
 * (findCoveredStart), and where the beat check starts reading. The beat
 * check goes back EARLIER_MESSAGES_FOR_BEATS story messages further, because
 * a beat closes on a change and a later reaction to it, and the covered
 * window ends at the reply in which the change may only just have happened.
 * Hidden and rejected messages are passed over. An out-of-character message
 * in between is printed with the others but not counted: it cannot hold a
 * quote, and a talk out of character between a change and the reaction to
 * it must not push the change out of what the check reads.
 * @param {object[]} chatMessages
 * @param {number} replyIndex
 * @param {number|null} oocRequestIndex
 * @param {boolean} hasBeatCheck - This call checks beats
 * @returns {{ coveredFrom: number, beatCheckFrom: number }}
 */
export function findWatchWindow(chatMessages, replyIndex, oocRequestIndex, hasBeatCheck) {
    const coveredFrom = findCoveredStart(chatMessages, replyIndex, oocRequestIndex);
    let beatCheckFrom = coveredFrom;
    if (hasBeatCheck) {
        let earlierMessages = 0;
        for (let index = coveredFrom - 1; index >= 0 && earlierMessages < EARLIER_MESSAGES_FOR_BEATS; index--) {
            const msg = chatMessages[index];
            if (!msg || msg.is_system || isRejectedMessage(msg)) continue;
            if (isMarkedOutOfCharacter(msg.mes)) continue;
            beatCheckFrom = index;
            earlierMessages++;
        }
    }
    return { coveredFrom, beatCheckFrom };
}

/**
 * The story text of each message of a span, for verbatim quote
 * verification: hidden, rejected and out-of-character messages are left out.
 * @param {object[]} chatMessages
 * @param {number} fromIndex
 * @param {number} messageIndex
 * @returns {{ index: number, text: string }[]}
 */
export function collectStoryTexts(chatMessages, fromIndex, messageIndex) {
    const storyTexts = [];
    for (let index = fromIndex; index <= messageIndex; index++) {
        const msg = chatMessages[index];
        if (!msg || msg.is_system || isRejectedMessage(msg)) continue;
        if (isMarkedOutOfCharacter(msg.mes)) continue;
        storyTexts.push({ index, text: withoutTaggedElements(msg.mes) });
    }
    return storyTexts;
}

/**
 * The messages of a span as the prompt shows them: index, speaker, an OOC
 * label, the text. Hidden and rejected messages are left out.
 * @param {object[]} chatMessages
 * @param {number} fromIndex
 * @param {number} toIndex
 * @returns {string}
 */
function formatMessages(chatMessages, fromIndex, toIndex) {
    const messageLines = [];
    for (let index = fromIndex; index <= toIndex; index++) {
        const msg = chatMessages[index];
        if (!msg || msg.is_system || isRejectedMessage(msg)) continue;
        const speaker = msg.name || (msg.is_user ? 'User' : 'Narrator');
        const oocTag = isMarkedOutOfCharacter(msg.mes) ? ' [OOC]' : '';
        messageLines.push(`[#${index}] ${speaker}${oocTag}:\n${withoutTaggedElements(msg.mes)}`);
    }
    return messageLines.join('\n\n');
}

/**
 * The beat task of the watcher prompt: a beat closes on uptake, not on
 * occurrence.
 *
 * Until 2026-12-03 the task asked whether the bar was met in the covered
 * text, with one quote. An offhand line met it: a paperclip twitching on a
 * rug, which no character noticed, closed an act's first milestone (Luther
 * Arkwright chat, reply 33; 20 of 28 replays), and two later asides in the
 * same chat would have done the same. A beat is there to change the story,
 * so the task asks for the change and for a later message in which a
 * character reacts to it; findUptake checks that the two quotes stand in
 * two messages, the reaction in the later one. The wording is the one the
 * replay ran with (scripts/replay-watcher.mjs).
 */
const FULFILLED_BEATS_TASK = '- FULFILLED BEATS: A beat is fulfilled only when the change it describes has happened AND has taken hold: '
    + 'after it happened, a character it concerns reacted to it — spoke about it, answered it, or did something different because of it. '
    + 'Judge across EARLIER MESSAGES and COVERED MESSAGES together. '
    + 'Report a beat with two exact verbatim substrings of 5–20 words each, copied from two DIFFERENT messages: '
    + '"event" (where the change happened) and "uptake" (a LATER message in which a character reacts to it). '
    + 'Do not report a beat when the change appears only as narration, atmosphere, a background detail or a hint that no character reacts to; '
    + 'when it is only discussed, planned or approached; or when no later message reacts to it yet — it is checked again after the next reply. '
    + 'If the change concerns the player\'s character, the uptake must be that character\'s own words or actions. '
    + 'The line under a beat says what may vary; it never lowers the bar. OOC messages do not count.';

/**
 * Build the template variables for `prompts/watch-reply.txt`, including ONLY
 * the tasks active for this turn.
 * @param {object} input
 * @returns {Record<string, string>}
 */
export function buildWatchReplyVariables({
    ledger,
    chatMessages,
    fromIndex,
    beatCheckFrom = fromIndex,
    messageIndex,
    recognisableArcs = [],
    undisclosedSecrets = [],
    openClues = [],
    openTriggers = [],
    oocRequestIndex = null,
    tasks = {},
}) {
    const characterLines = (ledger?.characters || [])
        .filter(character => String(character.name || '').trim())
        .map(character => {
            const aliasNote = character.aliases?.length ? ` (aliases: ${character.aliases.join(', ')})` : '';
            return `- [${character.id}] ${character.name}${aliasNote}`;
        });

    const contextBlocks = [];
    const instructionLines = [];
    const schemaLines = [];

    if (tasks.present) {
        instructionLines.push(
            '- PRESENT: List every named character physically present in the latest story reply (`present`: array of character ids from KNOWN CHARACTERS, or exact new proper names for newly introduced named people — never places, locations, organizations, or unnamed background figures like "a guard" or "waiter").',
        );
        schemaLines.push('  "present": ["character_id_or_exact_new_name"]');
    }

    if (tasks.fulfilled && recognisableArcs.length > 0) {
        const arcBlocks = recognisableArcs.map(arc => {
            const beatLines = arc.active.map(beat => {
                // The fulfillment is the bar. The flexibility line was once shown
                // as "Required bar" and a looser either/or in it overrode the
                // fulfillment (Luther Arkwright chat, reply 33).
                const flexLine = beat.flexibility ? `\n    What may vary: ${beat.flexibility}` : '';
                return `  - [${beat.developmentId}] ${beat.intention}${flexLine}`;
            });
            return `Arc "${arc.title}":\n${beatLines.join('\n')}`;
        });
        contextBlocks.push(`== OPEN BEATS / MILESTONES ==\n${arcBlocks.join('\n\n')}`);
        instructionLines.push(
            FULFILLED_BEATS_TASK,
        );
        schemaLines.push('  "fulfilled": [{ "id": "arcShortId:beatId", "event": "exact verbatim substring", "uptake": "exact verbatim substring from a later message" }]');
    }

    if (tasks.revealedSecrets && undisclosedSecrets.length > 0) {
        const secretLines = undisclosedSecrets.map(secret => `- [${secret.ref}] ${secret.content}`);
        contextBlocks.push(`== UNDISCLOSED SECRETS ==\n${secretLines.join('\n')}`);
        instructionLines.push(
            '- REVEALED SECRETS: Report a secret ONLY if its hidden truth was explicitly stated or discovered on screen in the covered story text (hints and OOC text do not count). Include an exact verbatim quote.',
        );
        schemaLines.push('  "revealedSecrets": [{ "id": "arcShortId:secretId", "quote": "exact verbatim substring from the reply" }]');
    }

    if (tasks.plantedClues && openClues.length > 0) {
        const clueLines = openClues.map(item => `- [${item.ref}] ${item.clue}`);
        contextBlocks.push(`== OPEN CLUES ==\n${clueLines.join('\n')}`);
        instructionLines.push(
            '- PLANTED CLUES: Report an open clue ONLY if its concrete detail or behavior explicitly appeared in the covered story text (copy an exact 5–20 word verbatim substring proving it).',
        );
        schemaLines.push('  "plantedClues": [{ "id": "arcShortId:clueId", "quote": "exact verbatim substring from the reply" }]');
    }

    if (tasks.firedTriggers && openTriggers.length > 0) {
        const triggerLines = openTriggers.map(item => `- [${item.ref}] IF ${item.condition} → ${item.action}`);
        contextBlocks.push(`== OPEN TRIGGERS ==\n${triggerLines.join('\n')}`);
        instructionLines.push(
            '- FIRED TRIGGERS: Report an open trigger ONLY if both its condition AND its visible reaction explicitly happened in the covered story text (copy an exact 5–20 word verbatim substring proving it).',
        );
        schemaLines.push('  "firedTriggers": [{ "id": "arcShortId:triggerId", "quote": "exact verbatim substring from the reply" }]');
    }

    if (tasks.rewrite && oocRequestIndex !== null) {
        instructionLines.push(
            `- REWRITE CHECK: Message #${oocRequestIndex} is an out-of-character player message. Set "isRewrite": true ONLY if message #${messageIndex} is a replacement/redo of an earlier story reply that the player rejected in OOC (not a normal continuation).`,
        );
        schemaLines.push('  "isRewrite": false');
    }

    // Last of the context blocks, so the messages stand in the order they were
    // written: the earlier ones, then the covered ones the template prints.
    if (tasks.fulfilled && recognisableArcs.length > 0 && beatCheckFrom < fromIndex) {
        const earlierMessages = formatMessages(chatMessages, beatCheckFrom, fromIndex - 1);
        if (earlierMessages) {
            contextBlocks.push(`== EARLIER MESSAGES (for the beat check only; every other task reads COVERED MESSAGES) ==\n${earlierMessages}`);
        }
    }

    const tasksInstructions = `${instructionLines.join('\n')}\n\nOutput shape:\n{\n${schemaLines.join(',\n')}\n}`;

    return {
        CHARACTERS: characterLines.join('\n') || '(none yet)',
        TASKS_CONTEXT: contextBlocks.length ? `${contextBlocks.join('\n\n')}\n\n` : '',
        MESSAGES: formatMessages(chatMessages, fromIndex, messageIndex) || '(none)',
        TASKS_INSTRUCTIONS: tasksInstructions,
    };
}

/**
 * Apply the per-reply watcher's parsed answer with strict quote verification
 * on beat fulfillments and secret reveals.
 * @param {object} input
 * @returns {Promise<WatchResult>}
 */
export async function applyWatchAnswer({
    ledger,
    activeArcs,
    answer,
    messageIndex,
    messageId = undefined,
    coveredText = '',
    beatCheckTexts = [],
    openClues = [],
    openTriggers = [],
    oocRequestIndex = null,
    oocRequestMessageId = null,
    tasks = {},
}) {
    let ledgerChanged = false;
    let beatsChanged = false;
    let rewriteOffer = null;
    let scenePresentIds = ledger.scene?.present || [];

    // 1. Present characters + scene / sceneHistory / meetings / scenesSeen.
    if (tasks.present && Array.isArray(answer.present)) {
        const presentIds = [];
        for (const ref of answer.present) {
            const { character } = ensureCharacterRecord(ledger, ref);
            if (!character) continue;
            if (!presentIds.includes(character.id)) presentIds.push(character.id);
        }
        scenePresentIds = presentIds;

        const nextScene = {
            at: messageIndex,
            ...(messageId ? { messageId } : {}),
            present: presentIds,
        };
        const isAtOrPastHead = ledger.scene?.at == null || messageIndex >= ledger.scene.at;
        if (isAtOrPastHead) {
            if (ledger.scene && ledger.scene.at !== null && ledger.scene.at !== messageIndex) {
                ledger.sceneHistory = [...(ledger.sceneHistory || []), ledger.scene].slice(-SCENE_HISTORY_CAP);
            }
            ledger.scene = nextScene;
            ledger.lastUpdatedAt = messageIndex;
            if (messageId) ledger.lastUpdatedMessageId = messageId;
        } else {
            // Older message edited or re-watched: update sceneHistory in place without rewinding HEAD.
            const history = (ledger.sceneHistory || []).filter(entry => entry.at !== messageIndex);
            history.push(nextScene);
            history.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
            ledger.sceneHistory = history.slice(-SCENE_HISTORY_CAP);
        }

        // Track meetings (2+ characters sharing a scene) and per-character scene counts.
        ledger.meetings = (ledger.meetings || []).filter(entry => entry.at !== messageIndex);
        if (presentIds.length >= 2) {
            ledger.meetings.push({ ...nextScene, present: [...presentIds] });
        }
        for (const id of presentIds) {
            const character = ledger.characters.find(candidate => candidate.id === id);
            if (!character) continue;
            if (character.lastSeenAt !== messageIndex) {
                character.scenesSeen = (character.scenesSeen || 0) + 1;
                if (character.lastSeenAt == null || messageIndex > character.lastSeenAt) {
                    character.lastSeenAt = messageIndex;
                }
            }
        }

        ledgerChanged = true;
    }

    // 2. Fulfilled beats: the event and a reaction to it in a later message,
    // both quotes checked against the story text of the beat check's messages.
    if (tasks.fulfilled && Array.isArray(answer.fulfilled) && answer.fulfilled.length > 0) {
        const verifiedClaims = [];
        for (const entry of answer.fulfilled) {
            const ref = typeof entry === 'string' ? '' : String(entry?.id || '').trim();
            const eventQuote = typeof entry === 'string' ? '' : String(entry?.event || '').trim();
            const uptakeQuote = typeof entry === 'string' ? '' : String(entry?.uptake || '').trim();
            if (!ref || !ref.includes(':')) continue;
            const uptake = findUptake(eventQuote, uptakeQuote, beatCheckTexts);
            if (!uptake) {
                console.warn(`[Story Arc] Rejected beat fulfillment claim "${ref}" at #${messageIndex}: its two quotes do not stand in two messages, the reaction new in the later one`);
                continue;
            }
            const [arcId, beatId] = ref.split(':');
            // The beat check reads messages from before the reply, and right after
            // planning those are from before the plan: what happened there is what
            // the planner read, not what the plan was waiting for.
            const claimedArc = activeArcs.find(candidate => candidate.id.startsWith(arcId));
            const plannedAt = claimedArc ? arcPlannedAt(claimedArc) : 0;
            if (uptake.eventAt < plannedAt) {
                console.warn(`[Story Arc] Rejected beat fulfillment claim "${ref}" at #${messageIndex}: its event stands in #${uptake.eventAt}, before the arc's beats were planned at #${plannedAt}`);
                continue;
            }
            if (arcId && beatId) verifiedClaims.push({ arcId, beatId, at: messageIndex, eventQuote, uptakeQuote });
        }
        if (verifiedClaims.length > 0) {
            const completionResult = await completeBeats(verifiedClaims, activeArcs);
            if (completionResult.updated) beatsChanged = true;
        }
    }

    // 3. Revealed secrets (quote-verified). Records an on-screen secret fact in
    // the ledger with its present witnesses (and marks revealed on re-plan).
    if (tasks.revealedSecrets && Array.isArray(answer.revealedSecrets) && answer.revealedSecrets.length > 0) {
        for (const entry of answer.revealedSecrets) {
            const ref = String(entry?.id || '').trim();
            const quote = String(entry?.quote || '').trim();
            if (!ref || !ref.includes(':')) continue;
            if (!findQuoteInText(quote, coveredText)) {
                console.warn(`[Story Arc] Rejected unquoted secret reveal claim "${ref}" at #${messageIndex}`);
                continue;
            }
            const [arcShortId, secretId] = ref.split(':');
            const arc = activeArcs.find(candidate => candidate.id.startsWith(arcShortId));
            const secret = arc?.secrets?.find(candidate => candidate.id === secretId && !candidate.disclosed);
            if (!arc || !secret) continue;

            const alreadyLinked = (ledger.facts || []).some(fact =>
                fact.secret?.arcId === arc.id && fact.secret?.secretId === secret.id);
            if (alreadyLinked) continue;

            const holders = [];
            const seenHolders = new Set();
            for (const holderName of secret.holders || []) {
                const holderChar = findCharacterByRef(ledger, holderName);
                if (holderChar && !seenHolders.has(holderChar.id)) {
                    seenHolders.add(holderChar.id);
                    holders.push({ characterId: holderChar.id, how: HOLDER_HOW.plan, toldBy: null, at: null });
                }
            }
            for (const presentId of scenePresentIds) {
                if (seenHolders.has(presentId)) continue;
                seenHolders.add(presentId);
                holders.push({
                    characterId: presentId,
                    how: HOLDER_HOW.witnessed,
                    toldBy: null,
                    at: messageIndex,
                    ...(messageId ? { messageId } : {}),
                });
            }
            if (holders.length > 0) {
                ledger.facts.push({
                    id: `secret_${secret.id}_${messageIndex}`,
                    text: secret.content,
                    public: false,
                    secret: { arcId: arc.id, secretId: secret.id },
                    holders,
                });
                ledgerChanged = true;
            }
        }
    }

    // 4. Quote-verified planted clues and fired triggers -> queued in pendingMarks
    //    for prefix-cache-friendly flushing (ADR-0005).
    const verifiedMarks = [];
    if (tasks.plantedClues && openClues.length > 0 && Array.isArray(answer.plantedClues)) {
        const clueByRef = new Map(openClues.map(item => [item.ref, item]));
        for (const entry of answer.plantedClues) {
            const ref = typeof entry === 'string' ? '' : String(entry?.id || '').trim();
            const quote = typeof entry === 'string' ? '' : String(entry?.quote || '').trim();
            const matched = clueByRef.get(ref);
            if (!matched) continue;
            if (!findQuoteInText(quote, coveredText)) {
                console.warn(`[Story Arc] Rejected unquoted planted clue claim "${ref}" at #${messageIndex}`);
                continue;
            }
            verifiedMarks.push({ arcId: matched.arcId, list: 'foreshadowing', id: matched.id });
        }
    }
    if (tasks.firedTriggers && openTriggers.length > 0 && Array.isArray(answer.firedTriggers)) {
        const triggerByRef = new Map(openTriggers.map(item => [item.ref, item]));
        for (const entry of answer.firedTriggers) {
            const ref = typeof entry === 'string' ? '' : String(entry?.id || '').trim();
            const quote = typeof entry === 'string' ? '' : String(entry?.quote || '').trim();
            const matched = triggerByRef.get(ref);
            if (!matched) continue;
            if (!findQuoteInText(quote, coveredText)) {
                console.warn(`[Story Arc] Rejected unquoted fired trigger claim "${ref}" at #${messageIndex}`);
                continue;
            }
            verifiedMarks.push({ arcId: matched.arcId, list: 'triggers', id: matched.id });
        }
    }
    if (verifiedMarks.length > 0 && queueWatcherMarks(verifiedMarks, messageIndex) > 0) {
        ledgerChanged = true;
    }

    // 5. C4 rewrite offer (only when preceded by OOC).
    if (tasks.rewrite && oocRequestIndex !== null && answer.isRewrite === true && oocRequestMessageId && messageId) {
        rewriteOffer = { requestMessageId: oocRequestMessageId, newVersionMessageId: messageId };
    }

    return { ledgerChanged, beatsChanged, rewriteOffer };
}

/**
 * Where a fulfilled-beat claim's two quotes stand: the event in one message
 * and the uptake, a character's reaction to it, in a later one. Null when a
 * quote is not in the story text, the uptake is not in a later message than
 * the event, or the uptake quote already stands in the event's message.
 *
 * This is the part of the rule the code can hold whatever the model
 * answers: a beat never closes on the message in which its change first
 * appears, so one line alone cannot close it. Whether the later message
 * really reacts to the change stays the model's judgement.
 *
 * An event quote that stands in several messages counts at the first of
 * them, an uptake quote at the last. The narrator often repeats the
 * player's line, so one line can stand in two messages; a line that the
 * event's message already holds is a repeat of it, not a reaction, and
 * does not count as the uptake.
 * @param {string} eventQuote
 * @param {string} uptakeQuote
 * @param {{ index: number, text: string }[]} storyTexts - The beat check's messages, oldest first (collectStoryTexts)
 * @returns {{ eventAt: number, uptakeAt: number }|null}
 */
export function findUptake(eventQuote, uptakeQuote, storyTexts) {
    const eventMessage = storyTexts.find(entry => findQuoteInText(eventQuote, entry.text));
    const uptakeMessage = storyTexts.findLast(entry => findQuoteInText(uptakeQuote, entry.text));
    if (!eventMessage || !uptakeMessage) return null;
    if (uptakeMessage.index <= eventMessage.index) return null;
    if (findQuoteInText(uptakeQuote, eventMessage.text)) return null;
    return { eventAt: eventMessage.index, uptakeAt: uptakeMessage.index };
}

/**
 * The chat index from which an arc's open beats can be fulfilled: where the
 * arc was planned, or where its last re-plan was applied when that is later
 * (a re-plan replaces the open beats). An event in an earlier message is
 * part of the story the planner read.
 * @param {object} arc
 * @returns {number}
 */
export function arcPlannedAt(arc) {
    return Math.max(arcMessageStart(arc), arc.replannedAt || 0);
}
