import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Both this file and pacing.js import chat from '/script.js', which the
// ESM loader resolves to the same mock module — so they share the same array.
import { chat } from '/script.js';
import { calculatePhase, getPacingDirective, messagesUntilNextPhase, phaseBoundaryMessage } from '../lib/injection/pacing.js';
import { createDefaultArc } from '../lib/core/constants.js';

/** The arc's phase with the mock chat holding `length` messages. */
function phaseAtChatLength(arc, length) {
    chat.length = 0;
    for (let i = 0; i < length; i++) chat.push({});
    try {
        return calculatePhase(arc).phase;
    } finally {
        chat.length = 0;
    }
}

describe('calculatePhase', () => {
    it('returns setup for a fresh arc with no completed beats', () => {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 40,
            beats: [
                { id: 'b1', status: 'active', phase: 'setup', optional: false },
                { id: 'b2', status: 'pending', phase: 'climax', optional: false },
            ],
        });
        chat.length = 0;
        const { phase } = calculatePhase(arc);
        assert.equal(phase, 'setup');
    });

    it('returns resolution when all beats completed and messages exceeded', () => {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 10,
            beats: [
                { id: 'b1', status: 'completed', optional: false },
                { id: 'b2', status: 'completed', optional: false },
            ],
        });
        chat.length = 0;
        for (let i = 0; i < 15; i++) chat.push({});
        const { phase } = calculatePhase(arc);
        assert.equal(phase, 'resolution');
        chat.length = 0;
    });

    it('is in resolution once every non-optional beat is closed, whatever an optional one does', () => {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 100,
            beats: [
                { id: 'b1', status: 'completed', phase: 'setup', optional: false },
                { id: 'b2', status: 'pending', phase: 'development', optional: true },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 100), 'resolution');
    });

    it('puts an episode in its active beat\'s planned phase once the message count has reached it', () => {
        // 60 of 100 messages (0.6) is escalation by the message count too.
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 100,
            beats: [
                { id: 'b1', status: 'completed', phase: 'setup', optional: false },
                { id: 'b2', status: 'active', phase: 'escalation', optional: false },
                { id: 'b3', status: 'pending', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 60), 'escalation');
    });

    it('holds an episode back by its message count: the earlier of the two phases', () => {
        // The active beat is planned for escalation, but 5 of 100 messages (0.05) is setup.
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 100,
            beats: [
                { id: 'b1', status: 'completed', phase: 'setup', optional: false },
                { id: 'b2', status: 'active', phase: 'escalation', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 5), 'setup');
    });

    it('holds an episode back by its active beat: a setup beat keeps it in setup late in the count', () => {
        // 60 of 100 messages (0.6) would be escalation.
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 100,
            beats: [
                { id: 'b1', status: 'active', phase: 'setup', optional: false },
                { id: 'b2', status: 'pending', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 60), 'setup');
    });

    it('keeps the completed beat\'s phase in the gap before the next scene beat is active', () => {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 100,
            beats: [
                { id: 'b1', status: 'completed', phase: 'development', optional: false },
                { id: 'b2', status: 'pending', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 60), 'development');
    });

    it('puts an act in its current milestone\'s planned phase: six milestones, one closed, the second planned for development', () => {
        // The Luther Arkwright act: one of six closed is 0.17, which the old
        // count read as setup and so hid the second milestone's secret.
        const arc = createDefaultArc({
            tier: 'act',
            messageStart: 8,
            estimatedLength: 110,
            beats: [
                { id: 'm1', status: 'completed', phase: 'setup', optional: false },
                { id: 'm2', status: 'active', phase: 'development', optional: false },
                { id: 'm3', status: 'active', phase: 'development', optional: false },
                { id: 'm4', status: 'active', phase: 'escalation', optional: false },
                { id: 'm5', status: 'active', phase: 'escalation', optional: false },
                { id: 'm6', status: 'active', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 50), 'development');
    });

    it('does not hold an act back by its message count', () => {
        // 2 of 110 messages (0.02) is setup by the message count.
        const arc = createDefaultArc({
            tier: 'act',
            messageStart: 0,
            estimatedLength: 110,
            beats: [
                { id: 'm1', status: 'completed', phase: 'setup', optional: false },
                { id: 'm2', status: 'active', phase: 'escalation', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 2), 'escalation');
    });

    it('lets an act of three milestones reach the climax while its last one is open', () => {
        // Two of three closed is 0.67, which the old count read as escalation.
        const arc = createDefaultArc({
            tier: 'act',
            messageStart: 0,
            estimatedLength: 60,
            beats: [
                { id: 'm1', status: 'completed', phase: 'setup', optional: false },
                { id: 'm2', status: 'completed', phase: 'escalation', optional: false },
                { id: 'm3', status: 'active', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 30), 'climax');
    });

    it('never goes backwards: a current milestone planned for an earlier phase keeps the phase already reached', () => {
        const arc = createDefaultArc({
            tier: 'saga',
            messageStart: 0,
            estimatedLength: 400,
            beats: [
                { id: 'm1', status: 'completed', phase: 'setup', optional: false },
                { id: 'm2', status: 'completed', phase: 'escalation', optional: false },
                { id: 'm3', status: 'active', phase: 'development', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 200), 'escalation');
    });

    it('counts a beat without a known phase as development, as validation does', () => {
        const arc = createDefaultArc({
            tier: 'act',
            messageStart: 0,
            estimatedLength: 60,
            beats: [
                { id: 'm1', status: 'active', optional: false },
                { id: 'm2', status: 'active', phase: 'no such phase', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 0), 'development');
    });

    it('counts messages from the arc start, not from the start of the chat', () => {
        // 50 messages, arc started at 40: 10 arc messages of ~20 = ratio 0.5.
        const arc = createDefaultArc({
            messageStart: 40,
            estimatedLength: 20,
            beats: [{ id: 'b1', status: 'completed', optional: false }],
        });
        chat.length = 0;
        for (let i = 0; i < 50; i++) chat.push({});
        const result = calculatePhase(arc);
        assert.equal(result.messageCount, 10);
        assert.equal(result.messageRatio, 0.5);
        chat.length = 0;
    });

    it('is in setup for an arc with only an open optional beat or with no beat at all', () => {
        // 20 of 20 messages: the message count would allow resolution.
        const onlyOptional = createDefaultArc({
            messageStart: 0,
            estimatedLength: 20,
            beats: [{ id: 'b1', status: 'pending', phase: 'climax', optional: true }],
        });
        assert.equal(phaseAtChatLength(onlyOptional, 20), 'setup');
        const noBeats = createDefaultArc({ messageStart: 0, estimatedLength: 20, beats: [] });
        assert.equal(phaseAtChatLength(noBeats, 20), 'setup');
    });

    it('gives a message ratio of 0, not Infinity or NaN, for an arc without an estimated length', () => {
        chat.length = 0;
        for (let i = 0; i < 10; i++) chat.push({});
        const zero = createDefaultArc({ messageStart: 0, estimatedLength: 0, beats: [] });
        assert.equal(calculatePhase(zero).messageRatio, 0);
        const missing = createDefaultArc({ messageStart: 0, beats: [] });
        delete missing.estimatedLength;
        assert.equal(calculatePhase(missing).messageRatio, 0);
        chat.length = 0;
    });
});

describe('phase ranges (ratioToPhase through calculatePhase)', () => {
    // Every beat of this episode is completed, which puts the beats' phase at
    // resolution, so the message ratio alone decides the phase.
    function phaseAtMessage(messageCount) {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 20,
            beats: [{ id: 'b1', status: 'completed', optional: false }],
        });
        chat.length = 0;
        for (let i = 0; i < messageCount; i++) chat.push({});
        const { phase } = calculatePhase(arc);
        chat.length = 0;
        return phase;
    }

    it('puts a ratio exactly on a boundary into the next phase', () => {
        assert.equal(phaseAtMessage(3), 'setup');        // 0.15
        assert.equal(phaseAtMessage(4), 'development');  // 0.20 = setup max
        assert.equal(phaseAtMessage(10), 'escalation');  // 0.50 = development max
        assert.equal(phaseAtMessage(15), 'climax');      // 0.75 = escalation max
        assert.equal(phaseAtMessage(18), 'resolution');  // 0.90 = climax max
    });

    it('returns resolution for ratios at or above the last range', () => {
        assert.equal(phaseAtMessage(20), 'resolution');  // 1.0
        assert.equal(phaseAtMessage(35), 'resolution');  // 1.75
    });

    it('counts a chat shorter than the arc start (messages deleted) as setup', () => {
        const arc = createDefaultArc({
            messageStart: 30,
            estimatedLength: 20,
            beats: [{ id: 'b1', status: 'completed', optional: false }],
        });
        chat.length = 0;
        for (let i = 0; i < 20; i++) chat.push({});
        const { phase } = calculatePhase(arc);
        chat.length = 0;
        assert.equal(phase, 'setup');
    });
});

describe('getPacingDirective', () => {
    it('returns the directive text of each phase', () => {
        assert.equal(getPacingDirective('setup'), 'Plant seeds. Build atmosphere. No revelations. No confrontations.');
        assert.equal(getPacingDirective('development'), 'Tensions grow. Complications deepen. Hints become patterns.');
        assert.equal(getPacingDirective('escalation'), 'Stakes rise sharply. Confrontations can begin. Secrets start surfacing.');
        assert.equal(getPacingDirective('climax'), 'Major beats resolve. Secrets revealed. Decisive moments.');
        assert.equal(getPacingDirective('resolution'), 'Aftermath. Emotional processing. Seeds for the next arc.');
    });

    it('falls back to the development directive for an unknown phase', () => {
        assert.equal(getPacingDirective('nonsense'), 'Tensions grow. Complications deepen. Hints become patterns.');
        assert.equal(getPacingDirective(undefined), 'Tensions grow. Complications deepen. Hints become patterns.');
    });
});

describe('phaseBoundaryMessage', () => {
    it('is the arc-relative message where the phase ends', () => {
        const arc = createDefaultArc({ messageStart: 100, estimatedLength: 40 });
        assert.equal(phaseBoundaryMessage(arc, 'setup'), 8);        // floor(0.20 * 40)
        assert.equal(phaseBoundaryMessage(arc, 'escalation'), 30);  // floor(0.75 * 40)
    });

    it('returns 0, not NaN, for an arc without an estimated length', () => {
        const arc = createDefaultArc({ messageStart: 0 });
        delete arc.estimatedLength;
        assert.equal(phaseBoundaryMessage(arc, 'setup'), 0);
    });

    it('returns 0 without throwing for an unknown phase', () => {
        const arc = createDefaultArc({ messageStart: 0, estimatedLength: 40 });
        assert.equal(phaseBoundaryMessage(arc, 'nonsense'), 0);
    });
});

describe('messagesUntilNextPhase', () => {
    it('counts messages left until the phase boundary', () => {
        // setup ends at 20% of 40 messages = message 8; chat is at 5 -> 3 left
        const arc = createDefaultArc({ messageStart: 0, estimatedLength: 40 });
        chat.length = 0;
        for (let i = 0; i < 5; i++) chat.push({});
        assert.equal(messagesUntilNextPhase(arc, 'setup'), 3);
        chat.length = 0;
    });

    it('offsets the boundary by the arc start message', () => {
        // setup ends at floor(0.20 * 40) + 100 = message 108; chat is at 100 -> 8 left
        const arc = createDefaultArc({ messageStart: 100, estimatedLength: 40 });
        chat.length = 0;
        for (let i = 0; i < 100; i++) chat.push({});
        assert.equal(messagesUntilNextPhase(arc, 'setup'), 8);
        chat.length = 0;
    });

    it('returns the exact remaining count for an arc that started later in the chat', () => {
        // setup ends at floor(0.20 * 100) + 10 = message 30; chat is at 15 -> 15 left
        const arc = createDefaultArc({ messageStart: 10, estimatedLength: 100 });
        chat.length = 0;
        for (let i = 0; i < 15; i++) chat.push({});
        assert.equal(messagesUntilNextPhase(arc, 'setup'), 15);
        chat.length = 0;
    });

    it('returns 0 once the boundary is passed', () => {
        const arc = createDefaultArc({ messageStart: 0, estimatedLength: 40 });
        chat.length = 0;
        for (let i = 0; i < 20; i++) chat.push({});
        assert.equal(messagesUntilNextPhase(arc, 'setup'), 0);
        chat.length = 0;
    });

    it('returns 0 for arcs without an estimated length', () => {
        const arc = createDefaultArc({ messageStart: 0 });
        delete arc.estimatedLength;
        chat.length = 0;
        assert.equal(messagesUntilNextPhase(arc, 'setup'), 0);
    });

    it('treats a missing messageStart as 0 instead of producing NaN', () => {
        const arc = createDefaultArc({ estimatedLength: 40 });
        delete arc.messageStart;
        chat.length = 0;
        for (let i = 0; i < 5; i++) chat.push({});
        assert.equal(messagesUntilNextPhase(arc, 'setup'), 3);
        chat.length = 0;
    });

    it('returns 0 for an unknown phase', () => {
        const arc = createDefaultArc({ messageStart: 0, estimatedLength: 40 });
        chat.length = 0;
        assert.equal(messagesUntilNextPhase(arc, 'nonsense'), 0);
    });
});
