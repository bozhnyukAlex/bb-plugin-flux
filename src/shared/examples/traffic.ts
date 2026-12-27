import type { Layer } from "../vector";

// Also embedded in the voice tool. The packets and tracks share coordinates.
export const traffic: Layer = {
  id: "traffic",
  shapes: [
    {
      type: "circle",
      r: 72,
      fill: { kind: "radial", from: "#236BCE", to: "#236BCE00" },
    },
    {
      type: "flow",
      d: "M-102 -55 Q-65 -55 -32 -14",
      stroke: "#51F5D7",
      duration: 1.8,
    },
    {
      type: "flow",
      d: "M-102 55 Q-65 55 -32 14",
      stroke: "#51F5D7",
      duration: 2.3,
    },
    { type: "flow", d: "M32 0 Q74 0 102 -42", stroke: "#FFBE64", duration: 2 },
    {
      type: "symbol",
      name: "database",
      size: 78,
      fill: { kind: "linear", from: "#9CEBFF", to: "#317AFF" },
    },
  ],
};
