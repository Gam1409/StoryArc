/**
 * Replay the reply watcher's beat check on real replies of chat files,
 * through the running SillyTavern server, and print how often each beat
 * closes. For testing the watcher prompt on real cases before a change to it
 * ships (the replay gate; first run 2026-12-03, for the uptake rule).
 *
 * Usage, from the repository root:
 *   node --import ./tests/setup.js scripts/replay-watcher.mjs <cases.json> --data=<ST user data dir>
 *        [--samples=10] [--only=<part of a case name>] [--url=http://127.0.0.1:8008]
 *        [--print-prompt] [--raw]
 *
 * The cases file is a JSON list. One case:
 *   {
 *     "name": "ark-33 the false close",   // shown in the results
 *     "expect": "open",                    // what should happen, printed next to what did
 *     "chat": "/path/to/chat.jsonl",
 *     "arc": "The arc's title",
 *     "beat": "the_beat_id",               // the beat the case is about
 *     "at": 33,                            // the reply the watcher reads
 *     "planAt": 33,                        // optional: read the plan as it stood at this reply
 *     "cutAt": 50,                         // optional: use only the first N messages of the chat
 *     "extraMessages": [{ "name": "…", "is_user": true, "mes": "…" }]  // optional: appended after them
 *   }
 *
 * A case is read as the watcher read reply `at`: the messages up to it shown
 * as they were (a later /hide or summary undone), nothing after it, and the
 * plan as it stood then: a beat the chat records as closed at or after
 * `planAt` (default `at`) is open again, a clue or trigger marked at or after
 * it too, and a re-plan or reactivation the chat records after it had not
 * happened yet. `planAt` reads a later reply with an earlier plan, so that a beat
 * the chat closed at one reply is still on offer at the replies after it.
 * `extraMessages` continue a chat that has not reached a closing yet.
 * The prompt and the check of the answer are this checkout's
 * (buildWatchReplyVariables, prompts/watch-reply.txt, findUptake, arcPlannedAt).
 *
 * The model's answer varies from call to call: with the tracker's profile the
 * same prompt closed a beat in 14 of 20 calls and in none of the first 3.
 * Run at least ten samples per case before reading a result.
 *
 * The call goes to the tracker's connection profile as Story Arc sends it:
 * the profile's source, model and secret id, and the sampling of its chat
 * completion preset, not streamed. The server reads the API key itself; this
 * script never sees it. Calls the provider refuses (a rate limit) are counted
 * as errors and left out of the result. Read-only on the chats and the settings.
 */
import fs from 'node:fs';
import path from 'node:path';
import { arcPlannedAt, buildWatchReplyVariables, collectStoryTexts, findUptake, findWatchWindow } from '../lib/knowledge/reply-watcher.js';
import { fillTemplate } from '../lib/planning/generator.js';
import { parseLlmJson } from '../lib/planning/validation.js';

const args = process.argv.slice(2);
const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const [casesFile] = args.filter(arg => !arg.startsWith('--'));
const dataDir = option('data');
const serverUrl = option('url') || 'http://127.0.0.1:8008';
const samples = Number(option('samples') || 10);
const only = option('only');
if (!casesFile || !dataDir) {
    console.error('Usage: node --import ./tests/setup.js scripts/replay-watcher.mjs <cases.json> --data=<ST user data dir> [--samples=10] [--only=...] [--url=...] [--print-prompt] [--raw]');
    process.exit(1);
}

/** How many calls go out at once; more ran into the provider's rate limit. */
const CALLS_AT_ONCE = 5;
/** The chat files read so far, by path (loadChat). */
const loadedChats = new Map();
/** The server's CSRF token and cookie, fetched with the first call (callTrackerProfile). */
let serverSession = null;

