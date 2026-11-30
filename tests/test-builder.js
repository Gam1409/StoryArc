import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildInjection, buildSignalInjection } from '../lib/injection/builder.js';
import { chat, chat_metadata, extension_settings } from './mocks/st-mocks.js';

function withChatLength(n, fn) {
    chat.length = 0;
    for (let i = 0; i < n; i++) chat.push({ mes: `message ${i}` });
    try {
        return fn();
    } finally {
        chat.length = 0;
    }
}

function makeArc(overrides = {}) {
    return {
        id: 'abcd1234-full-id',
        title: 'The Warmth Behind the Wall',
        status: 'active',
        tier: 'episode',
        focus: 'normal',
        messageStart: 0,
        premise: 'A premise.',
        tone: '',
        themes: [],
        directives: [],
        antiPatterns: [],
        secrets: [],
        foreshadowing: [],
        triggers: [],
        estimatedLength: 40,
        beats: [
            {
                id: 'sensory_bleed',
                pressure: 'The symptoms are getting harder to hide.',
                intention: 'She has admitted the infection to him.',
                status: 'active',
                optional: false,
            },
            {
                id: 'explicit_pursuit',
                pressure: 'He starts asking questions she cannot deflect.',
                intention: 'He has forced the subject into the open.',
                status: 'pending',
                optional: false,
            },
        ],
        ...overrides,
    };
}

/** The plan block's first line; stamping.js only stamps prompts carrying it. */
const HEADER = '[STORY ARC - NARRATIVE DIRECTION]';
const END = '\n[END STORY ARC]';

/** The injection without its end marker: the part the budget is measured on. */
function bodyOf(text) {
    assert.ok(text.endsWith(END));
    return text.slice(0, -END.length);
}

describe('buildInjection — frame', () => {
    it('starts with the header line and the first section, and ends with the end marker', () => {
        const text = withChatLength(0, () => buildInjection([makeArc()]));
        assert.ok(text.startsWith(`${HEADER}\n\n=== FOREGROUNDED: "The Warmth Behind the Wall" ===\n[Phase: Setup | Pacing: Do not rush]\n\nPREMISE: A premise.\n`));
        assert.ok(text.includes('CURRENT PRESSURE:\nThe symptoms are getting harder to hide.\n\nPACING RULES:\n'));
        assert.ok(text.endsWith('- If tempted to resolve something — add a complication instead.\n\n[END STORY ARC]'));
    });

    it('separates sections by a line break', () => {
        const text = withChatLength(0, () => buildInjection([makeArc(), makeArc({ id: 'p1', title: 'Paused One', focus: 'paused' })]));
        assert.ok(text.includes('- If tempted to resolve something — add a complication instead.\n\n=== PAUSED: "Paused One" ===\n'));
    });

    it('returns nothing for an empty arc list', () => {
        assert.equal(buildInjection([]), '');
    });

    it('returns a body exactly at the budget untrimmed', () => {
        const arc = makeArc({ worldFacts: ['The manor has no telephone.'] });
        const untrimmed = buildInjection([arc]);
        chat_metadata.story_arc.settings.injectionBudget = Math.ceil(bodyOf(untrimmed).length / 4);
        try {
            assert.equal(buildInjection([arc]), untrimmed);
        } finally {
            delete chat_metadata.story_arc.settings.injectionBudget;
        }
    });
});

