import { useRpc } from "@get-bb/plugin-sdk/app";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import { type Part, presets } from "../../shared/annotations";
import type { Command } from "../../shared/conversation";
import { planEdit } from "../../shared/edit";
import { diagramLayout } from "../../shared/layout/drawings";
import { layoutPlan, needsPlacement } from "../../shared/layout/plan";
import { reviewEdit, reviewLayout } from "../../shared/layout/review";
import type { Routes } from "../../shared/layout/routing";
import type { Item, Scene } from "../../shared/scene";
import { type MapData, mapView } from "../../shared/view";
import { reviewDrawing } from "../annotations/review";
import type { Ink } from "../annotations/use-annotations";
import { halfHeight, halfWidth } from "../canvas/geometry";
import { renderFrame } from "../canvas/snapshot";
import type { Level, useCamera } from "../canvas/use-camera";
import { Tool } from "../components/tool";
import type { useWidgets } from "../widgets/use-widgets";
import type { CanvasChannel } from "./channel";
import { reviewRendered } from "./review";

function artGeometry(part: Extract<Part, { kind: "vector" | "diagram" }>) {
  const { width, height } = part.kind === "vector" ? part : diagramLayout(part);
  const { x, y, scale = 1, side } = part;
  return { x, y, scale, side, width: width * scale, height: height * scale };
}

type Presentation = {
  owner: CanvasChannel;
  key: string;
  action: Command["action"];
  targets: string[];
  step: number;
  paused: boolean;
  slow: boolean;
};

export function validate(
  data: MapData,
  { action, targets }: Pick<Command, "action" | "targets">,
  drawings: ReadonlySet<string> = new Set(),
) {
  const edges = targets.map((id) => data.links.get(id));
  const allNodes = targets.every((id) => data.nodes.has(id));
  const drawing =
    action === "point" &&
    targets.length === 1 &&
    drawings.has(targets[0] ?? "");
  if (
    !targets.length ||
    (!drawing && targets.some((id, i) => !data.nodes.has(id) && !edges[i]))
  )
    throw Error("Use visible IDs from this level.");
  if (
    action === "trace" &&
    edges.some((link, i) => !link || (i > 0 && link.from !== edges[i - 1]?.to))
  )
    throw Error(
      "Expected a continuous path of directed link IDs in the active scenario.",
    );
  if (
    action === "compare" &&
    (targets.length !== 2 || targets[0] === targets[1] || !allNodes)
  )
    throw Error("Choose two distinct nodes.");
  if (action === "point" && (targets.length !== 1 || (!allNodes && !drawing)))
    throw Error("Point to one node or visible saved drawing.");
  return new Set(
    targets.flatMap((id, i) => {
      const link = edges[i];
      return link ? [id, link.from, link.to] : [id];
    }),
  );
}

type Options = {
  ink: Ink;
  channel?: CanvasChannel;
  boardId: string;
  generation: number;
  opening?: number;
  scene: Scene;
  widgets: ReturnType<typeof useWidgets>;
  camera: ReturnType<typeof useCamera>;
  level: Level;
  navigate: (to: Level, explicit?: boolean) => void;
  selected?: string;
  svg: RefObject<SVGSVGElement | null>;
  play: boolean;
  covered: boolean;
};

