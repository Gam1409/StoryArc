# The narrator never sees a fulfillment

The beat check printed every active beat's fulfillment into the narration prompt as its recognition condition ("If the story has already brought this about — "<fulfillment>" — output exactly: …"), with the warning "They are not instructions — do not steer the scene toward them". The narrator read them as goals anyway. In the Paragon chat (2026-11-04, OOC reply at message 2663) the model explained why it kept forcing tests onto the user's character by quoting the act's "standing pressures". The text it quoted joined a milestone's pressure with its fulfillment ("learning urban recon, non-lethal takedowns, and crowd control while busting low-level criminals"), and the fulfillment was printed only in the beat check. The same prompt held 10 beat-check lines, 7 from arcs in background focus, while the narrative block told the model to keep those arcs off screen.

So, with the knowledge tracker on, beats are recognised by the knowledge extraction instead of the narrator. The extraction already runs after each reply, reads the new messages against arc data (revealed secrets), and is rolled back on swipe, edit, delete and branch load. Its prompt lists the active beats of every arc that is not paused, with ids, and each arc's completed beats as context; its answer reports the fulfilled ones with the message they happened in. The narration prompt keeps the pressures, the continuation guard, the confidentiality clause and the plant check, and loses the beat check. No call is added. With the tracker off, the beat check stays in the narration prompt as before (Stefan, 2026-11-04). `autoTrack` switches automatic recognition only, on both paths; the continuation guard and the confidentiality clause no longer depend on it.

Two changes follow from it:

- A completion records the message it happened in. Deleting or swiping that message, loading a branch that ends before it, or (with the tracker on) editing it, reopens the beat and undoes what the completion did: the beats it unlocked are locked again, a scene beat promoted after it goes back to pending, an arc it completed is active again, and `lastFulfilledAt` is recomputed. Before this, a completed beat was never reopened.
- Every fulfillment is one on-screen moment at which the development shows (ADR-0006 amendment). The extraction reads only the messages since its last update. A tally of many scenes ("has completed her first patrols") or a chain of separate events joined by "and" cannot be recognised there, and the narrator did not recognise such a beat either: one stayed active for 439 messages with the whole chat in context. Existing arcs get one-moment fulfillments when they are re-planned. Marking beats complete by hand is not a recognition path: "a requirement for the user to hand mark stuff as completed defeats the purpose of the extension" (Stefan, 2026-11-04). The manual toggle stays an override.

## Considered options

- Keep the beat check and rephrase the fulfillments as neutral observations: the content stays a destination, whatever the grammar.
- Drop only the background arcs' lines from the beat check: their milestones could then complete only by hand.
- A separate recognition call after each reply: rejected for the extra call ("We allready got lots of small calls - is that really necessary?").
- A recognition-only extraction call when the tracker is off: rejected in favour of keeping the in-prompt beat check there.
- A wider extraction window for stalled arcs: deferred until re-plan proves not to be enough.

## Consequences

With the tracker on, a completion arrives a few seconds after the reply, or up to `updateInterval` replies later; an episode's next scene beat waits for the first user message after it. An unreadable extraction answer loses both the knowledge update and the completions for that window, and the next update reads the same messages again. The extraction judges messages it did not write and does not see the plan, so a single-event beat may be recognised more strictly than before. Chats with the tracker off keep the old exposure. Their completions carry no message id, because only the extraction gives messages ids (the ledger relies on that), so their rollback follows the message index alone; a deletion in the middle of the chat before the completing message leaves the record one message off. An arc that is never re-planned keeps its old tally and chain fulfillments, which the extraction will not recognise.

## Amendment 2026-11-04: the extraction also sees the premise and open pressures

"Does not see the plan" no longer holds in full. With the tracker on, the extraction also sees each non-paused arc's premise and the pressures of its beats that are not completed, to notice rulings: out-of-character lines of the player that contradict them (spec #30, ticket #40). A ruling is stored on the arc in the player's words and shown on its progress card with a re-plan button; it never reaches the narration prompt. The extraction still recognises beats by their fulfillment text only. The risk named above may shift: a pressure reads like a goal, and the extraction might start to recognise fulfillments more loosely. The live check compares the update log's fulfilled counts over a few replies.