const settings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
const storyArcSettings = settings.extension_settings.story_arc;
const profileId = storyArcSettings.knowledgeTracker?.connectionProfile || storyArcSettings.defaultConnectionProfile;
const profile = settings.extension_settings.connectionManager.profiles.find(candidate => candidate.id === profileId);
if (!profile) {
    console.error('The tracker has no connection profile; this script replays only through one.');
    process.exit(1);
}
const preset = JSON.parse(fs.readFileSync(path.join(dataDir, 'OpenAI Settings', `${profile.preset}.json`), 'utf8'));
const template = fs.readFileSync(new URL('../prompts/watch-reply.txt', import.meta.url), 'utf8');

const cases = JSON.parse(fs.readFileSync(casesFile, 'utf8')).filter(testCase => !only || testCase.name.includes(only));
const results = [];
for (const testCase of cases) {
    const built = buildCasePrompt(testCase);
    if (!built.offered.includes(testCase.beat)) {
        console.error(`${testCase.name}: beat ${testCase.beat} is not on offer at #${testCase.at} (the chat closed it before); set planAt.`);
        process.exit(1);
    }
    if (args.includes('--print-prompt')) {
        console.log(`\n########## ${testCase.name} ##########\n${built.prompt}`);
        continue;
    }

    const runs = await runSamples(samples, async () => {
        const answer = parseLlmJson(await callTrackerProfile(built.prompt));
        if (!answer) throw new Error('no JSON in the answer');
        return checkFulfilledClaims(answer, built.storyTexts, built.plannedAt);
    });
    const answered = runs.filter(run => run.claims);
    const claimsOfBeat = answered.flatMap(run => run.claims.filter(claim => claim.beatId === testCase.beat));
    const result = {
        name: testCase.name,
        expect: testCase.expect,
        promptChars: built.prompt.length,
        answered: answered.length,
        closed: answered.filter(run => run.claims.some(claim => claim.beatId === testCase.beat && claim.closes)).length,
        rejectedByCode: answered.filter(run => run.claims.some(claim => claim.beatId === testCase.beat && !claim.closes)).length,
        otherBeatsClosed: [...new Set(answered.flatMap(run => run.claims.filter(claim => claim.beatId !== testCase.beat && claim.closes).map(claim => claim.beatId)))],
        errors: runs.filter(run => run.error).map(run => run.error),
        firstClaims: claimsOfBeat.slice(0, 2),
    };
    results.push(result);
    console.log(JSON.stringify(result));
}

if (results.length) {
    console.log('\ncase | expect | closed of answered | rejected by code | other beats closed | errors');
    for (const result of results) {
        console.log(`${result.name} | ${result.expect} | ${result.closed}/${result.answered} | ${result.rejectedByCode} | ${result.otherBeatsClosed.join(', ') || '-'} | ${result.errors.length}`);
    }
}

/**
 * The watcher prompt for one case, and the story texts its answer is checked
 * against.
 * @param {object} testCase
 * @returns {{ prompt: string, storyTexts: { index: number, text: string }[], offered: string[], plannedAt: number }}
 */
function buildCasePrompt(testCase) {
    const { state, messages: storedMessages } = loadChat(testCase.chat);
    const arc = (state.arcs || []).find(candidate => candidate.title === testCase.arc);
    if (!arc) throw new Error(`No arc "${testCase.arc}" in ${testCase.chat}`);
    const keptMessages = storedMessages.slice(0, testCase.cutAt ?? storedMessages.length);
    const messages = [...keptMessages, ...(testCase.extraMessages || [])]
        .slice(0, testCase.at + 1)
        .map(message => ({ ...message, is_system: false }));
    if (!messages[testCase.at] || messages[testCase.at].is_user) throw new Error(`${testCase.name}: #${testCase.at} is not a narrator reply`);

    const planIndex = testCase.planAt ?? testCase.at;
    const plan = planAtMessage(arc, planIndex);
    const { coveredFrom, beatCheckFrom } = findWatchWindow(messages, testCase.at, null, true);
    const variables = buildWatchReplyVariables({
        ledger: state.knowledge || { characters: [] },
        chatMessages: messages,
        fromIndex: coveredFrom,
        beatCheckFrom,
        messageIndex: testCase.at,
        recognisableArcs: plan.recognisableArcs,
        undisclosedSecrets: plan.undisclosedSecrets,
        openClues: plan.openClues,
        openTriggers: plan.openTriggers,
        oocRequestIndex: null,
        tasks: {
            present: true,
            fulfilled: true,
            revealedSecrets: plan.undisclosedSecrets.length > 0,
            plantedClues: plan.openClues.length > 0,
            firedTriggers: plan.openTriggers.length > 0,
            rewrite: false,
        },
    });
    return {
        prompt: fillTemplate(template, variables),
        storyTexts: collectStoryTexts(messages, beatCheckFrom, testCase.at),
        offered: plan.recognisableArcs[0].active.map(beat => beat.beatId),
        plannedAt: plannedAtMessage(arc, planIndex),
    };
}

