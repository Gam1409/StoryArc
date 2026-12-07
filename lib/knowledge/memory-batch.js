/**
 * @file Process B: Settled-text batch memory & depth-1 knowledge block
 * @module knowledge/memory-batch
 *
 * Runs every ~10 story messages over settled text (messages at least SETTLE_LAG
 * turns behind HEAD, skipping hidden/rejected/OOC messages), keeping swipes and
 * regenerates completely off its back. Updates:
 * 1. One-line cast voice/look anchors written ONCE at a character's 3rd scene
 *    (only for recurring characters not already named in an enabled lorebook entry)
 * 2. StoryImage-compatible appearance & basic details for named characters only
 *    (respecting user-locked details)
 * 3. Slim restricted/private facts ("who knows what" — strictly asymmetric/secret)
 * 4. Obvious duplicate merges
 *
 * Also builds the compact, cache-safe depth-1 narrator block (`buildKnowledgeBlock`):
 * present characters' anchors/appearance/details, intersected `Has met:` lists,
 * and restricted facts capped at ~800 tokens (skipping recent already-shared recaps).
 */

import { chat, chat_metadata, saveMetadata } from '/script.js';
import { uuidv4 } from '/scripts/utils.js';
import { APPEARANCE_KINDS, DETAIL_KINDS, DETAIL_STATUS_VALUES, HOLDER_HOW } from '../core/constants.js';
import {
    getKnowledgeLedger, isAppearanceEnabled, isCharacterDetailsEnabled,
    isEnabled, isKnowledgeTrackerEnabled, trackerConnectionProfile,
} from '../core/settings.js';
import { fetchLorebookEntries } from '../context/harvester.js';
import { estimateTokens } from '../context/chat-history.js';
import { callLlm, fillTemplate, loadTemplate } from '../planning/generator.js';
import { parseLlmJson } from '../planning/validation.js';
import { isMarkedOutOfCharacter, isRejectedMessage, messageIdOf } from './message-ids.js';
import {
    characterAppearanceTexts, characterDetailTexts, characterDisplayName,
    currentDetailValue, ensureCharacterRecord, findCharacterByRef, foldName,
    isDetailLockedByUser, isNameInText, KNOWLEDGE_HOLDERS_MARK, mergeCharacters,
    migrateKnowledgeLedger, withoutTaggedElements,
} from './ledger-ops.js';

/** Number of settled story messages between automatic batch memory runs. */
export const BATCH_INTERVAL = 10;

/** Turns kept behind HEAD so swipes and regenerates never hit batch memory. */
export const SETTLE_LAG = 3;

/** Minimum scenes a recurring character must appear in before getting a voice anchor. */
export const VOICE_ANCHOR_MIN_SCENES = 3;

/** Hard token budget for the depth-1 knowledge block injected to the narrator. */
export const KNOWLEDGE_BLOCK_BUDGET = 800;

/** Recent window (messages) within which already-shared non-secret facts are skipped. */
const RECENT_SHARED_SKIP_WINDOW = 10;

export const WHO_KNOWS_WHAT_HEADER = '[CAST & WHO KNOWS WHAT — characters here and characters being talked about. '
    + 'Keep each character\'s voice, manner, and appearance consistent. '
    + 'What the narrator knows from prose, lorebook, or OOC is NOT what a character knows: '
    + 'each character knows only what happened in front of them and the restricted facts that name them.]';

let batchRunning = false;

/**
 * Whether a batch memory call is currently in flight.
 * @returns {boolean}
 */
export function isBatchRunning() {
    return batchRunning;
}

/**
 * Check whether enough settled story messages have accumulated since the last
 * batch update, and if so run the batch update. Safe to call after every reply.
 * @returns {Promise<boolean>} True when the ledger was updated
 */
/** Maximum messages sent in any single batch call (prevents context overflow). */
const MAX_BATCH_WINDOW = 20;

