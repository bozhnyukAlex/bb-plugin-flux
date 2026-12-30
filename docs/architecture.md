# Flux architecture

Paths are relative to `src/`. Entry points are `app/index.tsx` and `server/index.ts`.

## Current identity and lifetime

- A **board** is the shared map. Its storage key is currently the originating BB thread ID. An ordinary thread opens its own board. A delegated **worker thread** opens the originating board. Watching a thread does not bind it to a new board.
- Follow `boardFor` from `app/panel.tsx` through `server/work.ts` to `server/tasks.ts`. Native tools use `resolve` to check the worker, project and active **run**. A follow-up can reuse a worker with a new run ID. A **revision** identifies a scene state within one board. A **session** in diagnostics identifies a recording.
- Closing a call can leave a worker running. Deleting the originating thread currently removes its scene and history (`server/index.ts`, `server/history.ts`), runs, watches, materials and recordings (`thread.deleted` handlers in `server/tasks.ts`, `server/work.ts` and `server/trace.ts`). Deleting a worker alone must leave the originating board intact.

For a new field, decide who sees it, what undoes it, what survives reopening and what deletes it. For identity changes, trace reads, subscriptions, writes, worker access and cleanup together.

## State ownership

- **Saved map.** `shared/scene.ts` defines nodes, links, annotations and widget defaults. The revisioned scene and undo stacks live in `server/history.ts`.
- **Panel.** `app/panel.tsx` composes camera, selection, temporary marks and widget input. `app/widgets/use-widgets.ts` preserves input across unrelated edits and resets it on removal or changed controls/defaults. `shared/presentation.ts` derives visual overrides.
- **Tasks and memory.** `server/tasks.ts`, `server/work.ts` and `app/work.tsx` manage runs, watches and versioned materials outside map undo. Publishing a material alone leaves the scene unchanged.
- **Templates.** The gallery (`app/gallery.tsx`) saves reusable definitions across boards via server KV in `server/index.ts`. On insertion, remap IDs and widget bindings in `shared/library/instantiate.ts` so copies stay independent.
- **Recordings.** `shared/trace.ts`, `server/trace.ts`, `server/trace-run.ts` and `app/trace/` link events from the recording panel with shared board events. Playback never edits the board.

## Saved edits

- **Native BB tools.** `server/agent-tools.ts` resolves the board and run. It uses saved widget defaults in `shared/view.ts` even with the panel closed.
- **Voice tools.** `server/canvas-tools.ts` sends edits through `app/live/channel.ts` and `app/live/guide.tsx` using the current level, scenario and camera. Placement can call the [layout](../src/shared/layout/AGENTS.md) RPC. Acknowledge the resulting state.
- **Shared planning.** Both paths use `server/editor.ts` for schemas and preparation. Use local IDs for new nodes within the creating call and returned IDs afterward. `shared/edit.ts` plans graph edits and `shared/drawings.ts` plans marks. Omit absent RPC fields, including nested `undefined` values.

Panel patches (`app/use-scene.ts`), CLI patches and tool edits converge at `write` in `server/index.ts`. Pass the observed revision to `commit` in `server/history.ts`. Notify panels after commit. Delegated CLI writes are blocked.

### Concurrency and recovery

- Within one parallel voice response, `mergeChanges` in `server/editor.ts` combines compatible graph and mark edits before placement. Conflicts reject the edit group. Independent BB tasks are outside this group.
- Across revisions, `server/reconcile.ts` merges independent changes. A move and rename can coexist. Two competing moves conflict because position is one field. Selective undo applies an inverse to current work. A later dependency can block it.
- At commit, verify the delegated run is still active. Final publication closes it. Stopping preserves previous edits. After a lost spawn reply, check for an existing worker before launching again.
- A missing reply leaves the write uncertain. Re-read and verify the full effect before retrying. A failed layout review after a confirmed commit leaves the edit saved. Never replay it to recover diagnostics.

## Storage upgrades

SQLite migrations are indexed and hashed in one flattened list in `server/history.ts`. Append at its end. Extending an earlier work, task or trace spread can shift shipped IDs. Test upgrades and fresh stores.

## Canvas interactions

- `shared/organize.ts` requires confirmed identity for merges. Matching names are insufficient. Preserve the anchor and check redirected links, drawings and descendants.
- `shared/annotations.ts` and `shared/vector.ts` validate artwork. A proposal annotation can be saved without adding a graph link. Numeric notes require matching quotes. `server/index.ts` checks memory quotes against the saved body.
- For widget focus and dragging, check `app/panel.tsx`, `app/canvas/use-gestures.ts` and `app/widgets/`. Keep text undo native and dragging on the title bar.
- Browser windows (`app/browser/`, `server/browser.ts`) share a dedicated Chrome profile. The map stores URLs. Use synthetic data when testing.

## Voice and privacy

- Dictation (`app/voice/`) sends a transcript and captured target to the thread. `app/use-speech.ts` speaks local updates.
- Live calls (`app/live/`, `server/conversation.ts`) use WebRTC for media and a server sideband for tools. Realtime receives tools directly. GPT-Live delegates to a Responses executor, separate from BB workers. Its strict wire schema uses `null` for omitted fields.
- `shared/voice-settings.ts` gates access. Audio only has no canvas tools. Canvas adds edits, memory and task visibility. Canvas + BB adds task control. Recording never grants permission to share snapshots. Check tool exposure in `server/conversation.ts` and dispatch in `server/canvas-tools.ts`.
- Check model context (`shared/view.ts`), ordinary and voice frames (`app/canvas/snapshot.ts`) and recorded payloads (`server/trace.ts`) separately. Exclude browser content, form values and derived private text. Keep credentials, raw audio and session negotiation data out of traces.
- CLI snapshots need a visible panel. Follow the ticket through `shared/capture.ts`, `server/index.ts` and `app/use-scene.ts`. Correlate tool calls by panel command, edits by operation and revision, and workers by run.
