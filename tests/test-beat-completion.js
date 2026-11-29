import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { completeBeats, reopenCompletionsFrom, reopenCompletionsAt, setBeatStatusByHand } from '../lib/planning/beat-completion.js';
import { completeBeat } from '../lib/planning/arc-edit.js';
import { processSignalResults, promoteNextBeats } from '../lib/injection/signals.js';
import { chat, chat_metadata } from './mocks/st-mocks.js';
import { isStallNudgeShown } from '../lib/ui/progress.js';
import { resumeArc } from '../lib/injection/clock.js';

/** Put the arcs into chat_metadata as they are; returns the stored arcs. */
function storeArcs(...arcs) {
    chat_metadata.story_arc = { version: 1, arcs, settings: {} };
    return arcs;
}

/** Replace the chat with `length` messages carrying the message ids m0, m1, … */
function chatWithIds(length) {
    chat.length = 0;
    for (let index = 0; index < length; index++) {
        chat.push({ mes: `message ${index}`, extra: { story_arc_message_id: `m${index}` } });
    }
}

/**
 * An episode at messageStart 2: b1 active, b2 locked until b1, b3 pending,
 * b4 optional.
 */
function episode() {
    return {
        id: 'epi00001-full-id',
        title: 'Test Episode',
        tier: 'episode',
        focus: 'normal',
        status: 'active',
        messageStart: 2,
        lastFulfilledAt: 2,
        estimatedLength: 20,
        beats: [
            { id: 'b1', intention: 'first', status: 'active', unlockAfter: [], optional: false },
            { id: 'b2', intention: 'second', status: 'locked', unlockAfter: ['b1'], optional: false },
            { id: 'b3', intention: 'third', status: 'pending', unlockAfter: [], optional: false },
            { id: 'b4', intention: 'extra', status: 'pending', unlockAfter: [], optional: true },
        ],
    };
}

/** An act at messageStart 2 with three active milestones. */
function act() {
    return {
        id: 'act00001-full-id',
        title: 'Test Act',
        tier: 'act',
        focus: 'normal',
        status: 'active',
        messageStart: 2,
        lastFulfilledAt: 2,
        estimatedLength: 60,
        beats: [
            { id: 'm1', intention: 'one', status: 'active', unlockAfter: [], optional: false },
            { id: 'm2', intention: 'two', status: 'active', unlockAfter: [], optional: false },
            { id: 'm3', intention: 'three', status: 'active', unlockAfter: [], optional: false },
        ],
    };
}

function statuses(arc) {
    return arc.beats.map(beat => beat.status);
}

beforeEach(() => {
    chatWithIds(8);
});

describe('completeBeats — rules', () => {
    it('completes an active beat and promotes nothing', async () => {
        const [arc] = storeArcs(episode());
        const result = await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 5 }], [arc]);
        assert.deepEqual(result, { updated: true, completedBeats: ['b1'] });
        // b2 unlocks to pending, b3 stays pending: no beat is active until the user's turn.
        assert.deepEqual(statuses(arc), ['completed', 'pending', 'pending', 'pending']);
        assert.equal(arc.lastFulfilledAt, 5);
    });

    it('ignores pending, locked and unknown beats, unknown arcs and arcs that are not active', async () => {
        const [arc, finished] = storeArcs(episode(), { ...act(), status: 'completed' });
        const result = await completeBeats([
            { arcId: 'epi00001', beatId: 'b3', at: 5 },
            { arcId: 'epi00001', beatId: 'b2', at: 5 },
            { arcId: 'epi00001', beatId: 'ghost', at: 5 },
            { arcId: 'zzz99999', beatId: 'b1', at: 5 },
            { arcId: 'act00001', beatId: 'm1', at: 5 },
        ], [arc, finished]);
        assert.deepEqual(result, { updated: false, completedBeats: [] });
        assert.deepEqual(statuses(arc), ['active', 'locked', 'pending', 'pending']);
        assert.deepEqual(statuses(finished), ['active', 'active', 'active']);
        assert.equal(arc.lastFulfilledAt, 2);
    });

    it('takes one completion per arc per message, the first in the list', async () => {
        const [arc] = storeArcs(act());
        const result = await completeBeats([
            { arcId: 'act00001', beatId: 'm2', at: 5 },
            { arcId: 'act00001', beatId: 'm1', at: 5 },
            { arcId: 'act00001', beatId: 'm3', at: 6 },
        ], [arc]);
        assert.deepEqual(result.completedBeats, ['m2', 'm3']);
        // m2 skipped m1, so the second claim at message 5 found it closed anyway.
        assert.deepEqual(statuses(arc), ['skipped', 'completed', 'completed']);
        assert.equal(arc.lastFulfilledAt, 6);
    });

    it('lets two arcs each complete a beat in the same message', async () => {
        const [first, second] = storeArcs(episode(), act());
        const result = await completeBeats([
            { arcId: 'epi00001', beatId: 'b1', at: 5 },
            { arcId: 'act00001', beatId: 'm1', at: 5 },
        ], [first, second]);
        assert.deepEqual(result.completedBeats, ['b1', 'm1']);
    });

    it('auto-completes an episode when no non-optional beat is left', async () => {
        const arc = episode();
        arc.beats[0].status = 'completed';
        arc.beats[1].status = 'completed';
        arc.beats[2].status = 'active';
        storeArcs(arc);
        await completeBeats([{ arcId: 'epi00001', beatId: 'b3', at: 6 }], [arc]);
        assert.equal(arc.status, 'completed');
    });

    it('marks an act readyToClose instead of auto-closing when the last milestone completes', async () => {
        const arc = act();
        arc.beats[0].status = 'completed';
        arc.beats[1].status = 'completed';
        storeArcs(arc);
        await completeBeats([{ arcId: 'act00001', beatId: 'm3', at: 6 }], [arc]);
        assert.equal(arc.status, 'active');
        assert.equal(arc.readyToClose, true);
    });

    it('leaves the arc active while a non-optional beat is open', async () => {
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 5 }], [arc]);
        assert.equal(arc.status, 'active');
    });
});

