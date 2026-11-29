# StoryArc Lean Rewrite — Design Specification

- **Date:** 2026-11-30
- **Branch:** `rewrite` (off `main` at `ef04f1f`)
- **Inputs:**
  - `docs/plans/2026-11-29-problem-list.md` (audit of all 65 Claude Code sessions, 41 problems `P01`–`P41`)
  - Two-round architectural review with Fable (`xhigh`, session `e2c827c2-9a81-4b2b-84d5-06e2ab4b2e0f`) against live *Claim the Sky* and *Paragon* chats
  - Owner rulings (2026-11-30)

## Goal

Cut StoryArc's accumulated bloat roughly in half (~24,800 lines → ~12,000 lines) while **improving** planned arc quality, pacing reliability, and the owner's three live RP pain points:
1. **Omniscience** (private facts leaking across characters)
2. **Name reuse & character blending**
3. **Appearance & voice drift** (while preserving `StoryImage`'s read-only contract)

## Locked Owner Rulings (2026-11-30)

1. **Normal vs. Spotlight focus:** `Normal` carries the arc's gated secrets, clues, and triggers under `STANDING PRESSURE` (fixing the 346-message dead zone on *"The View From the Gallery"*). `Background` stays completely off-screen. `Spotlight` means **"Push this arc"** (`BRING TO A HEAD`, ordered first, pacing clock for episodes).
2. **Knowledge block fact lines:** Keep slimmed (restricted/private facts only, skipping recent verbatim scene recaps, intersecting `Has met:` with covered characters, strict depth-1 cap) and observe in live play.
3. **Two-cadence background calls:** One small per-reply call + one ~10-message batch call over settled text (tracker connection profile).
4. **Beat recognition path:** Drop the legacy in-prompt `BEAT CHECK` (tracker-off fallback). The small per-reply call is the sole automatic recognition path (still gated by `autoTrack`).
5. **Keep in-UI Prompts editor:** Keep `lib/ui/prompts.js` and `lib/planning/prompt-edits.js` (per user request), updated for the new prompt catalog.
6. **Keep C4 take-out (simplified):** Keep `rejection.js` + `rejection-popup.js`, gating automatic `REWRITE` detection in the per-reply call strictly to turns following an OOC line.
7. **Drop:** SVG Map tab (~910 lines), `"Find details"` whole-chat search (`appearance-search.js` + `find-appearance.txt`), `state-seed.js` + `seed-state.txt`, `names.js` + 175-word `story_arc_names` ban list, the 5,611-line `knowledge-popup.js` review inbox, and `#97`'s foreign-part deletion surgery + 15-field plan-check renamer.

---

## Target Architecture

### 1. Planner & 4-Job Plan Check (`lib/planning/`, `prompts/`)
- **Deduplicate `prompts/analyze-context.txt` and `prompts/generate-arc.txt`:** State each battle-tested rule once cleanly (dropping zero rules). Fix `analyze-context.txt` asking for `"CONVERGENCE"` across unrelated threads. Add the **PC agency** rule (`P13`: plan world events and pressures, never script the player character's choices or feelings) to `ask-questions.txt` and `generate-arc.txt`.
- **Fix fulfillment wording (`P19`):** Replace `generate-arc.txt:40`'s `"may come in many different forms"` (which produced weak `or`-lists like `#462` and `#494`) with **one necessary bar** (any illustrative forms must meet the full bar, never be weaker than it). Fold `flexibility` into recognition or pass it to the per-reply watcher so a milestone's real bar is never ignored.
- **Shrink `prompts/check-plan.txt` from 12 jobs → 4 jobs:**
  1. **Revealed secrets** on re-plan (judged from story),
  2. **Secret & payoff leaks** in triggers, pressures, and world facts,
  3. **Fulfillment bar** (rewriting tallies, chains, and weak `or`-escapes),
  4. **Trigger gates** (`gates`, tying reveal-moment triggers to their secret).
- **Remove `#97` surgery & plan-check bloat from `generator.js`, `replan.js`, `wizard.js`:**
  - Delete `removeForeignParts`, `countRemovedParts`, `allowLinks` checkbox/thread-link plumbing, `formatThreadBlock` check-mode, planted-clue secret restoration/orphan-ID tracking, `applyPlanRenames` (15-field renamer), world-fact/register/secret/premise rewriters.
  - **Keep:** the clean "own plot thread" prompt wording in `generate-arc.txt` & rule 7 in `ask-questions.txt`, `harvestCast()` (named characters + age/role/relation), `#89` macro resolution, `#90` `episodeBeats`, `#103` episode re-plan remaining beat count.
- **OOC lines on re-plan:** Drop LLM `OVERRULED` ruling extraction. Instead, pass the player's raw OOC messages since the arc started / was last re-planned directly into re-plan context.

### 2. Focus Matrix & Arc Lifecycle (`lib/injection/builder.js`, `lib/planning/beat-completion.js`)
- **Focus matrix (`builder.js`):**
  - `paused`: one premise line, clock frozen, not watched.
  - `background` (act/saga): title + stay-off-screen sentence, no premise/pressures/lists; milestones still watched.
  - `normal`:
    - Episode: full section (premise, world facts, active beat pressure, pacing rules, gated secrets/triggers/clues).
    - Act / Saga: premise, world facts, current milestone under `STANDING PRESSURE`, **plus gated secrets, triggers, and clues** (matching how the owner expects `Normal` vs `Spotlight` to work).
  - `spotlight`: ordered first; Episode gets pacing clock; Act/Saga switches `STANDING PRESSURE` → `BRING TO A HEAD:` ("Push this arc").
- **No silent auto-close for Acts & Sagas:**
  - Episodes still auto-complete when all non-optional beats finish.
  - When all non-optional milestones of an **Act or Saga** complete, the arc stays `active` with `readyToClose: true`. The progress card shows **"All milestones reached — Re-plan / Close arc"** (calling out any undisclosed secrets and presenting **Re-plan** first so secrets aren't thrown away).
- **Drop legacy in-prompt `BEAT CHECK`:** Remove the `BEAT CHECK` builder branch from `builder.js` and `:COMPLETE` signal parsing from `signals.js`. Keep `:PLANTED` / `:FIRED`, continuation guard, confidentiality clause, and `scrubArcInternals`.

### 3. Two-Cadence Background Watcher & Slim Continuity (`lib/knowledge/`)
Replaces the 4,060-line `ledger.js` + `extract-knowledge.txt` with two clean, focused processes:

- **Process A — Per-reply watcher (`lib/knowledge/reply-watcher.js`, `prompts/watch-reply.txt`):**
  - Runs after replies (using the tracker connection profile) when tracker or `autoTrack` is on.
  - **Tasks (conditional — only include what applies to this turn):**
    1. `present` (+ create minimal character record at first presence so `StoryImage` never drops a present ID).
    2. `fulfilled` beats (only when non-paused arcs are active and `autoTrack` is on) — requires a verbatim **quote** verified in code against the message, and shows each beat's `flexibility` alongside `intention`.
    3. `revealedSecrets` (only when active arcs have undisclosed secrets).
    4. `plantedClues` (`#87` verification — **only** when the reply actually carried a narrator `:PLANTED` claim).
    5. `rewrites` (C4 detection — **only** when the preceding user message is OOC, keeping OOC text labelled).
  - When no arc is active (and no OOC rewrite), the prompt only asks for `present`.
  - Records `beat.completion` with `extra.story_arc_message_id` for clean rollback on delete/swipe/edit/branch.

- **Process B — Settled-text batch memory (`lib/knowledge/memory-batch.js`, `prompts/update-memory.txt`):**
  - Runs every **~10 messages** over **settled text** (messages at least a few turns behind HEAD, skipping swiped/edited drafts and rejected spans — eliminating ~690 lines of per-message ledger rollback code).
  - **Tasks:**
    1. **Cast voice/look anchor:** For recurring characters (**≥3 scenes**) not already named in an enabled lorebook entry, write a concise one-line voice/manner/look anchor once. After creation, only the player (Cast editor) or a player OOC correction changes it.
    2. **`StoryImage` appearance & basic details:** Update `gender`, `age`, `role`, `relation`, `status`, and the 6 appearance fields (`ethnicity`, `skin`, `hair`, `eyes`, `build`, `features`) for named characters only (no unnamed background furniture).
    3. **Slim restricted/private facts:** Record only genuine private/secret/asymmetric knowledge ("who knows what"), explicitly skipping mundane conversation recaps.
    4. **Alias merges:** Merge obvious duplicates (e.g. codename + civilian name) cleanly.

- **Narrator depth-1 injection (compact & cache-safe):**
  - **Cast anchor (depth 1, present characters only):** One-line voice/look anchor + appearance for characters currently present in the scene. Updating at depth 1 avoids busting prompt caches at depth ≥2 (`P34`).
  - **Slim restricted facts (depth 1, hard cap ~600–800 tokens):** Private/secret facts for present & talked-about characters, **skipping facts already stated verbatim in the last ~10 messages**, and intersecting `Has met:` strictly with the covered characters in the block (3–5 names instead of 35).
  - **No `story_arc_names` ban list.** Delete `names.js`. (Optional follow-up experiment after rewrite: a tiny positive pool of 5–8 fresh unused names.)

- **`StoryImage` Read-Only Contract (100% preserved):**
  - `chat_metadata.story_arc.knowledge.characters` (`id`, `name`, `aliases`, detail/appearance histories)
  - `chat_metadata.story_arc.knowledge.scene` (`at`, `present`, `messageId`) & `sceneHistory`
  - `chat_metadata.story_arc.knowledge.lastUpdatedAt` & `facts`
  - `message.extra.story_arc_message_id`
  - One-time migration on load keeps existing characters, scenes, and all hand-set/locked details (preserving Paragon's 68 hand-set details).

### 4. UI Cleanup (`lib/ui/`)
- **Replace `lib/ui/knowledge-popup.js` (5,611 lines)** with a clean ~450-line **Cast & Facts** popup:
  - **Cast tab:** search named characters, edit name/aliases/age/role/relation/appearance/voice-anchor, merge duplicates, delete.
  - **Facts tab:** list restricted facts with holders, edit text/holders, delete.
  - Drops: "What changed" review inbox, "Names to check", radial SVG Map, undo stack, Find details.
- **Keep:** `lib/ui/prompts.js` + `lib/planning/prompt-edits.js` (updated for the 6 prompts: `analyze-context.txt`, `ask-questions.txt`, `generate-arc.txt`, `check-plan.txt`, `watch-reply.txt`, `update-memory.txt`), `lib/ui/sent-view.js`, `lib/ui/rejection-popup.js`, `lib/ui/arc-manager.js`, `lib/ui/wizard.js`, `lib/ui/progress.js`, `lib/ui/wand-menu.js`, `lib/ui/settings-panel.js`.

---

## Phased Rollout on `rewrite` (Tests Green After Every Stage)

1. **Stage 1 — Planner & 4-Job Plan Check + Focus Matrix + No Silent Act Close:**
   - Deduplicate `analyze-context.txt` & `generate-arc.txt`, add PC agency & tightened fulfillment bar, shrink `check-plan.txt` to 4 jobs.
   - Strip `#97` surgery, `allowLinks`, `applyPlanRenames`, world-fact/register/secret/premise rewriters from `generator.js`, `replan.js`, `wizard.js`; pass raw player OOC lines to re-plan.
   - Update `builder.js` so `normal` Acts/Sagas include gated secrets/clues/triggers; add `readyToClose` in `beat-completion.js` & progress UI.
   - Remove legacy in-prompt `BEAT CHECK` from `builder.js` and `:COMPLETE` parsing from `signals.js`.
   - Run `./tests/run.sh` — all green.
2. **Stage 2 — Two-Cadence Background System (`reply-watcher.js` + `memory-batch.js`) & Delete Dead Modules:**
   - Implement `prompts/watch-reply.txt` + `lib/knowledge/reply-watcher.js` (quote-verified fulfillment with `flexibility`, `present`, `disclosed`, conditional `#87` clue check, OOC-gated C4 `rewrite`).
   - Implement `prompts/update-memory.txt` + `lib/knowledge/memory-batch.js` (10-msg settled-text batch: 3rd-scene cast anchor, `StoryImage` appearance/details, slim restricted facts, depth-1 formatter skipping recent verbatim facts & intersecting `Has met:`).
   - Delete `names.js`, `state-seed.js`, `seed-state.txt`, `appearance-search.js`, `find-appearance.txt`, old `ledger.js`, `extract-knowledge.txt`.
   - Update `prompt-edits.js` & `prompts.js` catalog + `sent-view.js` + `rejection.js` + `index.js`.
   - Run `./tests/run.sh` — all green.
3. **Stage 3 — Slim Cast & Facts Popup & UI Wiring:**
   - Replace 5,611-line `knowledge-popup.js` with ~450-line Cast & Facts popup; clean `lib/css/knowledge.css`, `arc-manager.js`, `settings-panel.js`.
   - Run `./tests/run.sh` — all green.
4. **Stage 4 — Replay Verification, Code Review & Docs Sync:**
   - Replay *The View From the Gallery* milestones (`#192`, `#328`, `#462`, `#468`, `#494`) against the new fulfillment bar + quote check.
   - Verify `StoryImage` test suite passes against the preserved ledger contract.
   - Run `/code-review` pass, `./tests/run.sh`, `./tests/smoke.sh`, and update `docs/architecture/` + ADRs `0006`, `0007`, `0008`, `0011`.
