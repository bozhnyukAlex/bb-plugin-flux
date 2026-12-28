import { useState } from "react";

import { Tool } from "../components/tool";
import { Button } from "../components/ui/button";
import type { Trace } from "./use-trace";

export function Sessions({
  trace,
  calling,
}: {
  trace: Trace;
  calling: boolean;
}) {
  const [open, show] = useState(false);
  const [remove, confirm] = useState<string>();
  const { active, control, busy } = trace;
  return (
    <>
      <Tool
        icon="History"
        title={active ? "Sessions · recording" : "Sessions"}
        pressed={open || !!active}
        action={() => show(!open)}
      />
      {open && (
        <aside aria-label="Sessions" className="flux-sessions">
          <header>
            <strong>Sessions</strong>
            <Tool title="Close sessions" icon="X" action={() => show(false)} />
          </header>
          <p>
            Save voice transcripts, tool data, map changes and frames locally.
            No raw audio. Realtime input transcription may cost extra until the
            call ends. Thread agents can read recordings.
          </p>
          {active ? (
            <Button
              disabled={busy}
              onClick={() => void control("stop", active.id)}
            >
              Stop recording
            </Button>
          ) : (
            <Button
              disabled={busy || calling}
              onClick={() => void control("start")}
            >
              Start recording
            </Button>
          )}
          <p>
            {calling && !active ? "Start before the next call. " : ""}One hour
            or 128 MiB per recording. Delete saved sessions here.
          </p>
          {trace.sessions.map((s) => (
            <div key={s.id}>
              <span>
                {new Date(s.started).toLocaleString()} ·{" "}
                {s.reason ?? "Recording"}
              </span>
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
        </aside>
      )}
    </>
  );
}
