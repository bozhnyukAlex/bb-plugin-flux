import { z } from "zod";

import type { Projection } from "../edit";
import { type GraphEdit, type Item, placement, position } from "../scene";
import { drawingId as id } from "../vector";
import { bounds, type Box, labelSize, portRows, portShape } from "./geometry";

const dimensions = {
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
};
const box = z.strictObject({ ...dimensions, x: z.number(), y: z.number() });
export const plan = z.strictObject({
  sections: z.array(z.array(position).min(1)).optional(),
  groups: z.array(z.array(position).min(1)).optional(),
  obstacles: z.array(box).optional(),
  reserved: z.array(box).optional(),
  nodes: z.array(
    z.strictObject({
      id,
      ...dimensions,
      symbol: z.boolean().optional(),
      badge: box.optional(),
      area: z.int().nonnegative().optional(),
      at: placement.optional(),
    }),
  ),
  links: z.array(
    z.strictObject({
      id,
      from: id,
      to: id,
      ...dimensions,
      fromRow: z.number().optional(),
      toRow: z.number().optional(),
    }),
  ),
});
export const positions = z.array(position);
export type Plan = z.infer<typeof plan>;
export type Positions = z.infer<typeof positions>;

type Destination = NonNullable<GraphEdit["move"]>[number];
export function destination(n: Destination) {
  if (n.x !== undefined && n.y !== undefined && !n.placement)
    return { x: n.x, y: n.y };
  if (n.x !== undefined || n.y !== undefined)
    throw Error("Invalid placement for " + n.id);
  return n.placement;
}

export function needsPlacement(edit: GraphEdit) {
  return !!(
    edit.nodes?.length ||
    edit.move?.length ||
    edit.organize?.some((o) => o.action === "layout")
  );
}

// Pass geometry only to the layout process. No vector contents, widget
// values, browser URLs or drawing sources are needed for ranking.
export function layoutPlan(
  view: Projection & {
    obstacles: Box[];
    reserved?: Box[];
    children?: ReadonlySet<string | undefined>;
  },
  edit: GraphEdit,
  release: ReadonlySet<string> = new Set(),
): Plan {
  const nodes = new Map(view.nodes);
  const at = new Map<string, z.infer<typeof placement>>();
  for (const { id, x, y } of nodes.values())
    if (!release.has(id)) at.set(id, { x, y });
  for (const n of edit.nodes ?? []) {
    const target = destination(n);
    if (target) at.set(n.id, target);
    nodes.set(n.id, {
      ...n,
      group: nodes.get(n.id)?.group ?? n.group,
      x: 0,
      y: 0,
    });
  }
  for (const fields of edit.updates ?? []) {
    const old = nodes.get(fields.id);
    if (old) nodes.set(fields.id, { ...old, ...fields } as Item);
  }
  for (const n of edit.move ?? []) {
    const target = destination(n);
    if (!target) throw Error("Missing destination for " + n.id);
    at.set(n.id, target);
  }
  const sections: Positions[] = [];
  const selected = new Set<string>();
  for (const op of edit.organize ?? []) {
    if (op.action !== "layout") continue;
    const byArea = new Map<string | undefined, Positions>();
    for (const id of op.ids) {
      if (selected.has(id)) throw Error("Choose distinct objects.");
      const item = view.nodes.get(id);
      if (!item || item.kind === "browser")
        throw Error("Choose visible nodes on this level.");
      if (
        edit.move?.some((m) => m.id === id) ||
        edit.drop?.includes(id) ||
        edit.nodes?.some((n) => n.id === id)
      )
        throw Error("Conflicting edits to " + id);
      selected.add(id);
      at.delete(id);
      const list = byArea.get(item.group) ?? [];
      list.push({ id, x: item.x, y: item.y });
      byArea.set(item.group, list);
    }
    sections.push(...byArea.values());
  }
  const edges = new Map(view.links);
  for (const l of edit.links ?? []) edges.set(l.id, l);
  for (const id of edit.drop ?? []) {
    nodes.delete(id);
    edges.delete(id);
  }
  // Share group membership, never names or contents.
  const areas = new Map<string, number>();
  for (const n of nodes.values())
    if (n.group && !areas.has(n.group)) areas.set(n.group, areas.size);
  return {
    obstacles: view.obstacles,
    ...(view.reserved?.length ? { reserved: view.reserved } : {}),
    ...(sections.length ? { sections } : {}),
    ...(edit.groups ? { groups: edit.groups } : {}),
    nodes: [...nodes.values()].map((n) => {
      const { width, height } = bounds(n);
      return {
        id: n.id,
        ...portShape(n, view.children?.has(n.id)),
        ...(n.group && { area: areas.get(n.group) }),
        width,
        height,
        ...(at.has(n.id) ? { at: at.get(n.id)! } : {}),
      };
    }),
    links: [...edges.values()]
      .filter((l) => nodes.has(l.from) && nodes.has(l.to))
      .map((link) => {
        const { id, from, to, label } = link;
        const { width, height } = label
          ? labelSize(label)
          : { width: 0, height: 0 };
        return { id, from, to, width, height, ...portRows(link, nodes) };
      }),
  };
}