describe('buildInjection — episode section content', () => {
    function makeFullArc() {
        return makeArc({
            tone: 'Slow dread.',
            antiPatterns: ['No sudden villains.'],
            directives: ['Keep it intimate.', 'Show, do not tell.'],
            worldFacts: ['The manor has no telephone.', 'Nobody in the village can read.'],
            secrets: [
                { content: 'Shown from the start.', revealPhase: 'any', disclosed: false },
                { content: 'Already out in the open.', revealPhase: 'any', disclosed: true },
                { content: 'Saved for the climax.', revealPhase: 'climax', disclosed: false },
                { content: 'Known since setup.', revealPhase: 'setup', disclosed: false },
            ],
            triggers: [
                { condition: 'the door opens', action: 'the cold rushes in', fired: false },
                { condition: 'she screams', action: 'the neighbours call', fired: true },
            ],
            foreshadowing: [
                { clue: 'A scratch on the lock.', target: 'the intruder', planted: false },
                { clue: 'Wet footprints.', target: 'the intruder', planted: true },
            ],
        });
    }

    it('prints the world facts after the premise, and never the tone (ADR-0009)', () => {
        const text = withChatLength(0, () => buildInjection([makeFullArc()]));
        assert.ok(text.includes('PREMISE: A premise.\n\n'
            + 'WORLD FACTS (true in this story; keep every scene consistent with them):\n'
            + '- The manor has no telephone.\n'
            + '- Nobody in the village can read.\n'
            + '\nCURRENT PRESSURE:\n'), text);
        assert.equal(text.includes('TONE:'), false);
        assert.equal(text.includes('Slow dread.'), false);
    });

    it('prints the PACING RULES line with the upper-case phase label and that phase\'s directive', () => {
        const setup = withChatLength(0, () => buildInjection([makeFullArc()]));
        assert.ok(setup.includes('PACING RULES:\n- You are in SETUP phase. Plant seeds. Build atmosphere. No revelations. No confrontations.\n- If tempted to resolve something — add a complication instead.\n'));

        // One of two beats done (0.5) and 20 of 40 messages (0.5): escalation.
        const arc = makeFullArc();
        arc.beats[0].status = 'completed';
        arc.beats[1].status = 'active';
        const escalation = withChatLength(20, () => buildInjection([arc]));
        assert.ok(escalation.includes('- You are in ESCALATION phase. Stakes rise sharply. Confrontations can begin. Secrets start surfacing.\n'));
        assert.ok(escalation.includes('- If tempted to resolve something — add a complication instead.'));

        // Climax phase (#111): never tell the narrator to keep adding complications when resolving.
        const climaxArc = makeFullArc();
        climaxArc.beats = [
            { id: 'b1', status: 'completed', pressure: 'p1', intention: 'i1' },
            { id: 'b2', status: 'completed', pressure: 'p2', intention: 'i2' },
            { id: 'b3', status: 'completed', pressure: 'p3', intention: 'i3' },
            { id: 'b4', status: 'active', pressure: 'p4', intention: 'i4' },
        ];
        const climax = withChatLength(32, () => buildInjection([climaxArc]));
        assert.ok(climax.includes('- You are in CLIMAX phase.'));
        assert.equal(climax.includes('add a complication instead'), false);
    });

    it('follows the pacing rules with only open secrets, unfired triggers and unplanted clues, in that order', () => {
        const text = withChatLength(0, () => buildInjection([makeFullArc()]));
        const lists = [
            '- If tempted to resolve something — add a complication instead.',
            '',
            'SECRETS (guard these carefully — do not reveal directly):',
            '- Shown from the start.',
            '- Known since setup.',
            '',
            'TRIGGERS (check narrative conditions each message — a trigger changes how characters act, it never discloses a SECRET):',
            '- IF the door opens → the cold rushes in',
            '',
            'FORESHADOWING TO PLANT:',
            '- A scratch on the lock. (foreshadows: the intruder)',
            '',
        ].join('\n');
        assert.ok(text.endsWith(`${lists}\n[END STORY ARC]`), text);
    });

    it('never prints the directives or the anti-patterns (ADR-0009)', () => {
        const text = withChatLength(0, () => buildInjection([makeFullArc()]));
        for (const fragment of ['DO NOT:', 'DIRECTIVES:', 'No sudden villains.', 'Keep it intimate.', 'Show, do not tell.']) {
            assert.equal(text.includes(fragment), false, fragment);
        }
    });

    it('never shows a disclosed secret, a secret before its phase, a fired trigger or a planted clue', () => {
        const text = withChatLength(0, () => buildInjection([makeFullArc()]));
        assert.equal(text.includes('Already out in the open.'), false);
        assert.equal(text.includes('Saved for the climax.'), false);
        assert.equal(text.includes('she screams'), false);
        assert.equal(text.includes('the neighbours call'), false);
        assert.equal(text.includes('Wet footprints.'), false);
    });

    it('leaves no header behind for an empty or fully filtered list', () => {
        const empty = withChatLength(0, () => buildInjection([makeArc({ premise: '' })]));
        const filtered = withChatLength(0, () => buildInjection([makeArc({
            secrets: [{ content: 'Out already.', revealPhase: 'any', disclosed: true }],
            triggers: [{ condition: 'x', action: 'y', fired: true }],
            foreshadowing: [{ clue: 'z', target: 'w', planted: true }],
        })]));
        for (const text of [empty, filtered]) {
            for (const header of ['WORLD FACTS', 'TONE:', 'DO NOT:', 'DIRECTIVES:', 'SECRETS', 'TRIGGERS', 'FORESHADOWING']) {
                assert.equal(text.includes(header), false, header);
            }
        }
        assert.equal(empty.includes('PREMISE:'), false);
    });
});

describe('buildInjection — beat visibility', () => {
    it('shows the active beat as a pressure', () => {
        const text = buildInjection([makeArc()]);
        assert.ok(text.includes('CURRENT PRESSURE:'));
        assert.ok(text.includes('The symptoms are getting harder to hide.'));
    });

    it('hides pending beats entirely — no id, no intention, no teaser', () => {
        const text = buildInjection([makeArc()]);
        assert.equal(text.includes('explicit_pursuit'), false);
        assert.equal(text.includes('He starts asking questions she cannot deflect.'), false);
        assert.equal(text.includes('He has forced the subject into the open.'), false);
    });

    it('does not leak the active beat id or its fulfillment condition', () => {
        const text = buildInjection([makeArc()]);
        assert.equal(text.includes('sensory_bleed'), false);
        assert.equal(text.includes('She has admitted the infection to him.'), false);
        assert.equal(text.includes('(NOW)'), false);
    });

    it('falls back to the intention for arcs planned before the pressure field', () => {
        const arc = makeArc();
        arc.beats[0].pressure = '';
        const text = buildInjection([arc]);
        assert.ok(text.includes('She has admitted the infection to him.'));
    });

    it('emits the linger directive when no beat is active', () => {
        const arc = makeArc();
        arc.beats[0].status = 'completed';
        const text = buildInjection([arc]);
        assert.ok(text.includes('CURRENT FOCUS:\nDevelop the consequences of recent events.'));
        assert.ok(text.includes('this scene.\n\nPACING RULES:\n'));
        assert.equal(text.includes('CURRENT PRESSURE:'), false);
        assert.equal(text.includes('explicit_pursuit'), false);
    });
});