describe('completeBeats — completion record', () => {
    it('records the message index, its message id and what reopening undoes', async () => {
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 5 }], [arc]);
        assert.deepEqual(arc.beats[0].completion, {
            at: 5,
            messageId: 'm5',
            unlocked: ['b2'],
            skipped: [],
            arcCompleted: false,
            lastFulfilledBefore: 2,
        });
    });

    it('records arcCompleted for an episode and arcReadyToClose for an act', async () => {
        const epi = episode();
        epi.beats[0].status = 'completed';
        epi.beats[1].status = 'completed';
        epi.beats[2].status = 'active';
        const a = act();
        a.beats[0].status = 'completed';
        a.beats[1].status = 'completed';
        storeArcs(epi, a);
        await completeBeats([
            { arcId: 'epi00001', beatId: 'b3', at: 6 },
            { arcId: 'act00001', beatId: 'm3', at: 6 },
        ], [epi, a]);
        assert.equal(epi.beats[2].completion.arcCompleted, true);
        assert.equal(a.beats[2].completion.arcCompleted, false);
        assert.equal(a.beats[2].completion.arcReadyToClose, true);
    });

    it('names a message without a Story Arc message id by index only, and gives it none', async () => {
        chat[5] = { mes: 'a reply from a chat with the tracker off' };
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 5 }], [arc]);
        assert.deepEqual(arc.beats[0].completion, {
            at: 5,
            unlocked: ['b2'],
            skipped: [],
            arcCompleted: false,
            lastFulfilledBefore: 2,
        });
        assert.equal(chat[5].extra, undefined);
    });

    it('names a hidden message by index only', async () => {
        chat[5] = { mes: 'hidden', is_system: true };
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 5 }], [arc]);
        assert.equal(arc.beats[0].completion.at, 5);
        assert.equal('messageId' in arc.beats[0].completion, false);
        assert.equal(chat[5].extra, undefined);
    });

    it('records nothing without a message index', async () => {
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1' }], [arc]);
        assert.equal(arc.beats[0].status, 'completed');
        assert.equal(arc.beats[0].completion, undefined);
    });
});

