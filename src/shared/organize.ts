import type { Projection } from "./edit";
import { envelope, framed } from "./layout/composition";
import { fitGroup } from "./layout/fit";
import { bounds } from "./layout/geometry";
import type { Positions } from "./layout/plan";
import { type Item, type Organization, type Patch, type Scene } from "./scene";

export function groupBounds(nodes: Item[]) {
  const { x, y, width, height } = framed(envelope(nodes.map(bounds)));
  return { x: x - width / 2, y: y - height / 2, width, height };
}
export function frameBox({
  x,
  y,
  width,
  height,
}: ReturnType<typeof groupBounds>) {
  return { x: x + width / 2, y: y + height / 2, width, height };
}
export function frames(nodes: Item[]) {
  const groups = new Map<string, Item[]>();
  for (const n of nodes)
    if (n.group) {
      const list = groups.get(n.group) ?? [];
      list.push(n);
      groups.set(n.group, list);
    }
  return [...groups].map(([name, items]) => ({
    name,
    items,
    ...groupBounds(items),
  }));
}

function pack(members: Item[], fixed: Item[], anchor: Item, previous?: Item) {
  if (!members.length) return [];
  const area = groupBounds(members);
  const target = {
    x: anchor.x + (bounds(anchor).width + area.width) / 2 + 86,
    y:
      anchor.y +
      (previous
        ? (Math.min(...members.map((n) => n.y - bounds(n).height / 2)) +
            Math.max(...members.map((n) => n.y + bounds(n).height / 2))) /
            2 -
          previous.y
        : 0),
  };
  const positions = fitGroup(
    members.map((n) => ({ id: n.id, ...bounds(n) })),
    fixed.map(bounds),
    target,
  );
  return members.map((n, i) => ({
    ...n,
    x: positions[i].x,
    y: positions[i].y,
  }));
}

export function organizePatch(
  s: Scene,
  view: Projection,
  parent: string | undefined,
  op: Organization,
  positions: Positions = [],
): Patch {
  const { action, ids, name, newId } = op;
  const rev = s.rev;
  const level = s.nodes.filter((n) => n.parent === parent);
  const selected = new Set(ids);
  if (selected.size !== ids.length) throw Error("Choose distinct objects.");
  if (action === "hide" || action === "show") {
    const hidden = action === "hide";
    const allowed = new Set(
      level
        .filter((n) => n.kind !== "browser" && !view.hidden.has(n.id))
        .map((n) => n.id),
    );
    const nodes = level
      .filter((n) => selected.has(n.id) && allowed.has(n.id))
      .map((n) => ({ ...n, hidden }));
    const links = s.links
      .filter(
        (l) =>
          selected.has(l.id) &&
          allowed.has(l.from) &&
          allowed.has(l.to) &&
          !view.hidden.has(l.id),
      )
      .map((l) => ({ ...l, hidden }));
    if (nodes.length + links.length !== ids.length)
      throw Error("Choose objects on this level.");
    return { rev, nodes, links };
  }
  const items = ids.map((id) => {
    const item = view.nodes.get(id);
    if (!item || item.parent !== parent || item.kind === "browser")
      throw Error("Choose visible nodes on this level.");
    return item;
  });
  if (action === "layout") {
    const byId = new Map(positions.map((p) => [p.id, p]));
    return {
      rev,
      layout: [ids],
      move: items.map(({ id }) => {
        const point = byId.get(id);
        if (!point) throw Error("Missing placement for " + id);
        return { id, x: point.x, y: point.y };
      }),
    };
  }
  if (action === "group" || action === "ungroup") {
    if (action === "group" && !name) throw Error("Name the group.");
    return {
      rev,
      nodes: items.map((item) => {
        const node = { ...item };
        if (action === "group") node.group = name;
        else delete node.group;
        return node;
      }),
    };
  }
  const [anchor, other] = items;
  if (action === "reference") {
    if (
      !newId ||
      items.length !== 1 ||
      anchor.kind === "widget" ||
      [...s.nodes, ...s.links, ...(s.annotations ?? [])].some(
        (n) => n.id === newId,
      )
    )
      throw Error("Choose a component and a new view ID.");
    const source = { ...anchor, component: anchor.component ?? anchor.id };
    const copy = { ...source, id: newId };
    delete copy.inside;
    delete copy.group;
    if (name) copy.group = name;
    return {
      rev,
      nodes: [source, ...pack([copy], level, anchor)],
      automatic: [newId],
    };
  }
  if (
    items.length !== 2 ||
    (!(anchor.component && anchor.component === other.component) &&
      !(
        op.sameComponent &&
        anchor.kind === other.kind &&
        anchor.kind !== "widget" &&
        !other.component
      ))
  )
    throw Error(
      "Merge two references to the same component, anchor first. Matching names alone are insufficient.",
    );
  if (other.detail && other.detail !== anchor.detail)
    throw Error("Preserve the other description on the anchor before merging.");
  if (s.nodes.some((n) => n.parent === other.id))
    throw Error("Keep the view with nested objects as the anchor.");
  const grouped = level.filter(
    (n) =>
      selected.has(n.id) ||
      (n.group && (n.group === other.group || n.group === anchor.group)),
  );
  if (grouped.some((n) => !view.nodes.has(n.id)))
    throw Error("Reveal all group members before merging.");
  const moving = grouped.filter(
    (n) =>
      n.group &&
      n.group === other.group &&
      other.group !== anchor.group &&
      n.id !== other.id,
  );
  const fixed = level.filter((n) => n.id !== other.id && !moving.includes(n));
  const moved = pack(moving, fixed, anchor, other);
  const redirect = (id: string) => (id === other.id ? anchor.id : id);
  const nodes: Item[] = grouped
    .filter((n) => n.id !== other.id)
    .map((n) => ({
      ...(moved.find((m) => m.id === n.id) ?? n),
      group: name ?? anchor.group ?? other.group ?? anchor.title,
    }));
  const links = s.links
    .filter((l) => l.from === other.id || l.to === other.id)
    .map((l) => {
      if (!view.links.has(l.id))
        throw Error("Reveal dependent links before merging.");
      return { ...l, from: redirect(l.from), to: redirect(l.to) };
    });
  for (const n of level) {
    if (n.kind !== "widget" || !n.bindings?.some((b) => b.target === other.id))
      continue;
    if (!view.nodes.has(n.id))
      throw Error("Reveal dependent widgets before merging.");
    const match = nodes.find((t) => t.id === n.id);
    const updated = {
      ...(match ?? n),
      bindings: n.bindings.map((b) => ({ ...b, target: redirect(b.target) })),
    };
    if (match) Object.assign(match, updated);
    else nodes.push(updated);
  }
  const addAnnotations = (s.annotations ?? []).flatMap((a) => {
    const parts = a.parts.map((p) =>
      p.kind === "proposal"
        ? { ...p, from: redirect(p.from), to: redirect(p.to) }
        : p.kind === "note"
          ? { ...p, target: redirect(p.target), source: redirect(p.source) }
          : { ...p, target: redirect(p.target) },
    );
    return JSON.stringify(parts) === JSON.stringify(a.parts)
      ? []
      : [{ ...a, parts }];
  });
  return {
    rev,
    nodes,
    links,
    drop: [other.id],
    addAnnotations,
    removeAnnotations: addAnnotations.map((a) => a.id),
  };
}
