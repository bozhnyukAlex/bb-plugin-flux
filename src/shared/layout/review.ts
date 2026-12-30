import type { Scene } from "../scene";
import { type MapData, mapView } from "../view";
import { diagnose, type Issue } from "./diagnostics";
import type { Size } from "./geometry";
import { extent, fitScale } from "./viewport";

const limit = 20;
type Basis = "saved" | "current";
type Change = Issue & {
  change: "new" | "worse" | "resolved";
  previousLength?: number;
};

function status(total: number): "issues" | "clear" {
  return total ? "issues" : "clear";
}

// Both projections must describe the same level immediately surrounding a
// single commit. Never attribute a concurrent edit to this writer.
export function reviewEdit(
  level: string | null,
  basis: Basis,
  before: () => MapData,
  after: () => MapData,
) {
  try {
    const a = before(),
      b = after();
    if (a.level !== level || b.level !== level || b.rev !== a.rev + 1)
      return { level, basis, status: "unavailable" as const };
    const previous = diagnose(a).issues;
    const current = diagnose(b).issues;
    const changes: Change[] = [];
    for (const [key, issue] of current) {
      const old = previous.get(key);
      if (!old) changes.push({ ...issue, change: "new" });
      else if (
        issue.length !== undefined &&
        old.length !== undefined &&
        issue.length > old.length
      )
        changes.push({ ...issue, change: "worse", previousLength: old.length });
    }
    for (const [key, issue] of previous)
      if (!current.has(key)) changes.push({ ...issue, change: "resolved" });
    return {
      level,
      basis,
      rev: b.rev,
      status: status(current.size),
      total: current.size,
      changes: changes.slice(0, limit),
      ...(changes.length > limit && { truncated: true }),
    };
  } catch {
    // A diagnostic failure cannot turn a committed edit into a retry.
    return { level, basis, status: "unavailable" as const };
  }
}

export function reviewLayout(
  scene: Scene,
  root: MapData,
  options: {
    widgets?: Parameters<typeof mapView>[2];
    viewport?: Size;
    subtree: boolean;
  },
) {
  const { level } = root;
  const { widgets, viewport, subtree } = options;
  const basis: Basis = widgets ? "current" : "saved";
  if (root.rev !== scene.rev)
    return { level, basis, status: "unavailable" as const };
  try {
    const issues: (Issue & { level: string | null })[] = [];
    let levels = 0,
      total = 0,
      crossings = 0;
    const queue = [level];
    for (const parent of queue) {
      const view =
        parent === level ? root : mapView(scene, parent ?? undefined, widgets);
      const result = diagnose(view);
      levels++;
      total += result.issues.size;
      crossings += result.crossings;
      for (const issue of result.issues.values()) {
        if (issues.length === limit) break;
        issues.push({ level: parent, ...issue });
      }
      if (subtree)
        for (const id of view.nodes.keys())
          if (view.children.has(id)) queue.push(id);
    }
    const routes = new Map(
      [...root.network.routes].filter(([id]) => root.links.has(id)),
    );
    const { width, height } = extent([...root.nodes.values()], routes);
    return {
      level,
      basis,
      rev: scene.rev,
      status: status(total),
      levels,
      total,
      crossings,
      issues,
      ...(total > issues.length && { truncated: true }),
      size: { width, height },
      ...(viewport && { fitScale: fitScale({ width, height }, viewport) }),
    };
  } catch {
    return { level, basis, status: "unavailable" as const };
  }
}
