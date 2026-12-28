import { useState } from "react";

import {
  type Annotation,
  annotationError,
  describesCase,
  type DrawingCommand,
  editParts,
  type Part,
  scenarioDefinition,
} from "../../shared/annotations";
import type { Scene } from "../../shared/scene";
import type { Emit } from "../../shared/trace";
import type { Point } from "../canvas/geometry";
import type { CanvasChannel } from "../live/channel";
import type { MapDraft } from "../live/use-map-draft";
import type { useScene } from "../use-scene";
import { positionArt, type Viewport } from "./layout";

type Book = { drafts: Annotation[]; past: Annotation[][] };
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
  emit?: Emit,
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
  const visible = [...saved, ...drafts.filter((a) => !problem(a))];
  const manual = () => channel?.invalidate();

  function replace(next: Book) {
    store((previous) => new Map(previous).set(scope, next));
    show(undefined);
  }
  function change(next: Annotation[]) {
    replace({ drafts: next, past: [...past, drafts] });
  }
  function run(
    { action, groups, parts, changes, title }: DrawingCommand,
    viewport?: Viewport,
    material?: { id: string; body: string },
  ) {
    if (busy || draft.busy) throw Error("Saving drawings.");
    if (action === "preview_save" && draft.patch)
      throw Error("Accept or discard the map draft before saving drawings.");
    const id = groups[0];
    if (title && action !== "put" && action !== "edit")
      throw Error("Only put or edit can name a drawing.");
    if (changes && action !== "edit") throw Error("Only edit accepts changes.");
    if (action === "put" || action === "edit") {
      if (groups.length !== 1)
        throw Error("groups must contain exactly one draft ID.");
      if (action === "put" && !parts.length)
        throw Error("parts must contain at least one mark for put.");
      if (
        view.nodes.has(id) ||
        view.links.has(id) ||
        saved.some((a) => a.id === id)
      )
        throw Error(
          "groups.0 is a map ID. Use a distinct draft ID and put the map ID in the mark's target.",
        );
      const previous = drafts.find((g) => g.id === id);
      if (action === "edit") {
        if (!previous || !changes?.length || parts.length)
          throw Error(
            "Choose one existing draft and supply changes with empty parts.",
          );
        parts = editParts(previous.parts, changes);
        parts.forEach((p, i) => {
          const old = previous.parts[i];
          if (
            (p.kind === "vector" || p.kind === "diagram") &&
            "side" in old &&
            (old.target !== p.target || old.side !== p.side)
          ) {
            if (
              !changes.some((c) => c.path === i + ".x" || c.path === i + ".y")
            ) {
              delete p.x;
              delete p.y;
            }
          }
        });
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
      const name = title ?? previous?.title;
      const group: Annotation = {
        id,
        ...(name ? { title: name } : {}),
        level,
        cases,
        parts,
        ...(offsets?.length ? { offsets } : {}),
      };
      for (const p of parts) {
        if (
          p.kind === "note" &&
          p.source.startsWith("memory:") &&
          !channel?.canQuote(p.source, p.quote) &&
          !(
            material &&
            p.source === "memory:" + material.id &&
            material.body.includes(p.quote)
          ) &&
          !previous?.parts.some(
            (old) =>
              old.kind === "note" &&
              old.source === p.source &&
              old.quote === p.quote,
          )
        )
          throw Error(
            "Read the memory entry first and quote its body exactly.",
          );
      }
      const error = problem(group);
      if (error) throw Error(error);
      checkMotion(parts);
      if (viewport) positionArt(group, visible, view, viewport);
      change(
        previous
          ? drafts.map((a) => (a === previous ? group : a))
          : [...drafts, group],
      );
      return group;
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

  function move(a: Annotation, index: number, offset: Point, scale: number) {
    if (busy || !drafts.includes(a)) return;
    manual();
    emit?.("drawing", { target: a.id, action: "move", index, offset, scale });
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
    emit?.("drawing", { action, groups });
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
      undefined,
      { action: remove ? "remove" : "save", groups: preview.ids },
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
    draft,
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
