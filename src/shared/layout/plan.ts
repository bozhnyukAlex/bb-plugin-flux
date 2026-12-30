import { z } from "zod";

import type { Projection } from "../edit";
import { frameBox, frames } from "../organize";
import { type GraphEdit, type Item, placement, position } from "../scene";
import { drawingId as id } from "../vector";
import { bounds, type Box, labelSize, portRows, portShape } from "./geometry";

const dimensions = {
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
};
const box = z.strictObject({ ...dimensions, x: z.number(), y: z.number() });
export const plan = z.strictObject({
  groups: z.array(z.array(position).min(1)).optional(),
  obstacles: z.array(box).optional(),
  frames: z.array(box).optional(),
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

// Pass geometry only to the layout process. No vector contents, widget
// values, browser URLs or drawing sources are needed for ranking.
export function layoutPlan(
  view: Projection & {
    obstacles: Box[];
    children?: ReadonlySet<string | undefined>;
  },
  edit: GraphEdit,
): Plan {
  const nodes = new Map(view.nodes);
  const at = new Map<string, z.infer<typeof placement>>();
  for (const { id, x, y } of nodes.values()) at.set(id, { x, y });
  for (const n of edit.nodes ?? []) {
    const target = destination(n);
    if (target) at.set(n.id, target);
    nodes.set(n.id, { ...n, x: 0, y: 0 });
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
    frames: frames([...view.nodes.values()])
      .filter(
        (f) =>
          !edit.nodes?.some((n) => n.group === f.name) &&
          !edit.move?.some((m) => view.nodes.get(m.id)?.group === f.name),
      )
      .map(frameBox),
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
