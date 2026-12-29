import { useRpc } from "@get-bb/plugin-sdk/app";
import { useMemo, useState } from "react";

import type { rpcContract } from "../../server";
import { advance, type DraftBook, initialDraft } from "../../shared/draft";
import { layoutPlan, type Positions } from "../../shared/layout/plan";
import type { DraftCommand, Patch, Scene } from "../../shared/scene";
import type { useScene } from "../use-scene";
import { presentation } from "../widgets/state";
import type { useWidgets } from "../widgets/use-widgets";
import type { CanvasChannel } from "./channel";
import { mapView } from "./view";

export function useMapDraft(
  base: Scene,
  parent: string | undefined,
  widgets: ReturnType<typeof useWidgets>,
  channel: CanvasChannel | undefined,
  send: ReturnType<typeof useScene>["send"],
) {
  const rpc = useRpc<typeof rpcContract>();
  const source = useMemo(
    () => mapView(base, parent, widgets),
    [base, parent, widgets],
  );
  const scope = JSON.stringify([parent, source.cases]);
  const [books, store] = useState(new Map<string, DraftBook>());
  const [busy, saving] = useState(false);
  const book = books.get(scope) ?? initialDraft;
  const { steps } = book;
  const last = steps.at(-1);
  const stale = !!last && last.patch.rev !== base.rev;
  const active = stale ? undefined : last;
  const scene = active?.scene ?? base;
  const preview = useMemo(
    () =>
      scene === base
        ? widgets
        : { ...widgets, ...presentation(scene.nodes, widgets.values) },
    [scene, base, widgets],
  );
  const view = useMemo(
    () => (scene === base ? source : mapView(scene, parent, preview)),
    [scene, base, source, parent, preview],
  );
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
  function place(edit: DraftCommand) {
    if (edit.action !== "update" || (!edit.nodes?.length && !edit.move?.length))
      return;
    const plan = layoutPlan(view, edit);
    if (plan.nodes.some((n) => !n.at || "relativeTo" in n.at))
      return rpc.call("layout", plan);
  }
  function run(edit: DraftCommand, positions?: Positions) {
    if (busy) throw Error("Saving the map draft.");
    if (edit.action === "update" && source.cases.some((c) => c.ambiguous))
      throw Error("Choose a single scenario first.");
    const next = advance(book, base, view, parent, edit, positions);
    replace(next);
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
    place,
    manual,
    accept,
    drag,
  };
}

export type MapDraft = ReturnType<typeof useMapDraft>;
