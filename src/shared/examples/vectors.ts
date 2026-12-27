import type { VectorNode } from "../scene";
import type { Animation, Layer, Paint, Shape } from "../vector";
import { traffic } from "./traffic";

// These are plain scene data, shared by the picker and "bb flux vector".
// Coordinates are relative to the centre, positive Y points down.
const a = "accent",
  ink = "#edfaff",
  dark = "#0b1626",
  blue = "#58cfff",
  mint = "#4cf8cd",
  pink = "#ff79a7";
const gradient = (from: string, to: string): Paint => ({
  kind: "linear",
  from,
  to,
});
const halo = (from: string): Paint => ({
  kind: "radial",
  from,
  to: "#080f1c00",
});
const dot = (
  cx: number,
  cy: number,
  r: number,
  fill: Paint = a,
  opacity = 1,
): Shape => ({ type: "circle", cx, cy, r, fill, opacity });
const ring = (r: number, opacity: number, width = 1): Shape => ({
  type: "circle",
  r,
  stroke: a,
  strokeWidth: width,
  opacity,
});
const line = (
  d: string,
  stroke: Paint = a,
  strokeWidth = 1.5,
  opacity = 1,
): Shape => ({ type: "path", d, stroke, strokeWidth, opacity });
const face = (d: string, fill: Paint, opacity = 1): Shape => ({
  type: "path",
  d,
  fill,
  opacity,
});
const plate = (
  x: number,
  y: number,
  width: number,
  height: number,
  fill: Paint,
  rx = 3,
): Shape => ({ type: "rect", x, y, width, height, rx, fill });
const text = (
  value: string,
  y: number,
  size: number,
  fill: Paint = ink,
): Shape => ({ type: "text", text: value, y, size, fill, bold: true });
const light = (x: number, y: number, color = a) => [
  dot(x, y, 11, color, 0.12),
  dot(x, y, 5, color),
  dot(x, y, 2, ink),
];
const range = <T>(count: number, fn: (i: number) => T) =>
  Array.from({ length: count }, (_, i) => fn(i));
const layer = (
  id: string,
  shapes: Shape[],
  animations?: Animation[],
  x = 0,
  y = 0,
): Layer => ({ id, shapes, ...(animations ? { animations } : {}), x, y });
const spin = (duration: number, reverse = false): Animation => ({
  type: "rotate",
  duration,
  values: [0, reverse ? -360 : 360],
});
const pulse = (duration: number, offset = 0): Animation => ({
  type: "opacity",
  duration,
  offset,
  values: [0.3, 1, 0.3],
  smooth: true,
});
const float = (duration: number, offset = 0): Animation => ({
  type: "translate",
  duration,
  offset,
  values: [
    [0, 3],
    [0, -4],
    [0, 3],
  ],
  smooth: true,
});
const follow = (
  path: string,
  duration: number,
  offset = 0,
): Extract<Animation, { type: "follow" }> => ({
  type: "follow",
  path,
  duration,
  offset,
});
const ripple = (offset = 0): Animation[] => [
  { type: "scale", duration: 2.6, offset, values: [0.22, 1] },
  { type: "opacity", duration: 2.6, offset, values: [0.1, 0.95, 0] },
];
function example(
  id: string,
  title: string,
  color: VectorNode["color"],
  detail: string,
  layers: Layer[],
): VectorNode {
  return {
    kind: "vector",
    id,
    title,
    color,
    detail,
    x: 0,
    y: 0,
    width: 232,
    height: 204,
    layers: [
      layer("glow", [dot(0, -10, 92, halo(a), 0.18)]),
      ...layers.map((l) => ({ ...l, y: (l.y ?? 0) - 10 })),
      layer("caption", [text(title, 87, 16)]),
    ],
  };
}

