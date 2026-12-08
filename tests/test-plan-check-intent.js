import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extension_settings } from '/scripts/extensions.js';
import { ConnectionManagerRequestService } from '/scripts/extensions/shared.js';
import { buildPlanCheckVariables, generateArc, clearTemplateCache } from '../lib/planning/generator.js';

const promptsDir = new URL('../prompts/', import.meta.url);
const read = name => readFileSync(new URL(name, promptsDir), 'utf8');

function makeArc(fields = {}) {
    return { premise: 'A debt.', direction: '', secrets: [], triggers: [], beats: [], ...fields };
}

describe('buildPlanCheckVariables: the author\'s answers', () => {
    it('renders each answer as a Q line and an A line', () => {
        const arc = makeArc({
            authorAnswers: [
                { question: 'How does the pressure work?', answer: 'Through deniable hints nobody admits.' },
                { question: 'Can anyone rescue her?', answer: 'No.' },
            ],
        });

        assert.equal(buildPlanCheckVariables(arc, null, null).AUTHOR_ANSWERS,
            '- Q: How does the pressure work?\n  A: Through deniable hints nobody admits.\n'
            + '- Q: Can anyone rescue her?\n  A: No.');
    });

    it('is (none) for an empty list and for an arc without one', () => {
        assert.equal(buildPlanCheckVariables(makeArc({ authorAnswers: [] }), null, null).AUTHOR_ANSWERS, '(none)');
        assert.equal(buildPlanCheckVariables(makeArc(), null, null).AUTHOR_ANSWERS, '(none)');
    });

    it('leaves out an entry without a question or an answer as text, and a list that is not one', () => {
        const arc = makeArc({
            authorAnswers: [
                { question: 'Who presses?', answer: '  ' },
                { question: 'How hard is the arc?', answer: 'Hard.' },
                null,
                { answer: 'No question.' },
            ],
        });

        assert.equal(buildPlanCheckVariables(arc, null, null).AUTHOR_ANSWERS, '- Q: How hard is the arc?\n  A: Hard.');
        assert.equal(buildPlanCheckVariables(makeArc({ authorAnswers: 'Hard.' }), null, null).AUTHOR_ANSWERS, '(none)');
    });

    it('check-plan.txt puts the answers under the public context', () => {
        assert.ok(read('check-plan.txt').includes(
            '== PUBLIC CONTEXT (never rewrite something just because it carries these out) ==\n'
            + 'Premise: {{PREMISE}}\n'
            + 'Direction: {{DIRECTION}}\n'
            + 'Author\'s answers:\n{{AUTHOR_ANSWERS}}\n\n'
            + '{{STORY_BLOCK}}== SECRETS ==',
        ));
    });
});

describe('check-plan.txt: four narrow jobs', () => {
    const checkTemplate = read('check-plan.txt');

    it('pins step 1: the revealed secrets are judged by the wording before the re-plan', () => {
        assert.ok(checkTemplate.includes('1. REVEALED SECRETS (only when a STORY SO FAR block is given above). List the ids from SECRETS BEFORE THIS RE-PLAN'));
    });

    it('pins step 3: rejects weak or-escapes in fulfillments', () => {
        assert.ok(checkTemplate.includes('weakened by an `or`-list where one branch is far easier than the beat\'s real bar'));
    });
});

describe('generate-arc.txt: dilemmas that cost, PC agency, world facts that agree with the cast', () => {
    const outlineTemplate = read('generate-arc.txt');

    it('pins PC agency rule and player ownership of unknown PC backstory', () => {
        assert.ok(outlineTemplate.includes('2. PLAN THE WORLD, NOT THE PLAYER CHARACTER'));
        assert.ok(outlineTemplate.includes('never script what the player character will feel, choose or surrender to.'));
        assert.ok(outlineTemplate.includes('What the story leaves unknown about the player character (their past, family, nature, what they own) is the player\'s to answer.'));
    });

    it('pins secrets as live agendas rather than coincidences or pre-solved mysteries', () => {
        assert.ok(outlineTemplate.includes('what someone in this arc is doing or hiding on purpose right now'));
        assert.ok(outlineTemplate.includes('A hidden connection counts only when someone arranged it'));
        assert.ok(outlineTemplate.includes('hands the player character a new problem, never the answer to an old mystery.'));
    });

    it('pins real leverage and costly dilemmas', () => {
        assert.ok(outlineTemplate.includes('Unless the direction or answers say otherwise, a pressure leaves a costly choice no ally can dissolve in one conversation.'));
    });

    it('pins world facts agreeing with the cast and avoiding sweeping claims', () => {
        assert.ok(outlineTemplate.includes('never make sweeping claims about "everyone" or "all of them", and always agree with established cast details (ages, roles, relations).'));
    });
});

