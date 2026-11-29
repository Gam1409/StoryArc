/**
 * @file Core constants for Story Arc extension
 * @module core/constants
 */

import { uuidv4 } from '/scripts/utils.js';

export const MODULE_NAME = 'story_arc';

/**
 * Header line of the IN_PROMPT arc block. Doubles as the marker that tells the
 * stamping pass "this outgoing prompt is the real chat prompt", so that other
 * extensions' generateRaw calls (which fire the same event) are left alone.
 */
export const INJECTION_HEADER = '[STORY ARC - NARRATIVE DIRECTION]';

/** Phases in order, with percentage ranges for pacing */
export const ARC_PHASES = {
    setup:       { min: 0,    max: 0.20, label: 'Setup' },
    development: { min: 0.20, max: 0.50, label: 'Development' },
    escalation:  { min: 0.50, max: 0.75, label: 'Escalation' },
    climax:      { min: 0.75, max: 0.90, label: 'Climax' },
    resolution:  { min: 0.90, max: 1.00, label: 'Resolution' },
};

/** Phase names in order for iteration */
export const PHASE_ORDER = ['setup', 'development', 'escalation', 'climax', 'resolution'];

/** Pacing directive text per phase */
export const PACING_DIRECTIVES = {
    setup: 'Plant seeds. Build atmosphere. No revelations. No confrontations.',
    development: 'Tensions grow. Complications deepen. Hints become patterns.',
    escalation: 'Stakes rise sharply. Confrontations can begin. Secrets start surfacing.',
    climax: 'Major beats resolve. Secrets revealed. Decisive moments.',
    resolution: 'Aftermath. Emotional processing. Seeds for the next arc.',
};

/**
 * Tier table — the size class of an arc and the shape of its beats. Filled in
 * from the 2026-09-16 design spec §1; the generator's tier block and the
 * validator's length clamp read from here. For milestones the upper count is
 * a loose "usually no more than", not a range (ADR-0001 amendment,
 * 2026-11-12): only the current pressure is sent, but every open
 * fulfillment reaches recognition and the stall allowance divides by the count.
 */
export const TIER_TABLE = {
    episode: { label: 'Episode', beatKind: 'scene beat', beatCount: [5, 8], lengthBand: [8, 20] },
    act:     { label: 'Act',     beatKind: 'milestone',  beatCount: [3, 7], lengthBand: [60, 150] },
    saga:    { label: 'Saga',    beatKind: 'milestone',  beatCount: [3, 7], lengthBand: [400, 1500] },
};

/** Focus values — how much attention an arc gets right now (ADR-0001) */
export const ARC_FOCUS = ['paused', 'background', 'normal', 'spotlight'];

/**
 * How a holder learned a fact (ADR-0007): saw or heard it on-screen, was
 * told by another character, was entered by the player, or was planned to
 * know it (a revealed secret's planned holders).
 */
export const HOLDER_HOW = {
    witnessed: 'witnessed',
    told: 'told',
    user: 'user',
    plan: 'plan',
};

/**
 * The kinds of character details a cast member can carry (spec #50), in the
 * order the knowledge block and the extraction input print them. A relation's
 * value is `{ kind, of }`: a kinship word and the other cast member's id.
 */
export const DETAIL_KINDS = ['gender', 'age', 'role', 'relation', 'status'];

/**
 * The kinds of a cast member's appearance (design 2026-11-11): lasting looks
 * as the story states them, never clothing. Stored under `details` like the
 * DETAIL_KINDS, each value a short string, behind their own switch
 * (isAppearanceEnabled); the narrator sees them only for present
 * characters, the planner never. In the order the block prints them.
 */
export const APPEARANCE_KINDS = ['ethnicity', 'skin', 'hair', 'eyes', 'build', 'features'];

/** The values a character's status detail takes. */
export const DETAIL_STATUS_VALUES = ['alive', 'dead'];

/**
 * Default global settings of the knowledge tracker (ADR-0007), stored at
 * extension_settings.story_arc.knowledgeTracker. Off by default: with the
 * switch off Story Arc runs no tracker calls, injects no depth-1 knowledge
 * block, and prints no secret holders.
 */
export const defaultKnowledgeTrackerSettings = {
    enabled: false,
    // Character details on top of the tracker; off by default, like the tracker.
    characterDetails: false,
    // Appearance on top of character details; off by default.
    appearance: false,
    // Connection Manager profile id for the tracker's calls; null uses the generation profile.
    connectionProfile: null,
};

/** Default global extension settings */
export const defaultSettings = {
    enabled: false,
    defaultConnectionProfile: null,
    knowledgeTracker: defaultKnowledgeTrackerSettings,
};

