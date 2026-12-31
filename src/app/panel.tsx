import { experimental_useTabVisible, useRpc } from "@get-bb/plugin-sdk/app";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { rpcContract } from "../server";
import type { HistoryStep } from "../server/history";
import { type BoardCard, boardHighlightIds } from "../shared/boards";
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
import { useBoardPlace } from "./canvas/use-place";
import { Tool } from "./components/tool";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { NodeGallery } from "./gallery";
import { ConversationDock } from "./live/dock";
import { usePanelBoards } from "./live/use-board-selection";
import { useConversation } from "./live/use-conversation";
import { useBoardVisit } from "./live/use-visit";
import { MapList, MapPicker } from "./maps";
import { Sessions } from "./trace/sessions";
import { useTrace } from "./trace/use-trace";
import { useScene } from "./use-scene";
import { useSpeech } from "./use-speech";
import { useVoice, VoiceControls } from "./voice/voice";
import { useWidgets } from "./widgets/use-widgets";
import { useWork } from "./work";

type BoardProps = {
  threadId: string;
  board: string;
  panel: string;
  generation: number;
  opening?: number;
  intent: number;
  maps: BoardCard[];
  trace: ReturnType<typeof useTrace>;
  call: ReturnType<typeof useConversation>;
  visible: boolean;
  panelError: string;
  clearPanelError: () => void;
  switchBoard: (board: string) => Promise<void>;
  newBoard: () => Promise<void>;
  renameBoard: (name: string) => Promise<void>;
  archiveBoard: (board: string, archived: boolean) => Promise<void>;
  deleteBoard: (board: string) => Promise<void>;
};

