import {
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../server";
import type { ChangeRow } from "../server/history";
import type { Scene } from "../shared/scene";
import {
  type Activity,
  type Heading,
  type Material,
  memorySource,
  type Workspace,
} from "../shared/work";
import type { useAnnotations } from "./annotations/use-annotations";
import { Layers } from "./canvas/layers";
import { Icon } from "./components/ui/icon";
import type { CanvasChannel } from "./live/channel";
import type { useScene } from "./use-scene";

type Props = {
  thread: string;
  board: string;
  rev: number;
  scene: Scene;
  level?: string;
  send: ReturnType<typeof useScene>["send"];
  revert: (rev: number) => Promise<unknown>;
  visible: boolean;
  channel?: CanvasChannel;
  focus?: string;
  nodes: string[];
  select: (id: string) => void;
  ink: ReturnType<typeof useAnnotations>;
  workspaceShown: boolean;
  onWorkspaceShown?: (event: number) => void;
  visit?: string;
};
function statusOf(t: Activity) {
  if (t.status === "needs input" || t.status === "error") return t.status;
  if (t.outcome && t.outcome !== "running") return t.outcome;
  return t.status;
}
const empty: Workspace = { tasks: [], materials: [], event: 0 };
const time = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function useWork({
  thread,
  board,
  rev,
  scene,
  level,
  send,
  revert,
  visible,
  channel,
  focus,
  nodes,
  select,
  ink,
  workspaceShown,
  onWorkspaceShown,
  visit,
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
      const result = await rpc.call("workspace", {
        thread,
        board,
        ...(visit ? { visit } : {}),
      });
      if (seq === serial.current) {
        set(result);
        fail("");
      }
    } catch (e) {
      if (seq === serial.current) fail(String(e));
    }
  }, [thread, board, rpc, visit]);
  useEffect(() => {
    if (visible) void refresh();
  }, [visible, connection, refresh]);
  useRealtime("work:" + board, () => {
    if (visible) void refresh();
  });
  useEffect(() => {
    channel?.setWorkspace(data, board);
  }, [channel, data, board]);
  // Confirm the event boundary only for a workspace state actually displayed.
  useEffect(() => {
    if (!visible || !open || !workspaceShown || !onWorkspaceShown) return;
    onWorkspaceShown(data.event);
  }, [visible, open, workspaceShown, data, onWorkspaceShown]);
  const pending = data.tasks.filter((t) => t.status === "needs input").length;
  const workers = data.tasks.filter((t) =>
    [
      "active",
      "queued",
      "pending",
      "provisioning",
      "starting",
      "stopping",
      "needs input",
      "waiting-for-host",
    ].includes(statusOf(t)),
  );
  const active = workers.length;
  const ready = data.tasks.filter((t) => statusOf(t) === "complete").length;
  const count = pending || active || ready;
  const label = pending
    ? pending === 1
      ? "needs input"
      : "need input"
    : active
      ? "running"
      : "ready";
  return {
    workers,
    show: () => toggle(true),
    trigger: (
      <button
        className="flux-activity"
        data-active={!!active}
        data-input={!!pending}
        aria-label="Tasks and memory"
        aria-expanded={open}
        title={count ? count + " " + label : "Tasks and memory"}
        onClick={() => toggle(!open)}
      >
        <Icon name="Layers" />
        {count > 0 && (
          <>
            <b>{count}</b>
            <span>{label}</span>
          </>
        )}
      </button>
    ),
    tray: open && (
      <Tray
        {...{
          thread,
          board,
          rev,
          scene,
          level,
          send,
          revert,
          data,
          focus,
          nodes,
          select,
          ink,
          error,
        }}
        close={() => toggle(false)}
        refresh={refresh}
      />
    ),
  };
}

