# Layout

## Placement

- `plan.ts` sends geometry, IDs and group membership to the layout RPC. Exclude group names, browser URLs, widget inputs and vector contents.
- `place.ts` handles absolute, relative and automatic placement. Check `composition.ts`, `candidates.ts` and `select.ts` for group frames, attachment points, reserved space and fragment offsets.
- Insertions keep existing positions fixed. Explicit layout moves only selected visible siblings. Hidden nodes and browser windows still reserve space.
- For concurrent edits check `src/server/reconcile.ts`. Follow moved anchors, preserve explicit coordinates and reject incompatible edits.

## Routing and review

- Share port, path and label geometry across scoring, rendering and review (`geometry.ts`, `routing.ts`). In `quality.ts`, distinguish crossings from shared segments. Links may share the stub from one port to its exit.
- `diagnostics.ts` detects issues. `review.ts` compares the same level immediately before and after a commit. Saved defaults and the panel's active scenario can differ (`src/shared/view.ts`). Review is read-only and never requests images. An unavailable review leaves the edit committed.
- Keep placement independent of viewer zoom. Check fit and clipping in a narrow panel even when crossings decrease. Compare routes, labels and attached marks during drag, after release, on a peer, after undo and on reopen.

Use a minimal regression graph and a representative larger [fixture](../../../tests/AGENTS.md).
