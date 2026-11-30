/**
 * @file Rejected spans (C4 take-out)
 * @module knowledge/rejection
 *
 * Take out a story span the player rejected (after an OOC rewrite request or
 * from "Reject from here…"): marks and hides the ticked messages in ST, drops
 * knowledge/presence learned at the rejected messages and their surrounding OOC
 * exchange, reopens beats completed there, drops queued marks, and re-watches
 * the new version that replaces them.
 */

import { chat, saveMetadata } from '/script.js';
import { hideChatMessageRange } from '/scripts/chats.js';
import { isEnabled, isKnowledgeTrackerEnabled, beatRecognitionPath, getKnowledgeLedger } from '../core/settings.js';
import { dropPendingMarksAt } from '../injection/signals.js';
import { reopenCompletionsAt } from '../planning/beat-completion.js';
import { isWatcherRunning, rewatchMessage } from './reply-watcher.js';
import { isBatchRunning } from './memory-batch.js';
import { deleteCharacter } from './ledger-ops.js';
import { REJECTED_KEY, isMarkedOutOfCharacter, isRejectedMessage, messageIdOf } from './message-ids.js';

// ─── Proposal ───

/**
 * Whether a chat message is a narrator story reply (not user, not rejected, not OOC).
 * @param {object} chatMessage
 * @returns {boolean}
 */
function isNarratorStoryReply(chatMessage) {
    return Boolean(chatMessage) && !chatMessage.is_user && !isRejectedMessage(chatMessage) && !isMarkedOutOfCharacter(chatMessage.mes);
}

/**
 * Span proposed by a recognised rewrite request: from the latest narrator
 * story reply before `requestIndex` up to `newVersionIndex - 1`.
 * @param {object[]} chatMessages
 * @param {number} requestIndex
 * @param {number} newVersionIndex
 * @returns {{ start: number, end: number }}
 */
export function proposeRejectedSpan(chatMessages, requestIndex, newVersionIndex) {
    let start = requestIndex;
    for (let index = requestIndex - 1; index >= 0; index--) {
        if (!isNarratorStoryReply(chatMessages[index])) continue;
        start = index;
        break;
    }
    return { start, end: newVersionIndex - 1 };
}

/**
 * Messages of a proposed span that start ticked: its story, never its OOC exchange.
 * @param {object[]} chatMessages
 * @param {{ start: number, end: number }} span
 * @returns {number[]}
 */
export function proposeTickedIndices(chatMessages, span) {
    const tickedIndices = [];
    for (let index = span.start; index <= span.end; index++) {
        const chatMessage = chatMessages[index];
        if (!chatMessage || isMarkedOutOfCharacter(chatMessage.mes)) continue;
        tickedIndices.push(index);
    }
    return tickedIndices;
}

/**
 * Span proposed by the message-menu entry "Reject from here…".
 * @param {object[]} chatMessages
 * @param {number} startIndex
 * @returns {{ start: number, end: number }}
 */
export function proposeSpanFromMessage(chatMessages, startIndex) {
    const newVersionIndex = findNewVersionAfter(chatMessages, startIndex, new Set());
    const end = newVersionIndex === null ? chatMessages.length - 1 : newVersionIndex - 1;
    return { start: startIndex, end };
}

/**
 * First unticked narrator story reply after `afterIndex`, or null if none.
 * @param {object[]} chatMessages
 * @param {number} afterIndex
 * @param {Set<number>} tickedIndices
 * @returns {number|null}
 */
export function findNewVersionAfter(chatMessages, afterIndex, tickedIndices) {
    for (let index = afterIndex + 1; index < chatMessages.length; index++) {
        if (tickedIndices.has(index)) continue;
        if (isNarratorStoryReply(chatMessages[index])) return index;
    }
    return null;
}

// ─── Take-out ───

let takeOutRunning = false;

/**
 * Take out the ticked messages as rejected:
 * 1. Mark (`REJECTED_KEY`) and hide (`is_system`) each message.
 * 2. Drop facts, holders, scenes, and meetings tied to the forgotten indices,
 *    plus orphan characters that have no remaining references in the ledger.
 * 3. Reopen beats completed at those indices (and at the new version before re-watching)
 *    and drop queued marks.
 * 4. Hide the messages through SillyTavern's API and save metadata.
 * 5. Re-watch the new version against the cleaned ledger (if already read).
 * @param {number[]} tickedIndices
 * @returns {Promise<{error: string}|{taken: number, factsDropped: number, charactersDropped: number, beatsReopened: number, newVersionIndex: number|null, reread: Promise<object>}>}
 */
