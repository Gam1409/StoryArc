import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chat, chat_metadata, extension_settings, ConnectionManagerRequestService } from './mocks/st-mocks.js';
import {
    applyWatchAnswer, buildWatchReplyVariables, collectStoryTexts, findPrecedingOocUserMessage, findUptake, findWatchWindow,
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
        assert.ok(vars.TASKS_INSTRUCTIONS.includes('never places, locations, organizations'));
        assert.equal(vars.TASKS_INSTRUCTIONS.includes('"fulfilled"'), false);
        assert.equal(vars.TASKS_INSTRUCTIONS.includes('"isRewrite"'), false);
    });

    it('shows the fulfillment as the bar and the flexibility as what may vary, and asks for two quotes', () => {
        const arc = makeAct();
        const vars = buildWatchReplyVariables({
            ledger: { characters: [] },
            chatMessages: [{ is_user: false, name: 'Narrator', mes: 'She apologized at the locker.' }],
            fromIndex: 0,
            messageIndex: 0,
            recognisableArcs: listRecognisableBeats([arc]),
            tasks: { present: true, fulfilled: true },
        });
        assert.ok(vars.TASKS_CONTEXT.includes('  - [act00001:bracers_off] Ellie has removed her power bracers off-site in front of a witness.\n'
            + '    What may vary: Must involve the bracers actually coming off outside school; mere talk or a locker apology does not count.'), vars.TASKS_CONTEXT);
        assert.equal(vars.TASKS_CONTEXT.includes('Required bar'), false);
        assert.ok(vars.TASKS_INSTRUCTIONS.includes('"fulfilled": [{ "id": "arcShortId:beatId", "event": "exact verbatim substring", "uptake": "exact verbatim substring from a later message" }]'));
        assert.ok(vars.TASKS_INSTRUCTIONS.includes('a LATER message in which a character reacts to it'));
        assert.equal(vars.TASKS_INSTRUCTIONS.includes('"quote"'), false, 'no single-quote shape is left for beats');
        assert.equal(vars.TASKS_CONTEXT.includes('EARLIER MESSAGES'), false, 'nothing stands before the covered window here');
    });

    it('puts the earlier messages of the beat check last in the context, hidden ones left out', () => {
        const messages = [
            { is_user: false, name: 'Narrator', mes: 'The ring lands on the table.' },
            { is_user: false, name: 'Narrator', mes: 'A summary nobody sees.', is_system: true },
            { is_user: true, name: 'Ellie', mes: 'I pick it up.' },
            { is_user: true, name: 'Ellie', mes: 'I ask what it is.' },
            { is_user: false, name: 'Narrator', mes: 'He tells her.' },
        ];
        const vars = buildWatchReplyVariables({
            ledger: { characters: [] },
            chatMessages: messages,
            fromIndex: 3,
            beatCheckFrom: 0,
            messageIndex: 4,
            recognisableArcs: listRecognisableBeats([makeAct()]),
            tasks: { present: true, fulfilled: true },
        });
        assert.ok(vars.TASKS_CONTEXT.endsWith('== EARLIER MESSAGES (for the beat check only; every other task reads COVERED MESSAGES) ==\n'
            + '[#0] Narrator:\nThe ring lands on the table.\n\n'
            + '[#2] Ellie:\nI pick it up.\n\n'), vars.TASKS_CONTEXT);
        assert.equal(vars.MESSAGES, '[#3] Ellie:\nI ask what it is.\n\n[#4] Narrator:\nHe tells her.');
    });

    it('adds no earlier messages when the call checks no beat', () => {
        const messages = [
            { is_user: false, name: 'Narrator', mes: 'The ring lands on the table.' },
            { is_user: true, name: 'Ellie', mes: 'I ask what it is.' },
            { is_user: false, name: 'Narrator', mes: 'He tells her.' },
        ];
        const vars = buildWatchReplyVariables({
            ledger: { characters: [] },
            chatMessages: messages,
            fromIndex: 1,
            beatCheckFrom: 0,
            messageIndex: 2,
            tasks: { present: true, fulfilled: false },
        });
        assert.equal(vars.TASKS_CONTEXT, '');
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

    /** Three messages: the bracers come off, Noor reacts in the player's turn, the story goes on. */
    const UPTAKE_CHAT = [
        { is_user: false, name: 'Narrator', mes: 'Ellie unclasped both bracers in the warehouse and dropped them on the crate.', extra: { story_arc_message_id: 'm0' } },
        { is_user: true, name: 'Noor', mes: 'Noor stares at the bare wrists. "You took them off. Out here?"', extra: { story_arc_message_id: 'm1' } },
        { is_user: false, name: 'Narrator', mes: 'Rain drums on the roof of the warehouse while the two of them wait.', extra: { story_arc_message_id: 'm2' } },
    ];

    /** Apply one fulfilled claim for the act's only milestone after reply 2 of UPTAKE_CHAT. */
    async function claimBracersOff(arc, claim) {
        return applyWatchAnswer({
            ledger: chat_metadata.story_arc.knowledge,
            activeArcs: [arc],
            answer: { fulfilled: [{ id: 'act00001:bracers_off', ...claim }] },
            messageIndex: 2,
            beatCheckTexts: collectStoryTexts(chat, 0, 2),
            tasks: { fulfilled: true },
        });
    }

    it('closes a beat on the event and a reaction to it in a later message, and keeps both quotes', async () => {
        const arc = makeAct();
        setupChat(UPTAKE_CHAT, [arc]);

        const accepted = await claimBracersOff(arc, {
            event: 'Ellie unclasped both bracers in the warehouse',
            uptake: 'You took them off. Out here?',
        });

        assert.equal(accepted.beatsChanged, true);
        assert.equal(arc.beats[0].status, 'completed');
        // An act is never closed silently: it waits for the player.
        assert.equal(arc.status, 'active');
        assert.equal(arc.readyToClose, true);
        assert.deepEqual(arc.beats[0].completion, {
            at: 2,
            messageId: 'm2',
            unlocked: [],
            skipped: [],
            arcCompleted: false,
            arcReadyToClose: true,
            lastFulfilledBefore: 0,
            eventQuote: 'Ellie unclasped both bracers in the warehouse',
            uptakeQuote: 'You took them off. Out here?',
        });
    });

    it('leaves a beat open when both quotes stand in one message: a line alone closes nothing', async () => {
        const arc = makeAct();
        setupChat(UPTAKE_CHAT, [arc]);

        const rejected = await claimBracersOff(arc, {
            event: 'Ellie unclasped both bracers in the warehouse',
            uptake: 'dropped them on the crate',
        });

        assert.equal(rejected.beatsChanged, false);
        assert.equal(arc.beats[0].status, 'active');
        assert.equal(arc.beats[0].completion, undefined);
    });

    it('leaves a beat open when the reaction stands in an earlier message than the event', async () => {
        const arc = makeAct();
        setupChat(UPTAKE_CHAT, [arc]);

        const rejected = await claimBracersOff(arc, {
            event: 'You took them off. Out here?',
            uptake: 'Ellie unclasped both bracers in the warehouse',
        });

        assert.equal(rejected.beatsChanged, false);
        assert.equal(arc.beats[0].status, 'active');
    });

    it('leaves a beat open on a quote the story does not hold, and on the old single quote', async () => {
        const arc = makeAct();
        setupChat(UPTAKE_CHAT, [arc]);

        const invented = await claimBracersOff(arc, {
            event: 'Ellie unclasped both bracers in the warehouse',
            uptake: 'She apologized softly by the school lockers.',
        });
        const singleQuote = await claimBracersOff(arc, { quote: 'Ellie unclasped both bracers in the warehouse' });

        assert.equal(invented.beatsChanged, false);
        assert.equal(singleQuote.beatsChanged, false);
        assert.equal(arc.beats[0].status, 'active');
    });

    it('leaves a beat open when the event stands in a message from before the arc was planned or re-planned', async () => {
        // The bracers come off in message 0; the reaction is in message 1.
        const plannedAfterTheEvent = { ...makeAct(), messageStart: 1 };
        setupChat(UPTAKE_CHAT, [plannedAfterTheEvent]);
        const beforeThePlan = await claimBracersOff(plannedAfterTheEvent, {
            event: 'Ellie unclasped both bracers in the warehouse',
            uptake: 'You took them off. Out here?',
        });
        assert.equal(beforeThePlan.beatsChanged, false);
        assert.equal(plannedAfterTheEvent.beats[0].status, 'active');

        const replannedAfterTheEvent = { ...makeAct(), messageStart: 0, replannedAt: 1 };
        setupChat(UPTAKE_CHAT, [replannedAfterTheEvent]);
        const beforeTheReplan = await claimBracersOff(replannedAfterTheEvent, {
            event: 'Ellie unclasped both bracers in the warehouse',
            uptake: 'You took them off. Out here?',
        });
        assert.equal(beforeTheReplan.beatsChanged, false);
        assert.equal(replannedAfterTheEvent.beats[0].status, 'active');
    });

    it('does not count an out-of-character message as the reaction', async () => {
        const arc = makeAct();
        const oocChat = structuredClone(UPTAKE_CHAT);
        oocChat[1].mes = '[OOC: You took them off. Out here? That was not the plan.]';
        setupChat(oocChat, [arc]);

        const rejected = await claimBracersOff(arc, {
            event: 'Ellie unclasped both bracers in the warehouse',
            uptake: 'You took them off. Out here?',
        });

        assert.equal(rejected.beatsChanged, false);
        assert.equal(arc.beats[0].status, 'active');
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

describe('findWatchWindow — what one watcher call reads', () => {
    /** Index 4 is hidden; the reply is at 8, the player's turn before it at 7. */
    const messages = [
        { is_user: false, mes: 'reply 0' },
        { is_user: true, mes: 'turn 1' },
        { is_user: false, mes: 'reply 2' },
        { is_user: true, mes: 'turn 3' },
        { is_user: false, mes: 'a hidden summary', is_system: true },
        { is_user: false, mes: 'reply 5' },
        { is_user: true, mes: 'turn 6' },
        { is_user: true, mes: 'turn 7' },
        { is_user: false, mes: 'reply 8' },
    ];

    it('does not count an out-of-character message among the four: a talk out of character keeps the change in view', () => {
        const withOocTalk = [
            { is_user: true, mes: 'turn 0' },
            { is_user: false, mes: 'reply 1, the change' },
            { is_user: true, mes: 'turn 2' },
            { is_user: false, mes: 'reply 3' },
            { is_user: true, mes: '[OOC: stop, why did he do that?]' },
            { is_user: false, mes: '[OOC: You are right, here is what went wrong.]' },
            { is_user: true, mes: '(OOC: fine, go on)' },
            { is_user: false, mes: 'reply 7' },
            { is_user: true, mes: 'turn 8' },
            { is_user: false, mes: 'reply 9' },
        ];
        // Covered: 8 and 9. Story messages before them: 7, 3, 2 and 1; the three out-of-character ones lie in between.
        assert.deepEqual(findWatchWindow(withOocTalk, 9, null, true), { coveredFrom: 8, beatCheckFrom: 1 });
    });

    it('covers the player\'s turn and the reply, and gives the beat check the four story messages before them', () => {
        // Shown before 7: 6, 5, 3 and 2 — the hidden 4 is not counted.
        assert.deepEqual(findWatchWindow(messages, 8, null, true), { coveredFrom: 7, beatCheckFrom: 2 });
    });

    it('reads nothing earlier when the call checks no beat', () => {
        assert.deepEqual(findWatchWindow(messages, 8, null, false), { coveredFrom: 7, beatCheckFrom: 7 });
    });

    it('stops at the start of the chat', () => {
        assert.deepEqual(findWatchWindow(messages, 2, null, true), { coveredFrom: 1, beatCheckFrom: 0 });
    });
});

describe('findUptake — the two quotes of a fulfilled beat', () => {
    const storyTexts = [
        { index: 4, text: 'Martin lays the fused steel ring on the table between them.' },
        { index: 5, text: '"That was my watch," Lucy says and picks the ring up.' },
        { index: 6, text: '"That was my watch," Lucy says again. Martin nods slowly at her.' },
    ];

    it('names the message of the event and the later message of the reaction', () => {
        assert.deepEqual(
            findUptake('lays the fused steel ring on the table', 'Lucy says and picks the ring up', storyTexts),
            { eventAt: 4, uptakeAt: 5 },
        );
    });

    it('finds nothing when both quotes stand in the same message', () => {
        assert.equal(findUptake('Lucy says again', 'Martin nods slowly at her', storyTexts), null);
    });

    it('finds nothing when the reaction stands before the event', () => {
        assert.equal(findUptake('Lucy says and picks the ring up', 'lays the fused steel ring on the table', storyTexts), null);
    });

    it('finds nothing for a quote the texts do not hold, or with no texts at all', () => {
        assert.equal(findUptake('lays the fused steel ring on the table', 'She never said this line anywhere', storyTexts), null);
        assert.equal(findUptake('lays the fused steel ring on the table', 'Lucy says and picks the ring up', []), null);
    });

    it('finds nothing when one line serves as both quotes: the narrator repeating the player is no reaction', () => {
        // "That was my watch" stands in 5 and again in 6.
        assert.equal(findUptake('"That was my watch," Lucy says', '"That was my watch," Lucy says', storyTexts), null);
    });

    it('finds nothing when the reaction\'s words already stand in the event\'s message', () => {
        // The event counts at 5, the first message that holds it; "That was my watch" is in 5 too.
        assert.equal(findUptake('Lucy says and picks the ring up', 'That was my watch', storyTexts), null);
    });

    it('takes a repeated line at its first message as the event and at its last as the reaction', () => {
        // "That was my watch" stands in 5 and 6.
        assert.deepEqual(findUptake('"That was my watch," Lucy says', 'Martin nods slowly at her', storyTexts), { eventAt: 5, uptakeAt: 6 });
        assert.deepEqual(findUptake('lays the fused steel ring on the table', '"That was my watch," Lucy says', storyTexts), { eventAt: 4, uptakeAt: 6 });
    });
});

describe('watchAfterReply — a beat closes on uptake', () => {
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

    function bracerChat() {
        return [
            { is_user: true, name: 'Ellie', mes: 'I follow Noor into the warehouse.' },
            { is_user: false, name: 'Narrator', mes: 'Ellie unclasped both bracers in the warehouse and dropped them on the crate.' },
            { is_user: true, name: 'Ellie', mes: 'I rub my bare wrists and grin at Noor. "No limiter. Watch this."' },
            { is_user: false, name: 'Narrator', mes: 'Noor takes a step back from the crackling air around Ellie.' },
        ];
    }

    /** Answer the next watcher call with `answer` and keep the prompt it was sent. */
    function answerWith(answer) {
        const sent = { prompt: '' };
        ConnectionManagerRequestService.sendRequest = async (_profileId, messages) => {
            sent.prompt = messages[0].content;
            const text = JSON.stringify(answer);
            return () => (async function* () { yield { text }; })();
        };
        return sent;
    }

    it('sends the earlier messages, and closes the beat on a change one reply back that the player took up', async () => {
        const arc = makeAct();
        setupChat(bracerChat(), [arc]);
        const sent = answerWith({
            present: ['c_ellie'],
            fulfilled: [{ id: 'act00001:bracers_off', event: 'Ellie unclasped both bracers in the warehouse', uptake: 'I rub my bare wrists and grin at Noor' }],
        });

        const result = await watchAfterReply(3);

        const earlierAt = sent.prompt.indexOf('== EARLIER MESSAGES (for the beat check only; every other task reads COVERED MESSAGES) ==\n[#0] Ellie:');
        const coveredAt = sent.prompt.indexOf('== COVERED MESSAGES ==\n[#2] Ellie:');
        assert.ok(earlierAt > 0 && coveredAt > earlierAt, sent.prompt);
        assert.ok(sent.prompt.slice(earlierAt, coveredAt).includes('[#1] Narrator:\nEllie unclasped both bracers'));
        assert.equal(result.beatsChanged, true);
        assert.equal(arc.beats[0].status, 'completed');
        assert.equal(arc.beats[0].completion.at, 3);
        assert.equal(arc.beats[0].completion.eventQuote, 'Ellie unclasped both bracers in the warehouse');
        assert.equal(arc.beats[0].completion.uptakeQuote, 'I rub my bare wrists and grin at Noor');
    });

    it('leaves the beat open when the change and the reaction are both claimed from the reply just written', async () => {
        const arc = makeAct();
        setupChat(bracerChat().slice(0, 2), [arc]);
        answerWith({
            present: ['c_ellie'],
            fulfilled: [{ id: 'act00001:bracers_off', event: 'Ellie unclasped both bracers in the warehouse', uptake: 'dropped them on the crate' }],
        });

        const result = await watchAfterReply(1);

        assert.equal(result.beatsChanged, false);
        assert.equal(arc.beats[0].status, 'active');
    });
});
