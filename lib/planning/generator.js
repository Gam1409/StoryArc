/**
 * @file Multi-phase LLM generation for arc plans
 * @module planning/generator
 */

import { chat, getRequestHeaders } from '/script.js';
import { parseLlmJson, validateArcPlan, normalizeTier } from './validation.js';
import { readActiveArcDirectives } from './arc-preset.js';
import { mergeReplan, growsFromEpisode } from './replan.js';
import { getSettings, arcTier, arcWorldFacts, beatHistory, isBeatOpen, getKnowledgeLedger } from '../core/settings.js';
import { TIER_TABLE } from '../core/constants.js';
import { isMarkedOutOfCharacter, isRejectedMessage } from '../knowledge/message-ids.js';
import { readPromptEdit } from './prompt-edits.js';

/**
 * @typedef {object} GenerationCallbacks
 * @property {(phase: string, message: string) => void} onProgress
 * @property {(charsReceived: number) => void} [onChunk] - Called while a response streams in
 * @property {() => boolean} isCancelled
 * @property {AbortSignal} [signal] - Aborts the call in flight; an aborted call is never retried
 */

/**
 * @typedef {object} GenerationOptions
 * @property {'episode'|'act'|'saga'} [tier='episode'] - Tier chosen in the wizard
 * @property {object|null} [reviseArc=null] - The arc being re-planned, with title,
 *   premise, direction, genre and theme seeds as edited in the wizard; null when planning new
 * @property {string} [genre=''] - The arc's genre as written in the wizard; binding
 *   for the register in both phases, empty for none (ADR-0004)
 * @property {string} [themeSeeds=''] - The player's themes as written in the wizard;
 *   colour for the outline only, never an obligation, empty for none (ADR-0004)
 * @property {string} [analysis] - The Phase 1 analysis prepareArc already made;
 *   given, Phase 1 is skipped (the wizard's Questions step and Regenerate reuse it)
 * @property {{ question: string, answer: string }[]} [authorAnswers=[]] - The
 *   author's answers from the wizard's Questions step; binding for the outline
 *   like the direction, never sent to the narrator
 */

/**
 * Generate an arc plan using multi-phase LLM generation.
 * @param {import('../context/harvester.js').HarvestedContext} context - Harvested context
 * @param {string} userDirection - User's creative direction text
 * @param {GenerationCallbacks} [callbacks] - Progress callbacks
 * @param {GenerationOptions} [options]
 * A failure carries a stable `code` besides the message (for the console):
 *   'cancelled' (the caller cancelled), 'unparseable' (no JSON twice),
 *   'invalid' (the plan failed validation), 'failed' (anything else: the
 *   transport, the API, a thrown error).
 * A success carries `removedParts`: how many beats, secrets and triggers the
 * plan check removed as belonging to another plot thread (#106).
 * @returns {Promise<{ arc: object|null, error: string|null, removedParts?: number, code?: 'cancelled'|'unparseable'|'invalid'|'failed' }>}
 */
export async function generateArc(context, userDirection, callbacks = {}, options = {}) {
    const { onProgress = () => {}, isCancelled = () => false } = callbacks;
    const { tier = 'episode' } = options;
    // A re-plan's revealed secrets include those that came out on screen
    // without the disclosed mark (markSecretsRevealedOnScreen).
    const onScreenSecretIds = options.reviseArc ? secretIdsRevealedOnScreen(options.reviseArc, getKnowledgeLedger()) : [];
    const reviseArc = options.reviseArc ? markSecretsRevealedOnScreen(options.reviseArc, onScreenSecretIds) : null;
    const genre = (options.genre || '').trim();
    const themeSeeds = (options.themeSeeds || '').trim();
    const authorAnswers = answeredAuthorAnswers(options.authorAnswers);

    try {
        // Phase 1: Analysis, unless the wizard already made it for its questions
        let analysis = options.analysis;
        if (typeof analysis !== 'string') {
            onProgress('phase1', 'Analyzing story context...');
            analysis = await runPhase1(context, reviseArc, genre, callbacks);
            if (isCancelled()) return { arc: null, error: 'Cancelled', code: 'cancelled' };
        }

        // Phase 2: Arc Outline
        const cast = context.cast ?? [];
        const playerOocLines = reviseArc ? extractPlayerOocLines(context.chatHistory, reviseArc.replannedAt ?? reviseArc.messageStart ?? 0) : [];
        const phase2 = { analysis, userDirection, existingArcs: context.existingArcs, tier, reviseArc, genre, themeSeeds, authorAnswers, cast, playerOocLines };
        onProgress('phase2', 'Generating arc outline...');
        const outlineResponse = await runPhase2(phase2, false, callbacks);
        let parsed = parseLlmJson(outlineResponse);
        if (isCancelled()) return { arc: null, error: 'Cancelled', code: 'cancelled' };

        if (!parsed) {
            // Retry once with emphasis on JSON
            onProgress('retry', 'Retrying with structured output...');
            const retryResponse = await runPhase2(phase2, true, callbacks);
            parsed = parseLlmJson(retryResponse);
            if (!parsed) {
                return { arc: null, error: 'Failed to parse LLM output as JSON after retry', code: 'unparseable' };
            }
        }

        const result = validateArcPlan(parsed, { tier });
        if (!result.valid) {
            const validationErrors = result.errors.join(', ');
            return { arc: null, error: `Validation failed: ${validationErrors}`, code: 'invalid' };
        }

        result.arc.messageStart = chat?.length || 0;
        result.arc.lastFulfilledAt = result.arc.messageStart;
        result.arc.direction = userDirection;
        // From the wizard, never from the model: validateArcPlan drops an echoed one.
        if (genre) result.arc.genre = genre;
        if (themeSeeds) result.arc.themeSeeds = themeSeeds;

        // Re-plan: the generated plan is the new road; the situation stays.
        const plannedArc = reviseArc ? mergeReplan(reviseArc, result.arc) : result.arc;
        if (isCancelled()) return { arc: null, error: 'Cancelled', code: 'cancelled' };
        // The merge has read validation's mark of an invented id; it is never stored.
        plannedArc.secrets = plannedArc.secrets.map(({ idInvented, ...secret }) => secret);

        // This run's answers, on the arc the plan check reads them from. Set
        // after the merge, which keeps the re-planned arc's own fields.
        if (reviseArc || authorAnswers.length) plannedArc.authorAnswers = authorAnswers;

        // Phase 3: narrow 4-job plan check (revealed secrets, secret/payoff/pressure leaks,
        // fulfillment bar, trigger gates).
        const replanStory = reviseArc ? { chatHistory: context.chatHistory, earlierSecrets: reviseArc.secrets } : null;
        const checkedArc = await runPlanCheck(plannedArc, analysis, replanStory, reviseArc?.title || '', callbacks, onScreenSecretIds);
        return { arc: checkedArc, error: null };

    } catch (err) {
        // An aborted call ends here too: the caller stopped it, nothing failed
        if (isCancelled()) return { arc: null, error: 'Cancelled', code: 'cancelled' };
        console.error('[Story Arc] Generation failed:', err);
        return { arc: null, error: String(err?.message ?? err), code: 'failed' };
    }
}

/**
 * The running arcs other than the one being re-planned, which the outline
 * presents in the ARC SO FAR block: listing it as a running arc too would
 * tell the model not to cover its own ground.
 * @param {object[]} existingArcs - The harvested running arcs
 * @param {object|null} reviseArc - The arc being re-planned, null for a new arc
 * @returns {object[]}
 */
function otherRunningArcsOf(existingArcs, reviseArc) {
    return existingArcs.filter(arc => arc.id !== reviseArc?.id);
}

/**
 * Player out-of-character notes since `sinceIndex` (messages matching
 * `isMarkedOutOfCharacter`: `[OOC ...]`, `(OOC ...)`, `OOC: ...`, `((...))`).
 * Fed directly into re-plan so the planner honors the player's actual steering
 * without fragile LLM ruling classification.
 * @param {object[]} chatHistory - Harvested chat messages (`{ role, content, index? }`)
 * @param {number} [sinceIndex=0]
 * @returns {string[]} Up to 8 most recent player OOC notes, trimmed
 */
export function extractPlayerOocLines(chatHistory, sinceIndex = 0) {
    const notes = [];
    const seen = new Set();
    const pushIfOoc = (msg, fallbackIndex = null) => {
        if (!msg || isRejectedMessage(msg)) return;
        const isUser = msg.role === 'user' || msg.isUser || msg.is_user;
        if (!isUser) return;
        const idx = typeof msg.index === 'number' ? msg.index : fallbackIndex;
        if (typeof idx === 'number' && idx < sinceIndex) return;
        const text = String(msg.content ?? msg.text ?? msg.mes ?? '').trim();
        if (!text || !isMarkedOutOfCharacter(text)) return;
        const clipped = text.length > 500 ? `${text.slice(0, 500)}…` : text;
        const key = `${idx ?? ''}:${clipped}`;
        if (seen.has(key)) return;
        seen.add(key);
        notes.push(clipped);
    };

    // Scan live chat from sinceIndex when available (covers acts/sagas longer than 50 messages),
    // then also inspect harvested chatHistory (supports unit tests passing synthetic histories).
    if (Array.isArray(chat) && chat.length > 0 && (!Array.isArray(chatHistory) || chatHistory.some(m => typeof m?.index === 'number'))) {
        for (let index = Math.max(0, sinceIndex); index < chat.length; index++) {
            pushIfOoc(chat[index], index);
        }
    }
    if (Array.isArray(chatHistory)) {
        for (const msg of chatHistory) pushIfOoc(msg);
    }
    return notes.slice(-8);
}