describe('reopenCompletionsFrom — which completions', () => {
    it('reopens a completion in a deleted message (regeneration deletes the last reply)', async () => {
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 7 }], [arc]);
        chat.length = 7;

        assert.equal(reopenCompletionsFrom(7), true);
        assert.deepEqual(statuses(arc), ['active', 'locked', 'pending', 'pending']);
        assert.equal(arc.beats[0].completion, undefined);
        assert.equal(arc.lastFulfilledAt, 2);
    });

    it('reopens a completion in the swiped message', async () => {
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 7 }], [arc]);
        // The swiped message stays in the chat, with its message id until the ledger takes it.
        assert.equal(reopenCompletionsFrom(7), true);
        assert.equal(arc.beats[0].status, 'active');
    });

    it('reopens a completion past the end of a loaded branch and keeps an earlier one', async () => {
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 3 }], [arc]);
        await completeBeats([{ arcId: 'act00001', beatId: 'm2', at: 6 }], [arc]);
        chatWithIds(5);

        assert.equal(reopenCompletionsFrom(5), true);
        assert.deepEqual(statuses(arc), ['completed', 'active', 'active']);
        assert.equal(arc.lastFulfilledAt, 3);
    });

    it('follows a message id when a message before it is deleted, and reopens the deleted one', async () => {
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 3 }], [arc]);
        await completeBeats([{ arcId: 'act00001', beatId: 'm2', at: 6 }], [arc]);
        chat.splice(3, 1);

        assert.equal(reopenCompletionsFrom(chat.length), true);
        assert.deepEqual(statuses(arc), ['active', 'completed', 'active']);
        assert.equal(arc.beats[1].completion.at, 5);
        assert.equal(arc.beats[1].completion.messageId, 'm6');
        assert.equal(arc.lastFulfilledAt, 5);
    });

    it('reopens a completion without a message id by the index rule only', async () => {
        chat[6] = { mes: 'a reply from a chat with the tracker off' };
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 6 }], [arc]);

        // A deletion before it does not move it: `at` stays 6.
        chat.splice(2, 1);
        assert.equal(reopenCompletionsFrom(chat.length), false);
        assert.equal(arc.beats[0].completion.at, 6);

        // A swipe of index 6 (or a deletion from 6 on) reopens it.
        assert.equal(reopenCompletionsFrom(6), true);
        assert.equal(arc.beats[0].status, 'active');
    });

    it('changes nothing when every recorded message is still there', async () => {
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 3 }], [arc]);
        assert.equal(reopenCompletionsFrom(8), false);
        assert.equal(arc.beats[0].status, 'completed');
        assert.equal(arc.lastFulfilledAt, 3);
    });

    it('never touches a completion without a record', () => {
        const arc = act();
        arc.beats[0].status = 'completed';
        arc.lastFulfilledAt = 7;
        storeArcs(arc);
        chat.length = 3;

        assert.equal(reopenCompletionsFrom(3), false);
        assert.equal(arc.beats[0].status, 'completed');
        assert.equal(arc.lastFulfilledAt, 7);
    });
});

