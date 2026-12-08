# The same work from three places

The procedure in `SKILL.md` is the same everywhere. Tool names and how approval happens differ.

| Step | Studio chat (the director's tools) | MCP client (e.g. Claude Code) | CLI |
|---|---|---|---|
| Plan | `plan_shots` | `plan_shots`, returns `id` to pass as `project_id` | `studio film plan "<idea>"` |
| See the plan | shown in the current state before every reply | `get_film` | `studio film show <project>` |
| Edit a shot | `update_shot`, `add_shot`, `remove_shot`, `redo_shot` | `update_shot`, `add_shot`, `remove_shot` | `studio film shot`, `add-shot`, `remove-shot` |
| Edit cast, places | `update_character`, `update_location` | same | `studio film character`, `film location` |
| Film settings | `update_settings` | `update_film_settings` | `studio film set` |
| Cost | `get_quote` | `quote_film` | `studio film quote <project>` |
| Approval | `request_approval`: the studio shows the quote and the turn ends until the user answers | Show the user the `quote_film` total, wait for their yes, then pass it as `max_credits` to `render_film` | `studio film render <project> --yes` |
| Render | `render_film` | `render_film` with `max_credits`; call again to keep waiting | same command as approval |
| Review | `review_film` | `review_film` | not in the CLI |
| Memory | `remember`, `forget` | the client's own memory | not in the CLI |

In the studio chat the tools act on the film of that chat, so they take no project id. From an MCP client every film tool takes `project_id`.

From an MCP client you can also look at pictures yourself: `view_asset` with a `keyframeAssetId` or `referenceAssetId` from `get_film` returns the image.
