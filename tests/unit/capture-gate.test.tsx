import {
  act,
  createElement,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { useAnnotations } from "../../src/app/annotations/use-annotations";
import { MapView } from "../../src/app/canvas/map";
import { useBoardPlace } from "../../src/app/canvas/use-place";
import { CanvasChannel } from "../../src/app/live/channel";
import { useScene } from "../../src/app/use-scene";
import { useWidgets } from "../../src/app/widgets/use-widgets";
import { empty, type Item } from "../../src/shared/scene";
import { mapView } from "../../src/shared/view";
import { installDom } from "../dom";

const hoisted = vi.hoisted(() => ({
  rpc: {
    call: vi.fn(),
  },
  enabled: new Map<string, boolean>(),
  tickets: new Map<string, string[]>(),
  captures: [] as { panel: string; transforms: string[] }[],
  observers: [] as ResizeObserverCallback[],
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => hoisted.rpc,
  useRealtime: () => {},
  useRealtimeConnectionState: () => "connected",
  experimental_useRpcQuery: ({
    input,
    enabled,
  }: {
    input: { panel: string };
    enabled?: boolean;
  }) => {
    hoisted.enabled.set(input.panel, enabled === true);
    return { data: enabled ? hoisted.tickets.get(input.panel) : undefined };
  },
}));

vi.mock("../../src/app/canvas/snapshot", () => ({
  renderFrame: async (svg: SVGSVGElement) => {
    const transforms = Array.from(svg.querySelectorAll("g"))
      .map((element) => element.getAttribute("transform") ?? "")
      .filter(Boolean);
    hoisted.captures.push({
      panel:
        svg.querySelector("[data-level]")?.getAttribute("data-level") ?? "?",
      transforms,
    });
    return "png";
  },
}));

const dom = installDom();
class FakeResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    hoisted.observers.push(callback);
  }
  observe() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", FakeResizeObserver);
vi.stubGlobal("matchMedia", () => ({ matches: true }));

afterEach(() => {
  hoisted.enabled.clear();
  hoisted.tickets.clear();
  hoisted.captures.length = 0;
  hoisted.observers.length = 0;
  vi.clearAllMocks();
  dom.document.body.childNodes = [];
});

