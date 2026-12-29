import type { Annotation, Part } from "../../shared/annotations";
import { overlap } from "../../shared/layout/drawings";
import type { Layer, Shape } from "../../shared/vector";

// Only report objects which may hide each other. Backgrounds, strokes and
// intentional highlights commonly intersect their subjects.
function subjects(group: Element) {
  return Array.from(
    group.querySelectorAll<SVGGraphicsElement>(
      '[data-shape="text"], [data-shape="symbol"], [data-card="note"], [data-block], [data-mark="proposal"] text, [data-mark="arrow"] text',
    ),
  );
}

function checkOverlaps(map: SVGSVGElement, group: Element) {
  const labels = Array.from(
    map.querySelectorAll<SVGGraphicsElement>(
      "[data-node]:not([data-private]) text, [data-link]:not([data-private],[data-bound-text]) [data-label]",
    ),
  ).map((el) => {
    const owner = el.closest<SVGGElement>("[data-node],[data-link]")!;
    return {
      box: el.getBoundingClientRect(),
      name: "label of " + (owner.dataset.node ?? owner.dataset.link),
    };
  });
  const marks = Array.from(map.querySelectorAll("[data-drawing]")).flatMap(
    (g) =>
      subjects(g).map((el) => {
        const part = el.closest<SVGGElement>("[data-part]")!.dataset.part;
        const prefix =
          g === group ? "" : "drawing " + g.getAttribute("data-drawing") + " ";
        const name = prefix + "parts." + part + (el.dataset.shapePath ?? "");
        return { box: el.getBoundingClientRect(), name, affected: g === group };
      }),
  );
  const warnings = new Set<string>();
  for (const [i, a] of marks.entries()) {
    if (!a.affected) continue;
    for (const b of labels)
      if (overlap(a.box, b.box) > 0)
        warnings.add(
          a.name + " overlaps " + b.name + ". Keep labels readable.",
        );
    for (const [j, b] of marks.entries()) {
      if (b.affected && j <= i) continue;
      if (overlap(a.box, b.box) > 0)
        warnings.add(
          a.name + " overlaps " + b.name + ". Separate them if unintended.",
        );
    }
  }
  return [...warnings];
}

// Edits set absolute coordinates. Returning only the overflow amount led to
// models assigning that amount to x and stacking everything at the origin.
function correction(layer: Layer, shape: Shape, sides: number[], path: string) {
  const hints: string[] = [];
  if (
    !layer.rotate &&
    !layer.animations?.some((a) => a.type !== "opacity" && a.type !== "dash")
  ) {
    for (const [i, key] of (["x", "y"] as const).entries()) {
      const near = sides[i],
        far = sides[i + 2];
      const before = near > 0.01;
      const after = far > 0.01;
      if (before === after) continue;
      const delta = near > far ? Math.ceil(near) + 2 : -Math.ceil(far) - 2;
      if (
        shape.type === "symbol" ||
        shape.type === "text" ||
        shape.type === "rect"
      ) {
        hints.push(path + "." + key + "=" + ((shape[key] ?? 0) + delta));
      } else if (shape.type === "circle" || shape.type === "ellipse") {
        const c = key === "x" ? "cx" : "cy";
        hints.push(path + "." + c + "=" + ((shape[c] ?? 0) + delta));
      }
    }
  }
  return hints.length
    ? "Suggested absolute edit: " + hints.join(", ")
    : "Inspect this layer and fit the shape and its motion inside the frame.";
}

// Measure the actual SVG, including text layout. Seek a separate SVG clock:
// pausing or seeking the live map would jump the user's animations.
function inspectVector(
  svg: SVGSVGElement,
  part: string,
  drawing: Extract<Part, { kind: "vector" }>,
) {
  const copy = svg.cloneNode(true) as SVGSVGElement;
  const { width, height } = svg.viewBox.baseVal;
  Object.assign(copy.style, {
    position: "fixed",
    left: "0",
    top: "0",
    width: width + "px",
    height: height + "px",
    opacity: "0",
    pointerEvents: "none",
    fontFamily: getComputedStyle(svg).fontFamily,
  });
  copy.setAttribute("aria-hidden", "true");
  document.body.append(copy);
  try {
    copy.pauseAnimations();
    const frame = copy.getBoundingClientRect();
    const warnings: string[] = [];
    for (const [j, layer] of Array.from(
      copy.querySelectorAll<SVGGElement>("[data-layer]"),
    ).entries()) {
      const shapes = Array.from(
        layer.querySelectorAll<SVGGElement>("[data-shape]"),
      );
      const bounds = shapes.map(() => [0, 0, 0, 0]);
      const motions = layer.querySelectorAll("animateMotion,animateTransform");
      // Sample each motion's own cycle, even if a different layer runs much slower.
      const times = new Set([0]);
      for (const motion of Array.from(motions)) {
        const seconds = parseFloat(motion.getAttribute("dur")!);
        for (let i = 1; i < 24; i++) times.add((seconds * i) / 24);
      }
      for (const time of times) {
        copy.setCurrentTime(time);
        shapes.forEach((shape, i) => {
          const b = shape.getBoundingClientRect();
          if (!b.width && !b.height) return;
          const overflow = [
            frame.left - b.left,
            frame.top - b.top,
            b.right - frame.right,
            b.bottom - frame.bottom,
          ];
          overflow.forEach(
            (v, k) => (bounds[i][k] = Math.max(bounds[i][k], v)),
          );
        });
      }
      bounds.forEach((sides, i) => {
        const over = sides.flatMap((v, k) =>
          v > 0.01
            ? [["left", "top", "right", "bottom"][k] + " by " + Math.ceil(v)]
            : [],
        );
        if (!over.length) return;
        const path = part + ".layers." + j + ".shapes." + i;
        const model = drawing.layers[j],
          shape = model.shapes[i];
        warnings.push(
          `parts.${path} (${shape.type}) clipped ${over.join(", ")} local units. ${correction(model, shape, sides, path)}`,
        );
      });
    }
    return warnings;
  } finally {
    copy.remove();
  }
}

export function reviewDrawing(map: SVGSVGElement, drawing: Annotation) {
  const group = map.querySelector(`[data-drawing="${CSS.escape(drawing.id)}"]`);
  if (!group) throw Error("Drawing disappeared before inspection.");
  const warnings = checkOverlaps(map, group);
  const frame = map.getBoundingClientRect();
  for (const mark of Array.from(
    group.querySelectorAll<SVGGElement>("[data-part]"),
  )) {
    const part = "parts." + mark.dataset.part;
    const vector = mark.querySelector("svg");
    const model = drawing.parts[Number(mark.dataset.part)];
    if (vector && model.kind === "vector")
      for (const warning of inspectVector(vector, mark.dataset.part!, model))
        warnings.push(warning);
    // A group's bounds can include both clipped artwork and selection handles.
    // Only the SVG viewport can extend past the map in the rendered image.
    const matrix = vector?.getScreenCTM();
    const box = vector?.viewBox.baseVal;
    const b =
      matrix && box
        ? new DOMRect(
            matrix.e + box.x * matrix.a,
            matrix.f + box.y * matrix.d,
            box.width * matrix.a,
            box.height * matrix.d,
          )
        : mark.getBoundingClientRect();
    if (
      b.left < frame.left ||
      b.top < frame.top ||
      b.right > frame.right ||
      b.bottom > frame.bottom
    )
      warnings.push(
        part +
          " extends outside the visible map. Reposition or reduce its scale.",
      );
  }
  return warnings;
}
