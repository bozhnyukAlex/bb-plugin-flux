import type { Annotation } from "../../shared/annotations";
import { Tool } from "../components/tool";
import type { Ink } from "./use-annotations";

function name(a: Annotation, ink: Ink) {
  const title = a.title ?? a.parts.find((p) => "title" in p)?.title;
  if (title) return title;
  const first = a.parts[0];
  const link =
    first.kind === "arrow"
      ? ink.view.links.get(first.target)
      : first.kind === "proposal"
        ? first
        : undefined;
  if (link)
    return [link.from, link.to]
      .map((id) => ink.view.nodes.get(id)?.title)
      .join(" → ");
  return (
    ("target" in first && ink.view.nodes.get(first.target)?.title) || "Drawing"
  );
}

export function AnnotationControls({ ink }: { ink: Ink }) {
  const selected = ink.visible.find((a) => a.id === ink.panel?.focus);
  if (!selected && !ink.temporary.length) return null;
  return (
    <aside className="flux-ink" aria-label="Drawing controls">
      <div className="flux-ink-bar">
        {selected && (
          <span className="flux-ink-status" title={name(selected, ink)}>
            {ink.saved.includes(selected) ? "Saved" : "Temporary"}
          </span>
        )}
        {selected && ink.temporary.includes(selected) && (
          <button type="button" onClick={() => ink.pin(selected)}>
            Keep
          </button>
        )}
        <button type="button" onClick={() => ink.remove(selected?.id)}>
          {selected ? "Remove" : "Clear temporary drawings"}
        </button>
        {selected && (
          <Tool icon="X" title="Close selection" action={ink.close} />
        )}
      </div>
    </aside>
  );
}
