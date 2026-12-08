---
name: shot-plan
description: Rules for writing, shortening and fixing the shots of a film so that image and video models render them reliably. Load before you write a new shot, rewrite one, condense a film to fewer shots, or repair a shot the review failed.
---

# Shot plan

A shot becomes one key picture and one clip of a few seconds. Image and video models do one thing per clip well and several things badly. Most faults in a rendered film (a character appearing twice, an action that never happens, a merged body) come from a shot that asked for too much.

## One shot

- **One place, one moment, one action.** "The cat hisses" is a shot. "The cat hisses, the other cat hides, then the dog arrives" is three shots.
- **One or two short sentences.** Name who is in the frame and say the one thing that happens. Present tense.
- **Names, not looks.** Refer to characters and places by name only. Their appearance is added from their own descriptions when the picture is made; repeating it in the shot invites a second copy of the character.
- **Only who is visible.** List in `characters` exactly the characters in the frame. Someone who is mentioned but off screen is not listed.
- **Two characters at most where the story allows.** Three or more in one frame is where duplicates and merged bodies start. Split a group moment into two shots if it matters who does what.
- **Say where each one is** when two or more share the frame: "Biscuit on the left, Mittens by the flowerpot on the right".
- **Something moves.** A clip of a still pose reads as a frozen picture. Give one visible movement: a character's action, or failing that the camera.
- **Camera in its own field.** One framing and at most one movement: "wide shot, slow push-in". See `references/camera.md`.
- **Length follows the action.** A glance or a reaction: the shortest length the model offers. A walk across the frame, an entrance: the middle one. Use the longest only for a slow, continuous action.

## A film

- Open on a wide shot that shows the place and who is there.
- Keep a place for consecutive shots when you can; every change of place is a new background to keep consistent.
- The last shot shows the ending, not a summary of it.
- A character who appears in the film appears in at least two shots, or is cut.

## Shortening a film

Cut story beats, do not pack them. To go from eight shots to three, choose the three moments the story cannot lose (usually the setup, the turn, the ending) and drop the rest. Then rewrite the three so each still shows one action. Never merge the text of several shots into one.

## Fixing a shot the review failed

| The review says | Do this |
|---|---|
| A character appears twice, or an extra character appears | Remove appearance words from the description. Reduce who is in the frame. Say "only" ("only Whiskers and Biscuit are in the frame"). |
| The action described is not shown | The shot had more than one action: keep the one that matters and move the others to their own shots or drop them. |
| A character does not look like its reference | Do not edit the shot. Redo it (`redo_shot`, part `picture`); if it fails again, simplify the character's description. |
| Bodies overlap or merge | Say where each character is, apart from the other. Fewer characters. |
| Text or a watermark in the frame | Redo the picture. Do not add "no text" to the shot; it is already in the prompt. |
| The clip drifts away from the key picture | Redo the clip only (`redo_shot`, part `clip`), with a shorter length. |

`references/examples.md` has shots before and after these rules.
