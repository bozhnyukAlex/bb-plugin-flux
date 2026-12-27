import type { DrawingCommand } from "../shared/annotations";
import { traffic } from "../shared/examples/traffic";
import type { Layer } from "../shared/vector";

const example: DrawingCommand = {
  action: "put",
  groups: ["queries"],
  parts: [
    {
      kind: "vector",
      title: "Queries",
      target: "",
      side: "auto",
      mode: "explanation",
      width: 232,
      height: 168,
      layers: [traffic],
    },
  ],
};

// Use the same typed geometry as the gallery. The caller can adapt a complete
// command and combine motions without another round trip to fetch examples.
export const motionExamples: Layer[] = [
  {
    id: "orbit",
    shapes: [
      {
        type: "circle",
        cx: 62,
        r: 8,
        fill: { kind: "radial", from: "#FFFAC3", to: "#E49924" },
      },
    ],
    animations: [{ type: "rotate", values: [0, 360], duration: 6 }],
  },
  {
    id: "courier",
    shapes: [{ type: "path", d: "M-7 -5 L8 0 -7 5 Z", fill: "accent" }],
    animations: [
      { type: "follow", path: "M-60 0 Q0 -40 60 0", orient: true, duration: 2 },
    ],
  },
  {
    id: "twinkle",
    x: 60,
    y: -40,
    shapes: [{ type: "circle", r: 2, fill: "#FFFFFF" }],
    animations: [
      {
        type: "opacity",
        values: [0.2, 1, 0.2],
        duration: 3,
        offset: 1,
        smooth: true,
      },
    ],
  },
  {
    id: "echo",
    shapes: [{ type: "circle", r: 48, stroke: "accent" }],
    animations: [
      { type: "scale", values: [0.2, 1], duration: 2 },
      { type: "opacity", values: [1, 0], duration: 2 },
    ],
  },
  {
    id: "hover",
    shapes: [{ type: "symbol", name: "service", size: 68 }],
    animations: [
      {
        type: "translate",
        values: [
          [0, 3],
          [0, -3],
          [0, 3],
        ],
        duration: 3,
        smooth: true,
      },
    ],
  },
  {
    id: "tracer",
    shapes: [
      { type: "path", d: "M-60 0 H60", dash: [7, 5], stroke: "#55FFDD" },
    ],
    animations: [{ type: "dash", values: [0, -12], duration: 1 }],
  },
];

export const drawingGuide = [
  'vector: draw freely with shapes and layers, no markup. target="" for standalone, otherwise use exact ID. Free drawing on map, no card or automatic title. Omit part x,y to let Flux place it. Explicit part x,y set the centre in map coordinates, relative to target if attached. Part scale uniformly scales the full drawing. Width and height set local bounds. Centre (0,0), y down. Leave padding inside ±width/2, ±height/2. Keep text short, centred by default. Draw from back to front.',
  "Prefer symbol for dimensional database, service, client, compute, function, class. Set centre x,y, size and fill. One database symbol already has THREE stacked disks with solid sides, rims and highlights. Use it for a three-disk database, with a bright-to-dark linear fill. For custom silhouettes build side walls before top faces.",
  "Use flow for moving packets: d is the fixed SVG track, stroke a solid hex, count 1–8, duration seconds. Reverse d for the return. Keep flow layers stationary, no animations or offsets. End at the icon edge, leave 12 units clear at the frame. Combine with custom paths and gradients. Adapt this complete example to the request:",
  JSON.stringify(example),
  "Use linear for depth and radial fading to transparent for glow. Shape paints use #RRGGBB, #RRGGBBAA or accent. Keep labels and routes still. Every animation moves the WHOLE layer. Separate independent movements. Layer x,y is the pivot. For a circular orbit use only rotate [0,360] on an offset circle, with enough space for its entire radius. Omit unused animations. For follow keep the traveller at local (0,0), never add the starting position twice. Stagger repeats with offset in seconds. Adapt these independent layer examples:",
  JSON.stringify(motionExamples),
].join(" ");