describe('buildInjection — section order and budget trim', () => {
    it('puts the guardrail sections before the content lists', () => {
        const arc = makeArc({
            worldFacts: ['The manor has no telephone.'],
            secrets: [{ content: 'The butler did it.', disclosed: false, revealPhase: 'any' }],
            foreshadowing: [{ clue: 'A dropped glove.', target: 'the butler', planted: false }],
            triggers: [{ condition: 'the butler appears', action: 'he lies', fired: false }],
        });
        const text = buildInjection([arc]);
        const order = ['WORLD FACTS', 'PACING RULES:', 'SECRETS', 'TRIGGERS', 'FORESHADOWING'];
        const positions = order.map(h => text.indexOf(h));
        assert.ok(positions.every(p => p >= 0), `all sections present: ${positions}`);
        for (let i = 1; i < positions.length; i++) {
            assert.ok(positions[i] > positions[i - 1], `${order[i]} after ${order[i - 1]}`);
        }
    });

    it('trims at line boundaries — foreshadowing items drop, pacing rules survive, no mid-sentence cut', () => {
        chat_metadata.story_arc.settings.injectionBudget = 200;
        try {
            const foreshadowing = Array.from({ length: 40 }, (_, i) => ({
                clue: `Clue number ${i} about the mystery, phrased at length so each line carries real weight.`,
                target: 'the reveal',
                planted: false,
            }));
            const arc = makeArc({ worldFacts: ['The manor has no telephone.'], foreshadowing });
            const text = buildInjection([arc]);

            assert.ok(text.includes('PACING RULES:\n- You are in SETUP phase.'));
            assert.ok(text.includes('WORLD FACTS (true in this story; keep every scene consistent with them):\n- The manor has no telephone.\n'));
            assert.ok(text.endsWith('\n[END STORY ARC]'));
            assert.ok(Math.ceil(bodyOf(text).length / 4) <= 200, 'trimmed to the budget');
            assert.ok(text.includes('FORESHADOWING TO PLANT:\n- Clue number 0 '));
            assert.equal(text.includes('Clue number 39'), false);
            // Every surviving line is intact: a clue line either appears whole
            // (ending in its target suffix) or not at all.
            for (const line of text.split('\n')) {
                if (line.startsWith('- Clue number')) {
                    assert.ok(line.endsWith('(foreshadows: the reveal)'), `intact line: ${line}`);
                }
            }
        } finally {
            delete chat_metadata.story_arc.settings.injectionBudget;
        }
    });

    it('drops a spotlit act\'s list items before a later episode\'s guardrails', () => {
        chat_metadata.story_arc.settings.injectionBudget = 300;
        try {
            const foreshadowing = Array.from({ length: 40 }, (_, index) => ({
                clue: `Clue number ${index} about the mystery, phrased at length so each line carries real weight.`,
                target: 'the reveal',
                planted: false,
            }));
            const act = makeArc({
                id: 'act00001-full-id',
                title: 'The Long Winter',
                tier: 'act',
                focus: 'spotlight',
                foreshadowing,
                beats: [{ id: 'cold', pressure: 'The cold keeps coming.', intention: 'x', status: 'pending', optional: false }],
            });
            const episode = makeArc({ worldFacts: ['The manor has no telephone.'] });
            const text = withChatLength(0, () => buildInjection([episode, act]));

            assert.ok(text.startsWith(`${HEADER}\n\n=== ACT: "The Long Winter" ===\n`), 'spotlit act first');
            assert.ok(text.includes('BRING TO A HEAD:\nThe cold keeps coming.\n'));
            assert.ok(text.includes('FORESHADOWING TO PLANT:\n- Clue number 0 '));
            assert.equal(text.includes('Clue number 39'), false);
            assert.ok(text.includes('PACING RULES:\n- You are in SETUP phase.'));
            assert.ok(text.includes('WORLD FACTS (true in this story; keep every scene consistent with them):\n- The manor has no telephone.\n'));
            assert.ok(text.endsWith('- If tempted to resolve something — add a complication instead.\n[END STORY ARC]'), text);
            assert.ok(Math.ceil(bodyOf(text).length / 4) <= 300, 'trimmed to the budget');
        } finally {
            delete chat_metadata.story_arc.settings.injectionBudget;
        }
    });

    it('does not leave a section header whose items were all trimmed away', () => {
        chat_metadata.story_arc.settings.injectionBudget = 60;
        try {
            const arc = makeArc({
                foreshadowing: [{ clue: 'A very long clue that will not fit inside the tiny budget at all.', target: 'x', planted: false }],
            });
            const text = buildInjection([arc]);
            assert.equal(text.includes('FORESHADOWING TO PLANT:'), false);
            // The guardrails alone exceed 60 tokens: they stay, over budget.
            assert.ok(text.includes('PACING RULES:\n- You are in SETUP phase.'));
            assert.ok(text.endsWith('- If tempted to resolve something — add a complication instead.\n[END STORY ARC]'), text);
        } finally {
            delete chat_metadata.story_arc.settings.injectionBudget;
        }
    });

    it('never drops a world-fact line, even when the body stays over budget without any list item', () => {
        chat_metadata.story_arc.settings.injectionBudget = 10;
        try {
            const act = makeArc({
                id: 'act00001-full-id',
                title: 'The Long Winter',
                tier: 'act',
                focus: 'spotlight',
                worldFacts: ['The guild cannot compel a volunteer.', 'The river freezes every winter.'],
                foreshadowing: [{ clue: 'Carts leave at night.', target: 'the guild', planted: false }],
                beats: [{ id: 'cold', pressure: 'The cold keeps coming.', intention: 'x', status: 'pending', optional: false }],
            });
            const episode = makeArc({
                worldFacts: ['The manor has no telephone.', 'Nobody in the village can read.'],
                foreshadowing: [{ clue: 'A scratch on the lock.', target: 'the intruder', planted: false }],
            });
            const text = withChatLength(0, () => buildInjection([episode, act]));

            assert.equal(text.includes('FORESHADOWING TO PLANT:'), false);
            assert.ok(text.includes('WORLD FACTS (true in this story; keep every scene consistent with them):\n'
                + '- The guild cannot compel a volunteer.\n- The river freezes every winter.\n'), text);
            assert.ok(text.includes('WORLD FACTS (true in this story; keep every scene consistent with them):\n'
                + '- The manor has no telephone.\n- Nobody in the village can read.\n'), text);
        } finally {
            delete chat_metadata.story_arc.settings.injectionBudget;
        }
    });

    // The two tests below size the budget from the untrimmed output: trimming
    // keeps a prefix of whole lines, so the expected result is that prefix.
    function shortClueArc() {
        const foreshadowing = Array.from({ length: 12 }, (_, i) => ({ clue: `c${i}`, target: 't', planted: false }));
        return makeArc({ worldFacts: ['The manor has no telephone.'], foreshadowing });
    }

    it('keeps every whole line that fits the budget, counting the line breaks', () => {
        const arc = shortClueArc();
        const lines = bodyOf(withChatLength(0, () => buildInjection([arc]))).split('\n');
        const kept = lines.slice(0, lines.indexOf('- c5 (foreshadows: t)') + 1).join('\n');
        chat_metadata.story_arc.settings.injectionBudget = Math.ceil(kept.length / 4);
        try {
            const text = withChatLength(0, () => buildInjection([arc]));
            assert.equal(text, `${kept}\n[END STORY ARC]`);
            assert.ok(text.endsWith('- c4 (foreshadows: t)\n- c5 (foreshadows: t)\n[END STORY ARC]'));
        } finally {
            delete chat_metadata.story_arc.settings.injectionBudget;
        }
    });

    it('does not end on a section header or a blank line when the cut falls right after one', () => {
        const arc = shortClueArc();
        const lines = bodyOf(withChatLength(0, () => buildInjection([arc]))).split('\n');
        const upToHeader = lines.slice(0, lines.indexOf('FORESHADOWING TO PLANT:') + 1).join('\n');
        chat_metadata.story_arc.settings.injectionBudget = Math.ceil(upToHeader.length / 4);
        try {
            const text = withChatLength(0, () => buildInjection([arc]));
            assert.ok(text.endsWith('PACING RULES:\n- You are in SETUP phase. Plant seeds. Build atmosphere. No revelations. No confrontations.\n- If tempted to resolve something — add a complication instead.\n[END STORY ARC]'), text);
        } finally {
            delete chat_metadata.story_arc.settings.injectionBudget;
        }
    });
});

