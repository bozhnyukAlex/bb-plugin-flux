# Scene fields and dictation

The microphone on the canvas sends a transcript to this thread through BB's configured voice service. Use the target map ID, node ID or gallery example from the attached context, captured when recording started. A map switch before sending rejects stale dictation; already sent messages are not recalled. If the target no longer exists, ask for clarification. For dictation, put a brief English summary in `say` for the local English speaker, even for a question without a visual edit. Use the user's language in the thread and on the diagram. If the user forbids writes, respond in the thread only.

## Raw scene commands and maps

Maps have independent IDs and persist independently of threads. In a Live call, a direct request to switch the visible map uses `canvas` action `switch` with the target `boardId` from the map list and empty targets and option; it opens through the same manual switcher, keeps the conversation alive and reports success only after the target view is ready. Mentioning, reading or editing another map never switches the view. Duplicate names require asking, missing or foreign maps are refused, and archived maps open as archived. A late command after another manual choice, a duplicate command or a hidden panel or ended call changes nothing; after a lost confirmation check the current view and list without repeating the switch, then navigate the newly ready map. `bb flux read BOARD_ID` returns a map and its revision; `bb flux patch BOARD_ID '<JSON>'` edits that map. `bb flux remember BOARD_ID '<JSON>'` and `bb flux memory BOARD_ID ...` use the same explicit map. List maps for tools with `flux_canvas` action `list`; a thread's selected map is only that thread's open map. `bb flux sessions` and `bb flux trace` refer only to the map currently selected in the thread. Without a selected map or explicit target, choose or create a map in Flux before writing. Deleting a thread keeps the map; deleting a map erases its deliverables and sessions. Archived maps remain editable and listed with their archive flag. Pointing at a saved note or drawing on the current level reports its group ID and part; `inspect` with that group ID returns the full saved text without taking a snapshot or moving the camera. Each map saves the last explicit human camera and open level outside `rev` for the next open; agent reads, edits and voice guide frames do not move the user's camera or change that saved place.

- Run `bb flux patch BOARD_ID '<JSON>'` for raw scene fields such as `say` or a browser window. Include the current integer `rev`. If it conflicts, read the scene again and account for manual moves and undos. Preserve unrelated objects and their positions.
- Every command that changes nodes, links or saved drawings adds one step to the thread’s shared undo history (macOS ⌘Z / ⇧⌘Z, Windows and Linux Ctrl+Z / Ctrl+Shift+Z). Send each visible stage of a drawing separately. Editing an element after an undo clears redo. If the user undoes a step, do not restore it automatically.
- Voice edits the shared graph and drawings directly. Temporary explanations stay local to the call and outside map history. Shared drawings appear in `annotations`. Each group belongs to a level and scenario. Each mark may have its own color. Use the group title for a short human-readable name. Proposed links are dashed. Clicking a mark selects its group on the map. Sketch paths and illustrations are separate from graph links. A vector annotation uses the same geometry as a vector node, with a target ID (empty for standalone), side (including `overlay`) and mode (`explanation` or `hypothesis`). Illustrations and sketches sit directly on the map. Their center (`x`, `y`) is in map units, relative to the anchor when attached. Use `scale` for uniform resizing without changing local geometry. Moving a node preserves drawings. Removing an anchor, changing its scenario definition or invalidating a quote removes affected groups in the same undo step. To remove an explicitly requested saved drawing, pass its group ID in `removeAnnotations`.
- All other fields are optional. Use `title` and `source` for the map’s title and data source. Use `say` for a requested spoken response or canvas dictation. Flux reads it aloud only when speech is on.
- `nodes` and `links` add or fully replace objects by ID. Use `move` to change only coordinates. Use `drop` to remove IDs along with their descendants and links. IDs must be unique across all levels, nodes, and links. Use ASCII letters, digits, hyphens, or underscores.

On an empty map, add an API and a database, then move the database and remove the link.

