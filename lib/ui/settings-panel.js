/**
 * @file Settings panel UI for Story Arc extension
 * @module ui/settings-panel
 *
 * Renders the extension panel in ST's right-column extensions drawer
 * and wires up its interactive elements.
 */

import { htmlLabel, uiLabel, uiFormat } from './i18n.js';
import { extension_settings } from '/scripts/extensions.js';
import { saveSettingsDebounced } from '/script.js';
import { Popup } from '/scripts/popup.js';
import { MODULE_NAME } from '../core/constants.js';
import {
    getSettings,
    getKnowledgeTrackerSettings,
} from '../core/settings.js';
import { ARC_PRESET_NAME, createArcPreset } from '../planning/arc-preset.js';
import { showWizard } from './wizard.js';
import { showArcManager } from './arc-manager.js';
import { showKnowledgePopup } from './knowledge-popup.js';
import { showSentView } from './sent-view.js';
import { buildPromptsButton, buildPromptsDrawerNote, showPromptsPopup } from './prompts.js';
import { updateKnowledgeStatus } from './knowledge-status.js';
import { closeReplanNotices, updateProgress } from './progress.js';
import { ignoreStall } from '../injection/clock.js';

/**
 * Render the settings panel HTML: the actions first (Plan a new arc,
 * Manage, Knowledge), the active arcs' progress, then the settings in three
 * groups: arcs, connection, knowledge tracker. What only works with the
 * knowledge tracker is disabled by applyTrackerDisabled at setup.
 * Placed inside #extensions_settings2 by index.js.
 * @param {{prompts: object[], editedCount: number}} [promptsView] - describePrompts, for the
 *   Prompts button's count and the note under it; without it neither shows
 * @returns {string} HTML string
 */
