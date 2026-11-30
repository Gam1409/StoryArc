import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chat, chat_metadata, extension_settings, ConnectionManagerRequestService } from './mocks/st-mocks.js';
import {
    applyWatchAnswer, buildWatchReplyVariables, findPrecedingOocUserMessage,
    listRecognisableBeats, rollBackWatcherFrom, watchAfterEdit, watchAfterReply, watchAfterSwipe,
} from '../lib/knowledge/reply-watcher.js';
import { findQuoteInText } from '../lib/knowledge/ledger-ops.js';
import { clearTemplateCache } from '../lib/planning/generator.js';
import { processSignalResults } from '../lib/injection/signals.js';

const WATCH_TEMPLATE = readFileSync(new URL('../prompts/watch-reply.txt', import.meta.url), 'utf8');
const originalFetch = globalThis.fetch;
const originalSendRequest = ConnectionManagerRequestService.sendRequest;

function setupChat(messages, arcs = [], ledger = null) {
    chat.length = 0;
    chat.push(...messages);
    chat_metadata.story_arc = {
        version: 1,
        arcs,
        settings: { autoTrack: true },
        knowledge: ledger || {
            characters: [{ id: 'c_ellie', name: 'Ellie', aliases: ['Dice'], scenesSeen: 1 }],
            facts: [],
            scene: { at: null, present: [] },
            sceneHistory: [],
            meetings: [],
            lastUpdatedAt: null,
        },
    };
}

function makeAct() {
    return {
        id: 'act00001-full-id',
        title: 'The View From the Gallery',
        status: 'active',
        tier: 'act',
        focus: 'normal',
        messageStart: 0,
        lastFulfilledAt: 0,
        estimatedLength: 80,
        secrets: [
            { id: 'gallery_owner', content: 'Marcus owns the gallery under a shell company.', revealPhase: 'climax', disclosed: false, holders: ['Marcus'] },
        ],
        foreshadowing: [
            { id: 'cufflink', clue: 'A silver cufflink engraved with a crow', target: 'secret:gallery_owner', planted: false },
        ],
        triggers: [],
        beats: [
            {
                id: 'bracers_off',
                pressure: 'Someone wants Ellie to test her limits off-site.',
                intention: 'Ellie has removed her power bracers off-site in front of a witness.',
                flexibility: 'Must involve the bracers actually coming off outside school; mere talk or a locker apology does not count.',
                status: 'active',
                unlockAfter: [],
                optional: false,
            },
        ],
    };
}

describe('findQuoteInText', () => {
    it('matches normalized quotes across smart quotes, markdown, and whitespace', () => {
        const prose = '*She unclasped the heavy bracers* and set them on the **steel** table.';
        assert.equal(findQuoteInText('She unclasped the heavy bracers and set them', prose), true);
        assert.equal(findQuoteInText('bracers', prose), false, 'too short (< 10 chars)');
        assert.equal(findQuoteInText('She handed him the briefcase in the alley.', prose), false);
    });
});