async function mount(element: ReturnType<typeof createElement>) {
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(element);
  });
  return {
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

const node: Item = {
  id: "api",
  kind: "service",
  title: "API",
  color: "ice",
  x: 200,
  y: 150,
};

function Panel({ panel, channel }: { panel: string; channel?: CanvasChannel }) {
  const rpc = hoisted.rpc as never;
  const report = useCallback(() => {}, []);
  const svg = useRef<SVGSVGElement | null>(null);
  const captureGate = useRef(false);
  const [viewReadyKey, setViewReadyKey] = useState<string>();
  const { scene } = useScene({
    threadId: "t1",
    board: "A",
    panel,
    generation: 0,
    visible: true,
    captureGate,
    svg,
    report,
  });
  const { level, levelRef, ready, setLevel, recordPlace } = useBoardPlace({
    thread: "t1",
    board: "A",
    scene,
    rpc,
    report,
  });
  const widgets = useWidgets(scene?.nodes ?? []);
  const base = scene ?? empty;
  const view = useMemo(
    () => mapView(base, level.id, widgets),
    [base, level.id, widgets],
  );
  const ink = useAnnotations(
    base,
    level.id ?? "",
    view,
    undefined,
    (async () => undefined) as never,
    undefined,
  );
  const viewKey = "A:" + (level.id ?? "");
  const onViewReady = useCallback(
    (isReady: boolean) => setViewReadyKey(isReady ? viewKey : undefined),
    [viewKey],
  );
  captureGate.current = ready && viewReadyKey === viewKey;
  if (!scene || !ready) return null;
  return createElement(MapView, {
    workers: [],
    showWork: () => {},
    ink,
    channel,
    widgets,
    fitRequest: 0,
    covered: false,
    threadId: "t1",
    boardId: "A",
    generation: 0,
    visibleTab: true,
    s: base,
    level,
    navigate: (to) => setLevel(to),
    onPlace: (next) => recordPlace(levelRef.current, next),
    onViewReady,
    svg,
    play: false,
    select: () => {},
    send: async () => undefined,
  });
}

test("two panels wait for measurement and saved camera restore before the first snapshot ticket", async () => {
  const panelA = "11111111-1111-4111-8111-111111111111";
  const panelB = "22222222-2222-4222-8222-222222222222";
  hoisted.tickets.set(panelA, ["ticket-a"]);
  hoisted.tickets.set(panelB, ["ticket-b"]);
  hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
    const args = input as { board?: string };
    if (method === "read")
      return {
        ...empty,
        boardId: args.board ?? "A",
        rev: 0,
        canUndo: false,
        canRedo: false,
        nodes: [node],
      };
    if (method === "place")
      return {
        boardId: "A",
        path: [],
        view: { x: 100, y: 50, k: 2 },
        at: 1,
      };
    if (method === "frame") return null;
    throw Error("unexpected " + method);
  });
  const view = await mount(
    createElement(
      "div",
      null,
      createElement(Panel, { panel: panelA }),
      createElement(Panel, { panel: panelB }),
    ),
  );
  await vi.waitFor(() => expect(hoisted.observers).toHaveLength(2));
  // Neither measured panel may advertise snapshots before its ResizeObserver.
  expect(hoisted.enabled.get(panelA)).toBe(false);
  expect(hoisted.enabled.get(panelB)).toBe(false);
  // Measure only B: it restores the saved camera and gets the first ticket/frame.
  await act(async () => {
    hoisted.observers[1](
      [
        {
          contentRect: { width: 1600, height: 900 },
        } as ResizeObserverEntry,
      ],
      {} as ResizeObserver,
    );
  });
  await vi.waitFor(() => expect(hoisted.enabled.get(panelB)).toBe(true));
  await vi.waitFor(() => expect(hoisted.captures.length).toBe(1));
  expect(hoisted.enabled.get(panelA)).toBe(false);
  expect(hoisted.enabled.get(panelB)).toBe(true);
  expect(hoisted.captures[0].transforms).toContain(
    "translate(600 350) scale(2)",
  );
  expect(
    hoisted.rpc.call.mock.calls.some(
      ([method, input]) =>
        method === "frame" &&
        (input as { panel?: string; ticket?: string; png?: string }).panel ===
          panelB &&
        (input as { ticket?: string }).ticket === "ticket-b" &&
        (input as { png?: string }).png === "png",
    ),
  ).toBe(true);
  // A previously delayed measurement still yields the restored saved camera.
  await act(async () => {
    hoisted.observers[0](
      [
        {
          contentRect: { width: 1600, height: 900 },
        } as ResizeObserverEntry,
      ],
      {} as ResizeObserver,
    );
  });
  await vi.waitFor(() => expect(hoisted.enabled.get(panelA)).toBe(true));
  await vi.waitFor(() => expect(hoisted.captures.length).toBe(2));
  expect(hoisted.captures[1].transforms).toContain(
    "translate(600 350) scale(2)",
  );
  expect(
    hoisted.rpc.call.mock.calls.some(
      ([method, input]) =>
        method === "frame" &&
        (input as { panel?: string; ticket?: string; png?: string }).panel ===
          panelA &&
        (input as { ticket?: string }).ticket === "ticket-a" &&
        (input as { png?: string }).png === "png",
    ),
  ).toBe(true);
  // No ticket was requested for A before its measurement.
  const order = hoisted.rpc.call.mock.calls
    .filter(([method]) => method === "frame")
    .map(([, input]) => (input as { panel: string }).panel);
  expect(order).toEqual([panelB, panelA]);
  await view.cleanup();
});

test("Live receives no available view before the saved camera is restored", async () => {
  const panel = "33333333-3333-4333-8333-333333333333";
  hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
    const args = input as { board?: string };
    if (method === "read")
      return {
        ...empty,
        boardId: args.board ?? "A",
        rev: 0,
        canUndo: false,
        canRedo: false,
        nodes: [node],
      };
    if (method === "place")
      return {
        boardId: "A",
        path: [],
        view: { x: 100, y: 50, k: 2 },
        at: 1,
      };
    throw Error("unexpected " + method);
  });
  const sent: { type?: string; text?: string }[] = [];
  const channel = new CanvasChannel(
    (message) => sent.push(message as { type?: string; text?: string }),
    "map",
    () => {},
  );
  const view = await mount(createElement(Panel, { panel, channel }));
  await vi.waitFor(() => expect(hoisted.observers).toHaveLength(1));
  await vi.waitFor(() =>
    expect(
      sent.some((message) => {
        if (message.type !== "view") return false;
        const context = JSON.parse(message.text ?? "{}") as {
          available?: boolean;
        };
        return context.available === false;
      }),
    ).toBe(true),
  );
  const before = sent
    .filter((message) => message.type === "view")
    .map((message) => JSON.parse(message.text ?? "{}") as object);
  expect(before.every((context) => "available" in context)).toBe(true);
  await act(async () => {
    hoisted.observers[0](
      [
        {
          contentRect: { width: 1600, height: 900 },
        } as ResizeObserverEntry,
      ],
      {} as ResizeObserver,
    );
  });
  await vi.waitFor(() =>
    expect(
      sent.some((message) => {
        if (message.type !== "view") return false;
        const context = JSON.parse(message.text ?? "{}") as {
          available?: boolean;
          boardId?: string;
          sceneRevision?: number;
        };
        return (
          context.available !== false &&
          context.boardId === "A" &&
          context.sceneRevision === 0
        );
      }),
    ).toBe(true),
  );
  channel.close();
  await view.cleanup();
});