describe('buildInjection — dispatch by tier and focus', () => {
    it('renders a normal episode as the full section', () => {
        const text = buildInjection([makeArc()]);
        assert.ok(text.includes('=== FOREGROUNDED: "The Warmth Behind the Wall" ==='));
        assert.ok(text.includes('CURRENT PRESSURE:'));
    });

    it('renders a paused arc as the one-line summary only', () => {
        const text = buildInjection([makeArc({ focus: 'paused' })]);
        assert.ok(text.includes('=== PAUSED: "The Warmth Behind the Wall" ===\nA premise. — pending, not being pursued right now.\n'));
        assert.equal(text.includes('BACKGROUNDED'), false);
        assert.equal(text.includes('distant tension'), false);
        assert.equal(text.includes('CURRENT PRESSURE:'), false);
        assert.equal(text.includes('PACING RULES:'), false);
    });

    it('falls back to the title when a paused arc has no premise', () => {
        const text = buildInjection([makeArc({ focus: 'paused', premise: '' })]);
        assert.ok(text.includes('The Warmth Behind the Wall — pending, not being pursued right now.'));
    });

    it('renders a spotlit episode as the full section (details in test-spotlight.js)', () => {
        const text = buildInjection([makeArc({ focus: 'spotlight' })]);
        assert.ok(text.includes('CURRENT PRESSURE:'));
        assert.equal(text.includes('PAUSED'), false);
    });

    it('renders acts and sagas as the milestone section (details in test-tier.js)', () => {
        for (const tier of ['act', 'saga']) {
            const text = buildInjection([makeArc({ tier })]);
            assert.ok(text.includes(`=== ${tier.toUpperCase()}: "The Warmth Behind the Wall" ===`), tier);
            assert.equal(text.includes('CURRENT PRESSURE:'), false, tier);
        }
    });

    it('treats a missing tier as episode', () => {
        const arc = makeArc();
        delete arc.tier;
        assert.ok(buildInjection([arc]).includes('CURRENT PRESSURE:'));
    });

    it('puts full sections before one-liners, storage order within each group', () => {
        const text = buildInjection([
            makeArc({ id: 'p1', title: 'Paused One', focus: 'paused' }),
            makeArc({ id: 'n1', title: 'Normal One' }),
            makeArc({ id: 'p2', title: 'Paused Two', focus: 'paused' }),
            makeArc({ id: 'n2', title: 'Normal Two' }),
        ]);
        const order = ['"Normal One"', '"Normal Two"', '"Paused One"', '"Paused Two"'];
        const positions = order.map(t => text.indexOf(t));
        for (let i = 1; i < positions.length; i++) {
            assert.ok(positions[i] > positions[i - 1], `${order[i]} after ${order[i - 1]}`);
        }
    });

    it('puts a normal act and a background saga after a normal episode stored after them', () => {
        const text = buildInjection([
            makeArc({ id: 'a1', title: 'Normal Act', tier: 'act' }),
            makeArc({ id: 's1', title: 'Background Saga', tier: 'saga', focus: 'background' }),
            makeArc({ id: 'e1', title: 'Normal Episode' }),
        ]);
        const episode = text.indexOf('=== FOREGROUNDED: "Normal Episode"');
        assert.ok(episode >= 0);
        assert.ok(text.indexOf('=== ACT: "Normal Act"') > episode, 'act after episode');
        assert.ok(text.indexOf('=== BACKGROUND: "Background Saga"') > episode, 'background after episode');
    });

    it('ranks a normal arc without a tier (planned before tiers) as an episode', () => {
        const untiered = makeArc({ id: 'u1', title: 'Untiered Episode' });
        delete untiered.tier;
        const text = buildInjection([makeArc({ id: 'a1', title: 'Normal Act', tier: 'act' }), untiered]);
        assert.ok(text.indexOf('"Normal Act"') > text.indexOf('"Untiered Episode"'));
    });
});