/**
 * Phase 1: Analyze story state
 * @param {object|null} reviseArc - Arc marked [BEING RE-PLANNED] in the existing-arcs list,
 *   with its rulings (as the wizard passes them) listed under it
 * @param {string} genre - The arc's genre, '' for none
 */
async function runPhase1(context, reviseArc, genre, callbacks) {
    const { text: template, fromEdit } = await loadTemplate('analyze-context.txt');
    const analysisVariables = {
        CHARACTER_DESCRIPTION: formatCharacter(context.character),
        PERSONA: formatPersona(context.persona),
        LOREBOOK_CONSTANTS: formatEntries(context.lorebook.constants),
        LOREBOOK_HISTORY: formatEntries(context.lorebook.arcSummaries),
        LOREBOOK_RECENT: formatEntries(context.lorebook.recent),
        CHAT_HISTORY: formatChat(context.chatHistory),
        EXISTING_ARCS: formatExistingArcs(context.existingArcs, reviseArc?.id, reviseArc?.rulings),
        GENRE_BLOCK: formatGenreBlock(genre, 'analysis'),
    };
    const prompt = fillTemplate(template, analysisVariables);

    const analysis = await callLlm(prompt, { ...callbacks, template: 'analyze-context.txt', fromEdit, purpose: planningPurpose(Boolean(reviseArc), reviseArc?.title) });
    return analysis;
}

/**
 * What a planning call is for, as the last sent prompt shows it: "planning
 * an arc", or "re-planning <title>" for the arc being re-planned ("re-planning
 * an arc" when it has no title).
 * @param {boolean} isReplan - Whether the call plans a re-plan
 * @param {string|undefined} replanTitle - The re-planned arc's title
 * @returns {string}
 */
function planningPurpose(isReplan, replanTitle) {
    if (!isReplan) return 'planning an arc';
    return replanTitle ? `re-planning ${replanTitle}` : 're-planning an arc';
}

/**
 * The wizard's first half: Phase 1, then the question call. The analysis is
 * handed back so generateArc can plan from it (options.analysis) without
 * running Phase 1 again; given an analysis, prepareArc skips Phase 1 too
 * (Phase 1 reads only the context, the genre and the re-planned arc's
 * rulings). A failed Phase 1 throws, as in generateArc; a failed question
 * call only means no questions (askAuthorQuestions).
 * @param {import('../context/harvester.js').HarvestedContext} context
 * @param {string} userDirection
 * @param {GenerationCallbacks} [callbacks]
 * @param {GenerationOptions} [options] - tier, reviseArc, genre, themeSeeds,
 *   analysis, and authorAnswers: the answers already given, not to be asked
 *   again (default: the re-planned arc's own)
 * @returns {Promise<{ analysis: string|null, questions: { question: string, suggestions: string[] }[], cancelled?: boolean }>}
 */
export async function prepareArc(context, userDirection, callbacks = {}, options = {}) {
    const { onProgress = () => {}, isCancelled = () => false } = callbacks;
    const { tier = 'episode', reviseArc = null } = options;
    const genre = (options.genre || '').trim();
    const themeSeeds = (options.themeSeeds || '').trim();

    let analysis = options.analysis;
    if (typeof analysis !== 'string') {
        onProgress('phase1', 'Analyzing story context...');
        analysis = await runPhase1(context, reviseArc, genre, callbacks);
        if (isCancelled()) return { analysis: null, questions: [], cancelled: true };
    }

    const answered = answeredAuthorAnswers(options.authorAnswers ?? reviseArc?.authorAnswers);
    const questionInput = { analysis, userDirection, existingArcs: context.existingArcs, tier, reviseArc, genre, themeSeeds, answered };
    const questions = await askAuthorQuestions(questionInput, callbacks);
    if (isCancelled()) return { analysis: null, questions: [], cancelled: true };
    return { analysis, questions };
}

/** Most questions the wizard shows, and most suggested answers per question. */
const MAX_AUTHOR_QUESTIONS = 5;
const MAX_QUESTION_SUGGESTIONS = 4;

/**
 * The question call: before planning, ask the author what the direction
 * leaves open about their intent (how pressure works, how dark the arc is,
 * whether allies can resolve a dilemma, the inner conflict, hard lines). A
 * one-paragraph direction left the planner to its overt defaults: a plan for
 * nuanced themes came out blunt, with contracts, orders and chaperones, and
 * the intent that mattered only came out in a later conversation. A failed
 * or unreadable call, like zero questions, means planning goes straight on.
 * @param {{ analysis: string, userDirection: string, existingArcs: object[], tier: string, reviseArc: object|null, genre: string, themeSeeds: string }} input
 * @param {GenerationCallbacks} [callbacks]
 * @returns {Promise<{ question: string, suggestions: string[] }[]>}
 */
async function askAuthorQuestions(input, callbacks = {}) {
    const { onProgress = () => {} } = callbacks;
    onProgress('questions', 'Looking for what the direction leaves open...');
    try {
        const { text: template, fromEdit } = await loadTemplate('ask-questions.txt');
        const prompt = fillTemplate(template, buildAskQuestionsVariables(input));
        const response = await callLlm(prompt, { ...callbacks, template: 'ask-questions.txt', fromEdit, purpose: planningPurpose(Boolean(input.reviseArc), input.reviseArc?.title) });
        const questions = parseAuthorQuestions(response);
        console.log(`[Story Arc] Question call asked ${questions.length} question(s)`);
        return questions;
    } catch (err) {
        // Stopped by the caller: no failure to plan around
        if (callbacks.signal?.aborted) throw err;
        console.warn('[Story Arc] Question call failed; planning without questions:', err);
        onProgress('retry', `Questions failed (${err.message}) — planning without them`);
        return [];
    }
}

/**
 * Template variables for ask-questions.txt: the direction, the tier, genre
 * and themes, the Phase 1 analysis, the other running arcs by title only
 * (their premises sit behind the Arc Manager's spoiler switch, and the
 * player reads what this call writes) and the answers already given, which
 * are not to be asked again. A re-plan also gets what the player has seen
 * of the arc so far (buildSeenArcSoFar). The analysis stays: Phase 1 reads
 * no secret, trigger or clue of any arc, only titles, premises and rulings.
 * @param {{ analysis: string, userDirection: string, existingArcs: object[], tier: string, reviseArc: object|null, genre: string, themeSeeds: string, answered?: object[] }} input
 * @returns {Record<string, string>}
 */
export function buildAskQuestionsVariables(input) {
    const row = TIER_TABLE[normalizeTier(input.tier)];
    const [minLength, maxLength] = row.lengthBand;
    const otherRunningArcs = otherRunningArcsOf(input.existingArcs, input.reviseArc);
    const answered = answeredAuthorAnswers(input.answered ?? input.reviseArc?.authorAnswers);
    const arcTitles = otherRunningArcs.map(arc => `- "${arc.title}"`);
    return {
        USER_DIRECTION: input.userDirection || '(No direction given)',
        TIER: `${row.label} (roughly ${minLength}-${maxLength} messages of play)`,
        GENRE: input.genre || '(none)',
        THEMES: input.themeSeeds || '(none)',
        PHASE1_ANALYSIS: input.analysis,
        EXISTING_ARCS: arcTitles.join('\n') || '(No existing arcs)',
        ARC_SO_FAR: buildSeenArcSoFar(input.reviseArc),
        ANSWERED: answered.length ? formatAnswerPairs(answered) : '(none)',
    };
}

/**
 * The re-planned arc as the player has seen it, for the question call: the
 * player reads what that call writes, so it gets no plan text the story has
 * not shown. That is the premise, the fulfillments of completed beats, the
 * planted clues and the disclosed secrets; never an unrevealed secret, an
 * unfired trigger, an unplanted clue, an open pressure or the escalation.
 * @param {object|null} arc - The arc being re-planned, null when planning new
 * @returns {string} Prompt block, '' when planning new
 */
export function buildSeenArcSoFar(arc) {
    if (!arc) return '';

    const listOrNone = (texts) => (texts.length ? texts.map(text => `- ${text}`).join('\n') : '(none)');
    // The scene beats of an episode that grew into an act happened first.
    const happened = beatHistory(arc)
        .filter(beat => beat.status === 'completed')
        .map(beat => beat.intention);
    const plantedClues = (arc.foreshadowing ?? []).filter(foreshadowing => foreshadowing.planted).map(foreshadowing => foreshadowing.clue);
    const disclosedSecrets = (arc.secrets ?? []).filter(secret => secret.disclosed).map(secret => secret.content);

    return `== ARC SO FAR (what the author has seen in play) ==
Premise: ${arc.premise}

Already happened:
${listOrNone(happened)}

Clues already planted:
${listOrNone(plantedClues)}

Secrets already out in the story:
${listOrNone(disclosedSecrets)}

`;
}

/**
 * The question call's answer as the wizard's questions: at most five, each
 * with a non-blank question and at most four non-blank suggested answers,
 * all trimmed. No JSON, no list, or items of the wrong shape give fewer
 * questions or none, never an error.
 * @param {string} response - The model's raw answer
 * @returns {{ question: string, suggestions: string[] }[]}
 */
