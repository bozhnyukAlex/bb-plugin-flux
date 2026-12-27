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

function Review({ ink }: { ink: Ink }) {
  const { preview, busy, saved, drafts } = ink;
  if (!preview) return null;
  const { remove, ids } = preview;
  const items = remove ? saved.filter((a) => a.id === remove) : drafts;
  return (
    <section
      className="flux-ink-panel"
      role="dialog"
      aria-label="Review changes"
    >
      <strong>{remove ? "Remove from map?" : "Save to map?"}</strong>
      <div className="flux-ink-list">
        {items.map((a) => {
          const title = name(a, ink),
            issue = ink.problem(a);
          return (
            <div key={a.id}>
              {remove ? (
                title
              ) : (
                <label>
                  <input
                    type="checkbox"
                    aria-label={"Save " + title}
                    disabled={busy}
                    checked={ids.includes(a.id)}
                    onChange={() => ink.toggle(a.id)}
                  />
                  {title}
                </label>
              )}
              {issue && <p role="alert">{issue}</p>}
            </div>
          );
        })}
      </div>
      {ink.stale && (
        <p role="alert">Map changed. Review the current drawings again.</p>
      )}
      <footer>
        <button type="button" disabled={busy} onClick={ink.close}>
          Cancel
        </button>
        <button
          type="button"
          className="flux-ink-save"
          disabled={!ink.canSave}
          onClick={() => void ink.confirm()}
        >
          {remove ? "Remove from map" : "Save to map"}
        </button>
      </footer>
    </section>
  );
}

export function AnnotationControls({ ink }: { ink: Ink }) {
  const { drafts, panel, canUndo, busy } = ink;
  const selected = ink.visible.find((a) => a.id === panel?.focus);
  const saved = selected && ink.saved.includes(selected);
  const all = !selected && drafts.length > 1;
  if (!drafts.length && !canUndo && !selected && !ink.preview) return null;
  return (
    <aside className="flux-ink" aria-label="Drawing controls">
      {ink.preview ? (
        <Review ink={ink} />
      ) : (
        <div className="flux-ink-bar">
          {(selected || drafts.length > 0) && (
            <span
              className="flux-ink-status"
              title={
                selected
                  ? name(selected, ink)
                  : "Drafts disappear when you close this tab"
              }
            >
              {saved ? "Saved" : all ? "Drafts" : "Draft"}
            </span>
          )}
          {canUndo && !saved && (
            <Tool
              icon="Undo"
              title="Undo drawing"
              disabled={busy}
              action={() => ink.action("undo")}
            />
          )}
          {saved ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => ink.remove(selected.id)}
            >
              Remove…
            </button>
          ) : (
            drafts.length > 0 && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    selected
                      ? ink.action("remove", [selected.id])
                      : ink.action("clear")
                  }
                >
                  {all ? "Discard all" : "Discard"}
                </button>
                <button
                  type="button"
                  className="flux-ink-save"
                  disabled={busy}
                  onClick={() =>
                    ink.action("preview_save", selected ? [selected.id] : [])
                  }
                >
                  Save
                </button>
              </>
            )
          )}
          {selected && (
            <Tool
              icon="X"
              title="Close selection"
              disabled={busy}
              action={ink.close}
            />
          )}
        </div>
      )}
    </aside>
  );
}