describe('buildWatchReplyVariables — conditional tasks', () => {
    it('asks ONLY for present when no arc is active, no clue claims, and no OOC rewrite', () => {
        const ledger = { characters: [{ id: 'c1', name: 'Ellie', aliases: ['Dice'] }] };
        const messages = [
            { is_user: true, name: 'Ellie', mes: 'I walk into the cafe.' },
            { is_user: false, name: 'Narrator', mes: 'Noor waves from the counter.' },
        ];
        const vars = buildWatchReplyVariables({
            ledger,
            chatMessages: messages,
            fromIndex: 0,
            messageIndex: 1,
            tasks: { present: true, fulfilled: false, revealedSecrets: false, plantedClues: false, rewrite: false },
        });
        assert.equal(vars.TASKS_CONTEXT, '');
        assert.ok(vars.TASKS_INSTRUCTIONS.includes('"present"'));
        assert.equal(vars.TASKS_INSTRUCTIONS.includes('"fulfilled"'), false);
        assert.equal(vars.TASKS_INSTRUCTIONS.includes('"isRewrite"'), false);
    });

    it('includes flexibility (Required bar) alongside open beat intentions', () => {
        const arc = makeAct();
        const vars = buildWatchReplyVariables({
            ledger: { characters: [] },
            chatMessages: [{ is_user: false, name: 'Narrator', mes: 'She apologized at the locker.' }],
            fromIndex: 0,
            messageIndex: 0,
            recognisableArcs: listRecognisableBeats([arc]),
            tasks: { present: true, fulfilled: true },
        });
        assert.ok(vars.TASKS_CONTEXT.includes('Ellie has removed her power bracers off-site in front of a witness.'));
        assert.ok(vars.TASKS_CONTEXT.includes('Required bar: Must involve the bracers actually coming off outside school'));
        assert.ok(vars.TASKS_INSTRUCTIONS.includes('"quote"'));
    });

    it('detects preceding OOC user messages for C4 rewrite check only when present', () => {
        const normalChat = [
            { is_user: false, mes: 'Earlier story reply.' },
            { is_user: true, mes: 'I open the door.' },
            { is_user: false, mes: 'The room is empty.' },
        ];
        assert.equal(findPrecedingOocUserMessage(normalChat, 2), null);

        const oocChat = [
            { is_user: false, mes: 'Earlier story reply.' },
            { is_user: true, mes: '[OOC: Please rewrite that — Noor would not know about the key.]' },
            { is_user: false, mes: 'Noor pauses at the door, unaware of the key.' },
        ];
        assert.equal(findPrecedingOocUserMessage(oocChat, 2), 1);
    });
});

