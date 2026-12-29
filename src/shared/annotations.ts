import { z } from "zod";

import { inputError } from "./input-error";
import type { Item, Link, WidgetNode } from "./scene";
import { drawingId as id, vectorFields } from "./vector";

const line = z.string().trim().min(1);
const label = z.string().trim();
const side = z.enum(["auto", "left", "right", "above", "below"]);

const color = z
  .union([
    z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use #RRGGBB, e.g. #FF3355."),
    z.enum([
      "red",
      "orange",
      "yellow",
      "lime",
      "green",
      "cyan",
      "blue",
      "purple",
      "violet",
      "pink",
      "white",
      "black",
    ]),
  ])
  .optional();
const pen = {
  color,
  style: z
    .strictObject({
      width: z.number().positive().optional(),
      opacity: z.number().min(0).max(1).optional(),
      pattern: z.enum(["solid", "dashed", "dotted"]).optional(),
      glow: z.boolean().optional(),
    })
    .optional(),
};
const mode = z.enum(["explanation", "hypothesis"]);
// Map coordinates for a standalone drawing, offsets for an attached drawing.
const transform = {
  x: z.number().optional(),
  y: z.number().optional(),
  scale: z.number().positive().optional(),
};
const blockShape = z.enum([
  "box",
  "diamond",
  "capsule",
  "cylinder",
  "hexagon",
  "ellipse",
  "cloud",
]);
export const part = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("ring"),
    target: id,
    ...pen,
    shape: z
      .enum([
        "hand",
        "ellipse",
        "box",
        "underline",
        "cross",
        "brackets",
        "highlight",
        "cloud",
      ])
      .optional(),
  }),
  z.strictObject({ kind: z.literal("arrow"), target: id, label, ...pen }),
  z.strictObject({
    kind: z.literal("proposal"),
    from: id,
    to: id,
    label: line,
    ...pen,
    both: z.boolean().optional(),
    bend: z.number().optional(),
  }),
  z.strictObject({
    kind: z.literal("note"),
    target: id,
    title: line,
    text: line,
    source: z.string(),
    quote: z.string(),
    side,
    ...pen,
  }),
  z.strictObject({
    kind: z.literal("diagram"),
    ...transform,
    target: z.string(),
    title: line,
    side,
    mode,
    ...pen,
    blocks: z
      .array(
        z.strictObject({
          id,
          label: line,
          shape: blockShape.optional(),
          color,
        }),
      )
      .min(1),
    paths: z.array(
      z.strictObject({
        from: id,
        to: id,
        label,
        color,
        both: z.boolean().optional(),
      }),
    ),
  }),
  z.strictObject({
    kind: vectorFields.kind,
    width: vectorFields.width,
    height: vectorFields.height,
    layers: vectorFields.layers,
    ...transform,
    title: line,
    mode,
    target: z.string(),
    side: side.or(z.literal("overlay")),
    color,
  }),
]);

export const drawingCommand = z.strictObject({
  temporary: z.boolean().optional(),
  action: z.enum(["put", "edit", "remove", "clear"]),
  groups: z.array(id),
  title: line.optional(),
  parts: z.array(part),
  changes: z
    .array(
      z.strictObject({
        path: z
          .string()
          .regex(
            /^(0|[1-9][0-9]*)(\.([a-zA-Z][a-zA-Z0-9]*|0|[1-9][0-9]*))+$/,
            "Use a zero-based path such as 0.layers.1.shapes.0.fill.",
          ),
        value: z.union([z.string(), z.number(), z.boolean()]),
      }),
    )
    .min(1)
    .optional(),
});

export const annotation = z.strictObject({
  id,
  title: line.optional(),
  level: z.string(),
  cases: z.array(z.strictObject({ widget: id, label: line })),
  parts: z.array(part).min(1),
  offsets: z
    .array(
      z.strictObject({
        index: z.int().nonnegative(),
        x: z.number(),
        y: z.number(),
      }),
    )
    .optional(),
});
export type Annotation = z.infer<typeof annotation>;
export type DrawingCommand = z.infer<typeof drawingCommand>;
export type Part = z.infer<typeof part>;
export type Diagram = Extract<Part, { kind: "diagram" }>;

