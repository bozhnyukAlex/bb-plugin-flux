import { useState } from "react";

import type { DraftCommand, Patch, Scene } from "../../shared/scene";
import type { Emit } from "../../shared/trace";
import type { useScene } from "../use-scene";
import type { useWidgets } from "../widgets/use-widgets";
import type { CanvasChannel } from "./channel";
import { type MapChange, propose, reviewLayout } from "./map-draft";
import { mapView } from "./view";

export function useMapDraft(
  base: Scene,
  parent: string | undefined,
  widgets: ReturnType<typeof useWidgets>,
  channel: CanvasChannel | undefined,
  send: ReturnType<typeof useScene>["send"],
  emit?: Emit,
) {
  const source = mapView(base, parent, widgets);
  const scope = JSON.stringify([parent, source.cases]);
  const [books, store] = useState(new Map<string, MapChange[]>());
  const [busy, saving] = useState(false);
  const steps = books.get(scope) ?? [];
  const last = steps.at(-1);
  const stale = !!last && last.patch.rev !== base.rev;
  const active = stale ? undefined : last;
  const scene = active?.scene ?? base;
  const view = active ? mapView(scene, parent, widgets) : source;
  const patch = active?.patch;
  const changed = new Set(
    [
      ...(patch?.nodes ?? []),
      ...(patch?.move ?? []),
      ...(patch?.links ?? []),
    ].map((item) => item.id),
  );
  function replace(items: MapChange[]) {
    store((old) => {
      const next = new Map(old);
      if (items.length) next.set(scope, items);
      else next.delete(scope);
      return next;
    });
  }
  function run(edit: DraftCommand) {
    if (busy) throw Error("Saving the map draft.");
    if (edit.action !== "update") {
      if (
        edit.nodes?.length ||
        edit.links?.length ||
        edit.move?.length ||
        edit.drop?.length
      )
        throw Error("No edits allowed with " + edit.action + ".");
      if (!last) throw Error("No map draft on this level.");
      if (edit.action === "discard") {
        replace([]);
        return;
      }
      if (stale) throw Error("Map changed. Discard the stale draft first.");
      replace(steps.slice(0, -1));
      return;
    }
    if (stale) throw Error("Map changed. Discard the stale draft first.");
    if (source.cases.some((c) => c.ambiguous))
      throw Error("Choose a single scenario first.");
    const next = propose(base, scene, view, parent, edit);
    const preview = mapView(next.scene, parent, widgets);
    const warnings = reviewLayout(preview, next.patch);
    const { nodes, links, drop, move } = next.patch;
    replace(
      nodes?.length || links?.length || drop?.length || move?.length
        ? [...steps, next]
        : [],
    );
    return warnings;
  }
  function manual(edit: DraftCommand) {
    emit?.("draft", { action: edit.action, rev: base.rev, edit });
    channel?.invalidate();
    run(edit);
  }
  async function accept() {
    if (!patch || busy) return;
    channel?.invalidate();
    saving(true);
    try {
      if (
        await send(patch, active?.scene, {
          action: "accept",
          steps: steps.length,
        })
      )
        replace([]);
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
    view,
    scene,
    patch,
    changed,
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
