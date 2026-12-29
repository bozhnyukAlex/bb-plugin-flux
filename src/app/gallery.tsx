import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";

import type { rpcContract } from "../server";
import type { Annotation } from "../shared/annotations";
import { bounds } from "../shared/layout/geometry";
import {
  builtins,
  parameters,
  search,
  type Template,
} from "../shared/library/catalog";
import { captureTemplate } from "../shared/library/instantiate";
import { color, type Item } from "../shared/scene";
import { Drawing } from "./canvas/drawing";
import { Tile } from "./canvas/nodes/tile";
import { colors } from "./canvas/palette";
import { Button } from "./components/ui/button";
import { FragmentPreview } from "./fragment-preview";
import type { MapDraft } from "./live/use-map-draft";

function Thumbnail({ entry, play }: { entry: Template; play: boolean }) {
  const item = entry.nodes[0];
  if (entry.nodes.length > 1) return <FragmentPreview entry={entry} />;
  if (item.kind === "vector" && item.frame)
    return (
      <svg viewBox="-45 -36 90 72" aria-hidden="true">
        <Drawing
          node={{ width: 80, height: 56, layers: item.layers }}
          play={play}
        />
      </svg>
    );
  return <Preview item={item} play={play} />;
}

const featured = [
  "person",
  "agent",
  "hotel",
  "decision",
  "queue",
  "note",
  "molecule",
  "slider",
  "plane",
  "donut",
  "database",
  "wave",
];
const ordered = [...builtins].sort(
  (a, b) => Number(featured.includes(b.id)) - Number(featured.includes(a.id)),
);
function Preview({ item, play }: { item: Item; play: boolean }) {
  const { width: w, height: h } = bounds(item);
  return (
    <svg
      aria-hidden="true"
      viewBox={[-w / 2 - 6, -h / 2 - 6, w + 12, h + 12].join(" ")}
    >
      {item.kind === "widget" ? (
        <g textAnchor="middle" fill={colors[item.color]}>
          <rect
            x={-w / 2}
            y={-h / 2}
            width={w}
            height={h}
            fill="#101c29"
            stroke="currentColor"
            rx={12}
          />
          <text y={-h / 2 + 30} fontSize={20}>
            {item.title}
          </text>
          {item.rows.map((row, i) => (
            <text key={i} fontSize={16} y={-h / 2 + 60 + i * 38}>
              {row.map((control) => control.label).join(" · ")}
            </text>
          ))}
        </g>
      ) : (
        <Tile item={item} active={false} play={play} />
      )}
    </svg>
  );
}

