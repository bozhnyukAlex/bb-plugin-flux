import { useMemo, useState } from "react";

import { presentation } from "../../shared/presentation";
import type { Item, WidgetNode } from "../../shared/scene";
import type { Emit } from "../../shared/trace";
import type { Values } from "../../shared/widget";

type Session = { node: WidgetNode; values: Values };

export function useWidgets(nodes: Item[], emit?: Emit) {
  const [edits, setEdits] = useState(new Map<string, Session>());
  // A scene read creates fresh objects even for an unrelated move. Keep input
  // across those reads, but never resurrect it after deletion or a form edit.
  const current = useMemo(() => {
    const current = new Map<string, Session>();
    for (const n of nodes) {
      if (n.kind !== "widget") continue;
      const edit = edits.get(n.id);
      if (edit && (edit.node === n || definition(edit.node) === definition(n)))
        current.set(n.id, edit);
    }
    return current;
  }, [edits, nodes]);
  if (current.size !== edits.size) setEdits(current);
  return useMemo(() => {
    const values = (n: WidgetNode) => current.get(n.id)?.values ?? n.initial;
    return {
      ...presentation(nodes, values),
      values,
      update(n: WidgetNode, change?: Values) {
        emit?.("widget", {
          target: n.id,
          action: change ? "update" : "reset",
          fields: change ? Object.keys(change) : [],
        });
        setEdits((previous) => {
          const next = new Map(previous);
          if (change)
            next.set(n.id, {
              node: n,
              values: {
                ...(previous.get(n.id)?.values ?? n.initial),
                ...change,
              },
            });
          else next.delete(n.id);
          return next;
        });
      },
    };
  }, [nodes, current, emit]);
}

export function definition(n: WidgetNode) {
  return JSON.stringify([n.initial, n.rows]);
}