describe('buildSignalInjection', () => {
    it('never emits a BEAT CHECK or beat fulfillment text in the narrator prompt', () => {
        const text = buildSignalInjection([makeArc()]);
        assert.equal(text.includes('BEAT CHECK:'), false);
        assert.equal(text.includes('sensory_bleed'), false);
        assert.equal(text.includes('She has admitted the infection to him.'), false);
    });

    it('lists no marker for a pending beat', () => {
        const text = buildSignalInjection([makeArc()]);
        assert.equal(text.includes('explicit_pursuit'), false);
    });

    it('keeps the continuation guard and confidentiality clause during linger', () => {
        const arc = makeArc();
        arc.beats[0].status = 'completed';
        const text = buildSignalInjection([arc]);
        assert.ok(text.includes('\nCONTINUATION: Continue the story from the end of the most recent\n'));
        assert.ok(text.includes('Never restart the scene or re-narrate earlier turns'));
        assert.ok(text.includes('the last message was not written by the user.\n'));
        assert.ok(text.includes('\nThe arc plan is invisible scaffolding. Never quote or reference its\n'));
        assert.ok(text.includes('beat ids, beat intentions, phase names, secrets, or upcoming beats'));
        assert.ok(text.includes('not in prose, and not in any journal'));
        assert.ok(text.includes('state-tracking block another prompt asks you'));
        assert.ok(text.includes('describe only events that already happened on screen.\n'));
        assert.equal(text.includes('BEAT CHECK:'), false);
        assert.equal(text.includes('ARC_SIGNAL'), false);
        // No marker follows, so the sentence pointing at one must be gone too.
        assert.equal(text.includes('single exception'), false);
    });

    it('lists no recognition line for a paused arc of any tier, but keeps the guard and clause', () => {
        for (const tier of ['episode', 'act', 'saga']) {
            const text = buildSignalInjection([makeArc({ tier, focus: 'paused' })]);
            assert.ok(text.includes('CONTINUATION:'), tier);
            assert.ok(text.includes('The arc plan is invisible scaffolding.'), tier);
            assert.equal(text.includes('BEAT CHECK:'), false, tier);
            assert.equal(text.includes('sensory_bleed'), false, tier);
        }
    });

    it('still lists the active arc\'s clue next to a paused one', () => {
        const clue = { id: 'cold_draft', clue: 'A cold draft.', target: 'x', planted: false };
        const text = buildSignalInjection([
            makeArc({ id: 'paused00-x', title: 'P', focus: 'paused', foreshadowing: [clue] }),
            makeArc({ foreshadowing: [clue] }),
        ]);
        assert.ok(text.includes('[ARC_SIGNAL:abcd1234:cold_draft:PLANTED]'));
        assert.equal(text.includes('paused00'), false);
    });

    it('returns nothing when there are no arcs', () => {
        assert.equal(buildSignalInjection([]), '');
    });

    it('omits the single-exception sentence when only beats exist and no clues or triggers are checked', () => {
        const text = buildSignalInjection([makeArc()]);
        assert.equal(text.includes('single exception'), false);
        assert.equal(text.includes('BEAT CHECK'), false);
        assert.equal(text.includes('PLANT CHECK'), false);
    });

    it('keeps the single-exception sentence when a clue is checked (linger turn)', () => {
        const arc = makeArc({ foreshadowing: [{ id: 'cold_draft', clue: 'A cold draft.', target: 'x', planted: false }] });
        arc.beats[0].status = 'completed';
        const text = buildSignalInjection([arc]);
        assert.ok(text.includes('already happened on screen.\n\nThe markers below are the single exception to that rule.\n\nPLANT CHECK:\n'));
        assert.ok(text.includes('already planted this clue'));
        assert.equal(text.includes('BEAT CHECK'), false);
    });

    it('states the single-exception sentence once before PLANT CHECK when a clue is checked', () => {
        const text = buildSignalInjection([makeArc({ foreshadowing: [{ id: 'cold_draft', clue: 'A cold draft.', target: 'x', planted: false }] })]);
        assert.equal(text.split('single exception').length - 1, 1);
        assert.equal(text.includes('BEAT CHECK:'), false);
        assert.ok(text.includes('PLANT CHECK:'));
        assert.ok(text.includes('not written by the user.\n\nThe arc plan is invisible scaffolding.'));
        assert.ok(text.includes('omit the marker.\n\nIf the story has already planted this clue'));
        assert.ok(text.endsWith('cold_draft:PLANTED] -->\n'));
    });

    it('does not throw for an untiered arc without foreshadowing or triggers arrays, and lists no plant check', () => {
        const arc = makeArc();
        delete arc.foreshadowing;
        delete arc.triggers;
        const text = buildSignalInjection([arc]);
        assert.ok(text.includes('CONTINUATION:'));
        assert.equal(text.includes('BEAT CHECK'), false);
        assert.equal(text.includes('PLANT CHECK'), false);
    });

    it('lists the clues of an untiered (pre-tier) episode in the plant check', () => {
        const arc = makeArc({ foreshadowing: [{ id: 'cold_draft', clue: 'A cold draft.', target: 'x', planted: false }] });
        delete arc.tier;
        assert.ok(buildSignalInjection([arc]).includes('<!-- [ARC_SIGNAL:abcd1234:cold_draft:PLANTED] -->'));
    });

    it('returns the pacing block, then the directive on its own lines, as one string', () => {
        const text = withChatLength(6, () => buildSignalInjection([makeArc()]));
        assert.equal(typeof text, 'string');
        assert.ok(text.startsWith('ARC PACING:\n- "The Warmth Behind the Wall": do not advance to the next phase before arc message 8.\n\nCONTINUATION: Continue the story'));
    });

    it('brakes an arc without an estimated length with the "early" line', () => {
        const arc = makeArc();
        delete arc.estimatedLength;
        const text = withChatLength(6, () => buildSignalInjection([arc]));
        assert.ok(text.startsWith('ARC PACING:\n- "The Warmth Behind the Wall": do not advance to the next phase early.\n\nCONTINUATION:'));
    });

    it('returns only the guard and clause with no pacing clock and beat tracking off', () => {
        chat_metadata.story_arc.settings.autoTrack = false;
        try {
            for (const arc of [makeArc({ focus: 'paused' }), makeArc({ tier: 'act' })]) {
                const text = withChatLength(6, () => buildSignalInjection([arc]));
                assert.ok(text.startsWith('CONTINUATION: Continue the story from the end of the most recent\n'));
                assert.ok(text.endsWith('describe only events that already happened on screen.\n'));
            }
        } finally {
            delete chat_metadata.story_arc.settings.autoTrack;
        }
    });
});

