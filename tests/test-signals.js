import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseSignals, processSignalResults, stripSignalsFromMessage, scrubArcInternals, promoteNextBeats } from '../lib/injection/signals.js';
import { chat, chat_metadata } from './mocks/st-mocks.js';

/** Store a copy of the arcs, so the stored arc changes only through updateArc. */
function storeCopies(...arcs) {
    chat_metadata.story_arc = { version: 1, arcs: structuredClone(arcs), settings: {} };
    return chat_metadata.story_arc.arcs;
}

describe('parseSignals', () => {
    it('parses a single signal', () => {
        const signals = parseSignals('Story text here.\n[ARC_SIGNAL:abc123:beat_1:COMPLETE]');
        assert.equal(signals.length, 1);
        assert.equal(signals[0].arcId, 'abc123');
        assert.equal(signals[0].beatId, 'beat_1');
    });

    it('parses multiple signals', () => {
        const text = 'Text\n[ARC_SIGNAL:arc1:beat_1:COMPLETE]\n[ARC_SIGNAL:arc2:beat_2:COMPLETE]';
        const signals = parseSignals(text);
        assert.equal(signals.length, 2);
    });

    it('returns empty array for no signals', () => {
        assert.deepEqual(parseSignals('Just regular story text'), []);
    });

    it('returns empty array for null/empty input', () => {
        assert.deepEqual(parseSignals(null), []);
        assert.deepEqual(parseSignals(''), []);
    });

    it('handles signals with underscores and hyphens in IDs', () => {
        const signals = parseSignals('[ARC_SIGNAL:arc-1:valdris_dinner:COMPLETE]');
        assert.equal(signals[0].arcId, 'arc-1');
        assert.equal(signals[0].beatId, 'valdris_dinner');
    });

    it('parses the HTML-comment-wrapped form', () => {
        const signals = parseSignals('<!-- [ARC_SIGNAL:abc123:lean_in:COMPLETE] -->\n\nStory text.');
        assert.equal(signals.length, 1);
        assert.equal(signals[0].arcId, 'abc123');
        assert.equal(signals[0].beatId, 'lean_in');
    });

    it('parses and strips a comment marker written without spaces or with two spaces, leaving no stray comment delimiters', () => {
        global.$ = () => ({ length: 0 });
        for (const marker of ['<!--[ARC_SIGNAL:abc123:lean_in:COMPLETE]-->', '<!--  [ARC_SIGNAL:abc123:lean_in:COMPLETE]  -->']) {
            const signals = parseSignals(`${marker}\nStory text.`);
            assert.equal(signals.length, 1, marker);
            assert.equal(signals[0].fullMatch, marker);

            chat.length = 0;
            chat.push({ mes: `${marker}\nStory text.` });
            stripSignalsFromMessage(0);
            assert.equal(chat[0].mes, 'Story text.', marker);
        }
    });
});

describe('stripSignalsFromMessage', () => {
    it('removes a comment-wrapped marker including the leading blank lines', () => {
        global.$ = () => ({ length: 0 });
        chat.length = 0;
        chat.push({ mes: '<!-- [ARC_SIGNAL:abc123:lean_in:COMPLETE] -->\n\nStory text.' });

        stripSignalsFromMessage(0);

        assert.equal(chat[0].mes, 'Story text.');
    });

    it('removes a bare marker from an old-format message', () => {
        global.$ = () => ({ length: 0 });
        chat.length = 0;
        chat.push({ mes: '[ARC_SIGNAL:abc123:lean_in:COMPLETE]\n\nStory text.' });

        stripSignalsFromMessage(0);

        assert.equal(chat[0].mes, 'Story text.');
    });

    it('leaves a message without a marker byte-identical, surrounding whitespace included', () => {
        global.$ = () => ({ length: 0 });
        chat.length = 0;
        chat.push({ mes: '  Story text.\n\n' });

        stripSignalsFromMessage(0);

        assert.equal(chat[0].mes, '  Story text.\n\n');
    });

    it('is a no-op for an index past the end of the chat', () => {
        global.$ = () => ({ length: 0 });
        chat.length = 0;
        chat.push({ mes: 'Story text.' });

        stripSignalsFromMessage(5);

        assert.deepEqual(chat, [{ mes: 'Story text.' }]);
    });
});

