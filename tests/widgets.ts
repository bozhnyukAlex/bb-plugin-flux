import type { Patch, WidgetNode } from "../src/shared/scene";

export const calculator: WidgetNode = {
  id: "calc",
  kind: "widget",
  x: 0,
  y: 0,
  width: 350,
  title: "Calculator",
  color: "mint",
  initial: { a: "18", b: "3", result: ["+", "a", "b"] },
  rows: [
    [{ type: "output", label: "Result", bind: "result" }],
    [
      { type: "number", label: "First", bind: "a" },
      { type: "number", label: "Second", bind: "b" },
    ],
    [
      { type: "button", label: "+", set: { result: ["+", "a", "b"] } },
      { type: "button", label: "−", set: { result: ["-", "a", "b"] } },
      { type: "button", label: "×", set: { result: ["*", "a", "b"] } },
      { type: "button", label: "÷", set: { result: ["/", "a", "b"] } },
    ],
  ],
};

export const request: WidgetNode = {
  id: "request",
  kind: "widget",
  x: 0,
  y: 0,
  width: 320,
  title: "Client",
  color: "ice",
  initial: {
    path: "/orders",
    status: "200 OK",
    color: "mint",
    flow: "fast",
    show: "true",
    clients: "2",
  },
  rows: [
    [{ type: "text", label: "Path", bind: "path" }],
    [
      {
        type: "button",
        label: "Success",
        set: { status: "200 OK", color: "mint", flow: "fast" },
      },
      {
        type: "button",
        label: "Failure",
        set: { status: "503 Unavailable", color: "rose", flow: "still" },
      },
    ],
    [
      { type: "slider", label: "Clients", bind: "clients", min: 1, max: 10 },
      {
        type: "select",
        label: "Flow",
        bind: "flow",
        options: ["flow", "fast", "still"],
      },
    ],
    [
      {
        type: "toggle",
        label: "Show API",
        bind: "show",
        on: "true",
        off: "false",
      },
    ],
  ],
  bindings: [
    { target: "api", property: "detail", bind: "path" },
    { target: "api", property: "color", bind: "color" },
    { target: "api", property: "visible", bind: "show" },
    { target: "call", property: "label", bind: "status" },
    { target: "call", property: "motion", bind: "flow" },
  ],
};
export const scenario: Patch = {
  rev: 0,
  nodes: [
    request,
    { id: "api", kind: "service", title: "API", x: 442, y: 0, color: "ice" },
  ],
  links: [{ id: "call", from: "request", to: "api" }],
};
