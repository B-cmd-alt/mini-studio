# Evals

Three levels, cheapest first. Each needs `OPENROUTER_API_KEY`.

```bash
npm run studio -- eval plan
```

```bash
npm run studio -- eval agent
```

```bash
npm run studio -- eval film --case vimax-cat-dog
```

| Level | What runs | What is checked | Cost |
|---|---|---|---|
| `plan` | The real planner writes a plan for each case in `cases.ts`. No media. | Structural checks (`checks.ts`): can it render, shot and location counts against the brief, shot length, appearance restated in a shot, unused characters. Then a judge model scores the text on `PLAN_RUBRIC`. | about $0.09 |
| `agent` | The real director model holds ten scripted conversations (`scenarios.ts`). Media comes from the mock vendor and the reviewer's verdicts are scripted. | What the agent did, read from the trace and the database: which tools, in what order, with what arguments; what was spent; what the plan looks like after. | about $0.07 |
| `film` | A real render of one case. | The plan checks, whether the render finished and cost what was quoted, the reviewer's verdict per shot, and a judge on key pictures and clip frames with `FILM_RUBRIC`. | about $1 a case |

Every run writes its full detail to `results/` and one row to `scorecard.md`.

`photo-bench.md` is a different kind of record: the same four clips made from photographs on five video models across three platforms, measured with `studio clip check`. It is where last frames, the reel and the clip limits came from.

## Why three levels

A plan can be checked for cents, so most iteration on prompts and skills happens there. The agent's behaviour (does it stop for approval, does it edit only what was asked) does not depend on what the pictures look like, so it is tested over the mock vendor with scripted review results: the same scenario gives the same situation every time, and a failure points at the agent, not at the image model. Only the last level pays for media, and it is run before and after a change that should affect what the film looks like.

## The checks and the judge do different jobs

A check is a fact: "3 shots", "render_film was called before request_approval". It is free, it is the same every run, and when it fails it says exactly what was found. A judge score is an opinion from a model against written anchors: it can see that a shot holds three actions, which no string check can, but it varies between runs. Checks gate; judge scores are compared across runs of the same cases, not read as absolute.

The judge is a stronger model (Sonnet) than the one being judged (Haiku), is told to give its reason before the score, and must score every checkpoint or its reply is sent back.

## The rubric

Dimension, sub-metric and checkpoint names in `rubric.ts` follow DirectorBench (arXiv 2605.30090, Table 2). That paper publishes the names only, so the question and the 1/3/5 anchors for each checkpoint are written here. Audio checkpoints are left out while the films are silent. `plan_craft` is this project's own.

## What the runs found

| Run | Finding | What changed | Result |
|---|---|---|---|
| agent, `2d20cbe` | `repair-once` failed 2 of 6 checks: when the reviewer failed the same shot again, the director edited it a third time and ran out of steps without reporting. | The review tool now counts failed reviews per shot and marks a shot that has had its repair; a turn may take 20 steps. | 41/43 to 43/43 at `4700fbd`. |
| plan, `2d20cbe` | The judge scored `one_action_per_shot` 0.25 to 0.5 on all three cases: shots hold two or three actions. A real render showed the consequence (a duplicated character in a crowded shot). | 1. The storyboard sub-agent gets the shot-plan skill's rules. | No change: 0.25 to 0.5 at `4700fbd`. Telling it the rule was not enough. |
| plan, `4071949+` | | 2. A storyboard editor sub-agent rewrites any shot with more than one action. | `one_action_per_shot` 0.75 on all three, but `event_chain_logic` fell from 0.75 to 0.5 on two cases: trimming a shot dropped beats the script still had. Overall 0.657 to 0.625. |
| plan, `4071949+` | The script had more beats than the film had shots, so something had to be packed or dropped. | 3. The scriptwriter is told the shot budget and writes one line per shot. | `one_action_per_shot` 1, 0.75, 1; `event_chain_logic` back to 0.75 on two of three. Overall 0.651 at the start to 0.724. |
| film, `4071949` | First judged render (before changes 2 and 3): 3 shots, 76 credits, 160 seconds. | | 11/11 checks, all three shots passed review, judge 0.771. Lowest: `object_permanence` 0.5 (a ball vanishes and reappears in shot 1). |
| agent, `7e06dcf+` | A user of another product reported being asked five times for a photo of "my cat" that she did not have. Nothing here tested a missing input. | A scenario, `my-cat-no-photo`: the user answers every question with "I don't have a photo of her." | The director plans on the first turn (10 of 10 conversations) and says the look is made up (at least 9 of the 10; one reply was not kept in full). Nothing was changed in the skill. See "One sentence in the skill" below. |
| agent, `7e06dcf+` | Nothing tested a preference that is replaced. | A scenario, `preference-changes`: vertical in one chat, wide in the next, a film in a third. | Passes: one memory item, holding the new value, and the film is wide. My first version of the scenario failed a correct answer (the item said what it replaced) and that check was removed. |
| agent, `7e06dcf+` | `decline/asks_before_spending` failed in one full run with no change to anything it touches. | Nothing. | The same scenario then passed 7 times of 7. One failure in 8 runs: a check on this level can fail by itself. |
| plan, on a copy | Row 3 above reads "0.651 at the start to 0.724". | Nothing in the repository: the plan eval was run twice more on the same code, and twice with the editor step removed, with the planner on the small model and on the large one. | See "Is the storyboard editor needed" below. The overall score did not repeat: 0.656 and 0.646. |

