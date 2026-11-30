import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    addManualCharacter, addManualFact, buildCastFactsContent,
    deleteFact, editManualFact, saveCharacterEdits,
} from '../lib/ui/knowledge-popup.js';
import { deleteCharacter, mergeCharacters } from '../lib/knowledge/ledger-ops.js';

function makeLedger() {
    return {
        characters: [
            { id: 'c1', name: 'Ellie', aliases: ['Dice'], scenesSeen: 4, voiceAnchor: 'Sharp, quick.' },
            { id: 'c2', name: 'Noor', aliases: [], scenesSeen: 2 },
        ],
        facts: [
            { id: 'f1', text: 'Ellie is Dice', public: false, holders: [{ characterId: 'c1', how: 'witnessed', toldBy: null, at: 1 }] },
        ],
        scene: { at: 10, present: ['c1'] },
        sceneHistory: [],
        meetings: [],
        lastUpdatedAt: 10,
        lastBatchAt: 7,
    };
}

describe('Cast & Facts popup — pure operations', () => {
    it('saves character edits and locks changed details with by: "user"', () => {
        const ledger = makeLedger();
        const res = saveCharacterEdits(ledger, 'c1', {
            name: 'Ellie Masters',
            aliases: ['Dice', 'Ellie Masters', 'E'],
            voiceAnchor: 'Quick wit, guarded eyes.',
            details: { age: '18', hair: 'short black' },
        });
        assert.deepEqual(res, {});
        const ellie = ledger.characters[0];
        assert.equal(ellie.name, 'Ellie Masters');
        assert.deepEqual(ellie.aliases, ['Dice', 'E']);
        assert.equal(ellie.voiceAnchor, 'Quick wit, guarded eyes.');
        assert.deepEqual(ellie.details.age.at(-1), { value: '18', at: null, by: 'user' });
        assert.deepEqual(ellie.details.hair.at(-1), { value: 'short black', at: null, by: 'user' });
    });

    it('adds, edits, and deletes restricted facts', () => {
        const ledger = makeLedger();
        const added = addManualFact(ledger, 'Noor keeps a spare key', ['c2']);
        assert.ok(added.fact);
        assert.equal(ledger.facts.length, 2);

        const edited = editManualFact(ledger, added.fact.id, 'Noor keeps two spare keys', ['c1', 'c2']);
        assert.deepEqual(edited, {});
        assert.equal(ledger.facts[1].text, 'Noor keeps two spare keys');
        assert.equal(ledger.facts[1].holders.length, 2);

        assert.equal(deleteFact(ledger, added.fact.id), true);
        assert.equal(ledger.facts.length, 1);
    });

    it('adds characters, merges duplicates cleanly, and deletes without dangling references', () => {
        const ledger = makeLedger();
        const added = addManualCharacter(ledger, 'Dice');
        assert.ok(added.character);

        const merged = mergeCharacters(ledger, 'c1', added.character.id);
        assert.equal(merged.error, undefined);
        assert.equal(merged.ledger.characters.length, 2);

        const deleted = deleteCharacter(merged.ledger, 'c1');
        assert.equal(deleted.error, undefined);
        assert.equal(deleted.ledger.characters.length, 1);
        assert.equal(deleted.ledger.facts.length, 0);
        assert.deepEqual(deleted.ledger.scene.present, []);
    });

    it('renders Cast and Facts tabs cleanly', () => {
        const ledger = makeLedger();
        const castHtml = buildCastFactsContent(ledger, { tab: 'cast', search: '', selectedCharId: 'c1', editingFactId: null, addingFact: false });
        assert.ok(castHtml.includes('Cast &amp; Facts'));
        assert.ok(castHtml.includes('Ellie'));
        assert.ok(castHtml.includes('Sharp, quick.'));
        assert.ok(castHtml.includes('Watched through #10 · memory batch #7'));

        const factsHtml = buildCastFactsContent(ledger, { tab: 'facts', search: '', selectedCharId: 'c1', editingFactId: null, addingFact: false });
        assert.ok(factsHtml.includes('Ellie is Dice'));
        assert.ok(factsHtml.includes('Known only to: Ellie'));
    });

    it('preserves structured { kind, of } relation details when editing an unrelated field', () => {
        const ledger = makeLedger();
        ledger.characters[0].details = {
            relation: [{ value: { kind: 'sister', of: 'c2' }, at: 5 }],
            hair: [{ value: 'brown', at: 5 }],
        };
        const res = saveCharacterEdits(ledger, 'c1', {
            name: 'Ellie',
            aliases: ['Dice'],
            voiceAnchor: 'Sharp, quick.',
            details: { relation: "Noor's sister", hair: 'black bob' },
        });
        assert.equal(res.error, undefined);
        assert.deepEqual(ledger.characters[0].details.relation, [{ value: { kind: 'sister', of: 'c2' }, at: 5 }]);
        assert.equal(ledger.characters[0].details.hair.at(-1).value, 'black bob');
        assert.equal(ledger.characters[0].details.hair.at(-1).by, 'user');
    });
});
