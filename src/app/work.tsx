import {
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../server";
import {
  type Heading,
  type Material,
  memorySource,
  type Workspace,
} from "../shared/work";
import type { useAnnotations } from "./annotations/use-annotations";
import { Icon } from "./components/ui/icon";
import type { CanvasChannel } from "./live/channel";

type Props = {
  board: string;
  visible: boolean;
  channel?: CanvasChannel;
  focus?: string;
  nodes: string[];
  select: (id: string) => void;
  ink: ReturnType<typeof useAnnotations>;
};
const empty: Workspace = { tasks: [], materials: [] };
const time = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function useWork({
  board,
  visible,
  channel,
  focus,
  nodes,
  select,
  ink,
}: Props) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [data, set] = useState(empty);
  const [error, fail] = useState("");
  const [open, toggle] = useState(false);
  const serial = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++serial.current;
    try {
      const result = await rpc.call("workspace", board);
      if (seq === serial.current) {
        set(result);
        fail("");
      }
    } catch (e) {
      if (seq === serial.current) fail(String(e));
    }
  }, [board, rpc]);
  useEffect(() => {
    if (visible) void refresh();
  }, [visible, connection, refresh]);
  useRealtime("work:" + board, () => {
    if (visible) void refresh();
  });
  useEffect(() => {
    channel?.setWorkspace(data, focus);
  }, [channel, data, focus]);
  const pending = data.tasks.filter((t) => t.status === "needs input").length;
  const active = data.tasks.filter(
    (t) => !["idle", "unavailable", "error"].includes(t.status),
  ).length;
  const state = pending
    ? pending + " need input"
    : active
      ? active + " running"
      : "";
  return {
    trigger: (
      <button
        className="flux-activity"
        data-active={!!active}
        data-input={!!pending}
        aria-label="Tasks and memory"
        aria-expanded={open}
        title={state || "Tasks and memory"}
        onClick={() => toggle(!open)}
      >
        <Icon name="Layers" />
        {active > 0 && (
          <>
            <b>{pending || active}</b>
            <span>{pending ? "need input" : "running"}</span>
          </>
        )}
      </button>
    ),
    tray: open && (
      <Tray
        {...{ board, data, focus, nodes, select, ink, error }}
        close={() => toggle(false)}
        refresh={refresh}
      />
    ),
  };
}

type TrayProps = Omit<Props, "visible" | "channel"> & {
  data: Workspace;
  error: string;
  close: () => void;
  refresh: () => Promise<void>;
};
function Tray(props: TrayProps) {
  const { data, board, close, select, nodes, focus, refresh } = props;
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [tab, show] = useState<"Tasks" | "Memory">("Tasks");
  const [threads, options] = useState<{ id: string; title: string }[]>([]);
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const targets = focus ? [focus] : [];
  async function act(fn: () => Promise<void>) {
    fail("");
    working(true);
    try {
      await fn();
      await refresh();
    } catch (e) {
      fail(String(e));
    } finally {
      working(false);
    }
  }
  const input = (s: string) => Number(s === "needs input");
  return (
    <section aria-label="Map workspace" className="flux-work">
      <header>
        {(["Tasks", "Memory"] as const).map((t) => (
          <button
            key={t}
            aria-pressed={tab === t}
            onClick={() => {
              fail("");
              show(t);
            }}
          >
            {t} {t === "Tasks" ? data.tasks.length : data.materials.length}
          </button>
        ))}
        <button
          className="work-end"
          aria-label="Close workspace"
          onClick={close}
        >
          <Icon name="X" />
        </button>
      </header>
      {(error || props.error) && <div role="alert">{error || props.error}</div>}
      {tab === "Tasks" ? (
        <>
          <div className="work-row">
            <button
              disabled={busy}
              onClick={() =>
                void act(async () =>
                  options(await rpc.call("candidates", board)),
                )
              }
            >
              + Watch thread
            </button>
            {threads.length > 0 && (
              <select
                aria-label="Choose thread"
                disabled={busy}
                value=""
                onChange={(e) => {
                  const worker = e.currentTarget.value;
                  if (worker)
                    void act(async () => {
                      await rpc.call("watch", {
                        board,
                        worker,
                        watch: true,
                        targets,
                      });
                      options([]);
                    });
                }}
              >
                <option value="">Choose thread…</option>
                {threads
                  .filter((o) => !data.tasks.some((t) => t.id === o.id))
                  .map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.title}
                    </option>
                  ))}
              </select>
            )}
            <small>{focus ? "Link to " + focus : "Link to this map"}</small>
          </div>
          {[...data.tasks]
            .sort((a, b) => input(b.status) - input(a.status))
            .map((t) => (
              <div className="work-row" key={t.id}>
                <strong data-status={t.status}>{t.status}</strong>
                <button
                  className="work-label"
                  title="Open thread in split"
                  onClick={() => navigate.toThread(t.id, { split: true })}
                >
                  {t.title} ↗{t.step && <small>{t.step}</small>}
                </button>
                {t.targets.map((id) => (
                  <button
                    key={id}
                    disabled={!nodes.includes(id)}
                    onClick={() => select(id)}
                  >
                    {id}
                  </button>
                ))}
                {t.updatedAt > 0 && <small>{time(t.updatedAt)}</small>}
                <button
                  disabled={busy}
                  aria-label={"Unwatch " + t.title}
                  title="Stop watching"
                  onClick={() =>
                    void act(async () => {
                      await rpc.call("watch", {
                        board,
                        worker: t.id,
                        watch: false,
                        targets: [],
                      });
                    })
                  }
                >
                  <Icon name="X" />
                </button>
              </div>
            ))}
        </>
      ) : (
        <Memory {...props} act={act} busy={busy} />
      )}
    </section>
  );
}

