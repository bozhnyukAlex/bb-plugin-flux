import { useState } from "react";

import {
  type Annotation,
  annotationError,
  describesCase,
  type DrawingCommand,
  editParts,
  scenarioDefinition,
} from "../../shared/annotations";
import type { Scene } from "../../shared/scene";
import type { Point } from "../canvas/geometry";
import type { CanvasChannel } from "../live/channel";
import type { MapData } from "../live/view";
import type { useScene } from "../use-scene";

type Book = { drafts: Annotation[]; past: Annotation[][] };
type Panel = {
  scope: string;
  focus?: string;
  preview?: { rev: number; ids: string[]; remove?: string };
};
const empty: Book = { drafts: [], past: [] };

export function useAnnotations(
  scene: Scene,
  level: string,
  view: MapData,
  channel: CanvasChannel | undefined,
  send: ReturnType<typeof useScene>["send"],
) {
  const [books, store] = useState(new Map<string, Book>());
  const [open, show] = useState<Panel>();
  const [busy, setBusy] = useState(false);
  const cases = view.cases.flatMap((c) =>
    c.active ? [{ widget: c.id, label: c.active }] : [],
  );
  const scope = JSON.stringify([
    level,
    view.cases.map((c) => {
      const w = view.nodes.get(c.id);
      return [c.id, c.active, w?.kind === "widget" && scenarioDefinition(w)];
    }),
  ]);
  const book = books.get(scope) ?? empty;
  const { drafts, past } = book;
  const panel = open?.scope === scope ? open : undefined;
  if (open && !panel) show(undefined);
  const problem = (a: Annotation) =>
    view.cases.some((c) => c.ambiguous)
      ? "Choose an unambiguous scenario."
      : annotationError(a, view.nodes, view.links);
  const saved = (scene.annotations ?? []).filter(
    (a) => describesCase(a, level, cases) && !problem(a),
  );
  const visible = [...saved, ...drafts.filter((a) => !problem(a))];
  const manual = () => channel?.invalidate();

  function replace(next: Book) {
    store((previous) => new Map(previous).set(scope, next));
    show(undefined);
  }
  function change(next: Annotation[]) {
    replace({ drafts: next, past: [...past, drafts] });
  }
  function run({ action, groups, parts, changes }: DrawingCommand) {
    if (busy) throw Error("Saving drawings.");
    const id = groups[0];
    if (changes && action !== "edit") throw Error("Only edit accepts changes.");
    if (action === "put" || action === "edit") {
      if (
        groups.length !== 1 ||
        (action === "put" && !parts.length) ||
        view.nodes.has(id) ||
        view.links.has(id) ||
        saved.some((a) => a.id === id)
      )
        throw Error(
          "Use one draft ID distinct from map IDs and at least one mark.",
        );
      const previous = drafts.find((g) => g.id === id);
      if (action === "edit") {
        if (!previous || !changes?.length || parts.length)
          throw Error(
            "Choose one existing draft and supply changes with empty parts.",
          );
        parts = editParts(previous.parts, changes);
      }
      const offsets = previous?.offsets?.filter(({ index }) => {
        const old = previous.parts[index],
          next = parts[index];
        return (
          old &&
          next &&
          "side" in old &&
          "side" in next &&
          old.kind === next.kind &&
          old.target === next.target &&
          old.side === next.side
        );
      });
      const group: Annotation = {
        id,
        level,
        cases,
        parts,
        ...(offsets?.length ? { offsets } : {}),
      };
      const error = problem(group);
      if (error) throw Error(error);
      change(
        previous
          ? drafts.map((a) => (a === previous ? group : a))
          : [...drafts, group],
      );
      return;
    }
    if (parts.length || groups.some((key) => !drafts.some((a) => a.id === key)))
      throw Error("Expected existing draft IDs and no parts.");
    if (action === "preview_save") {
      const ids = groups.length ? groups : drafts.map((a) => a.id);
      if (!ids.length) throw Error("No drafts to save.");
      show({ scope, preview: { rev: scene.rev, ids } });
      return;
    }
    if (action === "remove") {
      if (!groups.length) throw Error("Specify which drafts to remove.");
      change(drafts.filter((a) => !groups.includes(a.id)));
      return;
    }
    if (groups.length) throw Error("Expected no draft IDs.");
    if (action === "undo") {
      if (!past.length) throw Error("No draft action to undo.");
      replace({ drafts: past.at(-1)!, past: past.slice(0, -1) });
    } else if (drafts.length) change([]);
    else replace(book);
  }

  function move(a: Annotation, index: number, offset: Point) {
    if (busy || !drafts.includes(a)) return;
    manual();
    const offsets = [
      ...(a.offsets ?? []).filter((o) => o.index !== index),
      { index, ...offset },
    ];
    change(drafts.map((d) => (d === a ? { ...d, offsets } : d)));
  }
  function select(focus?: string) {
    if (busy) return;
    manual();
    show({ scope, focus });
  }
  function action(action: DrawingCommand["action"], groups: string[] = []) {
    manual();
    run({ action, groups, parts: [] });
  }

  const preview = panel?.preview;
  const picked = drafts.filter((a) => preview?.ids.includes(a.id));
  const stale = preview && preview.rev !== scene.rev;
  const canSave =
    preview &&
    !busy &&
    !stale &&
    (preview.remove
      ? saved.some((a) => a.id === preview.remove)
      : picked.length > 0 && !picked.some(problem));
  async function confirm() {
    if (!canSave || !preview) return;
    manual();
    setBusy(true);
    const { rev, remove } = preview;
    const next = await send(
      remove
        ? { rev, removeAnnotations: [remove] }
        : {
            rev,
            addAnnotations: picked.map((a) => ({
              ...a,
              id: crypto.randomUUID(),
            })),
          },
    );
    setBusy(false);
    if (!next) return;
    if (remove) show(undefined);
    else {
      // Remove only the saved groups from local history. Undo can still
      // revert edits to remaining drafts without duplicating saved copies.
      const remaining = (list: Annotation[]) =>
        list.filter((a) => !preview.ids.includes(a.id));
      const steps = [...past, drafts].map(remaining);
      const history = steps.filter((step, i) => {
        const next = steps[i + 1];
        return (
          next &&
          (next.length !== step.length || step.some((a, j) => a !== next[j]))
        );
      });
      replace({ drafts: steps.at(-1)!, past: history });
    }
  }
  return {
    visible,
    saved,
    drafts,
    canUndo: !!past.length,
    view,
    problem,
    run,
    move,
    manual,
    select,
    panel,
    action,
    busy,
    preview,
    canSave,
    stale,
    confirm,
    close() {
      manual();
      show(undefined);
    },
    toggle(id: string) {
      if (!preview) return;
      manual();
      const ids = preview.ids.includes(id)
        ? preview.ids.filter((k) => k !== id)
        : [...preview.ids, id];
      show({ scope, preview: { ...preview, ids } });
    },
    remove(id: string) {
      manual();
      show({ scope, preview: { rev: scene.rev, ids: [], remove: id } });
    },
  };
}
export type Ink = ReturnType<typeof useAnnotations>;