export async function maybeRunMemoryBatch() {
    if (!isEnabled() || !isKnowledgeTrackerEnabled() || batchRunning) return false;
    const ledger = getKnowledgeLedger();
    migrateKnowledgeLedger(ledger);

    const settledEnd = chat.length - 1 - SETTLE_LAG;
    if (settledEnd < 0) return false;

    const afterIndex = typeof ledger.lastBatchAt === 'number' ? ledger.lastBatchAt : -1;
    const settledStoryIndices = listStoryIndices(chat, afterIndex + 1, settledEnd);
    if (settledStoryIndices.length < BATCH_INTERVAL) return false;

    const batchIndices = listBatchIndices(chat, afterIndex + 1, settledEnd).slice(-MAX_BATCH_WINDOW);
    const result = await runMemoryBatch(batchIndices);
    return result.status === 'updated';
}

/**
 * Run a batch memory update over the given message indices (or the latest
 * unread window when omitted, e.g. from a manual button).
 * @param {number[]} [explicitIndices]
 * @returns {Promise<{ status: 'updated'|'no-messages'|'busy'|'disabled'|'error', error?: string }>}
 */
export async function runMemoryBatch(explicitIndices) {
    if (!isEnabled() || !isKnowledgeTrackerEnabled()) return { status: 'disabled' };
    if (batchRunning) return { status: 'busy' };
    const ledger = getKnowledgeLedger();
    migrateKnowledgeLedger(ledger);

    let indices = explicitIndices ? explicitIndices.slice(-MAX_BATCH_WINDOW) : null;
    if (!indices) {
        const afterIndex = typeof ledger.lastBatchAt === 'number' ? ledger.lastBatchAt : -1;
        const end = Math.max(0, chat.length - 1);
        indices = listBatchIndices(chat, afterIndex + 1, end).slice(-MAX_BATCH_WINDOW);
    }
    if (!indices.length) return { status: 'no-messages' };

    const windowStart = indices[0];
    const windowEnd = indices[indices.length - 1];
    const lorebookEntries = await fetchLorebookEntries().catch(() => []);

    const withDetails = isCharacterDetailsEnabled();
    const withAppearance = isAppearanceEnabled();
    const variables = buildMemoryBatchVariables({
        ledger,
        chatMessages: chat,
        indices,
        lorebookEntries,
        withDetails,
        withAppearance,
    });

    const chatStateBefore = chat_metadata.story_arc;
    const windowEndRef = chat[windowEnd];
    batchRunning = true;
    try {
        const { text: template, fromEdit } = await loadTemplate('update-memory.txt');
        const prompt = fillTemplate(template, variables);
        const response = await callLlm(prompt, {
            profileId: trackerConnectionProfile(),
            template: 'update-memory.txt',
            fromEdit,
            purpose: `memory batch #${windowStart}–#${windowEnd}`,
        });

        if (chat_metadata.story_arc !== chatStateBefore || chat.length <= windowEnd || chat[windowEnd] !== windowEndRef) {
            return { status: 'no-messages' };
        }
        const parsed = parseLlmJson(response);
        if (!parsed || typeof parsed !== 'object') {
            const msg = `Memory batch answered no JSON for #${windowStart}–#${windowEnd}`;
            console.warn(`[Story Arc] ${msg}`);
            return { status: 'error', error: msg };
        }

        const windowEndId = messageIdOf(chat[windowEnd]);
        applyMemoryBatchAnswer({
            ledger,
            answer: parsed,
            windowEnd,
            windowEndId,
            lorebookEntries,
            withDetails,
            withAppearance,
        });
        ledger.lastBatchAt = windowEnd;
        await saveMetadata();
        return { status: 'updated' };
    } catch (err) {
        const msg = err?.message ?? String(err);
        console.warn(`[Story Arc] Memory batch failed (#${windowStart}–#${windowEnd}):`, msg);
        return { status: 'error', error: msg };
    } finally {
        batchRunning = false;
    }
}

/**
 * Story message indices (non-system, non-rejected, non-OOC) in `[from, to]`,
 * used to count settled story turns toward `BATCH_INTERVAL`.
 * @param {object[]} chatMessages
 * @param {number} from
 * @param {number} to
 * @returns {number[]}
 */
export function listStoryIndices(chatMessages, from, to) {
    const indices = [];
    const start = Math.max(0, from);
    const end = Math.min(chatMessages.length - 1, to);
    for (let index = start; index <= end; index++) {
        const msg = chatMessages[index];
        if (!msg || msg.is_system || isRejectedMessage(msg)) continue;
        if (!msg.mes || isMarkedOutOfCharacter(msg.mes)) continue;
        indices.push(index);
    }
    return indices;
}

