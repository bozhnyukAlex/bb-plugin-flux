# Scene fields and dictation

The microphone on the canvas sends a transcript to this thread through BB's configured voice service. Use the target ID or gallery example from the attached context, captured when recording started. If the target no longer exists, ask for clarification. For dictation, put a brief English summary in `say` for the local English speaker, even for a question without a visual edit. Use the user's language in the thread and on the diagram. If the user forbids writes, respond in the thread only.

## Raw scene commands for ordinary threads

- Run `bb flux patch '<JSON>'` for raw scene fields such as `say` or a browser window. Include the current integer `rev`. If it conflicts, read the scene again and account for manual moves and undos. Preserve unrelated objects and their positions.
- Every command that changes nodes, links or saved drawings adds one step to the thread’s shared undo history (macOS ⌘Z / ⇧⌘Z, Windows and Linux Ctrl+Z / Ctrl+Shift+Z). Send each visible stage of a drawing separately. Editing an element after an undo clears redo. If the user undoes a step, do not restore it automatically.
- Voice edits the shared graph and drawings directly. Temporary explanations stay local to the call and outside map history. Shared drawings appear in `annotations`. Each group belongs to a level and scenario. Each mark may have its own color. Use the group title for a short human-readable name. Proposed links are dashed. Clicking a mark selects its group on the map. Sketch paths and illustrations are separate from graph links. A vector annotation uses the same geometry as a vector node, with a target ID (empty for standalone), side (including `overlay`) and mode (`explanation` or `hypothesis`). Illustrations and sketches sit directly on the map. Their center (`x`, `y`) is in map units, relative to the anchor when attached. Use `scale` for uniform resizing without changing local geometry. Moving a node preserves drawings. Removing an anchor, changing its scenario definition or invalidating a quote removes affected groups in the same undo step. To remove an explicitly requested saved drawing, pass its group ID in `removeAnnotations`.
- All other fields are optional. Use `title` and `source` for the map’s title and data source. Use `say` for a requested spoken response or canvas dictation. Flux reads it aloud only when speech is on.
- `nodes` and `links` add or fully replace objects by ID. Use `move` to change only coordinates. Use `drop` to remove IDs along with their descendants and links. IDs must be unique across all levels, nodes, and links. Use ASCII letters, digits, hyphens, or underscores.

On an empty map, add an API and a database, then move the database and remove the link.

```sh
bb flux patch '{"rev":0,"title":"Calls","source":"Example","nodes":[{"id":"api","kind":"service","x":0,"y":0,"title":"API","detail":"GET /users","color":"mint"},{"id":"db","kind":"database","x":320,"y":0,"title":"Database","color":"gold"}],"links":[{"id":"query","from":"api","to":"db","label":"SQL","motion":"flow"}],"say":"The map shows the API querying the database."}'
bb flux patch '{"rev":1,"move":[{"id":"db","x":340,"y":90}],"drop":["query"]}'
```

Choose a node kind from `client|service|database|compute|function|class|chart|table|browser|vector|widget` and a color from `mint|ice|gold|violet|rose`. Coordinates specify the center, with positive x to the right and positive y down. Allow 210×205 for a standard node, 300×185 for a chart, and another 70–120 units between nodes. Keep titles short. Links can have a `label` and a `motion` of `flow`, `fast`, or `still`.

## Nested diagrams and charts

- Give each child a `parent` ID. Coordinates are local to the level. Nest as deeply as needed. Only link siblings. Use the parent’s `inside` field to describe the diagram or cite its source. Preserve the parent’s other fields when replacing it in `nodes`. Zoom in over a node or click its badge to open it. Zoom out to return.
- For an ER diagram, use `kind: "table"` and one or more entries in `columns`. Each column has a `name`, a `type`, an optional `key` (`PK`, `UQ`, or `FK`), and an optional `nullable` flag (default `false`). Allow 398 units of width and 68 + 25 × row count for height. Set `fromColumn` or `toColumn` or both to connect specific columns. Use a labeled dashed link with `motion: "still"` for a logical relationship. Mark a foreign key only if the constraint exists. Verify columns against models and migrations.
- For a chart, include fields such as `"unit":"ms","values":[12,15,14],"start":"10:00","end":"10:02"`. Supply at least two evenly spaced samples. Use the requested source through an available tool such as Grafana MCP. Label the source, time range, environment, and snapshot status. Identify sample data and distinguish code dependencies from observed traffic. Keep secrets out of the scene.

## Check the layout

`bb flux read` returns all levels. A snapshot shows only the visible area of the current level. The user can open Flux from the thread header or the **+** menu in the side panel. Keep the tab visible until capture finishes. The command fails immediately if no visible panel is connected. Closing the last panel or cancelling the command stops the wait. When a visual check is needed and the panel is visible, capture a PNG on macOS and inspect it for overlaps and clipping using an image viewer.

```sh
set -o pipefail
bb flux snapshot | base64 -D > "$BB_THREAD_STORAGE/flux.png"
```