export function parseAuthorQuestions(response) {
    const parsed = parseLlmJson(response);
    if (!parsed || !Array.isArray(parsed.questions)) {
        console.warn('[Story Arc] Question call answered no question list; planning without questions');
        return [];
    }
    const questions = [];
    for (const item of parsed.questions) {
        const question = typeof item?.question === 'string' ? item.question.trim() : '';
        if (!question) continue;
        const suggestions = (Array.isArray(item.suggestions) ? item.suggestions : [])
            .filter(suggestion => typeof suggestion === 'string')
            .map(suggestion => suggestion.trim())
            .filter(Boolean)
            .slice(0, MAX_QUESTION_SUGGESTIONS);
        questions.push({ question, suggestions });
    }
    return questions.slice(0, MAX_AUTHOR_QUESTIONS);
}

/**
 * The author's answers that say something: question and answer trimmed,
 * the blank ones dropped. What generateArc stamps on the arc.
 * @param {unknown} authorAnswers
 * @returns {{ question: string, answer: string }[]}
 */
export function answeredAuthorAnswers(authorAnswers) {
    if (!Array.isArray(authorAnswers)) return [];
    return authorAnswers
        .map(pair => ({ question: String(pair?.question ?? '').trim(), answer: String(pair?.answer ?? '').trim() }))
        .filter(pair => pair.question && pair.answer);
}

/**
 * The author's answers as prompt lines, a Q line and an A line per pair.
 * The question call and the outline print them the same way.
 * @param {{ question: string, answer: string }[]} authorAnswers
 * @returns {string}
 */
function formatAnswerPairs(authorAnswers) {
    return authorAnswers.map(pair => `Q: ${pair.question}\nA: ${pair.answer}`).join('\n');
}

// Prompt template loading and placeholder substitution.
const PROMPTS_BASE_URL = new URL('../../prompts/', import.meta.url).href;

const templateCache = new Map();

const VALID_TEMPLATES = new Set([
    'analyze-context.txt',
    'ask-questions.txt',
    'generate-arc.txt',
    'check-plan.txt',
    'watch-reply.txt',
    'update-memory.txt',
]);

/**
 * Load a prompt template: the player's saved edit when there is one
 * (prompt-edits.js), otherwise the built-in text. The edit is read on
 * every call, so a save or a reset takes effect on the next one.
 * `fromEdit` travels with this one load: the caller hands it to callLlm,
 * which records it at the send (usedEdit), so two overlapping calls of one
 * template each record where their own text came from.
 * @param {string} filename - Template filename (must be in VALID_TEMPLATES)
 * @returns {Promise<{text: string, fromEdit: boolean}>}
 */
export async function loadTemplate(filename) {
    if (!VALID_TEMPLATES.has(filename)) {
        throw new Error(`[Story Arc] Invalid template: ${filename}`);
    }

    const promptEdit = readPromptEdit(filename);
    if (promptEdit) {
        return { text: promptEdit.text, fromEdit: true };
    }
    const builtInText = await loadBuiltInTemplate(filename);
    return { text: builtInText, fromEdit: false };
}

/**
 * Load the built-in text of a prompt template, as shipped in prompts/.
 * The cache holds only built-in texts.
 * @param {string} filename - Template filename (must be in VALID_TEMPLATES)
 * @returns {Promise<string>}
 */
export async function loadBuiltInTemplate(filename) {
    if (!VALID_TEMPLATES.has(filename)) {
        throw new Error(`[Story Arc] Invalid template: ${filename}`);
    }

    if (templateCache.has(filename)) {
        const cachedTemplate = templateCache.get(filename);
        return cachedTemplate;
    }

    const url = `${PROMPTS_BASE_URL}${filename}`;
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`[Story Arc] Failed to load template ${filename}: ${response.status}`);
    }

    const text = await response.text();
    templateCache.set(filename, text);
    return text;
}

/**
 * Fill placeholders in a template string.
 * Placeholders use {{VARIABLE_NAME}} syntax, the name in word characters
 * (letters, digits, underscore). A value is inserted as it is:
 * chat text is a value too, and a `$'` or `$&` in it must not act as a
 * replacement pattern (which would copy the rest of the template into it).
 * The template is filled in one pass, so a placeholder inside an inserted
 * value stays as it is: a fact or a message that quotes `{{MESSAGES}}`
 * must not pull the new messages into the facts. A placeholder without a
 * variable is left in place.
 * @param {string} template - Template with placeholders
 * @param {Record<string, string>} variables - Key-value pairs to substitute
 * @returns {string}
 */
export function fillTemplate(template, variables) {
    return template.replace(/\{\{(\w+)\}\}/g, (placeholder, key) => {
        if (!Object.hasOwn(variables, key)) return placeholder;
        return variables[key] || '';
    });
}

/**
 * Clear the template cache (useful if templates are edited at runtime)
 */
export function clearTemplateCache() {
    templateCache.clear();
}

function formatCharacter(char) {
    if (!char) return '(No character data available)';
    return `Name: ${char.name}\nDescription: ${char.description}\nPersonality: ${char.personality}\nScenario: ${char.scenario}`;
}

function formatPersona(persona) {
    if (!persona.name && !persona.description) return '(No persona data)';
    return `Name: ${persona.name}\nDescription: ${persona.description}`;
}

function formatEntries(entries) {
    if (!entries.length) return '(None)';
    const formattedEntries = entries.map(entry => {
        const label = entry.comment || '(unnamed)';
        const keywords = Array.isArray(entry.key) ? entry.key.join(', ') : '';
        const keywordNote = keywords ? ` (keywords: ${keywords})` : '';
        return `[${label}]${keywordNote}\n${entry.content}`;
    });
    return formattedEntries.join('\n\n---\n\n');
}

function formatChat(messages) {
    if (!messages.length) return '(No chat history)';
    const transcript = messages.map(message => `${message.name}: ${message.content}`).join('\n\n');
    return transcript;
}

/**
 * One line per running arc for the prompt templates. The arc being
 * re-planned is followed by the player's rulings against it, under
 * "Overruled by the player:", so the analysis does not report an overruled
 * premise as established fact (analyze-context.txt).
 * @param {object[]} arcs - Active arcs
 * @param {string} [reviseArcId] - Arc to mark [BEING RE-PLANNED] (analyze-context.txt explains the mark)
 * @param {object[]} [reviseRulings] - The re-planned arc's rulings, as the wizard passes them
 * @returns {string}
 */
export function formatExistingArcs(arcs, reviseArcId, reviseRulings = []) {
    if (!arcs || !arcs.length) return '(No existing arcs)';
    const arcLines = arcs.map(arc => {
        const mark = arc.id === reviseArcId ? ' [BEING RE-PLANNED]' : '';
        const focus = arc.focus.toUpperCase();
        const arcLine = `[${focus}]${mark} "${arc.title}" — ${arc.premise}`;
        if (arc.id !== reviseArcId || !reviseRulings?.length) return arcLine;
        return `${arcLine}\nOverruled by the player:\n${formatRulings(reviseRulings)}`;
    });
    return arcLines.join('\n');
}

/**
 * The player's rulings as prompt lines, in message order: each quote in the
 * player's words, with the option it picked when it is a bare pick. The
 * three calls of a re-plan print them the same way (ADR-0003).
 * @param {object[]} rulings - Rulings of the arc being re-planned
 * @returns {string}
 */
function formatRulings(rulings) {
    const inMessageOrder = [...rulings].sort((first, second) => first.at - second.at);
    const rulingLines = inMessageOrder.map(ruling => {
        const picked = ruling.chose ? ` (the option picked: "${ruling.chose}")` : '';
        return `- "${ruling.text}"${picked}`;
    });
    return rulingLines.join('\n');
}

/**
 * Render the arc's genre as a prompt section. The analysis reads the story
 * through it; the outline treats it as outranking the analysis and the
 * recorded material, which is where a light story drifted into the register
 * of its procedural summaries (ADR-0004). Empty genre, empty string, so the
 * template keeps no dangling header.
 * @param {string} genre - The arc's genre, '' for none
 * @param {'analysis'|'outline'} phase
 * @returns {string}
 */
export function formatGenreBlock(genre, phase) {
    if (!genre) return '';

    if (phase === 'analysis') {
        return `== GENRE OF THE ARC TO BE PLANNED ==
The author has set this genre for the arc that will be planned from your analysis:

${genre}

Read the story through this lens. Weigh each thread by how well it can serve this genre, and say so. Summaries, lorebook entries and recent chat can lean toward a register this genre does not want -- procedural, investigative or bleak material in a light or heroic story, for example. When they do, report it as an imbalance in the recorded material, not as the story's true direction.

`;
    }

    return `== GENRE (binding) ==
The author has set this arc's genre. It outranks the story analysis and the recorded material: where they lean another way, follow the genre.

${genre}

The genre sets the arc's register: the arc reads as this genre. It does not mean every item carries the genre's signature. Most pressures, secrets, triggers and clues serve the plot, the characters and the stakes in the genre's voice; the genre's signature moments come from a few of them. Never build the arc on one device (one kind of incident, gag, mishap or set piece) repeated across secrets, pressures, triggers and clues: used once, a device lands; used everywhere, it turns the arc into a single joke.

`;
}

/**
 * Render the player's themes as a prompt section for the outline (Phase 2)
 * only. They colour the arc and seed its `themes` field; the obligations
 * come from the direction and the premise, so a theme never becomes a world
 * fact or the reason for a pressure, secret or trigger (ADR-0004, amendment on the
 * themes). Empty, empty string, so the template keeps no dangling header.
 * @param {string} themeSeeds - The player's themes, '' for none
 * @returns {string}
 */