/**
 * Message indices fed to the batch memory prompt: story messages plus user OOC
 * notes (so out-of-character corrections can retract stale facts).
 * @param {object[]} chatMessages
 * @param {number} from
 * @param {number} to
 * @returns {number[]}
 */
export function listBatchIndices(chatMessages, from, to) {
    const indices = [];
    const start = Math.max(0, from);
    const end = Math.min(chatMessages.length - 1, to);
    for (let index = start; index <= end; index++) {
        const msg = chatMessages[index];
        if (!msg || msg.is_system || isRejectedMessage(msg) || !msg.mes) continue;
        if (!msg.is_user && isMarkedOutOfCharacter(msg.mes)) continue;
        indices.push(index);
    }
    return indices;
}

/**
 * Whether a character is already covered by an enabled lorebook entry
 * (mentioned in the entry's comment/title or trigger keys). Characters with
 * their own lorebook entry don't need StoryArc to write a duplicate voice anchor.
 * @param {object} character
 * @param {object[]} lorebookEntries
 * @returns {boolean}
 */
export function isCoveredByLorebook(character, lorebookEntries = []) {
    const names = [character?.name, ...(character?.aliases || [])]
        .map(foldName)
        .filter(name => name.length >= 3);
    if (!names.length || !lorebookEntries?.length) return false;

    for (const entry of lorebookEntries) {
        if (!entry || entry.disable) continue;
        const comment = foldName(entry.comment || '');
        const keys = (entry.key || []).map(foldName);
        for (const name of names) {
            if (keys.includes(name)) return true;
            if (comment && isNameInText({ name, aliases: [] }, entry.comment)) return true;
        }
    }
    return false;
}

/**
 * Named characters eligible for their one-time voice/look anchor: at least
 * VOICE_ANCHOR_MIN_SCENES scenes seen, no anchor yet, and not already covered
 * by an enabled lorebook entry.
 * @param {object} ledger
 * @param {object[]} lorebookEntries
 * @returns {object[]}
 */
export function listVoiceAnchorCandidates(ledger, lorebookEntries = []) {
    return (ledger?.characters || []).filter(character =>
        String(character.name || '').trim()
        && !character.voiceAnchor
        && (character.scenesSeen || 0) >= VOICE_ANCHOR_MIN_SCENES
        && !isCoveredByLorebook(character, lorebookEntries),
    );
}

/**
 * Build template variables for `prompts/update-memory.txt`.
 * @param {object} input
 * @returns {Record<string, string>}
 */
export function buildMemoryBatchVariables({
    ledger,
    chatMessages,
    indices,
    lorebookEntries = [],
    withDetails = false,
    withAppearance = false,
}) {
    const castLines = (ledger?.characters || [])
        .filter(character => String(character.name || '').trim())
        .map(character => {
            const aliasNote = character.aliases?.length ? ` (aliases: ${character.aliases.join(', ')})` : '';
            const bits = [];
            if (character.voiceAnchor) bits.push(`anchor: "${character.voiceAnchor}"`);
            const detailKinds = [
                ...(withDetails ? DETAIL_KINDS : []),
                ...(withAppearance ? APPEARANCE_KINDS : []),
            ];
            for (const kind of detailKinds) {
                const value = currentDetailValue(character, kind);
                if (!value) continue;
                const text = typeof value === 'object' ? `${value.kind} of ${value.of}` : String(value);
                const lockTag = isDetailLockedByUser(character, kind) ? ' [locked]' : '';
                bits.push(`${kind}: ${text}${lockTag}`);
            }
            const detailNote = bits.length ? ` — ${bits.join('; ')}` : '';
            return `- [${character.id}] ${character.name}${aliasNote}${detailNote}`;
        });

    const factLines = (ledger?.facts || [])
        .filter(fact => !fact.public)
        .map(fact => {
            const holderNames = (fact.holders || [])
                .map(holder => ledger.characters.find(character => character.id === holder.characterId))
                .filter(Boolean)
                .map(character => characterDisplayName(ledger, character));
            return `- [${fact.id}] ${fact.text} (known to: ${holderNames.join(', ') || 'none'})`;
        });

    const candidates = listVoiceAnchorCandidates(ledger, lorebookEntries);
    const voiceAnchorBlock = candidates.length
        ? `== VOICE ANCHOR CANDIDATES (recurring characters needing a one-line voice & look anchor) ==\n${candidates.map(c => `- [${c.id}] ${c.name}`).join('\n')}\n\n`
        : '';

    const allowedKinds = [
        ...(withDetails ? DETAIL_KINDS : []),
        ...(withAppearance ? APPEARANCE_KINDS : []),
    ];
    const detailsInstructions = allowedKinds.length
        ? `   Allowed kinds: ${allowedKinds.join(', ')}. Record only facts explicitly stated in the window (for appearance, lasting physical traits only — never clothes).`
        : '   Character details and appearance tracking are currently off — return "details": [].';

    const messageLines = indices.map(index => {
        const msg = chatMessages[index];
        const speaker = msg.name || (msg.is_user ? 'User' : 'Narrator');
        return `[#${index}] ${speaker}:\n${withoutTaggedElements(msg.mes)}`;
    });

    return {
        CAST: castLines.join('\n') || '(none yet)',
        FACTS: factLines.join('\n') || '(none yet)',
        VOICE_ANCHOR_CANDIDATES: voiceAnchorBlock,
        DETAILS_INSTRUCTIONS: detailsInstructions,
        MESSAGES: messageLines.join('\n\n') || '(none)',
    };
}