const radar = example(
  "radar",
  "Radar",
  "mint",
  "Rotating beam and fading blips",
  [
    layer("grid", [
      dot(0, 0, 66, "#082025"),
      ring(66, 0.9),
      ring(48, 0.52),
      ring(30, 0.4),
      ring(14, 0.38),
      line("M-72 0H72 M0 -72V72", a, 1, 0.32),
      {
        type: "circle",
        r: 72,
        dash: [1, 6.54],
        stroke: a,
        strokeWidth: 2,
        opacity: 0.65,
      },
    ]),
    layer(
      "sweep",
      [
        ...range(14, (i) => {
          const t = (i + 1) * 0.067;
          return face(
            `M0 0 L${(65 * Math.cos(t)).toFixed(2)} ${(-65 * Math.sin(t)).toFixed(2)} A65 65 0 0 1 65 0Z`,
            a,
            0.052,
          );
        }),
        line("M0 0H66", ink, 2),
        dot(0, 0, 3, ink),
      ],
      [spin(3.6)],
    ),
    ...[
      [29, -32],
      [-42, 20],
      [15, 26],
    ].map(([x, y], i) =>
      layer("echo" + i, light(x, y), [pulse(1.8, i * 0.58)]),
    ),
  ],
);
const crystal = example(
  "core",
  "Model core",
  "violet",
  "Floating core with an independently rotating ring",
  [
    layer(
      "base",
      [
        { type: "ellipse", cy: 46, rx: 70, ry: 20, fill: "#130f29", stroke: a },
        {
          type: "ellipse",
          cy: 46,
          rx: 61,
          ry: 16,
          stroke: a,
          dash: [12, 5],
          opacity: 0.75,
        },
        { type: "ellipse", cy: 45, rx: 46, ry: 12, fill: halo(a) },
      ],
      [{ type: "dash", duration: 4, values: [0, -34] }],
    ),
    layer(
      "crystal",
      [
        face("M0 -64L42 -7 0 40 -42 -7Z", gradient("#faeaff", "#6b3cf6")),
        face("M0 -64L-18 -9 0 40 -42 -7Z", "#845aff"),
        face("M0 -64L18 -9 0 40 42 -7Z", "#ae80ff"),
        face("M-42 -7L0 6 42 -7 0 40Z", "#351080", 0.58),
        line(
          "M0 -64L42 -7 0 40 -42 -7Z M-42 -7L0 6 42 -7 M0 -64L-18 -9 0 40 18 -9Z",
          ink,
          1.1,
          0.85,
        ),
      ],
      [float(3.8)],
    ),
    layer(
      "stars",
      [
        line("M-49 -38h14m-7 -7v14 M42 16h18m-9 -9v18", ink, 2),
        dot(30, -43, 2),
        dot(-31, 36, 2),
      ],
      [pulse(2.4)],
    ),
  ],
);
const bus = example(
  "queue",
  "Queue",
  "gold",
  "Packets moving at staggered intervals",
  [
    layer("conduit", [
      plate(-98, -25, 196, 50, "#151721", 17),
      line("M-89 -28H89 M-89 28H89", a, 1.6, 0.6),
      ...[-79, -43, 43, 79].map((x) =>
        line(`M${x} -38l9 9v58l-9 9`, a, 2, 0.52),
      ),
    ]),
    ...range(5, (i) =>
      layer(
        "packet" + i,
        [
          face(
            "M-14 -14H6L16 0 6 14H-14L-4 0Z",
            gradient(i % 2 ? a : "#fff1b6", "#ed7932"),
          ),
        ],
        [
          follow("M-88 0H88", 3, i * 0.6),
          {
            type: "opacity",
            duration: 3,
            offset: i * 0.6,
            values: [0, 1, 1, 1, 0],
          },
        ],
      ),
    ),
  ],
);
const routes = [
  "M-60 0C0 0 -12 -48 60 -48",
  "M-60 0H60",
  "M-60 0C0 0 -12 48 60 48",
];
const router = example(
  "router",
  "Load balancer",
  "ice",
  "Three independent curved paths",
  [
    layer(
      "paths",
      routes.map((d) => line(d, a, 2, 0.6)),
    ),
    ...routes.map((path, i) =>
      layer("request" + i, light(0, 0, i === 1 ? mint : blue), [
        follow(path, 2.1, i * 0.7),
      ]),
    ),
    layer("ports", [
      {
        type: "polygon",
        points: [
          [-92, 0],
          [-78, -25],
          [-50, -25],
          [-36, 0],
          [-50, 25],
          [-78, 25],
        ],
        fill: "#0f314d",
        stroke: a,
        strokeWidth: 2,
      },
      line("M-79 0H-65L-55 -10H-49 M-65 0L-55 10H-49", ink, 2.4),
      ...[-48, 0, 48].flatMap((y) => [
        plate(48, y - 14, 44, 28, gradient("#286494", "#102840"), 6),
        dot(58, y, 3, mint),
        line(`M68 ${y - 3}h14m-14 6h10`, ink),
      ]),
    ]),
  ],
);
const gpu = example("gpu", "GPU", "mint", "A highlight sweeps across a grid", [
  layer(
    "bus",
    range(9, (i) => {
      const p = i * 12 - 48;
      return line(
        `M${p} -70v16 M${p} 70v-16 M-70 ${p}h16 M70 ${p}h-16`,
        a,
        3,
        0.6,
      );
    }),
  ),
  layer("package", [
    plate(-58, -58, 116, 116, gradient("#17454d", "#062224"), 13),
    {
      type: "rect",
      x: -58,
      y: -58,
      width: 116,
      height: 116,
      rx: 13,
      stroke: a,
      strokeWidth: 2,
    },
    plate(-47, -47, 94, 94, dark, 7),
  ]),
  ...range(5, (i) =>
    layer(
      "row" + i,
      range(5, (j) =>
        plate(
          j * 17 - 41,
          i * 17 - 41,
          14,
          14,
          gradient(i === j ? ink : a, "#148882"),
          3,
        ),
      ),
      [pulse(2, i * 0.26)],
    ),
  ),
  layer(
    "scan",
    [line("M-43 0H43", ink, 2, 0.95)],
    [
      {
        type: "translate",
        values: [
          [0, -42],
          [0, 42],
          [0, -42],
        ],
        duration: 3,
        smooth: true,
      },
    ],
  ),
]);
const dial = example(
  "gauge",
  "Gauge",
  "ice",
  "Needle motion defined by keyframes",
  [
    layer("scale", [
      line("M-53 54A68 68 0 1 1 53 54", "#223b52", 11),
      line("M-53 54A68 68 0 0 1 0 -57", a, 10),
      line("M6 -57A68 68 0 0 1 55 -29", mint, 10),
      line("M59 -24A68 68 0 0 1 53 54", pink, 10),
      ...range(23, (i) => {
        const t = -3.8 + i * 0.203;
        return line(
          `M${(49 * Math.cos(t)).toFixed(2)} ${(11 + 49 * Math.sin(t)).toFixed(2)} l${(7 * Math.cos(t)).toFixed(2)} ${(7 * Math.sin(t)).toFixed(2)}`,
          ink,
          1.2,
          0.65,
        );
      }),
      text("RPS", 48, 13),
    ]),
    layer(
      "needle",
      [face("M-5 3L0 -47 5 3Z", ink), ...light(0, 0)],
      [
        {
          type: "rotate",
          values: [-45, 24, 17, 68, 35, -45],
          duration: 6,
          smooth: true,
        },
      ],
      0,
      11,
    ),
  ],
);
const wave = example(
  "voice",
  "Voice",
  "violet",
  "Each bar changes height at its own pace",
  [
    layer("axis", [line("M-104 0H104", a, 1, 0.42)]),
    ...range(25, (i) =>
      layer(
        "bar" + i,
        [plate(-2.6, -53, 5.2, 106, gradient(i < 12 ? blue : pink, a), 2.6)],
        [
          {
            type: "scale",
            values: [0.18, 0.82, 0.29, 1, 0.18].map((v): [number, number] => [
              1,
              v * (1 - Math.abs(i - 12) / 14),
            ]),
            duration: 1.75,
            offset: (i % 6) * 0.23,
            smooth: true,
          },
        ],
        (i - 12) * 8,
      ),
    ),
  ],
);
const orbit = example(
  "orbit",
  "Orchestrator",
  "gold",
  "Elliptical orbits around a pulsing core",
  [
    layer(
      "tracks",
      [
        "M-76 -28C-46 -83 107 3 76 43S-101 17 -76 -28Z",
        "M76 -28C46 -83 -107 3 -76 43S101 17 76 -28Z",
      ].map((d) => line(d, a, 1.4, 0.8)),
    ),
    layer("satellite", light(0, 0), [
      follow("M-76 -28C-46 -83 107 3 76 43S-101 17 -76 -28Z", 4),
    ]),
    layer("agent", light(0, 0, ink), [
      follow("M76 -28C46 -83 -107 3 -76 43S101 17 76 -28Z", 5.5),
    ]),
    layer(
      "core",
      [
        dot(0, 0, 35, halo(a)),
        dot(0, 0, 17, gradient("#fff5bb", "#ff8c17")),
        dot(-4, -6, 5, ink, 0.65),
      ],
      [{ type: "scale", duration: 2.5, values: [0.9, 1.1, 0.9], smooth: true }],
    ),
  ],
);
const stack = example(
  "storage",
  "Storage",
  "ice",
  "Independent isometric layers",
  [
    ...[35, 5, -25].map((y, i) =>
      layer(
        "disk" + i,
        [
          face(
            "M-55 -4L0 -29 55 -4V10L0 36 -55 10Z",
            gradient("#487ea8", "#0b2649"),
          ),
          face("M-55 -4L0 22 55 -4 0 -29Z", gradient("#c8efff", "#3c9df5")),
          face("M0 22L55 -4V10L0 36Z", "#1567ce", 0.72),
          line("M-55 -4L0 22 55 -4 0 -29Z M0 22V36", ink, 1.3, 0.77),
          line("M-43 8l15 7m5 2 4 2", mint, 2.4),
        ],
        [float(3, i * 0.68)],
        0,
        y,
      ),
    ),
  ],
);
const branch = example(
  "branch",
  "Git branch",
  "rose",
  "Dashed lines and motion between commits",
  [
    layer("trunk", [
      line("M-88 20H88", ink, 2.5),
      ...[-85, -51, 51, 85].flatMap((x) => [
        dot(x, 20, 7, ink),
        dot(x, 20, 4, dark),
      ]),
    ]),
    layer(
      "arc",
      [
        {
          type: "path",
          d: "M-51 20C-24 20 -49 -29 -14 -29H14C49 -29 24 20 51 20",
          stroke: a,
          strokeWidth: 3,
          dash: [7, 6],
        },
      ],
      [{ type: "dash", values: [0, -26], duration: 1.6 }],
    ),
    layer(
      "commits",
      [-16, 16].flatMap((x) => [dot(x, -29, 9, a), dot(x, -29, 4, dark)]),
    ),
    layer("merge", [ring(19, 0.85, 2)], ripple(), 51, 20),
  ],
);
const trace = example(
  "trace",
  "Trace",
  "mint",
  "Time spans with a moving cursor",
  [
    layer(
      "grid",
      range(7, (i) => line(`M${-90 + i * 30} -58v119`, a, 1, 0.26)),
    ),
    layer("spans", [
      plate(-89, -51, 178, 15, a),
      plate(-78, -28, 65, 13, blue),
      plate(-4, -28, 81, 13, "#aa8eff"),
      plate(-62, -6, 39, 12, "#ffa74c"),
      plate(6, -6, 48, 12, blue),
      plate(13, 16, 19, 12, pink),
      {
        type: "polyline",
        points: [
          [-85, -31],
          [-85, -22],
          [-79, -22],
        ],
        stroke: ink,
      },
      {
        type: "polyline",
        points: [
          [-72, -11],
          [-72, 0],
          [-66, 0],
        ],
        stroke: ink,
      },
      plate(41, 16, 12, 12, mint),
      plate(45, 38, 19, 12, pink),
    ]),
    layer(
      "cursor",
      [line("M0 -60V60", ink, 1.8), dot(0, -60, 3, ink)],
      [
        {
          type: "translate",
          values: [
            [-90, 0],
            [90, 0],
          ],
          duration: 3.4,
        },
        { type: "opacity", values: [0, 1, 1, 1, 1, 0], duration: 3.4 },
      ],
    ),
  ],
);
const hex = "M0 -22L19 -11V11L0 22 -19 11V-11Z";
const cluster = example(
  "cluster",
  "Cluster",
  "violet",
  "A pulse travels through six nodes",
  [
    ...[
      [0, 0],
      [43, 0],
      [21, 37],
      [-21, 37],
      [-43, 0],
      [-21, -37],
      [21, -37],
    ].map(([x, y], i) =>
      layer(
        "pod" + i,
        [
          face(hex, gradient(i ? a : ink, "#4831ae")),
          line(hex, ink, 1, 0.75),
          face("M0 -11L10 -5V5L0 11 -10 5V-5Z", dark, 0.68),
          dot(0, 0, 3, i ? a : mint),
        ],
        i
          ? [pulse(3, 3 - i * 0.42)]
          : [{ type: "rotate", duration: 6, values: [0, 360] }],
        x,
        y,
      ),
    ),
  ],
);