describe('applyWatchAnswer — quote verification, presence, clues, secrets', () => {
    beforeEach(() => {
        extension_settings.story_arc = { enabled: true, knowledgeTracker: { enabled: true } };
    });

    afterEach(() => {
        delete extension_settings.story_arc;
        delete chat_metadata.story_arc;
        chat.length = 0;
    });

    it('creates minimal character record on first presence (StoryImage contract) and ignores unnamed furniture', async () => {
        const arc = makeAct();
        setupChat([
            { is_user: true, name: 'Ellie', mes: 'I step inside.' },
            { is_user: false, name: 'Narrator', mes: 'Noor stands beside a guard.' },
        ], [arc]);
        const ledger = chat_metadata.story_arc.knowledge;

        const res = await applyWatchAnswer({
            ledger,
            activeArcs: [arc],
            answer: { present: ['c_ellie', 'Noor', 'a guard'] },
            messageIndex: 1,
            messageId: 'm1',
            coveredText: 'Noor stands beside a guard.',
            tasks: { present: true },
        });

        assert.equal(res.ledgerChanged, true);
        const noor = ledger.characters.find(c => c.name === 'Noor');
        assert.ok(noor, 'minimal record created for Noor');
        assert.equal(ledger.characters.some(c => /guard/i.test(c.name)), false, 'unnamed furniture ignored');
        assert.deepEqual(ledger.scene, { at: 1, messageId: 'm1', present: ['c_ellie', noor.id] });
        assert.equal(ledger.lastUpdatedAt, 1);
        assert.equal(noor.scenesSeen, 1);
        assert.equal(ledger.meetings.length, 1);
    });

    it('rejects a beat fulfillment whose quote is NOT in the message text and accepts one whose quote IS', async () => {
        const arc = makeAct();
        const prose = 'Ellie unclasped both bracers in the warehouse and dropped them on the crate while Noor watched.';
        setupChat([{ is_user: false, name: 'Narrator', mes: prose, extra: { story_arc_message_id: 'm0' } }], [arc]);
        const ledger = chat_metadata.story_arc.knowledge;

        // Hallucinated quote rejected
        const rejected = await applyWatchAnswer({
            ledger,
            activeArcs: [arc],
            answer: { fulfilled: [{ id: 'act00001:bracers_off', quote: 'She apologized softly by the school lockers.' }] },
            messageIndex: 0,
            coveredText: prose,
            tasks: { fulfilled: true },
        });
        assert.equal(rejected.beatsChanged, false);
        assert.equal(arc.beats[0].status, 'active');

        // Verbatim quote accepted -> act marks readyToClose (not silently closed)
        const accepted = await applyWatchAnswer({
            ledger,
            activeArcs: [arc],
            answer: { fulfilled: [{ id: 'act00001:bracers_off', quote: 'Ellie unclasped both bracers in the warehouse' }] },
            messageIndex: 0,
            coveredText: prose,
            tasks: { fulfilled: true },
        });
        assert.equal(accepted.beatsChanged, true);
        assert.equal(arc.beats[0].status, 'completed');
        assert.equal(arc.status, 'active');
        assert.equal(arc.readyToClose, true);
    });

    it('records quote-verified revealed secrets, planted clues, and fired triggers (rejecting unquoted claims)', async () => {
        const arc = makeAct();
        arc.triggers = [{ id: 't_flinch', condition: 'if asked about Meridian', action: 'Marcus knocks over his glass', secret: '', fired: false }];
        const prose = 'Marcus tapped his silver cufflink engraved with a crow, knocked over his glass, and admitted, "I own the gallery through Meridian Holdings."';
        setupChat([{ is_user: false, name: 'Narrator', mes: prose, extra: { story_arc_message_id: 'm0' } }], [arc]);
        const ledger = chat_metadata.story_arc.knowledge;
        ledger.characters.push({ id: 'c_marcus', name: 'Marcus', aliases: [], scenesSeen: 1 });

        const openClues = [{ ref: 'act00001:cufflink', arcId: arc.id, id: 'cufflink', clue: 'A silver cufflink' }];
        const openTriggers = [{ ref: 'act00001:t_flinch', arcId: arc.id, id: 't_flinch', condition: 'if asked about Meridian', action: 'Marcus knocks over his glass' }];

        // Unquoted claims are rejected
        const rejected = await applyWatchAnswer({
            ledger,
            activeArcs: [arc],
            answer: {
                plantedClues: [{ id: 'act00001:cufflink', quote: 'invented words never written' }],
                firedTriggers: [{ id: 'act00001:t_flinch', quote: 'also invented words' }],
            },
            messageIndex: 0,
            messageId: 'm0',
            coveredText: prose,
            openClues,
            openTriggers,
            tasks: { plantedClues: true, firedTriggers: true },
        });
        assert.equal(rejected.ledgerChanged, false);
        assert.equal(chat_metadata.story_arc.pendingMarks?.length || 0, 0);

        // Quote-verified claims queue confirmed marks into pendingMarks
        const res = await applyWatchAnswer({
            ledger,
            activeArcs: [arc],
            answer: {
                present: ['c_ellie', 'c_marcus'],
                revealedSecrets: [{ id: 'act00001:gallery_owner', quote: 'I own the gallery through Meridian Holdings' }],
                plantedClues: [{ id: 'act00001:cufflink', quote: 'tapped his silver cufflink engraved with a crow' }],
                firedTriggers: [{ id: 'act00001:t_flinch', quote: 'knocked over his glass' }],
            },
            messageIndex: 0,
            messageId: 'm0',
            coveredText: prose,
            openClues,
            openTriggers,
            tasks: { present: true, revealedSecrets: true, plantedClues: true, firedTriggers: true },
        });

        assert.equal(res.ledgerChanged, true);
        assert.equal(ledger.facts.length, 1);
        assert.deepEqual(ledger.facts[0].secret, { arcId: arc.id, secretId: 'gallery_owner' });
        assert.equal(chat_metadata.story_arc.pendingMarks.length, 2);
        assert.equal(chat_metadata.story_arc.pendingMarks[0].id, 'cufflink');
        assert.equal(chat_metadata.story_arc.pendingMarks[0].confirmed, true);
        assert.equal(chat_metadata.story_arc.pendingMarks[1].id, 't_flinch');
        assert.equal(chat_metadata.story_arc.pendingMarks[1].confirmed, true);
    });
});