/**
 * Apply the batch memory answer onto `ledger` in place.
 * @param {object} input
 * @returns {{ anchorsWritten: number, detailsWritten: number, factsAdded: number, holdersAdded: number, retracted: number, merges: number }}
 */
export function applyMemoryBatchAnswer({
    ledger,
    answer,
    windowEnd,
    windowEndId = undefined,
    lorebookEntries = [],
    withDetails = false,
    withAppearance = false,
}) {
    const counts = { anchorsWritten: 0, detailsWritten: 0, factsAdded: 0, holdersAdded: 0, retracted: 0, merges: 0 };

    // 1. Voice & look anchors (only for eligible candidates, written once).
    const eligibleIds = new Set(listVoiceAnchorCandidates(ledger, lorebookEntries).map(character => character.id));
    for (const entry of Array.isArray(answer.voiceAnchors) ? answer.voiceAnchors : []) {
        const id = String(entry?.id || '').trim();
        const anchor = String(entry?.anchor || '').trim();
        if (!eligibleIds.has(id) || !anchor) continue;
        const character = ledger.characters.find(candidate => candidate.id === id);
        if (!character || character.voiceAnchor) continue;
        character.voiceAnchor = anchor;
        counts.anchorsWritten++;
    }

    // 2. Details & appearance (named characters only, respecting user locks).
    const allowedKinds = new Set([
        ...(withDetails ? DETAIL_KINDS : []),
        ...(withAppearance ? APPEARANCE_KINDS : []),
    ]);
    for (const entry of Array.isArray(answer.details) ? answer.details : []) {
        const kind = String(entry?.kind || '').trim();
        if (!allowedKinds.has(kind)) continue;
        const character = findCharacterByRef(ledger, entry?.id);
        if (!character || !String(character.name || '').trim()) continue;
        if (isDetailLockedByUser(character, kind)) continue;

        let value = entry?.value;
        if (kind === 'status') {
            const clean = String(value || '').trim().toLowerCase();
            if (!DETAIL_STATUS_VALUES.includes(clean)) continue;
            value = clean;
        } else if (kind === 'relation') {
            if (typeof value === 'string') {
                value = value.trim();
            } else if (value && typeof value === 'object' && value.kind && value.of) {
                const target = findCharacterByRef(ledger, value.of);
                value = target ? { kind: String(value.kind).trim(), of: target.id } : String(value.kind).trim();
            } else {
                continue;
            }
            if (!value) continue;
        } else {
            value = String(value || '').trim();
            if (!value) continue;
        }

        const current = currentDetailValue(character, kind);
        if (JSON.stringify(current) === JSON.stringify(value)) continue;

        character.details = character.details || {};
        character.details[kind] = character.details[kind] || [];
        character.details[kind].push({
            value,
            at: windowEnd,
            ...(windowEndId ? { messageId: windowEndId } : {}),
        });
        counts.detailsWritten++;
    }

    // 3. Retracted facts.
    if (Array.isArray(answer.retracted) && answer.retracted.length > 0) {
        const retractIds = new Set(answer.retracted.map(id => String(id || '').trim()).filter(Boolean));
        const before = ledger.facts.length;
        ledger.facts = ledger.facts.filter(fact => !retractIds.has(fact.id));
        counts.retracted = before - ledger.facts.length;
    }

    // 4. Existing facts gaining new holders.
    for (const entry of Array.isArray(answer.holdersAdded) ? answer.holdersAdded : []) {
        const fact = ledger.facts.find(candidate => candidate.id === entry?.factId);
        if (!fact || !Array.isArray(entry.holders)) continue;
        const how = entry.how === HOLDER_HOW.told ? HOLDER_HOW.told : HOLDER_HOW.witnessed;
        const toldBy = entry.toldBy ? (findCharacterByRef(ledger, entry.toldBy)?.id ?? null) : null;
        let resolvedListener = false;
        for (const holderRef of entry.holders) {
            const { character } = ensureCharacterRecord(ledger, holderRef);
            if (!character) continue;
            resolvedListener = true;
            if (fact.holders.some(holder => holder.characterId === character.id)) continue;
            const isSpeaker = toldBy === character.id;
            fact.holders.push({
                characterId: character.id,
                how: isSpeaker ? HOLDER_HOW.witnessed : how,
                toldBy: isSpeaker ? null : toldBy,
                at: windowEnd,
                ...(windowEndId ? { messageId: windowEndId } : {}),
            });
            counts.holdersAdded++;
        }
        if (resolvedListener && how === HOLDER_HOW.told && toldBy && !fact.holders.some(holder => holder.characterId === toldBy)) {
            fact.holders.push({
                characterId: toldBy,
                how: HOLDER_HOW.witnessed,
                toldBy: null,
                at: windowEnd,
                ...(windowEndId ? { messageId: windowEndId } : {}),
            });
            counts.holdersAdded++;
        }
    }

    // 5. Newly learned restricted facts.
    for (const entry of Array.isArray(answer.learned) ? answer.learned : []) {
        const text = String(entry?.text || '').trim();
        if (!text || !Array.isArray(entry.holders) || entry.holders.length === 0) continue;
        // Skip exact case-insensitive duplicates of existing facts.
        const folded = foldName(text);
        if (ledger.facts.some(existing => foldName(existing.text) === folded)) continue;

        const how = entry.how === HOLDER_HOW.told ? HOLDER_HOW.told : HOLDER_HOW.witnessed;
        const toldBy = entry.toldBy ? (findCharacterByRef(ledger, entry.toldBy)?.id ?? null) : null;
        const holders = [];
        const seenIds = new Set();
        for (const holderRef of entry.holders) {
            const { character } = ensureCharacterRecord(ledger, holderRef);
            if (!character || seenIds.has(character.id)) continue;
            seenIds.add(character.id);
            const isSpeaker = toldBy === character.id;
            holders.push({
                characterId: character.id,
                how: isSpeaker ? HOLDER_HOW.witnessed : how,
                toldBy: isSpeaker ? null : toldBy,
                at: windowEnd,
                ...(windowEndId ? { messageId: windowEndId } : {}),
            });
        }
        if (holders.length === 0) continue;
        if (how === HOLDER_HOW.told && toldBy && !seenIds.has(toldBy)) {
            seenIds.add(toldBy);
            holders.push({
                characterId: toldBy,
                how: HOLDER_HOW.witnessed,
                toldBy: null,
                at: windowEnd,
                ...(windowEndId ? { messageId: windowEndId } : {}),
            });
        }
        ledger.facts.push({
            id: uuidv4().slice(0, 8),
            text,
            public: false,
            holders,
        });
        counts.factsAdded++;
    }

    // 6. Duplicate character merges.
    for (const entry of Array.isArray(answer.merges) ? answer.merges : []) {
        const keep = findCharacterByRef(ledger, entry?.keep);
        const merge = findCharacterByRef(ledger, entry?.merge);
        if (!keep || !merge || keep.id === merge.id) continue;
        const merged = mergeCharacters(ledger, keep.id, merge.id);
        if (merged.error) continue;
        Object.assign(ledger, merged.ledger);
        counts.merges++;
    }

    return counts;
}