const symbol = (
  name: Extract<Shape, { type: "symbol" }>["name"],
  x: number,
  y: number,
  size: number,
  fill: Paint = a,
): Shape => ({
  type: "symbol",
  name,
  x,
  y,
  size,
  fill,
});
const flow = (d: string, stroke: string, duration: number): Shape => ({
  type: "flow",
  d,
  stroke,
  duration,
});

const trafficSample = example(
  "traffic",
  "Query streams",
  "ice",
  "Two requests in, one response out",
  [traffic],
);

const exchange = example(
  "exchange",
  "Round trip",
  "mint",
  "Requests and responses travel on separate curves",
  [
    layer("lanes", [
      flow("M-49 -12 C-25 -60 25 -60 49 -12", mint, 1.9),
      flow("M49 12 C25 60 -25 60 -49 12", "#ffbd63", 2.4),
    ]),
    layer("user", [symbol("client", -72, 0, 58, blue)]),
    layer("server", [symbol("service", 72, 0, 68, gradient(mint, "#1375AD"))]),
    layer("ack", [dot(0, 0, 11, halo(mint)), dot(0, 0, 4, ink)], [pulse(1.2)]),
  ],
);

const handoffPath = "M-50 0 C-20 -66 20 66 50 0";
const handoff = example(
  "handoff",
  "Handoff",
  "violet",
  "A directional payload follows a fixed path",
  [
    layer("route", [
      line(handoffPath, a, 2, 0.65),
      symbol("function", -76, 0, 50, blue),
      symbol("class", 76, 0, 50, mint),
    ]),
    layer(
      "parcel",
      [dot(0, 0, 17, halo(a)), face("M-7 -6 L9 0 -7 6 -4 0Z", ink)],
      [{ ...follow(handoffPath, 2), orient: true }],
    ),
  ],
);