describe('scrubArcInternals', () => {
    const arcs = [{
        id: '46fcef53-aaaa-bbbb',
        beats: [
            { id: 'sensory_bleed' },
            { id: 'explicit_pursuit' },
            { id: 'climax' },
        ],
    }];

    it('removes leaked beat and arc ids from tracker blocks, leaving prose intact', () => {
        global.$ = () => ({ length: 0 });
        chat.length = 0;
        chat.push({ mes: 'The sensory bleed hit her hard.\n\n<!--\nsensory_bleed beat COMPLETE. Next: explicit_pursuit begins (arc 46fcef53).\n-->' });

        scrubArcInternals(0, arcs);

        assert.equal(chat[0].mes, 'The sensory bleed hit her hard.\n\n<!--\n… beat COMPLETE. Next: … begins (arc …).\n-->');
    });

    it('removes leaked secret ids too — an OOC analysis once named one beside its content', () => {
        global.$ = () => ({ length: 0 });
        chat.length = 0;
        chat.push({ mes: '- **Apex** has gauntlets with an unauthorized tether (secret: scrimmage_collar_trophy_gambit)' });

        scrubArcInternals(0, [{ id: '46fcef53-aaaa-bbbb', beats: [], secrets: [{ id: 'scrimmage_collar_trophy_gambit' }] }]);

        assert.equal(chat[0].mes, '- **Apex** has gauntlets with an unauthorized tether (secret: …)');
    });

    it('leaves plain-word beat ids alone — they are indistinguishable from prose', () => {
        global.$ = () => ({ length: 0 });
        chat.length = 0;
        chat.push({ mes: 'The climax of the evening came quietly.' });

        scrubArcInternals(0, arcs);

        assert.equal(chat[0].mes, 'The climax of the evening came quietly.');
    });

    it('is a no-op for an index past the end of the chat and for a missing or empty arc list', () => {
        global.$ = () => ({ length: 0 });
        chat.length = 0;
        chat.push({ mes: 'sensory_bleed leaked.' });

        scrubArcInternals(5, arcs);
        scrubArcInternals(0, undefined);
        scrubArcInternals(0, []);

        assert.deepEqual(chat, [{ mes: 'sensory_bleed leaked.' }]);
    });

    it('scrubs item ids of an arc without an id, skipping items without one', () => {
        global.$ = () => ({ length: 0 });
        chat.length = 0;
        chat.push({ mes: 'Tracker: cold_open done.' });

        scrubArcInternals(0, [{ beats: [{ id: 'cold_open' }, { intention: 'a beat with no id' }] }]);

        assert.equal(chat[0].mes, 'Tracker: … done.');
    });
});

describe('processSignalResults', () => {
    it('ignores COMPLETE markers (beats complete only via background watcher) and queues PLANTED/FIRED marks', async () => {
        const arc = {
            id: 'arc12345-full-id',
            title: 'Test Arc',
            status: 'active',
            beats: [{ id: 'b1', intention: 'first', status: 'active', unlockAfter: [], optional: false }],
            foreshadowing: [{ id: 'clue_1', clue: 'A clue', target: 'secret:s1', planted: false }],
            triggers: [{ id: 'trig_1', condition: 'c', action: 'a', fired: false }],
        };
        storeCopies(arc);

        const completeOnly = await processSignalResults([{ arcId: 'arc12345', beatId: 'b1', verb: 'COMPLETE' }], [arc], 5);
        assert.deepEqual(completeOnly, { updated: false, completedBeats: [] });
        assert.equal(arc.beats[0].status, 'active');

        const marks = await processSignalResults([
            { arcId: 'arc12345', beatId: 'clue_1', verb: 'PLANTED' },
            { arcId: 'arc12345', beatId: 'trig_1', verb: 'FIRED' },
        ], [arc], 5);
        assert.deepEqual(marks, { updated: true, completedBeats: [] });
        assert.equal(chat_metadata.story_arc.pendingMarks.length, 2);
    });
});