export async function takeOutRejectedSpan(tickedIndices) {
    if (!isEnabled()) return { error: 'Story Arc is off.' };
    const sortedIndices = [...new Set(tickedIndices)].filter(index => chat[index]).sort((first, second) => first - second);
    if (sortedIndices.length === 0) return { error: 'No message is ticked.' };
    if (takeOutRunning || isWatcherRunning() || isBatchRunning()) {
        return { error: 'Story Arc is still reading the latest reply; try again in a moment.' };
    }

    const rejectedIndices = new Set(sortedIndices);
    const newVersionIndex = findNewVersionAfter(chat, sortedIndices.at(-1), rejectedIndices);
    const forgottenIndices = listForgottenIndices(chat, sortedIndices, newVersionIndex);
    const trackerOn = isKnowledgeTrackerEnabled();

    takeOutRunning = true;
    let reread = Promise.resolve(null);
    try {
        // 1. Mark and hide immediately.
        for (const index of sortedIndices) {
            const chatMessage = chat[index];
            if (!chatMessage.extra || typeof chatMessage.extra !== 'object') chatMessage.extra = {};
            chatMessage.extra[REJECTED_KEY] = true;
            chatMessage.is_system = true;
        }

        // 2. Clean ledger entries from the forgotten indices.
        let factsDropped = 0;
        let charactersDropped = 0;
        const ledger = getKnowledgeLedger();
        const readsNewVersion = newVersionIndex !== null && ledger.lastUpdatedAt !== null && ledger.lastUpdatedAt >= newVersionIndex;

        if (trackerOn) {
            const dropped = dropKnowledgeAtIndices(ledger, forgottenIndices, chat);
            factsDropped = dropped.factsDropped;
            charactersDropped = dropped.charactersDropped;
        }

        // 3. Reopen beats & drop queued marks.
        const reopenedBeats = sortedIndices.flatMap(index => reopenCompletionsAt(index));
        const rereads = (trackerOn || beatRecognitionPath() === 'extraction') && readsNewVersion;
        if (rereads && beatRecognitionPath() === 'extraction') {
            reopenedBeats.push(...reopenCompletionsAt(newVersionIndex));
        }
        dropPendingMarksAt(rejectedIndices);

        // 4. Hide through ST in contiguous runs, then save metadata.
        for (const [runStart, runEnd] of adjacentRuns(sortedIndices)) {
            await hideChatMessageRange(runStart, runEnd, false);
        }
        await saveMetadata();
        console.log(`[Story Arc] Took out messages #${sortedIndices[0]}–#${sortedIndices.at(-1)} as rejected`);

        // 5. Re-watch the new version against the cleaned ledger.
        if (rereads) {
            reread = rewatchMessage(newVersionIndex);
        }

        return {
            taken: sortedIndices.length,
            factsDropped,
            charactersDropped,
            beatsReopened: reopenedBeats.length,
            newVersionIndex,
            reread,
        };
    } finally {
        reread.finally(() => { takeOutRunning = false; }).catch(() => {});
    }
}

/**
 * Drop fact holders, facts, detail entries, scenes, and meetings recorded at
 * any index (or message id) in `forgottenIndices`, and drop characters who now
 * have zero references left in the ledger and were only seen in those indices.
 * @param {object} ledger - Mutated in place
 * @param {Set<number>} forgottenIndices
 * @param {object[]} chatMessages
 * @returns {{ factsDropped: number, charactersDropped: number }}
 */
