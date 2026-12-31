import { type RefObject, useId, useLayoutEffect, useState } from "react";

import { routeGraph } from "../../shared/layout/routing";
import { frames } from "../../shared/organize";
import type { Patch, Scene } from "../../shared/scene";
import type { Emit } from "../../shared/trace";
import type { Activity } from "../../shared/work";
import { AnnotationControls } from "../annotations/controls";
import { AnnotationLayer } from "../annotations/overlay";
import type { Ink } from "../annotations/use-annotations";
import { BrowserWindow } from "../browser/browser-window";
import { Tool } from "../components/tool";
import type { CanvasChannel } from "../live/channel";
import { guideOverlay, useGuide } from "../live/guide";
import { useFrames } from "../trace/use-frames";
import type { useWidgets } from "../widgets/use-widgets";
import { Widget } from "../widgets/widget";
import { type Camera, halfHeight, halfWidth } from "./geometry";
import { InsideBadge, Tile } from "./nodes/tile";
import { type Level, useCamera } from "./use-camera";
import { interactiveTarget, useGestures } from "./use-gestures";
import { Wire } from "./wire";

type Props = {
  workers: Activity[];
  showWork: () => void;
  emit?: Emit;
  commandId?: string;
  ink: Ink;
  channel?: CanvasChannel;
  widgets: ReturnType<typeof useWidgets>;
  fitRequest: number;
  covered: boolean;
  threadId: string;
  boardId: string;
  generation: number;
  opening?: number;
  visibleTab: boolean;
  highlight?: string[] | null;
  s: Scene;
  level: Level;
  navigate: (to: Level, explicit?: boolean) => void;
  onPlace: (view: Camera | null) => void;
  onViewReady: (ready: boolean) => void;
  svg: RefObject<SVGSVGElement | null>;
  play: boolean;
  selected?: string;
  select: (id?: string) => void;
  send: (p: Patch) => Promise<void>;
};

