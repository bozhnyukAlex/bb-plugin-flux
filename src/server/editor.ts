import { randomUUID } from "node:crypto";

import { z } from "zod";

import {
  type DrawingCommand,
  drawingCommand,
  part,
} from "../shared/annotations";
import type { CanvasRequest } from "../shared/conversation";
import { builtins, search, type Template } from "../shared/library/catalog";
import { instantiate } from "../shared/library/instantiate";
import {
  color,
  type DraftCommand,
  draftCommand,
  link,
  placement,
} from "../shared/scene";
import { cardFields, drawingId as id, vectorFields } from "../shared/vector";

const mark = drawingCommand.extend({
  action: z.enum(["put", "edit", "remove"]),
});
const [ring, arrow, proposal, note, , illustration] = part.options;
export const annotate = mark.extend({
  parts: z.array(z.discriminatedUnion("kind", [ring, arrow, proposal, note])),
});
export const vector = mark.extend({ parts: z.array(illustration).max(1) });
const fields = {
  id,
  title: z.string().trim().min(1).optional(),
  detail: z.string().optional(),
  color: color.optional(),
  placement: placement.optional(),
  frame: vectorFields.frame,
  fields: cardFields.optional(),
  width: vectorFields.width.optional(),
  height: vectorFields.height.optional(),
  values: z.array(z.number()).min(2).optional(),
  unit: z.string().optional(),
  start: z.string().optional(),
  end: z.string().optional(),
  columns: z
    .array(
      z.strictObject({
        name: z.string(),
        type: z.string(),
        key: z.enum(["PK", "FK", "UQ"]).optional(),
        nullable: z.boolean().optional(),
      }),
    )
    .optional(),
  inputs: z.array(z.strictObject({ name: id, value: z.string() })).optional(),
};
export const editGraph = z.strictObject({
  nodes: z.array(z.strictObject({ ...fields, template: id })).optional(),
  fragments: z.array(z.strictObject({ id, template: id })).optional(),
  links: z.array(link).optional(),
  drop: z.array(id).optional(),
});
export const updateObjects = z.strictObject({
  objects: z.array(z.strictObject(fields)).min(1),
});
export const draft = z.strictObject({
  action: z.enum([
    "inspect",
    "undo",
    "discard",
    "clear_marks",
    "undo_marks",
    "preview_save",
  ]),
  groups: z.array(id).optional(),
});
export const editSchemas = {
  edit_graph: editGraph,
  update_objects: updateObjects,
  draw_vector: vector,
  annotate,
  draft,
};
export type Change = Extract<
  CanvasRequest["command"],
  { action: "graph" | "marks" }
>;
type Command = CanvasRequest["command"];
function find(library: Template[], id: string, fragment?: boolean) {
  const entry = library.find((t) => t.id === id);
  if (!entry) throw Error("Unknown template " + id + ". Use canvas search.");
  const isFragment = entry.nodes.length > 1;
  if (fragment !== undefined && fragment !== isFragment)
    throw Error("Use " + (fragment ? "nodes" : "fragments") + " for " + id);
  return entry;
}
export function lookup(
  library: Template[],
  action: "search" | "describe",
  option: string,
) {
  if (action === "search")
    return {
      matches: search(library, option).map(({ id, title, nodes }) => ({
        id,
        title,
        type: nodes.length === 1 ? "element" : "fragment",
      })),
    };
  const t = find(library, option);
  const n = t.nodes[0];
  return {
    id: t.id,
    title: t.title,
    category: t.category,
    parameters: t.editable.map((k) => (k === "initial" ? "inputs" : k)),
    kind: t.nodes.length > 1 ? "fragment" : n.kind,
    ...(n.kind === "widget" && t.editable.includes("initial")
      ? {
          inputs: n.rows
            .flat()
            .filter((c) => "bind" in c && c.type !== "output"),
        }
      : {}),
    ...(n.kind === "vector" && t.editable.includes("fields")
      ? { fields: n.fields?.map((f) => f.name) }
      : {}),
    nodes: t.nodes.length,
    links: t.links.length,
  };
}
function properties({
  inputs,
  ...other
}: Omit<z.infer<typeof updateObjects>["objects"][number], "id" | "placement">) {
  if (!inputs) return other;
  const initial = Object.fromEntries(
    inputs.map(({ name, value }) => [name, value]),
  );
  if (Object.keys(initial).length !== inputs.length)
    throw Error("Duplicate widget input.");
  return { ...other, initial };
}
function validate(edit: DraftCommand): DraftCommand {
  const { groups, ...command } = edit;
  return {
    ...draftCommand.parse(command),
    ...(groups?.length ? { groups } : {}),
  };
}
function graph(args: z.infer<typeof editGraph>, library: Template[]): Change {
  const ids = new Map<string, string>();
  for (const n of [...(args.nodes ?? []), ...(args.fragments ?? [])]) {
    if (ids.has(n.id)) throw Error("Duplicate local ID " + n.id);
    ids.set(n.id, n.id + "_" + randomUUID().slice(0, 8));
  }
  const ref = (key: string) => ids.get(key) ?? key;
  const entries = (args.nodes ?? []).map(
    ({ id, template, placement: at, ...params }) => {
      const t = find(library, template, false);
      if (
        t.nodes[0].kind === "chart" &&
        !t.id.startsWith("user_") &&
        !params.values
      )
        throw Error("Supply actual chart values.");
      if (t.nodes[0].kind === "chart" && !t.id.startsWith("user_")) {
        params.detail ??= "";
        params.unit ??=
          template === "progress" || template === "dial" ? "%" : "";
        params.start ??= "";
        params.end ??= "";
      }
      return instantiate(
        t,
        ref(id),
        properties(params),
        at && "relativeTo" in at
          ? { ...at, relativeTo: ref(at.relativeTo) }
          : at,
      );
    },
  );
  for (const { id, template } of args.fragments ?? [])
    entries.push(instantiate(find(library, template, true), ref(id)));
  const edit = validate({
    action: "update",
    nodes: entries.flatMap((e) => e.nodes ?? []),
    groups: entries.flatMap((e) => e.groups ?? []),
    links: [
      ...entries.flatMap((e) => e.links ?? []),
      ...(args.links ?? []).map((l) => ({
        ...l,
        from: ref(l.from),
        to: ref(l.to),
      })),
    ],
    drop: args.drop ?? [],
  });
  if (!edit.nodes?.length && !edit.links?.length && !edit.drop?.length)
    throw Error("Empty graph edit.");
  return { action: "graph", edit };
}
export function prepare(
  name: keyof typeof editSchemas,
  raw: unknown,
  library: Template[] = builtins,
): Command {
  switch (name) {
    case "edit_graph":
      return graph(editGraph.parse(raw), library);
    case "update_objects": {
      const { objects } = updateObjects.parse(raw);
      const updates = objects.flatMap(({ id, placement, ...params }) => {
        if (Object.keys(params).length) return [{ id, ...properties(params) }];
        if (!placement) throw Error("Specify a change for " + id);
        return [];
      });
      const move = objects.flatMap(({ id, placement }) =>
        placement ? [{ id, placement }] : [],
      );
      return {
        action: "graph",
        edit: validate({ action: "update", updates, move }),
      };
    }
    case "annotate":
      return { action: "marks", edit: annotate.parse(raw) };
    case "draw_vector":
      return { action: "marks", edit: vector.parse(raw) };
    case "draft": {
      const { action, groups = [] } = draft.parse(raw);
      if (groups.length && action !== "preview_save")
        throw Error("Only preview_save accepts groups.");
      if (action === "inspect")
        return { action: "inspect", targets: [], option: "" };
      if (action === "undo" || action === "discard")
        return { action: "graph", edit: { action } };
      return {
        action: "marks",
        edit: {
          action:
            action === "clear_marks"
              ? "clear"
              : action === "undo_marks"
                ? "undo"
                : "preview_save",
          groups,
          parts: [],
        },
      };
    }
  }
}

