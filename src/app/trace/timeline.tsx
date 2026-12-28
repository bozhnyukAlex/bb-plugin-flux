import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";

import type { rpcContract } from "../../server";
import type { TraceDetail, TraceRow, TraceSession } from "../../shared/trace";
import { Tool } from "../components/tool";
import { Button } from "../components/ui/button";

function lane(row: TraceRow) {
  const part = row.name.split(".")[0];
  switch (part) {
    case "speech":
    case "audio":
    case "call":
      return "Voice";
    case "model":
    case "tool":
      return "Model & tools";
    case "bb":
    case "memory":
      return "BB & memory";
    default:
      return "Canvas";
  }
}
const filters = [
  "All",
  "Voice",
  "Model & tools",
  "Canvas",
  "BB & memory",
  "Frames",
  "Issues",
];
const stamp = (ms: number) =>
  Math.floor(ms / 60000) +
  ":" +
  ((ms % 60000) / 1000).toFixed(3).padStart(6, "0");
const label = (row: TraceRow) =>
  row.name.replace(".", " · ").replace(/([a-z])([A-Z])/g, "$1 $2");

export function Timeline({
  board,
  session,
}: {
  board: string;
  session: TraceSession;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [rows, setRows] = useState<TraceRow[]>([]);
  const [error, fail] = useState("");
  const [filter, setFilter] = useState("All");
  const [query, search] = useState("");
  const [seq, select] = useState<number>();
  const [refresh, reload] = useState(0);
  const id = session.id;
  useEffect(() => {
    let disposed = false;
    async function load() {
      const list: TraceRow[] = [];
      while (!disposed) {
        const page = await rpc.call("trace", {
          board,
          session: id,
          after: list.length,
          errors: false,
        });
        list.push(...page);
        if (page.length < 100) break;
      }
      if (!disposed) {
        setRows(list);
        fail("");
      }
    }
    void load().catch(() => {
      if (!disposed) fail("Could not read the recording.");
    });
    return () => {
      disposed = true;
    };
  }, [rpc, board, id, refresh, session.ended]);
  const term = query.trim().toLowerCase();
  const matches = rows.filter(
    (r) =>
      (filter === "All" ||
        lane(r) === filter ||
        (filter === "Issues" && r.level !== "info") ||
        (filter === "Frames" && r.image)) &&
      (!term ||
        [r.seq, r.name, r.summary, r.command, r.worker, r.run, r.callId]
          .join(" ")
          .toLowerCase()
          .includes(term)),
  );
  const index = Math.max(
    0,
    matches.findIndex((r) => r.seq === seq),
  );
  const row = matches[index];
  function jump(seq: number) {
    setFilter("All");
    search("");
    select(seq);
  }
  return (
    <>
      <div className="flux-trace-filter">
        <select
          aria-label="Filter events"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          {filters.map((f) => (
            <option key={f}>{f}</option>
          ))}
        </select>
        <input
          aria-label="Search events"
          type="search"
          value={query}
          onChange={(e) => search(e.target.value)}
          placeholder="Search events or IDs"
        />
        <span>{matches.length} events</span>
        <Tool
          icon="Reload"
          title="Refresh events"
          action={() => reload((n) => n + 1)}
        />
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : !row ? (
        <p>No matching events</p>
      ) : (
        <div className="flux-timeline">
          <div className="flux-events">
            {matches.map((r) => (
              <button
                type="button"
                key={r.seq}
                aria-pressed={r === row}
                data-level={r.level}
                onClick={() => select(r.seq)}
                ref={
                  r === row
                    ? (el) => {
                        el?.scrollIntoView({
                          block: "nearest",
                          inline: "nearest",
                        });
                      }
                    : undefined
                }
              >
                <time>{stamp(r.at - session.started)}</time>
                <span>
                  <b>{label(r)}</b>
                  <small>
                    {r.summary || lane(r)} {r.image ? " · PNG" : ""}
                  </small>
                </span>
              </button>
            ))}
          </div>
          <div className="flux-inspector">
            <header>
              <strong>
                #{row.seq} · {label(row)}
              </strong>
              <Tool
                icon="Back"
                title="Previous event"
                disabled={!index}
                action={() => select(matches[index - 1].seq)}
              />
              <Tool
                icon="Forward"
                title="Next event"
                disabled={index === matches.length - 1}
                action={() => select(matches[index + 1].seq)}
              />
            </header>
            <Inspector
              key={row.seq}
              board={board}
              session={id}
              rows={rows}
              row={row}
              jump={jump}
            />
          </div>
        </div>
      )}
    </>
  );
}

