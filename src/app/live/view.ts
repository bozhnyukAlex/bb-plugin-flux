import type { Item, Scene, WidgetNode } from "../../shared/scene";
import {
  type Camera,
  halfHeight,
  halfWidth,
  type Size,
} from "../canvas/geometry";
import type { useWidgets } from "../widgets/use-widgets";

type Widgets = ReturnType<typeof useWidgets>;

// Only preset buttons. Never read a form, its output, or labels bound to it.
export function presets(n: WidgetNode) {
  const controls = n.rows.flat();
  return controls.every((c) => c.type === "label" || c.type === "button")
    ? controls.filter((c) => c.type === "button")
    : [];
}
function scenario(n: WidgetNode, widgets: Widgets) {
  const buttons = presets(n);
  const values = widgets.values(n);
  return {
    id: n.id,
    options: buttons.map((b) => b.label),
    active: buttons.find((b) =>
      Object.entries(b.set).every(
        ([k, v]) => JSON.stringify(values[k]) === JSON.stringify(v),
      ),
    )?.label,
  };
}

function facts(n: Item) {
  if (n.kind === "table") return { columns: n.columns };
  if (n.kind === "chart")
    return { unit: n.unit, start: n.start, end: n.end, values: n.values };
  if (n.kind === "vector")
    return {
      text: n.layers
        .flatMap((layer) =>
          layer.shapes.flatMap((s) => (s.type === "text" ? [s.text] : [])),
        )
        .join(" · ")
        .slice(0, 3200),
    };
}

export function mapView(
  scene: Scene,
  parent: string | undefined,
  widgets: Widgets,
) {
  const allowed = (n: Item) =>
    n.kind !== "browser" && !widgets.hidden.has(n.id);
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
          nodes.has(l.from) && nodes.has(l.to) && !widgets.hidden.has(l.id),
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
    detail: privateText.has(n.id) ? undefined : widgets.render(n).detail,
    enter: children.has(n.id) || undefined,
  }));
  const edges = [...links.values()].map((l) => ({
    id: l.id,
    from: l.from,
    to: l.to,
    label: privateText.has(l.id) ? undefined : widgets.render(l).label,
  }));
  const key = JSON.stringify([
    scene.rev,
    parent,
    cases,
    visible.map((n) => n.id),
    [...links.keys()],
  ]);
  return {
    key,
    nodes,
    links,
    children,
    path,
    cases,
    describe(selected?: string) {
      const summary = { path, cases, nodes: descriptions, links: edges };
      const notes = visible.flatMap((n) =>
        n.kind === "vector" || n.id === selected
          ? [{ id: n.id, ...facts(n) }]
          : [],
      );
      const data = { ...summary, notes };
      if (JSON.stringify(data).length < 24000) return data;
      if (JSON.stringify(summary).length < 56000) return summary;
      return {
        ...summary,
        nodes: descriptions.map(({ id, title }) => ({ id, title })),
        links: edges.map(({ id, from, to }) => ({ id, from, to })),
      };
    },
    inspect(id: string) {
      const n = nodes.get(id);
      if (!n) return edges.find((e) => e.id === id);
      return {
        node: descriptions.find((d) => d.id === id),
        ...facts(n),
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