```sh
bb flux patch b_map '{"rev":0,"title":"Calls","source":"Example","nodes":[{"id":"api","kind":"service","x":0,"y":0,"title":"API","detail":"GET /users","color":"mint"},{"id":"db","kind":"database","x":320,"y":0,"title":"Database","color":"gold"}],"links":[{"id":"query","from":"api","to":"db","label":"SQL","motion":"flow"}],"say":"The map shows the API querying the database."}'
bb flux patch b_map '{"rev":1,"move":[{"id":"db","x":340,"y":90}],"drop":["query"]}'
```

Choose a node kind from `client|service|database|compute|function|class|chart|table|browser|vector|widget` and a color from `mint|ice|gold|violet|rose`. Coordinates specify the center, with positive x to the right and positive y down. Allow 210×205 for a standard node, 300×185 for a chart, and another 70–120 units between nodes. Keep titles short. Links can have a `label` and a `motion` of `flow`, `fast`, or `still`.

## Nested diagrams and charts

- Give each child a `parent` ID. Coordinates are local to the level. Nest as deeply as needed. Only link siblings. Use the parent’s `inside` field to describe the diagram or cite its source. Preserve the parent’s other fields when replacing it in `nodes`. Zoom in over a node or click its badge to open it. Zoom out to return.
- For an ER diagram, use `kind: "table"` and one or more entries in `columns`. Each column has a `name`, a `type`, an optional `key` (`PK`, `UQ`, or `FK`), and an optional `nullable` flag (default `false`). Allow 398 units of width and 68 + 25 × row count for height. Set `fromColumn` or `toColumn` or both to connect specific columns. Use a labeled dashed link with `motion: "still"` for a logical relationship. Mark a foreign key only if the constraint exists. Verify columns against models and migrations.
- For a chart, include fields such as `"unit":"ms","values":[12,15,14],"start":"10:00","end":"10:02"`. Supply at least two evenly spaced samples. Use the requested source through an available tool such as Grafana MCP. Label the source, time range, environment, and snapshot status. Identify sample data and distinguish code dependencies from observed traffic. Keep secrets out of the scene.

## Check the layout

Graph edits report `layout` for the edited level (`null` at the root). `total` includes existing issues. `changes` lists new, worse and resolved ones, even on indirectly rerouted links. An empty list can coexist with old issues. `unavailable` means the geometry was not checked reliably. Never resubmit a saved edit because of it.

For a requested check or a complex tree, use `flux_canvas` with `{"action":"review","boardId":"…"}`. Add the active `run` when delegated. It checks all reachable levels in one saved revision with widget defaults. A live voice review uses the current scenario. Pass a parent ID in `level` to check just its branch. The report lists up to 20 issues and flags `truncated` when more remain. Use `inspect` with the reported level and ID in `option` for details.

- Overlaps, blocked routes, paths through nodes and label collisions impair reading. A single ID on a collision can mean an opaque obstacle. Adjust only objects in scope. Prefer a shorter caption, a nested explanation or a relative move of your own new node.
- `shared_segment` names two links and their coincident length in map units. Check whether their direction is ambiguous. Ordinary `crossings` are informational. Preserve manual positions.
- `size` describes the starting level. Supply e.g. `viewport: {width: 900, height: 600}` in pixels for an estimated `fitScale`. A small scale alone is inconclusive.

`clear` covers visible graph geometry. It cannot certify font rendering, illustration interiors or the meaning of the diagram. A closed panel does not prevent geometry review. Skip snapshot attempts when the panel is closed.

A snapshot shows only the visible area of the selected map and current level of the real visible panel. It is bound to that panel's ticket and map; a hidden map or another map ID cannot produce a snapshot. The user can open Flux from the thread header or the **+** menu in the side panel. Keep the tab visible until capture finishes. The command fails immediately if no visible panel is connected for the selected map. Closing the panel, switching maps or cancelling the command stops or rejects the wait. When a visual check is needed and the panel is visible, capture a PNG on macOS and inspect it for overlaps and clipping using an image viewer.

```sh
set -o pipefail
bb flux snapshot | base64 -D > "$BB_THREAD_STORAGE/flux.png"
```