describe('reopenCompletionsFrom — what reopening undoes', () => {
    it('locks again a beat the completion unlocked that is still pending', async () => {
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 5 }], [arc]);
        assert.equal(arc.beats[1].status, 'pending');

        reopenCompletionsFrom(5);
        assert.equal(arc.beats[1].status, 'locked');
    });

    it('leaves an unlocked milestone that is no longer pending as it is', async () => {
        const arc = act();
        arc.beats[2] = { id: 'm3', intention: 'three', status: 'locked', unlockAfter: ['m1'], optional: false };
        storeArcs(arc);
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 5 }], [arc]);
        await promoteNextBeats([arc]);
        assert.equal(arc.beats[2].status, 'active');

        reopenCompletionsFrom(5);
        assert.deepEqual(statuses(arc), ['active', 'active', 'active']);
    });

    it('sets a later scene beat promoted after the completion back to pending', async () => {
        const arc = episode();
        arc.beats[1].unlockAfter = [];
        arc.beats[1].status = 'pending';
        storeArcs(arc);
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 5 }], [arc]);
        await promoteNextBeats([arc]);
        assert.deepEqual(statuses(arc), ['completed', 'active', 'pending', 'pending']);

        reopenCompletionsFrom(5);
        assert.deepEqual(statuses(arc), ['active', 'pending', 'pending', 'pending']);
    });

    it('locks again an unlocked scene beat that was promoted meanwhile', async () => {
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 5 }], [arc]);
        await promoteNextBeats([arc]);
        assert.deepEqual(statuses(arc), ['completed', 'active', 'pending', 'pending']);

        reopenCompletionsFrom(5);
        assert.deepEqual(statuses(arc), ['active', 'locked', 'pending', 'pending']);
    });

    it('reopens two completions of one episode, latest first', async () => {
        const arc = episode();
        arc.beats[1].unlockAfter = [];
        arc.beats[1].status = 'pending';
        storeArcs(arc);
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 4 }], [arc]);
        await promoteNextBeats([arc]);
        await completeBeats([{ arcId: 'epi00001', beatId: 'b2', at: 6 }], [arc]);
        await promoteNextBeats([arc]);
        assert.deepEqual(statuses(arc), ['completed', 'completed', 'active', 'pending']);
        chat.length = 4;

        reopenCompletionsFrom(4);
        assert.deepEqual(statuses(arc), ['active', 'pending', 'pending', 'pending']);
        assert.equal(arc.lastFulfilledAt, 2);
    });

    it('makes a completed episode active again and clears readyToClose on an act', async () => {
        const epi = episode();
        epi.beats[0].status = 'completed';
        epi.beats[1].status = 'completed';
        epi.beats[2].status = 'active';
        const a = act();
        a.beats[0].status = 'completed';
        a.beats[1].status = 'completed';
        storeArcs(epi, a);
        await completeBeats([
            { arcId: 'epi00001', beatId: 'b3', at: 6 },
            { arcId: 'act00001', beatId: 'm3', at: 6 },
        ], [epi, a]);
        assert.equal(epi.status, 'completed');
        assert.equal(a.status, 'active');
        assert.equal(a.readyToClose, true);

        reopenCompletionsFrom(6);
        assert.equal(epi.status, 'active');
        assert.equal(epi.beats[2].status, 'active');
        assert.equal(a.readyToClose, undefined);
        assert.equal(a.beats[2].status, 'active');
    });

    it('sets lastFulfilledAt back to the latest remaining completion', async () => {
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 4 }], [arc]);
        await completeBeats([{ arcId: 'act00001', beatId: 'm2', at: 6 }], [arc]);
        assert.equal(arc.lastFulfilledAt, 6);

        reopenCompletionsFrom(6);
        assert.equal(arc.lastFulfilledAt, 4);
    });

    it('sets lastFulfilledAt back to a legacy completion without a record', async () => {
        const arc = act();
        arc.beats[0].status = 'completed';
        arc.lastFulfilledAt = 5;
        storeArcs(arc);
        await completeBeats([{ arcId: 'act00001', beatId: 'm2', at: 7 }], [arc]);

        reopenCompletionsFrom(7);
        assert.equal(arc.lastFulfilledAt, 5);
        assert.equal(arc.beats[0].status, 'completed');
    });

    it('sets lastFulfilledAt back to the value before both completions of one answer that lists the later message first', async () => {
        chatWithIds(12);
        const arc = act();
        arc.lastFulfilledAt = 5;
        storeArcs(arc);
        await completeBeats([
            { arcId: 'act00001', beatId: 'm2', at: 11 },
            { arcId: 'act00001', beatId: 'm1', at: 10 },
        ], [arc]);
        assert.equal(arc.lastFulfilledAt, 11);

        // A branch that ends at message 9.
        chat.length = 9;
        reopenCompletionsFrom(9);
        assert.deepEqual(statuses(arc), ['active', 'active', 'active']);
        assert.equal(arc.lastFulfilledAt, 5);
    });

    it('sets lastFulfilledAt back to the value before an earlier message that an edit completed again', async () => {
        chatWithIds(21);
        const arc = act();
        arc.lastFulfilledAt = 5;
        storeArcs(arc);
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 10 }], [arc]);
        await completeBeats([{ arcId: 'act00001', beatId: 'm2', at: 20 }], [arc]);
        // The user edits message 10, and the extraction completes m1 there again.
        reopenCompletionsAt(10);
        assert.equal(arc.lastFulfilledAt, 20);
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 10 }], [arc]);
        assert.equal(arc.lastFulfilledAt, 20);

        // Every message from 8 on is deleted.
        chat.length = 8;
        reopenCompletionsFrom(8);
        assert.deepEqual(statuses(arc), ['active', 'active', 'active']);
        assert.equal(arc.lastFulfilledAt, 5);
    });

    it('falls back to messageStart for a record without the earlier lastFulfilledAt', () => {
        const arc = act();
        arc.beats[0].status = 'completed';
        arc.beats[0].completion = { at: 6, messageId: 'm6', unlocked: [], arcCompleted: false };
        arc.lastFulfilledAt = 6;
        storeArcs(arc);

        reopenCompletionsFrom(6);
        assert.equal(arc.lastFulfilledAt, 2);
    });
});