function Board({
  threadId,
  board,
  panel,
  generation,
  opening,
  intent,
  maps,
  trace,
  call,
  visible,
  panelError,
  clearPanelError,
  switchBoard,
  newBoard,
  renameBoard,
  archiveBoard,
  deleteBoard,
}: BoardProps) {
  const isMac = navigator.platform.startsWith("Mac");
  const [error, setError] = useState("");
  const [viewReadyKey, setViewReadyKey] = useState<string>();
  const [selected, select] = useState<string>();
  const [sample, choose] = useState<Template>();
  const [fitRequest, fitAll] = useState(0);
  const visitRef = useRef<{ visible: boolean; token?: string }>({
    visible: false,
  });
  if (
    visitRef.current.visible !== visible ||
    (visible && !visitRef.current.token)
  )
    visitRef.current = {
      visible,
      token: visible ? crypto.randomUUID() : undefined,
    };
  const visitToken = visitRef.current.token;
  const [renaming, setRenaming] = useState<string>();
  const [play, setPlay] = useState(
    () => !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const svg = useRef<SVGSVGElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const report = useCallback(
    (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    [],
  );
  const rpc = useRpc<typeof rpcContract>();
  const currentMap = maps.find((m) => m.id === board);
  const speech = useSpeech(report, trace.emit);
  const voice = useVoice(
    threadId,
    board,
    generation,
    visible,
    report,
    trace.emit,
    intent,
  );
  const captureGate = useRef(false);
  const { scene, connected, send, readFailed } = useScene({
    threadId,
    board,
    panel,
    generation,
    visible,
    visit: visitToken,
    captureGate,
    svg,
    emit: trace.emit,
    onSay(text) {
      voice.notify({ title: "Agent", detail: text });
      if (!voice.listening && !call.active) speech.announce?.(text);
    },
    report,
  });
  const widgets = useWidgets(scene?.nodes ?? [], trace.emit);
  const { level, levelRef, ready, blocked, setLevel, recordPlace } =
    useBoardPlace({
      thread: threadId,
      board,
      scene,
      rpc,
      report,
      visit: visitToken,
    });
  useLayoutEffect(() => {
    const channel = call.canvas;
    if (!channel) return;
    const failed = blocked || readFailed;
    if (scene && !failed) return;
    channel.bind({
      key: board + ":unavailable",
      context: {
        available: false,
        boardId: board,
        failed,
        generation,
        ...(opening === undefined ? {} : { opening }),
      },
      details: () => ({}),
      cancelCamera: () => {},
      pause: () => {},
      progress: () => {},
      run: () => {
        throw Error("Map unavailable.");
      },
    });
  }, [call.canvas, board, scene, blocked, readFailed, generation, opening]);
  const viewKey = board + ":" + (level.id ?? "");
  const onViewReady = useCallback(
    (isReady: boolean) => setViewReadyKey(isReady ? viewKey : undefined),
    [viewKey],
  );
  captureGate.current = ready && viewReadyKey === viewKey;
  const visit = useBoardVisit({
    thread: threadId,
    board,
    visible,
    rev: scene?.rev ?? 0,
    shown: !!scene && ready && !sample && viewReadyKey === viewKey,
    unavailable: blocked || readFailed,
    visit: visitToken,
  });
  const base = scene ?? empty;
  const highlighted = useMemo(
    () =>
      visit.highlight && visit.highlightReady
        ? boardHighlightIds(base, visit.highlight, visit.changedAfter)
        : null,
    [base, visit.highlight, visit.highlightReady, visit.changedAfter],
  );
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
    thread: threadId,
    board,
    visible,
    channel: call.canvas,
    focus: active?.id,
    nodes: children.map((n) => n.id),
    select,
    ink,
    workspaceShown: !sample,
    onWorkspaceShown: visit.confirmWorkspace,
    visit: visitToken,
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
  function navigate(to: Level, explicit = true) {
    trace.emit?.("navigate", { target: to.id ?? "root", from: level.id });
    select(undefined);
    setLevel({
      ...to,
      direction: to === level.back ? "out" : "in",
      changedAt: performance.now(),
    });
    if (explicit) recordPlace(to, to.place ?? null);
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
      sample?.title ?? subject?.title ?? (currentMap?.name || "Flux"),
      `Dictation from the current Flux canvas. Use the Flux skill. The target map ID is ${board}. ${target} Include a short English summary in the scene's say field for local speech unless the user requested no writes.`,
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
          {renaming !== undefined ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const name = renaming.trim();
                if (!name) return;
                setRenaming(undefined);
                void renameBoard(name).catch(report);
              }}
            >
              <input
                aria-label="Map name"
                value={renaming}
                onChange={(e) => setRenaming(e.currentTarget.value)}
                onBlur={() => setRenaming(undefined)}
              />
            </form>
          ) : (
            <strong>
              {sample
                ? "Library"
                : parent
                  ? parent.title +
                    " · " +
                    (tables ? "ER diagram" : children.length)
                  : (currentMap?.name ?? scene?.title ?? "Flux")}
            </strong>
          )}
          <small>
            {sample
              ? sample.category + " · " + sample.title
              : connected
                ? (parent?.inside ?? scene?.source)
                : "Connecting to BB…"}
          </small>
        </div>
        {!sample && (
          <MapPicker
            maps={maps}
            board={board}
            current={board}
            actions={{
              open: async (next) => {
                if (next !== board) await switchBoard(next);
              },
              archive: archiveBoard,
              remove: deleteBoard,
            }}
            create={newBoard}
          />
        )}
        {!sample && (
          <>
            <Tool
              icon="Edit"
              title="Rename map"
              action={() => setRenaming(currentMap?.name ?? "")}
            />
            <Tool
              icon="Plus"
              title="New map"
              action={() => void newBoard().catch(report)}
            />
          </>
        )}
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
        {visit.summary && (
          <div
            className="flux-visit"
            role="status"
            aria-label="Since your last visit"
          >
            <div>
              <strong>Since your last visit</strong>
              <span>
                {[
                  visit.summary.tasksCompleted
                    ? visit.summary.tasksCompleted +
                      (visit.summary.tasksCompleted === 1
                        ? " task completed"
                        : " tasks completed")
                    : "",
                  visit.summary.nodesAdded
                    ? visit.summary.nodesAdded +
                      (visit.summary.nodesAdded === 1
                        ? " component added"
                        : " components added")
                    : "",
                  visit.summary.nodesUpdated
                    ? visit.summary.nodesUpdated +
                      (visit.summary.nodesUpdated === 1
                        ? " component updated"
                        : " components updated")
                    : "",
                  visit.summary.linksAdded
                    ? visit.summary.linksAdded +
                      (visit.summary.linksAdded === 1
                        ? " connection added"
                        : " connections added")
                    : "",
                  visit.summary.linksUpdated
                    ? visit.summary.linksUpdated +
                      (visit.summary.linksUpdated === 1
                        ? " connection updated"
                        : " connections updated")
                    : "",
                  visit.summary.materialsAdded
                    ? visit.summary.materialsAdded +
                      (visit.summary.materialsAdded === 1
                        ? " new material"
                        : " new materials")
                    : "",
                ]
                  .filter(Boolean)
                  .join(" · ") || "Changes on this map"}
              </span>
            </div>
            <button onClick={visit.showChanges}>Show changes</button>
            <button onClick={visit.dismiss}>Dismiss</button>
          </div>
        )}
        {visit.highlight && (
          <button
            className="flux-highlight-clear"
            aria-label="Clear highlights"
            onClick={visit.dismiss}
          >
            Clear highlights
          </button>
        )}
        {scene && ready && (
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
            boardId={board}
            generation={generation}
            opening={opening}
            visibleTab={visible}
            highlight={highlighted}
            key={level.id ?? ""}
            level={level}
            navigate={navigate}
            onPlace={(next) => recordPlace(levelRef.current, next)}
            onViewReady={onViewReady}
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
          ready &&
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
        {(error || panelError) && (
          <div role="alert" className="flux-error">
            <span>{error || panelError}</span>
            <Tool
              icon="X"
              title="Close"
              action={() => {
                setError("");
                clearPanelError();
              }}
            />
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

function Chooser({
  maps,
  error,
  open,
  archive,
  remove,
  create,
}: {
  maps: BoardCard[];
  error: string;
  open: (board: string) => Promise<void>;
  archive: (board: string, archived: boolean) => Promise<void>;
  remove: (board: string) => Promise<void>;
  create: () => Promise<void>;
}) {
  return (
    <div className="flux-root" role="region" aria-label="Flux">
      <div className="flux-start">
        <Icon name="Layers" />
        <strong>Choose or create a map in Flux</strong>
        <span>
          {maps.length
            ? "Select a map from this project to see its content and start writing."
            : "This project has no maps yet. Create the first one to start."}
        </span>
        <MapList
          maps={maps}
          actions={{ open, archive, remove }}
          showNew
          create={create}
        />
        {error && <span role="alert">{error}</span>}
      </div>
    </div>
  );
}

export default function Panel({ threadId }: { threadId: string }) {
  return <Source key={threadId} threadId={threadId} />;
}
function Source({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const visible = experimental_useTabVisible();
  const stopOwnRef = useRef<() => Promise<void>>(async () => {});
  const [error, fail] = useState("");
  const report = useCallback(
    (e: unknown) => fail(e instanceof Error ? e.message : String(e)),
    [],
  );
  const {
    panel,
    generation,
    opening,
    intent,
    board,
    maps,
    knownBoards,
    switchingRef,
    switchBoard,
    switchBoardGuarded,
    newBoard,
    renameBoard,
    archiveBoard,
    deleteBoard,
  } = usePanelBoards(threadId, rpc, report, stopOwnRef);
  const trace = useTrace(
    threadId,
    board ?? "",
    report,
    panel,
    switchingRef,
    knownBoards,
  );
  stopOwnRef.current = trace.stopOwn;
  const call = useConversation(
    visible,
    threadId,
    board ?? "",
    trace,
    panel,
    switchBoardGuarded,
  );
  const stopCall = call.stop;
  useEffect(() => {
    if (board === null) stopCall();
  }, [board, stopCall]);
  if (board === undefined) return null;
  if (board === null)
    return (
      <Chooser
        maps={maps}
        error={error}
        open={async (next) => {
          await switchBoard(next);
        }}
        archive={archiveBoard}
        remove={deleteBoard}
        create={newBoard}
      />
    );
  return (
    <Board
      key={board}
      threadId={threadId}
      board={board}
      panel={panel}
      generation={generation}
      opening={opening}
      intent={intent}
      maps={maps}
      trace={trace}
      call={call}
      visible={visible}
      panelError={error}
      clearPanelError={() => fail("")}
      switchBoard={switchBoard}
      newBoard={newBoard}
      renameBoard={renameBoard}
      archiveBoard={archiveBoard}
      deleteBoard={deleteBoard}
    />
  );
}