// ─── Depth-1 Narrator Injection ───

/**
 * Build the compact, cache-safe depth-1 knowledge block for the narrator:
 * - Present named characters (voice/look anchor, appearance, details, intersected `Has met:`)
 * - Talked-about named characters mentioned in the last 2 messages (details, intersected `Has met:`)
 * - Slim restricted facts (strictly non-public, skipping already-shared recaps from the
 *   last 10 messages, hard-capped to `KNOWLEDGE_BLOCK_BUDGET` tokens)
 *
 * @param {object|null} ledger
 * @param {object[]} [chatMessages=[]]
 * @param {boolean} [withDetails=false]
 * @param {boolean} [withAppearance=false]
 * @param {number} [tokenBudget=KNOWLEDGE_BLOCK_BUDGET]
 * @returns {string}
 */
export function buildKnowledgeBlock(
    ledger,
    chatMessages = [],
    withDetails = false,
    withAppearance = false,
    tokenBudget = KNOWLEDGE_BLOCK_BUDGET,
) {
    if (!ledger?.characters?.length) return '';

    const presentIds = (ledger.scene?.present || [])
        .filter(id => ledger.characters.some(character => character.id === id && String(character.name || '').trim()));

    const recentText = recentMessagesText(chatMessages, 2);
    const uniqueSurnames = buildUniqueSurnamesMap(ledger.characters);
    const talkedAboutIds = [];
    for (const character of ledger.characters) {
        if (!String(character.name || '').trim()) continue;
        if (presentIds.includes(character.id)) continue;
        if (isTalkedAboutInText(character, recentText, uniqueSurnames)) talkedAboutIds.push(character.id);
    }

    const coveredIds = [...presentIds, ...talkedAboutIds];
    if (coveredIds.length === 0) return '';

    const coveredSet = new Set(coveredIds);
    const presentSet = new Set(presentIds);
    const meetingsByChar = buildMeetingsMap(ledger);

    // Build character sections (present first, then talked-about).
    // Canonical name only — never broadcast aliases/secret handles at depth 1.
    const sections = [WHO_KNOWS_WHAT_HEADER];
    for (const id of coveredIds) {
        const character = ledger.characters.find(candidate => candidate.id === id);
        if (!character) continue;
        const isPresent = presentSet.has(id);
        const lines = [`${character.name.toUpperCase()} (${isPresent ? 'present' : 'talked about'})`];

        if (isPresent && character.voiceAnchor) {
            lines.push(`Voice & look: ${character.voiceAnchor}`);
        }
        if (withDetails) {
            const details = characterDetailTexts(ledger, character);
            const parts = Object.entries(details).map(([kind, text]) => `${kind}: ${text}`);
            if (parts.length) lines.push(`Details: ${parts.join('; ')}`);
        }
        if (isPresent && withAppearance) {
            const appearance = characterAppearanceTexts(character);
            const parts = Object.entries(appearance).map(([kind, text]) => `${kind}: ${text}`);
            if (parts.length) lines.push(`Appearance: ${parts.join('; ')}`);
        }

        // Emit `Has met:` only when there is an asymmetry in coveredIds (some
        // covered character has met part of the group and not others, e.g. a
        // talked-about stranger). Omit when everyone covered has met everyone else.
        const metSet = meetingsByChar.get(id) || new Set();
        const otherCoveredIds = coveredIds.filter(otherId => otherId !== id);
        const metHere = otherCoveredIds
            .filter(otherId => metSet.has(otherId))
            .map(otherId => ledger.characters.find(candidate => candidate.id === otherId)?.name)
            .filter(Boolean);
        if (metHere.length > 0 && metHere.length < otherCoveredIds.length) {
            lines.push(`Has met: ${metHere.join(', ')}`);
        }

        sections.push(lines.join('\n'));
    }

    // Select slim restricted facts relevant to covered characters.
    const chatLength = chatMessages.length;
    const recentCutoff = chatLength - RECENT_SHARED_SKIP_WINDOW;

    // Newest-first so budget trimming keeps the most recent/relevant secrets.
    const candidateFacts = (ledger.facts || [])
        .filter(fact => !fact.public && Array.isArray(fact.holders) && fact.holders.length > 0)
        .filter(fact => fact.holders.some(holder => coveredSet.has(holder.characterId)))
        .filter(fact => !isRecentSharedRecap(fact, presentIds, recentCutoff))
        .sort((first, second) => latestHolderAt(second) - latestHolderAt(first));

    const baseText = sections.join('\n\n');
    if (candidateFacts.length === 0) return baseText;

    const factsHeader = 'WHAT THE CHARACTERS HERE KNOW';

    // Narrow collapse: when 2+ characters are covered and ONLY ONE of them holds
    // any restricted facts (every other present or talked-about character holds
    // zero), collapse the off-scene fact wall into one plain boundary line.
    const coveredHolders = coveredIds.filter(id =>
        candidateFacts.some(fact => fact.holders.some(holder => holder.characterId === id))
    );
    if (coveredIds.length >= 2 && coveredHolders.length === 1) {
        const soleHolder = ledger.characters.find(candidate => candidate.id === coveredHolders[0]);
        const otherNames = coveredIds
            .filter(id => id !== coveredHolders[0])
            .map(id => ledger.characters.find(candidate => candidate.id === id))
            .filter(Boolean)
            .map(character => characterDisplayName(ledger, character));
        if (soleHolder && otherNames.length > 0) {
            const joinedOthers = otherNames.length === 1
                ? otherNames[0]
                : `${otherNames.slice(0, -1).join(', ')} and ${otherNames[otherNames.length - 1]}`;
            const verb = otherNames.length === 1 ? 'knows' : 'know';
            const soleName = characterDisplayName(ledger, soleHolder);
            return `${baseText}\n\n${factsHeader}\n- ${joinedOthers} ${verb} none of ${soleName}'s restricted facts.`;
        }
    }

    const factLines = [];
    for (const fact of candidateFacts) {
        const holderNames = fact.holders
            .map(holder => ledger.characters.find(character => character.id === holder.characterId))
            .filter(Boolean)
            .map(character => characterDisplayName(ledger, character));
        if (holderNames.length === 0) continue;
        const joined = holderNames.length === 1
            ? holderNames[0]
            : `${holderNames.slice(0, -1).join(', ')} and ${holderNames[holderNames.length - 1]}`;
        factLines.push(`- ${fact.text}${KNOWLEDGE_HOLDERS_MARK}${joined}`);
    }

    if (factLines.length === 0) return baseText;

    // Fit fact lines inside the strict token budget.
    const keptFacts = [];
    for (const line of factLines) {
        const candidateBlock = `${baseText}\n\n${factsHeader}\n${[...keptFacts, line].join('\n')}`;
        if (estimateTokens(candidateBlock) > tokenBudget) break;
        keptFacts.push(line);
    }

    if (keptFacts.length === 0) return baseText;
    return `${baseText}\n\n${factsHeader}\n${keptFacts.join('\n')}`;
}

