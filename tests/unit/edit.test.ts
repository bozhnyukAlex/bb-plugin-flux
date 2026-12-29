import { expect, test } from "vitest";

import { mapView } from "../../src/app/live/view";
import { presentation } from "../../src/app/widgets/state";
import { planEdit } from "../../src/shared/edit";
import { demo } from "../../src/shared/examples/demo";
import {
  apply,
  empty,
  graphEdit,
  type Scene,
  type WidgetNode,
} from "../../src/shared/scene";
import { scenario } from "../widgets";

const base = apply(empty, { ...demo, rev: 0 });
function projection(current: Scene) {
  const values = (w: WidgetNode) => w.initial;
  return mapView(current, undefined, {
    ...presentation(current.nodes, values),
    values,
    update: () => {},
  });
}
function update(current: Scene, changes: object) {
  const view = projection(current);
  return planEdit(
    current,
    view,
    undefined,
    graphEdit.parse({ action: "update", ...changes }),
  );
}
const extra = {
  id: "extra",
  title: "Extra",
  kind: "service",
  color: "mint",
  x: 936,
  y: 310,
} as const;
test("each graph operation commits the exact validated result", () => {
  const a = update(base, {
    nodes: [extra],
    links: [{ id: "miss", from: "gateway", to: "extra" }],
  });
  const b = update(a.scene, {
    move: [
      { id: "extra", x: 910, y: 180 },
      { id: "client", x: 70, y: 50 },
    ],
    links: [{ id: "other", from: "extra", to: "model" }],
  });
  expect(apply(a.scene, b.patch)).toEqual(b.scene);
  expect(a.scene.nodes.at(-1)?.x).toBe(936);
  expect(base.nodes).toHaveLength(5);
  expect(() => apply(base, b.patch)).toThrow(/changed/);
  expect(update(b.scene, { drop: ["extra"] }).patch.drop).toEqual([
    "extra",
    "miss",
    "other",
  ]);
});
test("graph operations are limited to editable visible objects", () => {
  expect(() => update(base, { nodes: [{ ...extra, id: "api" }] })).toThrow(
    /visible/,
  );
  expect(() =>
    update(base, { nodes: [{ ...extra, kind: "browser" }] }),
  ).toThrow();
  expect(() => update(base, { drop: ["unknown"] })).toThrow(/Drop only/);
  expect(() =>
    update(base, { links: [{ id: "x", from: "client", to: "unknown" }] }),
  ).toThrow(/visible/);
  expect(() => graphEdit.parse({ action: "accept" })).toThrow();
  expect(() =>
    update(base, { nodes: [{ ...extra, parent: "model" }] }),
  ).toThrow();
});

test("one proposal can redirect a bound edge and remove the old branch without losing the edge or its drawing", () => {
  const origin = apply(empty, {
    ...scenario,
    nodes: [...scenario.nodes!, { ...extra, id: "child", parent: "api" }],
    addAnnotations: [
      {
        id: "keep",
        level: "",
        cases: [],
        parts: [{ kind: "arrow", target: "call", label: "keep" }],
      },
      {
        id: "remove",
        level: "api",
        cases: [],
        parts: [{ kind: "ring", target: "child" }],
      },
    ],
  });
  const result = update(origin, {
    nodes: [extra],
    links: [{ id: "call", from: "request", to: "extra" }],
    drop: ["api"],
  });
  expect(result.impact).toMatchObject({
    added: ["extra"],
    removed: ["api"],
    descendants: ["child"],
    drawings: ["remove"],
    links: [],
  });
  expect(result.impact.bindings).toHaveLength(3);
  const accepted = apply(origin, result.patch);
  expect(accepted).toEqual({ ...result.scene, rev: origin.rev + 1 });
  expect(accepted.nodes[0]).toMatchObject({
    bindings: [{ target: "call" }, { target: "call" }],
  });
  expect(accepted.annotations?.map((a) => a.id)).toEqual(["keep"]);
  expect(
    apply(origin, {
      rev: origin.rev,
      nodes: [extra],
      links: result.patch.links,
      drop: ["api"],
    }),
  ).toEqual(accepted);
});
test("invalid references reject the whole operation", () => {
  expect(() =>
    update(base, {
      drop: ["model"],
      links: [{ id: "miss", from: "client", to: "model" }],
    }),
  ).toThrow(/visible/);
  expect(() => update(base, { nodes: [extra], drop: ["extra"] })).toThrow(
    /once/,
  );
});
test("private nodes and hidden dependents cannot be reached through visible parents or guessed IDs", () => {
  const origin = apply(base, {
    rev: base.rev,
    nodes: [
      {
        ...extra,
        kind: "browser",
        parent: "cache",
        width: 800,
        height: 500,
        url: "https://example.com",
      },
    ],
  });
  expect(() => update(origin, { drop: ["cache"] })).toThrow(/private/);
  expect(() => update(origin, { nodes: [extra] })).toThrow(/visible/);
  const view = projection(base);
  view.hidden.add("hit");
  view.links.delete("hit");
  expect(() =>
    planEdit(base, view, undefined, { action: "update", drop: ["cache"] }),
  ).toThrow(/hidden/);
  expect(() =>
    planEdit(base, view, undefined, {
      action: "update",
      links: [{ id: "hit", from: "client", to: "model" }],
    }),
  ).toThrow(/visible/);
});
