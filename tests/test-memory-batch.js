import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chat, chat_metadata, extension_settings, mockSortedEntries, ConnectionManagerRequestService } from './mocks/st-mocks.js';
import {
    applyMemoryBatchAnswer, BATCH_INTERVAL, buildKnowledgeBlock, isCoveredByLorebook,
    listVoiceAnchorCandidates, maybeRunMemoryBatch, SETTLE_LAG,
} from '../lib/knowledge/memory-batch.js';
import { migrateKnowledgeLedger, withoutTaggedElements } from '../lib/knowledge/ledger-ops.js';
import { clearTemplateCache } from '../lib/planning/generator.js';
import { estimateTokens } from '../lib/context/chat-history.js';

const BATCH_TEMPLATE = readFileSync(new URL('../prompts/update-memory.txt', import.meta.url), 'utf8');
const originalFetch = globalThis.fetch;
const originalSendRequest = ConnectionManagerRequestService.sendRequest;

function baseLedger() {
    return {
        characters: [
            { id: 'c_ellie', name: 'Ellie', aliases: ['Dice'], scenesSeen: 5, details: { age: [{ value: '18', at: null, by: 'user' }] } },
            { id: 'c_noor', name: 'Noor', aliases: [], scenesSeen: 3 },
            { id: 'c_dougal', name: 'Dougal', aliases: [], scenesSeen: 1 },
            { id: 'c_vera', name: 'Vera', aliases: [], scenesSeen: 4 },
        ],
        facts: [],
        scene: { at: 20, present: ['c_ellie', 'c_noor'] },
        sceneHistory: [],
        meetings: [
            { at: 5, present: ['c_ellie', 'c_noor', 'c_dougal', 'c_vera'] },
        ],
        lastUpdatedAt: 20,
    };
}

describe('voice anchor eligibility & lorebook deduplication', () => {
    it('selects recurring characters (>=3 scenes) without an anchor and NOT covered by an enabled lorebook entry', () => {
        const ledger = baseLedger();
        const lorebook = [
            { uid: 1, comment: 'Ellie Masters — Hero Sheet', key: ['Ellie', 'Dice'], disable: false },
            { uid: 2, comment: 'Disabled Noor draft', key: ['Noor'], disable: true },
        ];
        assert.equal(isCoveredByLorebook(ledger.characters[0], lorebook), true);
        assert.equal(isCoveredByLorebook(ledger.characters[1], lorebook), false);

        const candidates = listVoiceAnchorCandidates(ledger, lorebook);
        assert.deepEqual(candidates.map(c => c.id), ['c_noor', 'c_vera']);
    });
});