/**
 * Whether a non-secret, non-user fact is a recent recap that every currently
 * present character already holds within the last 10 messages (already verbatim
 * in the chat window). Asymmetric facts (where someone present does NOT know)
 * are always kept to prevent omniscience.
 * @param {object} fact
 * @param {string[]} presentIds
 * @param {number} recentCutoff
 * @returns {boolean}
 */
function isRecentSharedRecap(fact, presentIds, recentCutoff) {
    if (fact.secret) return false;
    if (fact.holders.some(holder => holder.at === null || holder.at === undefined || holder.how === HOLDER_HOW.user)) {
        return false;
    }
    if (presentIds.length < 2) return false;
    const allHoldersRecent = fact.holders.every(holder => typeof holder.at === 'number' && holder.at >= recentCutoff);
    if (!allHoldersRecent) return false;
    const holderSet = new Set(fact.holders.map(holder => holder.characterId));
    return presentIds.every(id => holderSet.has(id));
}

/**
 * Latest message index among a fact's holders (Infinity for user/plan facts so
 * they sort ahead of older story facts).
 * @param {object} fact
 * @returns {number}
 */
function latestHolderAt(fact) {
    let latest = -1;
    for (const holder of fact.holders || []) {
        if (holder.at === null || holder.at === undefined) return Infinity;
        if (holder.at > latest) latest = holder.at;
    }
    return latest;
}

