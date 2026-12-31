import { useEffect, useRef, useState } from "react";

import { Tool } from "../components/tool";
import { Button } from "../components/ui/button";
import { Timeline } from "./timeline";
import type { Trace } from "./use-trace";

export function Sessions({
  trace,
  calling,
}: {
  trace: Trace;
  calling: boolean;
}) {
  const [open, show] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [remove, confirm] = useState<string>();
  const [selected, select] = useState<string>();
  const { active, control, busy } = trace;
  const current = trace.sessions.find((s) => s.id === selected);
  const owned = trace.owned.filter((item) => item.session !== active?.id);
  useEffect(() => {
    if (!open) return;
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, [open]);
  return (
    <>
      <span className="flux-history" data-recording={!!active}>
        <Tool
          icon="History"
          title={active ? "Sessions · recording" : "Sessions"}
          pressed={open || !!active}
          action={() => {
            select(undefined);
            confirm(undefined);
            show(true);
            void trace.refresh();
          }}
        />
      </span>
      {open && (
        <dialog
          ref={dialog}
          aria-label="Sessions"
          className="flux-sessions"
          data-view={!!current}
          onCancel={() => show(false)}
        >
          <header>
            {current && (
              <Tool
                icon="Back"
                title="All sessions"
                action={() => select(undefined)}
              />
            )}
            <strong>
              {current
                ? new Date(current.started).toLocaleString()
                : "Sessions"}
            </strong>
            {active && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void control("stop", active.id)}
              >
                Stop recording
              </Button>
            )}
            {owned.map((item) => (
              <Button
                key={item.session}
                variant="outline"
                size="sm"
                disabled={busy}
                aria-label={"Stop recording on another map " + item.board}
                onClick={() => void control("stop", item.session)}
              >
                Stop recording on another map
              </Button>
            ))}
            <Tool title="Close sessions" icon="X" action={() => show(false)} />
          </header>
          {trace.error && <p role="alert">{trace.error}</p>}
          {current ? (
            <Timeline
              key={current.id}
              thread={trace.thread}
              session={current}
              board={trace.board}
            />
          ) : (
            <>
              {active && (
                <p role="status">
                  {trace.recording
                    ? "Recording this panel and shared map changes."
                    : "Only shared changes and the initiating panel are recorded."}
                </p>
              )}
              <p>
                Save voice transcripts, tool data, map changes and filtered
                frames locally on this map. No raw audio. Realtime input
                transcription may cost extra until the call ends. Recording is
                off by default. Any thread linked to this map, and its agents
                through the CLI, can read saved recordings and PNG frames.
              </p>
              {!active && (
                <Button
                  className="flux-record"
                  disabled={busy || calling || trace.switching}
                  onClick={() => void control("start")}
                >
                  Start recording
                </Button>
              )}
              <p>
                {calling && !active
                  ? "Start before the next call. "
                  : active && !trace.recording
                    ? "Recording in another panel. "
                    : ""}
                One hour or 128 MiB per recording. Delete saved sessions here.
              </p>
              {trace.sessions.map((s) => (
                <div className="flux-session" key={s.id}>
                  <button type="button" onClick={() => select(s.id)}>
                    <b>{new Date(s.started).toLocaleString()}</b>
                    <small>
                      {s.reason ?? "Recording"} · {s.events} events ·{" "}
                      {(s.bytes / 1048576).toFixed(1)} MiB
                    </small>
                  </button>
                  {s.ended !== null && (
                    <Button
                      disabled={busy}
                      variant="ghost"
                      onClick={() =>
                        remove === s.id
                          ? void control("delete", s.id)
                          : confirm(s.id)
                      }
                    >
                      {remove === s.id ? "Confirm deletion" : "Delete"}
                    </Button>
                  )}
                </div>
              ))}
            </>
          )}
        </dialog>
      )}
    </>
  );
}
