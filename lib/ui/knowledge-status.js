/**
 * @file The knowledge tracker's status line in the settings drawer
 * @module ui/knowledge-status
 *
 * Shared by index.js, settings-panel.js, and knowledge-popup.js so all three
 * can refresh the drawer's status line without an import cycle.
 */

import { isKnowledgeTrackerEnabled, getKnowledgeLedger } from '../core/settings.js';

/**
 * Show in the status line at which message the current chat's knowledge ledger
 * was last updated (and last batch memory pass), or that the tracker is off.
 */
export function updateKnowledgeStatus() {
    const $status = $('#story-arc-knowledge-status');
    if (!$status.length) return;

    if (!isKnowledgeTrackerEnabled()) {
        $status.text('Knowledge tracker is off.');
        return;
    }
    const ledger = getKnowledgeLedger();
    if (ledger.lastUpdatedAt === null || ledger.lastUpdatedAt === undefined) {
        $status.text('Cast & facts empty: not updated yet.');
        return;
    }
    const batchNote = typeof ledger.lastBatchAt === 'number' ? ` · memory batch #${ledger.lastBatchAt}` : '';
    $status.text(`Watched through #${ledger.lastUpdatedAt}${batchNote}.`);
}
