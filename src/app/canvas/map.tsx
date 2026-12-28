import { type RefObject, useId, useState } from "react";

import type { Patch, Scene } from "../../shared/scene";
import type { Emit } from "../../shared/trace";
import { AnnotationControls } from "../annotations/controls";
import { AnnotationLayer } from "../annotations/overlay";
import type { Ink } from "../annotations/use-annotations";
import { BrowserWindow } from "../browser/browser-window";
import { Tool } from "../components/tool";
import type { CanvasChannel } from "../live/channel";
import { DraftControls } from "../live/draft-controls";
import { guideOverlay, useGuide } from "../live/guide";
import { useFrames } from "../trace/use-frames";
import type { useWidgets } from "../widgets/use-widgets";
import { Widget } from "../widgets/widget";
import { halfHeight, halfWidth } from "./geometry";
import { InsideBadge, Tile } from "./nodes/tile";
import { type Level, useCamera } from "./use-camera";
import { interactiveTarget, useGestures } from "./use-gestures";
import { Wire } from "./wire";

type Props = {
  emit?: Emit;
  commandId?: string;
  ink: Ink;
  channel?: CanvasChannel;
  widgets: ReturnType<typeof useWidgets>;
  fitRequest: number;
  covered: boolean;
  threadId: string;
  visibleTab: boolean;
  s: Scene;
  level: Level;
  navigate: (to: Level) => void;
  svg: RefObject<SVGSVGElement | null>;
  play: boolean;
  selected?: string;
  select: (id?: string) => void;
  send: (p: Patch) => Promise<void>;
};

export function MapView({
  emit,
  commandId,
  ink,
  channel,
  widgets,
  fitRequest,
  covered,
  threadId,
  visibleTab,
  s,
  level,
  navigate,
  svg,
  play,
  selected,
  select,
  send,
}: Props) {
  const grid = useId(),
    glow = useId();
  const [transition] = useState(play ? level.direction : undefined);
  const counts = new Map<string, number>();
  for (const n of s.nodes)
    if (n.parent) counts.set(n.parent, (counts.get(n.parent) ?? 0) + 1);
  const visible = s.nodes.filter((n) => n.parent === level.id);

  const camera = useCamera({
    svg,
    level,
    navigate,
    fitRequest,
    visible,
    counts,
    roomForNotes: ink.visible.some((a) =>
      a.parts.some((p) => p.kind === "note" && p.target),
    ),
  });
  const { cam } = camera;
  const { nodes, byId, preview, handlers } = useGestures({
    svg,
    camera,
    // Keep the camera stable when a control hides part of the diagram.
    visible: visible.filter((n) => !widgets.hidden.has(n.id)),
    rev: s.rev,
    selected,
    select,
    send,
  });
  const guide = useGuide({
    ink,
    channel,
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
  const draft = ink.draft;
  useFrames(visibleTab && !covered ? emit : undefined, svg, commandId, {
    rev: draft.base.rev,
    action: draft.stale
      ? "Stale draft"
      : draft.patch
        ? "Map draft"
        : (guide.guide?.action ?? (ink.drafts.length ? "Drawing" : "Map")),
    target: [
      ...new Set([
        ...draft.changed,
        ...(draft.patch?.drop ?? []),
        ...ink.drafts.map((d) => d.id),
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
    patch: draft.patch,
    stale: draft.stale,
    drawings: ink.drafts,
    focus: ink.panel?.focus,
    guide: guide.guide && {
      action: guide.guide.action,
      step: guide.guide.step,
      paused: guide.guide.paused,
      targets: guide.guide.targets,
    },
  });
  const focus = selected ? byId.get(selected) : undefined;
  function routes(
    links: Scene["links"],
    items: typeof byId,
    original: boolean,
  ) {
    return links.map((l) => {
      const a = items.get(l.from),
        b = items.get(l.to);
      if (!a || !b || widgets.hidden.has(l.id)) return null;
      return (
        <g
          data-link={original ? undefined : l.id}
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
            a={a}
            b={widgets.render(b)}
            link={widgets.render(l)}
            play={play && !original}
          />
        </g>
      );
    });
  }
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
        data-animate={play && !preview}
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
            {/* Preserve the original paint order at crossings for regular BB
                captures. Only an opted-in voice capture sees draft routes. */}
            {draft.patch && (
              <g data-original="" display="none">
                {routes(
                  draft.base.links,
                  new Map(
                    draft.base.nodes
                      .filter(
                        (n) =>
                          n.parent === level.id && !widgets.hidden.has(n.id),
                      )
                      .map((n) => [n.id, n]),
                  ),
                  true,
                )}
              </g>
            )}
            <g data-draft={draft.patch ? true : undefined}>
              {routes(s.links, byId, false)}
            </g>
            {nodes.map((n) => (
              <g
                key={n.id}
                data-node={n.id}
                data-draft={
                  (draft.changed.has(n.id) && !draft.source.nodes.has(n.id)) ||
                  undefined
                }
                data-original-position={
                  draft.changed.has(n.id) && draft.source.nodes.has(n.id)
                    ? "translate(" +
                      draft.source.nodes.get(n.id)!.x +
                      " " +
                      draft.source.nodes.get(n.id)!.y +
                      ")"
                    : undefined
                }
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
                    if (e.key === "Enter" && counts.has(n.id)) camera.enter(n);
                    else select(n.id);
                  }
                }}
              >
                {draft.changed.has(n.id) && (
                  <rect
                    data-decoration=""
                    x={-halfWidth(n)}
                    y={-halfHeight(n)}
                    width={2 * halfWidth(n)}
                    height={2 * halfHeight(n)}
                    fill="none"
                    stroke="#88efdd"
                    strokeDasharray="5 6"
                    strokeOpacity=".65"
                    rx={14}
                    pointerEvents="none"
                  />
                )}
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
                    active={selected === n.id}
                    play={play}
                  />
                )}
                {n.kind === "browser" && visibleTab && (
                  <BrowserWindow
                    key={n.url}
                    node={n}
                    threadId={threadId}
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
                {counts.has(n.id) && (
                  <InsideBadge item={n} count={counts.get(n.id)!} />
                )}
              </g>
            ))}
            {guideOverlay(guide, byId, s, cam.k, play)}
          </g>
        </g>
        <AnnotationLayer
          play={play}
          ink={ink}
          cam={cam}
          size={camera.size}
          nodes={byId}
        />
      </svg>
      {draft.present ? (
        <DraftControls draft={draft} />
      ) : (
        <AnnotationControls ink={ink} />
      )}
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