describe('buildSignalInjection: autoTrack × knowledge tracker', () => {
    const clue = { id: 'cold_draft', clue: 'A cold draft.', target: 'x', planted: false };

    /** Run fn with the chat's autoTrack and the global knowledge tracker switch set, then restore both. */
    function withRecognition({ autoTrack, tracker }, fn) {
        const savedGlobal = extension_settings.story_arc;
        chat_metadata.story_arc.settings.autoTrack = autoTrack;
        extension_settings.story_arc = { knowledgeTracker: { enabled: tracker, updateInterval: 1 } };
        try {
            return fn();
        } finally {
            delete chat_metadata.story_arc.settings.autoTrack;
            if (savedGlobal === undefined) delete extension_settings.story_arc;
            else extension_settings.story_arc = savedGlobal;
        }
    }

    /** Build the in-chat block for one arc with an active beat and an unplanted clue. */
    function build(switches) {
        return withRecognition(switches, () =>
            withChatLength(6, () => buildSignalInjection([makeArc({ foreshadowing: [clue] })])));
    }

    const combinations = [
        { autoTrack: true, tracker: false, beatCheck: false, plantCheck: true },
        { autoTrack: true, tracker: true, beatCheck: false, plantCheck: true },
        { autoTrack: false, tracker: false, beatCheck: false, plantCheck: false },
        { autoTrack: false, tracker: true, beatCheck: false, plantCheck: false },
    ];

    for (const { autoTrack, tracker, beatCheck, plantCheck } of combinations) {
        const label = `autoTrack ${autoTrack ? 'on' : 'off'}, tracker ${tracker ? 'on' : 'off'}`;

        it(`${label}: sends the continuation guard and the confidentiality clause`, () => {
            const text = build({ autoTrack, tracker });
            assert.ok(text.includes('\nCONTINUATION: Continue the story from the end of the most recent\n'));
            assert.ok(text.includes('the last message was not written by the user.\n'));
            assert.ok(text.includes('\nThe arc plan is invisible scaffolding. Never quote or reference its\n'));
            assert.ok(text.includes('describe only events that already happened on screen.\n'));
        });

        it(`${label}: ${beatCheck ? 'lists' : 'omits'} the beat check`, () => {
            const text = build({ autoTrack, tracker });
            assert.equal(text.includes('BEAT CHECK:'), beatCheck);
            assert.equal(text.includes('<!-- [ARC_SIGNAL:abcd1234:sensory_bleed:COMPLETE] -->'), beatCheck);
        });

        it(`${label}: ${plantCheck ? 'lists' : 'omits'} the plant check`, () => {
            const text = build({ autoTrack, tracker });
            assert.equal(text.includes('PLANT CHECK:'), plantCheck);
            assert.equal(text.includes('<!-- [ARC_SIGNAL:abcd1234:cold_draft:PLANTED] -->'), plantCheck);
        });

        it(`${label}: states the single-exception line only when marker lines follow`, () => {
            const text = build({ autoTrack, tracker });
            const hasMarkers = beatCheck || plantCheck;
            assert.equal(text.includes('The markers below are the single exception to that rule.'), hasMarkers);
            if (!hasMarkers) {
                assert.ok(text.endsWith('describe only events that already happened on screen.\n'));
            }
        });

        if (tracker) {
            it(`${label}: carries no fulfillment text`, () => {
                const text = build({ autoTrack, tracker });
                assert.equal(text.includes('She has admitted the infection to him.'), false);
                assert.equal(text.includes('He has forced the subject into the open.'), false);
            });
        }
    }

    it('autoTrack on, tracker on: the single-exception line leads straight into the plant check', () => {
        const text = build({ autoTrack: true, tracker: true });
        assert.ok(text.includes('already happened on screen.\n\nThe markers below are the single exception to that rule.\n\nPLANT CHECK:\n'));
    });

    it('autoTrack on, tracker on, no clue or trigger: no marker line and no single-exception line', () => {
        const text = withRecognition({ autoTrack: true, tracker: true }, () =>
            withChatLength(6, () => buildSignalInjection([makeArc()])));
        assert.equal(text.includes('ARC_SIGNAL'), false);
        assert.equal(text.includes('single exception'), false);
        assert.equal(text.includes('She has admitted the infection to him.'), false);
        assert.ok(text.endsWith('describe only events that already happened on screen.\n'));
    });

    it('autoTrack on, tracker on: byte-identical as messages accumulate within a phase', () => {
        const arc = makeArc({ foreshadowing: [clue] });
        // 2 and 7 of 40 are both setup (< 0.20 * 40 = 8).
        const [atTwo, atSeven] = withRecognition({ autoTrack: true, tracker: true }, () => [
            withChatLength(2, () => buildSignalInjection([arc])),
            withChatLength(7, () => buildSignalInjection([arc])),
        ]);
        assert.ok(atTwo.includes('PLANT CHECK:'));
        assert.equal(atSeven, atTwo);
    });
});

describe('prefix-cache stability', () => {
    // The IN_PROMPT block sits before the cache breakpoint. One changed byte
    // there invalidates the whole cached prefix, so nothing in it may depend
    // on the message count.
    it('IN_PROMPT injection is byte-identical as messages accumulate', () => {
        const arc = makeArc();
        const atZero = withChatLength(0, () => buildInjection([arc]));
        const atSix = withChatLength(6, () => buildInjection([arc]));
        assert.equal(atSix, atZero);
    });

    it('states the phase brake as a fixed boundary, not a countdown', () => {
        // estimatedLength 40, messageStart 0, 6 messages: setup phase
        // (6/40 = 0.15 < 0.20), boundary at floor(0.20 * 40) = arc message 8.
        const text = withChatLength(6, () => buildSignalInjection([makeArc()]));
        assert.ok(text.includes('- "The Warmth Behind the Wall": do not advance to the next phase before arc message 8.'));
    });

    // The in-chat block sits at the very end of the prompt. Anything in it that
    // moves from message to message costs the whole cached prefix, so the
    // per-message counters live on the messages themselves instead.
    it('in-chat injection is byte-identical as messages accumulate within a phase', () => {
        const arc = makeArc();
        // 2 and 7 of 40 are both setup (< 0.20 * 40 = 8).
        const atTwo = withChatLength(2, () => buildSignalInjection([arc]));
        const atSeven = withChatLength(7, () => buildSignalInjection([arc]));
        assert.ok(atTwo.includes('ARC PACING:'));
        assert.equal(atSeven, atTwo);
    });

    it('carries no digit that tracks the current message count', () => {
        const text = withChatLength(6, () => buildSignalInjection([makeArc()]));
        assert.equal(/\b6 messages\b/.test(text), false);
        assert.equal(/\b2 more messages\b/.test(text), false);
    });

    it('brakes the pacing clock only — never a paused episode or an act', () => {
        const text = withChatLength(6, () => buildSignalInjection([
            makeArc({ title: 'First' }),
            makeArc({ id: 'second', title: 'Second Episode' }),
            makeArc({ id: 'paused', title: 'Paused', focus: 'paused' }),
            makeArc({ id: 'act', title: 'An Act', tier: 'act' }),
        ]));
        assert.ok(text.includes('- "First": do not advance to the next phase before arc message 8.'));
        assert.equal(text.includes('"Second Episode"'), false);
        assert.equal(text.includes('"Paused"'), false);
        assert.equal(text.includes('"An Act"'), false);
    });

    it('emits no pacing block when every episode is paused', () => {
        const text = withChatLength(6, () => buildSignalInjection([makeArc({ focus: 'paused' })]));
        assert.equal(text.includes('ARC PACING:'), false);
        assert.ok(text.startsWith('CONTINUATION:'), 'no blank line left where the pacing block would be');
    });

    it('emits the pacing block, then the guard and clause, even when beat tracking is off', () => {
        chat_metadata.story_arc.settings.autoTrack = false;
        try {
            const text = withChatLength(6, () => buildSignalInjection([makeArc()]));
            assert.ok(text.startsWith('ARC PACING:\n- "The Warmth Behind the Wall": do not advance to the next phase before arc message 8.\n\nCONTINUATION: Continue the story'));
            assert.ok(text.endsWith('describe only events that already happened on screen.\n'));
        } finally {
            delete chat_metadata.story_arc.settings.autoTrack;
        }
    });
});

