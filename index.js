/**
 * Story Arc Extension for SillyTavern
 * Plans new story arcs for existing long-running stories using lorebook,
 * chat history, and summaries as context.
 */
import {
    eventSource,
    event_types,
    setExtensionPrompt,
    chat,
    saveMetadata,
} from '/script.js';

import { loadSettings, isEnabled, ensureChatState } from './lib/core/settings.js';
import { getArcs, getActiveArcs } from './lib/planning/storage.js';
import { listStoryArcPrompts, noteGenerationType, saveLastSent, dropLastSentPastEnd } from './lib/injection/narrator-prompts.js';
import { stampPromptMessages } from './lib/injection/stamping.js';
import { watchAfterReply, rollBackWatcherFrom, watchAfterSwipe, watchAfterEdit } from './lib/knowledge/reply-watcher.js';
import { maybeRunMemoryBatch } from './lib/knowledge/memory-batch.js';
import { parseSignals, stripSignalsFromMessage, processSignalResults, flushPendingMarks, dropPendingMarksFrom, scrubArcInternals, promoteNextBeats } from './lib/injection/signals.js';
import { reopenCompletionsFrom, removeRulingsFrom } from './lib/planning/beat-completion.js';
import { renderSettingsPanel, setupSettingsPanelEvents } from './lib/ui/settings-panel.js';
import { updateKnowledgeStatus } from './lib/ui/knowledge-status.js';
import { describeStoredPrompts, refreshPromptsDrawer } from './lib/ui/prompts.js';
import { registerWandMenuEntry } from './lib/ui/wand-menu.js';
import { closeReplanNotices, pruneReplanNotices, syncReplanNotices, updateProgress } from './lib/ui/progress.js';
import { closeWizard, isWizardOpen, showWizard } from './lib/ui/wizard.js';
import { addRejectMenuEntry, closeRewriteOffer, showRewriteOffer } from './lib/ui/rejection-popup.js';
import { clearMarksOfShownMessages } from './lib/knowledge/rejection.js';

// ─── Event Handlers ─────────────────────────────────────────────────────────

/**
 * Before each LLM call: note the generation's type for the record of the
 * send, and inject active arc plans and the depth-1 knowledge block.
 * @param {string} type
 * @param {object} options
 * @param {boolean} dryRun
 */
async function onGenerationStarted(type, options, dryRun) {
    noteGenerationType(type, dryRun);
    injectStoryArcPrompts();
}

/**
 * Set every Story Arc prompt from the current chat and arc state.
 * Every key is set, empty when its part is off, so no earlier text lingers.
 * Exported for tests.
 */
export function injectStoryArcPrompts() {
    for (const prompt of listStoryArcPrompts()) {
        setExtensionPrompt(prompt.key, prompt.text, prompt.position, prompt.depth, false, prompt.role);
    }
}

/**
 * Last stop before the request goes out: stamp user messages with arc counters,
 * then record what Story Arc sent for the sent-view popup.
 * Exported for tests.
 * @param {{ chat: Array<object>, dryRun: boolean }} eventData
 */
export function onChatCompletionPromptReady(eventData) {
    if (eventData?.dryRun || !isEnabled()) return;
    const arcs = getActiveArcs();
    if (arcs.length) stampPromptMessages(eventData.chat, arcs);
    saveLastSent(eventData.chat);
}

/**
 * After the AI responds: parse and strip ARC_SIGNAL markers (PLANTED/FIRED),
 * flush pending marks, scrub any leaked arc ids, and run the two-cadence
 * background pipeline (per-reply watcher, then ~10-msg settled-text batch).
 */
async function onMessageReceived(messageIndex) {
    if (!isEnabled()) return;

    const message = chat[messageIndex];
    if (!message?.mes) return;
    await clearMarksOfShownMessages();

    const activeArcs = getActiveArcs();
    const signals = parseSignals(message.mes);
    if (signals.length) {
        stripSignalsFromMessage(messageIndex);
        await processSignalResults(signals, activeArcs, messageIndex);
        updateProgress();
        await saveMetadata();
    }

    await flushPendingMarks(messageIndex, false);
    scrubArcInternals(messageIndex, getArcs());

    // Process A (per-reply watcher), followed sequentially by Process B
    // (10-message settled-text batch memory) so the tracker profile handles
    // one call at a time. Not awaited: must not block the UI.
    const watchPromise = watchAfterReply(messageIndex);
    handleWatchResult(watchPromise, 'Reply watcher failed:');
    watchPromise
        .then(() => maybeRunMemoryBatch())
        .then(batchUpdated => {
            if (batchUpdated) updateKnowledgeStatus();
        })
        .catch(err => console.warn('[Story Arc] Memory batch failed:', err));
}

/** Open the Re-plan wizard from a toast only when no wizard is already open. */
function openReplanFromNotice(arcId) {
    if (isWizardOpen()) return;
    return showWizard(arcId);
}

