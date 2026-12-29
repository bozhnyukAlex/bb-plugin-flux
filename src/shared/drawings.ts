import {
  type Annotation,
  annotationError,
  type DrawingCommand,
  editParts,
} from "./annotations";
import type { Projection } from "./edit";
function drawingGroup(
  { action, groups, parts, changes, title }: DrawingCommand,
  {
    view,
    existing,
    level,
    cases,
    canQuote,
    material,
  }: {
    view: Projection;
    existing: Annotation[];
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
    throw Error("groups must contain exactly one drawing ID.");
  if (action === "put" && !parts.length)
    throw Error("parts must contain at least one mark for put.");
  if (view.nodes.has(id) || view.links.has(id))
    throw Error(
      "groups.0 is a map ID. Use a distinct drawing ID and put the map ID in the mark's target.",
    );
  const previous = existing.find((g) => g.id === id);
  if (action === "edit") {
    if (!previous || !changes?.length || parts.length)
      throw Error(
        "Choose one existing drawing and supply changes with empty parts.",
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

// Resolve IDs against the visible level and scenario. Local ink is never part
// of the shared patch, even when both arrive in the same model response.
export function planDrawings(
  commands: DrawingCommand[],
  context: Omit<Parameters<typeof drawingGroup>[1], "existing"> & {
    saved: Annotation[];
    temporary: Annotation[];
    position?: (a: Annotation, others: Annotation[]) => void;
  },
) {
  const local = new Map(context.temporary.map((a) => [a.id, a]));
  const shared = new Map(context.saved.map((a) => [a.id, a]));
  const groups: Annotation[] = [];
  for (const command of commands) {
    const { action, parts, changes, title, groups: ids } = command;
    if (action === "clear" || action === "remove") {
      if (
        parts.length ||
        changes ||
        title ||
        (action === "clear") !== !ids.length
      )
        throw Error("Specify IDs only for remove. Clear takes no IDs.");
      if (action === "clear") local.clear();
      for (const id of ids)
        if (!local.delete(id) && !shared.delete(id))
          throw Error("Unknown drawing " + id);
      continue;
    }
    const id = ids[0];
    const temporary = command.temporary ?? local.has(id);
    if (temporary ? shared.has(id) : local.has(id))
      throw Error("Use a distinct ID for temporary drawings.");
    const target = temporary ? local : shared;
    const group = drawingGroup(command, {
      ...context,
      existing: [...target.values()],
    });
    context.position?.(
      group,
      [...shared.values(), ...local.values()].filter((a) => a.id !== id),
    );
    groups.push(group);
    target.set(id, group);
  }
  const removeAnnotations = context.saved
    .filter((a) => shared.get(a.id) !== a)
    .map((a) => a.id);
  const addAnnotations = [...shared.values()].filter(
    (a) => !context.saved.includes(a),
  );
  const patch =
    removeAnnotations.length || addAnnotations.length
      ? { addAnnotations, removeAnnotations }
      : undefined;
  return { groups, temporary: [...local.values()], patch };
}
