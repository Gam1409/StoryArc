import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { extension_settings } from '/scripts/extensions.js';
import { clearTemplateCache, loadBuiltInTemplate, loadTemplate } from '../lib/planning/generator.js';
import { checkPromptPlaceholders, describePrompts, keepPromptEdit, readPromptEdit, savePromptEdit, resetPromptEdit } from '../lib/planning/prompt-edits.js';

const originalFetch = globalThis.fetch;

describe('loadTemplate with saved prompt edits', () => {
    beforeEach(() => {
        extension_settings.story_arc = {};
        globalThis.fetch = async (url) => {
            if (String(url).endsWith('update-memory.txt')) return new Response('MEMORY for {{CAST}}');
            throw new Error(`unexpected fetch ${url}`);
        };
        clearTemplateCache();
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        delete extension_settings.story_arc;
        clearTemplateCache();
    });

    it('serves a saved edit on the next call, without clearing the cache', async () => {
        assert.deepEqual(await loadTemplate('update-memory.txt'), { text: 'MEMORY for {{CAST}}', fromEdit: false });

        savePromptEdit('update-memory.txt', 'My memory for {{CAST}}', 'MEMORY for {{CAST}}');

        assert.deepEqual(await loadTemplate('update-memory.txt'), { text: 'My memory for {{CAST}}', fromEdit: true });
    });

    it('serves the built-in text again after a reset', async () => {
        savePromptEdit('update-memory.txt', 'My memory for {{CAST}}', 'MEMORY for {{CAST}}');
        assert.deepEqual(await loadTemplate('update-memory.txt'), { text: 'My memory for {{CAST}}', fromEdit: true });

        resetPromptEdit('update-memory.txt');

        assert.deepEqual(await loadTemplate('update-memory.txt'), { text: 'MEMORY for {{CAST}}', fromEdit: false });
        assert.deepEqual(extension_settings.story_arc.promptOverrides, {});
    });

    it('never serves an edit stored under a name outside the allow-list', async () => {
        extension_settings.story_arc.promptOverrides = {
            'detail-pass.txt': { text: 'Smuggled prompt', builtInHash: 1 },
        };

        await assert.rejects(loadTemplate('detail-pass.txt'), /Invalid template: detail-pass\.txt/);
    });

    it('loadBuiltInTemplate gives the shipped text while an edit is stored', async () => {
        savePromptEdit('update-memory.txt', 'My memory for {{CAST}}', 'MEMORY for {{CAST}}');

        assert.equal(await loadBuiltInTemplate('update-memory.txt'), 'MEMORY for {{CAST}}');
    });
});

describe('readPromptEdit', () => {
    afterEach(() => {
        delete extension_settings.story_arc;
    });

    it('reads a stored edit, and null for a prompt without one or before any settings exist', () => {
        assert.equal(readPromptEdit('update-memory.txt'), null);

        extension_settings.story_arc = { promptOverrides: { 'update-memory.txt': { text: 'My memory for {{CAST}}', builtInHash: 42 } } };

        assert.deepEqual(readPromptEdit('update-memory.txt'), { text: 'My memory for {{CAST}}', builtInHash: 42 });
        assert.equal(readPromptEdit('check-plan.txt'), null);
    });
});

/** Short built-in texts for all six prompts. */
function builtInTexts() {
    return {
        'analyze-context.txt': 'Analyse {{CHAT_HISTORY}} with {{PERSONA}}',
        'ask-questions.txt': 'Ask about {{USER_DIRECTION}}',
        'generate-arc.txt': 'Plan {{TIER_BLOCK}} from {{USER_DIRECTION}}',
        'check-plan.txt': 'Check {{SECRETS}}',
        'watch-reply.txt': 'Watch {{MESSAGES}} for {{CHARACTERS}}; tasks {{TASKS_CONTEXT}}; again {{MESSAGES}}',
        'update-memory.txt': 'Update {{CAST}} from {{MESSAGES}}',
    };
}

describe('describePrompts', () => {
    it('describes the six prompts in catalog order, all built-in without edits', () => {
        const description = describePrompts(builtInTexts(), {});

        assert.deepEqual(description.prompts.map(prompt => [prompt.name, prompt.displayName, prompt.group, prompt.profile, prompt.state]), [
            ['analyze-context.txt', 'Story analysis', 'planning', 'generation profile', 'built-in'],
            ['ask-questions.txt', 'Questions for you', 'planning', 'generation profile', 'built-in'],
            ['generate-arc.txt', 'Arc outline', 'planning', 'generation profile', 'built-in'],
            ['check-plan.txt', 'Plan check', 'planning', 'generation profile', 'built-in'],
            ['watch-reply.txt', 'Reply watcher', 'tracker', 'tracker profile', 'built-in'],
            ['update-memory.txt', 'Batch memory update', 'tracker', 'tracker profile', 'built-in'],
        ]);
        assert.equal(description.editedCount, 0);
    });

    it('a built-in prompt sends its built-in text and lists its placeholders once, in order of first use', () => {
        const watcher = describePrompts(builtInTexts(), {}).prompts[4];

        assert.deepEqual(watcher, {
            name: 'watch-reply.txt',
            displayName: 'Reply watcher',
            group: 'tracker',
            runs: 'After each reply: presence, beat fulfillment, secret reveals, clues & triggers',
            profile: 'tracker profile',
            state: 'built-in',
            text: 'Watch {{MESSAGES}} for {{CHARACTERS}}; tasks {{TASKS_CONTEXT}}; again {{MESSAGES}}',
            builtIn: 'Watch {{MESSAGES}} for {{CHARACTERS}}; tasks {{TASKS_CONTEXT}}; again {{MESSAGES}}',
            placeholders: ['MESSAGES', 'CHARACTERS', 'TASKS_CONTEXT'],
            missing: [],
            unknown: [],
        });
    });
});