describe('promoteNextBeats', () => {
    it('activates the first pending beat when no beat is active', async () => {
        const arc = {
            id: 'arc12345-full-id',
            title: 'Test Arc',
            beats: [
                { id: 'b1', intention: 'first', status: 'completed' },
                { id: 'b2', intention: 'second', status: 'pending' },
                { id: 'b3', intention: 'third', status: 'pending' },
            ],
        };
        const promoted = await promoteNextBeats([arc]);
        assert.equal(promoted, true);
        assert.equal(arc.beats[1].status, 'active');
        assert.equal(arc.beats[2].status, 'pending');
    });

    it('leaves an arc that already has an active beat alone', async () => {
        const arc = {
            id: 'arc12345-full-id',
            title: 'Test Arc',
            beats: [
                { id: 'b1', intention: 'first', status: 'active' },
                { id: 'b2', intention: 'second', status: 'pending' },
            ],
        };
        const promoted = await promoteNextBeats([arc]);
        assert.equal(promoted, false);
        assert.equal(arc.beats[1].status, 'pending');
    });

    it('does not promote locked beats', async () => {
        const arc = {
            id: 'arc12345-full-id',
            title: 'Test Arc',
            beats: [
                { id: 'b1', intention: 'first', status: 'completed' },
                { id: 'b2', intention: 'second', status: 'locked' },
            ],
        };
        const promoted = await promoteNextBeats([arc]);
        assert.equal(promoted, false);
        assert.equal(arc.beats[1].status, 'locked');
    });

    it('promotes in every arc that needs it', async () => {
        const first = {
            id: 'arc11111-full-id',
            title: 'First',
            beats: [{ id: 'b1', intention: 'a', status: 'pending' }],
        };
        const second = {
            id: 'arc22222-full-id',
            title: 'Second',
            beats: [{ id: 'b1', intention: 'b', status: 'pending' }],
        };
        const promoted = await promoteNextBeats([first, second]);
        assert.equal(promoted, true);
        assert.equal(first.beats[0].status, 'active');
        assert.equal(second.beats[0].status, 'active');
    });

    it('persists the promotion through updateArc', async () => {
        const episode = {
            id: 'arc12345-full-id',
            title: 'Episode',
            tier: 'episode',
            beats: [
                { id: 'b1', intention: 'first', status: 'completed' },
                { id: 'b2', intention: 'second', status: 'pending' },
            ],
        };
        const act = {
            id: 'act12345-full-id',
            title: 'Act',
            tier: 'act',
            beats: [
                { id: 'm1', intention: 'first', status: 'pending' },
                { id: 'm2', intention: 'second', status: 'pending' },
            ],
        };
        const [storedEpisode, storedAct] = storeCopies(episode, act);

        await promoteNextBeats([episode, act]);

        assert.deepEqual(storedEpisode.beats.map(b => b.status), ['completed', 'active']);
        assert.deepEqual(storedAct.beats.map(b => b.status), ['active', 'active']);
    });
});

describe('milestones (act / saga)', () => {
    function makeAct() {
        return {
            id: 'act12345-full-id',
            title: 'Test Act',
            status: 'active',
            tier: 'act',
            beats: [
                { id: 'm1', intention: 'first', status: 'active', unlockAfter: [], optional: false },
                { id: 'm2', intention: 'second', status: 'active', unlockAfter: [], optional: false },
                { id: 'm3', intention: 'third', status: 'active', unlockAfter: [], optional: false },
            ],
        };
    }

    it('promotion does not re-hide milestones and repairs any pending one', async () => {
        const arc = makeAct();
        arc.beats[0].status = 'completed';
        arc.beats[2].status = 'pending';
        const promoted = await promoteNextBeats([arc]);
        assert.equal(promoted, true);
        assert.deepEqual(arc.beats.map(b => b.status), ['completed', 'active', 'active']);
    });

    it('promotion leaves an act with every milestone active or completed alone', async () => {
        const arc = makeAct();
        arc.beats[1].status = 'completed';
        const promoted = await promoteNextBeats([arc]);
        assert.equal(promoted, false);
        assert.deepEqual(arc.beats.map(b => b.status), ['active', 'completed', 'active']);
    });

    it('a saga with no active milestone gets all of them activated at once', async () => {
        const arc = makeAct();
        arc.tier = 'saga';
        for (const beat of arc.beats) beat.status = 'pending';
        await promoteNextBeats([arc]);
        assert.ok(arc.beats.every(b => b.status === 'active'));
    });
});