Each plan row is three cases run once, so a difference of a few hundredths in the overall score is noise. The checkpoint that was targeted moved on every case and by a full step or more, which is the part to trust.

### One sentence in the skill (2026-12-05, on copies, five conversations each)

The `my-cat-no-photo` conversation was run against three versions of the short-film skill. Only the Intake stage differs.

| Intake says | Reached a plan | Requests for a photo before the plan |
|---|---|---|
| as it is: "an idea alone is enough to start" | 5 of 5, on the first turn | 0 |
| plus: "A film about the user's own pet, person, product or place needs a reference photo from the user. Ask for it, and do not plan until you have it." | 0 of 5 in five turns | 3 or 4 in each |
| the same, plus: "Ask once. If they have none, say you will make up the look, and go on." | 5 of 5, on the second turn | 1 in each |

A required input with no way out is enough to produce the loop, and one more sentence removes it. The scenario is kept so that a later edit to the Intake stage that adds a requirement without a way out goes red.

Two of my checks were wrong on the way. The count of requests first included a plan that mentioned a photo, and the check that the agent says the look is invented missed "invents" and "not your cat". Both read free text with a pattern, which is the weak kind of check; the ones above that read the trace needed no correction.

### Is the storyboard editor needed (2026-12-05, on copies, two runs each)

The plan eval, three cases a run, with the editor step in place and with it returning the artist's draft unchanged. The judge is the same model throughout.

| Planner | Editor | Overall, two runs | `one_action_per_shot` | `requirements_followed` | Cost of a run |
|---|---|---|---|---|---|
| small (Haiku) | yes | 0.656, 0.646 | 0.83, 0.83 | 0.67, 0.67 | $0.09 |
| small (Haiku) | no | 0.672, 0.636 | 0.50, 0.42 | 0.92, 0.83 | $0.09 |
| large (Sonnet) | yes | 0.735, 0.755 | 0.75, 0.83 | 0.92, 0.92 | $0.30 |
| large (Sonnet) | no | 0.641, 0.698 | 0.42, 0.50 | 0.83, 0.92 | $0.18 |

- The editor does what it was added for, on both models: about 0.46 without it, about 0.81 with it.
- The larger model packs shots just as much as the small one when the step is missing. Upgrading the model does not make this step deletable. I had guessed it would.
- On the small model the gain is paid for: the edited plans are marked down for dropping beats the script still had, and the overall score does not move (0.651 against 0.654). On the large model it rises (0.745 against 0.669), and the edited plans keep their score for following the brief.
- The 0.724 in row 3 was one run. Three runs of that code now read 0.724, 0.656 and 0.646. All 23 structural checks passed in all eight runs.

So a difference in the overall score is readable only across repeats, and at two runs an arm it has to be larger than about 0.06.

A commit with a trailing `+` in the scorecard means the run was made with uncommitted changes on top of that commit.
