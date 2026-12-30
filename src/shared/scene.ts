import { z } from "zod";

import { annotation, annotationError, scenarioDefinition } from "./annotations";
import { drawingId as id, vectorFields } from "./vector";
import { widgetError, widgetFields } from "./widget";

const title = z.string().trim().min(1);
const coord = z.number().min(-50000).max(50000);
export const color = z.enum(["ice", "mint", "gold", "violet", "rose"]);
const motion = z.enum(["flow", "fast", "still"]);
export const browserBounds = {
  minWidth: 360,
  maxWidth: 1920,
  minHeight: 240,
  maxHeight: 1280,
};
export const browserSize = z.strictObject({
  width: z.int().min(browserBounds.minWidth).max(browserBounds.maxWidth),
  height: z.int().min(browserBounds.minHeight).max(browserBounds.maxHeight),
});
export const browserBar = 44;
const pageUrl = z
  .string()
  .trim()
  .max(4096)
  .refine((value) => {
    const u = URL.parse(value);
    return (
      u &&
      (u.protocol === "https:" || u.protocol === "http:") &&
      !u.username &&
      !u.password
    );
  }, "Use an HTTP(S) URL without a username or password");
const base = z.strictObject({
  id,
  parent: id.optional(),
  group: title.optional(),
  component: id.optional(),
  hidden: z.boolean().optional(),
  inside: z.string().trim().min(1).optional(),
  x: coord,
  y: coord,
  title,
  color,
  detail: z.string().optional(),
});
const symbolNode = base.extend({
  kind: z.enum([
    "client",
    "service",
    "database",
    "compute",
    "function",
    "class",
  ]),
});
const tableFields = {
  kind: z.literal("table"),
  columns: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1),
        type: z.string().trim().min(1),
        key: z.enum(["PK", "UQ", "FK"]).optional(),
        nullable: z.boolean().optional(),
      }),
    )
    .min(1),
};
const chartFields = {
  kind: z.literal("chart"),
  unit: z.string(),
  values: z.array(z.number()).min(2),
  start: z.string(),
  end: z.string(),

  display: z
    .enum(["line", "bars", "donut", "metric", "progress", "heatmap", "dial"])
    .optional(),
};
export const node = z.discriminatedUnion("kind", [
  base.extend(vectorFields),
  base.extend(widgetFields).superRefine((n, ctx) => {
    const error = widgetError(n, color.options, motion.options);
    if (error) ctx.addIssue({ code: "custom", message: n.id + ": " + error });
  }),
  base.extend({
    kind: z.literal("browser"),
    url: pageUrl,
    ...browserSize.shape,
  }),
  base.extend(tableFields),
  symbolNode,
  base.extend(chartFields),
]);
export const link = z.strictObject({
  hidden: z.boolean().optional(),
  id,
  from: id,
  to: id,
  fromColumn: z.string().min(1).optional(),
  toColumn: z.string().min(1).optional(),
  label: z.string().optional(),
  motion: motion.optional(),
});
const revision = z.number().int().nonnegative();
export const position = base.pick({ id: true, x: true, y: true });
// The host supplies the editable level and revision.
const point = z.strictObject({ x: coord, y: coord });
export const placement = z.union([
  point,
  z.strictObject({
    relativeTo: id,
    side: z.enum(["left", "right", "above", "below"]),
  }),
]);
const destination = z.strictObject({
  id,
  x: coord.optional(),
  y: coord.optional(),
  placement: placement.optional(),
});
const graphBase = base
  .omit({ parent: true, inside: true, hidden: true, component: true })
  .extend(destination.shape);
