import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { extension_settings, chat_metadata, chat, ConnectionManagerRequestService, hideCalls } from '../tests/mocks/st-mocks.js';
import { clearMarksOfShownMessages, findNewVersionAfter, proposeRejectedSpan, proposeSpanFromMessage, proposeTickedIndices, takeOutRejectedSpan } from '../lib/knowledge/rejection.js';
import { watchAfterEdit, watchAfterReply, watchAfterSwipe } from '../lib/knowledge/reply-watcher.js';
import { getRecentChat } from '../lib/context/chat-history.js';
import { clearTemplateCache } from '../lib/planning/generator.js';

const originalFetch = globalThis.fetch;
const originalSendRequest = ConnectionManagerRequestService.sendRequest;

const narrator = mes => ({ is_user: false, is_system: false, name: 'Narrator', mes });
const player = mes => ({ is_user: true, is_system: false, name: 'Ellie', mes });

describe('proposeRejectedSpan', () => {
    it('proposes the reply the request is about through the message before the new version', () => {
        const chatMessages = [
            player('"Dr. Hale can answer your questions."'),
            narrator('Miriam Koster peered down at her.'),
            player('[OOC: Why is it a threat? Report back and stop the RP]'),
            narrator('[OOC: Stopping the RP and reporting back.]'),
            player('[OOC: Yes, rewrite it with a message that makes sense]'),
            narrator('Miriam Koster peered down over her half-moon glasses.'),
        ];
        assert.deepEqual(proposeRejectedSpan(chatMessages, 4, 5), { start: 1, end: 4 });
    });

    it('starts at the request when no story reply comes before it', () => {
        const chatMessages = [player('[OOC: rewrite the intro]'), narrator('The city wakes.')];
        assert.deepEqual(proposeRejectedSpan(chatMessages, 0, 1), { start: 0, end: 0 });
    });
});

describe('proposeSpanFromMessage and findNewVersionAfter', () => {
    it('proposes through the chat\'s end for a reply rejected and never rewritten', () => {
        const chatMessages = [
            narrator('Hale took the black receiver.'),
            player('[OOC: Ok, I\'ll stop the RP.]'),
            narrator('[OOC: Stopping RP.]'),
        ];
        assert.deepEqual(proposeSpanFromMessage(chatMessages, 0), { start: 0, end: 2 });
    });

    it('never takes a ticked story reply as the new version', () => {
        const chatMessages = [
            narrator('419: a captain on the phone.'),
            player('[OOC: Stop the RP.]'),
            narrator('[OOC: Stopping RP.]'),
            player('[OOC: Rewrite.]'),
            narrator('423: Ilyas walks in.'),
            player('[OOC: No.]'),
            narrator('425: Daybreak on the news.'),
        ];
        assert.equal(findNewVersionAfter(chatMessages, 5, new Set([0, 1, 2, 3, 4, 5])), 6);
        assert.equal(findNewVersionAfter(chatMessages, 3, new Set([0, 1, 2, 3])), 4);
        assert.equal(findNewVersionAfter(chatMessages, 6, new Set()), null);
    });
});

function aegisChat() {
    chat.length = 0;
    for (let index = 0; index < 16; index++) {
        const message = index % 2 === 0 ? player(`Turn ${index}.`) : narrator(`Reply ${index}.`);
        message.extra = { story_arc_message_id: `m${index}`, story_arc_read_text_hash: index };
        chat.push(message);
    }
    chat[10].mes = '"Dr. Hale can answer your questions. Jude Callahan is waiting outside."';
    chat[11].mes = 'Miriam Koster peered down. "My office pulls Hardpoint\'s telemetry at five."';
    chat[12].mes = '[OOC: Why is it a threat? Report back and stop the RP]';
    chat[13].mes = '[OOC: Stopping the RP and reporting back.]';
    chat[14].mes = '[OOC: Yes, rewrite it with a message that makes sense]';
    chat[15].mes = 'Miriam Koster peered down over her half-moon glasses. File 302-M is a sponsorship dossier.';
}

