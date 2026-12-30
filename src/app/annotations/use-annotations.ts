import { useState } from "react";

import {
  type Annotation,
  annotationError,
  describesCase,
  type DrawingCommand,
  type Part,
  scenarioDefinition,
} from "../../shared/annotations";
import { planDrawings } from "../../shared/drawings";
import { positionArt, type Viewport } from "../../shared/layout/drawings";
import { apply, type Patch, type Scene } from "../../shared/scene";
import type { Emit } from "../../shared/trace";
import type { MapData } from "../../shared/view";
import type { Point } from "../canvas/geometry";
import type { CanvasChannel } from "../live/channel";
import type { useScene } from "../use-scene";
// A legal SVG path can consist of a move alone. Check new commands in the
// browser that will animate them, without invalidating older saved scenes.
function checkMotion(parts: Part[]) {
  function check(d: string, field: string) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    if (!(path.getTotalLength() > 0))
      throw Error(
        `${field} has no travel distance. Use a complete route like M-60 0 Q0 -40 60 0. For a circular orbit use rotate [0,360] on an offset shape.`,
      );
  }
  parts.forEach((part, i) => {
    if (part.kind !== "vector") return;
    part.layers.forEach((layer, j) => {
      const base = `parts.${i}.layers.${j}`;
      layer.shapes.forEach((shape, k) => {
        if (shape.type === "flow") check(shape.d, `${base}.shapes.${k}.d`);
      });
      layer.animations?.forEach((motion, k) => {
        if (motion.type === "follow")
          check(motion.path, `${base}.animations.${k}.path`);
      });
    });
  });
}

export function useAnnotations(
  scene: Scene,
  level: string,
  view: MapData,
  channel: CanvasChannel | undefined,
  send: ReturnType<typeof useScene>["send"],
  emit?: Emit,
) {
  const [ink, store] = useState<{
    owner?: CanvasChannel;
    scope: string;
    items: Annotation[];
  }>();
  const [open, show] = useState<{ scope: string; focus: string }>();
  const cases = view.cases.flatMap((c) =>
    c.active ? [{ widget: c.id, label: c.active }] : [],
  );
  const scope = JSON.stringify([
    level,
    view.cases.map((c) => {
      const w = view.nodes.get(c.id);
      return [c.id, c.active, w?.kind === "widget" && scenarioDefinition(w)];
    }),
  ]);
  const active =
    ink && ink.owner === channel && ink.scope === scope ? ink : undefined;
  if (ink && !active) store(undefined);
  const temporary =
    active?.items.filter(
      (a) => !scene.annotations?.some((b) => b.id === a.id),
    ) ?? [];
  const panel = open?.scope === scope ? open : undefined;
  if (open && !panel) show(undefined);
  const problem = (a: Annotation) =>
    view.cases.some((c) => c.ambiguous)
      ? "Choose an unambiguous scenario."
      : annotationError(a, view.nodes, view.links);
  const saved = (scene.annotations ?? []).filter(
    (a) => describesCase(a, level, cases) && !problem(a),
  );

  const visible = [...saved, ...temporary.filter((a) => !problem(a))];
  const manual = () => channel?.invalidate();
  function replace(items: Annotation[]) {
    store({ owner: channel, scope, items });
    show(undefined);
  }
  async function commit(
    commands: DrawingCommand[],
    viewport?: Viewport,
    graph?: Patch,
    material?: { id: string; body: string },
    commandId?: string,
  ) {
    if (view.cases.some((c) => c.ambiguous))
      throw Error("Choose an unambiguous scenario.");
    const result = planDrawings(commands, {
      view,
      saved,
      temporary,
      level,
      cases,
      material,
      canQuote: (source, quote) => !!channel?.canQuote(source, quote),
      position(a, others) {
        checkMotion(a.parts);
        if (viewport) positionArt(a, others, view, viewport);
      },
    });
    const patch =
      graph || result.patch
        ? {
            rev: scene.rev,
            ...graph,
            ...result.patch,
            addAnnotations: [
              ...(graph?.addAnnotations ?? []),
              ...(result.patch?.addAnnotations ?? []),
            ],
            removeAnnotations: [
              ...new Set([
                ...(graph?.removeAnnotations ?? []),
                ...(result.patch?.removeAnnotations ?? []),
              ]),
            ],
          }
        : undefined;
    let prior: Scene | undefined;
    if (patch) {
      apply(scene, patch);
      const saved = await send(
        patch,
        material ? "user" : "voice",
        undefined,
        commandId,
      );
      if (!saved) throw Error("Map edit failed. Inspect the current map.");
      prior = saved.prior;
    }
    if (commands.length) replace(result.temporary);
    return { groups: result.groups, prior };
  }
  function move(a: Annotation, index: number, offset: Point, scale: number) {
    manual();
    emit?.("drawing", { target: a.id, action: "move", index, offset, scale });
    const part = a.parts[index];
    const changed =
      part.kind === "vector" || part.kind === "diagram"
        ? {
            ...a,
            parts: a.parts.map((p, i) =>
              i === index ? { ...part, ...offset, scale } : p,
            ),
          }
        : {
            ...a,
            offsets: [
              ...(a.offsets ?? []).filter((o) => o.index !== index),
              { index, ...offset },
            ],
          };
    if (saved.includes(a))
      void send({
        rev: scene.rev,
        removeAnnotations: [a.id],
        addAnnotations: [changed],
      });
    else replace(temporary.map((t) => (t === a ? changed : t)));
  }
  return {
    view,
    visible,
    saved,
    temporary,
    panel,
    manual,
    move,
    commit,
    run: (
      command: DrawingCommand,
      viewport?: Viewport,
      material?: { id: string; body: string },
    ) => commit([command], viewport, undefined, material),
    select(focus: string) {
      manual();
      show({ scope, focus });
    },
    close() {
      manual();
      show(undefined);
    },
    async pin(a: Annotation) {
      manual();
      if (await send({ rev: scene.rev, addAnnotations: [a] }))
        replace(temporary.filter((t) => t !== a));
    },
    remove(id?: string) {
      manual();
      if (id && saved.some((a) => a.id === id)) {
        void send({ rev: scene.rev, removeAnnotations: [id] });
        show(undefined);
      } else replace(id ? temporary.filter((t) => t.id !== id) : []);
    },
  };
}
export type Ink = ReturnType<typeof useAnnotations>;
