import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import { mapView } from "../../src/app/live/view";
import { presentation } from "../../src/app/widgets/state";
import { prepare } from "../../src/server/editor";
import { sceneStore } from "../../src/server/history";
import { planEdit } from "../../src/shared/edit";
import { frames } from "../../src/shared/organize";
import {
  apply,
  empty,
  type Item,
  type Scene,
  type WidgetNode,
} from "../../src/shared/scene";

const node = (id: string, x: number, group: string): Item => ({
  kind: "service",
  id,
  title: id,
  group,
  x,
  y: 0,
  color: "ice",
});
function view(s: Scene) {
  const values = (w: WidgetNode) => w.initial;
  return mapView(s, undefined, {
    ...presentation(s.nodes, values),
    values,
    update: () => {},
  });
}
function plan(s: Scene, op: object) {
  const cmd = prepare("organize", op);
  if (cmd.action !== "graph") throw Error("Expected graph");
  return planEdit(s, view(s), undefined, cmd.edit).patch;
}
test("merge two groups at a linked view with four independent edges, keep drawings and undo the whole merge", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "flux" });
  try {
    const store = sceneStore(bb.storage);
    const thread = "map";
    const start = store.commit(thread, {
      rev: 0,
      nodes: [
        node("client", 0, "Auth"),
        node("gateway", 300, "Auth"),
        node("iam", 600, "Auth"),
        node("redis", 1250, "Cache"),
        node("postgres", 1550, "Cache"),
      ],
      links: [
        { id: "login", from: "client", to: "gateway" },
        { id: "verify", from: "gateway", to: "iam" },
        { id: "db", from: "redis", to: "postgres" },
      ],
    });
    const ref = store.commit(
      thread,
      plan(start, {
        action: "reference",
        ids: ["gateway"],
        newId: "copy",
        name: "Cache",
      }),
    );
    expect(frames(ref.nodes)).toHaveLength(2);
    const copy = ref.nodes.at(-1)!;
    const before = store.commit(thread, {
      rev: ref.rev,
      nodes: [{ ...copy, detail: "shared", title: "Other caption" }],
      links: [{ id: "lookup", from: "copy", to: "redis" }],
      addAnnotations: [
        {
          id: "marker",
          level: "",
          cases: [],
          parts: [{ kind: "ring", target: "copy" }],
        },
      ],
    });
    expect(before.nodes[1]).toMatchObject({
      title: "gateway",
      detail: "shared",
      x: 300,
    });
    const after = store.commit(
      thread,
      plan(before, {
        action: "merge",
        ids: ["gateway", "copy"],
        name: "Combined",
      }),
    );
    expect(after.nodes).toHaveLength(5);
    expect(after.links).toHaveLength(4);
    expect(after.nodes[1].x).toBe(300);
    expect(frames(after.nodes)).toHaveLength(1);
    expect(after.links.at(-1)).toMatchObject({ from: "gateway", to: "redis" });
    expect(after.annotations?.[0].parts[0]).toMatchObject({
      target: "gateway",
    });
    const back = store.commit(thread, { rev: after.rev, direction: "undo" });
    expect(back).toEqual({ ...before, rev: after.rev + 1, canRedo: true });
  } finally {
    await harness.lifecycle.dispose();
  }
});
test("identical names are not references and hiding links changes neither endpoints nor their positions", () => {
  const a = node("one", 0, "A"),
    b = { ...node("two", 500, "B"), title: "one" };
  const s = apply(empty, {
    rev: 0,
    nodes: [a, b],
    links: [{ id: "wire", from: "one", to: "two" }],
  });
  expect(() => plan(s, { action: "merge", ids: ["one", "two"] })).toThrow(
    /same component/,
  );
  const hidden = apply(s, plan(s, { action: "hide", ids: ["wire"] }));
  expect(view(hidden).links.size).toBe(0);
  expect(view(hidden).describe()).toMatchObject({ hidden: ["wire"] });
  expect(hidden.nodes).toEqual(s.nodes);
  const shown = apply(hidden, plan(hidden, { action: "show", ids: ["wire"] }));
  expect(view(shown).links.size).toBe(1);
  const local = apply(shown, plan(shown, { action: "ungroup", ids: ["one"] }));
  expect(local.nodes[0].group).toBeUndefined();
  expect(local.links).toHaveLength(1);
});