It also gets the latest message before its window that is not hidden, labelled as already read, so that a ruling given as a bare pick ("Option one") can be read against the narrator's out-of-character options it answers (ticket #46). Nothing may be reported from that message except as the option a ruling picks. It may still teach a fact again despite the rule; such a fact would be placed at the last message of the window. The live check compares the update log's learned counts over a few replies.

## Amendment 2026-11-30: legacy in-prompt BEAT CHECK retired; watcher is the sole recognition path

In the lean rewrite (`docs/plans/2026-11-30-rewrite-design.md`), the legacy in-prompt `BEAT CHECK` fallback (asking the narrator to emit `[ARC_SIGNAL:...:COMPLETE]`) was removed entirely. The narrator never sees beat fulfillments under any setting. Automatic beat recognition runs exclusively through the per-reply watcher (`lib/knowledge/reply-watcher.js`, gated by `autoTrack`), which also receives each beat's `flexibility` bar and requires a verbatim quote verified against the reply text. Automatic `OVERRULED` ruling extraction was also retired; OOC user messages are instead collected deterministically on re-plan.

## Amendment 2026-12-03: a beat closes on uptake, not on occurrence

The watcher asked whether a beat's bar was met in the reply it had just read, and proved it with one quote. One line was enough. In the Luther Arkwright chat an act's first milestone ("an unmistakable anomaly has been laid bare between them, ending the pretense of ordinary coincidence") closed at reply 33 on a clause of narration: a paperclip twitching on the rug, the echo of a clue planted earlier, which no character noticed. The scene went on untouched for 15 messages. The owner's ruling: "it does not matter if the model 'wrote' something that might close it - if the characters do not notice, its the same as it being not disclosed - because the beat should change/influence the story going forward."

So the watcher now reports a fulfilled beat with two quotes from two different messages: the event, and a later message in which a character reacts to it (the uptake). The code checks both quotes against the story text and that the uptake stands in a later message than the event, so a beat can never close on the message in which its change first appears. A line the event's message already holds is a repeat of it, not a reaction (the narrator often restates the player's line), and an event from before the arc's beats were planned closes nothing. To see both, the beat check reads the four story messages before the covered ones as well. The fulfillment is the bar; the flexibility is shown as what may vary, because shown as "Required bar" its looser either/or had overridden the fulfillment. A completion keeps the two quotes, and the Arc Manager shows them.

This is the third change aimed at the same failure, after the process-milestone rule of November and the one-bar rule with its quote check in the 2026-11-30 rewrite. Each of the earlier ones sharpened the wording of the bar, and each time one sentence still closed a milestone. The question was wrong, not the wording: the watcher was asked whether something occurred, at the one reply where nobody can have reacted to it yet. Whether the player's character noticed is decided in the player's next message.

A replay on the tracker profile came before the code (`scripts/replay-watcher.mjs`). The old task closed the milestone on reply 33 in 20 of 28 samples, and on two later asides nobody noticed in 3 of 5 and 6 of 10. The new one closed it in none of 74 samples over six replies without a real closing, closed one real closing and one written for the replay in 19 of 20, and recovered a missed closing one reply later in 5 of 5.

### Considered options

- Tighter wording alone ("only if the characters noticed"): one more wording fix, and the window would still end at the reply with the event.
- A parked claim that a later reply confirms: the same rule with state to carry and to roll back. Asking afresh over six messages needs none, and a real change keeps showing reactions, so a missed closing is asked again.
- Judging milestones in the settled-text batch every ten messages: up to ten messages late, and the old pressure keeps pressing meanwhile.

### Consequences

A beat the narrator starts closes one exchange later; a beat the player starts closes with the reply that reacts to it. The watcher prompt is 1.3 to 1.8 times as large. The rule does not help with a weak bar: an `or` branch that is literally met and reacted to still closes, which stays the planner's and the plan check's job. A completion's `at` is the reply after which the beat was recognised, so editing or deleting the earlier message that held the event does not reopen it. Revealed secrets still take one quote; the same rule for them waits for a case and a replay of its own. "Every fulfillment is one on-screen moment" stays the planner's rule.
