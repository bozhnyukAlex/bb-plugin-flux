import { useState } from "react";

import {
  type Annotation,
  annotationError,
  describesCase,
  type DrawingCommand,
  type Part,
  scenarioDefinition,
} from "../../shared/annotations";
import {
  type DrawingBook as Book,
  drawingGroup,
  withoutSaved,
} from "../../shared/drawing-draft";
import type { Scene } from "../../shared/scene";
import type { Point } from "../canvas/geometry";
import type { CanvasChannel } from "../live/channel";
import type { MapDraft } from "../live/use-map-draft";
import type { useScene } from "../use-scene";
import { positionArt, type Viewport } from "./layout";
type Panel = {
  scope: string;
  focus?: string;
  preview?: { rev: number; ids: string[]; remove?: string };
};
const empty: Book = { drafts: [], past: [] };

// A legal SVG path can consist of a move alone. Check new commands in the
// browser that will animate them, without invalidating older saved scenes.
function checkMotion(parts: Part[]) {
  function check(d: string, field: string) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    if (!(path.getTotalLength() > 0))
      throw Error(
        `${field} has no travel distance. Use a complete route like M-60 0 Q0 -40 60 0. For a circular orbit use rotate [0,360] on an offset shape.`,
      );
  }
  parts.forEach((part, i) => {
    if (part.kind !== "vector") return;
    part.layers.forEach((layer, j) => {
      const base = `parts.${i}.layers.${j}`;
      layer.shapes.forEach((shape, k) => {
        if (shape.type === "flow") check(shape.d, `${base}.shapes.${k}.d`);
      });
      layer.animations?.forEach((motion, k) => {
        if (motion.type === "follow")
          check(motion.path, `${base}.animations.${k}.path`);
      });
    });
  });
}

export function useAnnotations(
  scene: Scene,
  level: string,
  draft: MapDraft,
  channel: CanvasChannel | undefined,
  send: ReturnType<typeof useScene>["send"],
) {
  const { view } = draft;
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
  const original = draft.patch
    ? (draft.base.annotations ?? []).filter(
        (a) =>
          describesCase(
            a,
            level,
            draft.source.cases.flatMap((c) =>
              c.active ? [{ widget: c.id, label: c.active }] : [],
            ),
          ) && !annotationError(a, draft.source.nodes, draft.source.links),
      )
    : saved;
  const visible = [...saved, ...drafts.filter((a) => !problem(a))];
  const manual = () => channel?.invalidate();

  function replace(next: Book) {
    store((previous) => new Map(previous).set(scope, next));
    show(undefined);
  }
  function change(next: Annotation[]) {
    replace({ drafts: next, past: [...past, drafts] });
  }
  // Prepare every mark against one projection. Publish only after the
  // entire set (including any accompanying graph change) has validated.
  function prepare(
    commands: DrawingCommand[],
    viewport?: Viewport,
    material?: { id: string; body: string },
  ) {
    if (busy || draft.busy) throw Error("Saving drawings.");
    if (view.cases.some((c) => c.ambiguous))
      throw Error("Choose an unambiguous scenario.");
    const groups: Annotation[] = [];
    const next = new Map(drafts.map((d) => [d.id, d]));
    for (const command of commands) {
      if (command.action === "remove") {
        if (
          command.parts.length ||
          command.changes ||
          command.title ||
          !command.groups.length
        )
          throw Error("Provide only drawing IDs to remove.");
        for (const id of command.groups)
          if (!next.delete(id)) throw Error("Unknown draft " + id);
        continue;
      }
      const group = drawingGroup(command, {
        view,
        drafts,
        saved,
        level,
        cases,
        canQuote: (source, quote) => !!channel?.canQuote(source, quote),
        material,
      });
      checkMotion(group.parts);
      if (viewport) positionArt(group, [...visible, ...groups], view, viewport);
      groups.push(group);
    }
    for (const group of groups) next.set(group.id, group);
    const after = [...next.values()];
    return {
      groups,
      apply: () => change(after),
      undo: () => {
        // A newer independent markup step owns its own history.
        store((current) =>
          current.get(scope)?.drafts === after
            ? new Map(current).set(scope, book)
            : current,
        );
      },
    };
  }
  function run(
    command: DrawingCommand,
    viewport?: Viewport,
    material?: { id: string; body: string },
  ) {
    const { action, groups, parts, changes, title } = command;
    if (busy || draft.busy) throw Error("Saving drawings.");
    if (action === "preview_save" && draft.patch)
      throw Error("Accept or discard the map draft before saving drawings.");
    if (action === "put" || action === "edit" || action === "remove") {
      const batch = prepare([command], viewport, material);
      batch.apply();
      return batch.groups[0];
    }
    if (title || changes)
      throw Error("Only put or edit can name or modify drawings.");
    if (parts.length || groups.some((key) => !drafts.some((a) => a.id === key)))
      throw Error("Expected existing draft IDs and no parts.");
    if (action === "preview_save") {
      const ids = groups.length ? groups : drafts.map((a) => a.id);
      if (!ids.length) throw Error("No drafts to save.");
      show({ scope, preview: { rev: scene.rev, ids } });
      return;
    }
    if (groups.length) throw Error("Expected no draft IDs.");
    if (action === "undo") {
      if (!past.length) throw Error("No draft action to undo.");
      replace({ drafts: past.at(-1)!, past: past.slice(0, -1) });
    } else if (drafts.length) change([]);
    else replace(book);
  }

  function move(a: Annotation, index: number, offset: Point, scale: number) {
    if (busy || !drafts.includes(a)) return;
    manual();
    const part = a.parts[index];
    if (part.kind === "vector" || part.kind === "diagram") {
      const parts = a.parts.map((p, i) =>
        i === index ? { ...part, ...offset, scale } : p,
      );
      change(drafts.map((d) => (d === a ? { ...d, parts } : d)));
      return;
    }
    const offsets = [
      ...(a.offsets ?? []).filter((o) => o.index !== index),
      { index, ...offset },
    ];
    change(drafts.map((d) => (d === a ? { ...d, offsets } : d)));
  }
  function select(focus: string) {
    if (busy || draft.patch) return;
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
    !draft.patch &&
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
      replace(withoutSaved(book, preview.ids));
    }
  }
  return {
    draft,
    visible,
    original,
    saved,
    drafts,
    canUndo: !!past.length,
    view,
    problem,
    run,
    prepare,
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
