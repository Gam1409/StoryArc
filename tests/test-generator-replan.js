import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extension_settings } from '/scripts/extensions.js';
import { ConnectionManagerRequestService } from '/scripts/extensions/shared.js';
import { generateArc, clearTemplateCache } from '../lib/planning/generator.js';

// A re-plan's premise through the whole generation (ADR-0003): the backend is
// the Connection Manager profile mock and the templates are the real prompt
// files, so the test reads what the model is actually sent.

const originalFetch = globalThis.fetch;
const originalSendRequest = ConnectionManagerRequestService.sendRequest;
const promptsDir = new URL('../prompts/', import.meta.url);

/**
 * Serve the real prompt templates, and answer each LLM call with the next
 * queued text. Returns the prompts the model was sent, in call order.
 */
function installBackend(answers) {
    const sentPrompts = [];
    globalThis.fetch = async (url) => new Response(readFileSync(new URL(String(url).split('/').pop(), promptsDir), 'utf8'));
    ConnectionManagerRequestService.sendRequest = async (profileId, messages) => {
        sentPrompts.push(messages[0].content);
        const text = answers.shift();
        return () => (async function* () { yield { text }; })();
    };
    return sentPrompts;
}

const harvestedContext = {
    character: null,
    persona: { name: '', description: '' },
    lorebook: { constants: [], arcSummaries: [], recent: [] },
    chatHistory: [],
    existingArcs: [],
};

/** A stored episode being re-planned: one fulfilled beat, one open one. */
function storedEpisode() {
    return {
        id: 'arc-1',
        title: 'The Quiet Debt',
        status: 'active',
        tier: 'episode',
        focus: 'spotlight',
        messageStart: 100,
        lastFulfilledAt: 130,
        direction: 'She pays what she owes.',
        premise: 'A debt comes due, and Mira must pay it alone.',
        themes: [],
        tone: '',
        directives: [],
        antiPatterns: [],
        secrets: [{ id: 'brother', content: 'The creditor is her brother.', revealPhase: 'climax', disclosed: false }],
        foreshadowing: [],
        beats: [
            { id: 'summons', intention: 'She has received the summons.', status: 'completed', unlockAfter: [] },
            { id: 'messenger', intention: 'She has confronted the messenger.', status: 'active', unlockAfter: [] },
        ],
        escalation: '',
        triggers: [],
        characters: [],
        estimatedLength: 14,
    };
}

const generatedPlan = JSON.stringify({
    title: 'Model-invented title',
    premise: 'Mira no longer pays alone: her sister stands with her against the debt.',
    beats: [{ id: 'ledger', pressure: 'The ledger is due at dawn.', intention: 'She has read the ledger.' }],
    secrets: [],
    triggers: [{ id: 'flees', condition: 'she flees', action: 'the guard says her brother sent him' }],
});

const planCheckAnswer = JSON.stringify({
    revealed: [],
    rewrites: [{ kind: 'trigger', id: 'flees', text: 'the guard follows at a distance' }],
    gates: [],
});

describe('generateArc: a re-plan proposes the premise', () => {
    beforeEach(() => {
        clearTemplateCache();
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'profile-1' };
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        ConnectionManagerRequestService.sendRequest = originalSendRequest;
        delete extension_settings.story_arc;
        clearTemplateCache();
    });

    it('asks Phase 2 for a premise, keeps the stored one and checks the plan against the proposal', async () => {
        const sentPrompts = installBackend(['The story stands at a crossroads.', generatedPlan, planCheckAnswer]);

        const result = await generateArc(harvestedContext, 'She pays what she owes.', {}, { reviseArc: storedEpisode() });

        assert.equal(result.error, null);
        // Phase 1, Phase 2, the plan check: no call added.
        assert.equal(sentPrompts.length, 3);

        const phase2Prompt = sentPrompts[1];
        assert.ok(!phase2Prompt.includes('Keep the premise as given'));
        assert.ok(phase2Prompt.includes('Write a premise for the arc as it stands now, keeping what the current premise says that is still true.'));
        assert.ok(phase2Prompt.includes('Current premise: A debt comes due, and Mira must pay it alone.'));
        // The thread block names rulings as a rule; no ruling and no rulings block is sent.
        assert.ok(!phase2Prompt.includes('The player\'s rulings (binding'));
        assert.ok(!phase2Prompt.includes('follows every one of the player\'s rulings'));

        assert.equal(result.arc.premise, 'A debt comes due, and Mira must pay it alone.');
        assert.equal(result.arc.proposedPremise, 'Mira no longer pays alone: her sister stands with her against the debt.');
        assert.equal(result.arc.title, 'The Quiet Debt');

        const planCheckPrompt = sentPrompts[2];
        assert.ok(planCheckPrompt.includes('Premise: Mira no longer pays alone: her sister stands with her against the debt.\n'));
        assert.ok(!planCheckPrompt.includes('Premise: A debt comes due'));
        assert.equal(result.arc.triggers.find(trigger => trigger.id === 'flees').action, 'the guard follows at a distance');
    });

    it('sends a new plan no arc-so-far block, and the premise contract with its plain-view sentence', async () => {
        const sentPrompts = installBackend(['The story stands at a crossroads.', generatedPlan, planCheckAnswer]);

        const result = await generateArc(harvestedContext, '');

        assert.equal(result.error, null);
        assert.equal(sentPrompts.length, 3);
        const phase2Prompt = sentPrompts[1];
        assert.ok(!phase2Prompt.includes('== ARC SO FAR =='));
        assert.ok(!phase2Prompt.includes('Write a premise for the arc as it stands now'));
        assert.ok(phase2Prompt.includes(
            '"premise": "2-4 sentences: dramatic situation and question in plain view to the player — state no secret, no planned outcome, and stage no scene.",',
        ));
        assert.equal(result.arc.premise, 'Mira no longer pays alone: her sister stands with her against the debt.');
        assert.equal('proposedPremise' in result.arc, false);
    });
});

