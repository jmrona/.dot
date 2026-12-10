---
name: cognitive-profile
description: "Creates, reads and reassesses the user's learning profile, which `explain` uses to adapt its teaching. Use it when another skill needs the profile, when the user asks for a reassessment, or when the user asks about their own profile data, because it governs what is safe to reveal."
---

# Cognitive Profile

## Purpose

This skill maintains a living document (`profile.json`) describing **how** the user learns best — not what they know, but which teaching method works best for them. Other skills (primarily `explain`) read this document to adapt explanations, examples and session structure.

The user **never** edits scores directly. They can only:
1. Answer the initial onboarding questionnaire (if no profile exists yet).
2. Request a reassessment (the skill decides the new scores, not the user).

## File permissions

**General rule for every read in this skill**: always check whether a file exists before attempting to read it (e.g. a file-exists/list check), rather than reading directly and handling the failure. A missing file is frequently the normal, expected first-run state for this skill (no profile yet, no drift logged yet) — never assume its absence is a file-system error, and never let a raw "file not found" surface to the user or appear as visible tool-call noise. Every FLOW below that reads a file follows this rule; it's stated once here rather than repeated in each FLOW's steps below, except where worth calling out explicitly for clarity.

This skill reads and writes exactly these data files:

```
~/.config/opencode/data/cognitive-profile/profile.json
~/.config/opencode/data/cognitive-profile/onboarding-preference.json
```

OpenCode's permission system is configured via `opencode.json`, not inside this `SKILL.md`. To avoid being prompted for approval on every read/write of these files, add the following to your `opencode.json` (see `permissions-snippet.json` in this skill's folder for the ready-to-use block):

```json
{
  "permission": {
    "external_directory": {
      "~/.config/opencode/data/cognitive-profile/**": "allow"
    }
  }
}
```

This is required because the data directory sits outside the project working directory, so OpenCode treats it as an `external_directory` by default (defaulting to `"ask"`). A bare `external_directory: "allow"` is sufficient — `edit` and `read` already default to `"allow"` everywhere, including inside an allowed external directory, so no separate `edit`/`read` rules are needed.

This skill must not read or write any path other than the ones declared above. Any other file operation follows OpenCode's normal permission flow.

## Relevant paths

| File | Path | Purpose |
|---|---|---|
| User profile (data) | `~/.config/opencode/data/cognitive-profile/profile.json` | Mutable state, read/written by this skill |
| Onboarding preference | `~/.config/opencode/data/cognitive-profile/onboarding-preference.json` | Records whether the user has declined profile creation, so consumer skills (e.g. explain) stop asking until the user explicitly requests a profile |
| JSON Schema (validation) | `~/.config/opencode/skills/cognitive-profile/schema.json` | Formal contract for the document |
| Onboarding questionnaire | `~/.config/opencode/skills/cognitive-profile/onboarding-questionnaire.md` | Onboarding statements |
| Drift evidence log | `~/.config/opencode/data/cognitive-profile/drift-log.jsonl` | Behavioural signals logged by consumer skills (e.g. explain) |

## Decision flow on activation

```
Does profile.json exist?
│
├─ NO  → run FLOW A: Initial creation
│
└─ YES → why was this skill triggered?
         │
         ├─ Another skill (e.g. explain) needs to read the profile
         │  → FLOW C: Read and hand off, no user interaction
         │
         └─ The user explicitly requests a reassessment
            → FLOW B: Reassessment
```

---

## FLOW A — Initial creation