export function formatThemesBlock(themeSeeds) {
    if (!themeSeeds) return '';

    return `== THEMES (colour, not obligations) ==
These are the author's themes for this arc:

${themeSeeds}

They colour the arc: draw on them where the direction and the premise leave room. None of them is an obligation: none has to appear in the pressures, secrets, triggers or world facts. What the arc must deliver comes from the direction and the premise. A theme is never a world fact, and never the reason for a pressure, secret or trigger. The one place the themes seed is the arc's "themes" field: build its thematic statements from them, where the story supports them.

`;
}

/**
 * Render the author's answers from the wizard's Questions step as a prompt
 * section for the outline (Phase 2), right after the creative direction.
 * They are the author's own words about the arc and bind like the
 * direction: the intent that mattered (pressure through deniable hints,
 * nobody rescues) once only came out after planning. Empty, empty string,
 * so the template keeps no dangling header.
 * @param {{ question: string, answer: string }[]} authorAnswers - Answered pairs only
 * @returns {string}
 */
export function formatAuthorAnswersBlock(authorAnswers) {
    if (!authorAnswers?.length) return '';

    return `== AUTHOR'S ANSWERS (binding, like the direction) ==
${formatAnswerPairs(authorAnswers)}

These are the author's own words about this arc, and they bind like the direction: where an answer and the genre, the themes, your own preference or any default in these guidelines disagree, the answer wins.

`;
}

/**
 * Render the story's cast for the outline prompt (Phase 2): named characters
 * with aliases and established details (age, role, relation), so the planner
 * spells existing characters consistently and avoids contradicting their
 * established details or reusing their names.
 * @param {{ name: string, aliases: string[], details?: Record<string, string> }[]} cast - The harvested cast
 * @param {'outline'|'checklist'} section
 * @returns {string}
 */
export function formatCastBlock(cast, section) {
    if (!cast?.length) return '';

    if (section === 'checklist') {
        return ', spelled as the CAST block lists them; give new characters fresh names that do not duplicate cast names unless related';
    }

    const castLines = formatCastLines(cast);

    return `== CAST (characters already in the story) ==
These characters are already in the story. Each line gives the name, aliases, and established details:

${castLines.join('\n')}

Rules:
1. Name existing characters exactly as listed above everywhere in the plan (including secret holders).
2. Respect their established details (ages, roles, relations).
3. Give any new character a distinct name that does not reuse an existing cast member's first name or surname unless the plan makes them related and says so.

`;
}

/**
 * One line per cast member, its aliases in brackets, then after a dash its
 * current details, each labelled by its kind ("— age: 18; role: senior at
 * Westbrook High").
 * @param {{ name: string, aliases: string[], details?: Record<string, string> }[]} cast
 * @returns {string[]}
 */
function formatCastLines(cast) {
    return cast.map(member => {
        const aliasNote = member.aliases.length ? ` (aliases: ${member.aliases.join(', ')})` : '';
        const detailNotes = Object.entries(member.details ?? {}).map(([kind, text]) => `${kind}: ${text}`);
        const detailNote = detailNotes.length ? ` — ${detailNotes.join('; ')}` : '';
        return `- ${member.name}${aliasNote}${detailNote}`;
    });
}

/**
 * Phase 2: Generate arc outline
 * @param {{ analysis: string, userDirection: string, existingArcs: object[], tier: string, reviseArc: object|null, genre: string, themeSeeds: string, authorAnswers: object[], cast: object[], playerOocLines?: string[] }} input
 */
async function runPhase2(input, jsonEmphasis = false, callbacks = {}) {
    const { text: template, fromEdit } = await loadTemplate('generate-arc.txt');
    const directives = readActiveArcDirectives();
    if (directives.length) {
        console.log(`[Story Arc] Applying ${directives.length} directive(s) from the generation preset`);
    }

    const userDirection = input.userDirection || '(No specific direction provided — generate based on story context)';
    const otherRunningArcs = otherRunningArcsOf(input.existingArcs, input.reviseArc);
    const outlineVariables = {
        PHASE1_ANALYSIS: input.analysis,
        GENRE_BLOCK: formatGenreBlock(input.genre, 'outline'),
        AUTHOR_ANSWERS_BLOCK: formatAuthorAnswersBlock(input.authorAnswers),
        THEMES_BLOCK: formatThemesBlock(input.themeSeeds),
        CAST_BLOCK: formatCastBlock(input.cast, 'outline'),
        CAST_CHECKLIST: formatCastBlock(input.cast, 'checklist'),
        USER_DIRECTION: userDirection,
        TIER_BLOCK: buildTierBlock(input.tier),
        ARC_DIRECTIVES: formatArcDirectives(directives),
        ARC_SO_FAR: buildArcSoFar(input.reviseArc, input.tier, input.playerOocLines),
        EXISTING_ARCS: formatExistingArcs(otherRunningArcs),
    };
    let prompt = fillTemplate(template, outlineVariables);

    if (jsonEmphasis) {
        prompt += '\n\nCRITICAL: Your response must be ONLY a valid JSON object. No prose, no markdown, no explanation. Start with { and end with }.';
    }

    const outlineResponse = await callLlm(prompt, { ...callbacks, template: 'generate-arc.txt', fromEdit, purpose: planningPurpose(Boolean(input.reviseArc), input.reviseArc?.title) });
    return outlineResponse;
}

/**
 * The example the TIER block and the plan check share for a process
 * milestone: a fulfillment once the process has taken hold, and the first
 * occurrence it replaces (ADR-0006 amendment, 2026-11-12).
 */
const TAKEN_HOLD_EXAMPLE = '"She has come to count on the guild\'s favour: she plans her week around it, or turns down something she used to want for it"';
const FIRST_OCCURRENCE_EXAMPLE = '"The guild has done her a favour."';

/**
 * Tier block for the generate-arc template.
 *
 * Fills {{TIER_BLOCK}} in prompts/generate-arc.txt with the chosen tier's
 * beat count, beat wording and length band (design spec §1). One template,
 * three blocks — the numbers come from TIER_TABLE so prompt and validator
 * cannot drift apart.
 * @param {'episode'|'act'|'saga'} tier - Unknown values fall back to episode
 * @returns {string} Prompt text ending in a newline
 */
export function buildTierBlock(tier) {
    const row = TIER_TABLE[normalizeTier(tier)];
    const [minBeats, maxBeats] = row.beatCount;
    const [minLength, maxLength] = row.lengthBand;
    const lines = [`== TIER: ${row.label.toUpperCase()} ==`];

    if (row.beatKind === 'scene beat') {
        lines.push(
            `This arc is an EPISODE: one playable, resolvable unit of the story, such as a single mission or a single night — roughly ${minLength}-${maxLength} messages of play.`,
            `- Write ${minBeats}-${maxBeats} ordered SCENE BEATS. One is active at a time; the rest stay hidden from the narrating AI until reached.`,
            '- The arc is one plot thread: its scene beats are the steps of that thread, and a second, independent thread belongs in a second arc.',
            '- unlockAfter is allowed and welcome for real narrative prerequisites.',
            `- Set estimatedLength between ${minLength} and ${maxLength}.`,
        );
    } else {
        let tierPhrase;
        let scale;
        if (tier === 'saga') {
            tierPhrase = 'a SAGA';
            scale = 'the overarching storyline of this whole roleplay, such as bringing down the big bad';
        } else {
            tierPhrase = 'an ACT';
            scale = 'one leg of the larger story that colours the episodes played inside it without being pursued directly';
        }
        lines.push(
            `This arc is ${tierPhrase}: ${scale} — roughly ${minLength}-${maxLength} messages of play.`,
            `- Write at least ${minBeats} MILESTONES instead of scene beats, as many as the story's steps need and usually no more than ${maxBeats}, each one a stage that lasts many scenes, never a single scene. List them in the order the story should reach them. The arc is ONE plot thread, and its milestones are the steps of that thread.`,
            '- The narrating AI sees only the current milestone\'s pressure: the first one not yet fulfilled. So the first milestone is what presses from the first message on, and each later one presses only once the story has reached the one before it. A later milestone the story fulfils first still counts, and the earlier ones are then skipped as obsolete.',
            '- Order them so each one sets up the next: benefits before they can be taken away, a reveal after its clues.',
            '- One plot thread per arc: a second, independent thread belongs in a second arc, not in this arc\'s milestones.',
            '- A milestone\'s pressure is a standing force in the world that can persist for dozens of scenes without resolving.',
            '- A milestone\'s intention (fulfillment) names ONE concrete on-screen moment meeting the milestone\'s full necessary bar; any scene may show it. Never a tally of many scenes, never a chain of separate events, and never a weak `or`-list where a minor text or casual apology satisfies a major turning point. Match `flexibility` to what is non-negotiable.',
            `- A milestone that is a process the story lives through over many scenes (a honeymoon, a slow slide, trust growing, a habit taking hold) is fulfilled at the moment that shows the process has taken hold, never at its first occurrence: the first scene in which its pressure plays must not already fulfil it, and words alone never do: name what a character does that shows it. ${TAKEN_HOLD_EXAMPLE}, not ${FIRST_OCCURRENCE_EXAMPLE} A milestone that is a one-off event (a death, a betrayal, a first meeting) is fulfilled by the event itself.`,
            '- Leave unlockAfter empty ([]) on every milestone. Their order is their only prerequisite.',
            '- revealPhase on a secret means which stretch of the whole arc it belongs to (its opening, its middle, its final quarter), not a scene.',
            `- Set estimatedLength between ${minLength} and ${maxLength}.`,
        );
    }

    // The generator passes the chosen tier to validation directly; the echo
    // in the JSON is the fallback for a build that does not.
    lines.push(`- Include "tier": "${row.label.toLowerCase()}" as a top-level field of the JSON.`);

    const tierBlock = lines.join('\n') + '\n';
    return tierBlock;
}