export function renderSettingsPanel(promptsView = { prompts: [], editedCount: 0 }) {
    const settings = getSettings();
    const checkedAttr = settings.enabled ? ' checked' : '';
    const knowledgeTracker = getKnowledgeTrackerSettings();
    const knowledgeCheckedAttr = knowledgeTracker.enabled ? ' checked' : '';
    const detailsCheckedAttr = knowledgeTracker.characterDetails ? ' checked' : '';
    const appearanceCheckedAttr = knowledgeTracker.appearance ? ' checked' : '';
    // Appearance works only with character details (isAppearanceEnabled).
    const appearanceDisabledAttr = knowledgeTracker.characterDetails ? '' : ' disabled';

    return `
    <div id="story-arc-settings" class="story-arc-drawer">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b><i class="fa-solid fa-compass"></i> Story Arc</b>
                <div class="inline-drawer-icon fa-solid interactable down fa-circle-chevron-down" tabindex="0" role="button"></div>
            </div>
            <div class="inline-drawer-content" style="display: none;">
                <div class="story-arc-drawer-actions">
                    <button type="button" id="story-arc-plan-btn" class="menu_button story-arc-drawer-primary" title="${htmlLabel("Plan the next arc from where the story is now")}">
                        <i class="fa-solid fa-compass" aria-hidden="true"></i> ${htmlLabel("Plan a new arc")}
                    </button>
                    <button type="button" id="story-arc-manage-btn" class="menu_button" title="${htmlLabel("Steer the arcs: focus, beats, re-plan, end")}">
                        <i class="fa-solid fa-list" aria-hidden="true"></i> ${htmlLabel("Manage")}
                    </button>
                    <button type="button" id="story-arc-knowledge-btn" class="menu_button" title="${htmlLabel("Who knows what")}">
                        <i class="fa-solid fa-user-secret" aria-hidden="true"></i> ${htmlLabel("Knowledge")}
                    </button>
                    <button type="button" id="story-arc-sent-btn" class="menu_button" title="${htmlLabel("Everything Story Arc sends to the narrator, as it is sent")}">
                        <i class="fa-solid fa-layer-group" aria-hidden="true"></i> ${htmlLabel("What the narrator gets")}
                    </button>
                </div>
                <small id="story-arc-knowledge-btn-hint" class="story-arc-drawer-help">${htmlLabel("Knowledge needs the tracker: turn on \"Track who knows what\" below.")}</small>

                <!-- Progress display (filled dynamically) -->
                <div id="story-arc-progress-container"></div>

                <section class="story-arc-drawer-group" aria-labelledby="story-arc-drawer-arcs-heading">
                    <h4 id="story-arc-drawer-arcs-heading">${htmlLabel("Arcs")}</h4>
                    <label class="checkbox_label" title="${htmlLabel("Guide the AI with the active arcs and track their beats")}">
                        <input type="checkbox" id="story-arc-enabled"${checkedAttr} />
                        <span>${htmlLabel("Enable Story Arc")}</span>
                    </label>
                </section>

                <section class="story-arc-drawer-group" aria-labelledby="story-arc-drawer-connection-heading">
                    <h4 id="story-arc-drawer-connection-heading">${htmlLabel("Connection")}</h4>
                    <div class="story-arc-drawer-field">
                        <label for="story-arc-profile">${htmlLabel("Generation profile")}</label>
                        <select id="story-arc-profile" class="text_pole" aria-describedby="story-arc-profile-help"></select>
                    </div>
                    <small class="story-arc-drawer-help" id="story-arc-profile-help">${htmlLabel("The Connection Manager profile for arc planning, and for the knowledge tracker unless it has its own. Current API uses whatever the chat uses.")}</small>
                    <div class="story-arc-drawer-buttons">
                        <button type="button" id="story-arc-create-preset-btn" class="menu_button" title="${uiFormat`Create a barebones '${ARC_PRESET_NAME}' preset tuned for arc planning, plus a connection profile cloned from the selected generation profile`}">
                            <i class="fa-solid fa-sliders" aria-hidden="true"></i> ${htmlLabel("Create arc preset")}
                        </button>
                        ${buildPromptsButton(promptsView)}
                    </div>
                    <div id="story-arc-prompts-note">${buildPromptsDrawerNote(promptsView)}</div>
                </section>

                <!-- Knowledge tracker (ADR-0007): switch, character details switch, appearance switch, tracker profile, status line -->
                <section class="story-arc-drawer-group" aria-labelledby="story-arc-drawer-knowledge-heading">
                    <h4 id="story-arc-drawer-knowledge-heading">${htmlLabel("Knowledge tracker")}</h4>
                    <label class="checkbox_label" title="${htmlLabel("Track scene presence, cast voice & look anchors, and restricted facts so characters do not become omniscient.")}">
                        <input type="checkbox" id="story-arc-knowledge-enabled"${knowledgeCheckedAttr} />
                        <span>${htmlLabel("Track cast & who knows what", "Track cast &amp; who knows what")}</span>
                    </label>
                    <label class="checkbox_label" title="${htmlLabel("Also track each character's gender, age, role, relation and alive or dead, as the story states them. Works only while the tracker is on.")}">
                        <input type="checkbox" id="story-arc-knowledge-details"${detailsCheckedAttr} />
                        <span>${htmlLabel("Character details")}</span>
                    </label>
                    <label class="checkbox_label" title="${htmlLabel("Also track each character's lasting looks (ethnicity, skin, hair, eyes, build and lasting features) for present characters and StoryImage. Works only while character details are on.")}">
                        <input type="checkbox" id="story-arc-knowledge-appearance"${appearanceCheckedAttr}${appearanceDisabledAttr} />
                        <span>${htmlLabel("Appearance")}</span>
                    </label>
                    <div class="story-arc-drawer-field">
                        <label for="story-arc-tracker-profile">${htmlLabel("Tracker profile")}</label>
                        <select id="story-arc-tracker-profile" class="text_pole" aria-describedby="story-arc-tracker-profile-help"></select>
                    </div>
                    <small class="story-arc-drawer-help" id="story-arc-tracker-profile-help">${htmlLabel("The Connection Manager profile for the per-reply watcher (presence, beat fulfillment, secret reveals) and 10-message batch memory updates — e.g. a fast, inexpensive model.")}</small>
                    <small id="story-arc-knowledge-status" class="story-arc-drawer-status"></small>
                </section>
            </div>
        </div>
    </div>`;
}

/**
 * Wire up event handlers for the settings panel.
 * Every binding here uses the `storyArcSettings` namespace, which nothing else
 * binds under, so one namespace-wide `off` removes them all and a second call
 * never stacks handlers (a stacked stall button would open two wizards).
 */
