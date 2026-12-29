import { expect, test } from "vitest";

import { mapView } from "../../src/app/live/view";
import { presentation } from "../../src/app/widgets/state";
import { advance, initialDraft, propose } from "../../src/shared/draft";
import { demo } from "../../src/shared/examples/demo";
import {
  apply,
  draftCommand,
  empty,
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
function update(current: Scene, changes: object, origin = base) {
  const view = projection(current);
  return propose(
    origin,
    current,
    view,
    undefined,
    draftCommand.parse({ action: "update", ...changes }),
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
test("an incremental draft has the same result as one accepted patch", () => {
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
  expect(apply(base, b.patch)).toEqual({ ...b.scene, rev: base.rev + 1 });
  expect(a.scene.nodes.at(-1)?.x).toBe(936);
  expect(base.nodes).toHaveLength(5);
  expect(() => apply({ ...base, rev: 2 }, b.patch)).toThrow(/changed/);
  expect(update(b.scene, { drop: ["extra"] }).patch.drop).toEqual(["miss"]);
});
test("draft operations are limited to editable visible objects", () => {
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
  expect(() => draftCommand.parse({ action: "accept" })).toThrow();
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
  const result = update(
    origin,
    {
      nodes: [extra],
      links: [{ id: "call", from: "request", to: "extra" }],
      drop: ["api"],
    },
    origin,
  );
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
test("changes compound against the same revision, undo one batch, cancel net-zero drafts and retain stale steps", () => {
  const change = (fields: object) =>
    draftCommand.parse({ action: "update", ...fields });
  const a = advance(
    initialDraft,
    base,
    projection(base),
    undefined,
    change({ nodes: [extra] }),
  );
  const b = advance(
    a,
    base,
    projection(a.steps[0].scene),
    undefined,
    change({ drop: ["extra"] }),
  );
  expect(b).toEqual({ version: 2, steps: [] });
  const c = advance(
    b,
    base,
    projection(base),
    undefined,
    change({
      updates: [{ id: "gateway", title: "New" }],
      move: [{ id: "model", x: 1, y: 2 }],
    }),
  );
  expect(c.steps[0].scene.nodes[1]).toEqual({ ...base.nodes[1], title: "New" });
  const d = advance(
    c,
    base,
    projection(c.steps[0].scene),
    undefined,
    change({ drop: ["model"] }),
  );
  expect(d.steps[1].patch.move).toEqual([]);
  expect(d.steps[1].patch.drop).toEqual(["model", "miss"]);
  expect(
    advance(d, base, projection(d.steps[1].scene), undefined, {
      action: "undo",
    }),
  ).toEqual({ ...c, version: 5 });
  expect(() =>
    advance(
      c,
      { ...base, rev: 2 },
      projection(base),
      undefined,
      change({ nodes: [extra] }),
    ),
  ).toThrow(/stale/);
  expect(
    advance(c, { ...base, rev: 2 }, projection(base), undefined, {
      action: "discard",
    }).steps,
  ).toEqual([]);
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
  expect(() => update(origin, { drop: ["cache"] }, origin)).toThrow(/private/);
  expect(() => update(origin, { nodes: [extra] }, origin)).toThrow(/visible/);
  const view = projection(base);
  view.hidden.add("hit");
  view.links.delete("hit");
  expect(() =>
    propose(base, base, view, undefined, { action: "update", drop: ["cache"] }),
  ).toThrow(/hidden/);
  expect(() =>
    propose(base, base, view, undefined, {
      action: "update",
      links: [{ id: "hit", from: "client", to: "model" }],
    }),
  ).toThrow(/visible/);
});