/**
 * Render the directives read from the generation preset as a prompt section.
 * Returns an empty string when nothing is enabled, so the template keeps no
 * dangling header.
 * @param {string[]} directives - Directive texts
 * @returns {string}
 */
export function formatArcDirectives(directives) {
    if (!directives?.length) return '';

    const lines = directives.map(directive => `- ${directive}`).join('\n');
    return `== STANDING CONSTRAINTS ==\nThese apply to every arc planned for this story. Honor them alongside the creative direction above.\n\n${lines}\n`;
}

/**
 * "Arc so far" block for re-planning.
 *
 * Fills {{ARC_SO_FAR}} in prompts/generate-arc.txt when an active arc is
 * being re-planned: the current premise with the instruction to write a
 * premise for the arc as it stands now (the proposal the player reviews in
 * step 3, ADR-0003), the player's rulings as binding when the arc has any,
 * the revealed secrets as established, the secrets not yet revealed for the
 * model to keep, rewrite or drop (ADR-0003), each with its holders, the
 * planted clues pointing at it and the fired triggers linked to it, which
 * it must go on explaining (a secret it drops anyway comes back in
 * mergeReplan; only the plan check removes it as foreign), escalation, the
 * world facts in their order (a
 * re-plan's list replaces them, and an act or saga prints only the first
 * three, so the model keeps the ones still true and their rank), the scene
 * beats of an episode that grew into this act or saga (`episodeBeats`) in a
 * block of their own outside the milestone count, every fulfilled beat's
 * fulfillment text marked "already happened" (design spec §3) and, when
 * there are any, the skipped milestones' as "passed over". The count rule
 * and the scene block follow the tier the arc is re-planned to, not the
 * stored one: an episode growing into an act gets the milestone rule, and
 * its played scenes go in the scene block, as the merge will store them.
 * @param {object|null} arc - The arc being re-planned, null when planning new
 * @param {string} [tier] - The tier it is re-planned to; the stored tier when omitted
 * @returns {string} Prompt block, '' when planning new so that path stays byte-identical
 */
export function buildArcSoFar(arc, tier, playerOocLines = []) {
    if (!arc) return '';
    const targetTier = normalizeTier(tier || arcTier(arc));
    const targetTierRow = TIER_TABLE[targetTier];
    // An episode growing into an act or saga: mergeReplan moves its closed
    // scene beats to episodeBeats, outside the milestone count (episodes
    // have no skipped status, so they are the completed ones).
    const isGrowingFromEpisode = growsFromEpisode(arc, targetTier);
    const playedScenes = isGrowingFromEpisode ? arc.beats : (arc.episodeBeats || []);
    const ownBeats = isGrowingFromEpisode ? [] : arc.beats;

    const revealedSecrets = arc.secrets.filter(secret => secret.disclosed);
    const revealed = revealedSecrets.length
        ? revealedSecrets.map(secret => `- ${secret.content}`).join('\n')
        : '(none)';
    const unrevealedSecrets = arc.secrets.filter(secret => !secret.disclosed);
    const unrevealed = unrevealedSecrets.length
        ? unrevealedSecrets.map(secret => formatUnrevealedSecret(arc, secret)).join('\n')
        : '(none)';
    const worldFactsSoFar = arcWorldFacts(arc).length
        ? arcWorldFacts(arc).map(fact => `- ${fact}`).join('\n')
        : '(none)';
    const episodeScenes = playedScenes.filter(beat => beat.status === 'completed');
    const episodeScenesBlock = episodeScenes.length
        ? `Scenes played while it was an episode (they happened, but they are not milestones: they do not count toward the TIER block's count; do not plan them again):\n${episodeScenes.map(beat => `- ${beat.intention}`).join('\n')}\n\n`
        : '';
    const fulfilled = ownBeats.filter(beat => beat.status === 'completed');
    const nothingFulfilledYet = episodeScenes.length
        ? '(no milestone yet)'
        : '(nothing yet — the arc is being re-planned from its start)';
    const happened = fulfilled.length
        ? fulfilled.map(beat => `- ${beat.intention}`).join('\n')
        : nothingFulfilledYet;
    const skipped = ownBeats.filter(beat => beat.status === 'skipped');
    const passedOverBlock = skipped.length
        ? `Passed over (the story moved past them; do not plan them again):\n${skipped.map(beat => `- ${beat.intention}`).join('\n')}\n\n`
        : '';

    const countInstruction = targetTierRow.beatKind === 'milestone'
        ? ' On a re-plan the TIER block\'s count covers the whole arc: your milestones and the milestones below under Already happened and Passed over count together toward its minimum and its usual ceiling. Write only the steps that remain, and always at least one, even when that leaves fewer new milestones than the minimum.'
        : ' On a re-plan the TIER block\'s count covers the whole arc: your scene beats and the scene beats below under Already happened count together toward its range. Write only the scenes that remain, and always at least one, even when that leaves fewer new scene beats than the range asks for.';

    const rulings = arc.rulings || [];
    const hasPlayerNotes = rulings.length > 0 || playerOocLines.length > 0;
    const premiseInstruction = hasPlayerNotes
        ? 'Write a premise for the arc as it stands now that follows the player\'s notes and rulings below, keeping what the current premise says that is still true.'
        : 'Write a premise for the arc as it stands now, keeping what the current premise says that is still true.';
    const rulingsBlock = rulings.length
        ? `The player's rulings (binding: they override the premise and the earlier plan):\n${formatRulings(rulings)}\n\n`
        : '';
    const oocBlock = playerOocLines.length
        ? `The player's recent out-of-character notes (honor any direction or corrections here):\n${playerOocLines.map(line => `- ${line}`).join('\n')}\n\n`
        : '';

    return `== ARC SO FAR ==
You are RE-PLANNING an arc that is already running, not inventing a new one. The story has moved on from what its remaining beats assumed; plan the rest of it from where the story is now. The revealed secrets and what has already happened below are established and stay true. ${premiseInstruction} Your "secrets" output holds the secrets not yet revealed that you keep or rewrite, and any new ones; a secret you leave out is dropped. Never put a revealed secret in it. Do not repeat anything marked as already happened; your beats are what comes NEXT.${countInstruction} The current premise and escalation are continuity, not a template: keep their facts, drop any staging or fixation in them that the story no longer carries, and write the new pressures fresh under the rules below rather than copying the old wording.

Current premise: ${arc.premise}

${rulingsBlock}${oocBlock}Secrets already revealed (established, do not restate):
${revealed}

Secrets not yet revealed (re-plan them freely: keep, rewrite or drop each, keeping its id when you keep or rewrite it; a secret with planted clues or fired triggers listed under it must be kept or rewritten so it still explains them; write a new clue only for a secret that has no planted clue yet, and never reword a planted one):
${unrevealed}

Escalation so far: ${arc.escalation || '(none recorded)'}

World facts so far (keep in your "worldFacts" each one that is still true in the story; reword or drop one the story has overtaken):
${worldFactsSoFar}

${episodeScenesBlock}Already happened (fulfilled beats — do not plan these again):
${happened}

${passedOverBlock}`;
}

/**
 * One secret not yet revealed, for the arc-so-far block: its id, which the
 * model keeps when it keeps or rewrites the secret, its content, and under
 * it its holders, the planted clues pointing at it and the fired triggers
 * linked to it: what of the secret has already entered the story.
 * @param {object} arc
 * @param {object} secret
 * @returns {string}
 */
function formatUnrevealedSecret(arc, secret) {
    const lines = [`- [${secret.id}] ${secret.content}`];
    if (secret.holders?.length) lines.push(`  Known to: ${secret.holders.join(', ')}`);
    for (const foreshadowing of plantedCluesOfSecret(arc, secret.id)) {
        lines.push(`  Planted clue: ${foreshadowing.clue}`);
    }
    const firedTriggers = arc.triggers.filter(trigger => trigger.fired && trigger.secret === secret.id);
    for (const trigger of firedTriggers) {
        lines.push(`  Fired trigger: IF ${trigger.condition} → ${trigger.action}`);
    }
    return lines.join('\n');
}

/**
 * Phase 3: check the plan for give-aways before anyone plays it.
 *
 * The generator's rules alone slipped: a re-plan wrote a trigger that stated
 * a climax secret and a payoff clause the narrator would play out at once
 * (Paragon chat, 2026-10-30). Fixing that by hand means the player reads the
 * secrets, so a second, narrow call does it: rewrite every trigger action or
 * pressure that gives a hidden secret away, mark the secrets the story has
 * already revealed (re-plan only, judged by the wording the re-planned arc's
 * secrets had before the re-plan), and tie triggers to the secret they touch.
 * The same call rewrites a fulfillment that is a tally of many scenes or a
 * chain of separate events into the one on-screen moment at which the
 * development shows: recognition judges a message or two at a time, and
 * a sum over scenes never shows in one (a tally stayed open for 439 messages
 * in the Paragon chat, 2026-11-04).
 * While the knowledge tracker is on, the same call also gets the story's
 * cast and renames a new character who got a taken name, or a cast member
 * spelled wrongly, everywhere in the plan (issue #49): the narrator reads
 * the plan on every message for a whole act, and the player never sees it
 * to fix a name.
 * A failed or unreadable check keeps the plan as generated — the user waited
 * minutes for it — except on a re-plan's secrets: without the check's
 * revealed list nothing tells which of them came out, so every earlier
 * secret is kept as stored (keepEarlierSecrets).
 * @param {object} arc - The validated (and on re-plan, merged) arc
 * @param {string} analysis - The Phase 1 analysis
 * @param {ReplanStory|null} replanStory - Re-plan only: the story and the
 *   re-planned arc's secrets as stored before the re-plan
 * @param {PlanCheckThread} thread - What the check judges the plot thread by
 * @param {{ cast: object[], replanPremise: string, replanTitle: string }} names - The
 *   harvested cast, and on a re-plan the premise and title the
 *   wizard passed in ('' otherwise)
 * @param {GenerationCallbacks} [callbacks]
 * @param {string[]} [onScreenSecretIds=[]] - Earlier secrets the knowledge ledger saw come out
 * @returns {Promise<object>} The checked arc, or the arc unchanged
 */