export function setupSettingsPanelEvents() {
    $(document).off('.storyArcSettings');

    // Enable toggle
    $(document).on('change.storyArcSettings', '#story-arc-enabled', function () {
        const settings = getSettings();
        settings.enabled = $(this).prop('checked');
        extension_settings[MODULE_NAME] = settings;
        saveSettingsDebounced();
        if (!settings.enabled) closeReplanNotices();
        const enabledState = settings.enabled ? 'enabled' : 'disabled';
        console.log(`[Story Arc] Extension ${enabledState}`);
    });

    // Generation and tracker profile dropdowns: refresh options on open, persist on change
    $(document).on('mousedown.storyArcSettings', '#story-arc-profile, #story-arc-tracker-profile', function () {
        populateProfileSelects();
    });
    $(document).on('change.storyArcSettings', '#story-arc-profile', function () {
        const settings = getSettings();
        settings.defaultConnectionProfile = $(this).val() || null;
        extension_settings[MODULE_NAME] = settings;
        saveSettingsDebounced();
        const profileLabel = settings.defaultConnectionProfile || '(current API)';
        console.log(`[Story Arc] Generation profile set to: ${profileLabel}`);
    });
    // The tracker group is the stored object, so changing it and saving persists it.
    $(document).on('change.storyArcSettings', '#story-arc-tracker-profile', function () {
        const knowledgeTracker = getKnowledgeTrackerSettings();
        knowledgeTracker.connectionProfile = $(this).val() || null;
        saveSettingsDebounced();
        const profileLabel = knowledgeTracker.connectionProfile || '(same as generation profile)';
        console.log(`[Story Arc] Tracker profile set to: ${profileLabel}`);
    });

    populateProfileSelects();

    // Knowledge tracker switch, character details switch, appearance switch and update interval (ADR-0007). The settings
    // group is the stored object, so changing it and saving persists it.
    $(document).on('change.storyArcSettings', '#story-arc-knowledge-enabled', function () {
        const knowledgeTracker = getKnowledgeTrackerSettings();
        knowledgeTracker.enabled = $(this).prop('checked');
        saveSettingsDebounced();
        applyTrackerDisabled(knowledgeTracker.enabled);
        updateKnowledgeStatus();
        const trackerState = knowledgeTracker.enabled ? 'on' : 'off';
        console.log(`[Story Arc] Knowledge tracker ${trackerState}`);
    });
    $(document).on('change.storyArcSettings', '#story-arc-knowledge-details', function () {
        const knowledgeTracker = getKnowledgeTrackerSettings();
        knowledgeTracker.characterDetails = $(this).prop('checked');
        saveSettingsDebounced();
        applyTrackerDisabled(knowledgeTracker.enabled);
        const detailsState = knowledgeTracker.characterDetails ? 'on' : 'off';
        console.log(`[Story Arc] Character details ${detailsState}`);
    });
    $(document).on('change.storyArcSettings', '#story-arc-knowledge-appearance', function () {
        const knowledgeTracker = getKnowledgeTrackerSettings();
        knowledgeTracker.appearance = $(this).prop('checked');
        saveSettingsDebounced();
        const appearanceState = knowledgeTracker.appearance ? 'on' : 'off';
        console.log(`[Story Arc] Appearance ${appearanceState}`);
    });
    applyTrackerDisabled(getKnowledgeTrackerSettings().enabled);
    updateKnowledgeStatus();

    $(document).on('click.storyArcSettings', '#story-arc-create-preset-btn', handleCreateArcPreset);
    $(document).on('click.storyArcSettings', '#story-arc-prompts-btn', function () {
        showPromptsPopup();
    });

    // The actions row: Plan, Manage, Knowledge, What the narrator gets
    $(document).on('click.storyArcSettings', '#story-arc-plan-btn', function () {
        showWizard();
    });
    $(document).on('click.storyArcSettings', '#story-arc-manage-btn', function () {
        showArcManager();
    });
    $(document).on('click.storyArcSettings', '#story-arc-knowledge-btn', function () {
        showKnowledgePopup();
    });
    $(document).on('click.storyArcSettings', '#story-arc-sent-btn', function () {
        showSentView();
    });

    // Ignore a stall warning in the drawer's progress rows
    $(document).on('click.storyArcSettings', '#story-arc-settings .story-arc-ignore-stall-btn', async function () {
        await ignoreStall($(this).data('arc-id'));
        updateProgress();
    });

    // Stall nudge in the drawer's progress widget: re-plan that arc. Only the
    // drawer's: the wand popup has its own handler, which closes the popup first.
    $(document).on('click.storyArcSettings', '#story-arc-settings .story-arc-stall-btn', function () {
        const arcId = $(this).data('arc-id');
        showWizard(arcId);
    });

    // Ready-to-close button in the drawer's progress widget: complete the arc
    $(document).on('click.storyArcSettings', '#story-arc-settings .story-arc-close-arc-btn', async function () {
        const arcId = $(this).data('arc-id');
        const { updateArc } = await import('../planning/storage.js');
        await updateArc(arcId, { status: 'completed', readyToClose: undefined });
        updateProgress();
    });
}

