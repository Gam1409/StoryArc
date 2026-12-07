import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildReplanNotice, closeReplanNotices, isStalled, pruneReplanNotices, renderProgressDisplay, syncReplanNotices, updateProgress } from '../lib/ui/progress.js';
import { chat, chat_metadata, extension_settings } from './mocks/st-mocks.js';

/**
 * An episode starting at chat index 0 with estimatedLength 20 and four
 * non-optional beats, one planned for each of the first four phases, the
 * first `done` of them completed and none active (the gap after a completion).
 */
function episode(done, overrides = {}) {
    const phases = ['setup', 'development', 'escalation', 'climax'];
    const beats = phases.map((phase, i) => ({
        id: `b${i}`, status: i < done ? 'completed' : 'pending', phase, optional: false,
    }));
    return { id: 'ep', title: 'The Heist', tier: 'episode', focus: 'normal', status: 'active',
        messageStart: 0, lastFulfilledAt: 0, estimatedLength: 20, beats, ...overrides };
}

/** Run fn with the mock chat holding `length` messages, then empty it. */
function withChatLength(length, fn) {
    chat.length = 0;
    for (let i = 0; i < length; i++) chat.push({ mes: `m${i}` });
    try {
        return fn();
    } finally {
        chat.length = 0;
    }
}

