import { destination, type Positions } from "./layout/plan";
import { organizePatch } from "./organize";
import {
  apply,
  type GraphEdit,
  type Item,
  type Link,
  type Patch,
  type Scene,
} from "./scene";

// The host supplies the editable projection. Never infer permissions from
// model-provided IDs, or copy a widget's rendered values into a scene patch.
export type Projection = {
  nodes: ReadonlyMap<string, Item>;
  links: ReadonlyMap<string, Link>;
  hidden: ReadonlySet<string>;
};

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

function difference(base: Scene, next: Scene) {
  const original = new Map(base.nodes.map((n) => [n.id, n]));
  const edges = new Map(base.links.map((l) => [l.id, l]));
  const retained = new Set([...next.nodes, ...next.links].map((o) => o.id));
  const drop = [...base.nodes, ...base.links]
    .filter((o) => !retained.has(o.id))
    .map((o) => o.id);
  const nodes: Item[] = [];
  const move: NonNullable<Patch["move"]> = [];
  for (const n of next.nodes) {
    const old = original.get(n.id);
    if (!old || !same(n, { ...old, x: n.x, y: n.y })) nodes.push(n);
    else if (old.x !== n.x || old.y !== n.y)
      move.push({ id: n.id, x: n.x, y: n.y });
  }
  const links = next.links.filter((l) => !same(l, edges.get(l.id)));
  const unchanged = (a: NonNullable<Scene["annotations"]>[number]) =>
    same(
      a,
      base.annotations?.find((b) => b.id === a.id),
    );
  const kept = new Set(next.annotations?.filter(unchanged).map((a) => a.id));
  const addAnnotations = next.annotations?.filter((a) => !unchanged(a));
  const removeAnnotations =
    base.annotations?.filter((a) => !kept.has(a.id)).map((a) => a.id) ?? [];
  const patch: Patch = {
    rev: base.rev,
    nodes,
    move,
    links,
    drop,
    ...(addAnnotations?.length ? { addAnnotations } : {}),
    ...(removeAnnotations.length ? { removeAnnotations } : {}),
  };
  const removed = new Set(drop);
  const bindings = base.nodes.flatMap((n) =>
    n.kind === "widget"
      ? (n.bindings ?? [])
          .filter((b) => removed.has(n.id) || removed.has(b.target))
          .map((b) => n.id + " → " + b.target + "." + b.property)
      : [],
  );
  const impact = {
    added: [...nodes, ...links]
      .filter((n) => !original.has(n.id) && !edges.has(n.id))
      .map((n) => n.id),
    edited: [...nodes, ...links, ...move]
      .filter((n) => original.has(n.id) || edges.has(n.id))
      .map((n) => n.id),
    removed: drop.filter(
      (id) => original.has(id) && !removed.has(original.get(id)?.parent ?? ""),
    ),
    descendants: drop.filter((id) =>
      removed.has(original.get(id)?.parent ?? ""),
    ),
    links: drop.filter((id) => edges.has(id)),
    drawings: removeAnnotations,
    bindings,
  };
  return { patch, impact };
}