export const organize = z.strictObject({
  action: z.enum([
    "layout",
    "group",
    "ungroup",
    "reference",
    "merge",
    "hide",
    "show",
  ]),
  ids: z.array(id).min(1),
  name: title.optional(),
  newId: id.optional(),
  sameComponent: z.boolean().optional(),
});
export type Organization = z.infer<typeof organize>;
export const graphEdit = z
  .strictObject({
    action: z.literal("update"),
    organize: z.array(organize).optional(),
    nodes: z
      .array(
        z.discriminatedUnion("kind", [
          graphBase.extend({ kind: symbolNode.shape.kind }),
          graphBase.extend(vectorFields),
          graphBase.extend(tableFields),
          graphBase.extend(chartFields),
          graphBase.extend(widgetFields),
        ]),
      )
      .optional(),
    links: z.array(link).optional(),
    updates: z
      .array(
        z.strictObject({
          id,
          title: title.optional(),
          detail: base.shape.detail,
          color: color.optional(),
          width: vectorFields.width.optional(),
          height: vectorFields.height.optional(),
          layers: vectorFields.layers.optional(),
          frame: vectorFields.frame,
          fields: vectorFields.fields,
          values: chartFields.values.optional(),
          unit: chartFields.unit.optional(),
          start: chartFields.start.optional(),
          end: chartFields.end.optional(),
          columns: tableFields.columns.optional(),
          initial: widgetFields.initial.optional(),
        }),
      )
      .optional(),
    move: z.array(destination).optional(),
    drop: z.array(id).optional(),
  })
  .superRefine(({ nodes = [], move = [] }, ctx) => {
    for (const [name, items] of [
      ["nodes", nodes],
      ["move", move],
    ] as const)
      items.forEach((v, i) => {
        if (
          (v.x === undefined) !== (v.y === undefined) ||
          (v.x !== undefined && v.placement) ||
          (name === "move" && v.x === undefined && !v.placement)
        )
          ctx.addIssue({
            code: "custom",
            message:
              "Use a complete x,y pair or a single placement. Only nodes can omit both.",
            path: [name, i],
          });
      });
  });
export type GraphEdit = z.infer<typeof graphEdit> & {
  groups?: z.infer<typeof position>[][];
};

