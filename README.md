# Mini studio

A small chat-driven video studio: type an idea, get a script, a cast, a storyboard with key pictures, approve the quoted cost, get a stitched film, then change one shot and only that shot is redone.

Built as a study of how an agent product for creative work fits together: model vendors, async generation jobs, credits, a planning agent, an MCP server, a CLI, skills, evals.

![System diagram. Three ways in: the web app, the command line and Claude Code over MCP. The web app and the chat command talk to the director agent; the other commands and the MCP server call the workflows directly. Workflows turn every picture and clip into a job with a reserved price, and jobs go to a vendor: mock, OpenRouter or WaveSpeed. The plan, the jobs, the credit ledger and the chats are kept in SQLite, media files on disk. Spending waits for the user in three places: the director's approval, the amount passed over MCP, and the budget every job is checked against.](docs/system.svg)

Three ways in, one set of functions underneath. Read it top to bottom: whoever directs (the built-in agent, or your own over MCP) calls the workflows, a workflow turns each picture and clip into a job, and a job goes to a vendor. The orange parts are where spending waits for a person. [How it is put together](#how-it-is-put-together) names the file behind each box.

**Made with it:** *Catch.*, a three and a half minute animated film generated from five photographs, at [bb.style/photography.html](https://bb.style/photography.html). Every shot starts and ends on a picture composed over a real photograph (`picture compose`), each clip is measured against those pictures before it is kept (`clip check`), and the film is joined from clips made on three platforms (`clip join`).

## Run it

Needs Node 22.18 or newer. There is no build step: Node runs the `.ts` files directly. `ffmpeg` is needed to join clips into the final cut.

```bash
npm install
```

```bash
npm run check
```

Everything works offline on a free mock vendor (placeholder pictures, plain colored clips, a fixed three-beat story):

```bash
npm run studio -- film plan "A cat and a dog are best friends and meet a new cat" --shots 3
```

```bash
npm run studio -- film render <project-id> --yes
```

With an OpenRouter key the same commands use real models (Claude Haiku for planning, Seedream for pictures, Veo 3.1 Lite for clips). A three-shot, 22-second film costs about 80 credits ($0.80) and takes about two minutes.

```bash
export OPENROUTER_API_KEY=...
```

Kling 4.0 and MAGI-2 are not on OpenRouter. A WaveSpeedAI key adds them beside the others, as `kwaivgi/kling-v4.0` and `sand-ai/magi-2`:

```bash
export WAVESPEED_API_KEY=...
```

`npm run studio -- --help` lists every command.

### Talk to the director

```bash
npm run studio -- chat
```

Type an idea. The director plans the film, shows it, takes changes, and stops to ask before spending. `/approve` answers the quote; it then renders, has a reviewer look at every shot, and reports. For scripts, one turn at a time:

```bash
npm run studio -- chat --message "A cat and a dog are best friends and meet a new cat. Three shots."
```

```bash
npm run studio -- chat --run <run-id> --approve
```

```bash
npm run studio -- trace <run-id>
```

`trace` prints every model call, tool call and sub-agent of the chat as a tree, with time, tokens and cost.

### A film from your own photographs

```bash
npm run studio -- reel a.jpg b.jpg c.jpg --model google/veo-3.1-lite --prompts reel.json
```

A reel rests on each photograph while only what would naturally move in it moves, then travels to the next in one camera move that starts on one photograph and ends on the other. The command shows the clips, their prompts and the price, and makes nothing until `--yes` is added. `--prompts` names a file: if it is not there, the planner looks at the photographs and writes what moves in each and how the camera gets to the next; edit the file and run again.

Each photograph is first cut to the shape the model makes (Veo only makes 16:9 and 9:16; Seedance, Wan, Kling and MAGI-2 also make 3:4 and 4:3). Each finished clip is measured against the photographs it was to start and end on, and `--retakes 1` lets a clip that fails be made once more. The clips are joined with short fades, so the film plays as one take. Running the same command again pays only for what is missing.

```bash
npm run studio -- clip check clip.mp4 --image first.png --last-image last.png --kind travel
```

```bash
npm run studio -- clip join 01.mp4 02.mp4 03.mp4 --fade 3 -o film.mp4
```

`clip check` runs the same measurements on any clip, from any tool, and `clip join` makes one film from clips made anywhere: each cuts to the next unless `--fade` names it (counted from 1) to fade in. Platforms differ in more than price: given the same first and last picture, one keeps the picture as it is and another redraws it a little smaller and softer, so a film cut from several of them needs its clips checked against their pictures before they are joined. `evals/photo-bench.md` is where the limits and the prompt wording come from: the same four tasks run on five models across three platforms.

### A story told over photographs

A reel works out its own clips. A story has to be told each one: who is where at the start of the shot, where they are at the end, what happens in between. That is a board, and it is made in two steps.

```bash
npm run studio -- picture compose roof.jpg --crop 0.34,0.58,0.30 --layer beast.png@0.62,0.78,0.11 --layer persimmon.png@0.93,0.78,0.11 -o 21-start.png
npm run studio -- board story.json --only 06,08 --yes -o out/
```

`picture compose` lays drawn figures over a photograph by arithmetic: each `--layer` is a figure, where its foot stands and how tall it is, as fractions of the frame. The photograph keeps every pixel and the figure is the size it was told to be, which an image model asked to "add this character" does not promise. A figure on a clear background is used as it is; one drawn on plain paper, white or dark, has the paper taken out. Cloud and smoke are drawn pale on dark paper and marked `mist` (`cloud.jpg@0.4,0.6,0.1,mist`): how bright a pixel is then says how much cloud is there, so a thin wisp stays thin instead of turning into grey paint.

`board` reads a file of shots. Each names the picture it starts on, optionally the one it ends on, what happens, for how many seconds, whether the camera is `locked` or `moving`, and whether it follows the shot before it with a `cut` or a `fade`:

```json
{
  "videoModel": "bytedance/seedance-2.5",
  "aspectRatio": "3:4",
  "style": "The photograph stays a photograph. The two figures are hand-drawn in ink wash.",
  "shots": [
    { "id": "06", "first": "06-start.png", "last": "06-end.png", "prompt": "It throws the ball of cloud. Nobody catches it.", "seconds": 8 },
    { "id": "08", "first": "06-end.png", "last": "09-start.png", "prompt": "The camera follows the ball down through the cloud.", "seconds": 6, "camera": "moving", "join": "fade" }
  ]
}
```

Shots are checked, retaken and paid for once, exactly as a reel's clips are. `--only` makes a few shots and joins nothing, for trying them before paying for the whole film; `--model` runs the same board on another model.

### The web app

![The web app: chat with the director on the left, the film on the right](docs/web.jpg)

Two processes: the studio's HTTP API, and a Next.js front end that talks to it.

```bash
npm run studio -- serve
```

```bash
cd web && npm install && npm run dev
```

Then open http://localhost:3000. Chat on the left; on the right the plan appears as cards, and pictures and clips fill in as they render. The cost is shown on an approval card before anything is spent. "Show what the agent did" prints the trace of the chat. Without a key it runs on the offline director and mock media, so the whole flow can be tried for free; `STUDIO_VENDOR=mock STUDIO_CHAT=real` gives a real director over free placeholder media.

### Use it from Claude Code, over MCP

`.mcp.json` registers the studio as an MCP server, so Claude Code started in this folder gets its tools (plan_shots, get_film, update_shot, quote_film, render_film, review_film and the single-generation tools). The skills in `skills/` tell an agent how to use them.

```bash
npm run studio -- mcp
```

```bash
npm run studio -- mcp --http 3333
```

The first serves on stdin/stdout, which is what `.mcp.json` uses. The second serves at `http://127.0.0.1:3333/mcp`; set `STUDIO_MCP_TOKEN` to require a bearer token.

### Evals

```bash
npm run studio -- eval agent
```

Runs ten scripted conversations against the real director model over the mock vendor and checks what the agent did, for about seven cents. `evals/README.md` explains the three levels and what the first runs found.

## How it is put together

```
src/
  domain/      types.ts     the data model
               schema.sql   the tables
               store.ts     all SQL; the rest of the code never sees a row
               assets.ts    media files on disk, named by content hash
  vendors/     types.ts     Model and Provider: the interface every vendor implements
               catalog.ts   the models, what they can do, what they cost
               drift.ts     where the catalog no longer agrees with the vendor's own list
               registry.ts  model id -> provider
               openrouter.ts, mock.ts
               wavespeed.ts Kling 4.0 and MAGI-2: pictures uploaded first, a job sent once
  jobs/        status.ts    the creation state machine
               credits.ts   quote, reserve, settle, refund on a ledger
               creations.ts create -> advance -> wait, recover after a crash
  llm/         types.ts     ChatModel: the interface the planners and the agent use
               openrouter.ts, scripted.ts (tests), offline.ts (no key)
               structured.ts JSON output checked with zod, one repair round
  workflows/   plan.ts      idea -> script -> storyboard
               film.ts      what is stale, what it costs, approve, render, final cut
               edits.ts     changes to a plan
               reel.ts      photographs -> holds and travels -> one take
               board.ts     a storyboard of prepared pictures -> one clip per shot -> cuts and fades
               compose.ts   drawn figures laid over a photograph, which keeps its pixels
               measure.ts   numbers read off a clip: starts and ends on its pictures, moves, no cut
               ffmpeg.ts    joins the clips, with a fade or a cut at each join; cuts a picture to a frame
  agent/       loop.ts      ask the model, run its tool calls, feed results back, repeat
               tools.ts     tool registry: schema-checked arguments, errors returned to the model
               context.ts   what the model is shown of a long conversation
               prompt.ts    instructions + the film's current state, rebuilt before every call
               director.ts  the director's tools (thin wrappers over workflows/)
               skill-tools.ts load_skill, read_skill_reference
               review.ts    reviewer sub-agent: one per shot, in parallel, with its own context
               session.ts   a chat as a saved run: send, approve, decline, resume
  api/         server.ts    the HTTP API for the web app; agent turns answer as an event stream
  mcp/         tools.ts     the studio as MCP tools
               server.ts    stdio and stateless HTTP transports
  obs/         trace.ts     spans for model calls, tool calls and sub-agents
  cli/         main.ts
  skills.ts    loads skills/
  views.ts     what the CLI, MCP and web return for a creation and a film
  studio.ts    wires it all together
web/           Next.js app: app/page.tsx (chat), app/board.tsx (the film), lib/api.ts (typed client)
skills/        short-film/, shot-plan/: SKILL.md plus references/
evals/         cases, checks, rubric, judge, scenarios, runner, scorecard
test/          node --test, on the mock vendor and a scripted model
```

The CLI is a thin layer over the functions in `jobs/` and `workflows/`. The MCP server and the agent's tools call the same functions.

## How the agent works

**Loop.** `runAgent` sends the conversation and the tool list to the model, runs the tool calls it returns, appends the results and repeats, until the model answers in plain text, a tool needs the user, or the step limit is reached. Read-only calls in one step run in parallel; calls that change state run one at a time in the model's order.

**Tool errors go back to the model.** Unknown tool, bad JSON, arguments that fail the schema, a tool that throws: each becomes an error result with a code and a message. The model reads it and corrects the call. The loop itself never throws because of something the model did.

**The plan is not in the conversation.** It is rows in the database. Before every model call the system prompt is rebuilt with the film as it is now: script, cast, each shot and whether its picture and clip are missing, stale or ready, what is out of date and what updating costs. So old tool results can be dropped from the context without losing anything, and a chat resumed after a crash sees the truth, not its memory of it.

**Context.** Tool results older than the last six shrink to a one-line stub. If the conversation is still too long, whole turns are dropped from the start, cut at user messages so a tool call is never separated from its result. The stored conversation is never changed; only what is sent.

**Memory across sessions.** `remember` saves a fact under scope `user` (seen in every later chat) or `project`. Both are part of the state shown before every call.

**Sub-agents.** Planning is three of them in a row: a scriptwriter who is told the shot budget and writes one line per shot, a storyboard artist who turns the lines into shots, and a storyboard editor who rewrites any shot that holds more than one action. Each gets only what it needs and returns structured output checked against a schema. The reviewer runs once per shot, in parallel, each with a fresh context holding one storyboard entry, the key picture, three frames of the clip and the character references. The director sees only the verdicts.

**Approval is a pause, not a tool the model can pass.** `request_approval` computes the quote, records it as pending and ends the turn. Only `approve`, called by the code that talks to the user, raises the budget. In auto mode the same tool approves without asking when the total stays under a limit the user set, and that check is in code too.

**Skills.** `skills/short-film/SKILL.md` is the director's procedure and is part of its system prompt. Other skills appear there only as a name and a description; `load_skill` and `read_skill_reference` fetch the body and the reference files when the task calls for them. The storyboard sub-agent gets its rules from the shot-plan skill too, so the rules have one source. A test checks that every tool a skill names exists.

**Every step is saved.** The conversation is written to the run row after each step, at a point where every tool call has its result. The next message can come from another process.

## Decisions and what they cost

**One credit is one cent, and the balance is a ledger.** A request reserves its quoted price when it is accepted, then either settles (charge the real cost, return the rest) or refunds. Two unique indexes make a repeated settle or refund a no-op, so a retry cannot charge twice. Cost: every charge is two rows instead of one number to update.

**A creation is a row with a status, advanced one step at a time.** `advance` submits or polls and writes the result before returning, so a process that dies loses nothing and `recover` picks the open ones up. Cost: jobs only move while some process is calling `advance`; there is no background worker. For one user that is fine. With many users this becomes a queue and a worker, and the provider's webhook replaces polling.

**A failed submit is retried only when the vendor says nothing was created.** A 5xx on a video submit does not say whether the job exists, so it is reported as failed instead of sent again. Cost: an occasional job that would have worked on a second try needs a person to ask again. The alternative is paying twice for some clips.

**Rendering is a build system.** Each picture and clip stores a hash of the inputs it was made from. A step is stale when today's hash differs. Editing shot 4 re-renders shot 4; changing a character re-renders the shots that character is in. The hash is also the idempotency key, so a step paid for before a crash is found again. Cost: the hash has to cover every input that matters, and a prompt-template change makes everything stale.

**A clip is measured before a person looks at it.** A clip that was told to end on a photograph and did not, a "locked" camera that drifted, a cut in the middle of one take: these are facts that can be read off the pixels for free (`measure.ts`), and they are what decides whether a reel joins cleanly. Cost: the numbers say nothing about whether the clip is beautiful, and the limits come from 24 clips of one set of photographs; they are a gate before the eye, not a replacement for it.

**The model cannot approve its own spending.** A project has a budget. Only `approveFilm` raises it, and that is called by the code that talks to the user. Every creation in a project is checked against the budget, so no tool call can exceed what was approved.

**Planning output is constrained by the schema.** The storyboard schema lists the film's character and location names and the clip lengths the video model supports as enums. A reply that invents a character does not pass; the model gets the problem back once.

**SQLite through `node:sqlite`, no ORM.** Zero dependencies and synchronous calls, which makes transactions trivial. Cost: one writer at a time, and `node:sqlite` is still marked experimental. The SQL is plain enough to move to Postgres.

**Left out on purpose.** No queue or background worker, no ORM, no agent framework, no sign-in, no payments, no timeline editor. Narration and music are not built.
