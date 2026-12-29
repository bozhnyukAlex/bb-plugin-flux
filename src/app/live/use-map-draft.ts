import { useRpc } from "@get-bb/plugin-sdk/app";
import { useMemo, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import { advance, type DraftBook, initialDraft } from "../../shared/draft";
import { layoutPlan, type Positions } from "../../shared/layout/plan";
import type { DraftCommand, Patch, Scene } from "../../shared/scene";
import type { useScene } from "../use-scene";
import { presentation } from "../widgets/state";
import { definition, useWidgets } from "../widgets/use-widgets";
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
  const pairedMarks = useRef(
    new WeakMap<DraftBook["steps"][number], () => void>(),
  );
  const [busy, saving] = useState(false);
  const book = books.get(scope) ?? initialDraft;
  const { steps } = book;
  const last = steps.at(-1);
  const stale = !!last && last.patch.rev !== base.rev;
  const active = stale ? undefined : last;
  const scene = active?.scene ?? base;
  // Inputs on a proposed widget are ephemeral too. Keep them out of
  // the saved projection and clear them when the proposal disappears.
  const proposed = useMemo(
    () =>
      scene === base ? [] : scene.nodes.filter((n) => n.kind === "widget"),
    [scene, base],
  );
  const provisional = useWidgets(proposed);
  const preview = useMemo(() => {
    if (scene === base) return widgets;
    const owner = (n: Parameters<typeof widgets.values>[0]) => {
      const saved = source.nodes.get(n.id);
      return saved?.kind === "widget" && definition(saved) === definition(n)
        ? widgets
        : provisional;
    };
    const values: typeof widgets.values = (n) => owner(n).values(n);
    const update: typeof widgets.update = (n, change) =>
      owner(n).update(n, change);
    return { values, update, ...presentation(scene.nodes, values) };
  }, [scene, base, widgets, source, provisional]);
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
  function run(
    edit: DraftCommand,
    positions?: Positions,
    marks?: { apply: () => void; undo: () => void },
  ) {
    if (busy) throw Error("Saving the map draft.");
    if (edit.action === "update" && source.cases.some((c) => c.ambiguous))
      throw Error("Choose a single scenario first.");
    const next = advance(book, base, view, parent, edit, positions);
    if (edit.action === "undo" && last) pairedMarks.current.get(last)?.();
    if (edit.action === "discard")
      for (const step of [...steps].reverse())
        pairedMarks.current.get(step)?.();
    if (marks) {
      marks.apply();
      const step = next.steps.at(-1);
      if (step) pairedMarks.current.set(step, marks.undo);
    }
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
