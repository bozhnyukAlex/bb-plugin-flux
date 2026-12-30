import { presets, vectorText } from "./annotations";
import {
  bounds,
  type Camera,
  halfHeight,
  halfWidth,
  type Size,
} from "./layout/geometry";
import { routeGraph } from "./layout/routing";
import { presentation } from "./presentation";
import type { Item, Scene, WidgetNode } from "./scene";
type Widgets = ReturnType<typeof presentation> & {
  values: Parameters<typeof presentation>[1];
};
function defaults(scene: Scene) {
  const values = (n: WidgetNode) => n.initial;
  return { ...presentation(scene.nodes, values), values };
}

function scenario(n: WidgetNode, widgets: Widgets) {
  const buttons = presets(n);
  const values = widgets.values(n);
  const matches = buttons.filter((b) =>
    Object.entries(b.set).every(
      ([k, v]) => JSON.stringify(values[k]) === JSON.stringify(v),
    ),
  );
  return {
    id: n.id,
    options: buttons.map((b) => b.label),
    active: matches.length === 1 ? matches[0].label : undefined,
    ambiguous: matches.length > 1 || undefined,
  };
}

function facts(n: Item) {
  if (n.kind === "table") return { columns: n.columns };
  if (n.kind === "chart")
    return { unit: n.unit, start: n.start, end: n.end, values: n.values };
  if (n.kind === "vector")
    return {
      text: vectorText(n).join(" · "),
      fields: n.fields,
      frame: n.frame,
    };
}

export function mapView(
  scene: Scene,
  parent: string | undefined,
  widgets: Widgets = defaults(scene),
) {
  const allowed = (n: Item) =>
    n.kind !== "browser" && !n.hidden && !widgets.hidden.has(n.id);
  const visible = scene.nodes.filter((n) => n.parent === parent && allowed(n));
  const privateText = new Set(
    scene.nodes.flatMap((n) =>
      n.kind === "widget" && !presets(n).length
        ? (n.bindings?.map((b) => b.target) ?? [])
        : [],
    ),
  );
  const nodes = new Map(visible.map((n) => [n.id, n]));
  const links = new Map(
    scene.links
      .filter(
        (l) =>
          nodes.has(l.from) &&
          nodes.has(l.to) &&
          !l.hidden &&
          !widgets.hidden.has(l.id),
      )
      .map((l) => [l.id, l]),
  );
  const children = new Set(scene.nodes.filter(allowed).map((n) => n.parent));
  const cases = visible.flatMap((n) =>
    n.kind === "widget" && presets(n).length ? [scenario(n, widgets)] : [],
  );
  const path = [scene.title];
  let at = parent;
  while (at) {
    const n = scene.nodes.find((item) => item.id === at);
    if (!n || n.kind === "browser") break;
    path.splice(1, 0, n.title);
    at = n.parent;
  }
  const descriptions = visible.map((n) => ({
    id: n.id,
    title: n.title,
    kind: n.kind,
    group: n.group,
    component: n.component,
    x: n.x,
    y: n.y,
    width: 2 * halfWidth(n),
    height: 2 * halfHeight(n),
    detail: privateText.has(n.id) ? undefined : widgets.render(n).detail,
    enter: children.has(n.id) || undefined,
  }));
  const network = routeGraph(
    new Map(
      scene.nodes
        .filter(
          (n) => n.parent === parent && !n.hidden && !widgets.hidden.has(n.id),
        )
        .map((n) => [n.id, widgets.render(n)]),
    ),
    scene.links
      .filter((l) => !l.hidden && !widgets.hidden.has(l.id))
      .map((l) => widgets.render(l)),
    undefined,
    new Set(scene.nodes.map((n) => n.parent)),
  );
  const edges = [...links.values()].map((l) => {
    const { x, y } = network.routes.get(l.id)!;
    return {
      id: l.id,
      from: l.from,
      to: l.to,
      fromColumn: l.fromColumn,
      toColumn: l.toColumn,
      x,
      y,
      label: privateText.has(l.id) ? undefined : widgets.render(l).label,
    };
  });
  const key = JSON.stringify([
    scene.rev,
    parent,
    cases,
    visible.map((n) => n.id),
    [...links.keys()],
  ]);
  return {
    key,
    level: parent ?? null,
    rev: scene.rev,
    network,
    // Occupied geometry stays opaque to voice and cannot be targeted by ID.
    obstacles: network.boxes
      .filter((b) => !nodes.has(b.id))
      .map(({ x, y, width, height }) => ({ x, y, width, height })),
    // Hidden items reserve space but do not obstruct visible routes.
    reserved: scene.nodes
      .filter((n) => n.parent === parent && n.hidden)
      .map(bounds),
    hidden: widgets.hidden,
    nodes,
    links,
    children,
    path,
    cases,
    describe(selected?: string) {
      const hidden = scene.nodes
        .filter(
          (n) =>
            n.parent === parent &&
            n.kind !== "browser" &&
            n.hidden &&
            !widgets.hidden.has(n.id),
        )
        .map((n) => n.id)
        .concat(
          scene.links
            .filter(
              (l) =>
                l.hidden &&
                nodes.has(l.from) &&
                nodes.has(l.to) &&
                !widgets.hidden.has(l.id),
            )
            .map((l) => l.id),
        );
      const summary = {
        path,
        cases,
        nodes: descriptions,
        links: edges,
        ...(hidden.length ? { hidden } : {}),
      };
      const notes = visible.flatMap((n) =>
        n.kind === "vector" || n.id === selected
          ? [{ id: n.id, ...facts(n) }]
          : [],
      );
      return { ...summary, notes };
    },
    inspect(id: string) {
      const n = nodes.get(id);
      if (!n) return edges.find((e) => e.id === id);
      return {
        node: descriptions.find((d) => d.id === id),
        ...facts(n),
        ...(n.kind === "vector" ? { layers: n.layers } : {}),
        links: edges.filter((l) => l.from === id || l.to === id),
      };
    },
    inFrame(cam: Camera, size: Size) {
      return visible
        .filter((n) => {
          const x = cam.x + n.x * cam.k,
            y = cam.y + n.y * cam.k;
          const w = halfWidth(n) * cam.k,
            h = halfHeight(n) * cam.k;
          return (
            x + w >= 0 &&
            x - w <= size.width &&
            y + h >= 0 &&
            y - h <= size.height
          );
        })
        .map((n) => n.id);
    },
  };
}

export type MapData = ReturnType<typeof mapView>;