describe('applyMemoryBatchAnswer', () => {
    it('writes voice anchors once, respects user-locked details, updates StoryImage appearance, records restricted facts, and merges duplicates', () => {
        const ledger = baseLedger();
        ledger.characters.push({ id: 'c_dup', name: 'Noor Haddad', aliases: [], scenesSeen: 1 });

        const counts = applyMemoryBatchAnswer({
            ledger,
            answer: {
                voiceAnchors: [
                    { id: 'c_noor', anchor: 'Warm dry humour, fast hands; dark curls pinned back, ink-stained fingers.' },
                    { id: 'c_dougal', anchor: 'Should be ignored because scenesSeen < 3.' },
                ],
                details: [
                    { id: 'c_ellie', kind: 'age', value: '16' }, // user-locked -> must stay 18!
                    { id: 'c_noor', kind: 'hair', value: 'dark curls' },
                    { id: 'c_noor', kind: 'role', value: 'archivist' },
                ],
                learned: [
                    { text: 'Noor forged the harbour manifests', holders: ['c_noor', 'c_ellie'], how: 'told', toldBy: 'c_noor' },
                ],
                merges: [
                    { keep: 'c_noor', merge: 'c_dup' },
                ],
            },
            windowEnd: 15,
            windowEndId: 'm15',
            lorebookEntries: [],
            withDetails: true,
            withAppearance: true,
        });

        assert.equal(counts.anchorsWritten, 1);
        assert.equal(counts.merges, 1);
        const ellie = ledger.characters.find(c => c.id === 'c_ellie');
        const noor = ledger.characters.find(c => c.id === 'c_noor');
        const dougal = ledger.characters.find(c => c.id === 'c_dougal');
        assert.equal(ellie.details.age.at(-1).value, '18', 'user-locked age preserved');
        assert.equal(noor.voiceAnchor, 'Warm dry humour, fast hands; dark curls pinned back, ink-stained fingers.');
        assert.equal(noor.details.hair.at(-1).value, 'dark curls');
        assert.equal(noor.details.role.at(-1).value, 'archivist');
        assert.ok(noor.aliases.includes('Noor Haddad'));
        assert.equal(dougal.voiceAnchor, undefined);
        assert.equal(ledger.facts.length, 1);
        assert.equal(ledger.facts[0].text, 'Noor forged the harbour manifests');
        const noorHolder = ledger.facts[0].holders.find(h => h.characterId === 'c_noor');
        const ellieHolder = ledger.facts[0].holders.find(h => h.characterId === 'c_ellie');
        assert.equal(noorHolder.how, 'witnessed');
        assert.equal(noorHolder.toldBy, null);
        assert.equal(ellieHolder.how, 'told');
        assert.equal(ellieHolder.toldBy, 'c_noor');
    });

    it('adds toldBy to holders automatically on learned and holdersAdded so told facts never omit the speaker', () => {
        const ledger = baseLedger();
        ledger.facts.push({
            id: 'f_existing',
            text: 'The van tunnel holds 144 minutes.',
            public: false,
            holders: [{ characterId: 'c_vera', how: 'witnessed', toldBy: null, at: 5 }],
        });

        applyMemoryBatchAnswer({
            ledger,
            answer: {
                learned: [
                    { text: 'Permanent cradles sit under Greenwich.', holders: ['c_ellie'], how: 'told', toldBy: 'c_noor' },
                ],
                holdersAdded: [
                    { factId: 'f_existing', holders: ['c_ellie'], how: 'told', toldBy: 'c_noor' },
                ],
            },
            windowEnd: 25,
            windowEndId: 'm25',
        });

        const learnedFact = ledger.facts.find(f => f.text === 'Permanent cradles sit under Greenwich.');
        assert.deepEqual(
            learnedFact.holders.map(h => [h.characterId, h.how, h.toldBy]),
            [
                ['c_ellie', 'told', 'c_noor'],
                ['c_noor', 'witnessed', null],
            ],
        );

        const existingFact = ledger.facts.find(f => f.id === 'f_existing');
        assert.deepEqual(
            existingFact.holders.map(h => [h.characterId, h.how, h.toldBy]),
            [
                ['c_vera', 'witnessed', null],
                ['c_ellie', 'told', 'c_noor'],
                ['c_noor', 'witnessed', null],
            ],
        );
    });

    it('does not add toldBy when no listener in holders resolves', () => {
        const ledger = baseLedger();
        ledger.facts.push({
            id: 'f_existing',
            text: 'The van tunnel holds 144 minutes.',
            public: false,
            holders: [{ characterId: 'c_vera', how: 'witnessed', toldBy: null, at: 5 }],
        });

        applyMemoryBatchAnswer({
            ledger,
            answer: {
                learned: [
                    { text: 'Secret told only to unnamed guard.', holders: ['a guard'], how: 'told', toldBy: 'c_noor' },
                ],
                holdersAdded: [
                    { factId: 'f_existing', holders: ['a guard'], how: 'told', toldBy: 'c_noor' },
                ],
            },
            windowEnd: 25,
            windowEndId: 'm25',
        });

        assert.equal(ledger.facts.length, 1, 'no fact created when no listener resolves');
        assert.deepEqual(ledger.facts[0].holders.map(h => h.characterId), ['c_vera']);
    });
});

