import { experimental_useTabVisible, useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { rpcContract } from "../server";
import type { HistoryStep } from "../server/history";
import { planEdit } from "../shared/edit";
import { demo } from "../shared/examples/demo";
import { layoutPlan } from "../shared/layout/plan";
import { builtins, type Template } from "../shared/library/catalog";
import { instantiate } from "../shared/library/instantiate";
import { empty, type Item } from "../shared/scene";
import { mapView } from "../shared/view";
import { useAnnotations } from "./annotations/use-annotations";
import { MapView } from "./canvas/map";
import type { Level } from "./canvas/use-camera";
import { Tool } from "./components/tool";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { NodeGallery } from "./gallery";
import { ConversationDock } from "./live/dock";
import { useConversation } from "./live/use-conversation";
import { Sessions } from "./trace/sessions";
import { useTrace } from "./trace/use-trace";
import { useScene } from "./use-scene";
import { useSpeech } from "./use-speech";
import { useVoice, VoiceControls } from "./voice/voice";
import { useWidgets } from "./widgets/use-widgets";
import { useWork } from "./work";

function Board({ threadId }: { threadId: string }) {
  const isMac = navigator.platform.startsWith("Mac");
  const visible = experimental_useTabVisible();
  const [error, setError] = useState("");
  const [selected, select] = useState<string>();
  const [level, setLevel] = useState<Level>({});
  const [sample, choose] = useState<Template>();
  const [fitRequest, fitAll] = useState(0);
  const [play, setPlay] = useState(
    () => !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const svg = useRef<SVGSVGElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const report = useCallback(
    (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    [],
  );
  const trace = useTrace(threadId, report);
  const call = useConversation(visible, threadId, trace);
  const speech = useSpeech(report, trace.emit);
  const voice = useVoice(threadId, visible, report, trace.emit);
  const { scene, connected, send } = useScene({
    threadId,
    visible,
    svg,
    emit: trace.emit,
    onSay(text) {
      voice.notify({ title: "Agent", detail: text });
      if (!voice.listening && !call.active) speech.announce?.(text);
    },
    report,
  });
  const widgets = useWidgets(scene?.nodes ?? [], trace.emit);

  const rpc = useRpc<typeof rpcContract>();
  const base = scene ?? empty;
  const view = useMemo(
    () => mapView(base, level.id, widgets),
    [base, level.id, widgets],
  );
  const ink = useAnnotations(
    base,
    level.id ?? "",
    view,
    call.canvas,
    send,
    trace.emit,
  );
  function step(direction: HistoryStep["direction"]) {
    host.current?.focus({ preventScroll: true });
    void send(direction);
  }
  const parent = scene?.nodes.find((n) => n.id === level.id);
  const children = base.nodes.filter((n) => n.parent === level.id);
  const tables =
    children.length > 0 && children.every((n) => n.kind === "table");
  const active = base.nodes.find(
    (n) => n.id === selected && !n.hidden && n.parent === level.id,
  );
  const work = useWork({
    rev: base.rev,
    scene: base,
    level: level.id,
    send,
    revert: (rev) => send("undo", "user", rev),
    board: threadId,
    visible,
    channel: call.canvas,
    focus: active?.id,
    nodes: children.map((n) => n.id),
    select,
    ink,
  });
  async function insert() {
    if (!scene || !sample) return;
    const edit = instantiate(sample, "item_" + crypto.randomUUID());
    const positions = await rpc.call("layout", layoutPlan(view, edit));
    const { patch } = planEdit(scene, view, level.id, edit, positions);
    if (!(await send(patch))) return;
    select(edit.nodes![0].id);
    fitAll((i) => i + 1);
    choose(undefined);
    host.current?.focus({ preventScroll: true });
  }
  async function update(item: Item) {
    if (!scene || !active || item.id !== active.id) return;
    const next = {
      ...item,
      x: active.x,
      y: active.y,
      ...(active.group ? { group: active.group } : {}),
      ...(active.component ? { component: active.component } : {}),
      ...(active.parent ? { parent: active.parent } : {}),
      ...(active.inside ? { inside: active.inside } : {}),
    };
    if (await send({ rev: scene.rev, nodes: [next] })) choose(undefined);
  }
  function navigate(to: Level) {
    trace.emit?.("navigate", { target: to.id ?? "root", from: level.id });
    select(undefined);
    setLevel({
      ...to,
      direction: to === level.back ? "out" : "in",
      changedAt: performance.now(),
    });
  }
  // An agent may delete the open branch or move it under a different parent.
  if (
    level.id &&
    scene &&
    (!parent || parent.parent !== level.back?.id || !children.length)
  ) {
    setLevel(level.back ?? {});
  }
  function dictate() {
    if (speech.enabled) window.speechSynthesis.cancel();
    const subject = active ?? parent;
    const target = sample
      ? `The selected Flux template is ${sample.title} (${sample.id}).`
      : subject
        ? `The target node ID is ${subject.id}.`
        : "The user is at the top level of the map.";
    void voice.start(
      sample?.title ?? subject?.title ?? "Flux",
      `Dictation from the current Flux canvas. Use the Flux skill. ${target} Include a short English summary in the scene's say field for local speech unless the user requested no writes.`,
      sample
        ? () => choose((current) => (current === sample ? undefined : current))
        : undefined,
    );
  }
  return (
    <div
      ref={host}
      className="flux-root"
      role="region"
      aria-label="Flux"
      tabIndex={-1}
      onKeyDownCapture={(e) => {
        if (
          (e.target as Element).closest(".flux-sessions") ||
          !visible ||
          sample ||
          e.defaultPrevented ||
          e.nativeEvent.isComposing ||
          e.altKey ||
          !(e.ctrlKey || (isMac && e.metaKey)) ||
          e.code !== "KeyZ"
        )
          return;
        const target = e.target as Element;
        if (target.closest(".flux-widget")) {
          // Otherwise Chrome can undo the last text edit from a focused button.
          e.stopPropagation();
          if (!target.matches('input[type="text"]')) e.preventDefault();
          return;
        }
        if (target.closest("input,textarea,select,[contenteditable],canvas"))
          return;
        e.preventDefault();
        e.stopPropagation();
        step(e.shiftKey ? "redo" : "undo");
      }}
    >
      <div className="flux-bar">
        {sample ? (
          <Tool
            icon="Back"
            title="Back to map"
            action={() => choose(undefined)}
          />
        ) : (
          level.back && (
            <Tool
              icon="Back"
              title="Up one level"
              action={() => navigate(level.back!)}
            />
          )
        )}
        <div className="flux-heading">
          <strong>
            {sample
              ? "Library"
              : parent
                ? parent.title +
                  " · " +
                  (tables ? "ER diagram" : children.length)
                : (scene?.title ?? "Flux")}
          </strong>
          <small>
            {sample
              ? sample.category + " · " + sample.title
              : connected
                ? (parent?.inside ?? scene?.source)
                : "Connecting to BB…"}
          </small>
        </div>
        <Sessions trace={trace} calling={call.active} />
        {!sample && (
          <>
            {work.trigger}
            <Tool
              icon="Undo"
              title={isMac ? "Undo · ⌘Z" : "Undo · Ctrl+Z"}
              disabled={!scene?.canUndo}
              action={() => step("undo")}
            />
            <Tool
              icon="Redo"
              title={isMac ? "Redo · ⇧⌘Z" : "Redo · Ctrl+Shift+Z"}
              disabled={!scene?.canRedo}
              action={() => step("redo")}
            />
            <Tool
              icon="Shapes"
              title="Node gallery"
              action={() => choose(builtins.find((t) => t.id === "agent")!)}
            />
          </>
        )}
        <Tool
          icon={speech.enabled ? "Volume2" : "VolumeX"}
          disabled={voice.listening || call.active}
          pressed={speech.enabled}
          title={
            speech.enabled ? "Turn off speech" : "Read agent updates aloud"
          }
          action={() => {
            setError("");
            speech.toggle(scene?.say);
          }}
        />
        <Tool
          icon={play ? "Pause" : "Play"}
          title={play ? "Pause animations" : "Resume animations"}
          action={() => setPlay((current) => !current)}
        />
        <Tool
          icon="Maximize"
          title="Toggle full screen / Esc"
          action={() => {
            const el = host.current;
            if (!el) return;
            void (
              document.fullscreenElement
                ? document.exitFullscreen()
                : el.requestFullscreen()
            ).catch(report);
          }}
        />
      </div>
      <div className="flux-stage">
        {scene && (
          <MapView
            workers={work.workers}
            showWork={work.show}
            emit={trace.emit}
            commandId={call.commandId}
            channel={call.canvas}
            widgets={widgets}
            fitRequest={fitRequest}
            covered={!!sample}
            ink={ink}
            threadId={threadId}
            visibleTab={visible}
            key={level.id ?? ""}
            level={level}
            navigate={navigate}
            s={base}
            svg={svg}
            play={play && visible}
            selected={active?.id}
            select={select}
            send={async (edit) => {
              host.current?.focus({ preventScroll: true });
              await send(edit);
            }}
          />
        )}
        {scene &&
          !base.nodes.length &&
          !sample &&
          !call.canvas &&
          !ink.visible.length && (
            <div className="flux-start">
              <Icon name="Layers" />
              <strong>What would you like to explore?</strong>
              <span>Use the microphone below or open the example.</span>
              <Button
                variant="outline"
                onClick={() => {
                  host.current?.focus({ preventScroll: true });
                  void send({ rev: scene.rev, ...demo });
                }}
              >
                Show request path
              </Button>
            </div>
          )}
        {sample && (
          <NodeGallery
            illustrations={ink.visible}
            report={report}
            active={active}
            base={base}
            view={view}
            add={insert}
            update={update}
            sample={sample}
            choose={choose}
            play={play && visible}
          />
        )}
        {error && (
          <div role="alert" className="flux-error">
            <span>{error}</span>
            <Tool icon="X" title="Close" action={() => setError("")} />
          </div>
        )}
      </div>
      {!sample && work.tray}
      <div className="flux-bottom" data-live={call.active}>
        {!call.active && (
          <>
            <div className="flux-info" role="status">
              {voice.take ? (
                <>
                  <strong>{voice.take.title}</strong>
                  <small>{voice.status}</small>
                </>
              ) : voice.notice ? (
                <>
                  <strong>{voice.notice.title}</strong>
                  <span>{voice.notice.detail}</span>
                </>
              ) : sample ? (
                <>
                  <strong>{sample.title}</strong>
                  <small>
                    {sample.nodes.length} objects · {sample.links.length} links
                  </small>
                </>
              ) : active ? (
                <>
                  <strong>{active.title}</strong>
                  <small>
                    {active.kind === "browser"
                      ? "Drag the title bar to move. Drag the bottom-right corner to resize."
                      : active.kind === "widget"
                        ? "Undo edits the map. ↻ resets this widget."
                        : widgets.render(active).detail}
                  </small>
                </>
              ) : tables ? (
                <span>
                  PK — primary key · UQ — unique constraint · ? — nullable
                </span>
              ) : (
                <span>
                  {scene?.say || "Use the microphone to ask about this map"}
                </span>
              )}
            </div>
          </>
        )}
        <ConversationDock
          call={call}
          visible={visible && !voice.take}
          onStart={() => {
            if (speech.enabled) window.speechSynthesis.cancel();
            voice.notify(null);
          }}
        />
        {!call.active && (
          <VoiceControls
            take={voice.take}
            start={dictate}
            cancel={voice.cancel}
          />
        )}
      </div>
    </div>
  );
}
export default function Panel({ threadId }: { threadId: string }) {
  return <Source key={threadId} threadId={threadId} />;
}
function Source({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [board, setBoard] = useState<string>();
  const [error, fail] = useState("");
  useEffect(() => {
    let current = true;
    rpc.call("boardFor", threadId).then(
      (id) => {
        if (current) setBoard(id);
      },
      (e) => {
        if (current) fail(String(e));
      },
    );
    return () => {
      current = false;
    };
  }, [rpc, threadId]);
  if (error) return <div role="alert">{error}</div>;
  return board ? <Board threadId={board} /> : null;
}
