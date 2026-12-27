import { Tool } from "../components/tool";
import type { MapDraft } from "./use-map-draft";

export function DraftControls({ draft }: { draft: MapDraft }) {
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
    </aside>
  );
}