export function useGuide({
  ink,
  channel,
  boardId,
  generation,
  opening,
  scene,
  widgets,
  camera,
  level,
  navigate,
  selected,
  svg,
  play,
  covered,
}: Options) {
  const [last, show] = useState<Presentation>();
  const frames = useRef<number | null>(null);
  const rpc = useRpc<typeof rpcContract>();
  const latest = useRef(ink.view);
  useLayoutEffect(() => {
    latest.current = ink.view;
  }, [ink.view]);
  const data = channel && !covered && camera.ready ? ink.view : undefined;
  const stored =
    last && last.owner === channel && last.key === data?.key ? last : undefined;
  const drawings = new Set(ink.visible.map((a) => a.id));
  let active: Set<string> | undefined;
  let invalid = false;
  if (stored && data) {
    try {
      active = validate(data, stored, drawings);
    } catch {
      // A removed temporary drawing or changed level must not break rendering.
      invalid = true;
    }
  }
  const guide = invalid ? undefined : stored;
  if (last && !guide) show(undefined);
  const trace = guide?.action === "trace";
  const dim =
    trace || guide?.action === "spotlight" || guide?.action === "compare";
  const current = trace
    ? data?.links.get(guide.targets[guide.step])
    : undefined;
  const stepCount = guide?.targets.length ?? 0;

  function control(action: Command["action"]) {
    if (action === "clear") {
      show(undefined);
      return;
    }
    if (!guide || !trace) throw Error("No route in progress.");
    frames.current = 0;
    const final = stepCount - 1;
    const step =
      action === "previous"
        ? Math.max(0, guide.step - 1)
        : action === "next"
          ? Math.min(final, guide.step + 1)
          : action === "replay"
            ? 0
            : guide.step;
    show({
      ...guide,
      step,
      paused: action === "pause" || action === "next" || action === "previous",
      slow: guide.slow || action === "slower",
    });
  }

  useLayoutEffect(() => {
    if (!channel) return;
    const { cancelCamera } = camera;
    if (!data) {
      channel.bind({
        key: boardId + ":unavailable",
        context: {
          available: false,
          boardId,
          failed: false,
          generation,
          ...(opening === undefined ? {} : { opening }),
        },
        details: () => ({}),
        cancelCamera,
        pause: () => {},
        progress: () => {},
        run: () => {
          throw Error("Map unavailable.");
        },
      });
      return;
    }
    const { nodes, links, children, path, cases } = data;
    const selection = selected && nodes.has(selected) ? selected : undefined;
    channel.bind({
      key: boardId + ":" + data.key,
      title: (id) =>
        nodes.get(id)?.title ?? ink.visible.find((a) => a.id === id)?.title,
      context: {
        boardId,
        generation,
        ...(opening === undefined ? {} : { opening }),
        selected: selection ?? null,
        selectedDrawing: ink.panel?.focus ?? null,
        level: level.id ?? null,
        shown: guide
          ? { action: guide.action, current: current?.id, paused: guide.paused }
          : null,
        scenarios: cases.map(({ id, active, ambiguous }) => ({
          id,
          active,
          ambiguous,
        })),
        sceneRevision: scene.rev,
        levelTitle: path.at(-1),
        selectedTitle: selection ? nodes.get(selection)?.title : undefined,
      },
      details: () => ({
        ...data.describe(selection),
        viewport: {
          center: [
            (camera.size.width / 2 - camera.cam.x) / camera.cam.k,
            (camera.size.height / 2 - camera.cam.y) / camera.cam.k,
          ].map(Math.round),
          width: Math.round(camera.size.width / camera.cam.k),
          height: Math.round(camera.size.height / camera.cam.k),
        },
        drawings: ink.visible.map((a) => ({
          id: a.id,
          title: a.title,
          saved: ink.saved.includes(a),
          selected: ink.panel?.focus === a.id || undefined,
          parts: a.parts.map((p) =>
            p.kind === "diagram" || p.kind === "vector" || p.kind === "note"
              ? {
                  kind: p.kind,
                  ...(p.kind !== "note" ? artGeometry(p) : {}),
                  title: p.title,
                  mode: p.kind === "note" ? undefined : p.mode,
                  target: p.target,
                  color: p.color,
                }
              : p,
          ),
        })),
        shown: guide
          ? {
              action: guide.action,
              targets: guide.targets,
              current: current?.id,
              paused: guide.paused,
            }
          : null,
        inFrame: data.inFrame(camera.cam, camera.size),
      }),
      cancelCamera,
      pause: () => {
        if (trace) control("pause");
      },
      progress(audible) {
        if (!trace || guide.paused || guide.step >= stepCount - 1) return;
        // Start on audible playback, then follow the 20 ms audio clock
        // through pauses and short replies until the route ends or is stopped.
        if (frames.current === null) {
          if (!audible) return;
          frames.current = 0;
        }
        if (++frames.current >= (guide.slow ? 90 : 48)) {
          frames.current = 0;
          show({ ...guide, step: guide.step + 1 });
        }
      },
      place(edit) {
        if (!needsPlacement(edit)) return;
        const plan = layoutPlan(data, edit);
        if (plan.nodes.some((n) => !n.at || "relativeTo" in n.at))
          return rpc.call("layout", plan);
      },
      run(command, positions, commandId) {
        const map = () => {
          if (!svg.current) throw Error("Map unavailable.");
          return svg.current;
        };
        const image = () => renderFrame(map(), true);
        if (command.action === "graph" || command.action === "marks") {
          const patch =
            command.action === "graph"
              ? planEdit(scene, data, level.id, command.edit, positions).patch
              : undefined;
          const marks =
            command.action === "graph"
              ? (command.marks ?? [])
              : [command.edit, ...(command.more ?? [])];
          return ink
            .commit(marks, camera, patch, undefined, commandId)
            .then(({ groups, prior }) => {
              show(undefined);
              if (
                !patch &&
                marks.some(
                  (m) => m.action === "clear" || m.action === "remove",
                ) &&
                marks.every(
                  (m) =>
                    m.action === "clear" ||
                    m.groups.every((id) =>
                      ink.temporary.some((a) => a.id === id),
                    ),
                )
              )
                channel.invalidate();
              return {
                commit: true,
                navigate: true,
                layout: patch
                  ? () =>
                      reviewEdit(
                        data.level,
                        "current",
                        () =>
                          prior
                            ? mapView(
                                prior,
                                level.id,
                                widgets.forScene(prior.nodes),
                              )
                            : data,
                        () => latest.current,
                      )
                  : undefined,
                review: () => [
                  ...(patch ? reviewRendered(map(), patch) : []),
                  ...groups.flatMap((g) => reviewDrawing(map(), g)),
                ],
                image,
              };
            });
        }
        const { action, targets, option } = command;
        const id = targets[0],
          node = nodes.get(id);
        const single = targets.length === 1;
        switch (action) {
          case "inspect": {
            const drawing = ink.visible.find((a) => a.id === id);
            if (single && drawing) return { info: { drawing } };
            if (!targets.length) return {};
            if (!single || !(node || links.has(id)))
              throw Error("Inspect one visible target.");
            return { info: { details: data.inspect(id) } };
          }
          case "review": {
            if (targets.length && (!single || !node || !children.has(id)))
              throw Error("Choose one visible child level or use [] here.");
            const view = single ? mapView(scene, id, widgets) : data;
            return {
              info: {
                layout: reviewLayout(scene, view, {
                  widgets,
                  viewport: camera.usable,
                  subtree: option === "subtree",
                }),
              },
            };
          }
          case "snapshot":
            return { image };
          case "inside":
          case "enter":
            if (!single || !node || !children.has(id))
              throw Error("No accessible child level.");
            if (action === "inside")
              return { info: mapView(scene, id, widgets).describe() };
            camera.enter(node, undefined, false);
            return { commit: true, navigate: true };
          case "back":
            if (!level.back) throw Error("At top level.");
            navigate(level.back, false);
            return { commit: true, navigate: true };
          case "fit":
            cancelCamera();
            camera.fitAll(false);
            return { commit: true };
          case "choose": {
            const matches =
              node?.kind === "widget"
                ? presets(node).filter((c) => c.label === option)
                : [];
            if (!single || node?.kind !== "widget" || matches.length !== 1)
              throw Error("Expected one exact scenario option.");
            widgets.update(node, matches[0].set);
            show(undefined);
            return { commit: true, navigate: true };
          }
          case "focus":
          case "point":
          case "spotlight":
          case "compare":
          case "trace":
          case "highlight": {
            const ids = validate(data, command, drawings);
            const group = [...nodes.values()].filter((n) => ids.has(n.id));
            const inFrame = data.inFrame(camera.cam, camera.size);
            if (
              action === "focus" ||
              action === "compare" ||
              group.some((n) => !inFrame.includes(n.id))
            )
              camera.frame(group, play, false);
            frames.current = null;
            show({
              owner: channel,
              key: data.key,
              action,
              targets,
              step: 0,
              paused: false,
              slow: false,
            });
            break;
          }
          default:
            if (action === "clear" && !guide) return {};
            control(action);
        }
        return { commit: true };
      },
    });
  });
  const opacity = (id: string) => (dim && !active?.has(id) ? 0.2 : 1);
  const pointer = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return channel?.point();
    const id =
      target.closest("[data-drawing]")?.getAttribute("data-drawing") ??
      target.closest("[data-node]")?.getAttribute("data-node") ??
      target.closest("[data-link]")?.getAttribute("data-link");
    const part = target.closest("[data-mark]")?.getAttribute("data-part");
    if (
      id &&
      (data?.nodes.has(id) ||
        data?.links.has(id) ||
        ink.visible.some((a) => a.id === id))
    )
      channel?.point(id, part == null ? undefined : Number(part));
    else channel?.point();
  };
  const display = data && channel && (
    <div className="flux-guide" role="group" aria-label="Shared map">
      <span className="flux-guide-status" title={data.path.join(" / ")}>
        {channel.images ? "Map + snapshots" : "Map"} · {data.path.at(-1)}
        {data.cases.map((c) => (c.active ? " / " + c.active : ""))}
      </span>
      {trace && current && (
        <>
          <Tool
            icon="Back"
            title="Previous step"
            disabled={guide.step === 0}
            action={() => {
              channel.invalidate();
              control("previous");
            }}
          />
          <span className="flux-guide-count">
            {guide.step + 1} / {stepCount}
          </span>
          <Tool
            icon="Forward"
            title="Next step"
            disabled={guide.step === stepCount - 1}
            action={() => {
              channel.invalidate();
              control("next");
            }}
          />
        </>
      )}
      {guide && (
        <Tool
          icon="X"
          title="Clear highlights"
          action={() => {
            channel.invalidate();
            control("clear");
          }}
        />
      )}
    </div>
  );
  return { opacity, display, pointer, guide, active, current };
}