export function dropKnowledgeAtIndices(ledger, forgottenIndices, chatMessages) {
    const forgottenIds = new Set();
    for (const index of forgottenIndices) {
        const id = messageIdOf(chatMessages[index]);
        if (id) forgottenIds.add(id);
    }
    const isForgotten = (at, messageId) =>
        (messageId && forgottenIds.has(messageId)) || (typeof at === 'number' && forgottenIndices.has(at));

    // Track characters present in forgotten scenes as candidates for orphan cleanup.
    const forgottenPresentIds = new Set();
    const allScenes = [ledger.scene, ...(ledger.sceneHistory || []), ...(ledger.meetings || [])].filter(Boolean);
    for (const scene of allScenes) {
        if (isForgotten(scene.at, scene.messageId)) {
            for (const id of scene.present || []) forgottenPresentIds.add(id);
        }
    }

    // Drop fact holders learned in forgotten messages.
    let factsDropped = 0;
    const keptFacts = [];
    for (const fact of ledger.facts || []) {
        const keptHolders = (fact.holders || []).filter(holder =>
            holder.at === null || holder.at === undefined || !isForgotten(holder.at, holder.messageId));
        if (fact.public || keptHolders.length > 0) {
            keptFacts.push({ ...fact, holders: keptHolders });
        } else {
            factsDropped++;
        }
    }
    ledger.facts = keptFacts;

    // Drop detail/appearance entries learned in forgotten messages (preserve user locks).
    for (const character of ledger.characters || []) {
        if (!character.details) continue;
        for (const kind of Object.keys(character.details)) {
            const history = character.details[kind];
            if (!Array.isArray(history)) continue;
            const kept = history.filter(entry =>
                entry.by === 'user' || entry.at === null || entry.at === undefined || !isForgotten(entry.at, entry.messageId));
            if (kept.length > 0) character.details[kind] = kept;
            else delete character.details[kind];
        }
    }

    // Drop scenes & meetings at forgotten indices.
    ledger.sceneHistory = (ledger.sceneHistory || []).filter(scene => !isForgotten(scene.at, scene.messageId));
    if (Array.isArray(ledger.meetings)) {
        ledger.meetings = ledger.meetings.filter(scene => !isForgotten(scene.at, scene.messageId));
    }
    if (ledger.scene && isForgotten(ledger.scene.at, ledger.scene.messageId)) {
        ledger.scene = ledger.sceneHistory.pop() || { at: null, present: [] };
    }
    if (ledger.lastUpdatedAt != null && isForgotten(ledger.lastUpdatedAt, ledger.lastUpdatedMessageId)) {
        ledger.lastUpdatedAt = ledger.scene?.at ?? null;
        if (ledger.scene?.messageId) ledger.lastUpdatedMessageId = ledger.scene.messageId;
        else delete ledger.lastUpdatedMessageId;
    }

    // Drop characters who existed ONLY in the forgotten span (no remaining facts, details, or scenes).
    let charactersDropped = 0;
    for (const charId of forgottenPresentIds) {
        if (isReferencedInLedger(ledger, charId)) continue;
        const deleted = deleteCharacter(ledger, charId);
        if (deleted.error) continue;
        Object.assign(ledger, deleted.ledger);
        charactersDropped++;
    }

    return { factsDropped, charactersDropped };
}

/**
 * Whether anything left in the ledger still references `characterId`.
 * @param {object} ledger
 * @param {string} characterId
 * @returns {boolean}
 */
function isReferencedInLedger(ledger, characterId) {
    for (const fact of ledger.facts || []) {
        if (fact.holders.some(holder => holder.characterId === characterId || holder.toldBy === characterId)) return true;
    }
    const character = (ledger.characters || []).find(candidate => candidate.id === characterId);
    if (character?.voiceAnchor) return true;
    if (character?.details && Object.values(character.details).some(history => Array.isArray(history) && history.length > 0)) {
        return true;
    }
    const scenes = [ledger.scene, ...(ledger.sceneHistory || []), ...(ledger.meetings || [])];
    return scenes.some(scene => (scene?.present || []).includes(characterId));
}

/**
 * Forgotten indices: ticked messages plus any OOC messages between the first
 * ticked message and `newVersionIndex`.
 * @param {object[]} chatMessages
 * @param {number[]} sortedIndices
 * @param {number|null} newVersionIndex
 * @returns {Set<number>}
 */
function listForgottenIndices(chatMessages, sortedIndices, newVersionIndex) {
    const forgottenIndices = new Set(sortedIndices);
    const lastIndex = newVersionIndex === null ? chatMessages.length - 1 : newVersionIndex - 1;
    for (let index = sortedIndices[0]; index <= lastIndex; index++) {
        if (isMarkedOutOfCharacter(chatMessages[index]?.mes)) forgottenIndices.add(index);
    }
    return forgottenIndices;
}

/**
 * Contiguous runs of sorted indices: [3, 4, 5, 8] -> [[3, 5], [8, 8]].
 * @param {number[]} sortedIndices
 * @returns {number[][]}
 */
function adjacentRuns(sortedIndices) {
    const runs = [];
    for (const index of sortedIndices) {
        const lastRun = runs.at(-1);
        if (lastRun && lastRun[1] === index - 1) {
            lastRun[1] = index;
            continue;
        }
        runs.push([index, index]);
    }
    return runs;
}

/**
 * Drop the rejected mark of any message the player unhid in SillyTavern.
 * @returns {Promise<boolean>}
 */
export async function clearMarksOfShownMessages() {
    let cleared = false;
    for (const chatMessage of chat) {
        if (chatMessage?.extra?.[REJECTED_KEY] !== true || chatMessage.is_system) continue;
        delete chatMessage.extra[REJECTED_KEY];
        cleared = true;
    }
    if (cleared) await saveMetadata();
    return cleared;
}
