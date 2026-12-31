# Flux

Flux gives you and your AI agent a shared, interactive canvas in [BB](https://getbb.app/). Trace a request across services, zoom into PostgreSQL to see its tables, then open a latency dashboard beside the API. Maps belong to the project, not to a single thread. A thread selects one map; several threads can open the same map, and agents can work on the selected map or explicitly address another map of the same project.

![Tracing a checkout request in Flux, exploring PostgreSQL tables, and switching between p95 and p99 latency.](assets/flux-demo.gif)

## Install

Requires BB 0.52 or later and Git.

```sh
bb plugin install https://github.com/bozhnyukAlex/bb-plugin-flux.git
```

## Try it

1. Open **Flux** from the thread header or the **+** menu in the side panel.
2. Create or choose a map in Flux if none is selected. On an empty canvas, click **Show request path**. Drag Redis to a new position and watch its connections follow.
3. Select **AI Gateway** and click the microphone at the bottom of the map. Speak your request, then click the arrow to send or **×** to discard it.

> Move the chart to the right of Redis. Speed up the flow to Inference.

## Explore the canvas

- **Maps and returning.** The map name in the top bar opens the project's map list with recent maps, small saved-schema thumbnails and an **Archived maps** section. Each map can be opened, archived, restored or deleted after confirmation; Delete erases the map's results, tasks and sessions while other maps and global settings stay. A hidden panel never marks the map as seen. On return, **Since your last visit** counts completed tasks, added or updated components and connections, and new materials; **Show changes** temporarily highlights only the shown range without moving the camera, changing revisions or adding history, and **Dismiss** hides the summary. A concurrent change after the shown range remains for the next visit.
- **Nested diagrams.** Zoom in over a node with a numbered badge to explore its contents. Zoom out to return to the original layout.
- **Charts.** Plot metrics next to a service and hover over the line to inspect individual samples.
- **Animated drawings.** Pick a design from the **Node gallery** or ask the agent to draw one from scratch and animate individual layers.
- **Interactive widgets.** Ask the agent to combine inputs, buttons, sliders, menus, toggles, and calculated values. A widget can change how nearby nodes and links look. Drag its title bar to move it. Use ↻ to reset it.
- **Browser windows.** Open, move, and resize interactive pages such as GitLab or Grafana alongside your diagram.
- **Shared history.** Undo or redo each edit by you or the agent. Use ⌘Z and ⇧⌘Z on macOS, or Ctrl+Z and Ctrl+Shift+Z on Windows and Linux. Zooming and panning leave history untouched. Open **Tasks and memory → History** to review changes with their actor and undo one selected change.
- **Saved place.** Each map remembers the last explicit human view as a map-space center, zoom and open level as its next opening point at the panel's current size. Separate panels and threads keep their own focus while sharing content. Agent reads and edits, temporary marks and closing another panel do not move an open panel or overwrite a newer place. If the saved level was removed, Flux returns to the nearest existing level in that panel and shows a message without replacing another panel's saved place.
- **Dictation.** Flux records from the default microphone and uses BB’s configured voice service to transcribe your request when you click send. The transcript goes to the current thread with the target you selected when recording began. If the agent is busy, BB queues the message. Your chat draft and fullscreen view stay in place. The speaker button reads short agent updates aloud using a local English voice.

Widget layouts and starting values belong to the shared map. Your input stays in the panel until you reset the widget, change its controls or starting values, remove it, or reopen the panel. Typing and clicking leave map history untouched. In a text field, ⌘Z or Ctrl+Z edits the text.

### Reusable objects and fragments

Open **Node gallery** and search by name, ID or keyword. Choose a template, adjust its fields and click **Add to map**. Charts start with labeled sample data. Enter your values before using a chart to represent measurements. **Fragments** adds a set of independently movable objects and their connections in one undoable change.

Select a node on the map, open the gallery and choose **From selection**. Use **Include objects** to capture a fragment with internal links and widget bindings. Choose which properties to expose for a single object. **Apply to selection** edits the map. **Save template** saves a local copy for reuse across threads. **Save drawing** captures a vector illustration from the current level. Under **My templates**, edit, duplicate or delete a template without changing previous insertions.

Templates contain the selected text and artwork, including initial widget defaults. Review these before saving. Browser windows, live form input, hidden objects, child levels and external links are excluded. Each template uses a separate BB storage entry (256 KB maximum).

## Voice mode

Open **Settings → Installed plugins → Flux** in BB or use the settings button next to **Voice** on the map. Changes apply to all maps starting with your next call.

1. Enter an [OpenAI API key](https://platform.openai.com/api-keys) in the secret field. BB stores it on the server. Your OpenAI API project needs billing or available credits and access to the selected model.
2. Pick [Realtime 2.1](https://developers.openai.com/api/docs/guides/realtime-conversations) or [GPT-Live 1.2](https://developers.openai.com/api/docs/guides/live). Realtime calls canvas tools directly. GPT-Live uses [Responses delegation](https://developers.openai.com/api/docs/guides/live-delegation) with the **Executor model** set to `gpt-6-luna` by default. Enter the exact model ID available to your project and choose **Save model**. An unavailable executor reports a call error. Flux never switches models automatically. Those calls are billed separately to your API project.
3. Choose from 10 built-in Realtime voices or 48 [Live voices](https://developers.openai.com/api/reference/resources/live/methods/create). Each model starts with Marin and remembers your selection across tabs and sessions.
4. Choose a **Call mode**. Optionally enable **Allow canvas snapshots** for either canvas mode.

| Call mode                | What the assistant can do                                                           |
| ------------------------ | ----------------------------------------------------------------------------------- |
| **Audio only** (default) | Talk without access to the canvas, memory or BB tasks.                              |
| **Canvas**               | Navigate, edit the shared map, read and save map memory and see linked task status. |
| **Canvas + BB**          | Use all canvas features and start, message or stop dedicated BB agents.             |

On the map, check the mode next to **Voice**, then click it to start talking. Without a key, this button opens Flux settings. Allow microphone access and speak when you see **Listening**. The assistant speaks Russian by default and can switch languages. You can interrupt mid-answer.

With either canvas mode, try “Show the path from the client to the cache”, “Zoom in on the gateway” or “What does this do?” while pointing at a node. Ask for the next step, a replay or a comparison. The first link lights up immediately. Playback starts the step animation, which continues through pauses. Interrupt to freeze the current step, or use the arrows to step through it. Highlights disappear when the call ends. Navigation and preset choices stay local to the tab.

### Canvas tools

Both providers use the same six canvas tools. `canvas` navigates the visible map, lists the project's maps, searches or describes templates, and reads another map of the project through saved data without changing the visible panel. Pass the explicit `boardId` from the view or list; edits never move IDs or results between maps. A direct spoken request such as “switch to the map Authorization” uses `canvas` action `switch` with the target `boardId` from the list and the same switcher as a manual map choice. The conversation stays in one WebRTC call, the target opens with its saved place and context, and success is reported only after that view is ready. Mentioning, reading or editing another map never switches the visible panel; duplicate names require asking, missing or foreign maps are refused, and archived maps open as archived. A command from an older view, a duplicate command ID or a hidden panel or ended call changes nothing; a manual map choice keeps priority over a late spoken switch, a failed or unanswered manual Open or New releases its reservation so later spoken switches still work, the server reconciles a manual reservation whose handler never started before refusing the first spoken switch, only the handler that acquired the ticket can complete or revoke it while rejected duplicates, repeated reservations of the same command ID regardless of the attempt number, and foreign panels leave the owner's attempt and ticket intact, a voice ticket applies only the target map registered by its command so another map from the same panel and guard is refused without consuming it, and a revoked ticket is never applied later, ending an older call leaves a newer call of the same panel active, and after a lost reply the actual binding, generation and ready view are reconciled by operation without repeating the switch or Open/New; the panel updates map and generation as one confirmed snapshot, keeps its own view generation for an utterance, and a positive result is verified against the concrete server operation and target view generation; a failed operation, a terminal display failure after commit, a displaced generation of the target map or closing the panel or call ends the wait and notifies waiters exactly once without waiting for another view, loading is not an error, a display failure does not roll back a committed binding; a terminal failed command cannot be reserved or applied again, its ticket cannot be applied by New or an Open without the matching guard, and an already running handler rechecks the operation before its effect, while a local interruption revokes the unfinished attempt; only the server bridge registers a spoken switch operation, and reservation or Open never create or fill an unknown operation; speech always fixes an immutable source snapshot at speech onset, including an explicitly unconfirmed opening before the first view or while the panel lags, and later views, responses, reservations or Opens never fill it; a switch needs the utterance's own map, generation and opening epoch matching the server, without a default generation or a later epoch, and the server opening identity travels to the panel with the snapshot and back in the view; deleting a binding invalidates earlier openings for existing utterances even when the new binding reuses the same map and generation, an utterance without a confirmed opening epoch cannot switch, a committed deletion changes that epoch for every bound thread and notifies each affected thread's waiting operations immediately before cleanup or publication, while a rolled back deletion leaves it unchanged, and a GPT-Live continuation keeps the confirmed opening epoch of its switch; an already sent navigation command checks its opening before taking effect on the panel, and changing the opening invalidates the previous camera and pointer even for the same map, generation and view key; the same GPT-Live delegation can navigate the newly ready map. `edit_graph` inserts objects or fragments, connects them and deletes branches. `update_objects` changes fields and positions, `draw_vector` makes standalone or attached artwork, `annotate` adds shared or temporary marks. `organize` groups nodes, links multiple views of a component and controls visibility. Previously saved diagram drawings still open.

**Parallel tool calls** is on by default for GPT-Live. Tools in one response observe the same starting view. Use a single graph operation for dependent objects or wait for the next response. Compatible changes are placed together in one undo step. Conflicting edits to a field or deletion and update of the same object reject the group. Independent BB tasks have their own results and may continue after an interruption. Disable parallel calls to process GPT-Live tools sequentially.

### Try a change to the map

With map sharing enabled, try “Draw the booking process, then put payment below the reservation.” Each step can be moved independently. Flux places new groups automatically, keeps existing positions and can place a step relative to another one or at an exact center. Drag a step to adjust it. Connected lines, direction arrows and labels follow the edit.

Map edits and drawings are saved immediately in shared history. A single undo restores removed branches, links, annotations and bindings. Invalid edits leave the map unchanged. Ask for temporary markup during an explanation to keep it out of history and ordinary BB snapshots.

In **Tasks and memory → History**, select a revision to see the affected objects. **Undo this** applies the inverse of that step on top of current work. Independent changes survive. Conflicts, including new connections to a node about to be removed, leave the map unchanged. The ordinary Undo shortcut reverses the latest change, including a selective undo.

### Working with groups

Open **Tasks and memory → Layers** and select nodes on the current level. Name a group and choose **Group**. Drag its header to move all visible members, click to focus, or drag individual nodes. Links can cross group boundaries. **Hide** and **Show** preserve coordinates.

**Add linked view** gives a component another position and local caption. Select the anchor view first and the other one second to merge their groups. The anchor stays in place. For independently drawn duplicates, choose **Same component** only when you have verified their identity. A merge keeps the first representation and redirects links and drawings. Undo restores both groups.

### Draw during a call

Pointing at a saved question note tells the assistant its drawing ID and part; `inspect` with that ID returns the full saved note text without a snapshot and without moving the camera. You can still move to the question yourself.

With map sharing on, try “Switch to the Authorization map” to open another project map here without starting a new call, or “Draw a thick red outline around the gateway and put Redis in a blue box”. Point to a mark and ask “Make just this one dotted”. Interrupting stops pending steps. Shared drawings remain on the map. Temporary drawings disappear when the call ends.

- Choose a color, thickness, opacity, glow or line pattern. Ask for a hand-drawn outline, ellipse, box, brackets, underline, highlight, cross or cloud.
- Sketch a decision with a diamond, a database with a cylinder and different colors for each branch. Proposed connections use dashed lines. Sketch paths never change which routes can be traced.
- For a custom illustration, try “Draw a spinning sun and a blue cloud next to the client”, then “Make just the cloud pink”. Paths, shapes, gradients and text sit directly on the map. They pan and zoom with it. The map's animation controls also pause and resume these drawings.
- Try “Draw a blue database with two teal query streams flowing in and one gold response coming out”. Flux includes six reusable dimensional symbols and animated paths. Packets move along the same curve as the line. In **Node gallery**, try **Query streams**, **Round trip**, **Handoff** and **Fan-out** to see how they work, or **Echo**, **Pendulum**, **Eclipse** and **Charging** for other motion ideas.
- A numbered claim in a note needs a matching quotation from a visible card. Hover over the note to read the excerpt. A quotation confirms the words on the card. Illustrations are explanatory and do not verify measurements.
- Drag a note or illustration to reposition it. Select a sketch or illustration and drag its bottom-right corner to resize it proportionally. Flux checks for clipping when the assistant draws or edits.
- Select a drawing to remove it. Select a temporary drawing and click **Keep** to put it on the shared map. Use the map's undo and redo controls across tabs.

### Tasks and memory

Open **Tasks and memory** in the top bar. Watch an existing BB thread from this project, optionally linked to the selected node. The tray shows BB status, pending input and the current plan step when available. Open the thread for details. Unwatching leaves the thread running.

**Memory** stores searchable, versioned materials per map in Flux storage. You can add or correct a source, link a node and add a note quoting the saved text. **Versions** opens older versions of a material; saving an older version creates a new latest version. Deleted materials remove all their versions. Tasks and memory stay outside map history. Completed and interrupted tasks keep their initiators, agent identities and published results after a user revision and restart. Previously saved drawings keep their quoted text. Agents can use `bb flux remember` and `bb flux memory`.

In both canvas modes, voice updates include task and material counts and a reference to the latest material. The assistant can request the complete list of linked tasks, statuses and result references and can search, read and save materials on the current map.

Ask two agents to draw in separate named areas. Their edits appear immediately, including while you talk. An activity badge identifies the agent and its latest step near the objects it changed. Click it to open **Tasks**. Interim sources are available to the voice assistant during the task. Stopping a run keeps its edits and prevents late writes. Undo an individual change in **History**.

BB agents use the same library and layout as voice via native tools. Start with `flux_canvas` (`list`, `inspect`, `review`, `search`, `describe`), then use `flux_edit_graph`, `flux_update_objects`, `flux_organize`, `flux_draw_vector` or `flux_annotate`. Pass the explicit target `boardId`, the current revision for scene edits and, for delegated agents, the run ID. `list` reports project maps with ID, name, archive flag and only this thread's selected map; listing or reading does not create or select a map. Tools use the saved widget defaults. Another panel's camera, form entries and temporary explanations stay local; the map saves the last explicit human camera and open level outside history for the next open. Agent reads and edits never change that place or any panel focus.

Graph edits report new, worsened and resolved layout issues without moving objects or adding history entries. `flux_canvas` with `{"action":"review"}` checks the saved graph and all visible child levels even with the panel closed. Add `level` to check one branch. Voice can review the current scenario without navigating. These checks cover nodes, routes and link labels. Geometry reports alone never trigger snapshots.

**New task** starts a dedicated BB thread in the calling thread’s environment, with the map as its originating context. **Follow up** sends new instructions to that agent. **Stop** interrupts the selected run. The BB thread keeps working if you close the tray, hang up or switch tabs. Returning to the map restores progress. **Interim** and **Result** open materials from that run. An idle thread without a final publication is marked separately. A delegated worker can address another map of the project by explicit `boardId`: addressed results use `flux_publish` with that `boardId` and `final: false`; `final: true` is accepted only on the originating map and closes the run.

Choose **Canvas + BB** to let the voice assistant start, continue and stop BB tasks. The assistant can start multiple agents without another confirmation. They share the project checkout and use BB permissions. Choose **Canvas** to discuss existing results without giving the assistant control of BB agents.

### Sharing and privacy

Call audio travels directly between the Flux panel and OpenAI over WebRTC. Your device needs a network that permits WebRTC to OpenAI. The BB server creates the session and uses a separate WebSocket for tool calls, results and snapshots. GPT-Live also sends audio copies to the server on this connection. Flux ignores these copies.

With canvas access the model can search local templates across threads, read their names and parameter descriptions, and insert copies into the shared map. Sharing sends a summary of the current level, selection, pointer, active scenarios and presentation. Map tools can read geometry, labels, links, diagram text, shared maps and saved drawings, including child levels. Snapshots are off by default. **Allow canvas snapshots** sends an image of the visible map, including temporary marks, when the assistant requests one or Flux detects a drawing issue. **Audio only** never sends snapshots and preserves your preference for the next canvas call. Web pages, form entries and BB chat are excluded. Only share diagrams you can send to OpenAI. End the call to stop sharing.

Flux does not save raw call audio. By default it does not save transcripts. When you allow delegation, task instructions and follow-up messages become part of BB threads. Material saved during a call stays on that map. The visible panel keeps its conversation across a manual or spoken map switch; switching finishes this panel's local recording before the next map loads, starts no recording on the new map, and dictation keeps the target captured when recording began.

**Mute** disables microphone input and sends silence while the session stays open. Use the red button to end the call. Leaving the Flux tab or hiding the page also ends it. Flux ends calls after five minutes of silence. The provider may also end a session.

### Diagnostic sessions

Open **Sessions** in the toolbar and choose **Start recording** before calling. Sessions belong to the map: every thread linked to the map, the CLI, and its panels can read them even after threads are deleted; deleting the map erases them. Before recording starts the panel states that linked threads and agents can read saved recordings. Recording stays off by default and never grants consent to send snapshots. The starting panel records voice transcripts, model context, tool inputs and results, warnings and frames. Shared map edits and task events on the selected map are included even from other windows; raw arguments, results, context, errors, snapshots and list entries of another map never enter this map's recording. In **BB & memory**, native canvas calls show the worker, arguments, result or error, and the linked map revision for edits. Parallel voice tools that share one change keep their individual call IDs and the same panel command ID. Input transcription on recorded Realtime calls uses `gpt-transcribe` and may incur additional API charges until hangup. Stopping recording stops local collection. Local recordings are independent of permission to send snapshots to OpenAI.

Choose a session to browse the event timeline. Filter by source, frames or issues. Search the displayed summaries and IDs. Compare the panel with **Before** or the exact **Tool PNG** where available. **Last panel** means the most recent recorded frame, not proof of what someone saw. Click a frame to zoom, open the event JSON for details, or follow a linked event or BB thread. Use Refresh to see new events while recording. Viewing never applies an edit.

The Voice filter shows the transcript and separate playback, dictation and interruption events. Audio timing reflects the local signal and provider timestamps, not word-level playback. Camera-only movements are sampled after settling. Frames show a filtered SVG rendering, not the entire desktop. **Check BB run** looks up the current worker, matching requests and material IDs, including late publications. The BB thread remains the source for agent actions. Recording stops on a normal panel close or plugin restart. If a browser disconnects abruptly, stop the recording on the same map or wait for the recording limit.

Agents and linked threads can read saved data by an active map selection. Treat transcripts, map content, prompts and tool results as sensitive. Browser pages, form entries, raw audio, connection credentials and SDP are excluded. Material reads are referenced by ID and range. Removing a source cannot erase text already quoted in a recording. Stop and delete recordings in **Sessions**. Each is limited to one hour or 128 MiB of payload. Saved sessions stay until deleted or until the map is deleted; deleting a thread keeps them.

The audio engine adapts parts of [Voice Mode](https://github.com/steveafrost/bb-plugin-voice-mode/tree/v0.4.1) under the [MIT license](THIRD_PARTY_NOTICES.md).

## Example prompts

- “Trace the checkout request from the HTTP handler to the database write. Label each function.”
- “Read the migrations and draw an ER diagram inside PostgreSQL.”
- “Build a calculator with two inputs and four operation buttons.”
- “Add Success and Failure buttons. On failure, turn the API red and stop the flow on its incoming link.”
- “Open the Order API latency dashboard from Grafana next to the service.”

The examples use sample data. For your own system, give the agent access to the relevant code or metrics.

> [!IMPORTANT]
> Browser windows require Google Chrome on the BB server. All Flux threads on that server share one dedicated Chrome profile. Sign in through the embedded window. Flux saves the URL with the map, so keep secrets out of links.

## Development

Clone the repository and use Node.js 22.19 or later.

```sh
npm ci
npm run check
bb plugin install .
```

`npm run check` verifies formatting and types, runs ESLint and synthetic unit tests, and builds Flux. Use `npm run format:fix` to sort imports and format files. Run `npm run e2e` separately in a BB thread with Flux installed and Chrome available; the browser layer needs the installed panel and is not replaced by unit checks.

After rebuilding, run `bb plugin reload flux`. See the [Flux skill](skills/flux/SKILL.md) for canvas commands, scene data, and animation examples.