describe('buildKnowledgeBlock — slim depth-1 formatting', () => {
    it('includes voice anchor and appearance for present characters, intersects Has met with covered characters only, and skips recent shared recaps while keeping asymmetric secrets', () => {
        const ledger = baseLedger();
        ledger.characters[1].voiceAnchor = 'Warm dry humour; dark curls.';
        ledger.characters[1].details = { hair: [{ value: 'dark curls', at: 10 }], role: [{ value: 'archivist', at: 10 }] };
        // Add 25 extra characters that Ellie met long ago — none are present or talked about.
        for (let i = 0; i < 25; i++) {
            const id = `c_extra_${i}`;
            ledger.characters.push({ id, name: `Extra${i}`, aliases: [], scenesSeen: 1 });
            ledger.meetings.push({ at: 2, present: ['c_ellie', id] });
        }
        ledger.facts = [
            // Recent recap shared by ALL present characters (Ellie & Noor) -> SKIPPED!
            { id: 'f_recap', text: 'They rolled a 5 on the die', public: false, holders: [
                { characterId: 'c_ellie', how: 'witnessed', toldBy: null, at: 19 },
                { characterId: 'c_noor', how: 'witnessed', toldBy: null, at: 19 },
            ] },
            // Recent ASYMMETRIC secret (only Ellie knows, Noor is present and does NOT know) -> KEPT!
            { id: 'f_asym', text: 'Ellie hid the real key in her boot', public: false, holders: [
                { characterId: 'c_ellie', how: 'witnessed', toldBy: null, at: 19 },
            ] },
            // Older shared secret -> KEPT!
            { id: 'f_old', text: 'Ellie is Dice', public: false, holders: [
                { characterId: 'c_ellie', how: 'witnessed', toldBy: null, at: 2 },
                { characterId: 'c_noor', how: 'witnessed', toldBy: null, at: 2 },
            ] },
            // Public fact -> SKIPPED (restricted facts only)!
            { id: 'f_pub', text: 'The mayor resigned on TV', public: true, holders: [
                { characterId: 'c_ellie', how: 'witnessed', toldBy: null, at: 3 },
            ] },
        ];

        // Make Dougal a stranger to Noor (only Ellie has met Dougal) so Has met: carries a real asymmetry.
        ledger.meetings = [
            { at: 5, present: ['c_ellie', 'c_noor'] },
            { at: 6, present: ['c_ellie', 'c_dougal'] },
        ];
        const chatMessages = Array.from({ length: 21 }, (_, idx) => ({
            is_user: idx % 2 === 0,
            mes: idx === 20 ? 'Have you heard from Dougal today? <bst><lc>Vera lives here</lc></bst>' : `Turn ${idx}`,
        }));

        const block = buildKnowledgeBlock(ledger, chatMessages, true, true);
        assert.ok(block.includes('ELLIE (present)'), 'canonical name only — aliases omitted from depth-1 heading');
        assert.equal(block.includes('ELLIE (Dice)'), false, 'secret alias not broadcast on depth-1 heading');
        assert.ok(block.includes('NOOR (present)'));
        assert.ok(block.includes('Voice & look: Warm dry humour; dark curls.'));
        assert.ok(block.includes('Appearance: hair: dark curls'));
        assert.ok(block.includes('DOUGAL (talked about)'));
        // Asymmetric Has met: Noor has met Ellie (not Dougal), so Noor prints Has met: Ellie;
        // Ellie has met both Noor and Dougal (all covered), so Ellie omits redundant Has met:
        assert.ok(block.includes('NOOR (present)\nVoice & look: Warm dry humour; dark curls.\nDetails: role: archivist\nAppearance: hair: dark curls\nHas met: Ellie'));
        assert.equal(block.includes('Has met: Noor, Dougal'), false);
        assert.equal(block.includes('Extra0'), false);
        assert.equal(block.includes('Vera'), false, 'custom <bst> status block stripped before talked-about detection');
        // Facts filtering
        assert.equal(block.includes('rolled a 5'), false, 'recent shared recap skipped');
        assert.equal(block.includes('mayor resigned'), false, 'public fact skipped');
        assert.ok(block.includes('- Ellie hid the real key in her boot — known only to Ellie'), 'recent asymmetric secret kept');
        assert.ok(block.includes('- Ellie is Dice — known only to Ellie and Noor'), 'older secret kept');
    });

    it('matches talked-about characters by unambiguous surname while ignoring shared surnames, bare titles, and multi-word alias fragments', () => {
        const ledger = {
            characters: [
                { id: 'c_lucy', name: 'Lucy', aliases: [], scenesSeen: 10 },
                { id: 'c_martin', name: 'Martin Falk', aliases: [], scenesSeen: 10 },
                { id: 'c_vera', name: 'Vera Savarin', aliases: [], scenesSeen: 5 },
                { id: 'c_brenner', name: 'Doctor H. Brenner', aliases: ['Quiet Girl'], scenesSeen: 4 },
                { id: 'c_kranz', name: 'Kranz, D.', aliases: [], scenesSeen: 2 },
                { id: 'c_petra', name: 'Petra Kowalski', aliases: [], scenesSeen: 2 },
                { id: 'c_gemma', name: 'Gemma Kowalski', aliases: [], scenesSeen: 2 },
            ],
            facts: [],
            scene: { at: 10, present: ['c_lucy', 'c_martin'] },
            sceneHistory: [],
            meetings: [{ at: 10, present: ['c_lucy', 'c_martin', 'c_vera'] }],
        };

        const chatWithSurname = [
            { is_user: true, mes: 'You will have to face Dr. Savarin and Kranz later — tell Kowalski the doctor and the girl called.' },
        ];
        const block = buildKnowledgeBlock(ledger, chatWithSurname, false, false);
        assert.ok(block.includes('VERA SAVARIN (talked about)'), 'unique surname matched via Dr. Savarin');
        assert.ok(block.includes('KRANZ, D. (talked about)'), 'comma-inverted surname matched via Kranz');
        assert.equal(block.includes('DOCTOR H. BRENNER'), false, 'bare title "doctor" and alias fragment "girl" must not match Brenner');
        assert.equal(block.includes('PETRA KOWALSKI'), false, 'shared surname Kowalski must not match Petra');
        assert.equal(block.includes('GEMMA KOWALSKI'), false, 'shared surname Kowalski must not match Gemma');
    });

    it('batch memory prompt forbids negative-knowledge wording, non-person holders, and first-name merges', () => {
        assert.ok(BATCH_TEMPLATE.includes('State each fact positively'));
        assert.ok(BATCH_TEMPLATE.includes('people only — never places or organizations'));
        assert.ok(BATCH_TEMPLATE.includes('Never merge two different people who merely share a first name'));
    });

    it('collapses off-scene facts into one boundary line when every other covered character holds zero restricted facts', () => {
        const ledger = {
            characters: [
                { id: 'c_ellie', name: 'Ellie Masters', aliases: ['@yorkville_hop', 'Dice'], scenesSeen: 10 },
                { id: 'c_holden', name: 'Holden', aliases: [], scenesSeen: 3 },
                { id: 'c_hayden', name: 'Hayden', aliases: [], scenesSeen: 3 },
            ],
            facts: [
                { id: 'f1', text: 'Ellie is @yorkville_hop', public: false, holders: [{ characterId: 'c_ellie', how: 'witnessed', toldBy: null, at: 5 }] },
                { id: 'f2', text: 'Broderick drives a town car', public: false, holders: [{ characterId: 'c_ellie', how: 'witnessed', toldBy: null, at: 15 }] },
            ],
            scene: { at: 20, present: ['c_ellie', 'c_holden', 'c_hayden'] },
            sceneHistory: [],
            meetings: [{ at: 20, present: ['c_ellie', 'c_holden', 'c_hayden'] }],
        };

        const block = buildKnowledgeBlock(ledger, [], false, false);
        assert.equal(block.includes('@yorkville_hop'), false, 'aliases and solo facts stay out of depth 1');
        assert.equal(block.includes('Broderick'), false);
        assert.equal(block.includes('Has met:'), false, 'all-met present characters emit no redundant Has met line');
        assert.ok(block.includes("- Holden and Hayden know none of Ellie Masters's restricted facts."));
    });

    it('withoutTaggedElements strips <bst> status blocks while keeping prose inside HTML tags', () => {
        const raw = '<i>"Nice jump,"</i> he said.\n<bst><lc>East 82nd Street, Yorkville</lc><np>Vera</np></bst>';
        const clean = withoutTaggedElements(raw);
        assert.ok(clean.includes('"Nice jump," he said.'));
        assert.equal(clean.includes('Yorkville'), false);
        assert.equal(clean.includes('Vera'), false);
    });

    it('enforces the token cap on restricted facts', () => {
        const ledger = baseLedger();
        ledger.facts.push({
            id: 'f_noor',
            text: 'Noor knows the side door code.',
            public: false,
            holders: [{ characterId: 'c_noor', how: 'witnessed', toldBy: null, at: 1 }],
        });
        for (let i = 0; i < 60; i++) {
            ledger.facts.push({
                id: `f_${i}`,
                text: `Secret fact number ${i} about a hidden transaction in the docks warehouse that nobody else knows.`,
                public: false,
                holders: [{ characterId: 'c_ellie', how: 'witnessed', toldBy: null, at: i }],
            });
        }
        const block = buildKnowledgeBlock(ledger, [], false, false, 300);
        assert.ok(estimateTokens(block) <= 300, `expected <= 300 tokens, got ${estimateTokens(block)}`);
        assert.ok(block.includes('Secret fact number 59'), 'newest secrets kept first');
        assert.equal(block.includes('Secret fact number 0'), false, 'oldest secrets trimmed');
    });
});

