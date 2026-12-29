import type { Projection } from "../edit";
import {
  type GraphEdit,
  type Item,
  type Link,
  node,
  type Scene,
} from "../scene";
import {
  customTemplate,
  parameters,
  type Property,
  type Template,
} from "./catalog";

type Update = Omit<NonNullable<GraphEdit["updates"]>[number], "id" | "layers">;
export function configure(t: Template, fields: Update) {
  const original = t.nodes[0];
  for (const key of Object.keys(fields))
    if (!t.editable.includes(key as Property))
      throw Error("Unknown or locked parameter " + key + " for " + t.id);
  if (fields.initial && original.kind === "widget") {
    const initial = { ...original.initial };
    for (const [key, value] of Object.entries(fields.initial)) {
      if (typeof initial[key] !== "string" || typeof value !== "string")
        throw Error("Expected editable input " + key);
      initial[key] = value;
    }
    fields = { ...fields, initial };
  }
  return node.parse({ ...original, ...fields });
}
function remap(nodes: Item[], links: Link[], make: (id: string) => string) {
  const ids = new Map([...nodes, ...links].map((n) => [n.id, make(n.id)]));
  function get(id: string) {
    const key = ids.get(id);
    if (!key) throw Error("Select the target of the widget binding too: " + id);
    return key;
  }
  return {
    nodes: nodes.map((n) => {
      const out = { ...n, id: get(n.id) };
      delete out.parent;
      delete out.component;
      delete out.group;
      delete out.hidden;
      delete out.inside;
      if (out.kind === "widget" && out.bindings)
        out.bindings = out.bindings.map((b) => ({
          ...b,
          target: get(b.target),
        }));
      return out;
    }),
    links: links.map((l) => ({
      ...l,
      id: get(l.id),
      from: get(l.from),
      to: get(l.to),
    })),
  };
}
// Always read the saved definitions. Presentation can contain private form inputs.
export function captureTemplate(
  base: Scene,
  view: Projection,
  selection: string[],
  title: string,
  category: string,
  id: string,
) {
  const selected = new Set(selection);
  const nodes = base.nodes.filter((n) => selected.has(n.id));
  if (
    !nodes.length ||
    nodes.length !== selection.length ||
    nodes.some(
      (n) =>
        n.kind === "browser" || !view.nodes.has(n.id) || view.hidden.has(n.id),
    )
  )
    throw Error("Select visible objects on one level.");
  const links = base.links.filter(
    (l) => view.links.has(l.id) && selected.has(l.from) && selected.has(l.to),
  );
  let i = 0;
  const copy = remap(nodes, links, () => "part" + ++i);
  const cx = nodes[0].x,
    cy = nodes[0].y;
  for (const n of copy.nodes) {
    n.x -= cx;
    n.y -= cy;
  }
  return customTemplate.parse({
    id,
    title,
    category,
    ...copy,
    preserve: true,
    editable: nodes.length === 1 ? parameters(nodes[0]) : [],
  });
}

export function instantiate(
  t: Template,
  id: string,
  fields: Update = {},
  placement?: NonNullable<GraphEdit["move"]>[number]["placement"],
): GraphEdit {
  const first = configure(t, fields);
  const fragment = t.nodes.length > 1;
  if (fragment && placement)
    throw Error("Place a fragment automatically, then move its nodes by ID.");
  const copy = remap(
    [first, ...structuredClone(t.nodes.slice(1))],
    t.links,
    (key) => (fragment ? id + "_" + key : id),
  );
  const nodes = copy.nodes.map((n) => {
    if (n.kind === "browser") throw Error("Browser templates are unavailable.");
    const { x, y, ...rest } = n;
    void x;
    void y;
    return placement ? { ...rest, placement } : rest;
  });
  return {
    action: "update",
    nodes,
    links: copy.links,
    ...(fragment && t.preserve
      ? { groups: [copy.nodes.map(({ id, x, y }) => ({ id, x, y }))] }
      : {}),
  };
}