function aegisLedger() {
    return {
        characters: [
            { id: 'c1', name: 'Ellie Masters', aliases: [], scenesSeen: 5 },
            { id: 'c2', name: 'Callum Hale', aliases: [], scenesSeen: 5 },
            { id: 'c97', name: 'Miriam Koster', aliases: [], scenesSeen: 3 },
            { id: 'c99', name: 'Capt. Malkin', aliases: [], scenesSeen: 1, details: { role: [{ value: 'patrol captain', at: 11, messageId: 'm11' }] } },
        ],
        facts: [
            { id: 'f361', text: 'The re-evaluation stays live.', public: false, holders: [
                { characterId: 'c1', how: 'witnessed', toldBy: null, at: 5, messageId: 'm5' },
                { characterId: 'c97', how: 'told', toldBy: 'c2', at: 11, messageId: 'm11' },
            ] },
            { id: 'f380', text: 'Koster pulls the telemetry at five.', public: false, holders: [
                { characterId: 'c97', how: 'witnessed', toldBy: null, at: 11, messageId: 'm11' },
            ] },
            { id: 'f500', text: 'Koster answers to the Third Floor.', public: false, holders: [
                { characterId: 'c1', how: 'user', toldBy: null, at: null },
                { characterId: 'c97', how: 'witnessed', toldBy: null, at: 11, messageId: 'm11' },
            ] },
        ],
        meetings: [
            { at: 9, present: ['c1', 'c97'], messageId: 'm9' },
            { at: 11, present: ['c1', 'c97', 'c99'], messageId: 'm11' },
            { at: 13, present: ['c1', 'c97'], messageId: 'm13' },
        ],
        scene: { at: 13, present: ['c1', 'c97'], messageId: 'm13' },
        sceneHistory: [
            { at: 9, present: ['c1', 'c2'], messageId: 'm9' },
            { at: 11, present: ['c1', 'c97', 'c99'], messageId: 'm11' },
        ],
        lastUpdatedAt: 15,
        lastUpdatedMessageId: 'm15',
    };
}

function aegisArc() {
    return {
        id: 'aegis001-full-id', title: 'Bedside Manner', status: 'active', tier: 'act', focus: 'normal',
        premise: 'Ellie earns a hero role.', messageStart: 0, lastFulfilledAt: 11, estimatedLength: 60,
        secrets: [], foreshadowing: [], triggers: [],
        beats: [
            { id: 'audit', intention: 'Risk audits the clearance', pressure: 'Risk wants numbers', status: 'completed', unlockAfter: [], optional: false,
                completion: { at: 11, messageId: 'm11', unlocked: [], skipped: [], arcCompleted: false, lastFulfilledBefore: 3 } },
            { id: 'sponsor', intention: 'Hale sponsors Ellie', pressure: 'Hale needs cases', status: 'active', unlockAfter: [], optional: false },
        ],
    };
}

function installWatcher(answers) {
    clearTemplateCache();
    const sentPrompts = [];
    globalThis.fetch = async url => {
        if (String(url).endsWith('watch-reply.txt')) return new Response('{{MESSAGES}}');
        throw new Error(`unexpected fetch ${url}`);
    };
    ConnectionManagerRequestService.sendRequest = async (profileId, messages) => {
        sentPrompts.push(messages[0].content);
        const text = answers.shift();
        return () => (async function* () { yield { text }; })();
    };
    return sentPrompts;
}

function storeAegis({ trackerOn = true } = {}) {
    aegisChat();
    extension_settings.story_arc = {
        enabled: true,
        defaultConnectionProfile: 'profile-1',
        knowledgeTracker: { enabled: trackerOn },
    };
    chat_metadata.story_arc = {
        version: 1,
        arcs: [aegisArc()],
        settings: { autoTrack: true },
        pendingMarks: [{ arcId: 'aegis001-full-id', list: 'foreshadowing', flag: 'planted', id: 'k1', at: 11 }, { arcId: 'aegis001-full-id', list: 'foreshadowing', flag: 'planted', id: 'k2', at: 9 }],
        knowledge: aegisLedger(),
    };
}

const rereadAnswer = JSON.stringify({ present: ['c1', 'c97'] });

function resetAll() {
    globalThis.fetch = originalFetch;
    ConnectionManagerRequestService.sendRequest = originalSendRequest;
    delete extension_settings.story_arc;
    delete chat_metadata.story_arc;
    chat.length = 0;
    hideCalls.length = 0;
}

const ledger = () => chat_metadata.story_arc.knowledge;
const factOf = factId => ledger().facts.find(fact => fact.id === factId);
const holdersAt = fact => fact.holders.map(holder => `${holder.characterId}@${holder.at}`);