/**
 * What only works with the knowledge tracker follows its switch: character
 * details, the interval and the Knowledge button are disabled while it is
 * off, and the button's hint shows as text (a disabled button shows no
 * tooltip). Appearance and standing state are disabled while the tracker
 * or character details are off. Used at setup and when either switch changes.
 * @param {boolean} trackerEnabled
 */
function applyTrackerDisabled(trackerEnabled) {
    const detailsEnabled = getKnowledgeTrackerSettings().characterDetails === true;
    $('#story-arc-knowledge-details').prop('disabled', !trackerEnabled);
    $('#story-arc-knowledge-appearance').prop('disabled', !trackerEnabled || !detailsEnabled);
    $('#story-arc-tracker-profile').prop('disabled', !trackerEnabled);
    $('#story-arc-knowledge-btn').prop('disabled', !trackerEnabled);
    $('#story-arc-knowledge-btn-hint').prop('hidden', trackerEnabled);
}

/**
 * Fill the generation-profile and tracker-profile dropdowns from Connection
 * Manager's profile list. Re-run on demand since profiles can be
 * created/deleted at any time.
 */
function populateProfileSelects() {
    const profiles = extension_settings.connectionManager?.profiles || [];
    const sortedProfiles = [...profiles].sort((firstProfile, secondProfile) => firstProfile.name.localeCompare(secondProfile.name));
    fillProfileSelect($('#story-arc-profile'), uiLabel("Current API (no profile)"), getSettings().defaultConnectionProfile, sortedProfiles);
    fillProfileSelect($('#story-arc-tracker-profile'), uiLabel("Same as generation profile"), getKnowledgeTrackerSettings().connectionProfile, sortedProfiles);
}

/**
 * One profile dropdown: the empty option first, then every profile, the
 * stored one selected. A stored profile that no longer exists (deleted in
 * Connection Manager) gets an option of its own, so the dropdown shows why
 * the calls through it fail instead of showing nothing.
 * @param {JQuery} $select
 * @param {string} emptyOptionLabel - What the empty value means for this dropdown
 * @param {string|null} selectedProfileId
 * @param {Array<{id: string, name: string}>} sortedProfiles
 */
function fillProfileSelect($select, emptyOptionLabel, selectedProfileId, sortedProfiles) {
    $select.empty().append($('<option value=""></option>').text(emptyOptionLabel));
    for (const profile of sortedProfiles) {
        const $option = $('<option></option>').val(profile.id).text(profile.name);
        $select.append($option);
    }
    const storedProfileMissing = selectedProfileId && !sortedProfiles.some(profile => profile.id === selectedProfileId);
    if (storedProfileMissing) {
        $select.append($('<option></option>').val(selectedProfileId).text(uiLabel("Missing profile (deleted)")));
    }
    $select.val(selectedProfileId || '');
}

/**
 * Create the barebones arc-generation preset (and a profile pinning it, cloned
 * from the selected generation profile), then point Story Arc at the result.
 */
async function handleCreateArcPreset() {
    try {
        const baseProfileId = getSettings().defaultConnectionProfile;
        const result = await createArcPreset(
            baseProfileId,
            (name) => Popup.show.confirm(uiFormat`A preset named "${name}" already exists. Overwrite it?`, 'Story Arc'),
        );

        if (!result.presetCreated) {
            toastr.info(result.note);
            return;
        }

        if (result.profileId) {
            const settings = getSettings();
            settings.defaultConnectionProfile = result.profileId;
            extension_settings[MODULE_NAME] = settings;
            saveSettingsDebounced();
            populateProfileSelects();
        }

        toastr.success(uiFormat`Preset "${ARC_PRESET_NAME}" ready. ${result.note}`);
    } catch (err) {
        console.error('[Story Arc] Failed to create arc preset:', err);
        toastr.error(uiFormat`Failed to create arc preset: ${err.message}`);
    }
}
