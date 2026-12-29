import { useState } from "react";

import { organizePatch } from "../../shared/organize";
import { type Organization, type Scene } from "../../shared/scene";
import type { Ink } from "../annotations/use-annotations";
import type { useScene } from "../use-scene";

type Props = {
  scene: Scene;
  level?: string;
  ink: Ink;
  send: ReturnType<typeof useScene>["send"];
  focus?: string;
};
export function Layers({ scene, level, ink, send, focus }: Props) {
  const [chosen, pick] = useState<string[]>(focus ? [focus] : []);
  const [name, rename] = useState("");
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const nodes = scene.nodes.filter(
    (n) =>
      n.parent === level && n.kind !== "browser" && !ink.view.hidden.has(n.id),
  );
  const index = new Map(nodes.map((n) => [n.id, n]));
  const links = scene.links.filter(
    (l) => index.has(l.from) && index.has(l.to) && !ink.view.hidden.has(l.id),
  );
  const ids = chosen.filter((id) => ink.view.nodes.has(id));
  const [a, b] = ids.map((id) => index.get(id));
  async function run(op: Organization) {
    fail("");
    working(true);
    try {
      const patch = organizePatch(scene, ink.view, level, op);
      ink.manual();
      if (await send(patch)) {
        pick([]);
        rename("");
      }
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      working(false);
    }
  }
  function visibility(id: string, hidden?: boolean) {
    return (
      <button
        disabled={busy}
        aria-label={(hidden ? "Show " : "Hide ") + id}
        onClick={() =>
          void run({ action: hidden ? "show" : "hide", ids: [id] })
        }
      >
        {hidden ? "Show" : "Hide"}
      </button>
    );
  }
  return (
    <>
      <div className="work-row">
        <input
          aria-label="Group name"
          placeholder="Group name"
          value={name}
          onChange={(e) => rename(e.target.value)}
        />
        <button
          disabled={busy || !ids.length || !name.trim()}
          onClick={() => void run({ action: "group", ids, name: name.trim() })}
        >
          Group
        </button>
        <button
          disabled={busy || !ids.some((id) => index.get(id)?.group)}
          onClick={() => void run({ action: "ungroup", ids })}
        >
          Ungroup
        </button>
        {ids.length === 1 && a && a.kind !== "widget" && (
          <button
            disabled={busy}
            onClick={() =>
              void run({
                action: "reference",
                ids,
                name: name.trim() || undefined,
                newId: "ref_" + crypto.randomUUID(),
              })
            }
          >
            Add linked view
          </button>
        )}
        {ids.length === 2 &&
          a &&
          b &&
          a.kind === b.kind &&
          a.kind !== "widget" &&
          (!b.component || b.component === a.component) && (
            <button
              disabled={busy}
              onClick={() =>
                void run({
                  action: "merge",
                  ids,
                  sameComponent: true,
                  name: name.trim() || undefined,
                })
              }
            >
              {a.component ? "Merge at " : "Same component · merge at "}
              {a.title}
            </button>
          )}
      </div>
      {error && <div role="alert">{error}</div>}
      {nodes.map((n) => (
        <div key={n.id} className="work-row">
          <label className="work-label">
            <input
              type="checkbox"
              disabled={n.hidden}
              checked={ids.includes(n.id)}
              onChange={(e) =>
                pick(
                  e.target.checked
                    ? [...ids, n.id]
                    : ids.filter((id) => id !== n.id),
                )
              }
            />{" "}
            {n.title} {n.component && "↗"} {n.group && <small>{n.group}</small>}
          </label>
          {visibility(n.id, n.hidden)}
        </div>
      ))}
      {links.map((l) => (
        <div key={l.id} className="work-row">
          <span className="work-label">
            {index.get(l.from)?.title} → {index.get(l.to)?.title}
            <small>{l.label ?? l.id}</small>
          </span>
          {visibility(l.id, l.hidden)}
        </div>
      ))}
    </>
  );
}
