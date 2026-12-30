import type { Patch } from "../../shared/scene";

// Browser font substitution and wide glyphs can exceed the server metrics.
// Report object IDs only, never text or bound form values.
export function reviewRendered(map: SVGSVGElement, patch: Patch) {
  const affected = new Set(patch.nodes?.map((n) => n.id));
  const warnings = new Set<string>();
  for (const owner of Array.from(
    map.querySelectorAll<SVGGElement>(
      "[data-node]:not([data-private],[data-bound-text]),[data-link]:not([data-private],[data-bound-text]) [data-label]",
    ),
  )) {
    if (owner.dataset.node && !affected.has(owner.dataset.node)) continue;
    const rect = owner
      .querySelector(owner.dataset.node ? "[data-decoration]" : "rect")
      ?.getBoundingClientRect();
    if (!rect) continue;
    const id =
      owner.dataset.node ??
      owner.closest<SVGGElement>("[data-link]")!.dataset.link;
    for (const text of Array.from(owner.querySelectorAll("text"))) {
      const box = text.getBoundingClientRect();
      if (
        box.width &&
        (box.left < rect.left - 1 ||
          box.right > rect.right + 1 ||
          box.top < rect.top - 1 ||
          box.bottom > rect.bottom + 1)
      )
        warnings.add(
          "Text exceeds the bounds of " +
            id +
            ". Shorten the caption or resize the object.",
        );
    }
  }
  return [...warnings];
}