async function runPlanCheck(arc, analysis, replanStory, replanTitle, callbacks = {}, onScreenSecretIds = []) {
    const { onProgress = () => {} } = callbacks;
    onProgress('phase3', 'Checking the plan for give-aways...');
    const isReplan = replanStory !== null;
    const earlierSecrets = replanStory?.earlierSecrets ?? [];
    try {
        const { text: template, fromEdit } = await loadTemplate('check-plan.txt');
        const planCheckVariables = buildPlanCheckVariables(arc, analysis, replanStory);
        const prompt = fillTemplate(template, planCheckVariables);
        const purpose = planningPurpose(isReplan, replanTitle);
        const response = await callLlm(prompt, { ...callbacks, template: 'check-plan.txt', fromEdit, purpose });
        const parsed = parseLlmJson(response);
        if (!parsed) {
            console.warn('[Story Arc] Plan check answered no JSON; keeping the plan as generated');
            onProgress('retry', 'Plan check unreadable — keeping the plan as generated');
            return keepEarlierSecrets(arc, earlierSecrets);
        }
        return applyPlanCheck(arc, parsed, earlierSecrets, onScreenSecretIds);
    } catch (err) {
        // Stopped by the caller: generateArc reports the run as cancelled
        if (callbacks.signal?.aborted) throw err;
        console.warn('[Story Arc] Plan check failed; keeping the plan as generated:', err);
        onProgress('retry', `Plan check failed (${err.message}) — keeping the plan as generated`);
        return keepEarlierSecrets(arc, earlierSecrets);
    }
}

/**
 * What only a re-plan gives the plan check: the story in which a secret can
 * have come out, and the re-planned arc's secrets as they were worded while
 * it was played.
 * @typedef {object} ReplanStory
 * @property {object[]} chatHistory - The harvested chat messages
 * @property {object[]} earlierSecrets - The re-planned arc's secrets as stored before the re-plan
 */

/** Messages of the story the plan check reads to judge what has come out. */
const PLAN_CHECK_RECENT_MESSAGES = 10;

/**
 * Step 3's rule for the milestones of an act or saga: a process milestone
 * that its first occurrence would already fulfil is rewritten to the moment
 * the process has taken hold.
 */
const PROCESS_MILESTONE_RULE = 'These beats are milestones, so also find every fulfillment of a milestone that is a process the story lives through over many scenes (a honeymoon, a slow slide, trust growing, a habit taking hold) which the first scene in which its pressure plays would already meet, or which something a character only says would meet, and rewrite it as the moment that shows the process has taken hold, in what a character does: '
    + `${TAKEN_HOLD_EXAMPLE} replaces ${FIRST_OCCURRENCE_EXAMPLE} A milestone that is a one-off event (a death, a betrayal, a first meeting) keeps the event. `;

/**
 * Template variables for the 4-job check-plan.txt: revealed secrets (re-plan),
 * secret/payoff/pressure/world-fact leaks, fulfillment bar, and trigger gates.
 * @param {object} arc
 * @param {string} analysis - The Phase 1 analysis (used in STORY SO FAR on re-plan)
 * @param {ReplanStory|null} replanStory - Re-plan only
 * @returns {Record<string, string>}
 */
export function buildPlanCheckVariables(arc, analysis, replanStory = null) {
    const secretLines = arc.secrets.map(secret => {
        const state = secret.disclosed && !replanStory ? `${secret.revealPhase}, disclosed` : secret.revealPhase;
        const clueLines = plantedCluesOfSecret(arc, secret.id).map(foreshadowing => `\n  Planted clue: ${foreshadowing.clue}`);
        return `- [${secret.id}] (${state}) ${secret.content}${clueLines.join('')}`;
    });
    const triggerLines = arc.triggers
        .filter(trigger => !trigger.fired)
        .map(trigger => `- [${trigger.id}] IF ${trigger.condition} → ${trigger.action}`);
    const pressureLines = arc.beats
        .filter(beat => isBeatOpen(beat) && beat.pressure)
        .map(beat => `- [${beat.id}] ${beat.pressure}`);
    const fulfillmentLines = arc.beats
        .filter(beat => isBeatOpen(beat) && beat.intention)
        .map(beat => {
            const barNote = beat.flexibility ? ` (Required bar / flexibility: ${beat.flexibility})` : '';
            return `- [${beat.id}] ${beat.intention}${barNote}`;
        });
    const worldFactLines = arcWorldFacts(arc).map((fact, index) => `- [${index}] ${fact}`);

    let storyBlock = '';
    if (replanStory) {
        const recentMessages = replanStory.chatHistory.slice(-PLAN_CHECK_RECENT_MESSAGES);
        const earlierSecretLines = replanStory.earlierSecrets.map(secret => `- [${secret.id}] ${secret.content}`);
        storyBlock = `== STORY SO FAR ==\nAnalysis: ${analysis}\n\nMost recent messages:\n${formatChat(recentMessages)}\n\n`
            + '== SECRETS BEFORE THIS RE-PLAN ==\n'
            + 'The arc\'s secrets as they were worded while the story above was played. Step 1 judges these.\n'
            + `${earlierSecretLines.join('\n') || '(none)'}\n\n`;
    }

    return {
        PREMISE: arc.proposedPremise || arc.premise || '(none)',
        DIRECTION: arc.direction || '(none)',
        AUTHOR_ANSWERS: formatAuthorAnswers(arc.authorAnswers) || '(none)',
        STORY_BLOCK: storyBlock,
        SECRETS: secretLines.join('\n') || '(none)',
        TRIGGERS: triggerLines.join('\n') || '(none)',
        PRESSURES: pressureLines.join('\n') || '(none)',
        FULFILLMENTS: fulfillmentLines.join('\n') || '(none)',
        PROCESS_MILESTONE_RULE: TIER_TABLE[arc.tier]?.beatKind === 'milestone' ? PROCESS_MILESTONE_RULE : '',
        WORLD_FACTS: worldFactLines.join('\n') || '(none)',
    };
}

/**
 * The author's answers to the wizard's questions, one Q line and one A line
 * each. An arc planned before the questions has no list; an entry without
 * a question or an answer as text is left out.
 * @param {{ question: string, answer: string }[]|undefined} authorAnswers
 * @returns {string} The lines, or '' when there is none
 */
function formatAuthorAnswers(authorAnswers) {
    const answerLines = answeredAuthorAnswers(authorAnswers).map(pair => `- Q: ${pair.question}\n  A: ${pair.answer}`);
    return answerLines.join('\n');
}

/**
 * The planted clues that point at a secret (clueTargetsSecret).
 * @param {object} arc
 * @param {string} secretId
 * @returns {object[]} Foreshadowing entries with `planted` set
 */
export function plantedCluesOfSecret(arc, secretId) {
    return (arc.foreshadowing ?? []).filter(foreshadowing => foreshadowing.planted && clueTargetsSecret(foreshadowing, secretId));
}

/**
 * Whether a clue points at a secret, planted or not. A foreshadowing entry's
 * `target` is free text; the outline prompt asks for "secret:<id>" (or
 * "beat:<id>"), and nothing else links a clue to a secret. So a clue points
 * at the secret when its target, trimmed and without a "secret:" prefix in
 * any case, starts with the secret's id: the leading token, up to the first
 * whitespace, "(", ",", ";" or "- ", so "secret:voss_betrayal (his deal)"
 * and "secret:voss_betrayal - the deal" both point at voss_betrayal. A
 * target in prose points at nothing, unless its first word is an id.
 * @param {object} foreshadowing
 * @param {string} secretId
 * @returns {boolean}
 */
function clueTargetsSecret(foreshadowing, secretId) {
    return clueSecretId(foreshadowing) === secretId;
}

/**
 * The secret id a clue points at, read as clueTargetsSecret reads it: the
 * leading token of its target without a "secret:" prefix. A target in prose
 * gives its first word, a beat's target ("beat:<id>") a token no secret id has.
 * @param {object} foreshadowing
 * @returns {string}
 */
export function clueSecretId(foreshadowing) {
    const target = String(foreshadowing.target ?? '').trim().replace(/^secret:\s*/i, '');
    return leadingTargetId(target);
}

/**
 * The leading id of a clue target with its prefix taken off: up to the first
 * whitespace, "(", ",", ";" or "- ".
 * @param {string} target
 * @returns {string}
 */