type TrayProps = Omit<Props, "visible" | "channel" | "workspaceShown"> & {
  data: Workspace;
  error: string;
  close: () => void;
  refresh: () => Promise<void>;
};
function Tray(props: TrayProps) {
  const { data, thread, board, close, select, nodes, focus, refresh } = props;
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [tab, show] = useState<"Tasks" | "Memory" | "History" | "Layers">(
    "Tasks",
  );
  const [compose, write] = useState<{
    run?: string;
    request: string;
    prompt: string;
  }>();
  const [filter, filterByRun] = useState<Activity>();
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
        {(["Tasks", "Memory", "History", "Layers"] as const).map((t) => (
          <button
            key={t}
            aria-pressed={tab === t}
            onClick={() => {
              fail("");
              filterByRun(undefined);
              show(t);
            }}
          >
            {t}{" "}
            {t === "Tasks"
              ? data.tasks.length
              : t === "Memory"
                ? data.materials.length
                : null}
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
      {tab === "Layers" ? (
        <Layers {...props} />
      ) : tab === "History" ? (
        <History {...props} />
      ) : tab === "Tasks" ? (
        <>
          {compose ? (
            <form
              className="work-row"
              onSubmit={(e) => {
                e.preventDefault();
                if (busy || !compose.prompt.trim()) return;
                void act(async () => {
                  await rpc.call("tasks", {
                    thread,
                    board,
                    request: compose.request,
                    command: compose.run
                      ? {
                          action: "send_message",
                          run: compose.run,
                          prompt: compose.prompt,
                        }
                      : { action: "start", prompt: compose.prompt, targets },
                  });
                  write(undefined);
                });
              }}
            >
              <input
                required
                disabled={busy}
                aria-label="Task instructions"
                placeholder={
                  compose.run
                    ? "Clarify the task…"
                    : "What should the BB agent do?"
                }
                value={compose.prompt}
                onChange={(e) => write({ ...compose, prompt: e.target.value })}
              />
              <small>
                {compose.run
                  ? "Follow up · " +
                    data.tasks.find((t) => t.run === compose.run)?.title
                  : "New thread · same environment"}
              </small>
              <button type="submit" disabled={busy || !compose.prompt.trim()}>
                {compose.run ? "Send" : "Start task"}
              </button>
              <button type="button" onClick={() => write(undefined)}>
                Cancel
              </button>
            </form>
          ) : (
            <div className="work-row">
              <button
                onClick={() =>
                  write({ request: crypto.randomUUID(), prompt: "" })
                }
              >
                + New task
              </button>
              <button
                disabled={busy}
                onClick={() =>
                  void act(async () =>
                    options(await rpc.call("candidates", thread)),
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
                          thread,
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
          )}
          {[...data.tasks]
            .sort((a, b) => input(b.status) - input(a.status))
            .map((t) => (
              <div className="work-row" key={t.id}>
                <strong data-status={statusOf(t)}>{statusOf(t)}</strong>
                <button
                  className="work-label"
                  disabled={t.bound === false}
                  title="Open thread in split"
                  onClick={() => navigate.toThread(t.id, { split: true })}
                >
                  {t.title}
                  {t.bound !== false && " ↗"}
                  {t.step && <small title={t.step}>{t.step}</small>}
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
                {t.materialId && (
                  <button
                    onClick={() => {
                      filterByRun(t);
                      show("Memory");
                    }}
                  >
                    {t.outcome === "complete" ? "Result" : "Interim"}
                  </button>
                )}
                {t.bound && (
                  <>
                    <button
                      disabled={busy}
                      onClick={() =>
                        write({
                          run: t.run,
                          request: crypto.randomUUID(),
                          prompt: "",
                        })
                      }
                    >
                      Follow up
                    </button>
                    {["running", "queued"].includes(t.outcome ?? "") && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            await rpc.call("tasks", {
                              thread,
                              board,
                              request: crypto.randomUUID(),
                              command: { action: "stop", run: t.run },
                            });
                          })
                        }
                      >
                        Stop
                      </button>
                    )}
                  </>
                )}
                <small>
                  {t.initiator
                    ? "Started by " + t.initiator
                    : "Started by unknown"}
                  {t.bound ? " · Agent " + t.id : ""}
                </small>
                {t.updatedAt > 0 && <small>{time(t.updatedAt)}</small>}
                <button
                  disabled={busy || (!t.bound && t.status === "starting")}
                  aria-label={"Unwatch " + t.title}
                  title="Stop watching"
                  onClick={() =>
                    void act(async () => {
                      await rpc.call("watch", {
                        thread,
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
        <>
          {filter && (
            <button onClick={() => filterByRun(undefined)}>
              {filter.title} ×
            </button>
          )}
          <Memory {...props} run={filter?.run} act={act} busy={busy} />
        </>
      )}
    </section>
  );
}

function History({ thread, board, rev, revert, nodes, select }: TrayProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [rows, set] = useState<ChangeRow[]>([]);
  const [before, page] = useState<number>();
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  useEffect(() => {
    let active = true;
    rpc
      .call("changes", before ? { thread, board, before } : { thread, board })
      .then(
        (data) => {
          if (active) set(data);
        },
        (e) => {
          if (active) fail(String(e));
        },
      );
    return () => {
      active = false;
    };
  }, [rpc, thread, board, rev, before]);
  return (
    <>
      {error && <div role="alert">{error}</div>}
      {before && <button onClick={() => page(undefined)}>Latest</button>}
      {rows.map((r) => (
        <div key={r.rev} className="work-row">
          <strong>
            #{r.rev} · {r.actor}
          </strong>
          <small>
            {time(r.at)} · {r.operation}
          </small>
          <button
            className="work-label"
            onClick={() => {
              const id = r.ids.find((id) => nodes.includes(id));
              if (id) select(id);
            }}
          >
            {r.ids.join(", ")}
          </button>
          <button
            disabled={busy}
            aria-label={"Undo change " + r.rev}
            onClick={async () => {
              working(true);
              try {
                await revert(r.rev);
              } finally {
                working(false);
              }
            }}
          >
            Undo this
          </button>
        </div>
      ))}
      {rows.length === 50 && (
        <button onClick={() => page(rows.at(-1)?.rev)}>Older</button>
      )}
      {!rows.length && !error && <small>No changes on this page.</small>}
    </>
  );
}

function Memory({
  thread,
  board,
  run,
  data,
  focus,
  ink,
  nodes,
  act,
  busy,
}: TrayProps & {
  run?: string;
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
  const [versions, showVersions] = useState<{
    head: Heading;
    items: Heading[];
  }>();
  useEffect(() => {
    if (!query) return;
    let stale = false;
    async function load() {
      const items: Heading[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined && !stale) {
        const page: { items?: Heading[]; body?: string; next?: number } =
          await rpc.call("memory", {
            thread,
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
  }, [query, thread, board, rpc, data.materials]);
  async function readBody(id: string) {
    let body = "",
      offset: number | undefined = 0;
    while (offset !== undefined) {
      const page: { items?: Heading[]; body?: string; next?: number } =
        await rpc.call("memory", {
          thread,
          board,
          command: { action: "read", id, offset },
        });
      body += page.body;
      offset = page.next;
    }
    return body;
  }
  async function read(h: Heading, head?: Heading) {
    const body = await readBody(h.id);
    confirm(false);
    change({
      title: h.title,
      source: h.source,
      // Resolve the actual chain head; a Result row may be an older version
      // whose own `head` field points at the latest revision.
      previous: head?.head ?? head?.id ?? h.head ?? h.id,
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
              await rpc.call("remember", { thread, board, entry: edit });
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
                      await rpc.call("forget", { thread, board, id });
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
              title="Use the saved material as a note"
              onClick={() =>
                void act(async () => {
                  const body = await readBody(id);
                  if (edit.body !== body)
                    throw Error("Save edits before drawing.");
                  const text = body.trim();
                  ink.manual();
                  await ink.run(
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
              Add note to {target}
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
      {versions && (
        <div
          className="work-versions"
          aria-label={"Versions of " + versions.head.title}
        >
          <div className="work-row">
            <strong>Versions · {versions.head.title}</strong>
            <button
              className="work-end"
              onClick={() => showVersions(undefined)}
            >
              Close
            </button>
          </div>
          {[...versions.items].reverse().map((v, index) => (
            <div className="work-row" key={v.id}>
              <button
                className="work-label"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await read(v, versions.head);
                    showVersions(undefined);
                  })
                }
              >
                v{versions.items.length - index} · {v.title}
                <small>
                  {[v.author, new Date(v.time).toLocaleString()].join(" · ")}
                </small>
              </button>
            </div>
          ))}
        </div>
      )}
      {(query ? results : data.materials)
        .filter((h) => !run || h.run === run)
        .map((h) => (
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
                {h.run ? (h.final ? "Final" : "Interim") : "Agent"} ↗
              </button>
            ) : (
              <small>{h.origin}</small>
            )}
            {(h.versions ?? 0) > 1 && (
              <button
                disabled={busy}
                aria-label={"Versions of " + h.title}
                onClick={() =>
                  void act(async () => {
                    const page = (await rpc.call("memory", {
                      thread,
                      board,
                      command: { action: "versions", id: h.id },
                    })) as { items?: Heading[] };
                    showVersions({ head: h, items: page.items ?? [] });
                  })
                }
              >
                Versions ({h.versions})
              </button>
            )}
            <small>
              {[h.author, new Date(h.time).toLocaleString()].join(" · ")}
            </small>
          </div>
        ))}
    </>
  );
}