// Only descend into own data. A pen may acquire its first style during an edit.
// Validate the full result before replacing any part of the drawing.
export function editParts(
  parts: Part[],
  changes: NonNullable<DrawingCommand["changes"]>,
) {
  const copy = structuredClone(parts);
  for (const { path, value } of changes) {
    const keys = path.split(".");
    const last = keys.pop()!;
    let at: unknown = copy;
    for (const key of keys) {
      if (
        key === "style" &&
        at &&
        typeof at === "object" &&
        Object.hasOwn(at, "kind") &&
        !Object.hasOwn(at, key)
      )
        Object.assign(at, { style: {} });
      if (!at || typeof at !== "object" || !Object.hasOwn(at, key))
        throw Error("Unknown drawing path: " + path);
      at = (at as Record<string, unknown>)[key];
    }
    if (
      !at ||
      typeof at !== "object" ||
      last === "__proto__" ||
      last === "length" ||
      last === "constructor" ||
      last === "prototype" ||
      (Array.isArray(at) && !Object.hasOwn(at, last))
    )
      throw Error("Invalid drawing field: " + path);
    (at as Record<string, unknown>)[last] = value;
  }
  const parsed = z.array(part).safeParse(copy);
  if (!parsed.success) throw Error(inputError("edit", parsed.error));
  // Width/height define the author's coordinate system. An edit specifying
  // output dimensions fits the original drawing into that box, uniformly.
  parsed.data.forEach((p, index) => {
    const old = parts[index];
    if (p.kind !== "vector" || old.kind !== "vector") return;
    const resize = (field: string) =>
      changes.some((c) => c.path === index + "." + field);
    if (!resize("width") && !resize("height")) return;
    if (resize("scale"))
      throw Error("Resize using scale or dimensions, not both.");
    p.scale = Math.min(
      resize("width") ? p.width / old.width : Infinity,
      resize("height") ? p.height / old.height : Infinity,
    );
    p.width = old.width;
    p.height = old.height;
  });
  return parsed.data;
}

// Only preset buttons. Never use form input or computed form output.
export function presets(n: WidgetNode) {
  const controls = n.rows.flat();
  return controls.every((c) => c.type === "label" || c.type === "button")
    ? controls.filter((c) => c.type === "button")
    : [];
}

export function scenarioDefinition(n: WidgetNode) {
  return JSON.stringify([n.initial, n.rows, n.bindings]);
}

export function vectorText(n: Extract<Item, { kind: "vector" }>) {
  return n.layers.flatMap((layer) =>
    layer.shapes.flatMap((s) => (s.type === "text" ? [s.text] : [])),
  );
}

export function excerpt(n: Item) {
  return [n.title, n.detail, ...(n.kind === "vector" ? vectorText(n) : [])]
    .filter(Boolean)
    .join(" ");
}

function normalize(text: string) {
  return text.replace(/\s*·\s*|\s+/gu, " ").trim();
}

export function annotationError(
  a: Annotation,
  nodes: ReadonlyMap<string, Item>,
  links: ReadonlyMap<string, Link>,
) {
  const node = (key: string) => {
    const n = nodes.get(key);
    return n && n.kind !== "browser" && (n.parent ?? "") === a.level
      ? n
      : undefined;
  };
  const edge = (key: string) => {
    const l = links.get(key);
    return l && node(l.from) && node(l.to);
  };
  if (new Set(a.cases.map((c) => c.widget)).size !== a.cases.length)
    return "Duplicate scenario widget.";
  for (const c of a.cases) {
    const w = node(c.widget);
    if (
      w?.kind !== "widget" ||
      presets(w).filter((b) => b.label === c.label).length !== 1
    )
      return "Scenario is missing or ambiguous.";
  }
  for (const p of a.parts) {
    if (p.kind === "proposal") {
      if (!node(p.from) || !node(p.to) || p.from === p.to)
        return "Use two different visible nodes for a hypothetical connection.";
    } else if (p.kind === "vector") {
      if (p.target && !node(p.target) && !edge(p.target))
        return 'vector.target must be a visible node or link ID. For a standalone drawing use target="".';
    } else if (p.kind === "diagram") {
      if (p.target && !node(p.target))
        return "Choose a visible node or an empty diagram target.";
      const ids = new Set(p.blocks.map((b) => b.id));
      if (
        ids.size !== p.blocks.length ||
        p.paths.some(
          (e) => !ids.has(e.from) || !ids.has(e.to) || e.from === e.to,
        )
      )
        return "Use unique local blocks and connect their IDs.";
    } else if (p.kind === "arrow") {
      if (!edge(p.target))
        return "Arrow requires an existing visible directed link ID.";
    } else if (p.kind === "ring") {
      if (!node(p.target)) return "Ring requires a visible node ID.";
    } else {
      if (!node(p.target) && !edge(p.target))
        return "Note requires a visible target.";
      const source = node(p.source);
      const quote = normalize(p.quote);
      if (p.source.startsWith("memory:")) {
        if (!quote || !z.uuid().safeParse(p.source.slice(7)).success)
          return "Supply memory:<id> and an exact quote from its body.";
      } else if (p.source || p.quote) {
        if (
          !source ||
          source.kind === "widget" ||
          !quote ||
          !normalize(excerpt(source)).includes(quote)
        )
          return "Quote must match the visible source node exactly.";
      }
      const numbers = (p.title + " " + p.text).match(/\d+(?:[.,]\d+)?/gu) ?? [];
      const facts: string[] = quote.match(/\d+(?:[.,]\d+)?/gu) ?? [];
      if (numbers.some((n) => !facts.includes(n)))
        return "Numeric notes require an exact quote with the same values.";
    }
  }
}

export function describesCase(
  a: Annotation,
  level: string,
  cases: Annotation["cases"],
) {
  return (
    a.level === level &&
    a.cases.length === cases.length &&
    a.cases.every((c) =>
      cases.some((v) => v.widget === c.widget && v.label === c.label),
    )
  );
}

export function hypothetical(p: Part) {
  return (
    p.kind === "proposal" ||
    ((p.kind === "diagram" || p.kind === "vector") && p.mode === "hypothesis")
  );
}