/**
 * The arc's arcPlannedAt as it stood after reply `at`. The chat file holds
 * the arc as it is now: a re-plan applied later (replannedAt) or a start
 * moved later (a reactivation, a resume) had not happened at `at`, and
 * would wrongly rule out an event of the replayed reply (the Amy test act
 * was re-planned three messages after the closing the gate replays).
 * @param {object} arc - The stored arc
 * @param {number} at
 * @returns {number}
 */
function plannedAtMessage(arc, at) {
    const startedAt = arc.messageStart <= at ? arc.messageStart : 0;
    const replannedAt = arc.replannedAt <= at ? arc.replannedAt : 0;
    return arcPlannedAt({ messageStart: startedAt, replannedAt });
}

/**
 * A chat file's Story Arc state and messages, read once.
 * @param {string} file
 * @returns {{ state: object, messages: object[] }}
 */
function loadChat(file) {
    if (!loadedChats.has(file)) {
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
        loadedChats.set(file, {
            state: JSON.parse(lines[0]).chat_metadata?.story_arc || {},
            messages: lines.slice(1).map(line => JSON.parse(line)),
        });
    }
    return loadedChats.get(file);
}

/**
 * What the watcher was offered of one arc after reply `at`: beats closed
 * before `at` stay closed and every other beat is open again (an episode
 * offers only its first open one, an act or saga every open one); clues and
 * triggers marked at or after `at` are open again. Triggers gated on a secret
 * are left out: whether one was shown depends on the phase at the time.
 * Other arcs running in the chat are not offered.
 * @param {object} arc - The stored arc
 * @param {number} at
 * @returns {{ recognisableArcs: object[], undisclosedSecrets: object[], openClues: object[], openTriggers: object[] }}
 */
function planAtMessage(arc, at) {
    const shortId = String(arc.id).slice(0, 8);
    const wasClosedBefore = beat => Number.isInteger(beat.completion?.at) && beat.completion.at < at;
    const openBeats = arc.beats.filter(beat => beat.intention && beat.status !== 'skipped' && !wasClosedBefore(beat));
    const offeredBeats = arc.tier === 'episode' ? openBeats.slice(0, 1) : openBeats;
    const wasMarkedBefore = (item, flag, atKey) => item[flag] && !(Number.isInteger(item[atKey]) && item[atKey] >= at);
    return {
        recognisableArcs: [{
            arcId: arc.id,
            shortId,
            title: arc.title,
            done: [],
            active: offeredBeats.map(beat => ({
                developmentId: `${shortId}:${beat.id}`,
                beatId: beat.id,
                intention: beat.intention,
                flexibility: String(beat.flexibility || '').trim(),
            })),
        }],
        undisclosedSecrets: (arc.secrets || []).filter(secret => !secret.disclosed && secret.content)
            .map(secret => ({ ref: `${shortId}:${secret.id}`, arcId: arc.id, secretId: secret.id, content: secret.content })),
        openClues: (arc.foreshadowing || []).filter(clue => clue.clue && !wasMarkedBefore(clue, 'planted', 'at'))
            .map(clue => ({ ref: `${shortId}:${clue.id}`, arcId: arc.id, id: clue.id, clue: clue.clue })),
        openTriggers: (arc.triggers || []).filter(trigger => trigger.action && !trigger.secret && !wasMarkedBefore(trigger, 'fired', 'firedAt'))
            .map(trigger => ({ ref: `${shortId}:${trigger.id}`, arcId: arc.id, id: trigger.id, condition: trigger.condition || '', action: trigger.action })),
    };
}