function Edit({
  entry,
  replace,
  authoring,
}: {
  entry: Template;
  replace: (t: Template) => void;
  authoring: boolean;
}) {
  const n = entry.nodes[0];
  if (entry.nodes.length > 1)
    return (
      <span>
        {entry.nodes.map((o) => o.title).join(" · ")} — {entry.links.length}{" "}
        links
      </span>
    );
  const change = (fields: Partial<Item>) =>
    replace({ ...entry, nodes: [{ ...n, ...fields } as Item] });
  const enabled = authoring ? parameters(n) : entry.editable;
  return (
    <>
      {enabled.includes("title") && (
        <label>
          Title
          <input
            value={n.title}
            onChange={(e) => change({ title: e.target.value })}
          />
        </label>
      )}
      {enabled.includes("color") && (
        <label>
          Accent
          <select
            style={{ color: colors[n.color] }}
            value={n.color}
            onChange={(e) => change({ color: color.parse(e.target.value) })}
          >
            {color.options.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
      )}
      {enabled.includes("detail") && (
        <label>
          Detail
          <input
            value={n.detail ?? ""}
            onChange={(e) => change({ detail: e.target.value })}
          />
        </label>
      )}
      {n.kind === "vector" && (
        <>
          {enabled.includes("frame") && (
            <label>
              Style
              <select
                value={n.frame}
                onChange={(e) =>
                  change({ frame: e.target.value as "card" | "compact" })
                }
              >
                <option>card</option>
                <option>compact</option>
              </select>
            </label>
          )}
          {(["width", "height"] as const).map(
            (key) =>
              enabled.includes(key) && (
                <label key={key}>
                  {key}
                  <input
                    type="number"
                    min={16}
                    max={4096}
                    value={n[key]}
                    onChange={(e) => change({ [key]: Number(e.target.value) })}
                  />
                </label>
              ),
          )}
          {enabled.includes("fields") && (
            <>
              {n.fields?.map((field, i) => (
                <div className="flux-property" key={i}>
                  <label>
                    Field
                    <input
                      value={field.name}
                      onChange={(e) =>
                        change({
                          fields: n.fields!.map((f, j) =>
                            j === i ? { ...f, name: e.target.value } : f,
                          ),
                        })
                      }
                    />
                  </label>
                  <label>
                    Value
                    <input
                      value={field.value}
                      onChange={(e) =>
                        change({
                          fields: n.fields!.map((f, j) =>
                            j === i ? { ...f, value: e.target.value } : f,
                          ),
                        })
                      }
                    />
                  </label>
                  <button
                    aria-label="Remove field"
                    onClick={() =>
                      change({ fields: n.fields!.filter((_, j) => j !== i) })
                    }
                  >
                    ×
                  </button>
                </div>
              ))}
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  change({
                    fields: [
                      ...(n.fields ?? []),
                      {
                        name: "Field " + ((n.fields?.length ?? 0) + 1),
                        value: "",
                      },
                    ],
                  })
                }
              >
                + Field
              </Button>
            </>
          )}
        </>
      )}
      {n.kind === "chart" && (
        <>
          {enabled.includes("values") && (
            <label>
              Values
              <input
                key={entry.id}
                defaultValue={n.values.join(", ")}
                onChange={(e) =>
                  change({
                    values: e.target.value
                      .split(",")
                      .map((v) => (v.trim() ? Number(v) : NaN)),
                  })
                }
              />
            </label>
          )}
          {(["unit", "start", "end"] as const).map(
            (key) =>
              enabled.includes(key) && (
                <label key={key}>
                  {key}
                  <input
                    value={n[key]}
                    onChange={(e) => change({ [key]: e.target.value })}
                  />
                </label>
              ),
          )}
        </>
      )}
      {n.kind === "table" && enabled.includes("columns") && (
        <>
          {n.columns.map((col, i) => (
            <div key={i} className="flux-property">
              {(["name", "type"] as const).map((k) => (
                <label key={k}>
                  {k}
                  <input
                    value={col[k]}
                    onChange={(e) =>
                      change({
                        columns: n.columns.map((v, j) =>
                          j === i ? { ...v, [k]: e.target.value } : v,
                        ),
                      })
                    }
                  />
                </label>
              ))}
              <button
                aria-label="Remove column"
                disabled={n.columns.length === 1}
                onClick={() =>
                  change({ columns: n.columns.filter((_, j) => i !== j) })
                }
              >
                ×
              </button>
            </div>
          ))}
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              change({
                columns: [
                  ...n.columns,
                  { name: "column" + (n.columns.length + 1), type: "text" },
                ],
              })
            }
          >
            + Column
          </Button>
        </>
      )}
      {n.kind === "widget" &&
        enabled.includes("initial") &&
        Object.entries(n.initial).map(
          ([k, v]) =>
            typeof v === "string" && (
              <label key={k}>
                Initial {k}
                <input
                  value={v}
                  onChange={(e) =>
                    change({ initial: { ...n.initial, [k]: e.target.value } })
                  }
                />
              </label>
            ),
        )}
      {authoring && (
        <div className="flux-property">
          Editable{" "}
          {parameters(n).map((k) => (
            <label key={k}>
              <input
                type="checkbox"
                checked={entry.editable.includes(k)}
                onChange={(e) =>
                  replace({
                    ...entry,
                    editable: e.target.checked
                      ? [...entry.editable, k]
                      : entry.editable.filter((v) => v !== k),
                  })
                }
              />
              {k}
            </label>
          ))}
        </div>
      )}
    </>
  );
}
type Props = {
  illustrations: Annotation[];
  sample: Template;
  choose: (t: Template) => void;
  draft: MapDraft;
  active?: Item;
  play: boolean;
  report: (e: unknown) => void;
  add: () => Promise<void>;
  update: (item: Item) => Promise<void>;
};
export function NodeGallery({
  illustrations,
  sample,
  choose,
  draft,
  active,
  play,
  report,
  add,
  update,
}: Props) {
  const rpc = useRpc<typeof rpcContract>();
  const [custom, setCustom] = useState<Template[]>([]);
  const [query, filter] = useState("");
  const [section, show] = useState("");
  const [selection, select] = useState<string[]>(active ? [active.id] : []);
  const [author, edit] = useState(false);
  const [fromSelection, setSource] = useState(false);
  const [confirm, remove] = useState(false);
  const [busy, working] = useState(false);
  useEffect(() => {
    let current = true;
    void rpc.call("library", null).then((list) => {
      if (current) setCustom(list);
    }, report);
    return () => {
      current = false;
    };
  }, [rpc, report]);
  const catalog = [...custom, ...ordered];
  const isCustom = custom.some((t) => t.id === sample.id);
  const matches = search(catalog, query).filter((t) =>
    section === "mine"
      ? custom.includes(t)
      : section === "fragments"
        ? t.nodes.length > 1
        : !section || t.category === section,
  );
  const selectEntry = (t: Template) => {
    edit(false);
    remove(false);
    setSource(false);
    choose(t);
  };
  const run = async (fn: () => Promise<void>) => {
    working(true);
    report("");
    try {
      await fn();
    } catch (e) {
      report(e);
    } finally {
      working(false);
    }
  };
  function capture(ids: string[]) {
    try {
      const included = new Set(ids);
      for (const id of included) {
        const n = draft.source.nodes.get(id);
        if (n?.kind !== "widget") continue;
        for (const b of n.bindings ?? []) {
          const l = draft.source.links.get(b.target);
          if (l) {
            included.add(l.from);
            included.add(l.to);
          } else included.add(b.target);
        }
      }
      ids = [...included];
      const t = captureTemplate(
        draft.base,
        draft.source,
        ids,
        ids.length === 1 ? draft.source.nodes.get(ids[0])!.title : "Fragment",
        "My templates",
        "user_" + crypto.randomUUID(),
      );
      choose(t);
      edit(true);
      setSource(true);
      select(ids);
      remove(false);
      report("");
    } catch (e) {
      report(e);
    }
  }
  const art = illustrations.flatMap((a) =>
    a.parts.filter((p) => p.kind === "vector"),
  );
  const item = sample.nodes[0];
  const form =
    sample.nodes.length === 1 &&
    item.kind !== "widget" &&
    item.kind !== "browser";
  return (
    <div className="flux-gallery">
      <div className="flux-library-search">
        <input
          type="search"
          aria-label="Find template"
          value={query}
          placeholder="Find a template…"
          onChange={(e) => filter(e.target.value)}
        />
        <select
          aria-label="Library section"
          value={section}
          onChange={(e) => show(e.target.value)}
        >
          <option value="">All · {catalog.length}</option>
          <option value="fragments">Fragments</option>
          <option value="mine">My templates · {custom.length}</option>

          {[...new Set(catalog.map((t) => t.category))]
            .filter((k) => k !== "Фрагменты")
            .map((k) => (
              <option key={k}>{k}</option>
            ))}
        </select>
        {art.length > 0 && (
          <select
            value=""
            aria-label="Save drawing"
            onChange={(e) => {
              const { title, width, height, layers } =
                art[Number(e.target.value)];
              const n: Item = {
                id: "art",
                title,
                width,
                height,
                layers,
                kind: "vector",
                x: 0,
                y: 0,
                color: "ice",
              };
              selectEntry({
                id: "user_" + crypto.randomUUID(),
                title,
                category: "My templates",
                editable: parameters(n),
                nodes: [n],
                links: [],
              });
              edit(true);
            }}
          >
            <option disabled value="">
              Save drawing…
            </option>
            {art.map((v, i) => (
              <option key={i} value={i}>
                {v.title}
              </option>
            ))}
          </select>
        )}
        {active && draft.source.nodes.has(active.id) && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => capture([active.id])}
          >
            From selection
          </Button>
        )}
      </div>
      <div className="flux-library-body">
        <div className="flux-editor">
          {form &&
            item.title &&
            (!(item.kind === "chart") ||
              (item.values.length >= 2 &&
                item.values.every(Number.isFinite))) && (
              <Preview item={item} play={play} />
            )}
          {author && (
            <>
              <label>
                Template name
                <input
                  value={sample.title}
                  onChange={(e) => choose({ ...sample, title: e.target.value })}
                />
              </label>
              <label>
                Category
                <input
                  value={sample.category}
                  onChange={(e) =>
                    choose({ ...sample, category: e.target.value })
                  }
                />
              </label>
              {fromSelection && active && (
                <details>
                  <summary>Include objects ({selection.length})</summary>
                  {[...draft.source.nodes.values()].map((n) => (
                    <label key={n.id}>
                      <input
                        type="checkbox"
                        checked={selection.includes(n.id)}
                        disabled={n.id === active.id}
                        onChange={(e) =>
                          capture(
                            e.target.checked
                              ? [...selection, n.id]
                              : selection.filter((id) => id !== n.id),
                          )
                        }
                      />
                      {n.title}
                    </label>
                  ))}
                  <small>
                    Only selected objects and their internal links. Initial
                    widget defaults only.
                  </small>
                </details>
              )}
            </>
          )}
          <Edit entry={sample} replace={choose} authoring={author} />
          {fromSelection && active && selection.length === 1 && (
            <Button
              disabled={busy}
              variant="outline"
              onClick={() => void run(() => update({ ...item, id: active.id }))}
            >
              Apply to selection
            </Button>
          )}
          {author ? (
            <Button
              className="flux-add-template"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await rpc.call("saveTemplate", sample);
                  setCustom([
                    sample,
                    ...custom.filter((t) => t.id !== sample.id),
                  ]);
                  selectEntry(sample);
                  show("mine");
                  filter("");
                })
              }
            >
              Save template
            </Button>
          ) : (
            <>
              <Button
                className="flux-add-template"
                disabled={busy}
                onClick={() => void run(add)}
              >
                Add to map
              </Button>
              {isCustom && (
                <>
                  <Button variant="outline" onClick={() => edit(true)}>
                    Edit template
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      choose({
                        ...sample,
                        id: "user_" + crypto.randomUUID(),
                        title: sample.title + " copy",
                      });
                      edit(true);
                    }}
                  >
                    Duplicate
                  </Button>
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      if (!confirm) {
                        remove(true);
                        return;
                      }
                      void run(async () => {
                        await rpc.call("removeTemplate", sample.id);
                        setCustom(custom.filter((t) => t.id !== sample.id));
                        selectEntry(builtins[0]);
                        show("");
                      });
                    }}
                  >
                    {confirm ? "Confirm deletion" : "Delete template"}
                  </Button>
                </>
              )}
            </>
          )}
        </div>
        <div className="flux-samples">
          {matches.length === 0 && <span>No matches</span>}
          {matches.map((t) => (
            <button
              type="button"
              key={t.id}
              aria-label={t.title}
              aria-pressed={sample.id === t.id}
              style={{ color: colors[t.nodes[0].color] }}
              onClick={() => selectEntry(t)}
            >
              <div className="flux-thumbs">
                <Thumbnail entry={t} play={play && sample.id === t.id} />
              </div>
              <span>
                {t.title}
                {t.nodes.length > 1 ? " · " + t.nodes.length : ""}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