/**
 * Build adjacency map of who has shared a scene with whom from `ledger.meetings`.
 * @param {object} ledger
 * @returns {Map<string, Set<string>>}
 */
function buildMeetingsMap(ledger) {
    const map = new Map();
    const sources = Array.isArray(ledger.meetings) && ledger.meetings.length > 0
        ? ledger.meetings
        : [...(ledger.sceneHistory || []), ledger.scene].filter(Boolean);
    for (const scene of sources) {
        const present = scene?.present || [];
        if (present.length < 2) continue;
        for (const id of present) {
            if (!map.has(id)) map.set(id, new Set());
            const set = map.get(id);
            for (const otherId of present) {
                if (otherId !== id) set.add(otherId);
            }
        }
    }
    return map;
}

/**
 * Concatenated prose of the last `count` non-system, non-rejected messages.
 * @param {object[]} chatMessages
 * @param {number} count
 * @returns {string}
 */
function recentMessagesText(chatMessages, count) {
    const texts = [];
    for (let index = chatMessages.length - 1; index >= 0 && texts.length < count; index--) {
        const msg = chatMessages[index];
        if (!msg || msg.is_system || isRejectedMessage(msg)) continue;
        texts.push(withoutTaggedElements(msg.mes));
    }
    return texts.join('\n');
}