function Inspector({
  board,
  session,
  rows,
  row,
  jump,
}: {
  board: string;
  session: string;
  rows: TraceRow[];
  row: TraceRow;
  jump: (seq: number) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [detail, set] = useState<TraceDetail>();
  const [error, fail] = useState(false);
  const [selected, choose] = useState<number>();
  useEffect(() => {
    let disposed = false;
    void rpc.call("traceEvent", { board, session, seq: row.seq }).then(
      (d) => {
        if (!disposed) set(d);
      },
      () => {
        if (!disposed) fail(true);
      },
    );
    return () => {
      disposed = true;
    };
  }, [board, session, row.seq, rpc]);
  const call =
    row.callId ??
    rows.find((r) => row.command && r.command === row.command && r.callId)
      ?.callId;
  const command =
    row.command ??
    rows.find((r) => call && r.callId === call && r.command)?.command;
  const related = rows.filter(
    (r) =>
      r !== row &&
      ((call && r.callId === call) ||
        (command && r.command === command) ||
        (row.run && r.run === row.run)),
  );
  const run = row.run ?? related.find((r) => r.run)?.run;
  const worker =
    row.worker ?? rows.find((r) => run && r.run === run && r.worker)?.worker;
  const frames = rows.filter((r) => r.image && r.name === "panel.frame");
  const exact = frames.find(
    (r) => r === row || (command && r.command === command),
  );
  const panel = exact ?? frames.filter((r) => r.seq <= row.seq).at(-1);
  const before = frames.filter((r) => r.seq < (panel?.seq ?? row.seq)).at(-1);
  const result = [row, ...related].find(
    (r) => r.image && r.name === "tool.result",
  );
  const pictures = [
    { name: exact ? "Panel" : "Last panel", ref: panel },
    { name: "Before", ref: before },
    { name: "Tool PNG", ref: result },
  ].filter((p) => p.ref);
  const picture = pictures.find((p) => p.ref?.seq === selected) ?? pictures[0];
  return (
    <>
      <div className="flux-trace-meta">
        {row.duration !== null && <span>{row.duration} ms</span>}
        {row.level !== "info" && <b>{row.level}</b>}
        {worker && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigate.toThread(worker)}
          >
            Open BB thread
          </Button>
        )}
      </div>
      {pictures.length > 0 && (
        <div className="flux-pictures">
          {pictures.map(({ name, ref }) => (
            <Button
              variant="ghost"
              size="sm"
              key={name}
              aria-pressed={picture.ref === ref}
              onClick={() => choose(ref!.seq)}
            >
              {name} #{ref?.seq}
            </Button>
          ))}
        </div>
      )}
      {picture && (
        <Frame
          key={picture.ref!.seq}
          board={board}
          session={session}
          seq={picture.ref!.seq}
        />
      )}
      {row.summary && <p>{row.summary}</p>}
      {related.length > 0 && (
        <div className="flux-related">
          {related.map((r) => (
            <Button
              key={r.seq}
              size="sm"
              variant="outline"
              onClick={() => jump(r.seq)}
            >
              #{r.seq} {label(r)}
            </Button>
          ))}
        </div>
      )}
      {error && <p role="alert">Event unavailable</p>}
      {detail && (
        <details open={!picture}>
          <summary>Event data · JSON</summary>
          <pre>{JSON.stringify(detail.data, null, 2)}</pre>
        </details>
      )}
    </>
  );
}

function Frame({
  board,
  session,
  seq,
}: {
  board: string;
  session: string;
  seq: number;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [png, set] = useState<string>();
  const [large, zoom] = useState(false);
  useEffect(() => {
    let disposed = false;
    void rpc.call("traceImage", { board, session, seq }).then(
      (p) => {
        if (!disposed) set(p);
      },
      () => {
        if (!disposed) set("");
      },
    );
    return () => {
      disposed = true;
    };
  }, [board, rpc, session, seq]);
  return png ? (
    <div className="flux-frame">
      <button
        type="button"
        aria-label="Zoom frame"
        aria-pressed={large}
        onClick={() => zoom(!large)}
      >
        <img
          alt={"Recorded frame " + seq}
          src={"data:image/png;base64," + png}
        />
      </button>
    </div>
  ) : (
    <p>{png === "" ? "Frame unavailable" : "Loading frame…"}</p>
  );
}