/** The visible text of rendered HTML: tags dropped, whitespace collapsed. */
function textOf(html) {
    return html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

describe('renderProgressDisplay — card content', () => {
    it('renders nothing for no arcs', () => {
        assert.equal(renderProgressDisplay([]), '');
        assert.equal(renderProgressDisplay(null), '');
    });

    it('counts and fills by non-optional beats only', () => {
        // 1 of 4 non-optional beats done; the two completed optional beats do not count.
        const optional = [
            { id: 'o1', status: 'completed', optional: true },
            { id: 'o2', status: 'completed', optional: true },
        ];
        const arc = episode(1);
        arc.beats.push(...optional);
        const html = withChatLength(2, () => renderProgressDisplay([arc]));

        assert.ok(html.includes('<span class="am-count"><b>1</b>/4 done</span>'));
        // Every beat has its square, the optional ones too: one done, three pending, two done optional.
        assert.equal((html.match(/class="am-shape s-completed"/g) || []).length, 3);
        assert.equal((html.match(/class="am-shape s-pending"/g) || []).length, 3);
    });

    it('shows 0/0 done for an arc with only optional beats', () => {
        const arc = episode(0, { beats: [{ id: 'o1', status: 'pending', optional: true }] });
        const html = withChatLength(2, () => renderProgressDisplay([arc]));

        assert.ok(html.includes('<b>0</b>/0 done'));
    });

    it('names a focus other than normal in words after the phase', () => {
        const html = withChatLength(2, () => renderProgressDisplay([episode(1, { focus: 'spotlight' })]));

        assert.ok(html.includes('<span class="story-arc-progress-meta">Episode · Setup · in the spotlight</span>'));
    });

    it('names an arc without a tier an episode, with scene beats', () => {
        const html = withChatLength(2, () => renderProgressDisplay([episode(1, { tier: undefined })]));

        assert.ok(html.includes('<span class="story-arc-progress-meta">Episode · Setup</span>'));
        assert.ok(html.includes('aria-label="Scene beats of The Heist"'));
    });
});

describe('renderProgressDisplay — pacing line', () => {
    it('shows the messages left while the message clock holds the phase back', () => {
        // Chat length 2 of 20: setup ends at message floor(0.2 × 20) = 4, so 2 are left.
        const html = withChatLength(2, () => renderProgressDisplay([episode(1)]));

        assert.equal(textOf(html), 'The Heist Episode · Setup 1/4 done ~2 messages to the next phase');
    });

    it('shows no pacing line when the beats hold the phase back', () => {
        // Chat length 10 is past the setup boundary at 4; no beat past setup is reached, which keeps it in setup.
        const html = withChatLength(10, () => renderProgressDisplay([episode(0)]));

        assert.equal(textOf(html), 'The Heist Episode · Setup 0/4 done');
    });

    it('shows no pacing line in resolution, even with messages left in it', () => {
        // Chat length 19 of 20 is resolution with 1 message to the boundary; there is no next phase.
        // The last beat was fulfilled at message 18, so the arc is not stalled.
        const html = withChatLength(19, () => renderProgressDisplay([episode(4, { lastFulfilledAt: 18 })]));

        assert.equal(textOf(html), 'The Heist Episode · Resolution 4/4 done');
    });

    it('shows no pacing line for an act: its phase follows the current milestone, not the message count', () => {
        // Chat length 2 of 100 would be setup with 18 messages to go by the message count.
        const act = {
            id: 'act', title: 'The Siege', tier: 'act', focus: 'normal', status: 'active',
            messageStart: 0, lastFulfilledAt: 1, estimatedLength: 100,
            beats: [
                { id: 'm1', status: 'completed', phase: 'setup', optional: false },
                { id: 'm2', status: 'active', phase: 'development', optional: false },
                { id: 'm3', status: 'active', phase: 'climax', optional: false },
            ],
        };
        const html = withChatLength(2, () => renderProgressDisplay([act]));

        assert.equal(textOf(html), 'The Siege Act · Development 1/3 done');
    });

    it('puts nothing but whitespace between two rows', () => {
        const html = withChatLength(10, () => renderProgressDisplay([episode(0), episode(0, { id: 'ep2', title: 'The Escape' })]));

        assert.equal(textOf(html), 'The Heist Episode · Setup 0/4 done The Escape Episode · Setup 0/4 done');
        assert.match(html, /<\/li>\s*<li class="story-arc-progress-arc">/);
    });
});

describe('renderProgressDisplay — escaping the arc title', () => {
    it('escapes a model-written title in the text and in the title attribute', () => {
        const title = `<b>"Tom" & 'Jerry'</b>`;
        const html = withChatLength(10, () => renderProgressDisplay([episode(0, { title })]));

        assert.ok(html.includes(`title="&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;"`));
        assert.ok(html.includes(`>&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;</span>`));
        assert.ok(!html.includes('<b>"Tom"'));
    });

    it('renders an empty title as empty text and an empty attribute', () => {
        const html = withChatLength(10, () => renderProgressDisplay([episode(0, { title: '' })]));

        assert.ok(html.includes('<span class="story-arc-progress-title" title=""></span>'));
    });
});

describe('isStalled — arcs it cannot judge', () => {
    it('never calls an arc with only optional beats stalled', () => {
        const arc = episode(0, { beats: [{ id: 'o1', status: 'pending', optional: true }] });

        assert.equal(isStalled(arc, 1000), false);
    });

    it('never calls an arc without estimatedLength stalled', () => {
        assert.equal(isStalled(episode(0, { estimatedLength: 0 }), 1000), false);
        assert.equal(isStalled(episode(0, { estimatedLength: undefined }), 1000), false);
    });

    it('does not shrink the allowance for optional beats', () => {
        // 4 non-optional beats: allowance 3 × 20 / 4 = 15. With 4 optional beats
        // wrongly counted it would be 3 × 20 / 8 = 7.5. Ten messages in: not stalled.
        const arc = episode(0);
        arc.beats.push(...Array.from({ length: 4 }, (_, i) => ({ id: `o${i}`, status: 'pending', optional: true })));

        assert.equal(isStalled(arc, 10), false);
    });
});

describe('renderProgressDisplay — stall warning', () => {
    it('offers Ignore next to Re-plan', () => {
        // Six beats over 20 messages, none in the 10 since message 100
        const arc = episode(0, { id: 'stalled', messageStart: 100, lastFulfilledAt: 100, beats: Array.from({ length: 6 }, (_, i) => ({ id: `b${i}`, status: 'active', optional: false })) });
        const html = withChatLength(111, () => renderProgressDisplay([arc]));

        assert.match(html, /<button type="button" class="menu_button story-arc-stall-btn" data-arc-id="stalled"/);
        assert.match(html, /<button type="button" class="menu_button story-arc-ignore-stall-btn" data-arc-id="stalled"[^>]*>Ignore<\/button>/);
    });

    it('names no beat rhythm when the arc has no usable length', () => {
        // A negative length still stalls (any message is past the allowance) but gives no "every N"
        const arc = episode(0, { id: 'odd', estimatedLength: -20, messageStart: 100, lastFulfilledAt: 100 });
        const html = withChatLength(111, () => renderProgressDisplay([arc]));

        assert.ok(html.includes('<p>No scene beat in 10 messages.</p>'), html);
        assert.doesNotMatch(html, /Infinity|NaN|every -/);
    });
});

describe('updateProgress — a row that cannot be built', () => {
    it('logs the error and shows a line in the area instead of blanking it', () => {
        const writes = [];
        const errors = [];
        const originalError = console.error;
        globalThis.$ = target => (target === '#story-arc-progress-container'
            ? { length: 1, html(value) { writes.push(value); return this; } }
            : { length: 0 });
        console.error = (...args) => errors.push(args);
        // A stored arc whose beats are not a list
        chat_metadata.story_arc = { version: 1, arcs: [{ id: 'broken', title: 'Broken', status: 'active', beats: 5 }] };
        try {
            updateProgress();
        } finally {
            console.error = originalError;
            delete globalThis.$;
            delete chat_metadata.story_arc;
        }

        assert.equal(writes.length, 1);
        assert.match(writes[0], /<p class="story-arc-progress-error" role="alert">.*The arcs could not be shown\./);
        assert.equal(errors.length, 1);
        assert.equal(errors[0][0], '[Story Arc] Failed to update progress display:');
    });
});

describe('buildReplanNotice — persistent re-plan notification', () => {
    it('returns null for healthy, paused, background, ignored, or completed arcs', () => {
        const healthy = episode(0, { lastFulfilledAt: 5 });
        assert.equal(buildReplanNotice(healthy, 10), null);

        const paused = episode(0, { focus: 'paused', pausedAt: 5 });
        assert.equal(buildReplanNotice(paused, 200), null);

        const background = episode(0, { focus: 'background' });
        assert.equal(buildReplanNotice(background, 200), null);

        const ignored = episode(0, { stallIgnoredFrom: 0 });
        assert.equal(buildReplanNotice(ignored, 200), null);

        const completed = episode(0, { status: 'completed' });
        assert.equal(buildReplanNotice(completed, 200), null);
    });

    it('builds a stall notice for an overdue episode or act with escaped title', () => {
        const act = {
            id: 'act-1', title: 'The <Science> & Will', tier: 'act', focus: 'normal', status: 'active',
            messageStart: 8, lastFulfilledAt: 215, estimatedLength: 90,
            beats: Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, status: 'active', optional: false })),
        };
        const notice = buildReplanNotice(act, 292);

        assert.equal(notice.reason, 'stall');
        assert.equal(notice.key, 'stall:215');
        assert.ok(notice.html.includes('\u201cThe &lt;Science&gt; &amp; Will\u201d needs re-planning (no milestone in 76 messages).'));
        assert.ok(notice.html.includes('Open Re-plan'));
        assert.ok(!notice.html.includes('<Science>'));
    });

    it('prefers readyToClose over rulings, and rulings over stall', () => {
        const arc = {
            id: 'a1', title: 'Test Arc', tier: 'act', focus: 'normal', status: 'active',
            messageStart: 0, lastFulfilledAt: 50, estimatedLength: 20,
            beats: [{ id: 'm1', status: 'active', optional: false }],
            secrets: [{ id: 's1', disclosed: false }],
            rulings: [{ id: 'r1', text: 'No noir', at: 60 }],
            readyToClose: true,
        };
        const readyNotice = buildReplanNotice(arc, 200);
        assert.equal(readyNotice.reason, 'readyToClose');
        assert.equal(readyNotice.key, 'readyToClose:50');
        assert.ok(readyNotice.html.includes('(1 undisclosed secret)'));

        const rulingNotice = buildReplanNotice({ ...arc, readyToClose: false }, 200);
        assert.equal(rulingNotice.reason, 'ruling');
        assert.equal(rulingNotice.key, 'ruling:r1:1');
        assert.ok(rulingNotice.html.includes('you overruled the plan'));
    });
});