describe('generateArc: a re-plan follows the stored rulings', () => {
    beforeEach(() => {
        clearTemplateCache();
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'profile-1' };
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        ConnectionManagerRequestService.sendRequest = originalSendRequest;
        delete extension_settings.story_arc;
        clearTemplateCache();
    });

    /** The stored episode with two rulings, one answered by an earlier re-plan. */
    function episodeWithRulings() {
        return {
            ...storedEpisode(),
            rulings: [
                { id: 'r1', text: 'Mira never pays alone.', at: 120, answeredAt: 125 },
                { id: 'r2', text: 'The creditor stays offscreen.', at: 128, messageId: 'm128' },
            ],
        };
    }

    it('sends both rulings to Phase 1 and Phase 2, with no call added', async () => {
        const sentPrompts = installBackend(['The story stands at a crossroads.', generatedPlan, planCheckAnswer]);
        const context = { ...harvestedContext, existingArcs: [storedEpisode()] };

        const result = await generateArc(context, 'She pays what she owes.', {}, { reviseArc: episodeWithRulings() });

        assert.equal(result.error, null);
        assert.equal(sentPrompts.length, 3);

        const [phase1Prompt, phase2Prompt, planCheckPrompt] = sentPrompts;
        assert.ok(phase1Prompt.includes(
            '[SPOTLIGHT] [BEING RE-PLANNED] "The Quiet Debt" — A debt comes due, and Mira must pay it alone.\n'
            + 'Overruled by the player:\n'
            + '- "Mira never pays alone."\n'
            + '- "The creditor stays offscreen."',
        ));

        assert.ok(phase2Prompt.includes(
            'The player\'s rulings (binding: they override the premise and the earlier plan):\n'
            + '- "Mira never pays alone."\n'
            + '- "The creditor stays offscreen."',
        ));
        assert.ok(phase2Prompt.includes('Write a premise for the arc as it stands now that follows the player\'s notes and rulings below'));

        assert.ok(planCheckPrompt.includes(
            'Premise: Mira no longer pays alone: her sister stands with her against the debt.\n'
            + 'Direction: She pays what she owes.\n',
        ));
        // The plan check still runs and its rewrites still apply.
        assert.equal(result.arc.triggers.find(trigger => trigger.id === 'flees').action, 'the guard follows at a distance');
        assert.deepEqual(result.arc.rulings, [
            { id: 'r1', text: 'Mira never pays alone.', at: 120, answeredAt: 125 },
            { id: 'r2', text: 'The creditor stays offscreen.', at: 128, messageId: 'm128' },
        ]);
    });

    it('sends a ruling the player removed in step 2 to no call', async () => {
        const sentPrompts = installBackend(['The story stands at a crossroads.', generatedPlan, planCheckAnswer]);
        // The wizard hands the re-plan arc over without the removed ruling.
        const reviseArc = { ...episodeWithRulings(), rulings: [{ id: 'r2', text: 'The creditor stays offscreen.', at: 128 }] };
        const context = { ...harvestedContext, existingArcs: [episodeWithRulings()] };

        const result = await generateArc(context, '', {}, { reviseArc });

        assert.equal(result.error, null);
        assert.equal(sentPrompts.length, 3);
        assert.ok(!sentPrompts[0].includes('Mira never pays alone.'));
        assert.ok(!sentPrompts[1].includes('Mira never pays alone.'));
        assert.ok(sentPrompts[0].includes('"The creditor stays offscreen."'));
        assert.ok(sentPrompts[1].includes('"The creditor stays offscreen."'));
    });

    it('sends a new arc no rulings block', async () => {
        const sentPrompts = installBackend(['The story stands at a crossroads.', generatedPlan, planCheckAnswer]);

        await generateArc(harvestedContext, '');

        assert.ok(!sentPrompts[1].includes('The player\'s rulings (binding'));
        assert.ok(!sentPrompts[1].includes('== ARC SO FAR =='));
    });
});

