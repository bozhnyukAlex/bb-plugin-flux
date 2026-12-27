import { expect, test } from "vitest";

import { propose } from "../../src/app/live/map-draft";
import { mapView } from "../../src/app/live/view";
import { presentation } from "../../src/app/widgets/state";
import { demo } from "../../src/shared/examples/demo";
import { apply, draftCommand, empty, type Scene } from "../../src/shared/scene";

const base = apply(empty, { ...demo, rev: 0 });
function update(current: Scene, changes: object) {
  const values = () => ({});
  const view = mapView(current, undefined, {
    ...presentation(current.nodes, values),
    values,
    update: () => {},
  });
  return propose(
    base,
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
};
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
  expect(() => update(base, { nodes: [{ ...extra, id: "cache" }] })).toThrow(
    /fresh/,
  );
  expect(() =>
    update(base, { nodes: [{ ...extra, kind: "browser" }] }),
  ).toThrow();
  expect(() => update(base, { drop: ["cache"] })).toThrow(/Drop only/);
  expect(() =>
    update(base, { links: [{ id: "x", from: "client", to: "unknown" }] }),
  ).toThrow(/visible/);
  expect(() => draftCommand.parse({ action: "accept" })).toThrow();
  expect(() =>
    update(base, { nodes: [{ ...extra, parent: "model" }] }),
  ).toThrow();
});