// Position, label and group belong to a particular view of a component.
// Definitions (including artwork and detail) are shared by all its views.
function shared(n: Item) {
  const fields = { ...n };
  for (const key of [
    "id",
    "x",
    "y",
    "title",
    "group",
    "hidden",
    "parent",
    "inside",
  ])
    Reflect.deleteProperty(fields, key);
  return fields;
}
function synchronize(nodes: Item[], old: Item[], put: Item[]) {
  const changed = new Map<string, Item>();
  for (const n of put) {
    if (!n.component) continue;
    const prev = old.find((o) => o.id === n.id);
    if (prev && JSON.stringify(shared(prev)) === JSON.stringify(shared(n)))
      continue;
    const other = changed.get(n.component);
    if (other && JSON.stringify(shared(other)) !== JSON.stringify(shared(n)))
      throw Error("Conflicting edits to component " + n.component);
    changed.set(n.component, n);
  }
  return nodes.map((n) => {
    const source = n.component && changed.get(n.component);
    if (!source) return n;
    const { id, x, y, title, group, hidden, parent, inside } = n;
    return {
      ...shared(source),
      id,
      x,
      y,
      title,
      ...(group ? { group } : {}),
      ...(hidden ? { hidden } : {}),
      ...(parent ? { parent } : {}),
      ...(inside ? { inside } : {}),
    };
  });
}
export const scene = z
  .strictObject({
    rev: revision,
    title,
    source: z.string().trim().min(1),
    nodes: z.array(node),
    links: z.array(link),
    annotations: z.array(annotation).optional(),
    say: z.string(),
  })
  .superRefine(({ nodes, links, annotations = [] }, ctx) => {
    const index = new Map(nodes.map((n) => [n.id, n]));
    const edges = new Map(links.map((l) => [l.id, l]));
    const bound = new Set<string>();
    const drawingIds = new Set<string>();
    const definitions = new Map<string, string>();
    for (const n of nodes) {
      if (!n.component) continue;
      const key = JSON.stringify(shared(n));
      if (
        n.kind === "widget" ||
        n.kind === "browser" ||
        (definitions.has(n.component) && definitions.get(n.component) !== key)
      )
        ctx.addIssue({
          code: "custom",
          message: "Inconsistent component " + n.component,
        });
      definitions.set(n.component, key);
    }
    for (const a of annotations) {
      const error = annotationError(a, index, edges);
      if (
        error ||
        index.has(a.id) ||
        edges.has(a.id) ||
        drawingIds.has(a.id) ||
        (a.level && !index.has(a.level))
      )
        ctx.addIssue({
          code: "custom",
          message: error ?? "Invalid drawing ID or level.",
        });
      drawingIds.add(a.id);
    }
    if (
      new Set([...index.keys(), ...links.map((l) => l.id)]).size !==
      nodes.length + links.length
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Nodes and links must have unique IDs",
      });
    }
    for (const n of nodes) {
      if (
        n.kind === "chart" &&
        n.display === "donut" &&
        (n.values.some((v) => v < 0) || n.values.every((v) => v === 0))
      )
        ctx.addIssue({
          code: "custom",
          message: "Shares must be nonnegative and total more than zero.",
        });
      if (
        n.kind === "chart" &&
        (n.display === "progress" || n.display === "dial") &&
        n.values.some((v) => v < 0 || v > 100)
      )
        ctx.addIssue({ code: "custom", message: "Use values from 0 to 100." });
      if (n.kind === "widget") {
        for (const { target, property } of n.bindings ?? []) {
          const item = index.get(target);
          const edge = edges.get(target);
          const valid = item
            ? item.parent === n.parent &&
              item.kind !== "widget" &&
              item.kind !== "browser" &&
              (property === "color" ||
                property === "visible" ||
                (property === "detail" && item.kind !== "vector"))
            : edge &&
              index.get(edge.from)?.parent === n.parent &&
              (property === "label" ||
                property === "motion" ||
                property === "visible");
          const key = target + "." + property;
          if (!valid || bound.has(key))
            ctx.addIssue({
              code: "custom",
              message: "Invalid or duplicate binding: " + key + " in " + n.id,
            });
          bound.add(key);
        }
      }
      if (
        n.kind === "table" &&
        new Set(n.columns.map((c) => c.name)).size !== n.columns.length
      )
        ctx.addIssue({
          code: "custom",
          message: "Duplicate column name in " + n.id,
        });
      const visited = new Set([n.id]);
      let p = n.parent;
      while (p) {
        if (visited.has(p) || !index.has(p)) {
          ctx.addIssue({
            code: "custom",
            message: "Cycle or missing parent for " + n.id,
          });
          break;
        }
        visited.add(p);
        p = index.get(p)?.parent;
      }
    }
    for (const l of links) {
      const a = index.get(l.from),
        b = index.get(l.to);
      if (
        l.from === l.to ||
        !a ||
        !b ||
        a.parent !== b.parent ||
        (l.fromColumn &&
          (a.kind !== "table" ||
            !a.columns.some((c) => c.name === l.fromColumn))) ||
        (l.toColumn &&
          (b.kind !== "table" || !b.columns.some((c) => c.name === l.toColumn)))
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Check the endpoints of link " + l.id,
        });
      }
    }
  });

export const patch = z
  .strictObject({
    rev: revision,
    title: title.optional(),
    source: scene.shape.source.optional(),
    nodes: scene.shape.nodes.optional(),
    links: scene.shape.links.optional(),
    move: z.array(position).optional(),
    // Transient intent for rebasing a stale placement. History stores the
    // resolved coordinates only.
    automatic: z.array(id).optional(),
    relative: z.array(placement.options[1].extend({ id })).optional(),
    layout: z.array(z.array(id).min(1)).optional(),
    rigid: z.array(z.array(id).min(1)).optional(),
    drop: z.array(id).optional(),
    addAnnotations: z.array(annotation).optional(),
    removeAnnotations: z.array(id).optional(),
    say: scene.shape.say.optional(),
  })
  .refine(
    (p) =>
      p.title ||
      p.source ||
      p.nodes?.length ||
      p.links?.length ||
      p.move?.length ||
      p.drop?.length ||
      p.addAnnotations?.length ||
      p.removeAnnotations?.length ||
      p.say !== undefined,
    "Empty patch",
  );