describe('generateArc: a re-plan counts what already happened toward the tier\'s beat count (#103)', () => {
    const sceneSentence = 'On a re-plan the TIER block\'s count covers the whole arc: your scene beats and the scene beats below under Already happened count together toward its range. Write only the scenes that remain, and always at least one, even when that leaves fewer new scene beats than the range asks for.';
    const milestoneSentence = 'On a re-plan the TIER block\'s count covers the whole arc: your milestones and the milestones below under Already happened and Passed over count together toward its minimum and its usual ceiling. Write only the steps that remain, and always at least one, even when that leaves fewer new milestones than the minimum.';

    beforeEach(() => {
        clearTemplateCache();
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'profile-1' };
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        ConnectionManagerRequestService.sendRequest = originalSendRequest;
        delete extension_settings.story_arc;
        clearTemplateCache();
    });

    it('tells an episode re-planned as an episode to write only the scenes that remain', async () => {
        const sentPrompts = installBackend(['The story stands at a crossroads.', generatedPlan, planCheckAnswer]);

        const result = await generateArc(harvestedContext, 'She pays what she owes.', {}, { tier: 'episode', reviseArc: storedEpisode() });

        assert.equal(result.error, null);
        const phase2Prompt = sentPrompts[1];
        assert.ok(phase2Prompt.includes(`your beats are what comes NEXT. ${sceneSentence} The current premise`));
        assert.ok(phase2Prompt.includes('Already happened (fulfilled beats — do not plan these again):\n- She has received the summons.\n'));
        assert.ok(!phase2Prompt.includes('count together toward its minimum'));
    });

    it('gives an episode growing into an act the milestone rule, its played scenes outside the count', async () => {
        const sentPrompts = installBackend(['The story stands at a crossroads.', generatedPlan, planCheckAnswer]);

        const result = await generateArc(harvestedContext, 'She pays what she owes.', {}, { tier: 'act', reviseArc: storedEpisode() });

        assert.equal(result.error, null);
        const phase2Prompt = sentPrompts[1];
        assert.ok(phase2Prompt.includes(`your beats are what comes NEXT. ${milestoneSentence} The current premise`));
        assert.ok(!phase2Prompt.includes('Write only the scenes that remain'));
        assert.ok(phase2Prompt.includes(
            'Scenes played while it was an episode (they happened, but they are not milestones: they do not count toward the TIER block\'s count; do not plan them again):\n'
            + '- She has received the summons.\n\n'
            + 'Already happened (fulfilled beats — do not plan these again):\n(no milestone yet)\n\n',
        ));
    });
});

describe('generateArc: the plan check reads the story only on a re-plan', () => {
    beforeEach(() => {
        clearTemplateCache();
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'profile-1' };
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        ConnectionManagerRequestService.sendRequest = originalSendRequest;
        delete extension_settings.story_arc;
        clearTemplateCache();
    });

    it('sends a new plan\'s check no story block', async () => {
        const sentPrompts = installBackend(['The story stands at a crossroads.', generatedPlan, planCheckAnswer]);

        const result = await generateArc(harvestedContext, '');

        assert.equal(result.error, null);
        const planCheckPrompt = sentPrompts[2];
        assert.ok(planCheckPrompt.includes('Author\'s answers:\n(none)\n\n== SECRETS ==\n(none)\n'));
        assert.ok(!planCheckPrompt.includes('== STORY SO FAR =='));
        assert.ok(!planCheckPrompt.includes('== SECRETS BEFORE THIS RE-PLAN =='));
    });

    it('sends a re-plan\'s check the analysis, the recent messages and the secrets before the re-plan', async () => {
        const sentPrompts = installBackend(['The story stands at a crossroads.', generatedPlan, planCheckAnswer]);
        const storedArc = storedEpisode();
        storedArc.secrets[0].disclosed = true;

        const result = await generateArc(harvestedContext, '', {}, { reviseArc: storedArc });

        assert.equal(result.error, null);
        const planCheckPrompt = sentPrompts[2];
        assert.ok(planCheckPrompt.includes('Author\'s answers:\n(none)\n\n'
            + '== STORY SO FAR ==\nAnalysis: The story stands at a crossroads.\n\nMost recent messages:\n(No chat history)\n\n'
            + '== SECRETS BEFORE THIS RE-PLAN ==\n'
            + 'The arc\'s secrets as they were worded while the story above was played. Step 1 judges these.\n'
            + '- [brother] The creditor is her brother.\n\n'
            + '== SECRETS ==\n'
            + '- [brother] (climax) The creditor is her brother.\n'));
    });
});