/** Default per-chat settings stored in chat_metadata.story_arc.settings */
export const defaultPerChatSettings = {
    injectionBudget: 3000,
    autoTrack: true,
};

/**
 * Extension prompt key of the knowledge block (ADR-0007): the depth-1
 * cast anchors and restricted "who knows what" block. Stays empty while
 * the tracker is off.
 */
export const KNOWLEDGE_PROMPT_KEY = 'story_arc_knowledge';

/**
 * An empty knowledge ledger, stored per chat at chat_metadata.story_arc.knowledge
 * (ADR-0007). The ledger stores only who knows; who else shares a fact is
 * worked out when the knowledge block is built.
 *
 * Shape:
 *
 *     characters: [{
 *         id, name, aliases: [name],    // name '' for an unnamed relative: then details.relation gives
 *                                       // its display name ("Kendra Osei's mother", characterDisplayName);
 *                                       // the relation the extraction created it with is a record entry
 *         nameClash?: {                 // only on a character the extraction added with a name
 *             names: [name],            // another character already had: the shared names, spelled
 *             at: messageIndex,         // as the taken-names block prints them; the last message the
 *             messageId?,               // answer covered and its Story Arc message id. Saving the
 *         },                            // character in the Knowledge popup removes it, so does a merge
 *                                       // that leaves no other record with the names; never rolled back
 *         details?: {                   // character details (DETAIL_KINDS, and the APPEARANCE_KINDS
 *                                       // ethnicity?, skin?, hair?, eyes?, build?, features?, each
 *                                       // value a string). An absent kind is unknown;
 *             gender?: [entry],         // older records have no details at all. Each kind is a
 *             age?: [entry],            // history, oldest first; the current value is the last
 *             role?: [entry],           // entry. entry: { value, at: messageIndex, messageId? },
 *             relation?: [entry],       // written by the extraction. value: short text as the story
 *             status?: [entry],         // states it; for relation { kind: kinship word, of: characterId };
 *             style?, manner?, stance?, // standing state (STATE_KINDS); for stance { text, of: characterId },
 *                                       // one history for all the other characters, the current stance
 *                                       // toward someone the last entry with their id (currentStances);
 *                                       // a seed entry { value, at: null, by: 'seed' } (state-seed.js)
 *                                       // survives every rollback and locks nothing
 *         },                            // for status 'alive' | 'dead' (DETAIL_STATUS_VALUES). An entry
 *                                       // rolls back like a holder entry (same at / messageId rules);
 *                                       // a kind with no entry left is unknown again.
 *                                       // Three entry shapes: a story entry { value, at, messageId? }
 *                                       // from the extraction rolls back with its message; a record
 *                                       // entry { value, at: null, by: 'record' }, only the relation
 *                                       // an unnamed relative was created with, survives every rollback
 *                                       // and locks nothing; a player entry { value, at: null, by: 'user' }
 *                                       // from the Knowledge popup, last in its history, survives every
 *                                       // rollback and locks the kind against the extraction.
 *                                       // A history is in the order its entries were recorded: an
 *                                       // appearance finding the player accepts is appended even when
 *                                       // older than the entry before it, so `at` is not always ascending
 *     }]
 *     facts: [{
 *         id, text,
 *         public: bool,              // known to everyone (a broadcast, the news)
 *         secret?: { arcId, secretId },  // only on a fact a plan secret became when revealed on-screen
 *         holders: [{
 *             characterId,
 *             how: 'witnessed' | 'told' | 'user' | 'plan',   // HOLDER_HOW
 *             toldBy: characterId | null,   // who told them, for how 'told'
 *             at: messageIndex | null,      // message they learned it from;
 *                                           // null (entered by the user) survives every rollback
 *             messageId?,                   // that message's Story Arc message id (extra.story_arc_message_id),
 *                                           // so a deletion before it moves the entry instead of
 *                                           // dropping it; missing on entries from before the message ids
 *         }],
 *     }]
 *     scene: { at: messageIndex | null, messageId?, present: [characterId] }  // from the last extraction
 *     sceneHistory: [{ at: messageIndex, messageId?, present: [characterId] }]  // earlier scenes, oldest
 *                                     // first, the newest ten; a rollback goes back to the latest one before
 *                                     // the dropped message. Missing in ledgers from before it: read as empty.
 *     meetings: [{ at: messageIndex, messageId?, present: [characterId] }]  // every scene with two or more
 *                                     // present, oldest first, one per message: everyone in one has met
 *                                     // everyone else (the block's "Has met" line). Uncapped; a rollback drops
 *                                     // those of the dropped messages. Missing until the first meeting; a
 *                                     // ledger from before it gets the scene history and the scene as its first.
 *     retractedFacts: [{ at: messageIndex, messageId?, fact }]  // facts an out-of-character correction at message
 *                                     // `at` took back, whole; a rollback of that message brings them
 *                                     // back. Missing until the first retraction: read as empty.
 *     lastUpdatedAt: messageIndex | null  // last message the ledger covers; null before the first update
 *     lastUpdatedMessageId?              // that message's Story Arc message id
 *     reviewedMarks?: [itemKey]   // the change items the player marked as reviewed, by item key
 *                           // (listChangeItems). A rollback that removes an item drops its mark, and
 *                           // so does one after its record left the log. Missing until the first mark.
 *     updateLog: [record]   // what happened to the ledger, the newest KNOWLEDGE_UPDATE_LOG_CAP (20)
 *                           // records, oldest first; there for whoever opens the chat file, and the
 *                           // change items of update and reextract records for the reviewed marks.
 *                           // Missing until the first record: read as empty. Records:
 *         { kind: 'update' | 'reextract', from, to,   // the messages the call read
 *           recordId,                                 // 'u1', 'u2', …: unique in the chat, the prefix of its item
 *                                                     // keys; missing on records from before it
 *           messageId: id | null,                       // Story Arc message id of message `to`
 *           answer: { present, newCharacters, learned, retracted, revealedSecrets, fulfilled },  // list lengths
 *           factsCreated: [factId], holdersAdded: n, factsRetracted: [factId],   // what the apply did
 *           beatsCompleted: n,        // counts only, never beat ids or texts: the plan is spoiler-protected
 *           detailsSet: n, detailsChanged: n, restatementsIgnored: n,   // character details, counts only;
 *           detailsLocked: n,         // detailsLocked: items skipped because the player locked the kind
 *           stateUnquoted: n,         // standing state items dropped: their quote is in no covered message;
 *                                     // missing on records from before standing state
 *           detailsRefined: n,        // appearance kinds replaced by a fuller value (isAppearanceRefinement);
 *                                     // missing on records from before appearance
 *           newNamesAdded: n, newNamesRefused: n, newNamesUnknown: n,   // newNames items: added as aliases,
 *                                     // refused (another record has the name), unknown character
 *           items?: {                 // the change items the apply created; missing on older records,
 *               characters: [characterId],                        // which keep only the counts
 *               holders: [{ factId, characterId, messageId? }],   // messageId: that of the entry
 *               details: [{ characterId, kind, messageId? }],     // set or changed; one per kind, no value
 *               names: [{ characterId, name }],   // gained by a record the ledger had: an alias, a relative's name
 *               scene: [characterId] | null,      // who is present, when that changed
 *           } }                       // the facts retracted are factsRetracted. Item key:
 *                                     // `<recordId>:<item kind>:<ids>`, a scene's ids who is present (listChangeItems);
 *                                     // records without a recordId: `<messageId>:<kind>:<item kind>:<ids>`
 *         { kind: 'skipped', from, to, reason: 'no answer' | 'chat changed' | 'ledger moved' }
 *         { kind: 'rollback', from: firstGoneIndex, factsDropped: [factId], holdersDropped: n,
 *           factsRestored: [factId], detailsDropped: n }   // only when the rollback changed something
 *
 * @returns {object} A fresh ledger; no two calls share an array
 */
