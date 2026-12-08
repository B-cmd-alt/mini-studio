# Photo bench: the same four clips on five models

Run on 2026-12-07 to find out what this studio was missing for films made from a user's own photographs, and to
set the limits in `src/workflows/measure.ts` and the prompt wording in `src/workflows/reel.ts`.

## The tasks

Five landscape and close-up photographs, 3:4. Four clips were asked of every model, with the same prompt each time:

| Task | Kind | From | What was asked |
|---|---|---|---|
| A | hold | a temple roof corner in front of a misty peak | locked camera, mist drifts, leaves tremble, the roof does not change |
| B | hold | branches heavy with persimmons | locked camera, branches sway, one leaf falls, no fruit moves or vanishes |
| C | travel | a sea of clouds, to the temple roof | one camera move down through the cloud, ending on the second photograph |
| D | travel | the persimmons, to flowers in a rock crack | one camera move down the trunk and through a stone opening: two places with nothing in common |

A hold is given the photograph as its first frame. A travel is given one photograph as its first frame and the
other as its last.

## The numbers

Read by `measureClip`. Start and end are how far the first and last frame are from the photograph they were to
match; motion is the typical change from one frame to the next; drift is how much of the frame differs between the
first frame and the last. All are a percentage of the black-to-white range, on a 64 x 64 grey copy of each frame.

| Model, through | Size | A start / motion / drift | B start / motion / drift | C start / end | D start / end | One clip costs |
|---|---|---|---|---|---|---|
| MAGI-2, Higgsfield | 1248 x 1664 | 1.1 / 0.06 / 2.0 | 1.8 / 0.10 / 0.8 | 0.7 / 1.8 | 1.8 / 1.5 | 12.5 to 15 of its credits |
| Cinema Studio 3.0, Higgsfield | 1248 x 1664 | 1.0 / 0.09 / 0.8 | 1.4 / 0.14 / 0.4 | 0.5 / 0.8 | 1.4 / 1.4 | 65 to 78 of its credits |
| Kling 4.0, OpenArt | 1244 x 1660 | 0.5 / 0.15 / 4.7 | 0.8 / 0.16 / 1.6 | 0.3 / 0.6 | 1.1 / 1.1 | 500 of its credits |
| Veo 3.1 Lite, OpenArt | 1080 x 1920 | 0.8 / 0.13 / 0.4 | 0.7 / 0.43 / 1.6 | 0.5 / **4.1** | 0.7 / 0.9 | 180 of its credits |
| Veo 3.1 Lite, this studio | 1080 x 1920 | 0.7 / 0.22 / 4.3 | 0.7 / 0.33 / 1.6 | 0.4 / **5.0** | 0.6 / **8.2** | $0.30 |
| Seedance 2.5, this studio | 834 x 1112 | 1.0 / **0.04** / 0.4 | 3.2 / 0.13 / 0.4 | 0.5 / 1.1 | 3.2 / 2.7 | $1.18 |

No clip had a cut. Bold is what `clipProblems` reports.

## What the eye saw

- **Every model holds a camera still when told to in so many words.** "Static locked-off shot, the camera does not
  move at all", then what moves, then what must not change. No hold drifted.
- **Holds differ in how much they dare to move.** Kling moved the most (a whole cloud bank rolls through the valley)
  and Seedance the least: its task A is almost a still, and the motion number says so (0.04, under the 0.05 limit).
  MAGI-2 and Cinema Studio move little but keep every fruit and tile in place.
- **Landing on the last photograph separates the models.** Kling, Cinema Studio, MAGI-2 and Seedance end within
  3% of it. Veo 3.1 Lite arrives at the right composition but not the right picture: the mist sits elsewhere, or
  the dark edge of the stone opening is still in frame. That is 4% to 8% off, visible as a jump if the next clip
  starts on the real photograph.
- **A travel between unrelated places works when something physical crosses the lens.** The first attempt at
  another pair said "the fog brightens and colour returns" and came back as a dissolve with a double exposure.
  Rewritten as "dark out-of-focus leaves sweep across the lens", it became a camera move. All five models then
  made task D as one take: down the trunk, behind a rock, out through an opening.
- **Cinema Studio rushes the middle.** Its task D reaches the second place in the first third and sits there.
  Kling invents the most on the way (a grassy slope that is in neither photograph), which reads as travel.
- **Veo only makes 16:9 and 9:16.** A 3:4 photograph has to be cut to 9:16 first, and loses a quarter of its width.
- **Some generators repeat the last frame.** MAGI-2 does (the "tail" measurement), which stutters at a join.

## What it changed here

| Found | Change |
|---|---|
| A clip could start from a picture but not end on one, so no travel could be made at all | `lastFrameAssetId` on a video request, `lastFrame` on a model, `--last-image` on the CLI, `last_frame_asset_id` over MCP |
| Only 16:9, 9:16 and 1:1 existed | 4:3 and 3:4, with frame sizes worked out from the ratio in one place |
| The catalog listed two video models, and said Veo 3.1 Lite could not take a last frame when it can | Seven video models, read from the vendor's list; token-billed Seedance priced with a margin so the hold covers the bill |
| Each photograph was cropped by hand to the model's frame | `fitPicture`: a reel cuts each photograph to the model's exact frame. Its clips started 0.2% to 0.4% off; the hand-cropped ones on the same model, 0.4% to 0.8% |
| Whether a clip landed on its photograph was found by watching it | `measureClip` and `clipProblems`, as `studio clip check` and the `check_clip` tool |
| A miss meant asking again by hand | `--retakes`: a clip that fails its check is made again and the better take is kept |
| Clips were joined with hard cuts, and a repeated last frame stuttered | Joins for a reel drop each clip's last frame and fade 0.4 s into the next |
| The prompt wording that worked lived in a chat log | `holdPrompt`, `travelPrompt` and the planner's instructions in `reel.ts` |

The first reel made with the result: three photographs, Veo 3.1 Lite at 720p, prompts written by the planner from
the photographs, one retake allowed. Five clips, none failed its check, both travels ended within 2.1% of their
photograph, 70 credits charged against 72 quoted, a 22 second film in one take.

## What is still open

- The limits come from 24 clips of one set of photographs. They should be checked on portraits and on interiors.
- Nothing measures a dissolve. A clip that cross-fades from one photograph to the other passes every check here.
- Kling 4.0 and MAGI-2, which land best, are not served by OpenRouter. They are now in the catalog through a
  second vendor, WaveSpeedAI (`vendors/wavespeed.ts`, on with `WAVESPEED_API_KEY`). That provider is written from
  the vendor's documentation and tested against a stand-in for it; it has not made a clip yet, so the two models
  have no row of their own in the table above. The rows for them there were made in OpenArt and Higgsfield.
- A reel is a CLI command. The director in the chat cannot make one yet. An agent that uses the studio over MCP
  can build one clip by clip with `generate_video` and `check_clip`.