describe('watchAfterReply, rollBackWatcherFrom, watchAfterSwipe, watchAfterEdit', () => {
    beforeEach(() => {
        clearTemplateCache();
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'p1', knowledgeTracker: { enabled: true } };
        globalThis.fetch = async () => new Response(WATCH_TEMPLATE);
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        ConnectionManagerRequestService.sendRequest = originalSendRequest;
        delete extension_settings.story_arc;
        delete chat_metadata.story_arc;
        chat.length = 0;
        clearTemplateCache();
    });

    it('stamps story_arc_message_id, rolls back on delete/swipe, and skips no-op edits', async () => {
        setupChat([
            { is_user: true, name: 'Ellie', mes: 'Hello Noor.' },
            { is_user: false, name: 'Narrator', mes: 'Noor smiles across the room.' },
        ]);
        let calls = 0;
        ConnectionManagerRequestService.sendRequest = async () => {
            calls++;
            const text = JSON.stringify({ present: ['c_ellie', 'Noor'] });
            return () => (async function* () { yield { text }; })();
        };

        const first = await watchAfterReply(1);
        assert.equal(first.ledgerChanged, true);
        assert.ok(chat[1].extra?.story_arc_message_id, 'message id stamped for StoryImage');
        assert.equal(calls, 1);

        // No-op edit (same text) skips LLM call
        const noopEdit = await watchAfterEdit(1);
        assert.equal(noopEdit.ledgerChanged, false);
        assert.equal(calls, 1);

        // Real edit re-watches
        chat[1].mes = 'Noor frowns across the room.';
        await watchAfterEdit(1);
        assert.equal(calls, 2);

        // Delete message 1 rolls back scene & lastUpdatedAt
        chat.length = 1;
        const rolled = await rollBackWatcherFrom(1);
        assert.equal(rolled, true);
        assert.equal(chat_metadata.story_arc.knowledge.lastUpdatedAt, null);
        assert.deepEqual(chat_metadata.story_arc.knowledge.scene.present, []);

        // Swipe on an empty slot rolls back without calling LLM
        chat.push({ is_user: false, name: 'Narrator', mes: '' });
        const swiped = await watchAfterSwipe(1);
        assert.equal(swiped.beatsChanged, false);
        assert.equal(calls, 2);
    });

    it('emits { requestMessageId, newVersionMessageId } for C4 rewrite offers and does not rewind HEAD on older edits', async () => {
        const ledger = {
            characters: [{ id: 'c_ellie', name: 'Ellie', aliases: [], scenesSeen: 1, details: { hair: [{ value: 'black', at: 5, messageId: 'm5' }, { value: 'short bob', at: null, by: 'user' }] } }],
            facts: [],
            scene: { at: 10, messageId: 'm10', present: ['c_ellie'] },
            sceneHistory: [{ at: 4, messageId: 'm4', present: [] }],
            meetings: [],
            lastUpdatedAt: 10,
            lastUpdatedMessageId: 'm10',
        };
        const olderEdit = await applyWatchAnswer({
            ledger,
            activeArcs: [],
            answer: { present: ['c_ellie', 'Noor'], isRewrite: true },
            messageIndex: 4,
            messageId: 'm4',
            coveredText: 'Noor steps in.',
            oocRequestIndex: 3,
            oocRequestMessageId: 'm3',
            tasks: { present: true, rewrite: true },
        });
        assert.deepEqual(olderEdit.rewriteOffer, { requestMessageId: 'm3', newVersionMessageId: 'm4' });
        assert.equal(ledger.scene.at, 10, 'HEAD scene is not rewound by editing an older message');
        assert.equal(ledger.lastUpdatedAt, 10, 'lastUpdatedAt is not rewound by editing an older message');
        assert.equal(ledger.sceneHistory.find(s => s.at === 4)?.present.length, 2, 'older sceneHistory entry updated in place');

        // rollBackWatcherFrom trims non-user details >= firstGoneIndex while preserving by: 'user'
        chat.length = 0;
        for (let i = 0; i < 5; i++) chat.push({ is_user: false, name: 'N', mes: `m${i}`, extra: { story_arc_message_id: `m${i}` } });
        ledger.characters[0].details.role = [{ value: 'guard', at: 6, messageId: 'm6' }];
        chat_metadata.story_arc = { version: 1, arcs: [], settings: {}, knowledge: ledger };
        await rollBackWatcherFrom(5);
        assert.equal(ledger.characters[0].details.role, undefined, 'auto detail at >= firstGoneIndex rolled back');
        assert.equal(ledger.characters[0].details.hair.length, 1, 'auto entry rolled back while user lock stayed');
        assert.equal(ledger.characters[0].details.hair[0].by, 'user');
    });
});
