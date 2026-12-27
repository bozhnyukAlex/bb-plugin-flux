import { z } from "zod";

import type { Item, Link, WidgetNode } from "./scene";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/);
const line = z.string().trim().min(1).max(120);
const label = z.string().trim().max(64);
const side = z.enum(["auto", "left", "right", "above", "below"]);

export const part = z.union([
  z.strictObject({ kind: z.literal("ring"), target: id }),
  z.strictObject({ kind: z.literal("arrow"), target: id, label }),
  z.strictObject({
    kind: z.literal("proposal"),
    from: id,
    to: id,
    label: line,
  }),
  z.strictObject({
    kind: z.literal("note"),
    target: id,
    title: line,
    text: line,
    source: z.string(),
    quote: z.string().max(480),
    side,
  }),
  z.strictObject({
    kind: z.literal("diagram"),
    target: z.string(),
    title: line,
    side,
    mode: z.enum(["explanation", "hypothesis"]),
    blocks: z.array(z.strictObject({ id, label: line })).min(1),
    paths: z.array(z.strictObject({ from: id, to: id, label })),
  }),
]);

export const drawingCommand = z.strictObject({
  action: z.enum(["put", "remove", "undo", "clear", "preview_save"]),
  groups: z.array(id),
  parts: z.array(part),
});

export const annotation = z.strictObject({
  id,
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
      if (p.source || p.quote) {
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
    p.kind === "proposal" || (p.kind === "diagram" && p.mode === "hypothesis")
  );
}