// All commands in one response observe the same version. Join compatible
// writes before placement so completion order cannot choose a winner.
export function mergeChanges(changes: Change[]): Change {
  if (changes.length === 1) return changes[0];
  const updates = new Map<
    string,
    NonNullable<DraftCommand["updates"]>[number]
  >();
  const moved = new Map<string, NonNullable<DraftCommand["move"]>[number]>();
  const marked = new Set<string>();
  const put = new Set<string>(),
    removed = new Set<string>(),
    marks: DrawingCommand[] = [];
  const graph: DraftCommand = {
    action: "update",
    nodes: [],
    links: [],
    groups: [],
  };
  function conflict(id: string): never {
    throw Error(
      "Conflicting parallel edits to " + id + ". Retry as one operation.",
    );
  }
  function history(): never {
    throw Error("Draft history commands require a separate response.");
  }
  for (const command of changes) {
    if (command.action === "marks") {
      const drawing = command.edit;
      if (!["put", "edit", "remove"].includes(drawing.action)) history();
      for (const id of drawing.groups) {
        if (marked.has(id)) conflict(id);
        marked.add(id);
      }
      marks.push(drawing);
      continue;
    }
    const e = command.edit;
    if (e.action !== "update") history();
    for (const n of [...(e.nodes ?? []), ...(e.links ?? [])]) {
      if (put.has(n.id)) conflict(n.id);
      put.add(n.id);
    }
    graph.nodes!.push(...(e.nodes ?? []));
    graph.links!.push(...(e.links ?? []));
    graph.groups!.push(...(e.groups ?? []));
    for (const id of e.drop ?? []) removed.add(id);
    for (const m of e.move ?? []) {
      if (
        moved.has(m.id) &&
        JSON.stringify(moved.get(m.id)) !== JSON.stringify(m)
      )
        conflict(m.id);
      moved.set(m.id, m);
    }
    for (const u of e.updates ?? []) {
      const prev = updates.get(u.id);
      if (prev)
        for (const [key, value] of Object.entries(u)) {
          if (
            Object.hasOwn(prev, key) &&
            JSON.stringify(prev[key as keyof typeof prev]) !==
              JSON.stringify(value)
          )
            conflict(u.id + "." + key);
        }
      updates.set(u.id, { ...prev, ...u });
    }
  }
  for (const id of removed)
    if (put.has(id) || moved.has(id) || updates.has(id)) conflict(id);
  for (const l of graph.links!)
    for (const id of [l.from, l.to]) if (removed.has(id)) conflict(id);
  for (const mark of marks)
    for (const p of mark.parts)
      for (const id of "target" in p ? [p.target] : [p.from, p.to])
        if (removed.has(id)) conflict(id);
  if (marks.length === changes.length)
    return { action: "marks", edit: marks[0], more: marks.slice(1) };
  return {
    action: "graph",
    edit: validate({
      ...graph,
      drop: [...removed],
      updates: [...updates.values()],
      move: [...moved.values()],
    }),
    ...(marks.length ? { marks } : {}),
  };
}