describe('in-prompt marker path removed', () => {
    it('ignores COMPLETE markers in narrator replies', async () => {
        const [arc] = storeArcs(episode());
        const result = await processSignalResults([{ arcId: 'epi00001', beatId: 'b1', verb: 'COMPLETE' }], [arc], 7);
        assert.equal(result.updated, false);
        assert.equal(arc.beats[0].status, 'active');
        assert.equal(arc.beats[0].completion, undefined);
    });
});

describe('manual toggle and recorded completions', () => {
    it('a completion by hand carries no record, so a rollback leaves it', () => {
        const [arc] = storeArcs(episode());
        arc.beats = completeBeat(arc.beats, 'b1');
        assert.equal(arc.beats[0].completion, undefined);

        assert.equal(reopenCompletionsFrom(0), false);
        assert.equal(arc.beats[0].status, 'completed');
    });

    it('a completion by hand drops a stale record of an earlier recognised completion', () => {
        const beats = episode().beats;
        beats[0] = { ...beats[0], status: 'pending', completion: { at: 5, messageId: 'm5', unlocked: [], arcCompleted: false, lastFulfilledBefore: 2 } };
        const completed = completeBeat(beats, 'b1');
        assert.deepEqual(completed[0], { id: 'b1', intention: 'first', status: 'completed', unlockAfter: [], optional: false });
    });

    it('a recognised completion set back by hand only loses its record on rollback', async () => {
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 5 }], [arc]);
        arc.beats[0].status = 'pending';

        assert.equal(reopenCompletionsFrom(5), true);
        assert.equal(arc.beats[0].status, 'pending');
        assert.equal(arc.beats[0].completion, undefined);
    });
});

describe('setBeatStatusByHand — a beat marked done in the Arc Manager', () => {
    it('completes the beat, unlocks its dependants and sets lastFulfilledAt to the last message', async () => {
        storeArcs(episode());
        await setBeatStatusByHand('epi00001-full-id', 'b1', 'completed');
        assert.deepEqual(chat_metadata.story_arc.arcs[0], {
            id: 'epi00001-full-id',
            title: 'Test Episode',
            tier: 'episode',
            focus: 'normal',
            status: 'active',
            messageStart: 2,
            lastFulfilledAt: 7,
            estimatedLength: 20,
            beats: [
                { id: 'b1', intention: 'first', status: 'completed', unlockAfter: [], optional: false, completion: { byHand: true, skipped: [] } },
                { id: 'b2', intention: 'second', status: 'pending', unlockAfter: ['b1'], optional: false },
                { id: 'b3', intention: 'third', status: 'pending', unlockAfter: [], optional: false },
                { id: 'b4', intention: 'extra', status: 'pending', unlockAfter: [], optional: true },
            ],
        });
    });

    it('clears the stall nudge, as a recognised completion does', async () => {
        const stalled = { ...episode(), id: 'ep', lastFulfilledAt: 2, messageStart: 2, estimatedLength: 4 };
        chatWithIds(20);
        storeArcs(stalled);
        assert.equal(isStallNudgeShown(chat_metadata.story_arc.arcs[0], 20), true);
        await setBeatStatusByHand('ep', 'b1', 'completed');
        assert.equal(chat_metadata.story_arc.arcs[0].lastFulfilledAt, 19);
        assert.equal(isStallNudgeShown(chat_metadata.story_arc.arcs[0], 20), false);
    });

    it('never moves lastFulfilledAt back', async () => {
        storeArcs({ ...episode(), lastFulfilledAt: 9 });
        await setBeatStatusByHand('epi00001-full-id', 'b1', 'completed');
        assert.equal(chat_metadata.story_arc.arcs[0].lastFulfilledAt, 9);
    });

    it('setting the beat back by hand leaves lastFulfilledAt where the hand completion put it', async () => {
        storeArcs(episode());
        await setBeatStatusByHand('epi00001-full-id', 'b1', 'completed');
        await setBeatStatusByHand('epi00001-full-id', 'b1', 'pending');
        const stored = chat_metadata.story_arc.arcs[0];
        assert.equal(stored.beats[0].status, 'pending');
        assert.equal(stored.beats[1].status, 'pending');
        assert.equal(stored.lastFulfilledAt, 7);
    });

    it('a rollback of an earlier recognised completion keeps the hand completion counting', async () => {
        chatWithIds(12);
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 5 }], [arc]);
        await setBeatStatusByHand('act00001-full-id', 'm2', 'completed');
        assert.equal(arc.lastFulfilledAt, 11);

        assert.equal(reopenCompletionsFrom(5), true);
        assert.deepEqual(statuses(arc), ['active', 'completed', 'active']);
        assert.equal(arc.lastFulfilledAt, 11);
    });

    it('drops the completion record on every hand change, so no rollback reopens a beat set by hand', async () => {
        chatWithIds(12);
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 5 }], [arc]);
        await setBeatStatusByHand('act00001-full-id', 'm1', 'active');
        assert.equal('completion' in chat_metadata.story_arc.arcs[0].beats[0], false);
        await setBeatStatusByHand('act00001-full-id', 'm1', 'completed');

        assert.equal(reopenCompletionsFrom(5), false);
        assert.deepEqual(statuses(chat_metadata.story_arc.arcs[0]), ['completed', 'active', 'active']);
    });

    it('on a paused arc stamps the last message before the pause, so the resume shift lands on the resume point', async () => {
        // Chat at 100, paused at 80: the clock stood still from message 79 on.
        chatWithIds(100);
        storeArcs({ ...act(), focus: 'paused', pausedAt: 80 });
        await setBeatStatusByHand('act00001-full-id', 'm1', 'completed');
        assert.equal(chat_metadata.story_arc.arcs[0].lastFulfilledAt, 79);

        chatWithIds(110);
        await resumeArc('act00001-full-id');
        assert.equal(chat_metadata.story_arc.arcs[0].lastFulfilledAt, 109);
    });
});