export function guideOverlay(
  { guide, active, current }: ReturnType<typeof useGuide>,
  nodes: Map<string, Item>,
  scene: Scene,
  routes: Routes,
  scale: number,
  play: boolean,
) {
  if (!guide || !active) return null;
  const ink = "#75ffdc";
  const accent = "#d4abff";
  const unit = 1 / scale;
  return (
    <g
      className="flux-guide-overlay"
      data-action={guide.action}
      data-current={current?.id}
      data-paused={guide.paused}
      pointerEvents="none"
      fill="none"
    >
      {scene.links
        .filter((l) => active.has(l.id))
        .map((l) => {
          const a = nodes.get(l.from),
            b = nodes.get(l.to);
          if (!a || !b) return null;
          const { path } = routes.get(l.id)!;
          const live = !current || current.id === l.id;
          return (
            <g
              key={l.id}
              opacity={live ? 1 : 0.45}
              stroke={ink}
              strokeLinecap="round"
            >
              <path d={path} strokeWidth={10 * unit} opacity=".16" />
              <path d={path} strokeWidth={2.2 * unit} />
              {live && play && (
                <path
                  className="flux-guide-flow"
                  d={path}
                  stroke="#fff"
                  strokeWidth={4}
                  style={{
                    animationPlayState: guide.paused ? "paused" : "running",
                    animationDuration: guide.slow ? "1.6s" : ".8s",
                  }}
                />
              )}
            </g>
          );
        })}
      {[...nodes.values()]
        .filter((n) => active.has(n.id))
        .map((n) => {
          const w = halfWidth(n) + 5 * unit,
            h = halfHeight(n) + 5 * unit;
          const live = !current || n.id === current.to || n.id === current.from;
          const color =
            guide.action === "compare" && guide.targets[1] === n.id
              ? accent
              : ink;
          return (
            <g
              key={n.id}
              data-ring={n.id}
              transform={"translate(" + n.x + " " + n.y + ")"}
              opacity={live ? 1 : 0.34}
            >
              <rect
                x={-w}
                y={-h}
                width={2 * w}
                height={2 * h}
                rx={16 * unit}
                stroke={color}
                strokeWidth={8 * unit}
                opacity=".13"
              />
              <rect
                x={-w}
                y={-h}
                width={2 * w}
                height={2 * h}
                rx={16 * unit}
                stroke={color}
                strokeWidth={2 * unit}
              />
              {(guide.action === "point" || current?.to === n.id) && (
                <g
                  transform={
                    "translate(" + w + " " + -h + ") scale(" + unit + ")"
                  }
                >
                  <circle r="15" fill={color} opacity=".17" />
                  <path
                    d="M-5 5 L2 -15 5 -5 15 -2 Z"
                    stroke="#092433"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    fill={color}
                  />
                </g>
              )}
            </g>
          );
        })}
    </g>
  );
}