1. Confirm `~/.config/opencode/data/cognitive-profile/` exists; create it if not.
2. Load the statements from `onboarding-questionnaire.md`.
3. Present the 1–5 agreement scale once, at the start.
4. Present the 10 Block 1 statements one at a time, or in small groups of 2–3, interleaving axes per the questionnaire's instructions (never show the A and B statement of the same axis consecutively; never reveal which axis or extreme a statement maps to).
5. Present the Block 2 questions (`background_context`).
6. Calculate, **showing every arithmetic step explicitly before writing any JSON** (do not skip straight to final numbers — mental arithmetic across five axes is error-prone, so each step must be worked out in full):
   - For each of the 5 axes: `score = 1 + ((agreement_B - agreement_A + 4) / 8) * 4`. Write out the substituted numbers, e.g. `agreement_A=2, agreement_B=5 -> score = 1 + ((5 - 2 + 4) / 8) * 4 = 1 + (7/8)*4 = 1 + 3.5 = 4.5`.
   - For each of the 5 pairs: `weight_B = (score - 1) / 4` and `weight_A = 1 - weight_B`. Write out the substitution, e.g. `score=4.5 -> weight_B = (4.5-1)/4 = 0.875 -> weight_A = 1 - 0.875 = 0.125`.
   - **Mandatory self-check, before moving to step 7**: for every one of the 5 pairs, explicitly add `weight_A + weight_B` and confirm the result is `1.0` (within 0.01). If any pair does not sum to 1.0, redo that pair's arithmetic — do not round or force it to look correct, find and fix the actual error.
   - If a code execution tool is available in the environment this skill is running in, prefer using it to perform this arithmetic rather than computing it inline in prose — this removes the risk of arithmetic slips entirely. If no such tool is available, the explicit step-by-step working above is mandatory.
7. Build the full JSON document per `schema.json`, with:
   - `update_history` containing a single entry: `{ "trigger": "initial_creation", "method": "full_questionnaire", "date": "<today>", "changes": null }`.
   - All axes set to `"confidence": "self-reported"`.
   - Each axis's `label` chosen from that axis's own fixed enum in `schema.json` (e.g. `concreteness` only accepts `theory-leaning` / `balanced` / `concrete-leaning`). **`label` must never be the name of a `cognitive_weights` key** (e.g. never write `"code_examples_first"` or `"diagrams"` as a label — those are weight keys, not axis labels). Note that with two integer 1–5 agreement answers, the score formula can only ever produce one of nine values: `1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0` — never anything else. Use the score to pick the label: score < 3.0 → the "A-leaning" enum value, score == 3.0 (the exact midpoint, a genuine 50/50 weight split) → `"balanced"`, score > 3.0 → the "B-leaning" enum value. Do not widen "balanced" beyond the exact midpoint — a score of 2.5 or 3.5 already carries a 62.5%/37.5% weight split and must be labelled as leaning, not balanced.
8. Validate the document against `schema.json` before writing, AND re-verify the five pairwise weight sums one final time against the actual numbers about to be written (not the earlier working — copy errors between steps 6 and 8 are a separate failure mode from calculation errors). If validation fails, fix it before saving — never save an invalid document.
9. Write the file. Do not ask for confirmation for this write (covered by the permission configuration above).
10. Confirm to the user in one brief, natural sentence that their learning profile has been saved, without showing raw scores (e.g. "Done — I now have a good sense of how you learn best. I'll use this to tailor explanations to you.").

## FLOW B — Reassessment requested by the user

1. Read the current `profile.json` (FLOW B is only reached when the decision flow has already confirmed it exists, so a direct read is fine here).
2. Check whether `drift-log.jsonl` exists before reading it — it may not exist yet if no consuming skill has logged a signal so far, which is normal and not an error. If it doesn't exist, proceed to step 3 with no drift evidence to prioritise. If it exists, read it (see "Observed evidence logging" below).
3. Generate 3–5 qualitative statements in plain prose (NO scores or technical labels shown), prioritising axes with drift evidence, or covering all axes if there is no specific signal. Example format:
   > "You've recently seemed to prefer seeing a code example before I explain the theory. How much do you agree with that?" → 1–5 scale.
4. For each response, apply:
   ```
   new_score = clamp(
     current_score + (user_agreement - 3) * 0.3,
     current_score - 0.5,
     current_score + 0.5
   )
   new_score = clamp(new_score, 1, 5)
   ```