describe('reopenCompletionsAt — an edit of one message', () => {
    it('reopens the completion at the edited message and keeps one at a later message', async () => {
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 4 }], [arc]);
        await completeBeats([{ arcId: 'act00001', beatId: 'm2', at: 6 }], [arc]);

        assert.deepEqual(reopenCompletionsAt(4), [{ arcId: 'act00001-full-id', beatId: 'm1' }]);
        assert.deepEqual(statuses(arc), ['active', 'completed', 'active']);
        assert.equal(arc.beats[0].completion, undefined);
        assert.equal(arc.beats[1].completion.at, 6);
        // The later completion stays the latest.
        assert.equal(arc.lastFulfilledAt, 6);
    });

    it('sets lastFulfilledAt back to the value before the reopened completion', async () => {
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 5 }], [arc]);

        assert.deepEqual(reopenCompletionsAt(5), [{ arcId: 'act00001-full-id', beatId: 'm1' }]);
        assert.equal(arc.lastFulfilledAt, 2);
    });

    it('undoes an unlock like a rollback: the unlocked beat is locked again', async () => {
        const [arc] = storeArcs(episode());
        await completeBeats([{ arcId: 'epi00001', beatId: 'b1', at: 5 }], [arc]);

        assert.deepEqual(reopenCompletionsAt(5), [{ arcId: 'epi00001-full-id', beatId: 'b1' }]);
        assert.deepEqual(statuses(arc), ['active', 'locked', 'pending', 'pending']);
    });

    it('changes nothing for an edit of a message without a completion', async () => {
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 4 }], [arc]);

        assert.deepEqual(reopenCompletionsAt(5), []);
        assert.deepEqual(reopenCompletionsAt(3), []);
        assert.deepEqual(statuses(arc), ['completed', 'active', 'active']);
    });

    it('matches the record by message id, not by its stored index', async () => {
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 6 }], [arc]);
        // A message before it was deleted: the record still says 6, its message m6 is now at 5.
        chat.splice(2, 1);

        assert.deepEqual(reopenCompletionsAt(6), []);
        assert.deepEqual(reopenCompletionsAt(5), [{ arcId: 'act00001-full-id', beatId: 'm1' }]);
        assert.equal(arc.beats[0].status, 'active');
    });

    it('matches a record without a message id by index', async () => {
        chat[6] = { mes: 'a reply from a chat with the tracker off' };
        const [arc] = storeArcs(act());
        await completeBeats([{ arcId: 'act00001', beatId: 'm1', at: 6 }], [arc]);

        assert.deepEqual(reopenCompletionsAt(6), [{ arcId: 'act00001-full-id', beatId: 'm1' }]);
        assert.equal(arc.beats[0].status, 'active');
    });

    it('never touches a completion without a record', () => {
        const arc = act();
        arc.beats[0].status = 'completed';
        storeArcs(arc);

        assert.deepEqual(reopenCompletionsAt(4), []);
        assert.equal(arc.beats[0].status, 'completed');
    });
});
