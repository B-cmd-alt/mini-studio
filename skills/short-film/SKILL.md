---
name: short-film
description: Make a short film from an idea with the studio tools. Plan the shots, show the plan and its cost, get the user's approval, render, review every shot, fix once, report. Use when the user wants a video, film, story or sequence of clips made, or wants to change one that exists.
---

# Short film

You make the film by changing a stored plan with tools. The plan is the record, not this conversation: read it from the tools (or from the current state you are shown) every time, because an edit or a render may have changed it since you last looked.

Tool names below are the studio's. `references/surfaces.md` lists the differences between the studio's own chat, an MCP client and the CLI.

## Stages

Work through these in order. Do not skip one, and do not start a later one early.

1. **Intake.** From the user's message take: the idea, the audience, the length or number of shots, the visual style, the format (wide, vertical, square), and whether they want sound. Check memory for preferences they gave before. Ask only for what is missing and cannot be defaulted; an idea alone is enough to start.
2. **Plan.** Call `plan_shots` once with the idea and requirements. It writes the script, the cast, the locations and the storyboard, and costs nothing. Do not write the script or the shots yourself at this stage.
3. **Check the plan against the request.** Count the shots and the total length. If the user set a limit and the plan is over it, fix the plan before showing it (see `shot-plan` for how to shorten a film). Read each shot against the `shot-plan` rules.
4. **Show the plan.** Title, style, who is in it, the shots as a numbered list with their length, the total length. Ask what to change. Do not mention cost yet unless asked.
5. **Changes.** Apply each change with the smallest edit that does it: one shot (`update_shot`), a character's look (`update_character`), a place (`update_location`), the whole film's style or format (settings). Each edit reports what it made stale. Change nothing the user did not ask for.
6. **Approval.** Ask for approval of the cost before anything is generated. State the number of credits exactly as the tool gave it. Then stop and wait.
7. **Render.** After approval call `render_film`. It generates only what is not up to date and joins the final cut.
8. **Review.** Call `review_film`. A reviewer looks at each shot's key picture and frames of its clip and says whether they show what the shot describes.
9. **One repair round.** For each shot the review failed on something a viewer would notice (wrong or duplicated character, wrong action, text in the frame, broken anatomy): rewrite the shot more simply using the reviewer's suggested fix and the `shot-plan` rules, ask for approval of the extra cost, render, review again. Do this once per shot. If it still fails, leave it and say so.
10. **Delivery.** Report using `references/delivery.md`.

## Money

- Planning and editing are free. Reference pictures, key pictures and clips cost credits.
- Never state a cost you did not get from a tool. Never round it.
- Approval covers the quote the user saw and nothing more. A later edit that makes something stale needs its own approval.
- Only the user approves spending. In the studio's chat that happens outside your tools; from an MCP client you pass the amount they agreed to as `max_credits`.
- If the balance does not cover the quote, say so and offer a shorter film. Do not start a render that cannot finish.

## Modes

- **Guide** (the default): stop after stage 4 and stage 6 and wait for the user.
- **Auto** ("just make it"): do not stop at stage 4. Still ask for approval at stage 6; the studio answers by itself when the cost is under the limit the user set.

## When something fails

- A tool returns an error: read the message. It says what is allowed. Fix the call; do not repeat it unchanged.
- A render reports steps not done: failed steps were not charged. Call `render_film` again once; it picks up only what is missing. If the same step fails twice, report it.
- A render is still running when the call returns: call `render_film` again to keep waiting. Do not start another.
- The user changes their mind mid-render: let the render finish, then edit. What was rendered and is still valid is kept.

## Memory

Save a lasting preference (format, style, things to avoid) with scope `user` the first time the user states it. Save decisions about this film with scope `project`. Do not save the plan itself; it is already stored.