export function createEmptyKnowledgeLedger() {
    return {
        characters: [],
        facts: [],
        scene: { at: null, present: [] },
        sceneHistory: [],
        lastUpdatedAt: null,
    };
}

/** Default arc object (used when creating new arcs) */
export function createDefaultArc(overrides = {}) {
    // crypto.randomUUID exists only in secure contexts (HTTPS, localhost);
    // ST's uuidv4 falls back on a plain-HTTP LAN address (#91).
    const id = uuidv4();
    const createdAt = new Date().toISOString();
    return {
        id,
        title: '',
        status: 'active',
        tier: 'episode',
        focus: 'normal',
        createdAt,
        messageStart: 0,
        // Chat index of the last fulfillment; set to messageStart at planning.
        lastFulfilledAt: 0,
        // Chat length when the arc was paused; null while not paused.
        pausedAt: null,
        // The player's free-text guidance the arc was generated from.
        direction: '',
        premise: '',
        themes: [],
        tone: '',
        directives: [],
        antiPatterns: [],
        // What is true in this arc's world, for the narrator (ADR-0009).
        // Directives, anti-patterns and tone stay stored but are not sent.
        worldFacts: [],
        secrets: [],
        foreshadowing: [],
        beats: [],
        escalation: '',
        triggers: [],
        characters: [],
        estimatedLength: 40,
        ...overrides,
    };
}