/**
 * Refresh UI after an unawaited watcher promise settles.
 * @param {Promise<import('./lib/knowledge/reply-watcher.js').WatchResult>} watchPromise
 * @param {string} failureText
 */
function handleWatchResult(watchPromise, failureText) {
    watchPromise
        .then(({ ledgerChanged, beatsChanged, rewriteOffer }) => {
            if (ledgerChanged) updateKnowledgeStatus();
            if (beatsChanged) updateProgress();
            if (isEnabled()) syncReplanNotices(openReplanFromNotice);
            if (rewriteOffer) return showRewriteOffer(rewriteOffer);
        })
        .catch(err => console.warn(`[Story Arc] ${failureText}`, err));
}

/**
 * After the user sends a message: activate the next beat in any episode that
 * currently has none active.
 */
async function onUserMessageRendered() {
    if (!isEnabled()) return;

    const activeArcs = getActiveArcs();
    const promoted = await promoteNextBeats(activeArcs);
    if (promoted) {
        updateProgress();
        await saveMetadata();
    }
}

/**
 * After messages were deleted (including regenerate deleting the old reply):
 * drop queued marks, reopen completed beats, roll back watcher state, and
 * rebuild prompts before the next generation runs.
 * Exported for tests.
 * @param {number} chatLength
 */
export async function onMessageDeleted(chatLength) {
    closeRewriteOffer();
    const marksDropped = dropPendingMarksFrom(chatLength);
    const completionsReopened = reopenCompletionsFrom(chatLength);
    const rulingsRemoved = removeRulingsFrom(chatLength);
    pruneReplanNotices();
    if (completionsReopened || rulingsRemoved) updateProgress();
    if (marksDropped || completionsReopened || rulingsRemoved) await saveMetadata();
    if (await rollBackWatcherFrom(chatLength)) updateKnowledgeStatus();

    injectStoryArcPrompts();
}

/**
 * When the user swipes a reply: drop its queued marks, reopen its beats, and
 * roll back / re-watch the swiped slot.
 * Exported for tests.
 * @param {number} messageIndex
 */
export async function onMessageSwiped(messageIndex) {
    closeRewriteOffer();
    const swipedIndex = Number(messageIndex);
    const marksDropped = dropPendingMarksFrom(swipedIndex);
    const completionsReopened = reopenCompletionsFrom(swipedIndex);
    pruneReplanNotices();
    if (completionsReopened) updateProgress();
    if (marksDropped || completionsReopened) await saveMetadata();
    handleWatchResult(watchAfterSwipe(swipedIndex), 'Watcher rollback after swipe failed:');
}

/**
 * After the user edited a message: re-watch if its text changed.
 * @param {number} messageIndex
 */
function onMessageEdited(messageIndex) {
    handleWatchResult(watchAfterEdit(Number(messageIndex)), 'Watcher update after edit failed:');
}

/**
 * When switching chats: close open dialogs, initialize/migrate chat state,
 * clean up anything past the loaded chat's end, and refresh drawer displays.
 */
async function onChatChanged() {
    closeWizard();
    closeRewriteOffer();
    closeReplanNotices();
    ensureChatState();
    await clearMarksOfShownMessages();
    const completionsReopened = reopenCompletionsFrom(chat.length);
    const rulingsRemoved = removeRulingsFrom(chat.length);
    const lastSentDropped = dropLastSentPastEnd(chat.length);
    if (completionsReopened || rulingsRemoved || lastSentDropped) await saveMetadata();
    updateProgress();
    if (isEnabled()) syncReplanNotices(openReplanFromNotice);
    await rollBackWatcherFrom(chat.length);
    updateKnowledgeStatus();
}

// ─── Extension Entry Point ──────────────────────────────────────────────────

jQuery(async () => {
    loadSettings();

    const settingsPanelHtml = renderSettingsPanel();
    $('#extensions_settings2').append(settingsPanelHtml);
    setupSettingsPanelEvents();
    describeStoredPrompts()
        .then(refreshPromptsDrawer)
        .catch(err => console.error('[Story Arc] Could not describe the prompts for the drawer:', err));

    registerWandMenuEntry();
    addRejectMenuEntry();

    eventSource.on(event_types.GENERATION_STARTED, onGenerationStarted);
    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, onChatCompletionPromptReady);
    eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
    eventSource.on(event_types.USER_MESSAGE_RENDERED, onUserMessageRendered);
    eventSource.on(event_types.MESSAGE_DELETED, onMessageDeleted);
    eventSource.on(event_types.MESSAGE_SWIPED, onMessageSwiped);
    eventSource.on(event_types.MESSAGE_EDITED, onMessageEdited);
    eventSource.on(event_types.MESSAGE_UPDATED, onMessageEdited);
    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);

    ensureChatState();
    updateProgress();
    if (isEnabled()) syncReplanNotices(openReplanFromNotice);

    console.log('[Story Arc] Extension loaded');
});