describe('triggers tied to a secret', () => {
    const escalationSecret = { id: 'brother_leash', content: 'Her brother\'s clinic place is the leash.', revealPhase: 'escalation', disclosed: false };
    const linkedTrigger = { id: 'pressed_alone', condition: 'she is pressed alone', action: 'her composure cracks', secret: 'brother_leash', fired: false };
    const plainTrigger = { id: 'door_opens', condition: 'the door opens', action: 'the cold rushes in', secret: '', fired: false };

    /** Setup phase: no beat completed, no messages. */
    function setupArc(overrides = {}) {
        return makeArc({ secrets: [escalationSecret], triggers: [linkedTrigger, plainTrigger], ...overrides });
    }

    /** Escalation phase: one of two beats done (0.5) and 20 of 40 messages (0.5). */
    function inEscalation(arc, fn) {
        arc.beats[0].status = 'completed';
        arc.beats[1].status = 'active';
        return withChatLength(20, () => fn(arc));
    }

    it('hides the trigger while its secret is hidden, in the plan and in the plant check', () => {
        const plan = withChatLength(0, () => buildInjection([setupArc()]));
        const signal = withChatLength(0, () => buildSignalInjection([setupArc()]));

        assert.equal(plan.includes('her composure cracks'), false);
        assert.ok(plan.includes('- IF the door opens → the cold rushes in'));
        assert.equal(signal.includes('pressed_alone'), false);
        assert.ok(signal.includes(':door_opens:FIRED]'));
    });

    it('shows the trigger once its secret\'s phase is reached', () => {
        const plan = inEscalation(setupArc(), arc => buildInjection([arc]));
        const signal = inEscalation(setupArc(), arc => buildSignalInjection([arc]));

        assert.ok(plan.includes('- IF she is pressed alone → her composure cracks'));
        assert.ok(signal.includes(':pressed_alone:FIRED]'));
    });

    it('shows the trigger once its secret is disclosed, whatever the phase', () => {
        const arc = setupArc({ secrets: [{ ...escalationSecret, disclosed: true }] });

        const plan = withChatLength(0, () => buildInjection([arc]));

        assert.ok(plan.includes('- IF she is pressed alone → her composure cracks'));
    });

    it('shows a trigger whose secret id matches no secret — bad data never hides a trigger', () => {
        const arc = setupArc({ triggers: [{ ...linkedTrigger, secret: 'no_such_secret' }] });

        const plan = withChatLength(0, () => buildInjection([arc]));

        assert.ok(plan.includes('- IF she is pressed alone → her composure cracks'));
    });
});

describe('buildInjection — an edited title and premise', () => {
    const OLD_PREMISE = 'Aegis stands by her as her defender.';
    const NEW_PREMISE = 'Aegis is not her defender.';

    function makeAct(premise) {
        return makeArc({
            id: 'act00001-full-id',
            title: 'The Street',
            tier: 'act',
            premise,
            beats: [{ id: 'crowd', pressure: 'The crowd grows restless.', intention: 'x', status: 'active', optional: false }],
        });
    }

    it('prints the new premise line in an act, and nothing else of the prompt changes', () => {
        const before = withChatLength(0, () => buildInjection([makeAct(OLD_PREMISE)]));
        const after = withChatLength(0, () => buildInjection([makeAct(NEW_PREMISE)]));

        assert.ok(after.includes('=== ACT: "The Street" ===\nPREMISE: Aegis is not her defender.\n'));
        assert.equal(after.includes(OLD_PREMISE), false);
        assert.equal(after, before.replace('PREMISE: Aegis stands by her as her defender.\n', 'PREMISE: Aegis is not her defender.\n'));
    });

    it('prints the new premise in a paused arc\'s line, and nothing else of the prompt changes', () => {
        const pausedArc = premise => makeArc({ id: 'p1', title: 'Paused One', focus: 'paused', premise });
        const before = withChatLength(0, () => buildInjection([makeAct(NEW_PREMISE), pausedArc(OLD_PREMISE)]));
        const after = withChatLength(0, () => buildInjection([makeAct(NEW_PREMISE), pausedArc(NEW_PREMISE)]));

        assert.ok(after.includes('=== PAUSED: "Paused One" ===\nAegis is not her defender. — pending, not being pursued right now.\n'));
        assert.equal(after.includes(OLD_PREMISE), false);
        assert.equal(after, before.replace(
            '=== PAUSED: "Paused One" ===\nAegis stands by her as her defender. — pending',
            '=== PAUSED: "Paused One" ===\nAegis is not her defender. — pending',
        ));
    });
});