describe('maybeRunMemoryBatch — 10-message cadence over settled text', () => {
    beforeEach(() => {
        clearTemplateCache();
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'p1', knowledgeTracker: { enabled: true, characterDetails: true, appearance: true } };
        mockSortedEntries.length = 0;
        globalThis.fetch = async () => new Response(BATCH_TEMPLATE);
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        ConnectionManagerRequestService.sendRequest = originalSendRequest;
        delete extension_settings.story_arc;
        delete chat_metadata.story_arc;
        chat.length = 0;
        clearTemplateCache();
    });

    it('waits until BATCH_INTERVAL settled messages exist SETTLE_LAG turns behind HEAD', async () => {
        let calls = 0;
        ConnectionManagerRequestService.sendRequest = async () => {
            calls++;
            const text = JSON.stringify({ voiceAnchors: [], details: [], learned: [], holdersAdded: [], retracted: [], merges: [] });
            return () => (async function* () { yield { text }; })();
        };

        chat.length = 0;
        for (let i = 0; i < BATCH_INTERVAL + SETTLE_LAG - 1; i++) {
            chat.push({ is_user: i % 2 === 0, name: 'Test', mes: `Story turn ${i}` });
        }
        chat_metadata.story_arc = { version: 1, arcs: [], settings: {}, knowledge: { ...baseLedger(), lastUpdatedAt: null } };

        assert.equal(await maybeRunMemoryBatch(), false, 'one short of settled threshold');
        assert.equal(calls, 0);

        chat.push({ is_user: false, name: 'Test', mes: 'Story turn threshold' });
        assert.equal(await maybeRunMemoryBatch(), true, 'runs once threshold is reached');
        assert.equal(calls, 1);
        assert.equal(chat_metadata.story_arc.knowledge.lastBatchAt, chat.length - 1 - SETTLE_LAG);
    });

    it('caps any batch window to 20 messages and seeds lastBatchAt from lastUpdatedAt on legacy chats', async () => {
        const legacy = { ...baseLedger(), lastUpdatedAt: 150 };
        migrateKnowledgeLedger(legacy);
        assert.equal(legacy.lastBatchAt, 150, 'migration seeds lastBatchAt from lastUpdatedAt');

        let promptSeen = '';
        ConnectionManagerRequestService.sendRequest = async (_profile, messages) => {
            promptSeen = messages[0].content;
            const text = JSON.stringify({ voiceAnchors: [], details: [], learned: [], holdersAdded: [], retracted: [], merges: [] });
            return () => (async function* () { yield { text }; })();
        };

        chat.length = 0;
        for (let i = 0; i < 40; i++) {
            chat.push({ is_user: i % 2 === 0, name: 'Test', mes: `Long story turn ${i}` });
        }
        chat[30] = { is_user: true, name: 'Test', mes: '((OOC: Marcus is actually 42, not 35))' };
        chat_metadata.story_arc = { version: 1, arcs: [], settings: {}, knowledge: { ...baseLedger(), lastUpdatedAt: null } };

        assert.equal(await maybeRunMemoryBatch(), true);
        assert.ok(!promptSeen.includes('[#0]'), 'oldest messages beyond 20-message cap are omitted');
        assert.ok(promptSeen.includes('Marcus is actually 42'), 'user OOC correction reaches batch prompt for retraction');
    });
});

describe('migrateKnowledgeLedger', () => {
    it('preserves existing characters, scenes, and hand-set user details while seeding scenesSeen', () => {
        const legacy = {
            characters: [
                { id: 'c1', name: 'Ellie', aliases: ['Dice'], details: { hair: [{ value: 'black bob', at: null, by: 'user' }] } },
            ],
            facts: [],
            scene: { at: 10, present: ['c1'] },
            sceneHistory: [{ at: 2, present: ['c1'] }, { at: 6, present: ['c1'] }],
            lastUpdatedAt: 10,
        };
        const changed = migrateKnowledgeLedger(legacy);
        assert.equal(changed, true);
        assert.equal(legacy.characters[0].scenesSeen, 3);
        assert.equal(legacy.characters[0].details.hair[0].value, 'black bob');
        assert.equal(legacy.characters[0].details.hair[0].by, 'user');
    });
});