describe('takeOutRejectedSpan', () => {
    beforeEach(() => storeAegis());
    afterEach(resetAll);

    it('hides and marks ticked messages, drops knowledge & orphan characters from the span, reopens beats, and re-watches the new version', async () => {
        const sentPrompts = installWatcher([rereadAnswer]);
        const result = await takeOutRejectedSpan([13, 11, 14, 12]);
        await result.reread;

        assert.deepEqual(hideCalls, [[11, 14, false]]);
        for (const index of [11, 12, 13, 14]) {
            assert.equal(chat[index].is_system, true);
            assert.equal(chat[index].extra.story_arc_rejected, true);
        }
        assert.equal(result.taken, 4);
        assert.equal(result.newVersionIndex, 15);
        assert.equal(result.factsDropped, 1);
        assert.equal(result.charactersDropped, 1);
        assert.equal(result.beatsReopened, 1);

        assert.equal(factOf('f380'), undefined);
        assert.deepEqual(holdersAt(factOf('f361')), ['c1@5']);
        assert.deepEqual(holdersAt(factOf('f500')), ['c1@null']);
        assert.deepEqual(ledger().characters.map(c => c.id), ['c1', 'c2', 'c97']);
        assert.equal(chat_metadata.story_arc.arcs[0].beats[0].status, 'active');
        assert.deepEqual(chat_metadata.story_arc.pendingMarks.map(m => m.id), ['k2']);
        assert.equal(sentPrompts.length, 1);
        assert.ok(sentPrompts[0].includes('File 302-M is a sponsorship dossier.'));
    });

    it('never reads a rejected message again after an edit or swipe', async () => {
        const sentPrompts = installWatcher([rereadAnswer]);
        const result = await takeOutRejectedSpan([11, 12, 13, 14]);
        await result.reread;
        const promptsBefore = sentPrompts.length;

        chat[11].mes = 'Koster smiles and leaves.';
        const edited = await watchAfterEdit(11);
        const swiped = await watchAfterSwipe(11);

        assert.equal(sentPrompts.length, promptsBefore);
        assert.equal(edited.ledgerChanged, false);
        assert.equal(swiped.beatsChanged, false);
    });

    it('is refused while a reply watcher call is in flight', async () => {
        let answerWatch;
        clearTemplateCache();
        globalThis.fetch = async () => new Response('{{MESSAGES}}');
        ConnectionManagerRequestService.sendRequest = async () => () => (async function* () {
            yield { text: await new Promise(resolve => { answerWatch = resolve; }) };
        })();
        chat.push(narrator('Reply 16.'));
        const running = watchAfterReply(16);
        await new Promise(resolve => setTimeout(resolve, 10));

        const result = await takeOutRejectedSpan([11, 12, 13, 14]);
        assert.deepEqual(result, { error: 'Story Arc is still reading the latest reply; try again in a moment.' });
        assert.equal(chat[11].is_system, false);

        answerWatch(JSON.stringify({ present: [] }));
        await running;
    });
});

describe('takeOutRejectedSpan with the tracker off', () => {
    afterEach(resetAll);

    it('hides and marks, reopens the beat, and leaves the ledger as it was', async () => {
        storeAegis({ trackerOn: false });
        chat_metadata.story_arc.settings.autoTrack = false;
        const sentPrompts = installWatcher([]);
        const result = await takeOutRejectedSpan([11, 12, 13, 14]);
        await result.reread;

        assert.deepEqual(hideCalls, [[11, 14, false]]);
        assert.equal(chat[11].extra.story_arc_rejected, true);
        assert.deepEqual(ledger(), aegisLedger());
        assert.equal(chat_metadata.story_arc.arcs[0].beats[0].status, 'active');
        assert.equal(sentPrompts.length, 0);
    });
});

describe('clearMarksOfShownMessages and getRecentChat', () => {
    afterEach(resetAll);

    it('drops the mark of an unhidden rejected message and skips hidden rejected messages in getRecentChat', async () => {
        chat.length = 0;
        chat.push(
            narrator('Kept.'),
            { ...narrator('Rejected.'), is_system: true, extra: { story_arc_rejected: true } },
            { ...narrator('Hidden by a summary.'), is_system: true },
        );
        assert.deepEqual(getRecentChat().map(m => m.content), ['Kept.', 'Hidden by a summary.']);

        chat[1].is_system = false;
        assert.equal(await clearMarksOfShownMessages(), true);
        assert.equal(chat[1].extra.story_arc_rejected, undefined);
        assert.deepEqual(getRecentChat().map(m => m.content), ['Kept.', 'Rejected.', 'Hidden by a summary.']);
    });

    it('ticks only story messages in a proposed span, never OOC exchange', () => {
        const chatMessages = [
            player('Turn 0'),
            narrator('Story 1'),
            player('[OOC: Stop the RP.]'),
            narrator('[OOC: Stopping RP.]'),
        ];
        assert.deepEqual(proposeTickedIndices(chatMessages, { start: 0, end: 3 }), [0, 1]);
    });
});