/** Trailing name suffixes that are not surnames. */
const NAME_SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'esq', 'phd', 'md']);

/**
 * Map each character id to their unambiguous surname (if any): a surname that
 * appears in no other character's name or aliases across the ledger (shared
 * name words like two relatives' surname are excluded).
 * @param {object[]} ledgerCharacters
 * @returns {Map<string, string>}
 */
function buildUniqueSurnamesMap(ledgerCharacters) {
    const wordCounts = new Map();
    const surnameByChar = new Map();

    for (const character of ledgerCharacters || []) {
        if (!String(character?.name || '').trim()) continue;
        const surname = extractSurname(character.name);
        if (surname) surnameByChar.set(character.id, surname);

        const seenFolded = new Set();
        for (const source of [character.name, ...(character.aliases || [])]) {
            for (const rawToken of String(source || '').split(/[\s,]+/)) {
                const cleaned = rawToken.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
                if (cleaned.length < 3) continue;
                const folded = cleaned.toLowerCase();
                if (seenFolded.has(folded)) continue;
                seenFolded.add(folded);
                wordCounts.set(folded, (wordCounts.get(folded) || 0) + 1);
            }
        }
    }

    const uniqueByChar = new Map();
    for (const [id, surname] of surnameByChar) {
        if (wordCounts.get(surname.toLowerCase()) === 1) {
            uniqueByChar.set(id, surname);
        }
    }
    return uniqueByChar;
}

/**
 * Extract the surname from a multi-word canonical character name: supports
 * standard `"Vera Savarin"` / `"Dr. H. Brenner"` and comma-inverted `"Kranz, D."`.
 * Returns `''` for single-word names (already handled by `isNameInText`).
 * @param {string} name
 * @returns {string}
 */
function extractSurname(name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) return '';
    const commaIndex = trimmed.indexOf(',');
    if (commaIndex > 0) {
        const beforeComma = trimmed.slice(0, commaIndex).trim().split(/\s+/).at(-1) || '';
        const cleaned = beforeComma.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
        return cleaned.length >= 3 && !NAME_SUFFIXES.has(cleaned.toLowerCase()) ? cleaned : '';
    }
    const tokens = trimmed.split(/\s+/)
        .map(token => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
        .filter(Boolean);
    if (tokens.length < 2) return '';
    let last = tokens[tokens.length - 1];
    if (NAME_SUFFIXES.has(last.toLowerCase()) && tokens.length >= 3) {
        last = tokens[tokens.length - 2];
    }
    return last.length >= 3 && !NAME_SUFFIXES.has(last.toLowerCase()) ? last : '';
}

/**
 * Whether `character` is named in `text` by full name, alias, or an
 * unambiguous surname (e.g. `"Dr. Savarin"` for `"Vera Savarin"`).
 * @param {object} character
 * @param {string} text
 * @param {Map<string, string>} uniqueSurnames
 * @returns {boolean}
 */
function isTalkedAboutInText(character, text, uniqueSurnames) {
    if (isNameInText(character, text)) return true;
    const surname = uniqueSurnames.get(character.id);
    if (!surname) return false;
    return isNameInText({ name: '', aliases: [surname] }, text);
}