5. Recalculate `cognitive_weights` for any axes that changed.
6. Update an axis's `confidence` to `"mixed"` if it was previously `"self-reported"` and there is now observed evidence supporting the change; to `"observed"` if it was already `"mixed"` and the change is confirmed again.
7. **Do all of this calculation in memory — do not write or patch `profile.json` yet.** Then summarise the practical effect of the changes in plain language, with no raw numbers (e.g. "Based on that, here's what I'd adjust: I'd lean a bit more toward showing you code examples before the theory, and use real-world analogies a little more than I currently do. Want me to save this?"). Ask directly and wait for a clear answer before doing anything else.
8. **If the user confirms** → append a new entry to `update_history` with `trigger: "user_requested_reassessment"`, `method: "confirmation_questionnaire"`, and the detail of each change in `changes`. Validate against `schema.json` and save. Then confirm briefly that it's been saved (e.g. "Done — saved.").
9. **If the user declines, or wants to adjust something first** → discard the calculated changes entirely (don't save a partial or modified version without redoing the calculation from their actual input) and don't touch `profile.json`. If they want to adjust a specific answer, take the new answer for that statement, recompute from step 4 for the affected axis only, and re-present the updated summary for confirmation again — still without writing anything until they confirm.

## FLOW C — Read for another skill (e.g. explain)

1. Check whether `profile.json` exists **before** attempting to read it (e.g. via a file-exists/list check, not a direct read-and-catch) — this is the very first call this skill makes on a brand-new install, so its absence is an entirely normal, expected outcome, never a file-system error to surface.
2. If it exists, read it and return the full document (`cognitive_profile`, `cognitive_weights`, `background_context`) to the consuming skill, with status `profile_found`. The user is not informed of this read operation — it is transparent, like any other configuration read.
3. If `profile.json` does not exist, check whether `onboarding-preference.json` exists **before** attempting to read it (e.g. via a file-exists/list check, not a direct read-and-catch). A single directory listing of `~/.config/opencode/data/cognitive-profile/` is enough to answer both this check and step 1's `profile.json` check at once — reuse that same listing here instead of issuing a second, separate check, and don't follow it with a direct read of `onboarding-preference.json` unless that listing already showed the file is actually there. Its absence on a first-ever run is the normal, expected case — not a file-system error — so the check must never surface a raw "file not found" error to the user or in tool output. Then:
   - If it doesn't exist → treat this exactly the same as "exists with `declined: false`" (see below) — return status `no_profile_no_decision` directly, without ever attempting to read a file you've already confirmed isn't there.
   - If it exists → read it and check its content:
     - `declined: true` → return status `declined_previously` to the consuming skill, with no further action. This skill does not re-ask the user and does not expect the consuming skill to ask either, unless the user explicitly requests a profile in that moment (e.g. "actually, let's set up that learning profile now") — in that case, treat it as a fresh explicit request and proceed to FLOW A, then update `onboarding-preference.json` to `declined: false` afterwards.
     - `declined: false` → return status `no_profile_no_decision` to the consuming skill. This tells the consuming skill it's appropriate to offer the user the choice (see "Offering profile creation" below) — this skill does not initiate that offer itself, since it has no way to interject in another skill's conversation; the consuming skill is responsible for presenting the offer at a natural point and then calling back into this skill with the user's answer.
4. This skill does not automatically assume it should create a profile just because another skill asked for one — that decision always routes through the user, either via the consuming skill's offer (status `no_profile_no_decision`) or by being skipped entirely (status `declined_previously`).

### FLOW C triggered directly by the user, not by a consuming skill

Everything above describes FLOW C as a back-end read serving another skill — that is the common case. But this skill can also trigger directly when the user's own phrasing names `cognitive-profile`'s data explicitly (e.g. "give me the raw cognitive_profile scores", "what's my concreteness score", "show me my profile.json"), without `explain` being involved at all. **The same data-sensitivity rules apply regardless of which skill's description happened to match the user's wording** — the protection must live here, in `cognitive-profile` itself, not only in whichever consuming skill usually asks for this data:

- **Never state a literal `cognitive_profile` axis score** (e.g. never say "concreteness: 4.5" or "your concreteness score is 4.5"), even if the user asks for it directly, explicitly, or repeatedly. These are self-reported values derived from a couple of 1–5 questionnaire answers, and stating them as precise numbers implies a degree of measurement accuracy the underlying data doesn't have — this is true regardless of who's asking or how directly they ask.
- When declining to state a raw score, **explain why** in plain terms rather than just refusing flatly — e.g. "I don't share the raw numbers behind that — they come from a handful of questionnaire answers, so a precise-looking score would be more confident than the data actually is. What I can tell you is the practical effect: it leans toward [plain-language description, e.g. 'preferring concrete examples over abstract theory']." Always offer this qualitative alternative; the refusal should never be a dead end.
- **`cognitive_weights` pairs are the same situation** — never state a literal weight value (e.g. never say "real_world_analogies: 0.9"), for the same reason; they're a direct mechanical transform of the same self-reported answers.
- **`proficiency_confidence` and `seniority_level_confidence` may be discussed in plain language** if asked directly: translate the 0–1 value into a qualitative sense of distance without stating the literal decimal.
- **`known_technologies[].proficiency` (the `learning`/`intermediate`/`expert` label) and `seniority_level` may be stated directly and plainly** if asked — these are categorical labels, not scores, and are the legitimate, earned output this skill exists to produce.
- This applies whether the user asks `cognitive-profile` by name, or asks in a way that happens to route to this skill directly rather than through `explain` — don't rely on the consuming skill's own description to catch a request that lands here instead.

### `onboarding-preference.json` structure

```json
{
  "declined": true,
  "date_declined": "2026-06-22",
  "declined_via_skill": "explain"
}
```

This file is only ever written by `cognitive-profile` itself, in response to a clear "no" from the user when a consuming skill has offered profile creation and relayed the answer back. A consuming skill must never write this file directly.

### Offering profile creation (guidance for consumer skills, e.g. explain)

When a consumer skill receives `no_profile_no_decision` from FLOW C, it should offer the user the choice once, at a natural point in its own flow (not interrupting something already in progress) — for example: "By the way, I don't have a learning profile for you yet — answering a short set of questions would let me tailor how I explain things to how you learn best. Want to do that now, or skip it for now?"
- If the user agrees → the consuming skill hands off to `cognitive-profile` to run FLOW A (initial creation).
- If the user declines → the consuming skill relays that decision back to `cognitive-profile`, which writes `onboarding-preference.json` with `declined: true`. The consuming skill then continues its own task without personalisation, exactly as if no profile existed.
- Either way, the consuming skill proceeds with its own task immediately afterwards — this offer should never block or stall the user's actual request.

## Observed evidence logging (for use by consumer skills)

Any skill that detects a possible cognitive drift signal (e.g. the user repeatedly asks for "the code first" despite `concreteness` being marked low) may log it, but **must not write directly to `profile.json`**. Instead, it should record the observation in a separate evidence file:

```
~/.config/opencode/data/cognitive-profile/drift-log.jsonl
```

Each line is a JSON object: `{ "date": "...", "axis": "concreteness", "signal": "...", "source_skill": "explain" }`.

This skill (`cognitive-profile`) is solely responsible for reading `drift-log.jsonl`, deciding whether it crosses the evidence threshold (minimum 3 consistent signals out of the last 5 logged sessions) and internally triggering an `automatic_drift_threshold` reassessment — without the user needing to request it, but always confirming the result with them before applying it (showing qualitative statements just as in FLOW B; never applying silent changes without user confirmation). As with every other file in this skill, check whether `drift-log.jsonl` exists before reading it; its absence simply means no drift evidence has accumulated yet, not an error.

By default, this skill ALWAYS confirms with the user before applying any score change, regardless of the trigger.

## Validation rules (summary — see schema.json for the formal detail)

- All `cognitive_profile` scores: range 1–5.
- All `cognitive_weights` values: range 0–1, and each opposite pair must sum to 1.0 (± 0.01 tolerance).
- `delta_max` per reassessment: ±0.5 over the previous score, never more.
- Never write a document that fails validation against `schema.json`.
- `additional_context` is an append-only array (previous entries are never deleted); if the user has nothing new to add, do not append an empty entry.

## Language

- The language of every interaction in this skill (questionnaire prompts, confirmations, reassessment statements) always follows the language of the user's most recent message in the current session.
- `background_context.is_english_native` and `response_language_variant` are used SOLELY to calibrate vocabulary complexity within whichever language the user is already using — never to decide which language to respond in.
- `response_language_variant` only ever holds short locale-style codes (e.g. `{ "en": "en-GB" }`), never prose instructions about tone or vocabulary. Any guidance about *how* to simplify vocabulary belongs to the `is_english_native` boolean and this skill's own behaviour — not to a free-text value inside `response_language_variant`.