export function planEdit(
  current: Scene,
  view: Projection,
  parent: string | undefined,
  edit: GraphEdit,
  positions: Positions = [],
) {
  const { nodes = [], links = [], move = [], drop = [], updates = [] } = edit;
  const moved = new Set(move.map((n) => n.id));
  const ids = [
    ...nodes,
    ...links,
    ...move,
    ...updates.filter((n) => !moved.has(n.id)),
  ]
    .map((n) => n.id)
    .concat(drop);
  if (edit.organize?.length) {
    const changes = edit.organize.map((op) =>
      organizePatch(current, view, parent, op, positions),
    );
    if (ids.length)
      changes.push(
        planEdit(
          current,
          view,
          parent,
          { ...edit, organize: undefined },
          positions,
        ).patch,
      );
    const patch: Patch = { rev: current.rev };
    for (const key of [
      "nodes",
      "links",
      "move",
      "drop",
      "automatic",
      "relative",
      "rigid",
      "layout",
      "removeAnnotations",
      "addAnnotations",
    ] as const) {
      const values = changes.flatMap<unknown>((p) => p[key] ?? []);
      if (values.length) Object.assign(patch, { [key]: values });
    }
    const touched = [
      ...(patch.nodes ?? []),
      ...(patch.links ?? []),
      ...(patch.move ?? []),
    ]
      .map((n) => n.id)
      .concat(patch.drop ?? []);
    if (new Set(touched).size !== touched.length)
      throw Error("Conflicting edits to grouped objects.");
    const next = apply(current, patch);
    return { scene: next, patch, impact: difference(current, next).impact };
  }
  if (edit.action !== "update" || !ids.length)
    throw Error("Provide an update with nodes, updates, links, move or drop.");
  if (
    new Set(ids).size !== ids.length ||
    new Set(updates.map((n) => n.id)).size !== updates.length
  )
    throw Error("Use each ID only once per update.");
  const reserved = new Set(
    [...current.nodes, ...current.links, ...(current.annotations ?? [])].map(
      (o) => o.id,
    ),
  );
  const removed = new Set(drop);
  const added = new Set(nodes.map((n) => n.id));
  const visible = (id: string) =>
    !removed.has(id) && (view.nodes.has(id) || added.has(id));
  const editable = (id: string) => {
    const old = view.nodes.get(id);
    if (!old || old.parent !== parent || old.kind === "browser")
      throw Error("Edit only visible map objects.");
    return old;
  };
  const computed = new Map(positions.map((p) => [p.id, p]));
  function locate(n: NonNullable<GraphEdit["move"]>[number]) {
    const target = destination(n);
    const point =
      target && "x" in target
        ? target
        : !target && view.nodes.has(n.id)
          ? view.nodes.get(n.id)
          : computed.get(n.id);
    if (!point) throw Error("Missing placement for " + n.id);
    return { id: n.id, x: point.x, y: point.y };
  }
  const put: Item[] = nodes.map((n) => {
    const old = reserved.has(n.id) ? editable(n.id) : undefined;
    if (old && ["table", "chart", "widget"].includes(old.kind))
      throw Error("Use updates to edit a table, chart or widget.");
    if (
      n.kind === "widget" &&
      n.bindings?.some(
        (b) => !added.has(b.target) && !links.some((l) => l.id === b.target),
      )
    )
      throw Error("Widget bindings must target objects added together.");
    const node = { ...n };
    delete node.placement;
    return {
      ...node,
      ...locate(n),
      ...(parent ? { parent } : {}),
      ...(old?.component ? { component: old.component } : {}),
      ...(old?.group ? { group: old.group } : {}),
      ...(old?.inside ? { inside: old.inside } : {}),
    };
  });
  for (const fields of updates) {
    const old = editable(fields.id);
    if (Object.keys(fields).length === 1)
      throw Error("Specify a field to update.");
    const extras =
      old.kind === "vector"
        ? ["width", "height", "layers", "frame", "fields"]
        : old.kind === "chart"
          ? ["unit", "values", "start", "end"]
          : old.kind === "table"
            ? ["columns"]
            : old.kind === "widget"
              ? ["initial"]
              : [];
    for (const key of Object.keys(fields))
      if (!["id", "title", "detail", "color", ...extras].includes(key))
        throw Error("Invalid field " + key + " for " + old.kind + " " + old.id);
    if (fields.initial && old.kind === "widget") {
      for (const [name, value] of Object.entries(fields.initial))
        if (typeof old.initial[name] !== "string" || typeof value !== "string")
          throw Error("Invalid widget input " + name);
      put.push({
        ...old,
        ...fields,
        initial: { ...old.initial, ...fields.initial },
      });
    } else put.push({ ...old, ...fields });
  }
  for (const n of move)
    if (!view.nodes.has(n.id)) throw Error("Move only visible nodes by ID.");
  for (const l of links) {
    if (reserved.has(l.id) && !view.links.has(l.id))
      throw Error("Use a new link ID or redirect a visible link.");
    if (!visible(l.from) || !visible(l.to) || l.from === l.to)
      throw Error(
        "Link " +
          l.id +
          " must connect two different visible or newly added nodes.",
      );
  }
  for (const id of drop)
    if (!view.links.has(id) && !view.nodes.has(id))
      throw Error("Drop only visible objects.");
  const next = apply(current, {
    rev: current.rev,
    nodes: put,
    links,
    move: move.map(locate),
    drop,
  });
  const retained = new Set([...next.nodes, ...next.links].map((o) => o.id));
  const privateIds = new Set([
    ...view.hidden,
    ...current.nodes.filter((n) => n.kind === "browser").map((n) => n.id),
  ]);
  if (
    current.nodes.some((n) => !retained.has(n.id) && privateIds.has(n.id)) ||
    current.links.some(
      (l) =>
        !retained.has(l.id) &&
        [l.id, l.from, l.to].some((id) => privateIds.has(id)),
    )
  )
    throw Error("Cannot remove private or hidden objects.");
  const { patch, impact } = difference(current, next);
  const automatic = nodes
    .filter(
      (n) =>
        !reserved.has(n.id) &&
        n.x === undefined &&
        (!n.placement || "relativeTo" in n.placement),
    )
    .map((n) => n.id);
  if (automatic.length) patch.automatic = automatic;
  const relative = [...nodes, ...move].flatMap(({ id, placement }) =>
    placement && "relativeTo" in placement ? [{ id, ...placement }] : [],
  );
  if (relative.length) patch.relative = relative;
  if (edit.groups?.length)
    patch.rigid = edit.groups.map((g) => g.map((n) => n.id));
  return { scene: next, patch, impact };
}
