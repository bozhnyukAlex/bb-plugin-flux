import { vectors } from "../shared/examples/vectors";
import type { Item, VectorNode } from "../shared/scene";
import { Drawing } from "./canvas/drawing";
import { halfWidth } from "./canvas/geometry";
import { colors } from "./canvas/palette";

export function placeSample(
  sample: VectorNode,
  parent: string | undefined,
  children: Item[],
): VectorNode {
  const right = children.reduce(
    (edge, n) => Math.max(edge, n.x + halfWidth(n)),
    -Infinity,
  );
  return {
    ...sample,
    id: sample.id + "_" + crypto.randomUUID().slice(0, 8),
    ...(parent ? { parent } : {}),
    x: children.length ? right + 72 + sample.width / 2 : 0,
    y: children[0]?.y ?? 0,
  };
}

type GalleryProps = {
  sample: VectorNode;
  choose: (sample: VectorNode) => void;
  play: boolean;
};

export function NodeGallery({ sample, choose, play }: GalleryProps) {
  return (
    <div className="flux-gallery">
      <div className="flux-samples">
        {vectors.map((v) => (
          <button
            type="button"
            key={v.id}
            aria-label={v.title}
            aria-pressed={sample.id === v.id}
            onClick={() => choose(v)}
            style={{ color: colors[v.color] }}
          >
            <span>{v.id}</span>
            <svg aria-hidden="true" viewBox="-116 -102 232 204">
              <Drawing node={v} play={play} />
            </svg>
          </button>
        ))}
      </div>
    </div>
  );
}
