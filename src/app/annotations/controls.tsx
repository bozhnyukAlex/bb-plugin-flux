import {
  type Annotation,
  hypothetical,
  type Part,
} from "../../shared/annotations";
import { Drawing } from "../canvas/drawing";
import { Tool } from "../components/tool";
import type { Ink } from "./use-annotations";

const outlineNames: Record<
  NonNullable<Extract<Part, { kind: "ring" }>["shape"]>,
  string
> = {
  hand: "Outline",
  box: "Box",
  ellipse: "Ellipse",
  cloud: "Cloud",
  brackets: "Brackets",
  underline: "Underline",
  cross: "Cross",
  highlight: "Highlight",
};

function Contents({ a, ink }: { a: Annotation; ink: Ink }) {
  const name = (id: string) => ink.view.nodes.get(id)?.title ?? id;
  return (
    <div className="flux-ink-contents">
      {a.parts.map((p, i) => {
        const swatch = p.color && (
          <span
            className="flux-ink-swatch"
            title={p.color}
            style={{ backgroundColor: p.color }}
          />
        );
        switch (p.kind) {
          case "ring":
            return (
              <span key={i}>
                {swatch}
                {outlineNames[p.shape ?? "hand"]} · {name(p.target)}
              </span>
            );
          case "arrow": {
            const link = ink.view.links.get(p.target);
            return (
              <span key={i}>
                {swatch}
                {link ? name(link.from) + " → " + name(link.to) : p.target}{" "}
                {p.label}
              </span>
            );
          }
          case "proposal":
            return (
              <span key={i}>
                {swatch}
                {name(p.from)} {p.both ? "↔" : "⇢"} {name(p.to)} · {p.label}
              </span>
            );
          case "note":
            return (
              <div key={i}>
                {swatch}
                <strong>{p.title}</strong> · {name(p.target)}
                <div>{p.text}</div>
                {p.source && (
                  <blockquote>
                    <strong>Source · {name(p.source)}</strong>
                    <br />“{p.quote}”
                  </blockquote>
                )}
              </div>
            );
          case "vector":
            return (
              <div key={i}>
                {swatch}
                <strong>{p.title}</strong> {p.target && "· " + name(p.target)}
                <svg
                  width="100%"
                  height="128"
                  viewBox={[
                    -p.width / 2,
                    -p.height / 2,
                    p.width,
                    p.height,
                  ].join(" ")}
                  color={p.color ?? (hypothetical(p) ? "#ffbf77" : "#70f4d4")}
                  aria-label={p.title}
                >
                  <Drawing node={p} play={false} />
                </svg>
              </div>
            );
          case "diagram": {
            const labels = new Map(p.blocks.map((b) => [b.id, b.label]));
            return (
              <div key={i}>
                {swatch}
                <strong>{p.title}</strong> {p.target && "· " + name(p.target)}
                {p.blocks.map((b) => (
                  <div key={b.id}>• {b.label}</div>
                ))}
                {p.paths.map((e, j) => (
                  <div key={j}>
                    {labels.get(e.from)} {e.both ? "↔" : "→"} {labels.get(e.to)}{" "}
                    {e.label && "· " + e.label}
                  </div>
                ))}
              </div>
            );
          }
        }
      })}
    </div>
  );
}

export function AnnotationControls({ ink }: { ink: Ink }) {
  const { drafts, saved, canUndo, preview, panel, busy } = ink;
  if (!drafts.length && !saved.length && !canUndo && !panel) return null;
  const remove = preview?.remove;
  const items = preview
    ? remove
      ? saved.filter((a) => a.id === remove)
      : drafts
    : [...drafts, ...saved].filter(
        (a) => !panel?.focus || a.id === panel.focus,
      );
  return (
    <aside className="flux-ink" aria-label="Map drawings">
      <div className="flux-ink-bar">
        <button
          type="button"
          className="flux-ink-count"
          title="Drafts disappear when you close this tab"
          aria-expanded={!!panel}
          disabled={busy}
          onClick={() => (panel ? ink.close() : ink.select())}
        >
          {drafts.length || canUndo
            ? "Draft · " + drafts.length
            : "Saved · " + saved.length}
        </button>
        {canUndo && (
          <Tool
            icon="Undo"
            title="Undo drawing"
            disabled={busy}
            action={() => ink.action("undo")}
          />
        )}
        {!!drafts.length && (
          <>
            <Tool
              icon="Eraser"
              title="Clear drafts"
              disabled={busy}
              action={() => ink.action("clear")}
            />
            <button
              type="button"
              className="flux-ink-save"
              disabled={busy}
              onClick={() => ink.action("preview_save")}
            >
              Save
            </button>
          </>
        )}
      </div>
      {panel && (
        <section
          role="dialog"
          aria-label={preview ? "Review changes" : "Drawings"}
          className="flux-ink-panel"
        >
          <header>
            <strong>
              {remove
                ? "Remove from map?"
                : preview
                  ? "Save drawings?"
                  : "Drawings"}
            </strong>
            <Tool
              icon="X"
              title="Close drawings"
              disabled={busy}
              action={ink.close}
            />
          </header>
          <small>
            {[...ink.view.path, ...ink.view.cases.map((c) => c.active)]
              .filter(Boolean)
              .join(" / ")}
          </small>
          {!preview && !!drafts.length && (
            <p>Drafts disappear when you close this tab.</p>
          )}
          <div className="flux-ink-list">
            {items.map((a) => {
              const draft = drafts.includes(a),
                issue = ink.problem(a),
                idea = a.parts.some(hypothetical);
              return (
                <article key={a.id} data-idea={idea}>
                  <header>
                    <label>
                      {preview && !remove && (
                        <input
                          type="checkbox"
                          aria-label={"Save " + a.id}
                          disabled={busy}
                          checked={preview.ids.includes(a.id)}
                          onChange={() => ink.toggle(a.id)}
                        />
                      )}
                      {draft ? "Draft · " + a.id : "Saved"}
                    </label>
                    {!preview && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          draft
                            ? ink.action("remove", [a.id])
                            : ink.remove(a.id)
                        }
                      >
                        {draft ? "Erase" : "Remove…"}
                      </button>
                    )}
                  </header>
                  {idea && (
                    <strong className="flux-ink-warning">
                      Hypothesis · proposed change
                    </strong>
                  )}
                  <Contents ink={ink} a={a} />
                  {issue && <p role="alert">{issue}</p>}
                </article>
              );
            })}
            {!items.length && <p>This drawing is no longer available.</p>}
          </div>
          {ink.stale && (
            <p role="alert">Map changed. Review the current drawings again.</p>
          )}
          {preview ? (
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
          ) : (
            panel.focus && (
              <button type="button" onClick={() => ink.select()}>
                All drawings
              </button>
            )
          )}
        </section>
      )}
    </aside>
  );
}