describe('generateArc: a re-plan\'s kept world facts reach the plan check', () => {
    const originalFetch = globalThis.fetch;
    const originalSendRequest = ConnectionManagerRequestService.sendRequest;

    afterEach(() => {
        globalThis.fetch = originalFetch;
        ConnectionManagerRequestService.sendRequest = originalSendRequest;
        delete extension_settings.story_arc;
        clearTemplateCache();
    });

    /** Serve the real prompt templates; answer each call with the next text. */
    function installBackend(answers) {
        const sentPrompts = [];
        globalThis.fetch = async (url) => new Response(read(String(url).split('/').pop()));
        ConnectionManagerRequestService.sendRequest = async (profileId, messages) => {
            sentPrompts.push(messages[0].content);
            const text = answers.shift();
            return () => (async function* () { yield { text }; })();
        };
        return sentPrompts;
    }

    it('a re-plan stores no invented-id mark, and the check judges the old wording of a rewritten secret', async () => {
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'profile-1' };
        const storedAct = {
            id: 'arc-1', title: 'The Quiet Debt', status: 'active', tier: 'episode', focus: 'normal',
            messageStart: 100, lastFulfilledAt: 130, direction: '', premise: 'A debt comes due.',
            themes: [], tone: '', directives: [], antiPatterns: [], worldFacts: [],
            secrets: [{ id: 'forged_ledger', content: 'The ledger is forged.', revealPhase: 'any', disclosed: false, holders: ['Tomas'] }],
            foreshadowing: [], triggers: [], characters: [], estimatedLength: 14,
            beats: [{ id: 'summons', intention: 'She has received the summons.', status: 'active', unlockAfter: [] }],
        };
        const generatedPlan = JSON.stringify({
            title: 'Model title',
            premise: 'A debt comes due.',
            beats: [{ id: 'ledger', pressure: 'The ledger is due at dawn.', intention: 'She has read the ledger.' }],
            secrets: [
                { id: 'forged_ledger', content: 'The brother forged the ledger.' },
                { content: 'The brother is dying.' },
            ],
            triggers: [],
            worldFacts: [],
        });
        const planCheckAnswer = JSON.stringify({ revealed: ['forged_ledger'], rewrites: [], gates: [] });
        const sentPrompts = installBackend(['The ledger came out in the square.', generatedPlan, planCheckAnswer]);
        const context = {
            character: null,
            persona: { name: '', description: '' },
            lorebook: { constants: [], arcSummaries: [], recent: [] },
            chatHistory: [],
            existingArcs: [storedAct],
        };

        const result = await generateArc(context, '', {}, { reviseArc: storedAct });

        assert.equal(result.error, null);
        assert.ok(sentPrompts[2].includes('== SECRETS BEFORE THIS RE-PLAN ==\n'
            + 'The arc\'s secrets as they were worded while the story above was played. Step 1 judges these.\n'
            + '- [forged_ledger] The ledger is forged.\n'));
        assert.deepEqual(result.arc.secrets, [
            { id: 'forged_ledger', content: 'The ledger is forged.', revealPhase: 'any', disclosed: true, holders: ['Tomas'] },
            { id: 'secret_2', content: 'The brother is dying.', revealPhase: 'any', disclosed: false, holders: [] },
        ]);
    });

    it('the outline is shown the old facts, and the facts it kept are numbered in WORLD FACTS', async () => {
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'profile-1' };
        const storedAct = {
            id: 'arc-1', title: 'The Quiet Debt', status: 'active', tier: 'episode', focus: 'normal',
            messageStart: 100, lastFulfilledAt: 130, direction: '', premise: 'A debt comes due.',
            themes: [], tone: '', directives: [], antiPatterns: [],
            worldFacts: ['The creditor cannot touch her savings.', 'Everyone in town owes the creditor.'],
            secrets: [], foreshadowing: [], triggers: [], characters: [], estimatedLength: 14,
            beats: [{ id: 'summons', intention: 'She has received the summons.', status: 'active', unlockAfter: [] }],
        };
        const generatedPlan = JSON.stringify({
            title: 'Model title',
            premise: 'A debt comes due.',
            beats: [{ id: 'ledger', pressure: 'The ledger is due at dawn.', intention: 'She has read the ledger.' }],
            secrets: [],
            triggers: [],
            worldFacts: ['The creditor cannot touch her savings.', 'Everyone in town owes the creditor.'],
        });
        const planCheckAnswer = JSON.stringify({ revealed: [], rewrites: [{ kind: 'worldFact', id: 1, text: 'The baker and the mayor owe the creditor.' }], gates: [] });
        const sentPrompts = installBackend(['The story stands still.', generatedPlan, planCheckAnswer]);
        const context = {
            character: null,
            persona: { name: '', description: '' },
            lorebook: { constants: [], arcSummaries: [], recent: [] },
            chatHistory: [],
            existingArcs: [storedAct],
        };

        const result = await generateArc(context, '', {}, { reviseArc: storedAct });

        assert.equal(result.error, null);
        assert.ok(sentPrompts[1].includes('- The creditor cannot touch her savings.\n- Everyone in town owes the creditor.'));
        assert.ok(sentPrompts[2].includes('== WORLD FACTS ==\n- [0] The creditor cannot touch her savings.\n- [1] Everyone in town owes the creditor.\n'));
        assert.deepEqual(result.arc.worldFacts, ['The creditor cannot touch her savings.', 'The baker and the mayor owe the creditor.']);
    });
});
