import { Tool } from "../components/tool";
import type { MapDraft } from "./use-map-draft";

export function DraftControls({ draft }: { draft: MapDraft }) {
  const effects = Object.entries(draft.impact ?? {}).filter(
    ([, ids]) => ids.length,
  );
  return (
    <aside className="flux-ink" aria-label="Map draft">
      <div className="flux-ink-bar">
        {draft.stale ? (
          <span role="alert">Map changed</span>
        ) : (
          <>
            <span className="flux-ink-status">Map draft</span>
            <Tool
              icon="Undo"
              title="Undo draft change"
              disabled={draft.busy}
              action={() => draft.manual({ action: "undo" })}
            />
          </>
        )}
        <button
          type="button"
          disabled={draft.busy}
          onClick={() => draft.manual({ action: "discard" })}
        >
          Discard
        </button>
        {!draft.stale && (
          <button
            type="button"
            className="flux-ink-save"
            disabled={draft.busy}
            onClick={() => void draft.accept()}
          >
            Accept
          </button>
        )}
      </div>
      {effects.length > 0 && (
        <div
          className="flux-ink-panel flux-ink-list"
          aria-label="Proposed changes"
        >
          {effects.map(([kind, ids]) => (
            <p key={kind}>
              <strong>
                {
                  {
                    added: "Add",
                    edited: "Change",
                    removed: "Remove",
                    descendants: "Remove nested objects",
                    links: "Remove links",
                    drawings: "Remove drawings",
                    bindings: "Remove bindings",
                  }[kind]
                }{" "}
                ({ids.length})
              </strong>{" "}
              {ids.join(", ")}
            </p>
          ))}
        </div>
      )}
    </aside>
  );
}