function Memory({
  board,
  data,
  focus,
  ink,
  nodes,
  act,
  busy,
}: TrayProps & {
  act: (fn: () => Promise<void>) => Promise<void>;
  busy: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [query, search] = useState("");
  const [results, found] = useState<Heading[]>([]);
  const [error, fail] = useState("");
  const [edit, change] = useState<Material>();
  const [remove, confirm] = useState(false);
  useEffect(() => {
    if (!query) return;
    let stale = false;
    async function load() {
      const items: Heading[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined && !stale) {
        const page: { items?: Heading[]; body?: string; next?: number } =
          await rpc.call("memory", {
            board,
            command: { action: "search", query, offset },
          });
        items.push(...(page.items ?? []));
        offset = page.next;
      }
      if (!stale) {
        fail("");
        found(items);
      }
    }
    const timer = setTimeout(
      () =>
        void load().catch((e) => {
          if (!stale) fail(String(e));
        }),
      180,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [query, board, rpc, data.materials]);
  async function read(h: Heading) {
    let body = "",
      offset: number | undefined = 0;
    while (offset !== undefined) {
      const page: { items?: Heading[]; body?: string; next?: number } =
        await rpc.call("memory", {
          board,
          command: { action: "read", id: h.id, offset },
        });
      body += page.body;
      offset = page.next;
    }
    confirm(false);
    change({
      title: h.title,
      source: h.source,
      previous: h.id,
      targets: h.targets,
      body,
    });
  }
  if (edit) {
    const id = edit.previous;
    const target = focus ?? edit.targets.find((t) => nodes.includes(t));
    const valid = !!edit.title.trim() && !!edit.body.trim();
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && valid)
            void act(async () => {
              await rpc.call("remember", { board, entry: edit });
              change(undefined);
              search("");
            });
        }}
      >
        <div className="work-row">
          <button type="button" onClick={() => change(undefined)}>
            ← Memory
          </button>
          <input
            required
            aria-label="Material title"
            placeholder="Title"
            value={edit.title}
            onChange={(e) => change({ ...edit, title: e.target.value })}
          />
          <input
            aria-label="Source"
            placeholder="Source or context"
            value={edit.source}
            onChange={(e) => change({ ...edit, source: e.target.value })}
          />
        </div>
        <textarea
          aria-label="Material text"
          required
          rows={3}
          value={edit.body}
          onChange={(e) => change({ ...edit, body: e.target.value })}
        />
        <div className="work-row">
          {[...new Set([...edit.targets, ...(focus ? [focus] : [])])].map(
            (t) => (
              <label key={t}>
                <input
                  type="checkbox"
                  checked={edit.targets.includes(t)}
                  onChange={(e) =>
                    change({
                      ...edit,
                      targets: e.target.checked
                        ? [...edit.targets, t]
                        : edit.targets.filter((x) => x !== t),
                    })
                  }
                />
                {t}
              </label>
            ),
          )}
          {id && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                remove
                  ? void act(async () => {
                      await rpc.call("forget", { board, id });
                      change(undefined);
                    })
                  : confirm(true)
              }
            >
              {remove ? "Confirm deletion" : "Delete"}
            </button>
          )}
          {id && target && (
            <button
              type="button"
              disabled={busy || !valid}
              title="Use the first lines of the saved text"
              onClick={() =>
                void act(async () => {
                  const { body } = await rpc.call("memory", {
                    board,
                    command: { action: "read", id },
                  });
                  if (!body || !edit.body.startsWith(body))
                    throw Error("Save edits before drawing.");
                  const text = body.slice(0, 120).trim();
                  ink.manual();
                  ink.run(
                    {
                      action: "put",
                      groups: [crypto.randomUUID()],
                      parts: [
                        {
                          kind: "note",
                          title: "Memory",
                          text,
                          target,
                          side: "auto",
                          source: memorySource(id),
                          quote: text,
                        },
                      ],
                    },
                    undefined,
                    { id, body },
                  );
                })
              }
            >
              Draft on {target}
            </button>
          )}
          <button className="work-end" disabled={busy || !valid} type="submit">
            Save material
          </button>
        </div>
      </form>
    );
  }
  return (
    <>
      <div className="work-row">
        <input
          type="search"
          aria-label="Search memory"
          placeholder="Search memory"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <button
          onClick={() =>
            change({
              title: "",
              body: "",
              source: "",
              targets: focus ? [focus] : [],
            })
          }
        >
          + Add material
        </button>
      </div>
      {error && query && <div role="alert">{error}</div>}
      {(query ? results : data.materials).map((h) => (
        <div key={h.id} className="work-row">
          <button
            className="work-label"
            disabled={busy}
            onClick={() => void act(() => read(h))}
          >
            {h.title}
            <small>
              {[h.source || "Source unspecified", ...h.targets].join(" · ")}
            </small>
          </button>
          {h.origin === "agent" ? (
            <button
              onClick={() => navigate.toThread(h.author, { split: true })}
            >
              Agent ↗
            </button>
          ) : (
            <small>{h.origin}</small>
          )}
          <small>{new Date(h.time).toLocaleString()}</small>
        </div>
      ))}
    </>
  );
}