function leadingTargetId(target) {
    return target.match(/^.*?(?=[\s(,;]|-\s|$)/)[0];
}

/**
 * Apply the 4-job plan check's answer to a copy of the arc:
 * 1. Settle revealed earlier secrets (re-plan only)
 * 2. Rewrite unfired trigger actions, open pressures, and world facts for leaks
 * 3. Rewrite open fulfillments for one-moment necessary bar
 * 4. Gate unfired triggers on secrets (`gates`, legacy `links`)
 * The arc given is not mutated.
 * @param {object} arc
 * @param {{ revealed?: string[], rewrites?: object[], gates?: object[], links?: object[] }} answer
 * @param {object[]} [earlierSecrets=[]]
 * @param {string[]} [onScreenSecretIds=[]]
 * @returns {object}
 */
export function applyPlanCheck(arc, answer, earlierSecrets = [], onScreenSecretIds = []) {
    const hasRevealedList = Array.isArray(answer.revealed);
    const rewrites = Array.isArray(answer.rewrites) ? answer.rewrites : [];
    const answeredGates = Array.isArray(answer.gates) ? answer.gates : answer.links;
    const gates = Array.isArray(answeredGates) ? answeredGates : [];

    const rewriteText = (kind, id) => {
        const rewrite = rewrites.find(candidate => candidate?.kind === kind && candidate.id === id);
        let text = String(rewrite?.text || '').trim();
        if (kind === 'trigger' && /^IF\b/.test(text) && text.includes('→')) {
            text = text.slice(text.lastIndexOf('→') + 1).trim();
        }
        return text || null;
    };

    const { secrets } = settleEarlierSecrets(arc, answer, hasRevealedList, earlierSecrets, onScreenSecretIds);
    const secretIds = new Set(secrets.map(secret => secret.id));

    const gatingSecret = (triggerId) => {
        const gate = gates.find(candidate => candidate?.trigger === triggerId);
        return secretIds.has(gate?.secret) ? gate.secret : null;
    };

    const triggers = arc.triggers.map(trigger => {
        if (trigger.fired) return trigger;
        const action = rewriteText('trigger', trigger.id) || trigger.action;
        const secret = secretIds.has(trigger.secret) ? trigger.secret : (gatingSecret(trigger.id) || trigger.secret);
        if (action === trigger.action && secret === trigger.secret) return trigger;
        return { ...trigger, action, secret };
    });

    const openBeatIds = new Set(arc.beats.filter(isBeatOpen).map(beat => beat.id));
    for (const rewrite of rewrites) {
        if (rewrite?.kind !== 'fulfillment') continue;
        if (!openBeatIds.has(rewrite.id)) {
            console.warn(`[Story Arc] Plan check rewrote the fulfillment of unknown or closed beat "${rewrite.id}"; ignored`);
        } else if (!String(rewrite.text || '').trim()) {
            console.warn(`[Story Arc] Plan check answered an empty fulfillment for beat "${rewrite.id}"; ignored`);
        }
    }

    const beats = arc.beats.map(beat => {
        if (!isBeatOpen(beat)) return beat;
        const pressure = rewriteText('pressure', beat.id) || beat.pressure;
        const intention = rewriteText('fulfillment', beat.id) || beat.intention;
        if (pressure === beat.pressure && intention === beat.intention) return beat;
        return { ...beat, pressure, intention };
    });

    const checkedArc = { ...arc, secrets, triggers, beats };
    if (Array.isArray(arc.worldFacts)) {
        checkedArc.worldFacts = applyWorldFactRewrites(arcWorldFacts(arc), rewrites);
    }
    return checkedArc;
}

/**
 * Settle which of the re-planned arc's own secrets came out, from the plan
 * check's revealed list. The list decides both ways: the user can delete or
 * regenerate the message a secret came out in, and a plan that kept the old
 * mark went on stating it (Paragon, 2026-10-31). An earlier secret counts as
 * revealed when the list names it or it is in `onScreenSecretIds`; it comes
 * back as stored, disclosed, in place of the plan's secret under its id, or
 * at the end when the plan dropped it. An earlier secret the list leaves out
 * loses its disclosed mark. The plan's new secrets stay as they are.
 * A re-plan's answer without a revealed list keeps every earlier secret as
 * stored (keepEarlierSecrets), and its revealed ids are then empty: nothing
 * tells which came out (the ledger's ones are already marked disclosed by
 * markSecretsRevealedOnScreen). A new arc's secrets stay as planned.
 * @param {object} arc - The merged arc
 * @param {{ revealed?: string[] }} answer - Parsed check output
 * @param {boolean} hasRevealedList - Whether the answer's `revealed` is a list
 * @param {object[]} earlierSecrets - The re-planned arc's secrets before the re-plan ([] for a new arc)
 * @param {string[]} onScreenSecretIds - Earlier secrets the knowledge ledger saw come out
 * @returns {{ secrets: object[], revealedIds: string[] }} The settled secrets, and the ids of the earlier ones that came out
 */
function settleEarlierSecrets(arc, answer, hasRevealedList, earlierSecrets, onScreenSecretIds) {
    if (!hasRevealedList && earlierSecrets.length) {
        return { secrets: keepEarlierSecrets(arc, earlierSecrets).secrets, revealedIds: [] };
    }

    const earlierById = new Map(earlierSecrets.map(secret => [secret.id, secret]));
    const listedIds = hasRevealedList ? answer.revealed : [];
    const revealedIds = [...earlierById.keys()].filter(id => {
        const earlier = earlierById.get(id);
        return (earlier?.disclosed && earlier?.disclosedBy === 'user')
            || listedIds.includes(id)
            || onScreenSecretIds.includes(id);
    });
    const secrets = arc.secrets.map(secret => {
        if (!hasRevealedList || !earlierById.has(secret.id)) return secret;
        if (revealedIds.includes(secret.id)) return { ...earlierById.get(secret.id), disclosed: true };
        return secret.disclosed ? { ...secret, disclosed: false } : secret;
    });
    for (const id of revealedIds) {
        if (!secrets.some(secret => secret.id === id)) secrets.push({ ...earlierById.get(id), disclosed: true });
    }
    return { secrets, revealedIds };
}

/**
 * The re-planned arc's secrets as stored, and after them the plan's new
 * ones: the add-only re-plan, for when the plan check cannot say which
 * earlier secret came out. A plan secret under an earlier id gives way to
 * the stored one. A fresh plan (no earlier secrets) is returned as it is.
 * @param {object} arc - The merged arc
 * @param {object[]} earlierSecrets - The re-planned arc's secrets before the re-plan
 * @returns {object}
 */
function keepEarlierSecrets(arc, earlierSecrets) {
    if (!earlierSecrets.length) return arc;
    console.warn('[Story Arc] Re-plan keeps every earlier secret as stored: the plan check gave no revealed list');
    const earlierIds = new Set(earlierSecrets.map(secret => secret.id));
    const newSecrets = arc.secrets.filter(secret => !earlierIds.has(secret.id));
    return { ...arc, secrets: [...earlierSecrets, ...newSecrets] };
}

/**
 * The ids of an arc's secrets that came out on screen while the knowledge
 * tracker ran: a ledger fact links to each by `{ arcId, secretId }`. The
 * extraction never sets `disclosed` (only the plan check and a hand toggle
 * do), so on a re-plan a secret counts as revealed when it is disclosed or
 * listed here.
 * @param {object} arc
 * @param {object} ledger - The chat's knowledge ledger
 * @returns {string[]}
 */
export function secretIdsRevealedOnScreen(arc, ledger) {
    const linkedSecretIds = new Set((ledger?.facts ?? [])
        .filter(fact => fact.secret?.arcId === arc.id)
        .map(fact => fact.secret.secretId));
    return arc.secrets.filter(secret => linkedSecretIds.has(secret.id)).map(secret => secret.id);
}

/**
 * A copy of the arc whose secrets named in `onScreenSecretIds` are marked
 * disclosed, so the arc-so-far block lists them as established, the merge
 * keeps them and the plan check never rewrites them. The arc given is not
 * mutated.
 * @param {object} arc
 * @param {string[]} onScreenSecretIds - From secretIdsRevealedOnScreen
 * @returns {object}
 */
export function markSecretsRevealedOnScreen(arc, onScreenSecretIds) {
    if (!onScreenSecretIds.length) return arc;
    const secrets = arc.secrets.map(secret =>
        onScreenSecretIds.includes(secret.id) && !secret.disclosed ? { ...secret, disclosed: true } : secret);
    return { ...arc, secrets };
}

/**
 * Apply the plan check's world-fact rewrites: a rewrite names a fact by its
 * index in the list as given to the check (`id`, a number or a numeric
 * string); a text replaces the fact, an empty text drops it — a fact that
 * only says how to narrate has no statement of fact to keep (ADR-0009).
 * An unknown index is ignored with a warning, and so is a rewrite without a
 * string text: only an explicit blank text drops a fact. Indexes refer to the
 * list before any drop, so dropping one fact never shifts another's rewrite.
 * @param {string[]} worldFacts
 * @param {object[]} rewrites - The check's rewrites, of every kind
 * @returns {string[]} A new list
 */
function applyWorldFactRewrites(worldFacts, rewrites) {
    const replacements = new Map();
    for (const rewrite of rewrites) {
        if (rewrite?.kind !== 'worldFact') continue;
        // The check sees the facts as "- [1] …" and may echo the brackets.
        const idText = String(rewrite.id ?? '').trim().replace(/^\[\s*(.*?)\s*\]$/, '$1');
        const index = Number(idText);
        if (idText === '' || !Number.isInteger(index) || index < 0 || index >= worldFacts.length) {
            console.warn(`[Story Arc] Plan check rewrote unknown world fact "${rewrite.id}"; ignored`);
            continue;
        }
        if (typeof rewrite.text !== 'string') {
            console.warn(`[Story Arc] Plan check rewrote world fact ${index} without a text; ignored`);
            continue;
        }
        replacements.set(index, rewrite.text.trim());
    }
    return worldFacts
        .map((fact, index) => (replacements.has(index) ? replacements.get(index) : fact))
        .filter(Boolean);
}

/**
 * Call the LLM with automatic retries on transient failures (502, timeout, etc.)
 *
 * Sends the prompt as a system message (large context) with a short user
 * message trigger. This produces a natural message structure that API
 * proxies handle correctly, instead of a single massive user message.
 *
 * Routes through a Connection Manager profile when one is given or set
 * (response length comes from the profile's preset); otherwise falls back
 * to a direct backend call using the current chat API. Without a
 * `profileId` the call takes the generation profile.
 *
 * The reply watcher (lib/knowledge/reply-watcher.js) and the memory batch
 * (lib/knowledge/memory-batch.js) call it too, with the tracker's profile
 * (trackerConnectionProfile).
 *
 * A call that names its `template` (the file whose filled text the prompt
 * is) leaves the prompt as the last one sent for that template
 * (readLastSentPrompt), with its `purpose` and whether its text was the
 * player's edit (`fromEdit` from loadTemplate, recorded as `usedEdit`), before
 * the first attempt.
 *
 * @param {string} prompt - The full prompt text (sent as system message)
 * @param {GenerationCallbacks & {profileId?: string|null, template?: string, fromEdit?: boolean, purpose?: string}} [callbacks] - Progress
 *   callbacks; the profile to call through, null is the current chat API; the template the
 *   prompt was filled from, whether that template's text was the player's edit, and what
 *   the call is for ("planning an arc")
 * @param {number} [maxRetries=2] - Maximum retry attempts
 * @returns {Promise<string>}
 */
export async function callLlm(prompt, callbacks = {}, maxRetries = 2) {
    const { onProgress = () => {}, onChunk = () => {}, signal, profileId = getSettings().defaultConnectionProfile, template, fromEdit = false, purpose = '' } = callbacks;
    const estimatedTokens = Math.ceil(prompt.length / 4);
    console.log(`[Story Arc] Sending prompt: ${prompt.length} chars (~${estimatedTokens} tokens)`);
    if (template) {
        lastSentPrompts.set(template, { text: prompt, sentAt: Date.now(), purpose, length: prompt.length, usedEdit: fromEdit });
    }

    const messages = [
        { role: 'system', content: prompt },
        { role: 'user', content: 'Follow the instructions above and produce the requested output now.' },
    ];

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        // Aborted during the wait before a retry: the retry is not sent
        signal?.throwIfAborted();
        try {
            const response = profileId
                ? await callViaProfile(profileId, messages, onChunk, signal)
                : await callBackendDirectly(messages, onChunk, signal);
            console.log(`[Story Arc] Received response: ${response?.length || 0} chars`);
            return response;
        } catch (err) {
            if (signal?.aborted) throw err;
            // ConnectionManagerRequestService wraps errors; the detail is in err.cause
            const detail = `${err.message} ${err.cause?.message || ''}`;
            if (isRetryableError(detail) && attempt < maxRetries) {
                const retryDelayMilliseconds = 2000 * (attempt + 1);
                console.warn(`[Story Arc] LLM call failed (attempt ${attempt + 1}/${maxRetries + 1}): ${detail}. Retrying in ${retryDelayMilliseconds}ms...`);
                onProgress('retry', `Call failed (${err.message}) — retrying, attempt ${attempt + 2}/${maxRetries + 1}...`);
                await waitBeforeRetry(retryDelayMilliseconds, signal);
                continue;
            }
            throw err;
        }
    }
}

