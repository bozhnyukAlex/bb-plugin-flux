# Flux architecture

Paths are relative to `src/`. Entry points are `app/index.tsx` and `server/index.ts`.

## Identity and lifetime

- A **board** (map) is a persistent project entity with an independent ID. `server/boards.ts` owns the registry (`id`, project, name, archive, activity) and explicit thread bindings; a binding is never derived from an ID format. A thread selects one map; several threads can select the same map. The panel can list the project's maps, create `Untitled map`, open, rename and switch without ending a Live call. Map names live in the registry, separate from scene revisions and history.
- Legacy thread-keyed data migrates automatically at plugin load before any operation is admitted. The schema snapshot records the UNION of all seven legacy key tables once. Each confirmed project migrates in its own transaction by changing only the seven key columns (`scenes.thread`, `history.thread`, `changes.thread`, `materials.board`, `watching.board`, `runs.board`, `recordings.board`), while preserving IDs, JSON bodies, task initiators and PNG files. The project is confirmed only from `threads.list` with `includeHidden`, `runs.project` or a synchronous `thread.deleted` fact; absence from a list is not deletion proof. Unconfirmed or conflicting keys stay closed with anonymous diagnostics and are never imported twice. Only live ordinary threads receive bindings; old workers are not bound.
- `thread.deleted` records the deletion fact and project synchronously and removes only that thread's binding. Deleting any thread keeps the map, its history, materials, runs and sessions. Explicit map Delete erases its data and recordings, while preserving global settings, worker identity and unrelated maps. Active runs and active `(run, boardId)` pairs block Delete; confirmed completion or stop releases them, while unconfirmed states keep blocking across restart.
- Native tools, CLI and voice use explicit `boardId` for map content. `flux_canvas list` returns project map metadata with the selected map only for this thread; listing does not create or select a map. Server authorization checks project, map, role and active run on reads and commit. A delegated worker keeps its originating map A for status, follow-up and `final=true`; on first access to another map B it records the pair `(run, boardId)` and may read/edit B or publish addressed material with `final=false`, without transferring B IDs or results into A. `final=true` on B is rejected. Follow-ups after completion create a new run; reconcile never repeats a lost spawn. Worker role is immutable and survives map/thread deletion.
- A **revision** identifies a scene state within one map. A **session** in diagnostics belongs to the map and records one panel's view; a visible snapshot ticket is bound to one thread, map and panel queue.

For a new field, decide who sees it, what undoes it, what survives reopening and what deletes it. For identity changes, trace reads, subscriptions, writes, worker access and cleanup together.

## State ownership

- **Saved map.** `shared/scene.ts` defines nodes, links, annotations and widget defaults. The revisioned scene and undo stacks live in `server/history.ts`.
- **Panel.** `app/panel.tsx` composes camera, selection, temporary marks and widget input. Each panel keeps its own camera, level stack and temporary marks; several threads or panels can show the same map and share content. `app/widgets/use-widgets.ts` preserves input across unrelated edits and resets it on removal or changed controls/defaults. `shared/presentation.ts` derives visual overrides.
- **Saved place.** `server/boards.ts` stores each map's last explicit human camera and open level in `board_places` outside scene history and revision. Moving, zooming, fitting, entering and backing out in a panel save that map place; agent/voice reads and guide frames do not. Older panel writes with an earlier `at` are ignored, and closing or unmounting a panel writes nothing. Opening a map restores its place in a new panel without moving other open panels; a removed level falls back to the nearest valid ancestor with a visible message. Map Delete removes its place. Widget input and temporary state are not part of place.
- **Tasks and memory.** `server/tasks.ts`, `server/work.ts` and `app/work.tsx` manage runs, watches and versioned materials outside map undo. Publishing a material alone leaves the scene unchanged. The workspace UI lists changes with actors and selective undo, completed and interrupted tasks with their initiators and agents, and material versions (an older version opens for a new revision) from persisted storage after restart.
- **Templates.** The gallery (`app/gallery.tsx`) saves reusable definitions across boards via server KV in `server/index.ts`. On insertion, remap IDs and widget bindings in `shared/library/instantiate.ts` so copies stay independent.
- **Recordings.** `shared/trace.ts`, `server/trace.ts`, `server/trace-run.ts` and `app/trace/` link events from the recording panel with shared board events. Playback never edits the board.

## Saved edits