/**
 * Run `count` calls, CALLS_AT_ONCE at a time. A call that throws becomes
 * `{ error }`, so one refused call does not lose the others.
 * @param {number} count
 * @param {() => Promise<object[]>} call - Returns the checked claims of one answer
 * @returns {Promise<{ claims?: object[], error?: string }[]>}
 */
async function runSamples(count, call) {
    const runs = [];
    for (let start = 0; start < count; start += CALLS_AT_ONCE) {
        const size = Math.min(CALLS_AT_ONCE, count - start);
        const batch = await Promise.all(Array.from({ length: size }, async () => {
            try {
                return { claims: await call() };
            } catch (error) {
                return { error: error.message };
            }
        }));
        runs.push(...batch);
    }
    return runs;
}

/**
 * The fulfilled-beat claims of one answer, each with whether the code's
 * checks let it close the beat (findUptake, and the event not from before
 * the arc's beats were planned) and where its quotes stand.
 * @param {object} answer - The watcher's parsed answer
 * @param {{ index: number, text: string }[]} storyTexts
 * @param {number} plannedAt - The arc's arcPlannedAt
 * @returns {{ beatId: string, closes: boolean, event: string, eventAt?: number, uptake: string, uptakeAt?: number }[]}
 */
function checkFulfilledClaims(answer, storyTexts, plannedAt) {
    const claims = Array.isArray(answer.fulfilled) ? answer.fulfilled : [];
    return claims.map(claim => {
        const beatId = String(claim?.id || '').split(':')[1] || String(claim?.id || '');
        const event = String(claim?.event || '');
        const uptake = String(claim?.uptake || '');
        const found = findUptake(event, uptake, storyTexts);
        const closes = found !== null && found.eventAt >= plannedAt;
        return { beatId, closes, event, eventAt: found?.eventAt, uptake, uptakeAt: found?.uptakeAt };
    });
}

/**
 * Send one prompt to the tracker's connection profile through the server.
 * @param {string} prompt
 * @returns {Promise<string>} The answer's text
 */
async function callTrackerProfile(prompt) {
    if (!serverSession) {
        const csrfResponse = await fetch(`${serverUrl}/csrf-token`);
        const { token } = await csrfResponse.json();
        const cookie = (csrfResponse.headers.getSetCookie?.() || []).map(entry => entry.split(';')[0]).join('; ');
        serverSession = { token, cookie };
    }
    const response = await fetch(`${serverUrl}/api/backends/chat-completions/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': serverSession.token, Cookie: serverSession.cookie },
        body: JSON.stringify({
            stream: false,
            messages: [
                { role: 'system', content: prompt },
                { role: 'user', content: 'Follow the instructions above and produce the requested output now.' },
            ],
            model: profile.model,
            chat_completion_source: profile.api,
            secret_id: profile['secret-id'],
            custom_prompt_post_processing: profile['prompt-post-processing'],
            use_sysprompt: true,
            max_tokens: preset.openai_max_tokens,
            temperature: preset.temperature,
            top_p: preset.top_p,
            reasoning_effort: preset.reasoning_effort,
        }),
    });
    if (!response.ok) throw new Error(`the server answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const data = await response.json();
    if (data?.error) throw new Error(`the provider answered ${JSON.stringify(data.error).slice(0, 300)}`);
    const message = data?.choices?.[0]?.message || {};
    if (args.includes('--raw')) {
        const reasoning = String(message.reasoning_content || message.reasoning || '');
        console.log(`--- end of the reasoning (${reasoning.length} chars): ${reasoning.slice(-1200)}\n--- answer: ${String(message.content || '').slice(0, 900)}`);
    }
    return message.content ?? '';
}