const fanout = example(
  "fanout",
  "Fan-out",
  "ice",
  "A compute node dispatches three concurrent jobs",
  [
    layer(
      "jobs",
      [-1, 0, 1].flatMap((i) => [
        flow(
          `M-39 0 C0 0 0 ${i * 53} 48 ${i * 53}`,
          [mint, blue, pink][i + 1],
          2 + i * 0.4,
        ),
        symbol("compute", 72, i * 53, 42, [mint, blue, pink][i + 1]),
      ]),
    ),
    layer("dispatcher", [symbol("service", -69, 0, 72, gradient(ink, blue))]),
  ],
);

const sonar = example(
  "sonar",
  "Echo",
  "mint",
  "Concentric waves fade as they expand",
  [
    ...range(3, (i) =>
      layer("echo" + i, [ring(72, 0.85, 2)], ripple((i * 2.6) / 3)),
    ),
    layer("beacon", [dot(0, 0, 36, halo(a)), ...light(0, 0)], [pulse(1.3)]),
  ],
);

const pendulum = example(
  "pendulum",
  "Pendulum",
  "gold",
  "An eased rotation swings about a raised pivot",
  [
    layer("arc", [
      line("M-77 21 Q0 97 77 21", a, 1.2, 0.48),
      line("M-46 -52 H46", ink, 3),
    ]),
    layer(
      "arm",
      [
        line("M0 0 V105", ink, 2),
        dot(0, 105, 19, gradient("#FFE4AC", "#E67526")),
        dot(-5, 99, 5, ink, 0.7),
      ],
      [{ type: "rotate", duration: 3.4, values: [-43, 43, -43], smooth: true }],
      0,
      -52,
    ),
    layer("hinge", light(0, -52)),
  ],
);

