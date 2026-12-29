import { useState } from "react";

import { advance, type DraftBook, initialDraft } from "../../shared/draft";
import type { DraftCommand, Patch, Scene } from "../../shared/scene";
import type { useScene } from "../use-scene";
import { presentation } from "../widgets/state";
import type { useWidgets } from "../widgets/use-widgets";
import type { CanvasChannel } from "./channel";
import { reviewLayout } from "./map-draft";
import { mapView } from "./view";

export function useMapDraft(
  base: Scene,
  parent: string | undefined,
  widgets: ReturnType<typeof useWidgets>,
  channel: CanvasChannel | undefined,
  send: ReturnType<typeof useScene>["send"],
) {
  const source = mapView(base, parent, widgets);
  const scope = JSON.stringify([parent, source.cases]);
  const [books, store] = useState(new Map<string, DraftBook>());
  const [busy, saving] = useState(false);
  const book = books.get(scope) ?? initialDraft;
  const { steps } = book;
  const last = steps.at(-1);
  const stale = !!last && last.patch.rev !== base.rev;
  const active = stale ? undefined : last;
  const scene = active?.scene ?? base;
  const display = (target: Scene) => ({
    ...widgets,
    ...presentation(target.nodes, widgets.values),
  });
  const preview = active ? display(scene) : widgets;
  const view = active ? mapView(scene, parent, preview) : source;
  const patch = active?.patch;
  const changed = new Set(
    [
      ...(patch?.nodes ?? []),
      ...(patch?.move ?? []),
      ...(patch?.links ?? []),
    ].map((item) => item.id),
  );
  function replace(next: DraftBook) {
    store((old) => new Map(old).set(scope, next));
  }
  function run(edit: DraftCommand) {
    if (busy) throw Error("Saving the map draft.");
    if (edit.action === "update" && source.cases.some((c) => c.ambiguous))
      throw Error("Choose a single scenario first.");
    const next = advance(book, base, view, parent, edit);
    const change = next.steps.at(-1);
    const warnings =
      edit.action === "update"
        ? change
          ? reviewLayout(
              mapView(change.scene, parent, display(change.scene)),
              change.patch,
            )
          : []
        : undefined;
    replace(next);
    return warnings;
  }
  function manual(edit: DraftCommand) {
    channel?.invalidate();
    run(edit);
  }
  async function accept() {
    if (!patch || busy) return;
    channel?.invalidate();
    saving(true);
    try {
      if (await send(patch, active?.scene))
        replace({ steps: [], version: book.version + 1 });
    } finally {
      saving(false);
    }
  }
  function drag(edit: Patch) {
    if (busy || !patch || edit.rev !== patch.rev || !edit.move) return;
    manual({ action: "update", move: edit.move });
  }
  return {
    base,
    source,
    preview,
    view,
    scene,
    patch,
    changed,
    version: book.version,
    impact: last?.impact,
    present: !!last,
    stale,
    busy,
    run,
    manual,
    accept,
    drag,
  };
}

export type MapDraft = ReturnType<typeof useMapDraft>;