describe('describePrompts with saved edits', () => {
    beforeEach(() => {
        extension_settings.story_arc = {};
    });

    afterEach(() => {
        delete extension_settings.story_arc;
    });

    it('an edit saved against the current built-in text is edited and sends the edit', () => {
        savePromptEdit('update-memory.txt', 'Update {{CAST}} briefly from {{MESSAGES}}', 'Update {{CAST}} from {{MESSAGES}}');

        const description = describePrompts(builtInTexts(), extension_settings.story_arc.promptOverrides);
        const batch = description.prompts[5];

        assert.equal(batch.state, 'edited');
        assert.equal(batch.text, 'Update {{CAST}} briefly from {{MESSAGES}}');
        assert.equal(batch.builtIn, 'Update {{CAST}} from {{MESSAGES}}');
        assert.equal(description.editedCount, 1);
    });

    it('an edit whose built-in text changed since is changed, until Keep mine; a further change makes it changed again', () => {
        savePromptEdit('check-plan.txt', 'Check {{SECRETS}} twice', 'Check {{SECRETS}} (old wording)');
        const texts = builtInTexts();

        assert.equal(describePrompts(texts, extension_settings.story_arc.promptOverrides).prompts[3].state, 'changed');

        keepPromptEdit('check-plan.txt', 'Check {{SECRETS}}');
        const kept = describePrompts(texts, extension_settings.story_arc.promptOverrides).prompts[3];
        assert.equal(kept.state, 'edited');
        assert.equal(kept.text, 'Check {{SECRETS}} twice');

        texts['check-plan.txt'] = 'Check {{SECRETS}} and {{TRIGGERS}}';
        assert.equal(describePrompts(texts, extension_settings.story_arc.promptOverrides).prompts[3].state, 'changed');
    });

    it('reports a removed placeholder as missing and an added one as unknown, by name', () => {
        savePromptEdit('watch-reply.txt', 'Watch {{MESSAGES}} for {{CHARACTERS}} in {{SCENE}}', 'Watch {{MESSAGES}} for {{CHARACTERS}}; tasks {{TASKS_CONTEXT}}; again {{MESSAGES}}');

        const watcher = describePrompts(builtInTexts(), extension_settings.story_arc.promptOverrides).prompts[4];

        assert.deepEqual(watcher.placeholders, ['MESSAGES', 'CHARACTERS', 'TASKS_CONTEXT']);
        assert.deepEqual(watcher.missing, ['TASKS_CONTEXT']);
        assert.deepEqual(watcher.unknown, ['SCENE']);
    });

    it('editedCount counts edited and changed prompts, not built-in ones', () => {
        savePromptEdit('ask-questions.txt', 'Ask briefly about {{USER_DIRECTION}}', 'Ask about {{USER_DIRECTION}}');
        savePromptEdit('generate-arc.txt', 'Plan {{TIER_BLOCK}}', 'Plan the old way');
        savePromptEdit('update-memory.txt', 'Update {{CAST}} from {{MESSAGES}} fast', 'Update {{CAST}} from {{MESSAGES}}');

        const description = describePrompts(builtInTexts(), extension_settings.story_arc.promptOverrides);

        assert.deepEqual(description.prompts.map(prompt => prompt.state), ['built-in', 'edited', 'changed', 'built-in', 'built-in', 'edited']);
        assert.equal(description.editedCount, 3);
    });
});

describe('checkPromptPlaceholders, the check of a draft while the player types', () => {
    it('names the placeholders the draft drops and the ones it adds, against the built-in text', () => {
        const check = checkPromptPlaceholders('Watch {{MESSAGES}}; tasks {{TASKS_CONTEXT}}; again {{MESSAGES}}', 'Watch {{MESSAGES}} in {{SCENE}}');

        assert.deepEqual(check, { placeholders: ['MESSAGES', 'TASKS_CONTEXT'], missing: ['TASKS_CONTEXT'], unknown: ['SCENE'] });
    });

    it('finds nothing wrong with the built-in text itself', () => {
        const check = checkPromptPlaceholders('Update {{CAST}} from {{MESSAGES}}', 'Update {{CAST}} from {{MESSAGES}}');

        assert.deepEqual(check, { placeholders: ['CAST', 'MESSAGES'], missing: [], unknown: [] });
    });
});
