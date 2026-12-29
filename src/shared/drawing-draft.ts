import {
  type Annotation,
  annotationError,
  type DrawingCommand,
  editParts,
} from "./annotations";
import type { Projection } from "./draft";
export type DrawingBook = { drafts: Annotation[]; past: Annotation[][] };
export function withoutSaved(
  { drafts, past }: DrawingBook,
  ids: string[],
): DrawingBook {
  const remaining = (list: Annotation[]) =>
    list.filter((a) => !ids.includes(a.id));
  const steps = [...past, drafts].map(remaining);
  const history = steps.filter((step, i) => {
    const next = steps[i + 1];
    return (
      next &&
      (next.length !== step.length || step.some((a, j) => a !== next[j]))
    );
  });
  return { drafts: steps.at(-1)!, past: history };
}
export function drawingGroup(
  { action, groups, parts, changes, title }: DrawingCommand,
  {
    view,
    drafts,
    saved,
    level,
    cases,
    canQuote,
    material,
  }: {
    view: Projection;
    drafts: Annotation[];
    saved: Annotation[];
    level: string;
    cases: Annotation["cases"];
    canQuote?: (source: string, quote: string) => boolean;
    material?: { id: string; body: string };
  },
) {
  const id = groups[0];
  if (title && action !== "put" && action !== "edit")
    throw Error("Only put or edit can name a drawing.");
  if (changes && action !== "edit") throw Error("Only edit accepts changes.");
  if (action !== "put" && action !== "edit")
    throw Error("Expected put or edit.");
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
        if (!changes.some((c) => c.path === i + ".x" || c.path === i + ".y")) {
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
      !canQuote?.(p.source, p.quote) &&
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
      throw Error("Read the memory entry first and quote its body exactly.");
  }
  const error = annotationError(group, view.nodes, view.links);
  if (error) throw Error(error);
  return group;
}
