import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";

import type { rpcContract } from "../server";
import { bounds, labelSize } from "../shared/layout/geometry";
import { routeGraph } from "../shared/layout/routing";
import type { Template } from "../shared/library/catalog";
import type { Item } from "../shared/scene";
import { Drawing } from "./canvas/drawing";
import { colors } from "./canvas/palette";

// Use the same geometry as insertion. Suppress labels at thumbnail scale.
export function FragmentPreview({ entry }: { entry: Template }) {
  const rpc = useRpc<typeof rpcContract>();
  const [items, set] = useState<Item[]>(entry.preserve ? entry.nodes : []);
  const [error, fail] = useState(false);
  useEffect(() => {
    if (entry.preserve) return;
    let current = true;
    void rpc
      .call("layout", {
        nodes: entry.nodes.map((n) => {
          const { width, height } = bounds(n);
          return { id: n.id, width, height };
        }),
        links: entry.links.map(({ id, from, to, label }) => {
          const { width, height } = label
            ? labelSize(label)
            : { width: 0, height: 0 };
          return { id, from, to, width, height };
        }),
      })
      .then(
        (positions) => {
          if (current)
            set(entry.nodes.map((n, i) => ({ ...n, ...positions[i] })));
        },
        () => {
          if (current) fail(true);
        },
      );
    return () => {
      current = false;
    };
  }, [rpc, entry]);
  if (error) return <>Preview unavailable</>;
  if (!items.length) return null;
  const { routes, boxes } = routeGraph(
    new Map(items.map((n) => [n.id, n])),
    entry.links,
  );
  const x = Math.min(...boxes.map((b) => b.x - b.width / 2)) - 18;
  const y = Math.min(...boxes.map((b) => b.y - b.height / 2)) - 18;
  const w = Math.max(...boxes.map((b) => b.x + b.width / 2)) + 18 - x;
  const h = Math.max(...boxes.map((b) => b.y + b.height / 2)) + 18 - y;
  return (
    <svg viewBox={[x, y, w, h].join(" ")} aria-hidden="true">
      {[...routes.entries()].map(([id, r]) => (
        <path
          key={id}
          d={r.path}
          fill="none"
          stroke="#90aabe"
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {items.map((n) => {
        const b = bounds(n);
        return (
          <g
            key={n.id}
            transform={`translate(${n.x} ${n.y})`}
            color={colors[n.color]}
          >
            <rect
              x={-b.width / 2}
              y={-b.height / 2}
              width={b.width}
              height={b.height}
              rx={24}
              stroke="currentColor"
              strokeWidth={7}
              fill="#16293a"
            />
            {n.kind === "vector" && n.frame ? (
              <g transform="scale(1.7)">
                <Drawing
                  node={{ width: 80, height: 56, layers: n.layers }}
                  play={false}
                />
              </g>
            ) : (
              <text
                fill="currentColor"
                fontSize={Math.min(b.width, b.height) / 2}
                y=".33em"
                textAnchor="middle"
              >
                {n.title.slice(0, 1)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}