export function MapView({
  workers,
  showWork,
  emit,
  commandId,
  ink,
  channel,
  widgets,
  fitRequest,
  covered,
  threadId,
  boardId,
  generation,
  opening,
  visibleTab,
  highlight,
  s,
  level,
  navigate,
  onPlace,
  onViewReady,
  svg,
  play,
  selected,
  select,
  send,
}: Props) {
  const grid = useId(),
    glow = useId();
  const changed = new Set(highlight ?? []);
  const [transition] = useState(play ? level.direction : undefined);
  const counts = new Map<string, number>();
  for (const n of s.nodes)
    if (n.parent) counts.set(n.parent, (counts.get(n.parent) ?? 0) + 1);
  const visible = s.nodes.filter((n) => n.parent === level.id);

  const camera = useCamera({
    svg,
    level,
    navigate,
    onPlace,
    fitRequest,
    visible,
    counts,
    routes: ink.view.network.routes,

    roomForNotes: ink.visible.some((a) =>
      a.parts.some((p) => p.kind === "note" && p.target),
    ),
  });
  const { cam } = camera;
  useLayoutEffect(() => {
    onViewReady(camera.ready);
  }, [camera.ready, onViewReady]);
  const { nodes, byId, preview, groupDrag, handlers } = useGestures({
    svg,
    camera,
    // Keep the camera stable when a control hides part of the diagram.
    visible: visible.filter((n) => !n.hidden && !widgets.hidden.has(n.id)),
    rev: s.rev,
    selected,
    select,
    send,
  });
  const network =
    preview || groupDrag
      ? routeGraph(
          new Map(nodes.map((n) => [n.id, widgets.render(n)])),
          s.links
            .filter((l) => !l.hidden && !widgets.hidden.has(l.id))
            .map((l) => widgets.render(l)),
          ink.view.network,
          counts,
        )
      : ink.view.network;
  const guide = useGuide({
    ink,
    channel,
    boardId,
    generation,
    opening,
    scene: s,
    widgets,
    camera,
    level,
    navigate,
    selected,
    svg,
    play,
    covered,
  });

  const areas = frames(nodes);
  // A link or mark can be the only object changed in this step.
  const targets = workers.map((t) => {
    const ids = new Set(t.targets);
    for (const a of ink.saved)
      if (ids.has(a.id))
        for (const p of a.parts) {
          if (p.kind === "proposal") {
            ids.add(p.from);
            ids.add(p.to);
          } else if (p.target) ids.add(p.target);
        }
    for (const link of s.links)
      if (ids.has(link.id)) {
        ids.add(link.from);
        ids.add(link.to);
      }
    return { task: t, ids };
  });
  const activeNodes = new Set(targets.flatMap((t) => [...t.ids]));
  function activity(ids: string[], width: number, x: number, y: number) {
    const tasks = targets
      .filter((t) => ids.some((id) => t.ids.has(id)))
      .map((t) => t.task);
    if (!tasks.length) return null;
    const label = tasks
      .map((t) => [t.title, t.step].filter(Boolean).join(" · "))
      .join(" / ");
    const size = Math.min(300, width);
    const limit = Math.floor((size - 32) / 7.6);
    return (
      <g
        data-decoration=""
        data-worker={tasks[0].id}
        transform={"translate(" + x + " " + y + ")"}
        style={{ cursor: "pointer" }}
        tabIndex={0}
        role="button"
        aria-label={label}
        onClick={showWork}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") showWork();
        }}
      >
        <title>{label}</title>
        <rect
          width={size}
          height={24}
          rx={12}
          fill="#143a44"
          stroke="#39757e"
        />
        <circle cx={13} cy={12} r={4} fill="#64efbc" />
        <text x={25} y={16.5} fontSize={12.5} fill="#b7f5ea">
          {label.length > limit ? label.slice(0, limit - 1) + "…" : label}
        </text>
      </g>
    );
  }
  useFrames(visibleTab && !covered ? emit : undefined, svg, commandId, {
    rev: s.rev,
    action: guide.guide?.action ?? (ink.temporary.length ? "Drawing" : "Map"),
    target: [
      ...new Set([
        ...ink.temporary.map((d) => d.id),
        ...(guide.guide?.targets ?? []),
        ...(selected ? [selected] : []),
      ]),
    ].join(", "),
    level: level.id,
    selected,
    play,
    cam,
    size: camera.size,
    scenarios: ink.view.cases,
    styles: emit ? widgets.styles() : undefined,
    hidden: emit ? [...widgets.hidden] : undefined,
    drawings: ink.temporary,
    focus: ink.panel?.focus,
    guide: guide.guide && {
      action: guide.guide.action,
      step: guide.guide.step,
      paused: guide.guide.paused,
      targets: guide.guide.targets,
    },
  });
  const focus = selected ? byId.get(selected) : undefined;
  function routes(links: Scene["links"], items: typeof byId) {
    return links.map((l) => {
      const a = items.get(l.from),
        b = items.get(l.to);
      if (!a || !b || l.hidden || widgets.hidden.has(l.id)) return null;
      return (
        <g
          data-link={l.id}
          data-changes={changed.has(l.id) || undefined}
          data-private={
            a.kind === "browser" || b.kind === "browser" || undefined
          }
          data-bound-text={widgets.hasText(l.id) || undefined}
          key={l.id}
          opacity={
            guide.guide
              ? guide.opacity(l.id)
              : !selected ||
                  focus?.kind === "widget" ||
                  a.id === selected ||
                  b.id === selected
                ? 1
                : 0.18
          }
        >
          <Wire
            edge={network.routes.get(l.id)!}
            b={widgets.render(b)}
            link={widgets.render(l)}
            play={play}
          />
        </g>
      );
    });
  }
  // Screen-space annotations follow their targets immediately. Interpolating
  // only the underlying SVG path detaches them during history or remote edits.
  const anchored = ink.visible.some((a) =>
    a.parts.some((p) => p.kind === "proposal" || !!p.target),
  );
  const pitch = 28 * cam.k * Math.max(1, Math.ceil(0.5 / cam.k));
  return (
    <div
      className="flux-canvas"
      inert={covered}
      onWheelCapture={camera.cancelCamera}
      onPointerDownCapture={camera.cancelCamera}
    >
      <svg
        ref={svg}
        className="flux-map"
        data-level={level.id ?? ""}
        data-direction={transition}
        data-animate={play && !preview && !groupDrag && !anchored}
        aria-label="Interactive map"
        width="100%"
        height="100%"
        {...handlers}
        onPointerDownCapture={(e) => {
          if (
            ink.panel?.focus &&
            !(e.target as Element).closest("[data-drawing]")
          )
            ink.close();
        }}
        onPointerOverCapture={
          channel ? (event) => guide.pointer(event.target) : undefined
        }
        onPointerLeave={channel ? () => guide.pointer(null) : undefined}
        fontFamily="system-ui, sans-serif"
      >
        <defs>
          <pattern
            id={grid}

            width={pitch}
            height={pitch}
            patternUnits="userSpaceOnUse"
            x={cam.x}
            y={cam.y}
          >
            <circle r=".95" cx="1" cy="1" fill="#627f9d" opacity=".36" />
          </pattern>
          <radialGradient id={glow} cx="50%" cy="45%" r="66%">
            <stop stopColor="#122234" />
            <stop offset="1" stopColor="#090c13" />
          </radialGradient>
        </defs>
        <rect
          data-backdrop=""
          width="100%"
          height="100%"
          fill={"url(#" + glow + ")"}
        />
        <rect width="100%" height="100%" fill={"url(#" + grid + ")"} />
        <g
          className="flux-world"
          style={{
            transformOrigin: level.origin
              ? `${level.origin.x}px ${level.origin.y}px`
              : "center",
          }}
        >
          <g
            transform={
              "translate(" + cam.x + " " + cam.y + ") scale(" + cam.k + ")"
            }
          >
            {areas.map(({ name, x, y, width, height, items }) => {
              const badgeWidth = Math.min(300, width / 2);
              const badge = activity(
                items.map((n) => n.id),
                badgeWidth,
                x + width - badgeWidth - 12,
                y + 10,
              );
              const limit = Math.max(
                2,
                Math.floor((width - 48 - (badge ? badgeWidth : 0)) / 10),
              );
              return (
                <g key={name} data-area={name}>
                  <rect
                    x={x}
                    y={y}
                    width={width}
                    height={height}
                    rx={18}
                    fill="#65dbea"
                    fillOpacity=".035"
                    stroke="#68bdd2"
                    strokeOpacity=".53"
                    strokeWidth="1.5"
                    pointerEvents="none"
                  />
                  <g
                    transform={"translate(" + x + " " + y + ")"}
                    data-frame={name}
                    style={{ cursor: "grab" }}
                    tabIndex={0}
                    role="button"
                    aria-label={"Focus group " + name}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ")
                        camera.frame(items, play);
                    }}
                  >
                    <title>{name} · Drag to move, click to focus</title>
                    <rect fill="transparent" width={width} height={42} />
                    <path
                      d="M17 15v14m5-14v14"
                      stroke="#75dfdd"
                      strokeWidth={2}
                      strokeDasharray="2 4"
                    />
                    <text
                      x={34}
                      y={28}
                      fontSize={16}
                      fontWeight={600}
                      fill="#b9e8ef"
                    >
                      {name.length > limit
                        ? name.slice(0, limit - 1) + "…"
                        : name}
                    </text>
                  </g>
                  {badge}
                </g>
              );
            })}
            {nodes
              .filter((n) => !n.group && activeNodes.has(n.id))
              .map((n) => (
                <g key={n.id}>
                  {activity(
                    [n.id],
                    2 * halfWidth(n),
                    n.x - halfWidth(n),
                    n.y - halfHeight(n) - 29,
                  )}
                </g>
              ))}
            {routes(s.links, byId)}
            {nodes.map((n) => {
              const count = counts.get(n.id);
              return (
                <g
                  key={n.id}
                  data-node={n.id}
                  data-changes={changed.has(n.id) || undefined}
                  data-component={n.component}
                  opacity={guide.opacity(n.id)}
                  data-private={n.kind === "browser" || undefined}
                  data-bound-text={widgets.hasText(n.id) || undefined}
                  role={
                    n.kind === "browser" || n.kind === "widget"
                      ? "group"
                      : "button"
                  }
                  aria-label={n.title}
                  aria-pressed={
                    n.kind === "browser" || n.kind === "widget"
                      ? undefined
                      : selected === n.id
                  }
                  tabIndex={0}
                  transform={"translate(" + n.x + " " + n.y + ")"}
                  onClick={(e) => {
                    if (e.detail === 0) select(n.id);
                  }}
                  onDoubleClick={(e) => {
                    if (!(e.target as Element).closest(interactiveTarget))
                      camera.enter(n);
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      if (e.key === "Enter" && counts.has(n.id))
                        camera.enter(n);
                      else select(n.id);
                    }
                  }}
                >
                  <rect
                    data-decoration=""
                    x={-halfWidth(n)}
                    y={-halfHeight(n)}
                    width={2 * halfWidth(n)}
                    height={2 * halfHeight(n)}
                    fill="none"
                    pointerEvents="none"
                  />
                  {n.kind === "widget" ? (
                    <Widget
                      node={n}
                      active={selected === n.id}
                      values={widgets.values(n)}
                      update={(change) => widgets.update(n, change)}
                    />
                  ) : (
                    <Tile
                      item={widgets.render(n)}
                      active={
                        selected === n.id ||
                        (!!n.component && n.component === focus?.component)
                      }
                      play={play}
                    />
                  )}
                  {n.kind === "browser" && visibleTab && (
                    <BrowserWindow
                      key={n.url}
                      node={n}
                      threadId={threadId}
                      boardId={boardId}
                      active={selected === n.id}
                      resize={preview?.id === n.id && "width" in preview}
                      focus={() => camera.focus(n)}
                      close={
                        counts.has(n.id)
                          ? undefined
                          : () => void send({ rev: s.rev, drop: [n.id] })
                      }
                    />
                  )}
                  {!!count && <InsideBadge item={n} count={count} />}
                </g>
              );
            })}
            {guideOverlay(guide, byId, s, network.routes, cam.k, play)}
          </g>
        </g>
        <AnnotationLayer
          play={play}
          ink={ink}
          cam={cam}
          size={camera.size}
          routes={network.routes}
          nodes={byId}
          highlight={changed}
          point={
            guide.guide?.action === "point" && guide.active
              ? guide.guide.targets[0]
              : undefined
          }
        />
      </svg>
      <AnnotationControls ink={ink} />
      {guide.display}
      <div className="flux-zoom">
        <Tool
          icon="Minus"
          title="Zoom out"
          action={() => camera.step(0.8, focus)}
        />
        <span>{Math.round(cam.k * 100)}%</span>
        <Tool
          icon="Plus"
          title="Zoom in"
          action={() => camera.step(1.25, focus)}
        />
        <Tool icon="Scan" title="Fit all" action={camera.fitAll} />
      </div>
    </div>
  );
}
