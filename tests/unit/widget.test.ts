import { expect, test } from "vitest";

import { fit, route } from "../../src/app/canvas/geometry";
import { display, presentation } from "../../src/shared/presentation";
import { apply, empty, patch, scene } from "../../src/shared/scene";
import { calculator, request, scenario } from "../widgets";

test("formulas read the current input and report invalid arithmetic", () => {
  const values = calculator.initial;
  expect(display(values, "result")).toBe("21");
  expect(display({ ...values, a: "0,1", b: "0.2" }, "result")).toBe("0.3");
  expect(display({ ...values, result: ["-", "a", 2] }, "result")).toBe("16");
  expect(display({ ...values, result: ["*", "a", "b"] }, "result")).toBe("54");
  expect(display({ ...values, result: ["/", "a", "b"] }, "result")).toBe("6");
  expect(display({ ...values, result: ["/", "a", 0] }, "result")).toBe(
    "Division by zero",
  );
  for (const a of ["", "-", "0x20", "Infinity", "1+1"])
    expect(display({ ...values, a }, "result")).toBe("Enter numbers");
});
test("reject invalid controls, assignments, formulas and unbounded definitions", () => {
  const valid = (change: object) =>
    patch.safeParse({ rev: 0, nodes: [{ ...calculator, ...change }] }).success;
  expect(valid({})).toBe(true);
  for (const change of [
    { initial: { a: "1", b: "2", result: ["+", "a", "result"] } },
    { initial: { a: "1", b: "2", result: ["+", "a", "nope"] } },
    { initial: { a: "1", b: "2", result: ["eval", "a", "b"] } },
    { rows: [] },
    { rows: Array(13).fill(calculator.rows[0]) },
    { width: 221 },
    { initial: { "a.b": "bad" } },
    { onClick: "run()" },
    { rows: [[{ type: "text", label: "Unknown", bind: "missing" }]] },
    { rows: [[{ type: "button", label: "Set", set: { missing: "1" } }]] },
    { rows: [[{ type: "number", label: "N", bind: "result" }]] },
    { rows: [[{ type: "label", label: "Hello", html: "<b>hi</b>" }]] },
    { rows: [[{ type: "slider", label: "N", bind: "a", min: 1, max: 10 }]] },
    {
      rows: [
        [{ type: "select", label: "N", bind: "a", options: ["18", "18"] }],
      ],
    },
  ])
    expect(valid(change), JSON.stringify(change)).toBe(false);
});
test("bindings must have a unique writer, sibling target and compatible values", () => {
  const s = apply(empty, patch.parse(scenario));
  const api = s.nodes[1];
  for (const change of [
    { bindings: [{ target: "none", property: "detail", bind: "path" }] },
    { bindings: [{ target: "api", property: "label", bind: "path" }] },
    { bindings: [{ target: "call", property: "motion", bind: "path" }] },
    { bindings: [{ target: "api", property: "color", bind: "missing" }] },
    { bindings: [{ target: "request", property: "detail", bind: "path" }] },
    {
      rows: [
        ...request.rows,
        [{ type: "button", label: "Bad", set: { color: "url(x)" } }],
      ],
    },
    {
      rows: [
        ...request.rows,
        [{ type: "text", label: "Color", bind: "color" }],
      ],
    },
    {
      rows: [
        ...request.rows,
        [{ type: "button", label: "Bad", set: { flow: "other" } }],
      ],
    },
  ])
    expect(
      scene.safeParse({ ...s, nodes: [{ ...request, ...change }, api] })
        .success,
    ).toBe(false);
  expect(() =>
    apply(s, { rev: s.rev, nodes: [{ ...request, id: "second" }] }),
  ).toThrow(/binding/);
  expect(() =>
    apply(s, {
      rev: s.rev,
      drop: ["call"],
      nodes: [{ ...api, parent: request.id }],
    }),
  ).toThrow(/binding/);
  const dropped = apply(s, { rev: s.rev, drop: ["api"] });
  expect(dropped.links).toHaveLength(0);
  expect(dropped.nodes).toEqual([{ ...request, bindings: [] }]);
});
test("the displayed values never overwrite the scene and connections use the form bounds", () => {
  const s = apply(empty, scenario);
  const view = presentation(s.nodes, (n) => ({
    ...n.initial,
    path: "/other",
    color: "rose",
    flow: "still",
    show: "false",
  }));
  expect(view.hidden.has("api")).toBe(true);
  expect(view.render(s.nodes[1])).toMatchObject({
    detail: "/other",
    color: "rose",
  });
  expect(view.render(s.links[0])).toMatchObject({
    motion: "still",
    label: "200 OK",
  });
  expect(s.nodes).toEqual(scenario.nodes);
  expect(s.links).toEqual(scenario.links);
  expect(route(request, s.nodes[1]).path).toMatch(/^M160 0 /);
  expect(route(calculator, { ...request, y: 500 }).path).toMatch(/^M0 130 /);
  expect(fit([calculator], { width: 378, height: 288 }).k).toBe(1);
});