describe('syncReplanNotices — toast lifecycle and deduplication', () => {
    function withMockToastr(fn) {
        const shown = [];
        const cleared = [];
        extension_settings.story_arc = { enabled: true };
        globalThis.toastr = {
            info(html, title, opts) {
                const token = { html, title, opts };
                shown.push(token);
                return token;
            },
            clear(token) {
                cleared.push(token);
            },
        };
        return Promise.resolve()
            .then(() => fn({ shown, cleared }))
            .finally(() => {
                closeReplanNotices();
                delete globalThis.toastr;
                delete extension_settings.story_arc;
                delete chat_metadata.story_arc;
                chat.length = 0;
            });
    }

    it('shows one persistent toast per stall cycle in a session, opens Re-plan on click, and reminds again after chat reload', async () => {
        await withMockToastr(({ shown, cleared }) => {
            const arc = episode(0, { id: 'ep-stall', title: 'Stalled Arc', messageStart: 0, lastFulfilledAt: 0 });
            chat_metadata.story_arc = { version: 1, arcs: [arc] };
            for (let i = 0; i < 30; i++) chat.push({ mes: `m${i}` });

            const opened = [];
            syncReplanNotices(arcId => { opened.push(arcId); });

            assert.equal(shown.length, 1);
            assert.equal(shown[0].title, 'Story Arc');
            assert.equal(shown[0].opts.timeOut, 0);
            assert.equal(shown[0].opts.extendedTimeOut, 0);
            assert.equal(shown[0].opts.closeButton, true);
            assert.equal(shown[0].opts.escapeHtml, false);

            // Next reply in the same session: same stall key -> no duplicate toast
            chat.push({ mes: 'm30' });
            syncReplanNotices(arcId => { opened.push(arcId); });
            assert.equal(shown.length, 1);

            // Clicking the close button (×) does NOT open Re-plan
            let stopped = false;
            const closeEvent = {
                stopPropagation() { stopped = true; },
                target: { closest(sel) { return sel === '.toast-close-button' ? {} : null; } },
            };
            shown[0].opts.onCloseClick(closeEvent);
            shown[0].opts.onclick(closeEvent);
            assert.equal(stopped, true);
            assert.deepEqual(opened, []);

            // Clicking the toast body opens the Re-plan wizard for that arc
            shown[0].opts.onclick({ target: { closest() { return null; } } });
            assert.deepEqual(opened, ['ep-stall']);

            // Clicking while Story Arc is disabled does nothing
            extension_settings.story_arc.enabled = false;
            shown[0].opts.onclick({ target: { closest() { return null; } } });
            assert.deepEqual(opened, ['ep-stall']);
            extension_settings.story_arc.enabled = true;

            // A beat lands later and then stalls again -> new key notifies once more
            arc.lastFulfilledAt = 30;
            for (let i = 31; i < 60; i++) chat.push({ mes: `m${i}` });
            syncReplanNotices(arcId => { opened.push(arcId); });
            assert.equal(shown.length, 2);

            // closeReplanNotices (chat change / reload) clears toast & session memory -> reminds again if still stalled
            closeReplanNotices();
            assert.equal(cleared.length, 1);
            assert.equal(cleared[0], shown[1]);

            syncReplanNotices(arcId => { opened.push(arcId); });
            assert.equal(shown.length, 3);
        });
    });

    it('prunes an open toast when the arc is resolved and updateProgress runs', async () => {
        await withMockToastr(({ shown, cleared }) => {
            const arc = episode(0, { id: 'ep-prune', title: 'Pruned Arc', messageStart: 0, lastFulfilledAt: 0 });
            chat_metadata.story_arc = { version: 1, arcs: [arc] };
            for (let i = 0; i < 30; i++) chat.push({ mes: `m${i}` });

            syncReplanNotices(() => {});
            assert.equal(shown.length, 1);

            // Player ignores the stall and updateProgress refreshes
            arc.stallIgnoredFrom = 0;
            globalThis.$ = () => ({ length: 1, html() { return this; } });
            try {
                updateProgress();
            } finally {
                delete globalThis.$;
            }
            assert.equal(cleared.length, 1);
            assert.equal(cleared[0], shown[0]);
        });
    });

    it('pruneReplanNotices resets session memory on rollback so re-stalling notifies again', async () => {
        await withMockToastr(({ shown, cleared }) => {
            const arc = episode(0, { id: 'ep-rollback', title: 'Rollback Arc', messageStart: 0, lastFulfilledAt: 0 });
            chat_metadata.story_arc = { version: 1, arcs: [arc] };
            for (let i = 0; i < 30; i++) chat.push({ mes: `m${i}` });

            syncReplanNotices(() => {});
            assert.equal(shown.length, 1);

            // User deletes messages back below the stall threshold (allowance = 15)
            chat.length = 10;
            pruneReplanNotices();
            assert.equal(cleared.length, 1);

            // Chat later grows past the threshold again -> notifies once more
            for (let i = 10; i < 30; i++) chat.push({ mes: `m${i}` });
            syncReplanNotices(() => {});
            assert.equal(shown.length, 2);
        });
    });
});