/**
 * The last prompt sent per template, by template file name. In memory for
 * the session only: a filled planning prompt runs to tens of thousands of
 * tokens, too much for the extension settings or the chat.
 * @type {Map<string, LastSentPrompt>}
 */
const lastSentPrompts = new Map();

/**
 * @typedef {object} LastSentPrompt
 * @property {string} text - The prompt as sent, filled in
 * @property {number} sentAt - When it was sent (Date.now())
 * @property {string} purpose - What the call was for ("the update after reply #83")
 * @property {number} length - The prompt's length in characters
 * @property {boolean} usedEdit - The template was the player's edit (loadTemplate), decided at the send
 */

/**
 * The last prompt sent this session for a template, or null when none was.
 * @param {string} template - The template file name ('extract-knowledge.txt')
 * @returns {LastSentPrompt|null}
 */
export function readLastSentPrompt(template) {
    return lastSentPrompts.get(template) ?? null;
}

/**
 * The wait before callLlm's retry. An abort ends it at once with the abort
 * error, so a stopped run does not linger for the rest of the wait.
 * @param {number} milliseconds
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function waitBeforeRetry(milliseconds, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, milliseconds);
        function onAbort() {
            clearTimeout(timer);
            reject(signal.reason);
        }
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Decide whether a failed LLM call is worth retrying.
 *
 * Transient infrastructure failures (bad gateway, timeouts) and empty responses
 * are retryable — the latter happens with reasoning models that emit only
 * reasoning deltas and no content. Auth, quota and model errors are not: they
 * fail the same way every time, so retrying only wastes the user's minutes.
 *
 * @param {string} detail - Error message plus wrapped cause message
 * @returns {boolean}
 */
export function isRetryableError(detail) {
    return /502|503|504|timeout|gateway|ETIMEDOUT|empty response/i.test(detail);
}

/**
 * Call the LLM through a Connection Manager profile. Streaming is forced on
 * (non-streaming requests time out on providers that generate the whole
 * response before sending). maxTokens is left undefined so the profile
 * preset's response length applies.
 * @param {string} profileId - Connection Manager profile id
 * @param {Array<{role: string, content: string}>} messages - Chat messages
 * @param {(charsReceived: number) => void} [onChunk] - Streaming progress callback
 * @param {AbortSignal} [signal] - Aborts the request; SillyTavern's server then aborts the provider call
 * @returns {Promise<string>}
 */
async function callViaProfile(profileId, messages, onChunk = () => {}, signal = undefined) {
    const { ConnectionManagerRequestService } = await import('/scripts/extensions/shared.js');
    const streamFactory = await ConnectionManagerRequestService.sendRequest(
        profileId,
        messages,
        undefined,
        { stream: true, signal },
    );

    let text = '';
    for await (const chunk of streamFactory()) {
        // Each chunk carries the whole text so far, so it replaces rather than
        // appends (unlike callBackendDirectly, whose events carry only deltas).
        text = chunk.text;
        const charsReceived = text?.length || 0;
        onChunk(charsReceived);
    }

    if (!text) {
        throw new Error('Empty response from API');
    }
    return text;
}

/**
 * Call ST's backend directly with a minimal request body, using the API the
 * chat is currently connected to. Fallback for when no Connection Manager
 * profile is configured. generateRaw adds many extra fields
 * (include_reasoning, reasoning_effort, type, etc.) that can cause issues
 * with some API providers, hence the hand-built request.
 * @param {Array<{role: string, content: string}>} messages - Chat messages
 * @param {(charsReceived: number) => void} [onChunk] - Streaming progress callback
 * @param {AbortSignal} [signal] - Aborts the request; SillyTavern's server then aborts the provider call
 * @returns {Promise<string>}
 */
async function callBackendDirectly(messages, onChunk = () => {}, signal = undefined) {
    // Read current API settings from ST's openai module
    const { oai_settings, getChatCompletionModel, getStreamingReply } = await import('/scripts/openai.js');

    const model = getChatCompletionModel(oai_settings);
    const temperature = Number(oai_settings.temp_openai) || 0.7;
    const maxTokens = Number(oai_settings.openai_max_tokens) || 4096;

    const body = {
        messages,
        model: model,
        temperature,
        max_tokens: maxTokens,
        chat_completion_source: oai_settings.chat_completion_source,
        stream: true,
    };

    // Add custom URL if using custom/nanogpt source
    if (oai_settings.custom_url) {
        body.custom_url = oai_settings.custom_url;
    }

    const headers = getRequestHeaders();
    const requestBody = JSON.stringify(body);
    const res = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers,
        body: requestBody,
        signal,
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const errorExcerpt = errText.substring(0, 200);
        throw new Error(`Got response status ${res.status}: ${errorExcerpt}`);
    }

    // ST's EventSourceStream buffers until an event is complete, so an event
    // split across two network chunks arrives whole.
    const { default: EventSourceStream } = await import('/scripts/sse-stream.js');
    const eventStream = new EventSourceStream();
    res.body.pipeThrough(eventStream);
    // Read the way ST's own custom-request.js does: a reader loop, not
    // for await, which not every browser supports on a ReadableStream.
    const reader = eventStream.readable.getReader();

    // Each event carries only the new delta, so the deltas are appended
    // (unlike callViaProfile, whose chunks carry the whole text so far).
    // The event shape depends on the source (OpenAI choices/delta, Google
    // candidates/parts, Claude delta.text): ST's getStreamingReply reads them
    // all, as custom-request.js does. Thoughts stay out of the text.
    const streamState = { reasoning: '', images: [], signature: '', toolSignatures: {} };
    let fullText = '';
    while (true) {
        const { done, value: event } = await reader.read();
        if (done || event.data === '[DONE]') break;

        const parsed = JSON.parse(event.data);
        if (parsed.error) {
            const errorMessage = parsed.error.message || JSON.stringify(parsed.error);
            throw new Error(`API error: ${errorMessage}`);
        }
        const replyDelta = getStreamingReply(parsed, streamState, {
            chatCompletionSource: body.chat_completion_source,
            overrideShowThoughts: false,
        });
        fullText += replyDelta;
        onChunk(fullText.length);
    }

    if (!fullText) {
        throw new Error('Empty response from API');
    }

    return fullText;
}
