import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockLocale } from '/scripts/i18n.js';
import { htmlLabel, uiFormat, uiLabel } from '../lib/ui/i18n.js';
import { renderSettingsPanel } from '../lib/ui/settings-panel.js';
import { buildWandContent } from '../lib/ui/wand-menu.js';
import { buildDirectionStep, buildWizardShell, buildReviewControls } from '../lib/ui/wizard.js';
import { buildManagerContent, buildArcMenuItems } from '../lib/ui/arc-manager.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const russian = JSON.parse(readFileSync(new URL(`../${manifest.i18n['ru-ru']}`, import.meta.url), 'utf8'));

test('Story Arc registers namespaced translations through the SillyTavern manifest', () => {
    assert.ok(Object.keys(russian).length > 200);
    for (const [key, value] of Object.entries(russian)) {
        assert.match(key, /^storyArc\./);
        assert.ok(value.trim());
        const variables = s => [...new Set(s.match(/\$\{\d+\}/g) || [])].sort();
        assert.deepEqual(variables(value), variables(key), key);
    }
});

test('English fallback leaves labels, markup and interpolation intact', () => {
    assert.equal(uiLabel('Activate'), 'Activate');
    assert.equal(htmlLabel('Cast & Facts', 'Cast &amp; Facts'), 'Cast &amp; Facts');
    assert.equal(uiFormat`Arc "${'A'}" activated!`, 'Arc "A" activated!');
    assert.match(renderSettingsPanel(), /Plan a new arc/);
});

test('Russian renders the main screens and does not translate saved/user data', () => {
    mockLocale.data = russian;
    try {
        assert.match(renderSettingsPanel(), /Новая арка/);
        assert.match(renderSettingsPanel(), /for="story-arc-tracker-profile">Профиль трекера<\/label>/);
        assert.match(renderSettingsPanel(), /id="story-arc-tracker-profile-help">Профиль для проверки ответов/);
        assert.match(buildWandContent(), /Story Arc/);
        assert.match(buildWizardShell(null), /Спланировать арку/);
        assert.match(buildDirectionStep({ tier: 'episode', genre: '', themeSeeds: '', direction: '' }), /value="episode" selected>Эпизод/);
        assert.match(buildReviewControls(null), /Активировать/);
        assert.match(buildManagerContent([], [], { activeOrder: [], expanded: new Set(), revealed: new Set() }), /Сюжетные арки/);
        assert.match(buildArcMenuItems({ id: 'existing-id', tier: 'saga' }, false), /data-act="edit-beats" data-id="existing-id"[^]*Изменить вехи/);
        assert.match(buildWizardShell({ title: '<em>My arc</em>' }), /&lt;em&gt;My arc&lt;\/em&gt;/);
        assert.equal(uiFormat`Arc "${'My arc'}" activated!`, 'Арка «My arc» активирована!');
    } finally {
        mockLocale.data = {};
    }
});

test('localized labels are escaped for both HTML content and quoted attributes', () => {
    mockLocale.data = { 'storyArc.Close': '"<>&\'' };
    try {
        assert.equal(htmlLabel('Close'), '&quot;&lt;&gt;&amp;&#39;');
    } finally {
        mockLocale.data = {};
    }
});