describe('buildInjection — world facts by tier and focus (ADR-0009)', () => {
    const FOUR_FACTS = [
        'The guild cannot compel a volunteer: it can only ask, reward or withhold favours.',
        'The river freezes every winter.',
        'The mayor wants the guild out of the city.',
        'Nobody in the city knows the granary is empty.',
    ];

    function makeFactArc(overrides = {}) {
        return makeArc({
            tone: 'Slow dread.',
            antiPatterns: ['No sudden villains.'],
            directives: ['Keep it intimate.'],
            worldFacts: ['The manor has no telephone.', 'Nobody in the village can read.'],
            ...overrides,
        });
    }

    function makeFactMilestoneArc(tier, focus) {
        return makeArc({
            id: `${tier}0001-full-id`,
            title: 'The Long Winter',
            tier,
            focus,
            premise: 'The guild starves the city.',
            worldFacts: FOUR_FACTS,
            beats: [{ id: 'cold', pressure: 'The cold keeps coming.', intention: 'x', status: 'active', optional: false }],
        });
    }

    const EPISODE_SECTION = [
        '=== FOREGROUNDED: "The Warmth Behind the Wall" ===',
        '[Phase: Setup | Pacing: Do not rush]',
        '',
        'PREMISE: A premise.',
        '',
        'WORLD FACTS (true in this story; keep every scene consistent with them):',
        '- The manor has no telephone.',
        '- Nobody in the village can read.',
        '',
        'CURRENT PRESSURE:',
        'The symptoms are getting harder to hide.',
        '',
        'PACING RULES:',
        '- You are in SETUP phase. Plant seeds. Build atmosphere. No revelations. No confrontations.',
        '- If tempted to resolve something — add a complication instead.',
        '',
    ].join('\n');

    const ALL_FOUR_FACTS = [
        'WORLD FACTS (true in this story; keep every scene consistent with them):',
        '- The guild cannot compel a volunteer: it can only ask, reward or withhold favours.',
        '- The river freezes every winter.',
        '- The mayor wants the guild out of the city.',
        '- Nobody in the city knows the granary is empty.',
        '',
    ].join('\n');

    for (const focus of ['normal', 'spotlight']) {
        it(`prints an episode in ${focus} focus with every world fact and no tone, directive or anti-pattern`, () => {
            const text = withChatLength(0, () => buildInjection([makeFactArc({ focus })]));
            assert.equal(text, `${HEADER}\n\n${EPISODE_SECTION}\n[END STORY ARC]`);
        });
    }

    for (const tier of ['act', 'saga']) {
        it(`prints a normal ${tier} with every world fact after the premise`, () => {
            const text = withChatLength(0, () => buildInjection([makeFactMilestoneArc(tier, 'normal')]));
            const section = [
                `=== ${tier.toUpperCase()}: "The Long Winter" ===`,
                'PREMISE: The guild starves the city.',
                '',
                ALL_FOUR_FACTS,
                'STANDING PRESSURE (the force at work in this stretch of the story — let it colour scenes as a mood, a detail or a line in passing, and give that line only to a character the story has let know about it; '
                    + 'it becomes an event — an arrival, an interruption, a new agenda — only when the user\'s character goes toward it or brings it up; '
                    + 'do not resolve it; what the story has already established always wins over it):',
                'The cold keeps coming.',
                '',
            ].join('\n');
            assert.equal(text, `${HEADER}\n\n${section}\n[END STORY ARC]`);
        });

        it(`prints a spotlit ${tier} with every world fact after the premise`, () => {
            const text = withChatLength(0, () => buildInjection([makeFactMilestoneArc(tier, 'spotlight')]));
            const section = [
                `=== ${tier.toUpperCase()}: "The Long Winter" ===`,
                'PREMISE: The guild starves the city.',
                '',
                ALL_FOUR_FACTS,
                'BRING TO A HEAD:',
                'The cold keeps coming.',
                'Let this pressure intensify over the coming scenes, and let the world act on its own interests.',
                '',
            ].join('\n');
            assert.equal(text, `${HEADER}\n\n${section}\n[END STORY ARC]`);
        });
    }

    it('prints the world facts of an act without a premise right after its header', () => {
        const act = makeFactMilestoneArc('act', 'normal');
        act.premise = '';
        const text = withChatLength(0, () => buildInjection([act]));
        assert.ok(text.includes(`=== ACT: "The Long Winter" ===\n\n${ALL_FOUR_FACTS}`), text);
    });

    it('prints no world fact for a background or paused arc of any tier', () => {
        const arcs = [
            makeFactArc({ id: 'e-paused', title: 'Paused Episode', focus: 'paused' }),
            makeFactArc({ id: 'e-background', title: 'Background Episode', focus: 'background' }),
            { ...makeFactMilestoneArc('act', 'paused'), id: 'a-paused', title: 'Paused Act' },
            { ...makeFactMilestoneArc('saga', 'background'), id: 's-background', title: 'Background Saga' },
        ];
        const text = withChatLength(0, () => buildInjection(arcs));
        assert.equal(text, `${HEADER}\n\n`
            + '=== PAUSED: "Paused Episode" ===\nA premise. — pending, not being pursued right now.\n\n'
            + '=== BACKGROUND: "Background Episode" ===\nRuns off-screen. Leave it out of scenes — no hints, sounds or clues — unless the user\'s character goes to it or brings it up.\n\n'
            + '=== PAUSED: "Paused Act" ===\nThe guild starves the city. — pending, not being pursued right now.\n\n'
            + '=== BACKGROUND: "Background Saga" ===\nRuns off-screen. Leave it out of scenes — no hints, sounds or clues — unless the user\'s character goes to it or brings it up.\n'
            + '\n[END STORY ARC]');
    });

    it('prints no world-facts block for an arc stored before world facts, or with none', () => {
        const stored = makeFactArc();
        delete stored.worldFacts;
        const actWithout = { ...makeFactMilestoneArc('act', 'normal'), worldFacts: [] };
        const text = withChatLength(0, () => buildInjection([stored, actWithout]));
        assert.equal(text.includes('WORLD FACTS'), false);
        assert.ok(text.includes('PREMISE: A premise.\n\nCURRENT PRESSURE:\n'));
        assert.ok(text.includes('PREMISE: The guild starves the city.\n\nSTANDING PRESSURE ('));
    });
});
