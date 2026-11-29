import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extension_settings } from '/scripts/extensions.js';
import { ConnectionManagerRequestService } from '/scripts/extensions/shared.js';
import { formatCastBlock, generateArc, clearTemplateCache } from '../lib/planning/generator.js';

// The planner sees the story's cast and the taken names (issue #44).

const CAST_OF_TWO = [
    { name: 'Julian Sterling', aliases: ['Jules'] },
    { name: 'Priya', aliases: [] },
];

describe('formatCastBlock', () => {
    it('lists the cast with aliases and the rules', () => {
        assert.equal(formatCastBlock(CAST_OF_TWO, 'outline'), `== CAST (characters already in the story) ==
These characters are already in the story. Each line gives the name, aliases, and established details:

- Julian Sterling (aliases: Jules)
- Priya

Rules:
1. Name existing characters exactly as listed above everywhere in the plan (including secret holders).
2. Respect their established details (ages, roles, relations).
3. Give any new character a distinct name that does not reuse an existing cast member's first name or surname unless the plan makes them related and says so.

`);
    });

    it('lists a member\'s details after a dash', () => {
        const castWithDetails = [{ name: 'Ellie Masters', aliases: ['Dice'], details: { age: '18', role: 'senior at Westbrook High' } }];

        assert.ok(formatCastBlock(castWithDetails, 'outline').includes(
            'Each line gives the name, aliases, and established details:\n\n'
            + '- Ellie Masters (aliases: Dice) — age: 18; role: senior at Westbrook High\n\n',
        ));
    });

    it('points the checklist line to the cast block', () => {
        assert.equal(formatCastBlock(CAST_OF_TWO, 'checklist'),
            ', spelled as the CAST block lists them; give new characters fresh names that do not duplicate cast names unless related');
    });

    it('is empty for an empty cast', () => {
        assert.equal(formatCastBlock([], 'outline'), '');
        assert.equal(formatCastBlock([], 'checklist'), '');
    });
});

describe('generate-arc.txt carries the cast slots', () => {
    const outlineTemplate = readFileSync(new URL('../prompts/generate-arc.txt', import.meta.url), 'utf8');

    it('puts the cast block after the genre block, before the creative direction', () => {
        assert.ok(outlineTemplate.includes('{{GENRE_BLOCK}}{{CAST_BLOCK}}== AUTHOR\'S CREATIVE DIRECTION =='));
    });

    it('puts the cast slot in the checklist line on existing characters', () => {
        assert.ok(outlineTemplate.includes('- [ ] Existing characters match story spelling{{CAST_CHECKLIST}};'));
    });
});

describe('generateArc: the outline prompt carries the cast', () => {
    const originalFetch = globalThis.fetch;
    const originalSendRequest = ConnectionManagerRequestService.sendRequest;

    // Minimal templates: the outline keeps only the placeholders around the
    // cast, so the whole prompt can be compared with a literal.
    const MINIMAL_TEMPLATES = {
        'analyze-context.txt': 'ANALYSE',
        'generate-arc.txt': 'ANALYSIS: {{PHASE1_ANALYSIS}}\n{{GENRE_BLOCK}}{{CAST_BLOCK}}== DIRECTION ==\n{{USER_DIRECTION}}\n- [ ] Existing characters match story spelling{{CAST_CHECKLIST}}\n',
        'check-plan.txt': 'CHECK\nSECRETS:\n{{SECRETS}}\nANSWER',
    };

    const generatedPlan = JSON.stringify({
        title: 'The Quiet Debt',
        premise: 'A debt comes due.',
        beats: [{ id: 'ledger', pressure: 'The ledger is due at dawn.', intention: 'She has read the ledger.' }],
        secrets: [],
        triggers: [],
    });
    const planCheckAnswer = JSON.stringify({ revealed: [], rewrites: [], gates: [] });

    function harvestedContext(cast) {
        return {
            character: null,
            persona: { name: '', description: '' },
            lorebook: { constants: [], arcSummaries: [], recent: [] },
            chatHistory: [],
            existingArcs: [],
            cast,
        };
    }

    /** Serve the minimal templates, answer each call with the next text, record the prompts. */
    function installBackend(answers) {
        const sentPrompts = [];
        globalThis.fetch = async (url) => new Response(MINIMAL_TEMPLATES[String(url).split('/').pop()]);
        ConnectionManagerRequestService.sendRequest = async (profileId, messages) => {
            sentPrompts.push(messages[0].content);
            const text = answers.shift();
            return () => (async function* () { yield { text }; })();
        };
        return sentPrompts;
    }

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

    it('with a cast, the outline prompt carries the cast block and the checklist points to it; three calls', async () => {
        const sentPrompts = installBackend(['The story stands still.', generatedPlan, planCheckAnswer]);

        const result = await generateArc(harvestedContext(CAST_OF_TWO), 'She pays.');

        assert.equal(result.error, null);
        assert.equal(sentPrompts.length, 3);
        assert.equal(sentPrompts[1], `ANALYSIS: The story stands still.
== CAST (characters already in the story) ==
These characters are already in the story. Each line gives the name, aliases, and established details:

- Julian Sterling (aliases: Jules)
- Priya

Rules:
1. Name existing characters exactly as listed above everywhere in the plan (including secret holders).
2. Respect their established details (ages, roles, relations).
3. Give any new character a distinct name that does not reuse an existing cast member's first name or surname unless the plan makes them related and says so.

== DIRECTION ==
She pays.
- [ ] Existing characters match story spelling, spelled as the CAST block lists them; give new characters fresh names that do not duplicate cast names unless related
`);
    });

    it('with an empty cast, the outline prompt carries no cast block; three calls', async () => {
        const sentPrompts = installBackend(['The story stands still.', generatedPlan, planCheckAnswer]);

        const result = await generateArc(harvestedContext([]), 'She pays.');

        assert.equal(result.error, null);
        assert.equal(sentPrompts.length, 3);
        assert.equal(sentPrompts[1], `ANALYSIS: The story stands still.
== DIRECTION ==
She pays.
- [ ] Existing characters match story spelling
`);
        assert.equal(sentPrompts[2], 'CHECK\nSECRETS:\n(none)\nANSWER');
    });
});