export type Scene = z.infer<typeof scene>;
export type Item = Scene["nodes"][number];
export type Table = Extract<Item, { kind: "table" }>;
export type BrowserNode = Extract<Item, { kind: "browser" }>;
export type VectorNode = Extract<Item, { kind: "vector" }>;
export type WidgetNode = Extract<Item, { kind: "widget" }>;
export type Link = Scene["links"][number];
export type Patch = z.infer<typeof patch>;
export const empty: Scene = {
  rev: 0,
  title: "Flux",
  source: "This thread",
  say: "",
  nodes: [],
  links: [],
};

function upsert<T extends { id: string }>(items: T[], put: T[] = []) {
  const byId = new Map(items.map((item) => [item.id, item]));
  if (new Set(put.map((n) => n.id)).size !== put.length)
    throw Error("Duplicate ID in patch");
  for (const item of put) byId.set(item.id, item);
  return [...byId.values()];
}

export function checkRevision(s: Scene, rev: number) {
  if (s.rev !== rev)
    throw Error(
      "The map has changed. Run bb flux read, review the changes, and retry the patch.",
    );
}

export function apply(s: Scene, p: Patch): Scene {
  checkRevision(s, p.rev);
  const drops = new Set(p.drop);
  for (const key of drops) {
    if (![...s.nodes, ...s.links].some((n) => n.id === key))
      throw Error("Object not found · " + key);
    for (const child of s.nodes) if (child.parent === key) drops.add(child.id);
  }
  // Redirected edges keep their identity, bindings and drawings. Only the
  // endpoints in the final graph determine which old edges disappear.
  const replaced = new Set(p.links?.map((l) => l.id));
  for (const link of s.links)
    if (!replaced.has(link.id) && (drops.has(link.from) || drops.has(link.to)))
      drops.add(link.id);
  const nodes = synchronize(
    upsert(
      s.nodes
        .filter((n) => !drops.has(n.id))
        .map((n) =>
          n.kind === "widget" && n.bindings && drops.size
            ? { ...n, bindings: n.bindings.filter((b) => !drops.has(b.target)) }
            : n,
        ),
      p.nodes,
    ),
    s.nodes,
    p.nodes ?? [],
  );
  for (const pos of p.move ?? []) {
    const index = nodes.findIndex((n) => n.id === pos.id);
    if (index < 0) throw Error("Node not found · " + pos.id);
    nodes[index] = { ...nodes[index], ...pos };
  }
  const links = upsert(
    s.links.filter((l) => !drops.has(l.id)),
    p.links,
  );
  const removed = new Set(p.removeAnnotations);
  for (const key of removed)
    if (!s.annotations?.some((a) => a.id === key))
      throw Error("Drawing not found · " + key);
  const index = new Map(nodes.map((n) => [n.id, n]));
  const edges = new Map(links.map((l) => [l.id, l]));
  // Remove dependent marks in the same history step as their invalidated anchors.
  const annotations = (s.annotations ?? [])
    .filter(
      (a) =>
        !removed.has(a.id) &&
        (!a.level || index.has(a.level)) &&
        !annotationError(a, index, edges) &&
        a.cases.every((c) => {
          const before = s.nodes.find((n) => n.id === c.widget),
            after = index.get(c.widget);
          return (
            before?.kind === "widget" &&
            after?.kind === "widget" &&
            scenarioDefinition(before) === scenarioDefinition(after)
          );
        }),
    )
    .concat(p.addAnnotations ?? []);
  return scene.parse({
    ...(annotations.length ? { annotations } : {}),
    rev: s.rev + 1,
    title: p.title ?? s.title,
    source: p.source ?? s.source,
    say: p.say ?? s.say,
    nodes,
    links,
  });
}
