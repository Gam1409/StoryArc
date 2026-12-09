/**
 * @file The knowledge tracker's status line in the settings drawer
 * @module ui/knowledge-status
 *
 * Shared by index.js, settings-panel.js, and knowledge-popup.js so all three
 * can refresh the drawer's status line without an import cycle.
 */

import { uiLabel, uiFormat } from './i18n.js';
import { isKnowledgeTrackerEnabled, getKnowledgeLedger } from '../core/settings.js';

/**
 * Show in the status line at which message the current chat's knowledge ledger
 * was last updated (and last batch memory pass), or that the tracker is off.
 */
export function updateKnowledgeStatus() {
    const $status = $('#story-arc-knowledge-status');
    if (!$status.length) return;

    if (!isKnowledgeTrackerEnabled()) {
        $status.text(uiLabel("Knowledge tracker is off."));
        return;
    }
    const ledger = getKnowledgeLedger();
    if (ledger.lastUpdatedAt === null || ledger.lastUpdatedAt === undefined) {
        $status.text(uiLabel("Cast & facts empty: not updated yet."));
        return;
    }
    const batchNote = typeof ledger.lastBatchAt === 'number' ? uiFormat` · memory batch #${ledger.lastBatchAt}` : '';
    $status.text(uiFormat`Watched through #${ledger.lastUpdatedAt}${batchNote}.`);
}
