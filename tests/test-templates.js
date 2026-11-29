import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPlanCheckVariables, fillTemplate, loadTemplate } from '../lib/planning/generator.js';

describe('loadTemplate', () => {
    it('refuses a name outside its allow-list', async () => {
        await assert.rejects(loadTemplate('unknown-pass.txt'), /Invalid template: unknown-pass\.txt/);
    });

    it('accepts the standing state seed prompt', async () => {
        // Loading may fail for other reasons in the test runner; it must not be refused by name.
        const failure = await loadTemplate('seed-state.txt').then(() => null, err => err);
        assert.doesNotMatch(String(failure), /Invalid template/);
    });
});

describe('fillTemplate', () => {
    it('replaces single placeholder', () => {
        assert.equal(fillTemplate('Hello {{NAME}}', { NAME: 'World' }), 'Hello World');
    });

    it('inserts a value with dollar signs as it is, not as a replacement pattern', () => {
        const result = fillTemplate('[{{PASSAGES}}] TASK', { PASSAGES: "it cost $5, he said $' and $& and $$" });
        assert.equal(result, "[it cost $5, he said $' and $& and $$] TASK");
    });

    it('replaces multiple placeholders', () => {
        const result = fillTemplate('{{A}} and {{B}}', { A: 'X', B: 'Y' });
        assert.equal(result, 'X and Y');
    });

    it('replaces repeated placeholders', () => {
        const result = fillTemplate('{{X}} is {{X}}', { X: 'same' });
        assert.equal(result, 'same is same');
    });

    it('leaves unmatched placeholders intact', () => {
        assert.equal(fillTemplate('Hello {{NAME}}', {}), 'Hello {{NAME}}');
    });

    it('only replaces placeholders present in variables', () => {
        assert.equal(fillTemplate('{{A}} and {{B}}', { A: 'X' }), 'X and {{B}}');
    });

    it('leaves a placeholder inside an inserted value as it is, whatever the order of the variables', () => {
        const template = '== FACTS ==\n{{FACTS}}\n== NEW MESSAGES ==\n{{MESSAGES}}';
        const variables = { FACTS: 'Ellie typed {{MESSAGES}} into the terminal', MESSAGES: '[7] Noor: Hi.' };

        assert.equal(fillTemplate(template, variables), '== FACTS ==\nEllie typed {{MESSAGES}} into the terminal\n== NEW MESSAGES ==\n[7] Noor: Hi.');
    });

    it('fills an empty or missing value as nothing, not as the word', () => {
        assert.equal(fillTemplate('[{{A}}][{{B}}][{{C}}]', { A: '', B: undefined, C: null }), '[][][]');
    });

    it('does not take a placeholder name from the object\'s prototype', () => {
        assert.equal(fillTemplate('{{constructor}} {{toString}}', {}), '{{constructor}} {{toString}}');
    });
});

describe('every fulfillment is one on-screen moment', () => {
    const read = name => readFileSync(new URL(`../prompts/${name}`, import.meta.url), 'utf8');

    it('the outline prompt states the rule with a tally, a chain, and weak or-escapes as counter-examples', () => {
        const text = read('generate-arc.txt');
        assert.ok(text.includes('ONE concrete on-screen moment (past tense) that meets the beat\'s full bar. Never a tally of many scenes ("has completed her first patrols") and never a chain joined by "and".'));
        assert.ok(text.includes('never a weaker fallback or casual apology that lets the beat close early.'));
        assert.ok(text.includes('Recognition reads this alongside `intention`.'));
        assert.equal(text.includes('flexible about exact events'), false);
    });

    it('the plan check gets the open fulfillments and may rewrite them by beat id', () => {
        const text = read('check-plan.txt');
        assert.ok(text.includes('== FULFILLMENTS ==\n{{FULFILLMENTS}}\n'));
        assert.ok(text.includes('3. FULFILLMENTS. Find every open fulfillment that is:'));
        assert.ok(text.includes('"kind": "trigger | pressure | fulfillment | worldFact"'));
    });

    it('the plan check states the process-milestone rule for an act, before the rewrite instruction, and not for an episode', () => {
        const template = read('check-plan.txt');
        const arc = { premise: 'A debt.', secrets: [], triggers: [], beats: [] };
        const actPrompt = fillTemplate(template, buildPlanCheckVariables({ ...arc, tier: 'act' }, null, null));
        const episodePrompt = fillTemplate(template, buildPlanCheckVariables({ ...arc, tier: 'episode' }, null, null));

        const ruleAt = actPrompt.indexOf('rewrite it as the moment that shows the process has taken hold');
        const leaveAloneAt = actPrompt.indexOf('Leave fulfillments that already have a clear, single necessary bar alone.');
        assert.ok(ruleAt > actPrompt.indexOf('3. FULFILLMENTS.'), 'the rule sits in step 3');
        assert.ok(leaveAloneAt > ruleAt, 'the rule comes before the leave-alone clause');
        assert.equal(episodePrompt.includes('taken hold'), false);
        assert.ok(episodePrompt.includes('Leave fulfillments that already have a clear, single necessary bar alone.'));
        assert.equal(actPrompt.includes('{{'), false);
    });
});

describe('a plan states world facts, never how to narrate (ADR-0009)', () => {
    const read = name => readFileSync(new URL(`../prompts/${name}`, import.meta.url), 'utf8');

    it('the outline prompt asks for world facts in place of directives and anti-patterns', () => {
        const text = read('generate-arc.txt');
        assert.ok(text.includes('  "worldFacts": [\n    "2-5 plain statements of fact about this arc\'s world'));
        assert.equal(text.includes('"directives"'), false);
        assert.equal(text.includes('"antiPatterns"'), false);
        assert.equal(/anti-pattern/i.test(text), false);
        assert.ok(text.includes('"tone": '));
    });

    it('the outline prompt draws the boundary with an example and checks it', () => {
        const text = read('generate-arc.txt');
        assert.ok(text.includes('Never write narration instructions (tone, pacing, emphasis, how to portray someone)'));
        assert.ok(text.includes('The guild cannot compel a volunteer: it can only ask, reward or withhold favours.'));
        assert.ok(text.includes('world facts state facts only'));
    });
});