const eclipse = example(
  "eclipse",
  "Eclipse",
  "rose",
  "A moon passes over a pulsing stellar halo",
  [
    layer(
      "stars",
      range(28, (i) =>
        dot(
          ((43 * i) % 197) - 98,
          ((79 * i) % 141) - 70,
          i % 3 === 0 ? 1.3 : 0.7,
          ink,
          0.6,
        ),
      ),
    ),
    layer("corona", [dot(0, 0, 84, halo("#FF7B3D"))], [pulse(4.5)]),
    layer("sun", [dot(0, 0, 42, gradient("#FFEFA6", "#FF673D"))]),
    layer(
      "moon",
      [dot(0, 0, 39, gradient("#253653", "#070E21"))],
      [
        {
          type: "translate",
          duration: 9,
          values: [
            [-158, -22],
            [158, 22],
          ],
        },
      ],
    ),
  ],
);

const charge = example(
  "charge",
  "Charging",
  "mint",
  "A marching outline and sequential charge bars",
  [
    layer("battery", [
      {
        type: "rect",
        x: -76,
        y: -35,
        width: 144,
        height: 70,
        rx: 13,
        stroke: a,
        strokeWidth: 2,
        opacity: 0.4,
      },
      plate(71, -14, 8, 28, a),
    ]),
    layer(
      "tracer",
      [
        {
          type: "rect",
          x: -76,
          y: -35,
          width: 144,
          height: 70,
          rx: 13,
          stroke: ink,
          strokeWidth: 2,
          dash: [14, 12],
        },
      ],
      [{ type: "dash", duration: 1, values: [0, -26] }],
    ),
    ...range(5, (i) =>
      layer(
        "cell" + i,
        [plate(-66 + 26 * i, -25, 20, 50, gradient(mint, "#15799C"), 5)],
        [
          {
            type: "scale",
            duration: 3,
            offset: 2.9 - i * 0.36,
            values: [
              [1, 0.13],
              [1, 1],
              [1, 1],
              [1, 1],
              [1, 0.13],
              [1, 0.13],
            ],
            smooth: true,
          },
        ],
      ),
    ),
  ],
);

export const vectors = [
  radar,
  crystal,
  bus,
  router,
  gpu,
  dial,
  wave,
  orbit,
  stack,
  branch,
  trace,
  cluster,
  trafficSample,
  exchange,
  handoff,
  fanout,
  sonar,
  pendulum,
  eclipse,
  charge,
];