- **Native BB tools.** `server/agent-tools.ts` resolves the explicit `boardId` and run. `inspect`, `review` and edits require `boardId`; `list` returns project metadata. It uses saved widget defaults in `shared/view.ts` even with the panel closed. Reads and edits never change selection, focus or a live call.
- **Voice tools.** `server/canvas-tools.ts` sends commands for the visible map through `app/live/channel.ts` and `app/live/guide.tsx` using the current level, scenario and camera. Commands carrying another map's `boardId` use the same saved planning path as native tools, without the panel camera, temporary marks, images or view switching. Each map's parallel edits are grouped and merged separately before `mergeChanges`. Placement can call the [layout](../src/shared/layout/AGENTS.md) RPC. Acknowledge the resulting state.
- **Shared planning.** Both paths use `server/editor.ts` for schemas and preparation. Use local IDs for new nodes within the creating call and returned IDs afterward. `shared/edit.ts` plans graph edits and `shared/drawings.ts` plans marks. Omit absent RPC fields, including nested `undefined` values.

Panel patches (`app/use-scene.ts`), CLI patches and tool edits converge at `write` in `server/index.ts`. Pass the observed revision to `commit` in `server/history.ts`. Notify panels after commit. Delegated CLI writes are blocked.

### Concurrency and recovery

- Within one parallel voice response, `mergeChanges` in `server/editor.ts` combines compatible graph and mark edits before placement. Conflicts reject the edit group. Independent BB tasks are outside this group.
- Across revisions, `server/reconcile.ts` merges independent changes. A move and rename can coexist. Two competing moves conflict because position is one field. Selective undo applies an inverse to current work. A later dependency can block it.
- At commit, verify the delegated run is still active and latest for its worker on the originating map, and that the target map is A or an allowed `(run, boardId)` pair. Final publication to the originating map closes it; addressed publication to B with `final=false` leaves it open. Stop or an old run cannot write either map. Stopping preserves previous edits. After a lost spawn reply, check for an existing worker before launching again.
- A missing reply leaves the write uncertain. Re-read and verify the full effect before retrying. A failed layout review after a confirmed commit leaves the edit saved. Never replay it to recover diagnostics.

## Storage upgrades

SQLite migrations are indexed and hashed in one flattened list in `server/history.ts`. Append at its end. Extending an earlier work, task or trace spread can shift shipped IDs. Test upgrades and fresh stores.

## Canvas interactions

- `shared/organize.ts` requires confirmed identity for merges. Matching names are insufficient. Preserve the anchor and check redirected links, drawings and descendants.
- `shared/annotations.ts` and `shared/vector.ts` validate artwork. A proposal annotation can be saved without adding a graph link. Numeric notes require matching quotes. `server/index.ts` checks memory quotes against the saved body.
- For widget focus and dragging, check `app/panel.tsx`, `app/canvas/use-gestures.ts` and `app/widgets/`. Keep text undo native and dragging on the title bar.
- Browser windows (`app/browser/`, `server/browser.ts`) share a dedicated Chrome profile. The map stores URLs. Use synthetic data when testing.

## Voice and privacy

- Dictation (`app/voice/`) sends a transcript and captured target to the thread. The captured map ID and target are checked before sending so a switch rejects stale dictation; already sent messages are not recalled. `app/use-speech.ts` speaks local updates.
- Live calls (`app/live/`, `server/conversation.ts`) use WebRTC for media and a server sideband for tools. Realtime receives tools directly. GPT-Live delegates to a Responses executor, separate from BB workers. Its strict wire schema uses `null` for omitted fields. Live state lives outside the map view: switching maps in the same panel keeps one WebRTC/session, finishes this panel's local recording before syncing the next map, and never auto-starts recording there. Late commands, snapshots and results from the previous map view are rejected; voice replies are not cancelled by view generation.
- `shared/voice-settings.ts` gates access. Audio only has no canvas tools. Canvas adds edits, memory and task visibility. Canvas + BB adds task control. Recording never grants permission to share snapshots. The voice WebSocket carries the calling thread identity; server map access derives from that thread's project and call permissions even without a trace binding. Check tool exposure in `server/conversation.ts` and dispatch in `server/canvas-tools.ts`.
- Check model context (`shared/view.ts`), ordinary and voice frames (`app/canvas/snapshot.ts`) and recorded payloads (`server/trace.ts`) separately. Exclude browser content, form values and derived private text. Keep credentials, raw audio and session negotiation data out of traces. Tools and CLI calls targeting another map emit their trace events only for that map, never into the originating map's recording, including rejected calls and list results.
- Sessions belong to the map. Thread deletion keeps recordings and PNG files; map Delete removes both. Access requires the calling thread's active binding to that map, even with the exact `boardId`. Recording is off by default; the UI discloses that linked threads and agents can read recordings before capture starts.
- CLI snapshots need a visible panel bound to the selected map. Follow the ticket, thread/map pair, panel instance and view generation through `shared/capture.ts`, `server/index.ts` and `app/use-scene.ts`. Correlate tool calls by panel command, edits by operation and revision, and workers by run.
