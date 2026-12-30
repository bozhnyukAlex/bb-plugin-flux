# Flux architecture

Paths are relative to `src/`. Entry points are `app/index.tsx` and `server/index.ts`.

## State ownership

- **Saved map** — `shared/scene.ts` defines nodes, links, annotations and widget defaults. `server/history.ts` stores a map per thread. Delegated workers edit the originating map.
- **Panel** — `app/panel.tsx` composes camera, selection, temporary marks and widget input. `app/widgets/use-widgets.ts` preserves input across unrelated edits and resets it on removal or changed controls/defaults. `shared/presentation.ts` derives visual overrides.
- **Tasks and memory** — `server/tasks.ts`, `server/work.ts` and `app/work.tsx` manage runs, watches and versioned materials outside map undo. A follow-up can start a new run in the same worker thread.
- **Templates** — `app/gallery.tsx` and `shared/library/instantiate.ts` capture saved definitions and internal links in server KV. Remap IDs and widget bindings on insertion so copies stay independent.
- **Recordings** — `shared/trace.ts`, `server/trace.ts`, `server/trace-run.ts` and `app/trace/` link events from the recording panel with shared board events. Playback never edits the board.

## Saved edits

- **Native BB tools** — `server/agent-tools.ts` resolves the board and run. It uses saved widget defaults in `shared/view.ts` even with the panel closed.
- **Voice tools** — `server/canvas-tools.ts` sends edits through `app/live/channel.ts` and `app/live/guide.tsx` using the current level, scenario and camera. Placement can call the [layout](../src/shared/layout/AGENTS.md) RPC. Acknowledge the resulting state.
- **Both** use `server/editor.ts` for schemas and preparation. Use local IDs for new nodes within the creating call and returned IDs afterward. `shared/edit.ts` plans graph edits and `shared/drawings.ts` plans marks. Omit absent RPC fields, including nested `undefined` values.

Panel patches (`app/use-scene.ts`), CLI patches and tool edits converge in `server/index.ts`. Commit against the observed revision in `server/history.ts`, then notify panels. After a lost reply, re-read and verify the effect.

- Within one voice response, `mergeChanges` combines compatible parallel writes before placement. Conflicting writes fail together.
- Across revisions, `server/reconcile.ts` merges independent changes. A move and rename can coexist. Two competing moves conflict because position is one field. Selective undo preserves unrelated later edits.
- At commit, verify the delegated run is still active. Final publication closes it. Stopping preserves previous edits. After a lost spawn reply, check for an existing worker before launching again.

**SQLite migrations** are indexed and hashed in one flattened list in `server/history.ts`. Append at its end. Extending an earlier work, task or trace spread can shift shipped IDs. Test upgrades and fresh stores.

## Canvas interactions

- `shared/organize.ts` requires confirmed identity for merges. Matching names are insufficient. Preserve the anchor and check redirected links, drawings and descendants.
- `shared/annotations.ts` and `shared/vector.ts` validate artwork. Numeric notes require matching quotes. `server/index.ts` checks memory quotes against the saved body.
- For widget focus and dragging, check `app/panel.tsx`, `app/canvas/use-gestures.ts` and `app/widgets/`. Keep text undo native and dragging on the title bar.
- Browser windows (`app/browser/`, `server/browser.ts`) share a dedicated Chrome profile. The map stores URLs. Use synthetic data when testing.

## Voice and privacy

- Dictation (`app/voice/`) sends a transcript and captured target to the thread. `app/use-speech.ts` speaks local updates.
- Live calls (`app/live/`, `server/conversation.ts`) use WebRTC for media and a server sideband for tools. Realtime receives tools directly. GPT-Live delegates to a Responses executor, separate from BB workers. Its strict wire schema uses `null` for omitted fields.
- `shared/voice-settings.ts` gates access. Audio only has no canvas tools. Canvas adds edits, memory and task visibility. Canvas + BB adds task control. Recording never grants permission to share snapshots.
- Check model context (`shared/view.ts`), ordinary and voice frames (`app/canvas/snapshot.ts`) and recorded payloads (`server/trace.ts`) separately. Exclude browser content, form values and derived private text. Keep credentials, raw audio and session negotiation data out of traces.
- CLI snapshots need a visible panel. Follow the ticket through `shared/capture.ts`, `server/index.ts` and `app/use-scene.ts`. Correlate tool calls by panel command, edits by operation and revision, and workers by run.
