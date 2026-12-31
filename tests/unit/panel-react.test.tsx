import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { act, createElement, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { boardVisit } from "../../src/shared/boards";
import { installDom } from "../dom";
import { openServerCall } from "../e2e/server-call";
import { createMap, threadSdk } from "../maps";

const hoisted = vi.hoisted(() => ({
  rpc: { call: vi.fn() },
  connection: "connected",
  visible: true,
  pluginId: "flux",
  sdk: { system: { transcribeVoice: vi.fn() }, threads: { send: vi.fn() } },
  preferences: undefined as unknown,
  audio: {
    offers: 0,
    mutes: [] as boolean[],
    peer: undefined as unknown,
  },
  recordResolve: undefined as (() => void) | undefined,
  transcribe: undefined as
    | { resolve: (value: { text: string }) => void; reject: (e: Error) => void }
    | undefined,
  realtime: new Map<string, Set<(payload: unknown) => void>>(),
}));

vi.mock("@get-bb/plugin-sdk/app", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    useRpc: () => hoisted.rpc,
    experimental_usePluginId: () => hoisted.pluginId,
    useRealtimeConnectionState: () => hoisted.connection,
    useRealtime: (channel: string, handler: (payload: unknown) => void) => {
      const latest = React.useRef(handler);
      latest.current = handler;
      React.useEffect(() => {
        const listener = (payload: unknown) => latest.current(payload);
        let listeners = hoisted.realtime.get(channel);
        if (!listeners) {
          listeners = new Set();
          hoisted.realtime.set(channel, listeners);
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      }, [channel]);
    },
    useBbNavigate: () => ({ experimental_toSettings: vi.fn() }),
    useSdk: () => hoisted.sdk,
    experimental_useTabVisible: () => hoisted.visible,
    experimental_useRpcQuery: () => ({ data: undefined }),
  };
});

vi.mock("../../src/app/live/audio", () => ({
  openAudio: async () => {
    const peer = {
      connectionState: "connected",
      onconnectionstatechange: null as null | (() => void),
      setRemoteDescription: vi.fn(async () => {}),
    };
    const events = { onopen: null as null | (() => void) };
    hoisted.audio.peer = peer;
    return {
      peer,
      events,
      offer: async () => {
        hoisted.audio.offers++;
        return "test-offer";
      },
      mute: (value: boolean) => hoisted.audio.mutes.push(value),
      monitor: () => {},
    };
  },
}));

vi.mock("../../src/app/live/use-voice-settings", () => ({
  useVoiceSettings: () => ({
    settings: hoisted.preferences
      ? { configured: true, preferences: hoisted.preferences }
      : undefined,
    error: "",
    refresh: vi.fn(),
  }),
  modelNames: {
    "gpt-realtime-2.1": "Realtime",
    "gpt-live-1.2": "Live",
  },
  modeNames: { audio: "Audio", canvas: "Canvas", agents: "Canvas + BB" },
  voiceName: (voice: string) => voice,
}));

vi.mock("../../src/app/voice/record", () => ({
  record: async (signal: AbortSignal) => {
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(Error("aborted")), {
        once: true,
      });
      hoisted.recordResolve = resolve;
    });
    return "voice-file";
  },
}));

const dom = installDom();

const { ConversationDock } = await import("../../src/app/live/dock");
const { useConversation } = await import("../../src/app/live/use-conversation");
const { Sessions } = await import("../../src/app/trace/sessions");
const { useTrace } = await import("../../src/app/trace/use-trace");
const { usePanelBoards } =
  await import("../../src/app/live/use-board-selection");
const { useVoice } = await import("../../src/app/voice/voice");
const { defaultPreferences, voiceChoice } =
  await import("../../src/shared/voice-settings");
const { useScene } = await import("../../src/app/use-scene");
const { apply, empty } = await import("../../src/shared/scene");

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 1;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send(text: string) {
    this.sent.push(text);
  }
  close() {
    this.readyState = 3;
  }
}

class MeasuredResizeObserver {
  constructor(
    private callback: (
      entries: {
        contentRect: { width: number; height: number };
      }[],
    ) => void,
  ) {}
  observe() {
    this.callback([{ contentRect: { width: 800, height: 600 } }]);
  }
  disconnect() {}
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  FakeSocket.instances = [];
  hoisted.audio.offers = 0;
  hoisted.audio.mutes = [];
  hoisted.connection = "connected";
  hoisted.visible = true;
  hoisted.preferences = undefined;
  hoisted.recordResolve = undefined;
  hoisted.transcribe = undefined;
  hoisted.realtime.clear();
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
    container: container as unknown as import("../dom").DomElement,
    async rerender(next: ReturnType<typeof createElement>) {
      await act(async () => {
        root.render(next);
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

test.each(["gpt-realtime-2.1", "gpt-live-1.2"] as const)(
  "one call and Dock controls survive A-B-A after switching (%s)",
  async (model) => {
    vi.stubGlobal("WebSocket", FakeSocket);
    hoisted.preferences = { ...defaultPreferences, model, mode: "audio" };
    const captured: {
      call?: ReturnType<typeof useConversation>;
    } = {};
    function App() {
      const [board, setBoard] = useState("A");
      const trace = { emit: undefined, recording: undefined };
      const call = useConversation(
        true,
        "thread",
        board,
        trace as unknown as import("../../src/app/trace/use-trace").Trace,
      );
      captured.call = call;
      return createElement(
        "div",
        null,
        createElement(
          "button",
          {
            id: "switch",
            onClick: () =>
              setBoard((previous) => (previous === "A" ? "B" : "A")),
          },
          "switch",
        ),
        createElement(
          "div",
          { key: board },
          createElement(ConversationDock, {
            call,
            visible: true,
            onStart: () => {},
          }),
        ),
      );
    }
    const view = await mount(createElement(App));
    const trigger = view.container.querySelector(".flux-call-trigger");
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const socket = FakeSocket.instances[0];
    await act(async () => {
      socket.onopen?.();
    });
    await vi.waitFor(() =>
      expect(socket.sent.some((text) => text.includes("offer"))).toBe(true),
    );
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({ type: "ready" }),
      });
    });
    const running = () => view.container.querySelector(".flux-call-running");
    expect(running()).toBeTruthy();
    expect(running()!.textContent).toContain("Listening");
    const switchButton = view.container.querySelector("#switch");
    await act(async () => {
      switchButton!.dispatchEvent(new dom.Event("click"));
    });
    expect(running()).toBeTruthy();
    await act(async () => {
      switchButton!.dispatchEvent(new dom.Event("click"));
    });
    expect(running()).toBeTruthy();
    expect(running()!.textContent).toContain("Listening");
    expect(hoisted.audio.offers).toBe(1);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(captured.call?.choice?.model).toBe(model);
    const mute = view.container.querySelector('[aria-label="Mute microphone"]');
    expect(mute).toBeTruthy();
    await act(async () => {
      mute!.dispatchEvent(new dom.Event("click"));
    });
    expect(hoisted.audio.mutes).toContain(true);
    expect(
      view.container.querySelector('[aria-label="Unmute microphone"]'),
    ).toBeTruthy();
    const hangup = view.container.querySelector(
      '[aria-label="End conversation"]',
    );
    expect(hangup).toBeTruthy();
    await act(async () => {
      hangup!.dispatchEvent(new dom.Event("click"));
    });
    expect(running()).toBeNull();
    expect(view.container.querySelector(".flux-call-trigger")).toBeTruthy();
    await view.cleanup();
  },
);

test("useTrace keeps the recording owner across reconnect and confirms stops", async () => {
  hoisted.connection = "reconnecting";
  const session = "22222222-2222-4222-8222-222222222222";
  const panel = "33333333-3333-4333-8333-333333333333";
  let sessions = [{ id: session, started: 1, ended: null as number | null }];
  let stopError: Error | null = null;
  hoisted.rpc.call = vi.fn(async (method: string) => {
    if (method === "startTrace") return { board: "A", panel, session };
    if (method === "sessions") return sessions;
    if (method === "stopTrace") {
      if (stopError) throw stopError;
      sessions = [{ id: session, started: 1, ended: 2 }];
      return null;
    }
    if (method === "record") return null;
    throw Error("unexpected " + method);
  });
  let trace: ReturnType<typeof useTrace> | undefined;
  const report = () => {};
  function App() {
    trace = useTrace("t1", "A", report, panel);
    return null;
  }
  const view = await mount(createElement(App));
  await act(async () => {
    await trace!.control("start");
  });
  expect(trace!.recording?.session).toBe(session);
  hoisted.connection = "connected";
  await view.rerender(createElement(App));
  await vi.waitFor(() =>
    expect(
      hoisted.rpc.call.mock.calls.some(([name]) => name === "sessions"),
    ).toBe(true),
  );
  expect(trace!.recording?.session).toBe(session);
  stopError = Error("Network reply lost");
  await expect(trace!.stopOwn()).rejects.toThrow(/Network reply lost/);
  expect(trace!.recording?.session).toBe(session);
  sessions = [{ id: session, started: 1, ended: 5 }];
  await act(async () => {
    await trace!.stopOwn();
  });
  expect(trace!.recording).toBeUndefined();
  await view.cleanup();
});

test("manual switches keep generation order and reconcile a lost reply", async () => {
  const pending = new Map<
    string,
    { resolve: (value: object) => void; reject: (e: Error) => void }
  >();
  let current = "A";
  let lastGeneration = 0;
  let ticket = 0;
  const stopped = vi.fn(async () => {});
  hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
    if (method === "boardFor") return current;
    if (method === "reserveBoardSwitch")
      return { ticket: ++ticket, generation: 0 };
    if (method === "boardState")
      return { board: current, generation: 0, lease: 1, boards: [] };
    if (method === "confirmPanel")
      return { board: current, generation: 0, lease: 1, boards: [] };
    if (method === "openBoard") {
      const { board, generation } = input as {
        board: string;
        generation: number;
      };
      return new Promise((resolve, reject) => {
        pending.set(board, {
          resolve: (value) => {
            if (generation >= lastGeneration) {
              lastGeneration = generation;
              current = (value as { id: string }).id;
            }
            resolve(value);
          },
          reject,
        });
      });
    }
    throw Error("unexpected " + method);
  });
  let state: ReturnType<typeof usePanelBoards> | undefined;
  const stopRef = { current: stopped };
  const report = () => {};
  function App() {
    state = usePanelBoards(
      "t1",
      hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
      report,
      stopRef,
    );
    return createElement("div", null, state.board ?? "");
  }
  const view = await mount(createElement(App));
  await vi.waitFor(() => expect(state?.board).toBe("A"));
  let first!: Promise<void>;
  let second!: Promise<void>;
  await act(async () => {
    first = state!.switchBoard("B");
  });
  await vi.waitFor(() => expect(pending.has("B")).toBe(true));
  await act(async () => {
    second = state!.switchBoard("C");
  });
  await act(async () => {
    pending.get("C")!.resolve({ id: "C", name: "C" });
    await second;
  });
  expect(state?.board).toBe("C");
  await act(async () => {
    pending.get("B")!.resolve({ id: "B", name: "B" });
    await first;
  });
  expect(state?.board).toBe("C");
  expect(current).toBe("C");
  let lost!: Promise<void>;
  await act(async () => {
    lost = state!.switchBoard("D");
  });
  current = "D";
  await act(async () => {
    pending.get("D")!.reject(Error("reply lost"));
    await lost;
  });
  expect(state?.board).toBe("D");
  expect(stopped).toHaveBeenCalledTimes(3);
  await view.cleanup();
});

test("a stale unsent dictation is invalidated when the view generation changes", async () => {
  hoisted.sdk.threads.send = vi.fn(async () => ({
    delivery: "sent" as const,
    messageSequence: 1,
  }));
  hoisted.sdk.system.transcribeVoice = vi.fn(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise<{ text: string }>((resolve, reject) => {
        hoisted.transcribe = { resolve, reject };
        signal.addEventListener("abort", () => reject(Error("aborted")), {
          once: true,
        });
      }),
  );
  const errors: string[] = [];
  const report = (error: unknown) => errors.push(String(error));
  let voice: ReturnType<typeof useVoice> | undefined;
  function App({ generation }: { generation: number }) {
    voice = useVoice("t1", "A", generation, true, report, undefined);
    return null;
  }
  const view = await mount(createElement(App, { generation: 0 }));
  await act(async () => {
    void voice!.start("Title", "Context");
    await Promise.resolve();
  });
  await act(async () => {
    hoisted.recordResolve?.();
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(hoisted.transcribe).toBeDefined());
  await view.rerender(createElement(App, { generation: 1 }));
  await vi.waitFor(() => expect(voice!.take).toBeNull());
  expect(hoisted.sdk.threads.send).not.toHaveBeenCalled();
  await view.cleanup();
});

test("useScene verifies a lost patch reply without replaying the edit", async () => {
  const edit = {
    rev: 0,
    nodes: [
      {
        id: "node",
        kind: "service" as const,
        title: "Node",
        color: "ice" as const,
        x: 0,
        y: 0,
      },
    ],
  };
  const base = { ...empty, boardId: "A", canUndo: false, canRedo: false };
  const applied = {
    ...apply(empty, edit),
    boardId: "A",
    canUndo: true,
    canRedo: false,
  };
  let reads = 0;
  let patches = 0;
  let appliedOnServer = true;
  hoisted.rpc.call = vi.fn(async (method: string) => {
    if (method === "read") {
      reads++;
      if (reads === 1) return base;
      return appliedOnServer ? applied : base;
    }
    if (method === "patch") {
      patches++;
      throw Error("Network reply lost");
    }
    throw Error("unexpected " + method);
  });
  const errors: unknown[] = [];
  const report = (error: unknown) => errors.push(error);
  const emit = vi.fn();
  let hook: ReturnType<typeof useScene> | undefined;
  function App() {
    const svg = useRef<null>(null);
    hook = useScene({
      threadId: "t1",
      board: "A",
      panel: "88888888-8888-4888-8888-888888888888",
      generation: 0,
      visible: true,
      svg: svg as never,
      emit,
      report,
      onSay: () => {},
    });
    return null;
  }
  const view = await mount(createElement(App));
  await vi.waitFor(() => expect(hook?.scene?.rev).toBe(0));
  let recovered: unknown;
  await act(async () => {
    recovered = await hook!.send(edit);
  });
  expect(patches).toBe(1);
  expect(reads).toBe(2);
  expect(recovered).toMatchObject({ boardId: "A", rev: 1 });
  expect(
    emit.mock.calls.some(
      ([name, data]) => name === "verified" && data?.rev === 1,
    ),
  ).toBe(true);
  expect(emit.mock.calls.some(([name]) => name === "acknowledged")).toBe(false);
  expect(errors.filter(Boolean)).toEqual([]);
  // Without the change on the server the client reports the failure and never
  // repeats the same edit automatically.
  appliedOnServer = false;
  const second = {
    ...edit,
    rev: 1,
    nodes: [
      {
        id: "second",
        kind: "service" as const,
        title: "Second",
        color: "ice" as const,
        x: 10,
        y: 10,
      },
    ],
  };
  let failed: unknown;
  await act(async () => {
    failed = await hook!.send(second);
  });
  expect(failed).toBeUndefined();
  expect(patches).toBe(2);
  expect(errors.length).toBeGreaterThan(0);
  expect(emit.mock.calls.filter(([name]) => name === "verified")).toHaveLength(
    1,
  );
  await view.cleanup();
});

test("useTrace stops a delayed startTrace on A before the switch binds B and preserves a neighbour", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    const neighbour = (await rpc("startTrace", {
      thread: "t3",
      board: C.id,
      panel: crypto.randomUUID(),
    })) as { board: string; panel: string; session: string };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let startedOnServer = false;
    let recordingA:
      { board: string; panel: string; session: string } | undefined;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { board?: string };
      if (method === "startTrace" && args.board === A.id && !startedOnServer) {
        const result = (await rpc(method, input)) as {
          board: string;
          panel: string;
          session: string;
        };
        recordingA = result;
        startedOnServer = true;
        await gate;
        return result;
      }
      return rpc(method, input);
    });
    const report = () => {};
    const panel = crypto.randomUUID();
    let trace: ReturnType<typeof useTrace> | undefined;
    let setBoard: ((value: string) => void) | undefined;
    function App() {
      const [board, set] = useState(A.id);
      setBoard = set;
      trace = useTrace("t1", board, report, panel);
      return null;
    }
    const view = await mount(createElement(App));
    let starting!: Promise<void>;
    await act(async () => {
      starting = trace!.control("start");
    });
    await vi.waitFor(async () => {
      const sessions = (await rpc("sessions", {
        thread: "t1",
        board: A.id,
      })) as { ended: number | null }[];
      expect(sessions.some((session) => session.ended === null)).toBe(true);
    });
    let stopped = false;
    const stopping = trace!.stopOwn().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    await act(async () => {
      release();
      await stopping;
      await starting;
    });
    // The recording ended while A was still the bound map.
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    const sessionsA = (await rpc("sessions", {
      thread: "t1",
      board: A.id,
    })) as { id: string; ended: number | null }[];
    expect(sessionsA).toHaveLength(1);
    expect(sessionsA[0].ended).toEqual(expect.any(Number));
    const rowsBefore = await rpc("trace", {
      thread: "t1",
      board: A.id,
      session: recordingA!.session,
    });
    await rpc("record", {
      thread: "t1",
      ...recordingA!,
      name: "late",
      order: 1,
      at: 1,
      data: { marker: "LATE_AFTER_STOP" },
      level: "info",
    });
    expect(
      await rpc("trace", {
        thread: "t1",
        board: A.id,
        session: recordingA!.session,
      }),
    ).toEqual(rowsBefore);
    await act(async () => {
      await rpc("openBoard", { thread: "t1", board: B.id });
      setBoard?.(B.id);
    });
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    // The neighbouring panel recording is still active and receives frames.
    await rpc("record", {
      thread: "t3",
      ...neighbour,
      name: "frame",
      order: 1,
      at: 1,
      data: { marker: "NEIGHBOUR_ALIVE" },
      level: "info",
    });
    const rowsC = (await rpc("trace", {
      thread: "t3",
      board: C.id,
      session: neighbour.session,
    })) as { name: string }[];
    expect(rowsC.map((row) => row.name)).toEqual([
      "map.initial",
      "panel.frame",
    ]);
    const sessionsC = (await rpc("sessions", {
      thread: "t3",
      board: C.id,
    })) as { id: string; ended: number | null }[];
    expect(sessionsC[0]).toMatchObject({
      id: neighbour.session,
      ended: null,
    });
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("reopened panel synchronizes generation before the first Open, New and Sessions", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    await rpc("openBoard", { thread: "t1", board: C.id, generation: 3 });
    hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
      rpc(method, input),
    );
    const report = () => {};
    const stopRef = { current: async () => {} };
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function App() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(C.id));
    expect(state?.generation).toBe(3);
    await act(async () => {
      await state!.switchBoard(B.id);
    });
    expect(state?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    expect(state?.generation).toBe(4);
    await act(async () => {
      await state!.newBoard();
    });
    const created = state!.board;
    expect(created).not.toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(created);
    expect(state?.generation).toBe(5);
    const listed = (await rpc("boards", "t1")) as {
      id: string;
      selected: boolean;
      generation: number;
    }[];
    expect(listed.find((item) => item.selected)).toMatchObject({
      id: created,
      generation: 5,
    });
    const started = (await rpc("startTrace", {
      thread: "t1",
      board: created,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(started.board).toBe(created);
    await rpc("stopTrace", {
      thread: "t1",
      board: created,
      session: started.session,
    });
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("reopened panel keeps its local attempt separate from the server binding generation", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    await rpc("openBoard", { thread: "t1", board: C.id, generation: 3 });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "boardState" || method === "confirmPanel") {
        return rpc(method, input);
      }
      return rpc(method, input);
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function App() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(C.id));
    // The confirmed binding generation is used, not the local attempt number.
    expect(state?.generation).toBe(3);
    await act(async () => {
      await state!.switchBoard(B.id);
    });
    expect(state?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    // The confirmed binding generation advances once for the real change.
    expect(state?.generation).toBe(4);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("two delayed old-panel Opens cannot overwrite a remounted panel choice", async () => {
  let holdCount = 0;
  let arrivals = 0;
  const releases: (() => void)[] = [];
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdCount > 0) {
          holdCount--;
          arrivals++;
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t1", "B");
    const C = await createMap(host.harness, "t1", "C");
    const D = await createMap(host.harness, "t1", "D");
    await rpc("openBoard", { thread: "t1", board: A.id, generation: 3 });
    hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
      rpc(method, input),
    );
    const report = () => {};
    const stopRef = { current: async () => {} };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    function OldPanel() {
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const firstView = await mount(createElement(OldPanel));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    expect(first?.generation).toBe(3);
    holdCount = 2;
    let oldB!: Promise<void>;
    let oldC!: Promise<void>;
    await act(async () => {
      oldB = first!.switchBoard(B.id);
    });
    await vi.waitFor(() => expect(arrivals).toBe(1));
    await act(async () => {
      oldC = first!.switchBoard(C.id);
    });
    await vi.waitFor(() => expect(arrivals).toBe(2));
    await firstView.cleanup();

    let second: ReturnType<typeof usePanelBoards> | undefined;
    function NewPanel() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const secondView = await mount(createElement(NewPanel));
    await vi.waitFor(() => expect(second?.board).toBe(A.id));
    expect(second?.generation).toBe(3);
    await act(async () => {
      await second!.switchBoard(D.id);
    });
    expect(second?.board).toBe(D.id);
    expect(second?.generation).toBe(4);
    expect(await rpc("boardFor", "t1")).toBe(D.id);

    await act(async () => {
      for (const release of releases) release();
      await oldB;
      await oldC;
    });
    expect(second?.board).toBe(D.id);
    expect(second?.generation).toBe(4);
    expect(await rpc("boardFor", "t1")).toBe(D.id);
    const listed = (await rpc("boards", "t1")) as {
      id: string;
      selected: boolean;
      generation: number;
    }[];
    expect(listed.find((item) => item.selected)).toMatchObject({
      id: D.id,
      generation: 4,
    });
    const trace = (await rpc("startTrace", {
      thread: "t1",
      board: D.id,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(trace.board).toBe(D.id);
    await rpc("stopTrace", {
      thread: "t1",
      board: D.id,
      session: trace.session,
    });
    for (const stale of [B, C]) {
      await expect(
        rpc("startTrace", {
          thread: "t1",
          board: stale.id,
          panel: crypto.randomUUID(),
        }),
      ).rejects.toThrow(/Select this map/);
    }
    await secondView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("useTrace retries stopping a recording after a failed Stop before switching", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    const neighbour = (await rpc("startTrace", {
      thread: "t3",
      board: C.id,
      panel: crypto.randomUUID(),
    })) as { board: string; panel: string; session: string };
    let failStop = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { board?: string; thread?: string };
      if (method === "stopTrace" && args.board === A.id && failStop) {
        failStop = false;
        throw Error("Stop reply lost");
      }
      if (method === "openBoard" && args.thread === "t1") {
        const sessions = (await rpc("sessions", {
          thread: "t1",
          board: A.id,
        })) as { ended: number | null }[];
        expect(sessions.every((session) => session.ended !== null)).toBe(true);
      }
      return rpc(method, input);
    });
    const errors: unknown[] = [];
    const report = (error: unknown) => errors.push(error);
    let state: ReturnType<typeof usePanelBoards> | undefined;
    let trace: ReturnType<typeof useTrace> | undefined;
    function App() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      trace = useTrace(
        "t1",
        state.board ?? "",
        report,
        state.panel,
        undefined,
        state.knownBoards,
      );
      stopRef.current = trace.stopOwn;
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    await act(async () => {
      await trace!.control("start");
    });
    await vi.waitFor(() => expect(trace?.recording?.session).toBeDefined());
    const recording = trace!.recording!;
    await act(async () => {
      await state!.switchBoard(B.id);
    });
    expect(state?.board).toBe(A.id);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    expect(trace?.recording?.session).toBe(recording.session);
    expect(
      errors.some(
        (error) =>
          error instanceof Error && /Stop reply lost/.test(error.message),
      ),
    ).toBe(true);
    const sessionsA = (await rpc("sessions", {
      thread: "t1",
      board: A.id,
    })) as { id: string; ended: number | null }[];
    expect(sessionsA).toMatchObject([{ id: recording.session, ended: null }]);
    // The second switch retries Stop and opens B only after A ended.
    await act(async () => {
      await state!.switchBoard(B.id);
    });
    expect(state?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: recording.session, ended: expect.any(Number) }]);
    expect(trace?.recording).toBeUndefined();
    const sessionsC = (await rpc("sessions", {
      thread: "t3",
      board: C.id,
    })) as { id: string; ended: number | null }[];
    expect(sessionsC).toMatchObject([{ id: neighbour.session, ended: null }]);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("useTrace recovers a lost startTrace reply and stops A before binding B", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    const neighbour = (await rpc("startTrace", {
      thread: "t3",
      board: C.id,
      panel: crypto.randomUUID(),
    })) as { board: string; panel: string; session: string };
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let accepted!: () => void;
    const startedOnServer = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    let lostStart = true;
    let recording:
      { board: string; panel: string; session: string } | undefined;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { board?: string; thread?: string };
      if (method === "startTrace" && args.board === A.id && lostStart) {
        lostStart = false;
        recording = (await rpc(method, input)) as typeof recording;
        accepted();
        await startGate;
        throw Error("Start reply lost");
      }
      if (method === "openBoard" && args.thread === "t1") {
        const sessions = (await rpc("sessions", {
          thread: "t1",
          board: A.id,
        })) as { ended: number | null }[];
        expect(sessions.every((session) => session.ended !== null)).toBe(true);
      }
      return rpc(method, input);
    });
    const report = () => {};
    let state: ReturnType<typeof usePanelBoards> | undefined;
    let trace: ReturnType<typeof useTrace> | undefined;
    function App() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      trace = useTrace(
        "t1",
        state.board ?? "",
        report,
        state.panel,
        undefined,
        state.knownBoards,
      );
      stopRef.current = trace.stopOwn;
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    let starting!: Promise<void>;
    await act(async () => {
      starting = trace!.control("start");
    });
    await startedOnServer;
    let switching!: Promise<void>;
    await act(async () => {
      switching = state!.switchBoard(B.id);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    expect(state?.board).toBe(A.id);
    await act(async () => {
      releaseStart();
      await switching;
      await starting;
    });
    expect(state?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: recording!.session, ended: expect.any(Number) }]);
    expect(trace?.recording).toBeUndefined();
    const rows = host.bb.storage
      .database()
      .prepare("SELECT count(*) AS n FROM trace_events WHERE session=?")
      .get(recording!.session) as { n: number };
    expect(rows.n).toBe(1);
    const sessionsC = (await rpc("sessions", {
      thread: "t3",
      board: C.id,
    })) as { id: string; ended: number | null }[];
    expect(sessionsC).toMatchObject([{ id: neighbour.session, ended: null }]);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("useTrace does not adopt or stop another panel's recording on the same map", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t3", "B");
    await rpc("openBoard", { thread: "t2", board: A.id });
    let holdStart = true;
    let firstPanel = "";
    let arrived!: () => void;
    const held = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "startTrace" && holdStart) {
        holdStart = false;
        firstPanel = (input as { panel: string }).panel;
        arrived();
        await gate;
      }
      return rpc(method, input);
    });
    const report = () => {};
    let state: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    function FirstPanel() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        state.board ?? "",
        report,
        state.panel,
        state.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      return null;
    }
    let secondTrace: ReturnType<typeof useTrace> | undefined;
    const secondPanel = crypto.randomUUID();
    function SecondPanel() {
      secondTrace = useTrace("t2", A.id, report, secondPanel);
      return null;
    }
    const firstView = await mount(createElement(FirstPanel));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    const secondView = await mount(createElement(SecondPanel));
    let starting!: Promise<void>;
    await act(async () => {
      starting = firstTrace!.control("start");
    });
    await held;
    await act(async () => {
      await secondTrace!.control("start");
    });
    await vi.waitFor(() => expect(secondTrace?.recording).toBeDefined());
    const foreign = secondTrace!.recording!;
    expect(foreign.panel).not.toBe(firstPanel);
    release();
    await act(async () => {
      await starting;
    });
    expect(firstTrace?.recording).toBeUndefined();
    expect(firstTrace?.error).toMatch(/Already recording/);
    await act(async () => {
      await state!.switchBoard(B.id);
    });
    expect(state?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    await expect(
      rpc("stopTrace", {
        thread: "t2",
        board: A.id,
        session: foreign.session,
        panel: firstPanel,
      }),
    ).rejects.toThrow(/another panel/);
    const sessions = (await rpc("sessions", {
      thread: "t2",
      board: A.id,
    })) as { id: string; ended: number | null; panel: string | null }[];
    expect(sessions).toMatchObject([
      { id: foreign.session, ended: null, panel: foreign.panel },
    ]);
    expect(secondTrace?.recording?.session).toBe(foreign.session);
    await firstView.cleanup();
    await secondView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a recording start during a delayed switch is rejected and leaves A unrecorded", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t3", "B");
    let holdOpen = true;
    let arrived!: () => void;
    const openHeld = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "openBoard" && args.thread === "t1" && holdOpen) {
        holdOpen = false;
        arrived();
        await openGate;
      }
      return rpc(method, input);
    });
    const report = () => {};
    let state: ReturnType<typeof usePanelBoards> | undefined;
    let trace: ReturnType<typeof useTrace> | undefined;
    function App() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      trace = useTrace(
        "t1",
        state.board ?? "",
        report,
        state.panel,
        state.switchingRef,
      );
      stopRef.current = trace.stopOwn;
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    let switching!: Promise<void>;
    await act(async () => {
      switching = state!.switchBoard(B.id);
    });
    await openHeld;
    expect(state?.board).toBe(A.id);
    expect(trace?.switching).toBe(true);
    await act(async () => {
      await trace!.control("start");
    });
    expect(trace?.recording).toBeUndefined();
    expect(trace?.error).toMatch(/switching/i);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
    await act(async () => {
      releaseOpen();
      await switching;
    });
    expect(state?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    expect(trace?.switching).toBe(false);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
    await expect(
      rpc("startTrace", {
        thread: "t1",
        board: A.id,
        panel: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/Select this map/);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("startTrace is rejected while the server-side map switch is in flight", async () => {
  let holdGet = false;
  let arrived!: () => void;
  const held = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let releaseGet!: () => void;
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet) {
          holdGet = false;
          arrived();
          await new Promise<void>((resolve) => {
            releaseGet = resolve;
          });
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t3", "B");
    holdGet = true;
    const opening = rpc("openBoard", {
      thread: "t1",
      board: B.id,
      generation: 1,
    });
    await held;
    await expect(
      rpc("startTrace", {
        thread: "t1",
        board: A.id,
        panel: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/switching/i);
    releaseGet();
    await expect(opening).resolves.toMatchObject({
      id: B.id,
      selected: true,
    });
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings")
        .get(),
    ).toEqual({ n: 0 });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a late closed-panel registration cannot remove the new panel's right to switch", async () => {
  let holdGet = false;
  let arrived!: () => void;
  const held = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let releaseGet!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGet = resolve;
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet) {
          holdGet = false;
          arrived();
          await gate;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t3", "B");
    let p1Done!: () => void;
    const p1Settled = new Promise<void>((resolve) => {
      p1Done = resolve;
    });
    let firstState = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const result = rpc(method, input);
      if (method === "boardState" && firstState) {
        firstState = false;
        result.then(
          () => p1Done(),
          () => p1Done(),
        );
      }
      return result;
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    function OldPanel() {
      usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    holdGet = true;
    const oldView = await mount(createElement(OldPanel));
    await held;
    await oldView.cleanup();
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function NewPanel() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const newView = await mount(createElement(NewPanel));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    await vi.waitFor(() => expect(state?.maps).toHaveLength(2));
    releaseGet();
    await p1Settled;
    await act(async () => {
      await state!.switchBoard(B.id);
    });
    expect(state?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    await act(async () => {
      await state!.newBoard();
    });
    const created = state!.board!;
    expect(created).not.toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(created);
    const listed = (await rpc("boardState", {
      thread: "t1",
      panel: "11111111-1111-4111-8111-111111111111",
    })) as { board: string | null; boards: { selected: boolean }[] };
    expect(listed.board).toBe(created);
    expect(listed.boards.find((item) => item.selected)?.selected).toBe(true);
    await newView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a delayed old Open cannot race the remounted panel's ordered snapshot", async () => {
  let holdCount = 0;
  let arrivals = 0;
  const releases: (() => void)[] = [];
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdCount > 0) {
          holdCount--;
          arrivals++;
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    await rpc("openBoard", { thread: "t1", board: A.id, generation: 3 });
    hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
      rpc(method, input),
    );
    const report = () => {};
    const stopRef = { current: async () => {} };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    function OldPanel() {
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const oldView = await mount(createElement(OldPanel));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    holdCount = 1;
    let oldB!: Promise<void>;
    await act(async () => {
      oldB = first!.switchBoard(B.id);
    });
    await vi.waitFor(() => expect(arrivals).toBe(1));
    await oldView.cleanup();
    let second: ReturnType<typeof usePanelBoards> | undefined;
    function NewPanel() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    holdCount = 1;
    const newView = await mount(createElement(NewPanel));
    await vi.waitFor(() => expect(arrivals).toBe(2));
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    releases[0]();
    await act(async () => {
      await oldB;
    });
    const bound = await rpc("boardFor", "t1");
    expect([A.id, B.id]).toContain(bound);
    await act(async () => {
      releases[1]();
    });
    await vi.waitFor(() => expect(second?.board).toBe(bound));
    await vi.waitFor(() => expect(second?.maps).toHaveLength(2));
    expect(await rpc("boardFor", "t1")).toBe(bound);
    const listed = (await rpc("boardState", {
      thread: "t1",
      panel: "22222222-2222-4222-8222-222222222222",
    })) as {
      board: string | null;
      boards: { id: string; selected: boolean }[];
    };
    expect(listed.board).toBe(bound);
    expect(listed.boards.find((item) => item.selected)?.id).toBe(bound);
    const trace = (await rpc("startTrace", {
      thread: "t1",
      board: bound!,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(trace.board).toBe(bound);
    await rpc("stopTrace", {
      thread: "t1",
      board: bound!,
      session: trace.session,
    });
    const stale = bound === A.id ? B.id : A.id;
    await expect(
      rpc("startTrace", {
        thread: "t1",
        board: stale,
        panel: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/Select this map/);
    await newView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a failed newer Open does not let an older delayed Open apply later", async () => {
  let holdB = false;
  let bArrived!: () => void;
  const bHeld = new Promise<void>((resolve) => {
    bArrived = resolve;
  });
  let releaseB!: () => void;
  const bGate = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  let failC = false;
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1") {
          if (holdB) {
            holdB = false;
            bArrived();
            await bGate;
          }
          if (failC) {
            failC = false;
            throw Error("C lookup failed");
          }
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
      rpc(method, input),
    );
    const report = () => {};
    const stopRef = { current: async () => {} };
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function App() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    holdB = true;
    let oldB!: Promise<void>;
    await act(async () => {
      oldB = state!.switchBoard(B.id);
    });
    await bHeld;
    failC = true;
    await act(async () => {
      await state!.switchBoard(C.id);
    });
    expect(state?.board).toBe(A.id);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    releaseB();
    await act(async () => {
      await oldB;
    });
    expect(state?.board).toBe(A.id);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    const listed = (await rpc("boardState", {
      thread: "t1",
      panel: "33333333-3333-4333-8333-333333333333",
    })) as {
      board: string | null;
      boards: { id: string; selected: boolean }[];
    };
    expect(listed.board).toBe(A.id);
    expect(listed.boards.find((item) => item.selected)?.id).toBe(A.id);
    const trace = (await rpc("startTrace", {
      thread: "t1",
      board: A.id,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(trace.board).toBe(A.id);
    await rpc("stopTrace", {
      thread: "t1",
      board: A.id,
      session: trace.session,
    });
    await expect(
      rpc("startTrace", {
        thread: "t1",
        board: B.id,
        panel: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/Select this map/);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a late boardState response cannot overwrite the latest selected map", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    await rpc("openBoard", { thread: "t1", board: A.id, generation: 3 });
    let holdB = false;
    let arrived!: () => void;
    const held = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const result = await rpc(method, input);
      if (
        method === "boardState" &&
        holdB &&
        (result as { board?: string }).board === B.id
      ) {
        holdB = false;
        arrived();
        await gate;
      }
      return result;
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function App() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    holdB = true;
    let switchB!: Promise<void>;
    await act(async () => {
      switchB = state!.switchBoard(B.id);
    });
    await held;
    await vi.waitFor(() => expect(state?.board).toBe(B.id));
    await act(async () => {
      await state!.switchBoard(C.id);
    });
    expect(state?.board).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    release();
    await act(async () => {
      await switchB;
    });
    expect(state?.board).toBe(C.id);
    expect(state?.maps.find((item) => item.selected)?.id).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    const trace = (await rpc("startTrace", {
      thread: "t1",
      board: C.id,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(trace.board).toBe(C.id);
    await rpc("stopTrace", {
      thread: "t1",
      board: C.id,
      session: trace.session,
    });
    await expect(
      rpc("startTrace", {
        thread: "t1",
        board: B.id,
        panel: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/Select this map/);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a late delivered older Open cannot beat a newer Open choice", async () => {
  let holdGet = false;
  let getArrived!: () => void;
  const getHeld = new Promise<void>((resolve) => {
    getArrived = resolve;
  });
  let releaseGet!: () => void;
  const getGate = new Promise<void>((resolve) => {
    releaseGet = resolve;
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet) {
          holdGet = false;
          getArrived();
          await getGate;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    await rpc("openBoard", { thread: "t1", board: A.id, generation: 3 });
    let holdBRequest = false;
    let bArrived!: () => void;
    const bHeld = new Promise<void>((resolve) => {
      bArrived = resolve;
    });
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { board?: string };
      if (method === "openBoard" && args.board === B.id && holdBRequest) {
        holdBRequest = false;
        bArrived();
        await bGate;
      }
      return rpc(method, input);
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function App() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    expect(state?.generation).toBe(3);
    holdBRequest = true;
    let switchB!: Promise<void>;
    await act(async () => {
      switchB = state!.switchBoard(B.id);
    });
    await bHeld;
    holdGet = true;
    let switchC!: Promise<void>;
    await act(async () => {
      switchC = state!.switchBoard(C.id);
    });
    await getHeld;
    releaseB();
    await act(async () => {
      await switchB;
    });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    releaseGet();
    await act(async () => {
      await switchC;
    });
    expect(state?.board).toBe(C.id);
    expect(state?.maps.find((item) => item.selected)?.id).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    const trace = (await rpc("startTrace", {
      thread: "t1",
      board: C.id,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(trace.board).toBe(C.id);
    await rpc("stopTrace", {
      thread: "t1",
      board: C.id,
      session: trace.session,
    });
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a delayed initial registration cannot take control from the live panel", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t3", "B");
    let holdFirst = true;
    let arrived!: () => void;
    const held = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let done!: () => void;
    const settled = new Promise<void>((resolve) => {
      done = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "boardState" && holdFirst) {
        holdFirst = false;
        arrived();
        await gate;
        const result = await rpc(method, input);
        done();
        return result;
      }
      return rpc(method, input);
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    function OldPanel() {
      usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const oldView = await mount(createElement(OldPanel));
    await held;
    await oldView.cleanup();
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function NewPanel() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const newView = await mount(createElement(NewPanel));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    await vi.waitFor(() => expect(state?.maps).toHaveLength(2));
    release();
    await settled;
    await act(async () => {
      await state!.switchBoard(B.id);
    });
    expect(state?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    await act(async () => {
      await state!.newBoard();
    });
    const created = state!.board!;
    expect(created).not.toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(created);
    const listed = (await rpc("boardState", {
      thread: "t1",
      panel: "44444444-4444-4444-8444-444444444444",
    })) as {
      board: string | null;
      boards: { id: string; selected: boolean }[];
    };
    expect(listed.board).toBe(created);
    expect(listed.boards.find((item) => item.selected)?.id).toBe(created);
    await newView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a next Open rejected before the server still cancels an earlier delayed Open", async () => {
  let holdGet = false;
  let getArrived!: () => void;
  const getHeld = new Promise<void>((resolve) => {
    getArrived = resolve;
  });
  let releaseGet!: () => void;
  const getGate = new Promise<void>((resolve) => {
    releaseGet = resolve;
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet) {
          holdGet = false;
          getArrived();
          await getGate;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    await rpc("openBoard", { thread: "t1", board: A.id, generation: 3 });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { board?: string };
      if (method === "openBoard" && args.board === C.id)
        throw Error("C lost before server");
      return rpc(method, input);
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function App() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    expect(state?.generation).toBe(3);
    holdGet = true;
    let switchB!: Promise<void>;
    await act(async () => {
      switchB = state!.switchBoard(B.id);
    });
    await getHeld;
    await act(async () => {
      await state!.switchBoard(C.id);
    });
    expect(state?.board).toBe(A.id);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    releaseGet();
    await act(async () => {
      await switchB;
    });
    expect(state?.board).toBe(A.id);
    expect(state?.maps.find((item) => item.selected)?.id).toBe(A.id);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    const trace = (await rpc("startTrace", {
      thread: "t1",
      board: A.id,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(trace.board).toBe(A.id);
    await rpc("stopTrace", {
      thread: "t1",
      board: A.id,
      session: trace.session,
    });
    await expect(
      rpc("startTrace", {
        thread: "t1",
        board: B.id,
        panel: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/Select this map/);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("losing the local key lets a live server register a new panel and create a new ID", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    await rpc("openBoard", { thread: "t1", board: A.id, generation: 3 });
    let holdOld = true;
    let oldArrived!: () => void;
    const oldHeld = new Promise<void>((resolve) => {
      oldArrived = resolve;
    });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { board?: string };
      if (method === "openBoard" && args.board === C.id && holdOld) {
        holdOld = false;
        oldArrived();
        await oldGate;
      }
      return rpc(method, input);
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    let oldState: ReturnType<typeof usePanelBoards> | undefined;
    function OldPanel() {
      oldState = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const oldView = await mount(createElement(OldPanel));
    await vi.waitFor(() => expect(oldState?.board).toBe(A.id));
    let oldC!: Promise<void>;
    await act(async () => {
      oldC = oldState!.switchBoard(C.id);
    });
    await oldHeld;
    await oldView.cleanup();
    dom.window.localStorage.removeItem("flux.panelOrder");
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function NewPanel() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const newView = await mount(createElement(NewPanel));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    await vi.waitFor(() => expect(state?.maps).toHaveLength(3));
    await act(async () => {
      await state!.switchBoard(B.id);
    });
    expect(state?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    await act(async () => {
      await state!.newBoard();
    });
    const created = state!.board!;
    expect(created).not.toBe(A.id);
    expect(created).not.toBe(B.id);
    expect(created).not.toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(created);
    const listed = (await rpc("boardState", {
      thread: "t1",
      panel: "55555555-5555-4555-8555-555555555555",
    })) as {
      board: string | null;
      boards: { id: string; selected: boolean }[];
    };
    expect(listed.board).toBe(created);
    expect(listed.boards.find((item) => item.selected)?.id).toBe(created);
    releaseOld();
    await act(async () => {
      await oldC;
    });
    expect(state?.board).toBe(created);
    expect(await rpc("boardFor", "t1")).toBe(created);
    const trace = (await rpc("startTrace", {
      thread: "t1",
      board: created,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(trace.board).toBe(created);
    await rpc("stopTrace", {
      thread: "t1",
      board: created,
      session: trace.session,
    });
    await expect(
      rpc("startTrace", {
        thread: "t1",
        board: C.id,
        panel: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/Select this map/);
    await newView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a late confirmation from a closed panel cannot take the thread back", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    await rpc("openBoard", { thread: "t1", board: A.id, generation: 3 });
    let holdConfirm = true;
    let confirmArrived!: () => void;
    const confirmHeld = new Promise<void>((resolve) => {
      confirmArrived = resolve;
    });
    let releaseConfirm!: () => void;
    const confirmGate = new Promise<void>((resolve) => {
      releaseConfirm = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "confirmPanel" && holdConfirm) {
        holdConfirm = false;
        confirmArrived();
        await confirmGate;
      }
      return rpc(method, input);
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    function OldPanel() {
      usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const oldView = await mount(createElement(OldPanel));
    await confirmHeld;
    await oldView.cleanup();
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function NewPanel() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const newView = await mount(createElement(NewPanel));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    await act(async () => {
      releaseConfirm();
    });
    await act(async () => {
      await state!.switchBoard(B.id);
    });
    expect(state?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    await act(async () => {
      await state!.newBoard();
    });
    const created = state!.board!;
    expect(created).not.toBe(A.id);
    expect(created).not.toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(created);
    const listed = (await rpc("boardState", {
      thread: "t1",
      panel: "66666666-6666-4666-8666-666666666666",
    })) as {
      board: string | null;
      boards: { id: string; selected: boolean }[];
    };
    expect(listed.board).toBe(created);
    expect(listed.boards.find((item) => item.selected)?.id).toBe(created);
    const trace = (await rpc("startTrace", {
      thread: "t1",
      board: created,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(trace.board).toBe(created);
    await rpc("stopTrace", {
      thread: "t1",
      board: created,
      session: trace.session,
    });
    await newView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a delayed Rename does not cancel the pending Open or New", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    await rpc("openBoard", { thread: "t1", board: A.id, generation: 3 });
    let holdRename = true;
    let renameArrived!: () => void;
    const renameHeld = new Promise<void>((resolve) => {
      renameArrived = resolve;
    });
    let releaseRename!: () => void;
    const renameGate = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    let holdStop = true;
    let stopArrived!: () => void;
    const stopHeld = new Promise<void>((resolve) => {
      stopArrived = resolve;
    });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "renameBoard" && holdRename) {
        holdRename = false;
        const result = await rpc(method, input);
        renameArrived();
        await renameGate;
        return result;
      }
      if (method === "stopTrace" && holdStop) {
        holdStop = false;
        const result = await rpc(method, input);
        stopArrived();
        await stopGate;
        return result;
      }
      return rpc(method, input);
    });
    const report = () => {};
    let state: ReturnType<typeof usePanelBoards> | undefined;
    let trace: ReturnType<typeof useTrace> | undefined;
    function App() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      trace = useTrace(
        "t1",
        state.board ?? "",
        report,
        state.panel,
        state.switchingRef,
      );
      stopRef.current = trace.stopOwn;
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    expect(state?.generation).toBe(3);
    await act(async () => {
      await trace!.control("start");
    });
    await vi.waitFor(() => expect(trace?.recording).toBeDefined());
    const recording = trace!.recording!;
    let renaming!: Promise<void>;
    await act(async () => {
      renaming = state!.renameBoard("Renamed map");
    });
    await renameHeld;
    let switching!: Promise<void>;
    await act(async () => {
      switching = state!.switchBoard(B.id);
    });
    await stopHeld;
    await act(async () => {
      releaseRename();
      await renaming;
    });
    expect(state?.board).toBe(A.id);
    expect(state?.maps.find((item) => item.id === A.id)?.name).toBe(
      "Renamed map",
    );
    await act(async () => {
      releaseStop();
      await switching;
    });
    expect(state?.board).toBe(B.id);
    expect(state?.generation).toBe(4);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    expect(state?.maps.find((item) => item.selected)?.id).toBe(B.id);
    expect(trace?.recording).toBeUndefined();
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: recording.session, ended: expect.any(Number) }]);
    const traceB = (await rpc("startTrace", {
      thread: "t1",
      board: B.id,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(traceB.board).toBe(B.id);
    await rpc("stopTrace", {
      thread: "t1",
      board: B.id,
      session: traceB.session,
    });
    await act(async () => {
      await state!.newBoard();
    });
    const created = state!.board!;
    expect(created).not.toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(created);
    expect(state?.maps.find((item) => item.selected)?.id).toBe(created);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a delayed Rename does not cancel the pending New map", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    await rpc("openBoard", { thread: "t1", board: A.id, generation: 3 });
    let holdRename = true;
    let renameArrived!: () => void;
    const renameHeld = new Promise<void>((resolve) => {
      renameArrived = resolve;
    });
    let releaseRename!: () => void;
    const renameGate = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    let holdStop = true;
    let stopArrived!: () => void;
    const stopHeld = new Promise<void>((resolve) => {
      stopArrived = resolve;
    });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "renameBoard" && holdRename) {
        holdRename = false;
        const result = await rpc(method, input);
        renameArrived();
        await renameGate;
        return result;
      }
      if (method === "stopTrace" && holdStop) {
        holdStop = false;
        const result = await rpc(method, input);
        stopArrived();
        await stopGate;
        return result;
      }
      return rpc(method, input);
    });
    const report = () => {};
    let state: ReturnType<typeof usePanelBoards> | undefined;
    let trace: ReturnType<typeof useTrace> | undefined;
    function App() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      trace = useTrace(
        "t1",
        state.board ?? "",
        report,
        state.panel,
        state.switchingRef,
      );
      stopRef.current = trace.stopOwn;
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    expect(state?.generation).toBe(3);
    await act(async () => {
      await trace!.control("start");
    });
    await vi.waitFor(() => expect(trace?.recording).toBeDefined());
    const recording = trace!.recording!;
    let renaming!: Promise<void>;
    await act(async () => {
      renaming = state!.renameBoard("Renamed map");
    });
    await renameHeld;
    let creating!: Promise<void>;
    await act(async () => {
      creating = state!.newBoard();
    });
    await stopHeld;
    await act(async () => {
      releaseRename();
      await renaming;
    });
    expect(state?.board).toBe(A.id);
    expect(state?.maps.find((item) => item.id === A.id)?.name).toBe(
      "Renamed map",
    );
    await act(async () => {
      releaseStop();
      await creating;
    });
    const created = state!.board!;
    expect(created).not.toBe(A.id);
    expect(state?.generation).toBe(4);
    expect(await rpc("boardFor", "t1")).toBe(created);
    expect(state?.maps.find((item) => item.selected)?.id).toBe(created);
    expect(trace?.recording).toBeUndefined();
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: recording.session, ended: expect.any(Number) }]);
    const traceNew = (await rpc("startTrace", {
      thread: "t1",
      board: created,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(traceNew.board).toBe(created);
    await rpc("stopTrace", {
      thread: "t1",
      board: created,
      session: traceNew.session,
    });
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("panel confirmation returns the state read after an older Open completes", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    await rpc("openBoard", { thread: "t1", board: A.id, generation: 3 });
    let holdOldOpen = false;
    let oldArrived!: () => void;
    const oldHeld = new Promise<void>((resolve) => {
      oldArrived = resolve;
    });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let holdConfirm = false;
    let confirmArrived!: () => void;
    const confirmHeld = new Promise<void>((resolve) => {
      confirmArrived = resolve;
    });
    let releaseConfirm!: () => void;
    const confirmGate = new Promise<void>((resolve) => {
      releaseConfirm = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { board?: string };
      if (method === "openBoard" && args.board === B.id && holdOldOpen) {
        holdOldOpen = false;
        oldArrived();
        await oldGate;
      }
      if (method === "confirmPanel" && holdConfirm) {
        holdConfirm = false;
        confirmArrived();
        await confirmGate;
      }
      return rpc(method, input);
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    function OldPanel() {
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const oldView = await mount(createElement(OldPanel));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    holdOldOpen = true;
    let oldB!: Promise<void>;
    await act(async () => {
      oldB = first!.switchBoard(B.id);
    });
    await oldHeld;
    await oldView.cleanup();
    holdConfirm = true;
    let second: ReturnType<typeof usePanelBoards> | undefined;
    function NewPanel() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const newView = await mount(createElement(NewPanel));
    await confirmHeld;
    releaseOld();
    await act(async () => {
      await oldB;
    });
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    await act(async () => {
      releaseConfirm();
    });
    await vi.waitFor(() => expect(second?.board).toBe(B.id));
    expect(second?.board).toBe(B.id);
    expect(second?.maps.find((item) => item.selected)?.id).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    const listed = (await rpc("boardState", {
      thread: "t1",
      panel: "77777777-7777-4777-8777-777777777777",
    })) as {
      board: string | null;
      boards: { id: string; selected: boolean }[];
    };
    expect(listed.board).toBe(B.id);
    expect(listed.boards.find((item) => item.selected)?.id).toBe(B.id);
    const trace = (await rpc("startTrace", {
      thread: "t1",
      board: B.id,
      panel: crypto.randomUUID(),
    })) as { board: string; session: string };
    expect(trace.board).toBe(B.id);
    await rpc("stopTrace", {
      thread: "t1",
      board: B.id,
      session: trace.session,
    });
    await newView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("two live panels of one thread keep control after confirmation and after closing the newer panel", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t1", "B");
    const C = await createMap(host.harness, "t1", "C");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const closing: Promise<unknown>[] = [];
    hoisted.rpc.call = vi.fn((method: string, input: unknown) => {
      const result = rpc(method, input);
      if (method === "closePanel") closing.push(result);
      return result;
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let second: ReturnType<typeof usePanelBoards> | undefined;
    let third: ReturnType<typeof usePanelBoards> | undefined;
    function First() {
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    function Second() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    function Third() {
      third = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const firstView = await mount(createElement(First));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    const secondView = await mount(createElement(Second));
    await vi.waitFor(() => expect(second?.board).toBe(A.id));
    expect(first?.panel).not.toBe(second?.panel);
    // P2 confirmation does not deprive live P1 of Open/New controls.
    await act(async () => {
      await first!.switchBoard(B.id);
    });
    expect(first?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    await vi.waitFor(() => expect(second?.board).toBe(B.id));
    // P1 switching does not deprive live P2 either.
    await act(async () => {
      await second!.switchBoard(C.id);
    });
    expect(second?.board).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    await vi.waitFor(() => expect(first?.board).toBe(C.id));
    await act(async () => {
      await first!.switchBoard(A.id);
    });
    expect(first?.board).toBe(A.id);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    await vi.waitFor(() => expect(second?.board).toBe(A.id));
    // Closing the newer panel returns control to the surviving live panel.
    await secondView.cleanup();
    await act(async () => {
      await Promise.all(closing);
    });
    await act(async () => {
      await first!.switchBoard(B.id);
    });
    expect(first?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    // Reverse close order: closing the older panel leaves the newer one in control.
    const thirdView = await mount(createElement(Third));
    await vi.waitFor(() => expect(third?.board).toBe(B.id));
    await vi.waitFor(() => expect(first?.maps.length).toBeGreaterThan(0));
    await firstView.cleanup();
    await act(async () => {
      await Promise.all(closing);
    });
    await act(async () => {
      await third!.switchBoard(C.id);
    });
    expect(third?.board).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    await thirdView.cleanup();
    await act(async () => {
      await Promise.all(closing);
    });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each(["open", "new"] as const)(
  "two real panels of one thread keep the owner's recording control after %s while B data stays out of A",
  async (action) => {
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    try {
      const A = await createMap(host.harness, "t1", "A");
      const B = await createMap(host.harness, "t2", "B");
      const C = await createMap(host.harness, "t3", "C");
      await rpc("openBoard", { thread: "t1", board: A.id });
      hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
        rpc(method, input),
      );
      const errors: string[] = [];
      const report = (error: unknown) => {
        if (error) errors.push(String(error));
      };
      let firstState: ReturnType<typeof usePanelBoards> | undefined;
      let secondState: ReturnType<typeof usePanelBoards> | undefined;
      let firstTrace: ReturnType<typeof useTrace> | undefined;
      let secondTrace: ReturnType<typeof useTrace> | undefined;
      function First() {
        const stopRef = useRef<() => Promise<void>>(async () => {});
        firstState = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        firstTrace = useTrace(
          "t1",
          firstState.board ?? "",
          report,
          firstState.panel,
          firstState.switchingRef,
        );
        stopRef.current = firstTrace.stopOwn;
        return null;
      }
      function Second() {
        const stopRef = useRef<() => Promise<void>>(async () => {});
        secondState = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        secondTrace = useTrace(
          "t1",
          secondState.board ?? "",
          report,
          secondState.panel,
          secondState.switchingRef,
        );
        stopRef.current = secondTrace.stopOwn;
        return null;
      }
      const firstView = await mount(createElement(First));
      await vi.waitFor(() => expect(firstState?.board).toBe(A.id));
      const secondView = await mount(createElement(Second));
      await vi.waitFor(() => expect(secondState?.board).toBe(A.id));
      await act(async () => {
        await firstTrace!.control("start");
      });
      await vi.waitFor(() => expect(firstTrace?.recording).toBeDefined());
      const recording = firstTrace!.recording!;
      expect(recording.panel).toBe(firstState!.panel);
      expect(recording.board).toBe(A.id);
      // The second panel switches the shared thread to B or creates a new map.
      await act(async () => {
        if (action === "open") await secondState!.switchBoard(B.id);
        else await secondState!.newBoard();
      });
      const target = action === "open" ? B.id : secondState!.board!;
      expect(secondState?.board).toBe(target);
      expect(await rpc("boardFor", "t1")).toBe(target);
      // Notification moves the owner's panel view and list to the same map.
      await vi.waitFor(() => expect(firstState?.board).toBe(target));
      expect(firstState?.maps.find((item) => item.selected)?.id).toBe(target);
      expect(secondState?.maps.find((item) => item.selected)?.id).toBe(target);
      // The neighbour did not stop the recording, and unbound Sessions stay closed.
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT id,ended FROM recordings WHERE board=?")
          .all(A.id),
      ).toEqual([{ id: recording.session, ended: null }]);
      await expect(
        rpc("sessions", { thread: "t1", board: A.id }),
      ).rejects.toThrow(/Select this map/);
      await expect(
        rpc("stopTrace", {
          thread: "t1",
          board: A.id,
          session: recording.session,
          panel: secondState!.panel,
        }),
      ).rejects.toThrow(/Select this map|another panel/);
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT id,ended FROM recordings WHERE board=?")
          .all(A.id),
      ).toEqual([{ id: recording.session, ended: null }]);
      // Another recording on the target receives its own marker; A must not.
      await act(async () => {
        await secondTrace!.control("start");
      });
      await vi.waitFor(() => expect(secondTrace?.recording).toBeDefined());
      const targetRecording = secondTrace!.recording!;
      const marker = "TARGET_ONLY_MARKER_" + action + "_7731";
      secondTrace!.emit?.("frame", { marker });
      await vi.waitFor(() => {
        const rows = host.bb.storage
          .database()
          .prepare("SELECT body FROM trace_events WHERE session=?")
          .all(targetRecording.session) as { body: string }[];
        expect(rows.some((row) => row.body.includes(marker))).toBe(true);
      });
      expect(firstTrace?.emit).toBeUndefined();
      const watched = hoisted.rpc.call.mock.calls.length;
      await act(async () => {
        await secondTrace!.stopOwn();
      });
      expect(secondTrace?.recording).toBeUndefined();
      // The owner's next UI switch stops A without reading unbound Sessions.
      await act(async () => {
        await firstState!.switchBoard(C.id);
      });
      expect(firstState?.board).toBe(C.id);
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      expect(firstState?.maps.find((item) => item.selected)?.id).toBe(C.id);
      await vi.waitFor(() => expect(secondState?.board).toBe(C.id));
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT id,ended FROM recordings WHERE board=?")
          .all(A.id),
      ).toEqual([{ id: recording.session, ended: expect.any(Number) }]);
      const lateCalls = hoisted.rpc.call.mock.calls.slice(watched);
      expect(
        lateCalls.filter(
          ([method, input]) =>
            method === "sessions" &&
            (input as { board?: string }).board === A.id,
        ),
      ).toEqual([]);
      expect(
        lateCalls.some(
          ([method, input]) =>
            method === "stopTrace" &&
            (input as { board?: string; panel?: string }).board === A.id &&
            (input as { panel?: string }).panel === firstState!.panel,
        ),
      ).toBe(true);
      const aRows = host.bb.storage
        .database()
        .prepare("SELECT body FROM trace_events WHERE session=?")
        .all(recording.session) as { body: string }[];
      expect(JSON.stringify(aRows)).not.toContain(marker);
      expect(errors).toEqual([]);
      await firstView.cleanup();
      await secondView.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test("old Open/New from a closing panel and confirmations cannot steal order from real panels", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let holdOpenB = false;
    let openBArrived!: () => void;
    const openBHeld = new Promise<void>((resolve) => {
      openBArrived = resolve;
    });
    let releaseOpenB!: () => void;
    const openBGate = new Promise<void>((resolve) => {
      releaseOpenB = resolve;
    });
    let holdCreate = false;
    let createArrived!: () => void;
    const createHeld = new Promise<void>((resolve) => {
      createArrived = resolve;
    });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let holdClose = false;
    let closeHeld!: () => void;
    let releaseClose!: () => void;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { board?: string; panel?: string };
      if (method === "openBoard" && args.board === B.id && holdOpenB) {
        holdOpenB = false;
        openBArrived();
        await openBGate;
      }
      if (method === "createBoard" && holdCreate) {
        holdCreate = false;
        createArrived();
        await createGate;
      }
      if (method === "closePanel" && holdClose) {
        holdClose = false;
        closeHeld();
        await new Promise<void>((resolve) => {
          releaseClose = resolve;
        });
      }
      return rpc(method, input);
    });
    const errors: string[] = [];
    const report = (error: unknown) => {
      if (error) errors.push(String(error));
    };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let second: ReturnType<typeof usePanelBoards> | undefined;
    function First() {
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        { current: async () => {} },
      );
      return null;
    }
    function Second() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        { current: async () => {} },
      );
      return null;
    }
    // 1. P2's old Open B is delayed before server; P1 wins C; P2 closes while
    // closePanel is delayed; Open B arrives before closePanel and must stale.
    const firstView = await mount(createElement(First));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    const secondView = await mount(createElement(Second));
    await vi.waitFor(() => expect(second?.board).toBe(A.id));
    holdOpenB = true;
    let openB!: Promise<void>;
    await act(async () => {
      openB = second!.switchBoard(B.id);
    });
    await openBHeld;
    await act(async () => {
      await first!.switchBoard(C.id);
    });
    expect(first?.board).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    holdClose = true;
    const closed = new Promise<void>((resolve) => {
      closeHeld = resolve;
    });
    await secondView.cleanup();
    await closed;
    await act(async () => {
      releaseOpenB();
      await openB;
    });
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    expect(first?.board).toBe(C.id);
    await act(async () => {
      releaseClose();
    });
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    expect(
      ((await rpc("boards", "t1")) as { id: string; selected: boolean }[]).find(
        (item) => item.selected,
      )?.id,
    ).toBe(C.id);

    // 2. P2's old New is delayed before server; P1 wins C; closing P2 then
    // delivering create must not create an extra map.
    const secondView2 = await mount(createElement(Second));
    await vi.waitFor(() => expect(second?.board).toBe(C.id));
    const before = ((await rpc("boards", "t1")) as { id: string }[]).length;
    holdCreate = true;
    let createdOld!: Promise<void>;
    await act(async () => {
      createdOld = second!.newBoard();
    });
    await createHeld;
    await act(async () => {
      await first!.switchBoard(A.id);
    });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    holdClose = true;
    const closed2 = new Promise<void>((resolve) => {
      closeHeld = resolve;
    });
    await secondView2.cleanup();
    await closed2;
    await act(async () => {
      releaseCreate();
      await createdOld;
    });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    expect(((await rpc("boards", "t1")) as { id: string }[]).length).toBe(
      before,
    );
    await act(async () => {
      releaseClose();
    });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    expect(
      ((await rpc("boards", "t1")) as { id: string; selected: boolean }[]).find(
        (item) => item.selected,
      )?.id,
    ).toBe(A.id);
    expect(errors.some((error) => /stale/i.test(error))).toBe(true);
    await firstView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each(["open", "new"] as const)(
  "a new panel confirmation does not cancel a live panel's in-flight %s",
  async (action) => {
    let holdGet = false;
    let getArrived!: () => void;
    const getHeld = new Promise<void>((resolve) => {
      getArrived = resolve;
    });
    let releaseGet!: () => void;
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk({
        get: async ({ threadId }: { threadId: string }) => {
          if (threadId === "t1" && holdGet) {
            holdGet = false;
            getArrived();
            await getGate;
          }
          return makeThreadResponse({ id: threadId, projectId: "p1" });
        },
      }),
    });
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    try {
      const A = await createMap(host.harness, "t1", "A");
      const B = await createMap(host.harness, "t2", "B");
      await rpc("openBoard", { thread: "t1", board: A.id });
      hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
        rpc(method, input),
      );
      const report = () => {};
      let first: ReturnType<typeof usePanelBoards> | undefined;
      let second: ReturnType<typeof usePanelBoards> | undefined;
      function First() {
        first = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          { current: async () => {} },
        );
        return null;
      }
      function Second() {
        second = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          { current: async () => {} },
        );
        return null;
      }
      const firstView = await mount(createElement(First));
      await vi.waitFor(() => expect(first?.board).toBe(A.id));
      holdGet = true;
      let switching!: Promise<void>;
      await act(async () => {
        switching =
          action === "open" ? first!.switchBoard(B.id) : first!.newBoard();
      });
      await getHeld;
      const secondView = await mount(createElement(Second));
      await vi.waitFor(() => expect(second?.board).toBe(A.id));
      releaseGet();
      await act(async () => {
        await switching;
      });
      const target = action === "open" ? B.id : first!.board!;
      expect(target).not.toBe(A.id);
      expect(first?.board).toBe(target);
      expect(await rpc("boardFor", "t1")).toBe(target);
      await vi.waitFor(() => expect(second?.board).toBe(target));
      expect(first?.maps.find((item) => item.selected)?.id).toBe(target);
      expect(second?.maps.find((item) => item.selected)?.id).toBe(target);
      await firstView.cleanup();
      await secondView.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test("a late Open from a closed panel loses to a newer rejected Open and reconcile", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let holdB = false;
    let bArrived!: () => void;
    const bHeld = new Promise<void>((resolve) => {
      bArrived = resolve;
    });
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { board?: string };
      if (method === "openBoard" && args.board === B.id && holdB) {
        holdB = false;
        bArrived();
        await bGate;
      }
      if (method === "openBoard" && args.board === C.id)
        throw Error("C lost before the server");
      return rpc(method, input);
    });
    const report = () => {};
    let state: ReturnType<typeof usePanelBoards> | undefined;
    function App() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        { current: async () => {} },
      );
      return null;
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    holdB = true;
    let oldB!: Promise<void>;
    await act(async () => {
      oldB = state!.switchBoard(B.id);
    });
    await bHeld;
    const oldPanel = state!.panel;
    await view.cleanup();
    let next: ReturnType<typeof usePanelBoards> | undefined;
    function Next() {
      next = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        { current: async () => {} },
      );
      return null;
    }
    const nextView = await mount(createElement(Next));
    await vi.waitFor(() => expect(next?.board).toBe(A.id));
    expect(next?.panel).not.toBe(oldPanel);
    await act(async () => {
      await next!.switchBoard(C.id);
    });
    expect(next?.board).toBe(A.id);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    releaseB();
    await act(async () => {
      await oldB;
    });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    expect(next?.board).toBe(A.id);
    expect(next?.maps.find((item) => item.selected)?.id).toBe(A.id);
    const listed = (await rpc("boardState", {
      thread: "t1",
      panel: crypto.randomUUID(),
    })) as {
      board: string | null;
      boards: { id: string; selected: boolean }[];
    };
    expect(listed.board).toBe(A.id);
    expect(listed.boards.find((item) => item.selected)?.id).toBe(A.id);
    await nextView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a board notification during a delayed switch is reconciled after the switch finishes", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    const C = await createMap(host.harness, "t3", "C");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let holdConfirm = false;
    let arrived: (() => void) | undefined;
    let release: (() => void) | undefined;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const result = await rpc(method, input);
      if (
        method === "confirmPanel" &&
        holdConfirm &&
        (input as { panel?: string }).panel === first?.panel
      ) {
        holdConfirm = false;
        arrived?.();
        arrived = undefined;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return result;
    });
    const report = () => {};
    const stopRef = { current: async () => {} };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let second: ReturnType<typeof usePanelBoards> | undefined;
    function First() {
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    function Second() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return null;
    }
    const firstView = await mount(createElement(First));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    const secondView = await mount(createElement(Second));
    await vi.waitFor(() => expect(second?.board).toBe(A.id));
    const held = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    holdConfirm = true;
    let switchFirst!: Promise<void>;
    await act(async () => {
      switchFirst = first!.switchBoard(B.id);
    });
    await held;
    await act(async () => {
      await second!.switchBoard(C.id);
    });
    expect(second?.board).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    await act(async () => {
      release!();
      release = undefined;
      await switchFirst;
    });
    expect(first?.board).toBe(C.id);
    expect(first?.maps.find((item) => item.selected)?.id).toBe(C.id);
    expect(second?.board).toBe(C.id);
    expect(second?.maps.find((item) => item.selected)?.id).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    await firstView.cleanup();
    await secondView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a real map switch stops its own recording while a neighbour call and recording stay alive and late actions are rejected", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  hoisted.preferences = {
    ...defaultPreferences,
    model: "gpt-realtime-2.1",
    mode: "canvas",
  };
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t1", "B");
    const C = await createMap(host.harness, "t2", "C");
    await rpc("openBoard", { thread: "t1", board: A.id });
    hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
      rpc(method, input),
    );
    const view = (boardId: string) => ({
      key: boardId + ":root",
      context: { boardId, selected: null },
      details: () => ({}),
      run: () => ({}),
      cancelCamera: vi.fn(),
      pause: vi.fn(),
      progress: vi.fn(),
    });
    const report = () => {};
    let state1: ReturnType<typeof usePanelBoards> | undefined;
    let trace1: ReturnType<typeof useTrace> | undefined;
    let call1: ReturnType<typeof useConversation> | undefined;
    let trace2: ReturnType<typeof useTrace> | undefined;
    let call2: ReturnType<typeof useConversation> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      state1 = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      trace1 = useTrace(
        "t1",
        state1.board ?? "",
        report,
        state1.panel,
        state1.switchingRef,
      );
      stopRef.current = trace1.stopOwn;
      call1 = useConversation(true, "t1", state1.board ?? "", trace1);
      const canvas = call1?.canvas;
      const currentBoard = state1?.board;
      useEffect(() => {
        if (!canvas || !currentBoard) return;
        canvas.bind(view(currentBoard));
      }, [canvas, currentBoard]);
      return state1.board
        ? createElement(ConversationDock, {
            call: call1,
            visible: true,
            onStart: () => {},
          })
        : null;
    }
    const secondPanel = crypto.randomUUID();
    function Second() {
      trace2 = useTrace("t2", C.id, report, secondPanel);
      call2 = useConversation(true, "t2", C.id, trace2);
      const canvas = call2?.canvas;
      useEffect(() => {
        canvas?.bind(view(C.id));
      }, [canvas]);
      return createElement(ConversationDock, {
        call: call2,
        visible: true,
        onStart: () => {},
      });
    }
    const firstView = await mount(createElement(First));
    const secondView = await mount(createElement(Second));
    await vi.waitFor(() => expect(state1?.board).toBe(A.id));
    await act(async () => {
      await trace1!.control("start");
    });
    await vi.waitFor(() => expect(trace1?.recording).toBeDefined());
    await act(async () => {
      await trace2!.control("start");
    });
    await vi.waitFor(() => expect(trace2?.recording).toBeDefined());
    const startCall = async (
      container: import("../dom").DomElement,
      count: number,
    ) => {
      await act(async () => {
        container
          .querySelector(".flux-call-trigger")!
          .dispatchEvent(new dom.Event("click"));
      });
      await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(count));
      const socket = FakeSocket.instances[count - 1];
      await act(async () => {
        socket.onopen?.();
      });
      await vi.waitFor(() =>
        expect(socket.sent.some((text) => text.includes("offer"))).toBe(true),
      );
      await act(async () => {
        socket.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
      });
      await vi.waitFor(() =>
        expect(container.querySelector(".flux-call-running")).toBeTruthy(),
      );
      return socket;
    };
    const socket1 = await startCall(firstView.container, 1);
    const socket2 = await startCall(secondView.container, 2);
    await vi.waitFor(() =>
      expect(socket1.sent.some((text) => text.includes('"type":"view"'))).toBe(
        true,
      ),
    );
    await vi.waitFor(() =>
      expect(socket2.sent.some((text) => text.includes('"type":"view"'))).toBe(
        true,
      ),
    );
    expect(hoisted.audio.offers).toBe(2);
    // Switch P1 from A to B through the real panel protocol.
    await act(async () => {
      await state1!.switchBoard(B.id);
    });
    expect(state1?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    // P1's A recording ended before B was opened and B did not start recording.
    const sessionsA = host.bb.storage
      .database()
      .prepare("SELECT id,ended FROM recordings WHERE board=?")
      .all(A.id) as { id: string; ended: number | null }[];
    expect(sessionsA).toHaveLength(1);
    expect(sessionsA[0].ended).toEqual(expect.any(Number));
    expect(trace1?.recording).toBeUndefined();
    expect(await rpc("sessions", { thread: "t1", board: B.id })).toEqual([]);
    // Neighbour panel recording and both calls remain alive with one offer each.
    const sessionsC = (await rpc("sessions", {
      thread: "t2",
      board: C.id,
    })) as { ended: number | null }[];
    expect(sessionsC).toMatchObject([
      { id: trace2!.recording!.session, ended: null },
    ]);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(hoisted.audio.offers).toBe(2);
    expect(
      firstView.container
        .querySelector(".flux-call-running")!
        .textContent!.includes("Listening"),
    ).toBe(true);
    expect(
      secondView.container
        .querySelector(".flux-call-running")!
        .textContent!.includes("Listening"),
    ).toBe(true);
    // The view rebinding rejected a late command from the old A view.
    await vi.waitFor(() =>
      expect(
        socket1.sent.some((text) => {
          const message = JSON.parse(text) as {
            type?: string;
            version?: number;
          };
          return message.type === "view" && (message.version ?? 0) >= 2;
        }),
      ).toBe(true),
    );
    await act(async () => {
      socket1.onmessage?.({
        data: JSON.stringify({
          type: "command",
          id: "late-A",
          version: 1,
          boardId: A.id,
          command: { action: "fit", targets: [], option: "" },
        }),
      });
    });
    await vi.waitFor(() =>
      expect(
        socket1.sent.some((text) => {
          const message = JSON.parse(text) as {
            type?: string;
            text?: string;
          };
          return (
            message.type === "result" &&
            /Stale/.test(
              (JSON.parse(message.text ?? "{}") as { error?: string }).error ??
                "",
            )
          );
        }),
      ).toBe(true),
    );
    expect(FakeSocket.instances).toHaveLength(2);
    await rpc("stopTrace", {
      thread: "t2",
      board: C.id,
      session: trace2!.recording!.session,
    });
    await firstView.cleanup();
    await secondView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each(["open", "new"] as const)(
  "a delayed reservation from an unmounted panel cannot override a confirmed switch or continue %s",
  async (action) => {
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    try {
      const A = await createMap(host.harness, "t1", "A");
      const B = await createMap(host.harness, "t1", "B");
      const C = await createMap(host.harness, "t1", "C");
      await rpc("openBoard", { thread: "t1", board: A.id });
      let holdReserve = false;
      let reserveArrived!: () => void;
      const reserveHeld = new Promise<void>((resolve) => {
        reserveArrived = resolve;
      });
      let releaseReserve!: () => void;
      const reserveGate = new Promise<void>((resolve) => {
        releaseReserve = resolve;
      });
      let holdClose = false;
      let closeArrived!: () => void;
      const closeHeld = new Promise<void>((resolve) => {
        closeArrived = resolve;
      });
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { panel?: string };
        if (
          method === "reserveBoardSwitch" &&
          holdReserve &&
          args.panel === second?.panel
        ) {
          holdReserve = false;
          reserveArrived();
          await reserveGate;
        }
        if (
          method === "closePanel" &&
          holdClose &&
          args.panel === second?.panel
        ) {
          holdClose = false;
          closeArrived();
          await closeGate;
        }
        return rpc(method, input);
      });
      const report = () => {};
      const stopRef = { current: async () => {} };
      let first: ReturnType<typeof usePanelBoards> | undefined;
      let second: ReturnType<typeof usePanelBoards> | undefined;
      function First() {
        first = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        return null;
      }
      function Second() {
        second = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        return null;
      }
      const firstView = await mount(createElement(First));
      await vi.waitFor(() => expect(first?.board).toBe(A.id));
      const secondView = await mount(createElement(Second));
      await vi.waitFor(() => expect(second?.board).toBe(A.id));
      const before = ((await rpc("boards", "t1")) as { id: string }[]).length;
      holdReserve = true;
      let oldOperation!: Promise<void>;
      await act(async () => {
        oldOperation =
          action === "open" ? second!.switchBoard(B.id) : second!.newBoard();
      });
      await reserveHeld;
      await act(async () => {
        await first!.switchBoard(C.id);
      });
      expect(first?.board).toBe(C.id);
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      holdClose = true;
      await secondView.cleanup();
      await closeHeld;
      // Deliver the delayed first RPC after the panel has unmounted but before
      // the delayed closePanel reaches the server.
      releaseReserve();
      await act(async () => {
        await oldOperation;
      });
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      expect(first?.board).toBe(C.id);
      expect(first?.maps.find((item) => item.selected)?.id).toBe(C.id);
      expect(((await rpc("boards", "t1")) as { id: string }[]).length).toBe(
        before,
      );
      const afterUnmount = hoisted.rpc.call.mock.calls as unknown[][];
      const closeIndex = afterUnmount.findIndex(
        ([method, input]) =>
          method === "closePanel" &&
          (input as { panel?: string }).panel === second?.panel,
      );
      expect(closeIndex).toBeGreaterThanOrEqual(0);
      const methods = afterUnmount.slice(closeIndex).map(([method]) => method);
      expect(methods).not.toContain("openBoard");
      expect(methods).not.toContain("createBoard");
      expect(methods).not.toContain("boardFor");
      await act(async () => {
        releaseClose();
      });
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      expect(first?.board).toBe(C.id);
      expect(
        (
          (await rpc("boards", "t1")) as {
            id: string;
            selected: boolean;
          }[]
        ).find((item) => item.selected)?.id,
      ).toBe(C.id);
      // A stale reservation ticket does not block the live panel's next switch.
      await act(async () => {
        await first!.switchBoard(B.id);
      });
      expect(first?.board).toBe(B.id);
      expect(await rpc("boardFor", "t1")).toBe(B.id);
      await firstView.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test("recording owner keeps UI control across map changes and Start B does not replace A", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t1", "B");
    const C = await createMap(host.harness, "t1", "C");
    await rpc("openBoard", { thread: "t1", board: A.id });
    hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
      rpc(method, input),
    );
    const errors: string[] = [];
    const report = (error: unknown) => {
      if (error) errors.push(String(error));
    };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    let second: ReturnType<typeof usePanelBoards> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        first.board ?? "",
        report,
        first.panel,
        first.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      return createElement(Sessions, { trace: firstTrace, calling: false });
    }
    function Second() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        { current: async () => {} },
      );
      return null;
    }
    const firstView = await mount(createElement(First));
    const secondView = await mount(createElement(Second));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    await vi.waitFor(() => expect(second?.board).toBe(A.id));
    const activeRows = (board: string) =>
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(board) as { id: string; ended: number | null }[];
    const click = async (
      predicate: (button: import("../dom").DomElement) => boolean,
    ) => {
      const button = firstView.container
        .querySelectorAll("button")
        .find(predicate);
      expect(button).toBeTruthy();
      await act(async () => {
        button!.dispatchEvent(new dom.Event("click"));
      });
    };
    // Open Sessions and start A through the real UI button.
    await click((button) => button.getAttribute("aria-label") === "Sessions");
    await click((button) => button.textContent.trim() === "Start recording");
    await vi.waitFor(() => expect(firstTrace?.recording?.board).toBe(A.id));
    const recordingA = firstTrace!.recording!;
    expect(activeRows(A.id)).toEqual([{ id: recordingA.session, ended: null }]);
    // A neighbour moves the shared thread to B; the owner keeps A.
    await act(async () => {
      await second!.switchBoard(B.id);
    });
    expect(second?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    await vi.waitFor(() => expect(first?.board).toBe(B.id));
    expect(firstTrace?.recording).toBeUndefined();
    expect(firstTrace?.owned.map((item) => item.session)).toContain(
      recordingA.session,
    );
    // The Sessions UI offers Start B and a stop control for the owned map A.
    expect(
      firstView.container
        .querySelectorAll("button")
        .some((button) => button.textContent.trim() === "Start recording"),
    ).toBe(true);
    const stopA = firstView.container
      .querySelectorAll("button")
      .find(
        (button) =>
          button.getAttribute("aria-label") ===
          "Stop recording on another map " + A.id,
      );
    expect(stopA).toBeTruthy();
    // Start B from the owner of A: both recordings stay owned and active.
    await click((button) => button.textContent.trim() === "Start recording");
    await vi.waitFor(() => expect(firstTrace?.recording?.board).toBe(B.id));
    const recordingB = firstTrace!.recording!;
    await vi.waitFor(() =>
      expect(activeRows(B.id)).toEqual([
        { id: recordingB.session, ended: null },
      ]),
    );
    expect(activeRows(A.id)).toEqual([{ id: recordingA.session, ended: null }]);
    expect(firstTrace?.owned.map((item) => item.session).sort()).toEqual(
      [recordingA.session, recordingB.session].sort(),
    );
    // Stop A through its own UI control while the panel shows B.
    await act(async () => {
      stopA!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(activeRows(A.id)).toEqual([
        { id: recordingA.session, ended: expect.any(Number) },
      ]),
    );
    expect(activeRows(B.id)).toEqual([{ id: recordingB.session, ended: null }]);
    await vi.waitFor(() =>
      expect(firstTrace?.owned.map((item) => item.session)).toEqual([
        recordingB.session,
      ]),
    );
    // Leaving B stops the remaining owned recording and keeps Open/New usable.
    await act(async () => {
      await first!.switchBoard(C.id);
    });
    expect(first?.board).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    await vi.waitFor(() =>
      expect(activeRows(B.id)).toEqual([
        { id: recordingB.session, ended: expect.any(Number) },
      ]),
    );
    expect(first?.maps.find((item) => item.selected)?.id).toBe(C.id);
    await act(async () => {
      await first!.newBoard();
    });
    const created = first!.board!;
    expect(created).not.toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(created);
    expect(first?.maps.find((item) => item.selected)?.id).toBe(created);
    expect(errors).toEqual([]);
    await firstView.cleanup();
    await secondView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each(["open", "new"] as const)(
  "a lost Stop reply after leaving the map is retried idempotently before %s",
  async (action) => {
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    try {
      const A = await createMap(host.harness, "t1", "A");
      const B = await createMap(host.harness, "t1", "B");
      const C = await createMap(host.harness, "t1", "C");
      await rpc("openBoard", { thread: "t1", board: A.id });
      let loseStop = false;
      let stopAttempts = 0;
      let watched = 0;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { board?: string; panel?: string };
        if (
          method === "stopTrace" &&
          args.board === A.id &&
          args.panel === first?.panel
        ) {
          stopAttempts++;
          if (loseStop) {
            loseStop = false;
            await rpc(method, input);
            throw Error("Stop reply lost");
          }
        }
        return rpc(method, input);
      });
      const errors: string[] = [];
      const report = (error: unknown) => {
        if (error) errors.push(String(error));
      };
      let first: ReturnType<typeof usePanelBoards> | undefined;
      let firstTrace: ReturnType<typeof useTrace> | undefined;
      let second: ReturnType<typeof usePanelBoards> | undefined;
      function First() {
        const stopRef = useRef<() => Promise<void>>(async () => {});
        first = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        firstTrace = useTrace(
          "t1",
          first.board ?? "",
          report,
          first.panel,
          first.switchingRef,
        );
        stopRef.current = firstTrace.stopOwn;
        return null;
      }
      function Second() {
        second = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          { current: async () => {} },
        );
        return null;
      }
      const firstView = await mount(createElement(First));
      const secondView = await mount(createElement(Second));
      await vi.waitFor(() => expect(first?.board).toBe(A.id));
      await vi.waitFor(() => expect(second?.board).toBe(A.id));
      await act(async () => {
        await firstTrace!.control("start");
      });
      await vi.waitFor(() => expect(firstTrace?.recording?.board).toBe(A.id));
      const recording = firstTrace!.recording!;
      await act(async () => {
        await second!.switchBoard(B.id);
      });
      await vi.waitFor(() => expect(first?.board).toBe(B.id));
      expect(await rpc("boardFor", "t1")).toBe(B.id);
      expect(firstTrace?.recording).toBeUndefined();
      const mapCount = () =>
        (rpc("boards", "t1") as Promise<{ id: string }[]>).then(
          (items) => items.length,
        );
      const before = await mapCount();
      watched = (hoisted.rpc.call.mock.calls as unknown[][]).length;
      loseStop = true;
      const attempt = async () => {
        if (action === "open") await first!.switchBoard(C.id);
        else await first!.newBoard();
      };
      // The server stopped A but its reply was lost while the panel views B.
      await act(async () => {
        await attempt();
      });
      expect(await rpc("boardFor", "t1")).toBe(B.id);
      expect(first?.board).toBe(B.id);
      expect(await mapCount()).toBe(before);
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT id,ended FROM recordings WHERE board=?")
          .all(A.id),
      ).toEqual([{ id: recording.session, ended: expect.any(Number) }]);
      expect(firstTrace?.owned.map((item) => item.session)).toContain(
        recording.session,
      );
      expect(errors.some((error) => /Stop reply lost/.test(error))).toBe(true);
      // The retry recognizes the already ended recording without a Sessions
      // read on the unbound map and continues the requested operation.
      await act(async () => {
        await attempt();
      });
      expect(stopAttempts).toBe(2);
      const target = action === "open" ? C.id : first!.board!;
      expect(first?.board).toBe(target);
      expect(target).not.toBe(A.id);
      expect(target).not.toBe(B.id);
      expect(await rpc("boardFor", "t1")).toBe(target);
      expect(
        (
          (await rpc("boards", "t1")) as {
            id: string;
            selected: boolean;
          }[]
        ).find((item) => item.selected)?.id,
      ).toBe(target);
      expect((await rpc("boards", "t1")) as { id: string }[]).toHaveLength(
        before + (action === "new" ? 1 : 0),
      );
      expect(firstTrace?.owned).toEqual([]);
      // Both further Open and New work after the idempotent stop.
      if (action === "open") {
        await act(async () => {
          await first!.newBoard();
        });
        expect(first?.board).not.toBe(target);
        expect(await rpc("boardFor", "t1")).toBe(first!.board);
        expect(await mapCount()).toBe(before + 1);
      } else {
        await act(async () => {
          await first!.switchBoard(C.id);
        });
        expect(first?.board).toBe(C.id);
        expect(await rpc("boardFor", "t1")).toBe(C.id);
        expect(await mapCount()).toBe(before + 1);
      }
      const calls = hoisted.rpc.call.mock.calls as unknown[][];
      expect(
        calls
          .slice(watched)
          .filter(
            ([method, input]) =>
              method === "sessions" &&
              (input as { board?: string }).board === A.id,
          ),
      ).toEqual([]);
      await firstView.cleanup();
      await secondView.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test.each(["open", "new"] as const)(
  "a delayed live panel reservation with an equal generation cannot override a confirmed switch or %s",
  async (action) => {
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    try {
      const A = await createMap(host.harness, "t1", "A");
      const B = await createMap(host.harness, "t1", "B");
      const C = await createMap(host.harness, "t1", "C");
      await rpc("openBoard", { thread: "t1", board: A.id });
      let holdReserve = false;
      let reserveArrived!: () => void;
      const reserveHeld = new Promise<void>((resolve) => {
        reserveArrived = resolve;
      });
      let releaseReserve!: () => void;
      const reserveGate = new Promise<void>((resolve) => {
        releaseReserve = resolve;
      });
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { panel?: string };
        if (
          method === "reserveBoardSwitch" &&
          holdReserve &&
          args.panel === second?.panel
        ) {
          holdReserve = false;
          reserveArrived();
          await reserveGate;
        }
        return rpc(method, input);
      });
      const report = () => {};
      const stopRef = { current: async () => {} };
      let first: ReturnType<typeof usePanelBoards> | undefined;
      let second: ReturnType<typeof usePanelBoards> | undefined;
      function First() {
        first = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        return null;
      }
      function Second() {
        second = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        return null;
      }
      const firstView = await mount(createElement(First));
      await vi.waitFor(() => expect(first?.board).toBe(A.id));
      const secondView = await mount(createElement(Second));
      await vi.waitFor(() => expect(second?.board).toBe(A.id));
      const before = ((await rpc("boards", "t1")) as { id: string }[]).length;
      holdReserve = true;
      let oldOperation!: Promise<void>;
      await act(async () => {
        oldOperation =
          action === "open" ? second!.switchBoard(B.id) : second!.newBoard();
      });
      await reserveHeld;
      await act(async () => {
        await first!.switchBoard(C.id);
      });
      expect(first?.board).toBe(C.id);
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      // Deliver the equal-generation reservation while P2 is still mounted.
      releaseReserve();
      await act(async () => {
        await oldOperation;
      });
      await vi.waitFor(() => expect(second?.board).toBe(C.id));
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      expect(first?.board).toBe(C.id);
      expect(first?.maps.find((item) => item.selected)?.id).toBe(C.id);
      expect(second?.maps.find((item) => item.selected)?.id).toBe(C.id);
      expect(((await rpc("boards", "t1")) as { id: string }[]).length).toBe(
        before,
      );
      const calls = hoisted.rpc.call.mock.calls as unknown[][];
      expect(
        calls.filter(
          ([method, input]) =>
            (method === "openBoard" || method === "createBoard") &&
            (input as { panel?: string }).panel === second?.panel,
        ),
      ).toEqual([]);
      expect(
        (
          (await rpc("boards", "t1")) as {
            id: string;
            selected: boolean;
          }[]
        ).find((item) => item.selected)?.id,
      ).toBe(C.id);
      // The live panel's next choice still works after the stale reservation.
      await act(async () => {
        await first!.switchBoard(B.id);
      });
      expect(first?.board).toBe(B.id);
      expect(await rpc("boardFor", "t1")).toBe(B.id);
      await firstView.cleanup();
      await secondView.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test.each(["open", "new"] as const)(
  "an unmounted panel's delayed reservation cannot cancel P1's pending %s while SDK is delayed",
  async (action) => {
    let holdGet = false;
    let getArrived!: () => void;
    const getHeld = new Promise<void>((resolve) => {
      getArrived = resolve;
    });
    let releaseGet!: () => void;
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk({
        get: async ({ threadId }: { threadId: string }) => {
          if (threadId === "t1" && holdGet) {
            holdGet = false;
            getArrived();
            await getGate;
          }
          return makeThreadResponse({ id: threadId, projectId: "p1" });
        },
      }),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    try {
      const A = await createMap(host.harness, "t1", "A");
      const B = await createMap(host.harness, "t1", "B");
      const C = await createMap(host.harness, "t1", "C");
      await rpc("openBoard", { thread: "t1", board: A.id });
      let holdReserve = false;
      let reserveArrived!: () => void;
      const reserveHeld = new Promise<void>((resolve) => {
        reserveArrived = resolve;
      });
      let releaseReserve!: () => void;
      const reserveGate = new Promise<void>((resolve) => {
        releaseReserve = resolve;
      });
      let holdClose = false;
      let closeArrived!: () => void;
      const closeHeld = new Promise<void>((resolve) => {
        closeArrived = resolve;
      });
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { panel?: string };
        if (
          method === "reserveBoardSwitch" &&
          holdReserve &&
          args.panel === second?.panel
        ) {
          holdReserve = false;
          reserveArrived();
          await reserveGate;
        }
        if (
          method === "closePanel" &&
          holdClose &&
          args.panel === second?.panel
        ) {
          holdClose = false;
          closeArrived();
          await closeGate;
        }
        return rpc(method, input);
      });
      const report = () => {};
      const stopRef = { current: async () => {} };
      let first: ReturnType<typeof usePanelBoards> | undefined;
      let second: ReturnType<typeof usePanelBoards> | undefined;
      function First() {
        first = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        return null;
      }
      function Second() {
        second = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        return null;
      }
      const firstView = await mount(createElement(First));
      await vi.waitFor(() => expect(first?.board).toBe(A.id));
      const secondView = await mount(createElement(Second));
      await vi.waitFor(() => expect(second?.board).toBe(A.id));
      const before = ((await rpc("boards", "t1")) as { id: string }[]).length;
      holdReserve = true;
      let oldOperation!: Promise<void>;
      await act(async () => {
        oldOperation =
          action === "open" ? second!.switchBoard(B.id) : second!.newBoard();
      });
      await reserveHeld;
      await act(async () => {
        await first!.switchBoard(C.id);
      });
      expect(first?.board).toBe(C.id);
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      holdClose = true;
      await secondView.cleanup();
      await closeHeld;
      // P1 starts its next operation and waits inside the SDK after its ticket
      // was registered; the stale reservation must not replace that ticket.
      holdGet = true;
      let nextOperation!: Promise<void>;
      await act(async () => {
        nextOperation =
          action === "open" ? first!.switchBoard(B.id) : first!.newBoard();
      });
      await getHeld;
      releaseReserve();
      await act(async () => {
        await oldOperation;
      });
      await act(async () => {
        releaseGet();
      });
      await act(async () => {
        await nextOperation;
      });
      const target = action === "open" ? B.id : first!.board!;
      expect(target).not.toBe(A.id);
      expect(target).not.toBe(C.id);
      expect(first?.board).toBe(target);
      expect(await rpc("boardFor", "t1")).toBe(target);
      expect(first?.maps.find((item) => item.selected)?.id).toBe(target);
      expect(((await rpc("boards", "t1")) as { id: string }[]).length).toBe(
        before + (action === "new" ? 1 : 0),
      );
      expect(
        (
          (await rpc("boards", "t1")) as {
            id: string;
            selected: boolean;
          }[]
        ).find((item) => item.selected)?.id,
      ).toBe(target);
      await act(async () => {
        releaseClose();
      });
      await firstView.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test.each(["open", "new"] as const)(
  "a lost Start reply after a neighbouring %s is reconciled by its owner without reading unbound Sessions",
  async (action) => {
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    try {
      const A = await createMap(host.harness, "t1", "A");
      const B = await createMap(host.harness, "t1", "B");
      const C = await createMap(host.harness, "t1", "C");
      await rpc("openBoard", { thread: "t1", board: A.id });
      let holdStart = false;
      let startArrived!: () => void;
      const startHeld = new Promise<void>((resolve) => {
        startArrived = resolve;
      });
      let releaseStart!: () => void;
      const startGate = new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      let accepted:
        { board: string; panel: string; session: string } | undefined;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (
          method === "startTrace" &&
          holdStart &&
          (input as { panel?: string }).panel === first?.panel
        ) {
          holdStart = false;
          accepted = (await rpc(method, input)) as typeof accepted;
          startArrived();
          await startGate;
          throw Error("Start reply lost");
        }
        return rpc(method, input);
      });
      const errors: string[] = [];
      const report = (error: unknown) => {
        if (error) errors.push(String(error));
      };
      let first: ReturnType<typeof usePanelBoards> | undefined;
      let firstTrace: ReturnType<typeof useTrace> | undefined;
      let second: ReturnType<typeof usePanelBoards> | undefined;
      function First() {
        const stopRef = useRef<() => Promise<void>>(async () => {});
        first = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        firstTrace = useTrace(
          "t1",
          first.board ?? "",
          report,
          first.panel,
          first.switchingRef,
        );
        stopRef.current = firstTrace.stopOwn;
        return null;
      }
      function Second() {
        second = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          { current: async () => {} },
        );
        return null;
      }
      const firstView = await mount(createElement(First));
      const secondView = await mount(createElement(Second));
      await vi.waitFor(() => expect(first?.board).toBe(A.id));
      await vi.waitFor(() => expect(second?.board).toBe(A.id));
      holdStart = true;
      let starting!: Promise<void>;
      await act(async () => {
        starting = firstTrace!.control("start");
      });
      await startHeld;
      expect(accepted).toMatchObject({ board: A.id });
      await act(async () => {
        if (action === "open") await second!.switchBoard(B.id);
        else await second!.newBoard();
      });
      const target = action === "open" ? B.id : second!.board!;
      expect(second?.board).toBe(target);
      expect(await rpc("boardFor", "t1")).toBe(target);
      await vi.waitFor(() => expect(first?.board).toBe(target));
      const watched = (hoisted.rpc.call.mock.calls as unknown[][]).length;
      releaseStart();
      await act(async () => {
        await starting;
      });
      const calls = hoisted.rpc.call.mock.calls as unknown[][];
      const recovered = calls.slice(watched);
      expect(
        recovered.some(
          ([method, input]) =>
            method === "startTraceResult" &&
            (input as { board?: string; panel?: string }).board === A.id &&
            (input as { panel?: string }).panel === first!.panel,
        ),
      ).toBe(true);
      expect(
        recovered.filter(
          ([method, input]) =>
            method === "startTrace" &&
            (input as { board?: string }).board === A.id,
        ),
      ).toEqual([]);
      const stopped = calls
        .slice(0)
        .filter(
          ([method, input]) =>
            method === "stopTrace" &&
            (input as { board?: string; panel?: string }).board === A.id &&
            (input as { panel?: string }).panel === first!.panel,
        );
      expect(stopped.length).toBeGreaterThan(0);
      expect(
        recovered.filter(
          ([method, input]) =>
            method === "sessions" &&
            (input as { board?: string }).board === A.id,
        ),
      ).toEqual([]);
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT id,ended FROM recordings WHERE board=?")
          .all(A.id),
      ).toEqual([{ id: accepted!.session, ended: expect.any(Number) }]);
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT count(*) AS n FROM recordings")
          .get(),
      ).toEqual({ n: 1 });
      expect(firstTrace?.owned).toEqual([]);
      expect(firstTrace?.recording).toBeUndefined();
      expect(first?.board).toBe(target);
      expect(await rpc("boardFor", "t1")).toBe(target);
      expect(
        (
          (await rpc("boards", "t1")) as {
            id: string;
            selected: boolean;
          }[]
        ).find((item) => item.selected)?.id,
      ).toBe(target);
      expect(errors).toEqual([]);
      // The panel can still switch to another map afterwards.
      await act(async () => {
        await first!.switchBoard(C.id);
      });
      expect(first?.board).toBe(C.id);
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      await firstView.cleanup();
      await secondView.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test("a delayed client command from B after A-B-A is not recorded in A while the call survives", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  hoisted.preferences = {
    ...defaultPreferences,
    model: "gpt-realtime-2.1",
    mode: "canvas",
  };
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t1", "B");
    await rpc("openBoard", { thread: "t1", board: A.id });
    hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
      rpc(method, input),
    );
    const view = (boardId: string) => ({
      key: boardId + ":root",
      context: { boardId, selected: null },
      details: () => ({}),
      run: () => ({}),
      cancelCamera: vi.fn(),
      pause: vi.fn(),
      progress: vi.fn(),
    });
    const report = () => {};
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    let firstCall: ReturnType<typeof useConversation> | undefined;
    let second: ReturnType<typeof usePanelBoards> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        first.board ?? "",
        report,
        first.panel,
        first.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      firstCall = useConversation(true, "t1", first.board ?? "", firstTrace);
      const canvas = firstCall?.canvas;
      const currentBoard = first?.board;
      useEffect(() => {
        if (!canvas || !currentBoard) return;
        canvas.bind(view(currentBoard));
      }, [canvas, currentBoard]);
      return first.board
        ? createElement(ConversationDock, {
            call: firstCall,
            visible: true,
            onStart: () => {},
          })
        : null;
    }
    function Second() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        { current: async () => {} },
      );
      return null;
    }
    const firstView = await mount(createElement(First));
    const secondView = await mount(createElement(Second));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    await vi.waitFor(() => expect(second?.board).toBe(A.id));
    await act(async () => {
      await firstTrace!.control("start");
    });
    await vi.waitFor(() => expect(firstTrace?.recording?.board).toBe(A.id));
    const recording = firstTrace!.recording!;
    await act(async () => {
      firstView.container
        .querySelector(".flux-call-trigger")!
        .dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const socket = FakeSocket.instances[0];
    await act(async () => {
      socket.onopen?.();
    });
    await vi.waitFor(() =>
      expect(socket.sent.some((text) => text.includes("offer"))).toBe(true),
    );
    await act(async () => {
      socket.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
    });
    await vi.waitFor(() =>
      expect(
        firstView.container.querySelector(".flux-call-running"),
      ).toBeTruthy(),
    );
    const bodies = () =>
      (
        host.bb.storage
          .database()
          .prepare("SELECT body FROM trace_events WHERE session=?")
          .all(recording.session) as { body: string }[]
      )
        .map((row) => row.body)
        .join("\n");
    const early = "EARLY_A_COMMAND_5512";
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "command",
          id: early,
          version: 1,
          boardId: A.id,
          command: { action: "fit", targets: [], option: "" },
        }),
      });
    });
    await vi.waitFor(() => expect(bodies()).toContain(early));
    // A neighbour moves the shared thread A -> B -> A while the call runs.
    await act(async () => {
      await second!.switchBoard(B.id);
    });
    await vi.waitFor(() => expect(first?.board).toBe(B.id));
    expect(firstTrace?.recording).toBeUndefined();
    await act(async () => {
      await second!.switchBoard(A.id);
    });
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    await vi.waitFor(() =>
      expect(firstTrace?.recording?.session).toBe(recording.session),
    );
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    // Deliver a command issued for the previous B view after returning to A.
    const late = "LATE_B_COMMAND_7731";
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "command",
          id: late,
          version: 1,
          boardId: B.id,
          command: { action: "fit", targets: [], option: "" },
        }),
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bodies()).toContain(early);
    expect(bodies()).not.toContain(late);
    // The call itself is still alive with its single connection.
    expect(
      firstView.container
        .querySelector(".flux-call-running")!
        .textContent!.includes("Listening"),
    ).toBe(true);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(hoisted.audio.offers).toBe(1);
    await act(async () => {
      await firstTrace!.stopOwn();
    });
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: recording.session, ended: expect.any(Number) }]);
    await firstView.cleanup();
    await secondView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each(["open", "new"] as const)(
  "a live panel's rejected reservation does not cancel P1's pending %s while SDK is delayed",
  async (action) => {
    let holdGet = false;
    let getArrived!: () => void;
    const getHeld = new Promise<void>((resolve) => {
      getArrived = resolve;
    });
    let releaseGet!: () => void;
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk({
        get: async ({ threadId }: { threadId: string }) => {
          if (threadId === "t1" && holdGet) {
            holdGet = false;
            getArrived();
            await getGate;
          }
          return makeThreadResponse({ id: threadId, projectId: "p1" });
        },
      }),
    });
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    try {
      const A = await createMap(host.harness, "t1", "A");
      const B = await createMap(host.harness, "t1", "B");
      const C = await createMap(host.harness, "t1", "C");
      await rpc("openBoard", { thread: "t1", board: A.id });
      let holdReserve = false;
      let reserveArrived!: () => void;
      const reserveHeld = new Promise<void>((resolve) => {
        reserveArrived = resolve;
      });
      let releaseReserve!: () => void;
      const reserveGate = new Promise<void>((resolve) => {
        releaseReserve = resolve;
      });
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { panel?: string };
        if (
          method === "reserveBoardSwitch" &&
          holdReserve &&
          args.panel === second?.panel
        ) {
          holdReserve = false;
          reserveArrived();
          await reserveGate;
        }
        return rpc(method, input);
      });
      const report = () => {};
      let first: ReturnType<typeof usePanelBoards> | undefined;
      let second: ReturnType<typeof usePanelBoards> | undefined;
      function First() {
        first = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          { current: async () => {} },
        );
        return null;
      }
      function Second() {
        second = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          { current: async () => {} },
        );
        return null;
      }
      const firstView = await mount(createElement(First));
      const secondView = await mount(createElement(Second));
      await vi.waitFor(() => expect(first?.board).toBe(A.id));
      await vi.waitFor(() => expect(second?.board).toBe(A.id));
      const before = ((await rpc("boards", "t1")) as { id: string }[]).length;
      holdReserve = true;
      let oldOperation!: Promise<void>;
      await act(async () => {
        oldOperation =
          action === "open" ? second!.switchBoard(B.id) : second!.newBoard();
      });
      await reserveHeld;
      await act(async () => {
        await first!.switchBoard(C.id);
      });
      expect(first?.board).toBe(C.id);
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      holdGet = true;
      let nextOperation!: Promise<void>;
      await act(async () => {
        nextOperation =
          action === "open" ? first!.switchBoard(B.id) : first!.newBoard();
      });
      await getHeld;
      // P2 is still live: its rejected reservation is reconciled with
      // boardState/confirmPanel while P1's ticket waits inside the SDK.
      releaseReserve();
      await act(async () => {
        await oldOperation;
      });
      expect(second?.board).toBe(C.id);
      await act(async () => {
        releaseGet();
      });
      await act(async () => {
        await nextOperation;
      });
      const target = action === "open" ? B.id : first!.board!;
      expect(target).not.toBe(A.id);
      expect(target).not.toBe(C.id);
      expect(first?.board).toBe(target);
      expect(await rpc("boardFor", "t1")).toBe(target);
      expect(first?.maps.find((item) => item.selected)?.id).toBe(target);
      expect(((await rpc("boards", "t1")) as { id: string }[]).length).toBe(
        before + (action === "new" ? 1 : 0),
      );
      await vi.waitFor(() => expect(second?.board).toBe(target));
      expect(second?.maps.find((item) => item.selected)?.id).toBe(target);
      expect(
        (
          (await rpc("boards", "t1")) as {
            id: string;
            selected: boolean;
          }[]
        ).find((item) => item.selected)?.id,
      ).toBe(target);
      await firstView.cleanup();
      await secondView.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test.each(["open", "new"] as const)(
  "starting %s invalidates unsent dictation before commit and keeps an already sent send",
  async (action) => {
    hoisted.sdk.threads.send = vi.fn(async () => ({
      delivery: "sent" as const,
      messageSequence: 1,
    }));
    hoisted.sdk.system.transcribeVoice = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<{ text: string }>((resolve, reject) => {
          hoisted.transcribe = { resolve, reject };
          signal.addEventListener("abort", () => reject(Error("aborted")), {
            once: true,
          });
        }),
    );
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    try {
      const A = await createMap(host.harness, "t1", "A");
      const B = await createMap(host.harness, "t1", "B");
      const C = await createMap(host.harness, "t1", "C");
      await rpc("openBoard", { thread: "t1", board: A.id });
      let holdReply = false;
      let replyArrived!: () => void;
      let replyHeld = new Promise<void>((resolve) => {
        replyArrived = resolve;
      });
      let releaseReply!: () => void;
      let replyGate = new Promise<void>((resolve) => {
        releaseReply = resolve;
      });
      const armReply = () => {
        replyHeld = new Promise<void>((resolve) => {
          replyArrived = resolve;
        });
        replyGate = new Promise<void>((resolve) => {
          releaseReply = resolve;
        });
        holdReply = true;
      };
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (holdReply && (method === "openBoard" || method === "createBoard")) {
          holdReply = false;
          const result = await rpc(method, input);
          replyArrived();
          await replyGate;
          return result;
        }
        return rpc(method, input);
      });
      const errors: unknown[] = [];
      const report = (error: unknown) => errors.push(error);
      let state: ReturnType<typeof usePanelBoards> | undefined;
      let voice: ReturnType<typeof useVoice> | undefined;
      function App() {
        const stopRef = useRef<() => Promise<void>>(async () => {});
        state = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        voice = useVoice(
          "t1",
          state.board ?? "",
          state.generation,
          true,
          report,
          undefined,
          state.intent,
        );
        return null;
      }
      const view = await mount(createElement(App));
      await vi.waitFor(() => expect(state?.board).toBe(A.id));
      const beginDictation = async () => {
        hoisted.transcribe = undefined;
        await act(async () => {
          void voice!.start("Title", "Context");
          await Promise.resolve();
        });
        await act(async () => {
          hoisted.recordResolve?.();
          await Promise.resolve();
        });
        await vi.waitFor(() => expect(hoisted.transcribe).toBeDefined());
      };
      const switchHeld = async (second = false) => {
        armReply();
        let switching!: Promise<void>;
        await act(async () => {
          switching =
            action === "open"
              ? state!.switchBoard((second ? C : B).id)
              : state!.newBoard();
        });
        await replyHeld;
        return { switching };
      };
      // An unsent dictation is invalidated when the switch begins, even while
      // the committed Open/New reply is still delayed.
      await beginDictation();
      let { switching } = await switchHeld();
      await vi.waitFor(() => expect(voice?.take).toBeNull());
      await act(async () => {
        hoisted.transcribe?.resolve({ text: "stale unsent text" });
        await Promise.resolve();
      });
      await act(async () => {
        releaseReply();
        await switching;
      });
      const target = action === "open" ? B.id : state!.board!;
      expect(target).not.toBe(A.id);
      expect(state?.board).toBe(target);
      expect(await rpc("boardFor", "t1")).toBe(target);
      expect(hoisted.sdk.threads.send).not.toHaveBeenCalled();
      // A dictation already sent before the switch is not recalled or repeated.
      const sendCalls: unknown[] = [];
      hoisted.sdk.threads.send = vi.fn(async (input: unknown) => {
        sendCalls.push(input);
        return { delivery: "sent" as const, messageSequence: 2 };
      });
      const sentBoard = state!.board!;
      await beginDictation();
      await act(async () => {
        hoisted.transcribe?.resolve({ text: "already sent text" });
        await Promise.resolve();
      });
      await vi.waitFor(() => expect(sendCalls).toHaveLength(1));
      ({ switching } = await switchHeld(true));
      await act(async () => {
        releaseReply();
        await switching;
      });
      expect(state?.board).toBe(action === "open" ? C.id : state!.board);
      expect(sendCalls).toHaveLength(1);
      expect(JSON.stringify(sendCalls[0])).toContain(
        "Target map ID: " + sentBoard,
      );
      expect(errors.filter(Boolean)).toEqual([]);
      await view.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test("a lost Start whose notification arrives after the loss keeps the accepted recording owned until stop", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  const queued: Array<() => void> = [];
  let delayBoard = false;
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    const deliver = () => {
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    if (delayBoard && channel === "board:t1") queued.push(deliver);
    else deliver();
  };
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t1", "B");
    const C = await createMap(host.harness, "t1", "C");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let holdStart = false;
    let startArrived!: () => void;
    const startHeld = new Promise<void>((resolve) => {
      startArrived = resolve;
    });
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let accepted: { board: string; panel: string; session: string } | undefined;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (
        method === "startTrace" &&
        holdStart &&
        (input as { panel?: string }).panel === first?.panel
      ) {
        holdStart = false;
        accepted = (await rpc(method, input)) as typeof accepted;
        startArrived();
        await startGate;
        throw Error("Start reply lost");
      }
      return rpc(method, input);
    });
    const errors: string[] = [];
    const report = (error: unknown) => {
      if (error) errors.push(String(error));
    };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    let second: ReturnType<typeof usePanelBoards> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        first.board ?? "",
        report,
        first.panel,
        first.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      return null;
    }
    function Second() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        { current: async () => {} },
      );
      return null;
    }
    const firstView = await mount(createElement(First));
    const secondView = await mount(createElement(Second));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    await vi.waitFor(() => expect(second?.board).toBe(A.id));
    holdStart = true;
    let starting!: Promise<void>;
    await act(async () => {
      starting = firstTrace!.control("start");
    });
    await startHeld;
    expect(accepted).toMatchObject({ board: A.id });
    // The server binding moves B but the notification is still queued.
    delayBoard = true;
    await act(async () => {
      await second!.switchBoard(B.id);
    });
    expect(second?.board).toBe(B.id);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    expect(first?.board).toBe(A.id);
    releaseStart();
    await act(async () => {
      await starting;
    });
    expect(firstTrace?.owned.map((item) => item.session)).toContain(
      accepted!.session,
    );
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: accepted!.session, ended: null }]);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings")
        .get(),
    ).toEqual({ n: 1 });
    delayBoard = false;
    await act(async () => {
      for (const deliver of queued.splice(0)) deliver();
    });
    await vi.waitFor(() => expect(first?.board).toBe(B.id));
    expect(firstTrace?.owned.map((item) => item.session)).toContain(
      accepted!.session,
    );
    expect(firstTrace?.recording).toBeUndefined();
    await act(async () => {
      await first!.switchBoard(C.id);
    });
    expect(first?.board).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: accepted!.session, ended: expect.any(Number) }]);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings")
        .get(),
    ).toEqual({ n: 1 });
    expect(errors).toEqual([]);
    await firstView.cleanup();
    await secondView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("an unaccepted Start reconciliation returns no ownership and creates no recording", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let calls = 0;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "startTrace" && calls === 0) {
        calls = 1;
        throw Error("Start lost before the server");
      }
      return rpc(method, input);
    });
    const errors: string[] = [];
    const report = (error: unknown) => {
      if (error) errors.push(String(error));
    };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        first.board ?? "",
        report,
        first.panel,
        first.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      return null;
    }
    const view = await mount(createElement(First));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    await act(async () => {
      await firstTrace!.control("start");
    });
    expect(firstTrace?.error).toMatch(/Start lost before the server/);
    expect(firstTrace?.owned).toEqual([]);
    expect(firstTrace?.recording).toBeUndefined();
    const callsList = hoisted.rpc.call.mock.calls as unknown[][];
    expect(
      callsList.filter(([method]) => method === "startTrace"),
    ).toHaveLength(1);
    expect(
      callsList.filter(([method]) => method === "startTraceResult"),
    ).toHaveLength(1);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings")
        .get(),
    ).toEqual({ n: 0 });
    expect(errors).toEqual([]);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("an already stopped Start is not adopted by reconciliation and creates no extra recording", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let holdStart = false;
    let startArrived!: () => void;
    const startHeld = new Promise<void>((resolve) => {
      startArrived = resolve;
    });
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let accepted: { board: string; panel: string; session: string } | undefined;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (
        method === "startTrace" &&
        holdStart &&
        (input as { panel?: string }).panel === first?.panel
      ) {
        holdStart = false;
        accepted = (await rpc(method, input)) as typeof accepted;
        startArrived();
        await startGate;
        throw Error("Start reply lost");
      }
      return rpc(method, input);
    });
    const errors: string[] = [];
    const report = (error: unknown) => {
      if (error) errors.push(String(error));
    };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        first.board ?? "",
        report,
        first.panel,
        first.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      return null;
    }
    const view = await mount(createElement(First));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    holdStart = true;
    let starting!: Promise<void>;
    await act(async () => {
      starting = firstTrace!.control("start");
    });
    await startHeld;
    await rpc("stopTrace", {
      thread: "t1",
      board: A.id,
      session: accepted!.session,
      panel: first!.panel,
    });
    releaseStart();
    await act(async () => {
      await starting;
    });
    expect(firstTrace?.error).toMatch(/Start reply lost/);
    expect(firstTrace?.owned).toEqual([]);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: accepted!.session, ended: expect.any(Number) }]);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings")
        .get(),
    ).toEqual({ n: 1 });
    expect(errors).toEqual([]);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a delayed reconciliation error after A-B-A keeps the accepted recording controllable until stop", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t1", "B");
    const C = await createMap(host.harness, "t1", "C");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let holdStart = false;
    let startArrived!: () => void;
    const startHeld = new Promise<void>((resolve) => {
      startArrived = resolve;
    });
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let reconcileArrived!: () => void;
    const reconcileHeld = new Promise<void>((resolve) => {
      reconcileArrived = resolve;
    });
    let releaseReconcile!: () => void;
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    let firstResult = true;
    let accepted: { board: string; panel: string; session: string } | undefined;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (
        method === "startTrace" &&
        holdStart &&
        (input as { panel?: string }).panel === first?.panel
      ) {
        holdStart = false;
        accepted = (await rpc(method, input)) as typeof accepted;
        startArrived();
        await startGate;
        throw Error("Start reply lost");
      }
      if (
        method === "startTraceResult" &&
        firstResult &&
        (input as { panel?: string }).panel === first?.panel
      ) {
        firstResult = false;
        reconcileArrived();
        await reconcileGate;
        throw Error("Reconcile reply lost");
      }
      return rpc(method, input);
    });
    const errors: string[] = [];
    const report = (error: unknown) => {
      if (error) errors.push(String(error));
    };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    let second: ReturnType<typeof usePanelBoards> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        first.board ?? "",
        report,
        first.panel,
        first.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      return null;
    }
    function Second() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        { current: async () => {} },
      );
      return null;
    }
    const firstView = await mount(createElement(First));
    const secondView = await mount(createElement(Second));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    await vi.waitFor(() => expect(second?.board).toBe(A.id));
    holdStart = true;
    let starting!: Promise<void>;
    await act(async () => {
      starting = firstTrace!.control("start");
    });
    await startHeld;
    await act(async () => {
      await second!.switchBoard(B.id);
    });
    await vi.waitFor(() => expect(first?.board).toBe(B.id));
    await act(async () => {
      await second!.switchBoard(A.id);
    });
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    releaseStart();
    await reconcileHeld;
    releaseReconcile();
    await act(async () => {
      await starting;
    });
    expect(firstTrace?.error).toMatch(/Reconcile reply lost/);
    expect(firstTrace?.owned).toEqual([]);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: accepted!.session, ended: null }]);
    // The next switch retries reconciliation, stops A as confirmed owner, then opens C.
    await act(async () => {
      await first!.switchBoard(C.id);
    });
    expect(first?.board).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: accepted!.session, ended: expect.any(Number) }]);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings")
        .get(),
    ).toEqual({ n: 1 });
    expect(firstTrace?.owned).toEqual([]);
    await firstView.cleanup();
    await secondView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a lost Start and first reconciliation keep A when Start B runs and a later switch stops both", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t1", "B");
    const C = await createMap(host.harness, "t1", "C");
    const foreign = await createMap(host.harness, "t2", "Foreign");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const foreignPanel = crypto.randomUUID();
    const foreignRec = (await rpc("startTrace", {
      thread: "t2",
      board: foreign.id,
      panel: foreignPanel,
    })) as { session: string };
    let holdStart = false;
    let startArrived!: () => void;
    const startHeld = new Promise<void>((resolve) => {
      startArrived = resolve;
    });
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let accepted: { board: string; panel: string; session: string } | undefined;
    let firstResult = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (
        method === "startTrace" &&
        holdStart &&
        (input as { panel?: string }).panel === first?.panel
      ) {
        holdStart = false;
        accepted = (await rpc(method, input)) as typeof accepted;
        startArrived();
        await startGate;
        throw Error("Start reply lost");
      }
      if (
        method === "startTraceResult" &&
        firstResult &&
        (input as { panel?: string }).panel === first?.panel
      ) {
        firstResult = false;
        throw Error("First reconciliation lost");
      }
      return rpc(method, input);
    });
    const errors: string[] = [];
    const report = (error: unknown) => {
      if (error) errors.push(String(error));
    };
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    let second: ReturnType<typeof usePanelBoards> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        first.board ?? "",
        report,
        first.panel,
        first.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      return null;
    }
    function Second() {
      second = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        { current: async () => {} },
      );
      return null;
    }
    const firstView = await mount(createElement(First));
    const secondView = await mount(createElement(Second));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    await vi.waitFor(() => expect(second?.board).toBe(A.id));
    holdStart = true;
    let starting!: Promise<void>;
    await act(async () => {
      starting = firstTrace!.control("start");
    });
    await startHeld;
    expect(accepted).toMatchObject({ board: A.id });
    await act(async () => {
      await second!.switchBoard(B.id);
    });
    await vi.waitFor(() => expect(first?.board).toBe(B.id));
    releaseStart();
    await act(async () => {
      await starting;
    });
    expect(firstTrace?.error).toMatch(/First reconciliation lost/);
    expect(firstTrace?.owned).toEqual([]);
    const activeRows = (board: string) =>
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(board) as { id: string; ended: number | null }[];
    expect(activeRows(A.id)).toEqual([{ id: accepted!.session, ended: null }]);
    // Start B while A's Start result is still unresolved.
    await act(async () => {
      await firstTrace!.control("start");
    });
    await vi.waitFor(() => expect(firstTrace?.recording?.board).toBe(B.id));
    const bRecord = firstTrace!.recording!;
    expect(firstTrace?.owned.map((item) => item.board)).toEqual([B.id]);
    expect(activeRows(A.id)).toEqual([{ id: accepted!.session, ended: null }]);
    expect(activeRows(B.id)).toEqual([{ id: bRecord.session, ended: null }]);
    expect(activeRows(foreign.id)).toEqual([
      { id: foreignRec.session, ended: null },
    ]);
    // Switching settles A, stops both owned recordings and preserves foreign.
    await act(async () => {
      await first!.switchBoard(C.id);
    });
    expect(first?.board).toBe(C.id);
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    expect(first?.maps.find((item) => item.selected)?.id).toBe(C.id);
    expect(activeRows(A.id)).toEqual([
      { id: accepted!.session, ended: expect.any(Number) },
    ]);
    expect(activeRows(B.id)).toEqual([
      { id: bRecord.session, ended: expect.any(Number) },
    ]);
    expect(activeRows(foreign.id)).toEqual([
      { id: foreignRec.session, ended: null },
    ]);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 1 });
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings")
        .get(),
    ).toEqual({ n: 3 });
    expect(firstTrace?.owned).toEqual([]);
    await firstView.cleanup();
    await secondView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each(["start", "reconcile"] as const)(
  "a delayed %s result after unmount is stopped by the closing owner",
  async (mode) => {
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    try {
      const A = await createMap(host.harness, "t1", "A");
      const foreign = await createMap(host.harness, "t2", "Foreign");
      await rpc("openBoard", { thread: "t1", board: A.id });
      const foreignRec = (await rpc("startTrace", {
        thread: "t2",
        board: foreign.id,
        panel: crypto.randomUUID(),
      })) as { session: string };
      let holdStart = false;
      let startArrived!: () => void;
      const startHeld = new Promise<void>((resolve) => {
        startArrived = resolve;
      });
      let releaseStart!: () => void;
      const startGate = new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      let reconcileArrived!: () => void;
      const reconcileHeld = new Promise<void>((resolve) => {
        reconcileArrived = resolve;
      });
      let releaseReconcile!: () => void;
      const reconcileGate = new Promise<void>((resolve) => {
        releaseReconcile = resolve;
      });
      let accepted:
        { board: string; panel: string; session: string } | undefined;
      let firstResult = true;
      let holdClose = false;
      let closeArrived!: () => void;
      const closeHeld = new Promise<void>((resolve) => {
        closeArrived = resolve;
      });
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { panel?: string };
        if (
          method === "startTrace" &&
          holdStart &&
          args.panel === first?.panel
        ) {
          holdStart = false;
          accepted = (await rpc(method, input)) as typeof accepted;
          startArrived();
          await startGate;
          if (mode === "start") return accepted;
          throw Error("Start reply lost");
        }
        if (
          method === "startTraceResult" &&
          firstResult &&
          args.panel === first?.panel
        ) {
          firstResult = false;
          const result = await rpc(method, input);
          reconcileArrived();
          await reconcileGate;
          return result;
        }
        if (
          method === "closePanel" &&
          holdClose &&
          args.panel === first?.panel
        ) {
          holdClose = false;
          closeArrived();
          await closeGate;
        }
        return rpc(method, input);
      });
      const report = () => {};
      let first: ReturnType<typeof usePanelBoards> | undefined;
      let firstTrace: ReturnType<typeof useTrace> | undefined;
      function First() {
        const stopRef = useRef<() => Promise<void>>(async () => {});
        first = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        firstTrace = useTrace(
          "t1",
          first.board ?? "",
          report,
          first.panel,
          first.switchingRef,
        );
        stopRef.current = firstTrace.stopOwn;
        return null;
      }
      const view = await mount(createElement(First));
      await vi.waitFor(() => expect(first?.board).toBe(A.id));
      holdStart = true;
      let starting!: Promise<void>;
      await act(async () => {
        starting = firstTrace!.control("start");
      });
      await startHeld;
      expect(accepted).toMatchObject({ board: A.id });
      holdClose = true;
      await view.cleanup();
      await closeHeld;
      releaseStart();
      if (mode === "reconcile") await reconcileHeld;
      else await new Promise((resolve) => setTimeout(resolve, 10));
      const rows = () =>
        host.bb.storage
          .database()
          .prepare("SELECT id,ended FROM recordings WHERE board=?")
          .all(A.id) as { id: string; ended: number | null }[];
      if (mode === "reconcile") releaseReconcile();
      await vi.waitFor(() =>
        expect(rows()).toEqual([
          { id: accepted!.session, ended: expect.any(Number) },
        ]),
      );
      await act(async () => {
        await starting;
      });
      expect(rows()).toHaveLength(1);
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT id,ended FROM recordings WHERE board=?")
          .all(foreign.id),
      ).toEqual([{ id: foreignRec.session, ended: null }]);
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT count(*) AS n FROM recordings")
          .get(),
      ).toEqual({ n: 2 });
      await act(async () => {
        releaseClose();
      });
      expect(rows()).toEqual([
        { id: accepted!.session, ended: expect.any(Number) },
      ]);
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test("a normal panel close stops an accepted Start even before its late response arrives", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const foreign = await createMap(host.harness, "t2", "Foreign");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const foreignRec = (await rpc("startTrace", {
      thread: "t2",
      board: foreign.id,
      panel: crypto.randomUUID(),
    })) as { session: string };
    let holdStart = false;
    let startArrived!: () => void;
    const startHeld = new Promise<void>((resolve) => {
      startArrived = resolve;
    });
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let accepted: { board: string; panel: string; session: string } | undefined;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (
        method === "startTrace" &&
        holdStart &&
        (input as { panel?: string }).panel === first?.panel
      ) {
        holdStart = false;
        accepted = (await rpc(method, input)) as typeof accepted;
        startArrived();
        await startGate;
        return accepted;
      }
      return rpc(method, input);
    });
    const report = () => {};
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        first.board ?? "",
        report,
        first.panel,
        first.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      return null;
    }
    const view = await mount(createElement(First));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    holdStart = true;
    let starting!: Promise<void>;
    await act(async () => {
      starting = firstTrace!.control("start");
    });
    await startHeld;
    expect(accepted).toMatchObject({ board: A.id });
    // Close the panel while the Start response is still undelivered and JS
    // continuation from the page is not used before checking the database.
    await view.cleanup();
    await vi.waitFor(() =>
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT id,ended FROM recordings WHERE board=?")
          .all(A.id),
      ).toEqual([{ id: accepted!.session, ended: expect.any(Number) }]),
    );
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(foreign.id),
    ).toEqual([{ id: foreignRec.session, ended: null }]);
    releaseStart();
    await act(async () => {
      await starting;
    });
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(A.id),
    ).toEqual([{ id: accepted!.session, ended: expect.any(Number) }]);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings")
        .get(),
    ).toEqual({ n: 2 });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a delayed Start request after a normal panel close is rejected and stops nothing foreign", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const foreign = await createMap(host.harness, "t2", "Foreign");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const foreignRec = (await rpc("startTrace", {
      thread: "t2",
      board: foreign.id,
      panel: crypto.randomUUID(),
    })) as { session: string };
    let holdStart = false;
    let startArrived!: () => void;
    const startHeld = new Promise<void>((resolve) => {
      startArrived = resolve;
    });
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (
        method === "startTrace" &&
        holdStart &&
        (input as { panel?: string }).panel === first?.panel
      ) {
        holdStart = false;
        startArrived();
        await startGate;
      }
      return rpc(method, input);
    });
    const report = () => {};
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        first.board ?? "",
        report,
        first.panel,
        first.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      return null;
    }
    const view = await mount(createElement(First));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    holdStart = true;
    let starting!: Promise<void>;
    await act(async () => {
      starting = firstTrace!.control("start");
    });
    await startHeld;
    // The close reaches the server first; the Start request arrives later.
    await view.cleanup();
    releaseStart();
    await act(async () => {
      await starting;
    });
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT id,ended FROM recordings WHERE board=?")
        .all(foreign.id),
    ).toEqual([{ id: foreignRec.session, ended: null }]);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings")
        .get(),
    ).toEqual({ n: 1 });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("closing a panel during the server access check rejects Start without a recording or map.initial", async () => {
  let holdGet = false;
  let getArrived!: () => void;
  const getHeld = new Promise<void>((resolve) => {
    getArrived = resolve;
  });
  let releaseGet!: () => void;
  const getGate = new Promise<void>((resolve) => {
    releaseGet = resolve;
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet) {
          holdGet = false;
          getArrived();
          await getGate;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B");
    // A neighbouring panel owns an active recording on B of the same thread.
    const panel2 = crypto.randomUUID();
    const snapshot2 = (await rpc("boardState", {
      thread: "t1",
      panel: panel2,
    })) as { lease: number };
    await rpc("confirmPanel", {
      thread: "t1",
      panel: panel2,
      lease: snapshot2.lease,
    });
    const toB = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel: panel2,
      generation: 1,
    })) as { ticket: number | null };
    expect(toB.ticket).not.toBeNull();
    await rpc("openBoard", {
      thread: "t1",
      board: B.id,
      generation: 1,
      panel: panel2,
      ticket: toB.ticket,
    });
    const neighbour = (await rpc("startTrace", {
      thread: "t1",
      board: B.id,
      panel: panel2,
    })) as { session: string };
    const panel3 = crypto.randomUUID();
    const snapshot3 = (await rpc("boardState", {
      thread: "t1",
      panel: panel3,
    })) as { lease: number };
    await rpc("confirmPanel", {
      thread: "t1",
      panel: panel3,
      lease: snapshot3.lease,
    });
    const backA = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel: panel3,
      generation: 2,
    })) as { ticket: number | null };
    expect(backA.ticket).not.toBeNull();
    await rpc("openBoard", {
      thread: "t1",
      board: A.id,
      generation: 2,
      panel: panel3,
      ticket: backA.ticket,
    });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    const closing: Promise<unknown>[] = [];
    hoisted.rpc.call = vi.fn((method: string, input: unknown) => {
      const result = rpc(method, input);
      if (method === "closePanel") closing.push(result);
      return result;
    });
    const report = () => {};
    let first: ReturnType<typeof usePanelBoards> | undefined;
    let firstTrace: ReturnType<typeof useTrace> | undefined;
    function First() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      first = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      firstTrace = useTrace(
        "t1",
        first.board ?? "",
        report,
        first.panel,
        first.switchingRef,
      );
      stopRef.current = firstTrace.stopOwn;
      return null;
    }
    const view = await mount(createElement(First));
    await vi.waitFor(() => expect(first?.board).toBe(A.id));
    expect(firstTrace?.owned).toEqual([]);
    holdGet = true;
    let starting!: Promise<void>;
    await act(async () => {
      starting = firstTrace!.control("start");
    });
    await getHeld;
    // Close the panel while Start waits inside the SDK access check.
    await view.cleanup();
    await act(async () => {
      await Promise.all(closing);
    });
    releaseGet();
    await act(async () => {
      await starting;
    });
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT board,id,ended FROM recordings ORDER BY board")
        .all(),
    ).toEqual([{ board: B.id, id: neighbour.session, ended: null }]);
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM trace_events")
        .get(),
    ).toEqual({ n: 1 });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a refused panel switch or creation is visible on the open map, not only in the chooser", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    await rpc("openBoard", { thread: "t1", board: A.id });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "createBoard") throw Error("Map creation refused.");
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[aria-label="New map"]'),
      ).toBeTruthy(),
    );
    await act(async () => {
      view.container
        .querySelector('[aria-label="New map"]')!
        .dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() => {
      const alert = view.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Map creation refused.");
    });
    expect(view.container.textContent).not.toContain("Choose or create a map");
    expect(view.container.textContent).not.toContain("Choose map");
    // The open map toolbar stays visible alongside the refusal.
    expect(
      view.container.querySelector('[aria-label="Choose map"]'),
    ).toBeTruthy();
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("map list shows safe thumbnails and archive, restore and confirmed delete through real RPCs", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  const click = async (
    container: import("../dom").DomElement,
    label: string,
  ) => {
    const button = container.querySelector(`[aria-label="${label}"]`);
    expect(button).toBeTruthy();
    await act(async () => {
      button!.dispatchEvent(new dom.Event("click"));
    });
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "api",
            kind: "service",
            title: "API",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    const B = await createMap(host.harness, "t1", "Other");
    await rpc("openBoard", { thread: "t1", board: A.id });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[aria-label="Choose map"]'),
      ).toBeTruthy(),
    );
    await vi.waitFor(() =>
      expect(
        view.container.querySelector(`[data-thumbnail="${A.id}"]`),
      ).toBeTruthy(),
    );
    expect(
      view.container
        .querySelector(`[data-thumbnail="${A.id}"]`)!
        .querySelectorAll("rect"),
    ).toHaveLength(1);
    // A background edit refreshes the list thumbnail without opening another map.
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 1,
        nodes: [
          {
            id: "db",
            kind: "database",
            title: "DB",
            color: "gold",
            x: 300,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector(`[data-thumbnail="${A.id}"]`)!
          .querySelectorAll("rect"),
      ).toHaveLength(2),
    );
    // Archive removes it from the main list, Restore brings it back.
    await click(view.container, "Archive map Auth");
    await vi.waitFor(async () => {
      const listed = await rpc("boards", "t1");
      expect(listed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: A.id, archived: true }),
        ]),
      );
    });
    await click(view.container, "Archived maps");
    await click(view.container, "Restore map Auth");
    await vi.waitFor(async () => {
      const listed = (await rpc("boards", "t1")) as {
        id: string;
        archived: boolean;
      }[];
      expect(listed.find((b) => b.id === A.id)?.archived).toBe(false);
    });
    // Delete needs confirmation; Cancel keeps the map, confirm removes it.
    await click(view.container, "Delete map Auth");
    expect(
      view.container.querySelector('[role="alertdialog"]')?.textContent,
    ).toContain("Delete");
    await click(view.container, "Cancel delete map Auth");
    expect(view.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      ((await rpc("boards", "t1")) as { id: string }[]).some(
        (b) => b.id === A.id,
      ),
    ).toBe(true);
    await click(view.container, "Delete map Auth");
    await click(view.container, "Confirm delete map Auth");
    await vi.waitFor(async () => {
      const listed = (await rpc("boards", "t1")) as { id: string }[];
      expect(listed.map((b) => b.id)).toEqual([B.id]);
    });
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain(
        "Choose or create a map in Flux",
      ),
    );
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("return summary highlights only its shown range without camera or history changes and hidden panels do not advance the visit", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "api",
            kind: "service",
            title: "API",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        view.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 component added"),
    );
    const world = view.container.querySelector(".flux-world")!;
    const layer = world.childNodes.find(
      (node) => (node as { nodeType?: number }).nodeType === 1,
    ) as import("../dom").DomElement;
    const cameraBefore = layer.getAttribute("transform");
    const before = board.parse(
      await rpc("read", { thread: "t1", board: A.id }),
    );
    await act(async () => {
      const button = [...view.container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Show changes",
      );
      button!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="api"]')
          ?.getAttribute("data-changes"),
      ).toBe("true"),
    );
    expect(view.container.querySelector(".flux-visit")).toBeNull();
    expect(layer.getAttribute("transform")).toBe(cameraBefore);
    expect(
      board.parse(await rpc("read", { thread: "t1", board: A.id })),
    ).toMatchObject({ rev: before.rev, canUndo: before.canUndo });
    // A later background change is not added to the temporary highlight.
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 1,
        nodes: [
          {
            id: "later",
            kind: "service",
            title: "Later",
            color: "mint",
            x: 260,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-node="later"]')).toBeTruthy(),
    );
    expect(
      view.container
        .querySelector('[data-node="later"]')
        ?.getAttribute("data-changes"),
    ).toBeNull();
    await view.cleanup();

    // A hidden panel does not visit or advance the marker; showing it later
    // reports changes that happened while it was hidden.
    const B = await createMap(host.harness, "t1", "Hidden");
    await rpc("openBoard", { thread: "t1", board: B.id });
    const hiddenBaseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: B.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: B.id,
      rev: hiddenBaseline.head.rev,
      event: hiddenBaseline.head.event,
    });
    await rpc("patch", {
      thread: "t1",
      board: B.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "before",
            kind: "service",
            title: "Before",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    hoisted.visible = false;
    const hiddenView = await mount(createElement(Panel, { threadId: "t1" }));
    await rpc("patch", {
      thread: "t1",
      board: B.id,
      edit: {
        rev: 1,
        nodes: [
          {
            id: "during",
            kind: "service",
            title: "During",
            color: "gold",
            x: 260,
            y: 0,
          },
        ],
      },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(hiddenView.container.querySelector(".flux-visit")).toBeNull();
    hoisted.visible = true;
    await hiddenView.rerender(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        hiddenView.container.querySelector(".flux-visit")?.textContent,
      ).toContain("component"),
    );
    await hiddenView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

async function clickLabel(
  container: import("../dom").DomElement,
  label: string,
) {
  const button = container.querySelector(`[aria-label="${label}"]`);
  expect(button).toBeTruthy();
  await act(async () => {
    button!.dispatchEvent(new dom.Event("click"));
  });
}

async function startVoiceCall(
  container: import("../dom").DomElement,
  preferences = { ...defaultPreferences, mode: "canvas" as const },
) {
  hoisted.preferences = preferences;
  const trigger = container.querySelector(".flux-call-trigger");
  expect(trigger).toBeTruthy();
  await act(async () => {
    trigger!.dispatchEvent(new dom.Event("click"));
  });
  await vi.waitFor(() =>
    expect(FakeSocket.instances.length).toBeGreaterThan(0),
  );
  const socket = FakeSocket.instances.at(-1)!;
  await act(async () => {
    socket.onopen?.();
  });
  await vi.waitFor(() =>
    expect(socket.sent.some((text) => text.includes("offer"))).toBe(true),
  );
  await act(async () => {
    socket.onmessage?.({
      data: JSON.stringify({ type: "answer", sdp: "sdp" }),
    });
    socket.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
  });
  return socket;
}

test("Delete from the current or a neighbouring panel ends the live call and late commands are ignored", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  for (const source of ["current", "neighbour"] as const) {
    hoisted.realtime.clear();
    hoisted.preferences = { ...defaultPreferences, mode: "canvas" };
    FakeSocket.instances = [];
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    try {
      const A = await createMap(host.harness, "t1", "Auth");
      await rpc("openBoard", { thread: "t1", board: A.id });
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
        rpc(method, input),
      );
      const { default: Panel } = await import("../../src/app/panel");
      const first = await mount(createElement(Panel, { threadId: "t1" }));
      const second =
        source === "neighbour"
          ? await mount(createElement(Panel, { threadId: "t1" }))
          : undefined;
      await vi.waitFor(() =>
        expect(
          second
            ? second.container.querySelector('[aria-label="Choose map"]')
            : first.container.querySelector('[aria-label="Choose map"]'),
        ).toBeTruthy(),
      );
      const socket = await startVoiceCall(first.container);
      await vi.waitFor(() =>
        expect(
          first.container.querySelector(".flux-call-running"),
        ).toBeTruthy(),
      );
      expect(
        first.container.querySelector('[aria-label="Mute microphone"]'),
      ).toBeTruthy();
      expect(
        first.container.querySelector('[aria-label="End conversation"]'),
      ).toBeTruthy();
      const target = second ?? first;
      await clickLabel(target.container, "Delete map Auth");
      await clickLabel(target.container, "Confirm delete map Auth");
      await vi.waitFor(() => expect(socket.readyState).toBe(3));
      await vi.waitFor(() =>
        expect(first.container.textContent).toContain(
          "Choose or create a map in Flux",
        ),
      );
      expect(first.container.querySelector(".flux-call-running")).toBeNull();
      // A late provider command on the closed socket produces no result.
      const before = socket.sent.length;
      await act(async () => {
        socket.onmessage?.({
          data: JSON.stringify({
            type: "command",
            id: "late",
            version: 1,
            boardId: A.id,
            command: { action: "fit", targets: [], option: "" },
          }),
        });
      });
      expect(socket.sent).toHaveLength(before);
      await first.cleanup();
      await second?.cleanup();
      // Ordinary New map still works without a live call.
      const third = await mount(createElement(Panel, { threadId: "t1" }));
      await vi.waitFor(() =>
        expect(third.container.textContent).toContain(
          "Choose or create a map in Flux",
        ),
      );
      await clickLabel(third.container, "New map");
      await vi.waitFor(() =>
        expect(third.container.querySelector(".flux-call-running")).toBeNull(),
      );
      await vi.waitFor(() =>
        expect(
          third.container.querySelector('[aria-label="Choose map"]'),
        ).toBeTruthy(),
      );
      await third.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  }
});

test("hidden, unmounted or lost visit responses do not consume an unshown summary", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    const base = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: base.head.rev,
      event: base.head.event,
    });
    const peek = async () =>
      boardVisit.parse(await rpc("visitBoard", { thread: "t1", board: A.id }));
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "one",
            kind: "service",
            title: "One",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let delayVisit = true;
    let delayRead = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "visitBoard" && delayVisit) {
        delayVisit = false;
        arrived();
        await gate;
      } else if (method === "read" && delayRead) {
        delayRead = false;
        await gate;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const hidden = await mount(createElement(Panel, { threadId: "t1" }));
    await started;
    hoisted.visible = false;
    await hidden.rerender(createElement(Panel, { threadId: "t1" }));
    release();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(hidden.container.querySelector(".flux-visit")).toBeNull();
    expect((await peek()).summary!.ids).toEqual(["one"]);
    hoisted.visible = true;
    await hidden.rerender(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(hidden.container.querySelector(".flux-visit")).toBeTruthy(),
    );
    await vi.waitFor(async () => expect((await peek()).summary).toBeNull());
    await hidden.cleanup();

    // Unmount before the delayed answer arrives: the next mount shows it once.
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 1,
        nodes: [
          {
            id: "two",
            kind: "service",
            title: "Two",
            color: "mint",
            x: 200,
            y: 0,
          },
        ],
      },
    });
    let release2!: () => void;
    let arrived2!: () => void;
    const gate2 = new Promise<void>((resolve) => {
      release2 = resolve;
    });
    const started2 = new Promise<void>((resolve) => {
      arrived2 = resolve;
    });
    let delayVisit2 = true;
    let delayRead2 = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "visitBoard" && delayVisit2) {
        delayVisit2 = false;
        arrived2();
        await gate2;
      } else if (method === "read" && delayRead2) {
        delayRead2 = false;
        await gate2;
      }
      return rpc(method, input);
    });
    const unmounted = await mount(createElement(Panel, { threadId: "t1" }));
    await started2;
    await unmounted.cleanup();
    release2();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect((await peek()).summary!.ids).toEqual(["two"]);
    const next = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        next.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 component added"),
    );
    await vi.waitFor(async () => expect((await peek()).summary).toBeNull());
    await next.cleanup();

    // A lost visit response leaves the range pending for the next visible open.
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 2,
        nodes: [
          {
            id: "three",
            kind: "service",
            title: "Three",
            color: "gold",
            x: 0,
            y: 200,
          },
        ],
      },
    });
    let releaseRead3!: () => void;
    const read3Gate = new Promise<void>((resolve) => {
      releaseRead3 = resolve;
    });
    let delayRead3 = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "visitBoard") throw Error("Reply lost");
      if (method === "read" && delayRead3) {
        delayRead3 = false;
        await read3Gate;
      }
      return rpc(method, input);
    });
    const lost = await mount(createElement(Panel, { threadId: "t1" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(lost.container.querySelector(".flux-visit")).toBeNull();
    expect((await peek()).summary!.ids).toEqual(["three"]);
    await lost.cleanup();
    releaseRead3();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const recovered = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        recovered.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 component added"),
    );
    await vi.waitFor(async () => expect((await peek()).summary).toBeNull());
    await recovered.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("visible changes are confirmed across panels and a delayed markBoardSeen blocks duplicate summaries on quick re-entry", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    const base = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: base.head.rev,
      event: base.head.event,
    });
    const peek = async () =>
      boardVisit.parse(await rpc("visitBoard", { thread: "t1", board: A.id }));
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        first.container.querySelector('[aria-label="Choose map"]'),
      ).toBeTruthy(),
    );
    // P1 sees a change while open; the shared boundary advances immediately.
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "live",
            kind: "service",
            title: "Live",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(first.container.querySelector('[data-node="live"]')).toBeTruthy(),
    );
    await vi.waitFor(async () => expect((await peek()).summary).toBeNull());
    // Opening a second visible panel does not repeat the already seen change.
    const second = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(second.container.querySelector('[data-node="live"]')).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(second.container.querySelector(".flux-visit")).toBeNull();

    // A delayed markBoardSeen for a new visible change blocks a quick re-entry
    // until it settles, and then the re-entry still shows no duplicate.
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let delayMark = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "markBoardSeen" && delayMark) {
        delayMark = false;
        arrived();
        await gate;
      }
      return rpc(method, input);
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 1,
        nodes: [
          {
            id: "delayed",
            kind: "service",
            title: "Delayed",
            color: "mint",
            x: 220,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(
        first.container.querySelector('[data-node="delayed"]'),
      ).toBeTruthy(),
    );
    await started;
    await second.cleanup();
    const reentry = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        reentry.container.querySelector('[data-node="delayed"]'),
      ).toBeTruthy(),
    );
    expect(reentry.container.querySelector(".flux-visit")).toBeNull();
    release();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(reentry.container.querySelector(".flux-visit")).toBeNull();
    await vi.waitFor(async () => expect((await peek()).summary).toBeNull());
    await reentry.cleanup();
    await first.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("Show changes ignores a replacement with the same ID and leaves the other panel, rev and camera untouched", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    const base = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: base.head.rev,
      event: base.head.event,
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "api",
            kind: "service",
            title: "Old API",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(first.container.querySelector(".flux-visit")).toBeTruthy(),
    );
    const second = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(second.container.querySelector('[data-node="api"]')).toBeTruthy(),
    );
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev: 1, drop: ["api"] },
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 2,
        nodes: [
          {
            id: "api",
            kind: "service",
            title: "New API",
            color: "rose",
            x: 40,
            y: 40,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(
        first.container.querySelector('[data-node="api"]')?.textContent,
      ).toContain("New API"),
    );
    const world = (container: import("../dom").DomElement) => {
      const scope = container.querySelector(".flux-world")!;
      return scope.childNodes.find(
        (node) => (node as { nodeType?: number }).nodeType === 1,
      ) as import("../dom").DomElement;
    };
    const camera1 = world(first.container).getAttribute("transform");
    const camera2 = world(second.container).getAttribute("transform");
    const before = board.parse(
      await rpc("read", { thread: "t1", board: A.id }),
    );
    await act(async () => {
      const button = [...first.container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Show changes",
      );
      button!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(first.container.querySelector(".flux-visit")).toBeNull(),
    );
    expect(
      first.container
        .querySelector('[data-node="api"]')
        ?.getAttribute("data-changes"),
    ).toBeNull();
    expect(
      second.container
        .querySelector('[data-node="api"]')
        ?.getAttribute("data-changes"),
    ).toBeNull();
    expect(world(first.container).getAttribute("transform")).toBe(camera1);
    expect(world(second.container).getAttribute("transform")).toBe(camera2);
    expect(
      board.parse(await rpc("read", { thread: "t1", board: A.id })),
    ).toMatchObject({
      rev: before.rev,
      canUndo: before.canUndo,
      canRedo: before.canRedo,
    });
    await second.cleanup();
    await first.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("Dismiss keeps concurrent scene and material events for the next visible visit", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    const base = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: base.head.rev,
      event: base.head.event,
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "shown",
            kind: "service",
            title: "Shown",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(view.container.querySelector(".flux-visit")).toBeTruthy(),
    );
    // Events after the shown cut arrive while the summary is visible.
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 1,
        nodes: [
          {
            id: "tail",
            kind: "service",
            title: "Tail",
            color: "gold",
            x: 220,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-node="tail"]')).toBeTruthy(),
    );
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Tail material",
        body: "Synthetic tail",
        source: "synthetic",
        targets: [],
      },
    });
    await act(async () => {
      const button = [...view.container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Dismiss",
      );
      button!.dispatchEvent(new dom.Event("click"));
    });
    await view.cleanup();
    const next = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        next.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 component added"),
    );
    expect(next.container.querySelector(".flux-visit")?.textContent).toContain(
      "1 new material",
    );
    await next.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("restored nested level, manual Back and pointing at the real note layer expose ID/part and full inspect without transition or snapshot", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(
        private readonly callback: (
          entries: { contentRect: { width: number; height: number } }[],
        ) => void,
      ) {}
      observe() {
        this.callback([{ contentRect: { width: 900, height: 600 } }]);
      }
      disconnect() {}
    },
  );
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "gateway",
            kind: "service",
            title: "Gateway",
            color: "ice",
            x: 0,
            y: 0,
          },
          {
            id: "token",
            kind: "service",
            title: "Token Service",
            color: "mint",
            x: 0,
            y: 0,
            parent: "gateway",
          },
        ],
        addAnnotations: [
          {
            id: "question",
            title: "Open question",
            level: "",
            cases: [],
            parts: [
              {
                kind: "note",
                target: "gateway",
                title: "Open question",
                text: "Full saved question text",
                source: "",
                quote: "",
                side: "auto",
              },
            ],
          },
        ],
      },
    });
    await rpc("savePlace", {
      thread: "t1",
      board: A.id,
      place: { path: ["gateway"], view: { x: 0, y: 0, k: 1 }, at: 100 },
    });
    hoisted.preferences = { ...defaultPreferences, mode: "canvas" };
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    // Restored inside the service; the root note is not drawn at this level.
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-node="token"]')).toBeTruthy(),
    );
    expect(
      view.container.querySelector('[data-drawing="question"]'),
    ).toBeNull();
    await clickLabel(view.container, "Up one level");
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[data-node="gateway"]'),
      ).toBeTruthy(),
    );
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[data-drawing="question"]'),
      ).toBeTruthy(),
    );
    const note = view.container.querySelector('[data-drawing="question"]')!;
    const part = note.querySelector('[data-mark="note"]');
    expect(part).toBeTruthy();
    const socket = await startVoiceCall(view.container);
    await vi.waitFor(() =>
      expect(
        socket.sent.some((text) => {
          try {
            const message = JSON.parse(text) as {
              type?: string;
              text?: string;
            };
            return (
              message.type === "view" &&
              JSON.parse(message.text ?? "{}").boardId === A.id
            );
          } catch {
            return false;
          }
        }),
      ).toBe(true),
    );
    const messages = () =>
      socket.sent.map((text) => JSON.parse(text) as Record<string, unknown>);
    const world = () => {
      const scope = view.container.querySelector(".flux-world")!;
      return scope.childNodes.find(
        (node) => (node as { nodeType?: number }).nodeType === 1,
      ) as import("../dom").DomElement;
    };
    const camera = world().getAttribute("transform");
    const level = view.container
      .querySelector(".flux-map")!
      .getAttribute("data-level");
    await act(async () => {
      part!.dispatchEvent(new dom.Event("pointerover"));
    });
    await act(async () => {
      socket.onmessage?.({ data: JSON.stringify({ type: "interrupt" }) });
    });
    await vi.waitFor(() =>
      expect(
        messages().some(
          (m) =>
            m.type === "view" &&
            JSON.parse(String(m.text)).pointing === "question" &&
            JSON.parse(String(m.text)).pointedPart === 0,
        ),
      ).toBe(true),
    );
    const version = () =>
      (messages().filter((m) => m.type === "view") as { version: number }[]).at(
        -1,
      )!.version;
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "command",
          id: "inspect-note",
          version: version(),
          boardId: A.id,
          command: { action: "inspect", targets: ["question"], option: "" },
        }),
      });
    });
    await vi.waitFor(() =>
      expect(messages().some((m) => m.id === "inspect-note")).toBe(true),
    );
    const inspected = messages().find((m) => m.id === "inspect-note")!;
    expect(inspected.image).toBeUndefined();
    const inspectedText = JSON.parse(String(inspected.text)) as {
      ok: boolean;
      drawing: { id: string; parts: { kind: string; text?: string }[] };
    };
    expect(inspectedText.ok).toBe(true);
    expect(inspectedText.drawing.id).toBe("question");
    expect(inspectedText.drawing.parts[0]).toMatchObject({
      kind: "note",
      text: "Full saved question text",
    });
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "command",
          id: "point-note",
          version: version(),
          boardId: A.id,
          command: { action: "point", targets: ["question"], option: "" },
        }),
      });
    });
    await vi.waitFor(() =>
      expect(messages().some((m) => m.id === "point-note")).toBe(true),
    );
    expect(
      JSON.parse(String(messages().find((m) => m.id === "point-note")!.text)),
    ).toMatchObject({ ok: true });
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector(".flux-map")!
          .querySelector('[data-point="question"]'),
      ).toBeTruthy(),
    );
    expect(
      view.container.querySelector(".flux-map")!.getAttribute("data-level"),
    ).toBe(level);
    expect(world().getAttribute("transform")).toBe(camera);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("publishing to B without a scene change refreshes its open workspace", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "p1" }),
      spawn: async (args: { parentThreadId?: string }) =>
        makeThreadResponse({
          id: "worker0",
          projectId: "p1",
          parentThreadId: args.parentThreadId,
          originPluginId: "flux",
        }),
      send: async () => ({
        ok: true,
        delivery: "sent" as const,
        messageSequence: 1,
      }),
      stop: async () => ({ ok: true }),
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "owner", "A");
    const B = await createMap(host.harness, "owner", "B");
    const run = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Publish B" },
    })) as { run: string };
    await vi.waitFor(async () => {
      const current = (await rpc("workspace", {
        thread: "owner",
        board: A.id,
      })) as { tasks: { bound?: boolean }[] };
      expect(current.tasks[0]?.bound).toBe(true);
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { useWork } = await import("../../src/app/work");
    function App() {
      const [rev, setRev] = useState(0);
      const [scene, setScene] =
        useState<import("../../src/shared/scene").Scene>(empty);
      useEffect(() => {
        void rpc("read", { thread: "owner", board: B.id }).then((next) => {
          const state = board.parse(next);
          setScene(state);
          setRev(state.rev);
        });
      }, []);
      const work = useWork({
        thread: "owner",
        board: B.id,
        rev,
        scene,
        send: async () => undefined,
        revert: async () => undefined,
        visible: true,
        workspaceShown: true,
        channel: undefined,
        focus: undefined,
        nodes: [],
        select: () => {},
        ink: {} as never,
      });
      return createElement("div", null, work.trigger, work.tray);
    }
    const view = await mount(createElement(App));
    await act(async () => {
      view.container
        .querySelector(".flux-activity")!
        .dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain("Memory 0"),
    );
    await host.harness.behavior.callAgentTool(
      "flux_publish",
      {
        run: run.run,
        boardId: B.id,
        final: false,
        entry: {
          title: "Open B material",
          body: "Synthetic B",
          source: "synthetic",
          targets: [],
        },
      },
      { threadId: "worker0", projectId: "p1" },
    );
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain("Memory 1"),
    );
    expect(
      board.parse(await rpc("read", { thread: "owner", board: B.id })).rev,
    ).toBe(0);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

async function clickText(
  container: import("../dom").DomElement,
  label: string,
) {
  const button = [...container.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === label,
  );
  expect(button).toBeTruthy();
  await act(async () => {
    button!.dispatchEvent(new dom.Event("click"));
  });
}

test("workspace display confirms event boundary only after shown data, keeping delayed and lost material for the next summary", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    const peek = async () =>
      boardVisit.parse(await rpc("visitBoard", { thread: "t1", board: A.id }));
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[aria-label="Choose map"]'),
      ).toBeTruthy(),
    );
    await clickLabel(view.container, "Tasks and memory");
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain("Memory 0"),
    );
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let holdWorkspace = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "workspace" && holdWorkspace) {
        holdWorkspace = false;
        arrived();
        await gate;
      }
      return rpc(method, input);
    });
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Delayed material",
        body: "Synthetic delayed material",
        source: "synthetic",
        targets: [],
      },
    });
    await started;
    // The notification alone never advances the event boundary.
    hoisted.visible = false;
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    release();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(view.container.querySelector(".flux-visit")).toBeNull();
    expect((await peek()).summary).toMatchObject({ materialsAdded: 1 });
    hoisted.visible = true;
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        view.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 new material"),
    );
    await vi.waitFor(async () => expect((await peek()).summary).toBeNull());
    await view.cleanup();
    const afterDelayed = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        afterDelayed.container.querySelector('[aria-label="Choose map"]'),
      ).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(afterDelayed.container.querySelector(".flux-visit")).toBeNull();
    await afterDelayed.cleanup();

    // A lost workspace response also leaves the material for the next visit.
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "workspace") throw Error("Reply lost");
      return rpc(method, input);
    });
    const lost = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        lost.container.querySelector('[aria-label="Choose map"]'),
      ).toBeTruthy(),
    );
    await clickLabel(lost.container, "Tasks and memory");
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Lost material",
        body: "Synthetic lost material",
        source: "synthetic",
        targets: [],
      },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect((await peek()).summary).toMatchObject({ materialsAdded: 1 });
    await lost.cleanup();
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const recovered = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        recovered.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 new material"),
    );
    await recovered.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("delayed confirmation for one thread blocks duplicate summary on the same card in another thread", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        first.container.querySelector('[aria-label="Choose map"]'),
      ).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let delayMark = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "markBoardSeen" && delayMark) {
        delayMark = false;
        arrived();
        await gate;
      }
      return rpc(method, input);
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "live",
            kind: "service",
            title: "Live",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(first.container.querySelector('[data-node="live"]')).toBeTruthy(),
    );
    await started;
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(second.container.querySelector('[data-node="live"]')).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(second.container.querySelector(".flux-visit")).toBeNull();
    // The server still has the unconfirmed range until T1's mark arrives.
    const pending = boardVisit.parse(
      await rpc("visitBoard", { thread: "t2", board: A.id }),
    );
    expect(pending.summary!.ids).toEqual(["live"]);
    release();
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t2", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(second.container.querySelector(".flux-visit")).toBeNull();
    expect(first.container.querySelector(".flux-visit")).toBeNull();
    await second.cleanup();
    await first.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each(["Dismiss", "Show changes"] as const)(
  "%s keeps material published after the boundary when an extra Watch notification arrives",
  async (buttonLabel) => {
    vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    try {
      const A = await createMap(host.harness, "t1", "Auth");
      await rpc("openBoard", { thread: "t1", board: A.id });
      const baseline = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      await rpc("markBoardSeen", {
        thread: "t1",
        board: A.id,
        rev: baseline.head.rev,
        event: baseline.head.event,
      });
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "shown",
              kind: "service",
              title: "Shown",
              color: "ice",
              x: 0,
              y: 0,
            },
          ],
        },
      });
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
        rpc(method, input),
      );
      const { default: Panel } = await import("../../src/app/panel");
      const view = await mount(createElement(Panel, { threadId: "t1" }));
      await vi.waitFor(() =>
        expect(view.container.querySelector(".flux-visit")).toBeTruthy(),
      );
      await rpc("remember", {
        thread: "t1",
        board: A.id,
        entry: {
          title: "Tail material",
          body: "Synthetic tail",
          source: "synthetic",
          targets: [],
        },
      });
      await clickText(view.container, buttonLabel);
      // Watching again emits a fresh work notification with the tail event.
      await rpc("watch", {
        thread: "t1",
        board: A.id,
        worker: "worker0",
        targets: [],
        watch: false,
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      const pending = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      expect(pending.summary).toMatchObject({ materialsAdded: 1 });
      await view.cleanup();
      const next = await mount(createElement(Panel, { threadId: "t1" }));
      await vi.waitFor(() =>
        expect(
          next.container.querySelector(".flux-visit")?.textContent,
        ).toContain("1 new material"),
      );
      await vi.waitFor(async () => {
        const after = boardVisit.parse(
          await rpc("visitBoard", { thread: "t1", board: A.id }),
        );
        expect(after.summary).toBeNull();
      });
      await next.cleanup();
      await rpc("watch", {
        thread: "t1",
        board: A.id,
        worker: "worker0",
        targets: [],
        watch: false,
      });
      const again = await mount(createElement(Panel, { threadId: "t1" }));
      await vi.waitFor(() =>
        expect(
          again.container.querySelector('[aria-label="Choose map"]'),
        ).toBeTruthy(),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(again.container.querySelector(".flux-visit")).toBeNull();
      await again.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test("Show changes rejects identical replacement before and after the click while keeping unchanged range objects", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const base = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: base.head.rev,
      event: base.head.event,
    });
    const api = {
      id: "api",
      kind: "service",
      title: "API",
      color: "ice",
      x: 0,
      y: 0,
    };
    const keep = {
      id: "keep",
      kind: "service",
      title: "Keep",
      color: "mint",
      x: 200,
      y: 0,
    };
    const stay = {
      id: "stay",
      kind: "service",
      title: "Stay",
      color: "gold",
      x: 400,
      y: 0,
    };
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev: 0, nodes: [api, keep, stay] },
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(view.container.querySelector(".flux-visit")).toBeTruthy(),
    );
    let rev = board.parse(await rpc("read", { thread: "t1", board: A.id })).rev;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev, drop: ["api"] },
    });
    rev = board.parse(await rpc("read", { thread: "t1", board: A.id })).rev;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev, nodes: [api] },
    });
    rev = board.parse(await rpc("read", { thread: "t1", board: A.id })).rev;
    await act(async () => {
      const button = [...view.container.querySelectorAll("button")].find(
        (item) => item.textContent?.trim() === "Show changes",
      );
      button!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="api"]')
          ?.getAttribute("data-changes"),
      ).toBeNull(),
    );
    expect(
      view.container
        .querySelector('[data-node="keep"]')
        ?.getAttribute("data-changes"),
    ).toBe("true");
    expect(
      view.container
        .querySelector('[data-node="stay"]')
        ?.getAttribute("data-changes"),
    ).toBe("true");
    // Replacing a highlighted object with identical fields after the click
    // also removes only that object from the temporary highlight.
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev, drop: ["keep"] },
    });
    rev = board.parse(await rpc("read", { thread: "t1", board: A.id })).rev;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev, nodes: [keep] },
    });
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="keep"]')
          ?.getAttribute("data-changes"),
      ).toBeNull(),
    );
    expect(
      view.container
        .querySelector('[data-node="stay"]')
        ?.getAttribute("data-changes"),
    ).toBe("true");
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each([
  ["current", "open"],
  ["current", "new"],
  ["neighbour", "open"],
  ["neighbour", "new"],
] as const)(
  "deleting the recorded map from %s releases ownership so the same panel can %s",
  async (source, action) => {
    vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
    vi.stubGlobal("WebSocket", FakeSocket);
    hoisted.preferences = { ...defaultPreferences, mode: "canvas" };
    FakeSocket.instances = [];
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    try {
      const A = await createMap(host.harness, "t1", "Auth");
      const B = await createMap(host.harness, "t1", "B");
      await rpc("openBoard", { thread: "t1", board: A.id });
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
        rpc(method, input),
      );
      const { default: Panel } = await import("../../src/app/panel");
      const first = await mount(createElement(Panel, { threadId: "t1" }));
      const second =
        source === "neighbour"
          ? await mount(createElement(Panel, { threadId: "t1" }))
          : undefined;
      await vi.waitFor(() =>
        expect(
          second
            ? second.container.querySelector('[aria-label="Choose map"]')
            : first.container.querySelector('[aria-label="Choose map"]'),
        ).toBeTruthy(),
      );
      await clickLabel(first.container, "Sessions");
      await clickText(first.container, "Start recording");
      await vi.waitFor(() =>
        expect(
          first.container.querySelector('[aria-label="Sessions · recording"]'),
        ).toBeTruthy(),
      );
      const sessions = (await rpc("sessions", {
        thread: "t1",
        board: A.id,
      })) as { id: string; panel: string | null; ended: number | null }[];
      const active = sessions.find((session) => session.ended === null);
      expect(active?.panel).toEqual(expect.any(String));
      const session = active!.id;
      const panel = active!.panel!;
      await rpc("record", {
        thread: "t1",
        board: A.id,
        panel,
        session,
        name: "frame",
        order: 1,
        at: 1,
        data: {},
        level: "info",
        png: "iVBORw0KGgo=",
      });
      const traceDir = join(
        host.bb.storage.experimental_directory(),
        "traces",
        session,
      );
      expect(existsSync(traceDir)).toBe(true);
      const target = second ?? first;
      await clickLabel(target.container, "Delete map Auth");
      await clickLabel(target.container, "Confirm delete map Auth");
      await vi.waitFor(() =>
        expect(first.container.textContent).toContain(
          "Choose or create a map in Flux",
        ),
      );
      const db = host.bb.storage.database();
      expect(
        db
          .prepare("SELECT count(*) AS n FROM recordings WHERE board=?")
          .get(A.id),
      ).toEqual({ n: 0 });
      expect(
        db
          .prepare("SELECT count(*) AS n FROM trace_events WHERE session=?")
          .get(session),
      ).toEqual({ n: 0 });
      expect(existsSync(traceDir)).toBe(false);
      await expect(
        rpc("sessions", { thread: "t1", board: A.id }),
      ).rejects.toThrow(/unavailable/);
      if (action === "open") {
        await clickLabel(first.container, "Open map B");
        await vi.waitFor(async () =>
          expect(await rpc("boardFor", "t1")).toBe(B.id),
        );
        await vi.waitFor(() =>
          expect(
            [...first.container.querySelectorAll("strong")].some(
              (item) => item.textContent === "B",
            ),
          ).toBe(true),
        );
      } else {
        await clickLabel(first.container, "New map");
        await vi.waitFor(async () => {
          const selected = await rpc("boardFor", "t1");
          expect(selected).toEqual(expect.any(String));
          expect(selected).not.toBe(A.id);
        });
        await vi.waitFor(() =>
          expect(
            first.container.querySelector('[aria-label="Choose map"]'),
          ).toBeTruthy(),
        );
      }
      expect(first.container.querySelector(".flux-error")).toBeNull();
      await first.cleanup();
      await second?.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test("a pending start on a deleted map is released without blocking the owner while an unconfirmed stop still blocks", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t1", "B");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let holdStart = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "startTrace" && holdStart) {
        holdStart = false;
        const result = await rpc(method, input);
        arrived();
        await gate;
        return result;
      }
      return rpc(method, input);
    });
    const report = vi.fn();
    const panel = crypto.randomUUID();
    let trace: ReturnType<typeof useTrace> | undefined;
    let setKnown: ((value: readonly string[] | null) => void) | undefined;
    function App() {
      const [known, update] = useState<readonly string[] | null>([A.id, B.id]);
      setKnown = update;
      trace = useTrace("t1", A.id, report, panel, undefined, known);
      return null;
    }
    const view = await mount(createElement(App));
    let starting!: Promise<void>;
    await act(async () => {
      starting = trace!.control("start");
    });
    await started;
    await rpc("deleteBoard", { thread: "t1", board: A.id });
    await act(async () => {
      setKnown?.([B.id]);
    });
    await act(async () => {
      release();
      await starting;
    });
    expect(trace?.owned).toEqual([]);
    expect(trace?.error).toBe("");
    await act(async () => {
      await trace!.stopOwn();
    });
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
    await view.cleanup();

    // An ordinary Stop failure with the card still listed keeps ownership.
    await rpc("openBoard", { thread: "t1", board: B.id });
    let failStop = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "stopTrace" && failStop) {
        failStop = false;
        throw Error("Network reply lost");
      }
      return rpc(method, input);
    });
    let trace2: ReturnType<typeof useTrace> | undefined;
    function App2() {
      trace2 = useTrace("t1", B.id, report, panel, undefined, [A.id, B.id]);
      return null;
    }
    const second = await mount(createElement(App2));
    await act(async () => {
      await trace2!.control("start");
    });
    await vi.waitFor(() => expect(trace2?.recording).toBeDefined());
    await expect(trace2!.stopOwn()).rejects.toThrow(/Network reply lost/);
    expect(trace2?.owned).toHaveLength(1);
    await act(async () => {
      await trace2!.stopOwn();
    });
    expect(trace2?.owned).toEqual([]);
    await second.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("workspace hidden by Node gallery does not confirm material until a later visible workspace", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[aria-label="Choose map"]'),
      ).toBeTruthy(),
    );
    await clickLabel(view.container, "Tasks and memory");
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain("Memory 0"),
    );
    await clickLabel(view.container, "Node gallery");
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[aria-label="Back to map"]'),
      ).toBeTruthy(),
    );
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Gallery material",
        body: "Synthetic gallery material",
        source: "synthetic",
        targets: [],
      },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const pending = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    expect(pending.summary).toMatchObject({ materialsAdded: 1 });
    // Closing the panel directly from the gallery leaves the unshown material.
    await view.cleanup();
    const next = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        next.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 new material"),
    );
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await next.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a revision shown while visitBoard is delayed is confirmed instead of repeated on another thread", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let holdVisit = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "visitBoard" && holdVisit) {
        holdVisit = false;
        // Compute the server response before delaying its delivery.
        const result = await rpc(method, input);
        arrived();
        await gate;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await started;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "early",
            kind: "service",
            title: "Early",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(first.container.querySelector('[data-node="early"]')).toBeTruthy(),
    );
    const pending = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    expect(pending.summary!.ids).toEqual(["early"]);
    release();
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(
        second.container.querySelector('[data-node="early"]'),
      ).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(second.container.querySelector(".flux-visit")).toBeNull();
    await second.cleanup();
    await first.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a delayed non-empty visit summary keeps a concurrently displayed tail for the next visit", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "shown",
            kind: "service",
            title: "Shown",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let holdVisit = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "visitBoard" && holdVisit) {
        holdVisit = false;
        const result = await rpc(method, input);
        arrived();
        await gate;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await started;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 1,
        nodes: [
          {
            id: "tail",
            kind: "service",
            title: "Tail",
            color: "mint",
            x: 200,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-node="tail"]')).toBeTruthy(),
    );
    release();
    await vi.waitFor(() =>
      expect(view.container.querySelector(".flux-visit")).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const after = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    expect(after.summary).toMatchObject({ nodesAdded: 1 });
    expect(after.summary!.ids).toEqual(["tail"]);
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("Show changes keeps replaced objects excluded across hide and return within the highlight window", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const base = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: base.head.rev,
      event: base.head.event,
    });
    const api = {
      id: "api",
      kind: "service",
      title: "API",
      color: "ice",
      x: 0,
      y: 0,
    };
    const stay = {
      id: "stay",
      kind: "service",
      title: "Stay",
      color: "gold",
      x: 200,
      y: 0,
    };
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev: 0, nodes: [api, stay] },
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(view.container.querySelector(".flux-visit")).toBeTruthy(),
    );
    await clickText(view.container, "Show changes");
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="api"]')
          ?.getAttribute("data-changes"),
      ).toBe("true"),
    );
    let rev = board.parse(await rpc("read", { thread: "t1", board: A.id })).rev;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev, drop: ["api"] },
    });
    rev = board.parse(await rpc("read", { thread: "t1", board: A.id })).rev;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev, nodes: [api] },
    });
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="api"]')
          ?.getAttribute("data-changes"),
      ).toBeNull(),
    );
    expect(
      view.container
        .querySelector('[data-node="stay"]')
        ?.getAttribute("data-changes"),
    ).toBe("true");
    hoisted.visible = false;
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    hoisted.visible = true;
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="stay"]')
          ?.getAttribute("data-changes"),
      ).toBe("true"),
    );
    expect(
      view.container
        .querySelector('[data-node="api"]')
        ?.getAttribute("data-changes"),
    ).toBeNull();
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("Show changes does not highlight before changes succeeds and revalidates after a failure", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const base = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: base.head.rev,
      event: base.head.event,
    });
    const api = {
      id: "api",
      kind: "service",
      title: "API",
      color: "ice",
      x: 0,
      y: 0,
    };
    const keep = {
      id: "keep",
      kind: "service",
      title: "Keep",
      color: "mint",
      x: 200,
      y: 0,
    };
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev: 0, nodes: [api, keep] },
    });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let changesMode: "delay" | "pass" = "delay";
    let failChanges = false;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "changes" && changesMode === "delay") {
        changesMode = "pass";
        arrived();
        await gate;
      } else if (method === "changes" && failChanges) {
        throw Error("Changes reply lost");
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(view.container.querySelector(".flux-visit")).toBeTruthy(),
    );
    await clickText(view.container, "Show changes");
    await started;
    expect(
      view.container
        .querySelector('[data-node="api"]')
        ?.getAttribute("data-changes"),
    ).toBeNull();
    expect(
      view.container
        .querySelector('[data-node="keep"]')
        ?.getAttribute("data-changes"),
    ).toBeNull();
    release();
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="api"]')
          ?.getAttribute("data-changes"),
      ).toBe("true"),
    );
    // A later identical replacement with a failed changes check hides the
    // highlight until a successful revalidation.
    let rev = board.parse(await rpc("read", { thread: "t1", board: A.id })).rev;
    failChanges = true;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev, drop: ["keep"] },
    });
    rev = board.parse(await rpc("read", { thread: "t1", board: A.id })).rev;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev, nodes: [keep] },
    });
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="api"]')
          ?.getAttribute("data-changes"),
      ).toBeNull(),
    );
    expect(
      view.container
        .querySelector('[data-node="keep"]')
        ?.getAttribute("data-changes"),
    ).toBeNull();
    failChanges = false;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: rev + 1,
        nodes: [
          {
            id: "other",
            kind: "service",
            title: "Other",
            color: "rose",
            x: 400,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="api"]')
          ?.getAttribute("data-changes"),
      ).toBe("true"),
    );
    expect(
      view.container
        .querySelector('[data-node="keep"]')
        ?.getAttribute("data-changes"),
    ).toBeNull();
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each(["reply", "lost create reply"] as const)(
  "New keeps confirmed creation through a lost list update and delayed reconcile (%s) so recording writes own events and PNG",
  async (createCase) => {
    vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    try {
      const A = await createMap(host.harness, "t1", "A");
      await rpc("openBoard", { thread: "t1", board: A.id });
      let listStateCalls = 0;
      let releaseList!: () => void;
      let listDelayed!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      const listStarted = new Promise<void>((resolve) => {
        listDelayed = resolve;
      });
      let sabotageList = false;
      let createCalls = 0;
      let loseCreate = createCase === "lost create reply";
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "createBoard") createCalls++;
        if (loseCreate && method === "createBoard") {
          loseCreate = false;
          await rpc(method, input);
          throw Error("Create reply lost");
        }
        if (sabotageList && method === "boardState") {
          listStateCalls++;
          if (listStateCalls === 1) throw Error("List reply lost");
          if (listStateCalls === 2) {
            listDelayed();
            await listGate;
          }
        }
        return rpc(method, input);
      });
      const report = vi.fn();
      let state: ReturnType<typeof usePanelBoards> | undefined;
      let trace: ReturnType<typeof useTrace> | undefined;
      function App() {
        const stopRef = useRef<() => Promise<void>>(async () => {});
        state = usePanelBoards(
          "t1",
          hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
          report,
          stopRef,
        );
        trace = useTrace(
          "t1",
          state.board ?? "",
          report,
          state.panel,
          state.switchingRef,
          state.knownBoards,
        );
        stopRef.current = trace.stopOwn;
        return null;
      }
      const view = await mount(createElement(App));
      await vi.waitFor(() => expect(state?.board).toBe(A.id));
      sabotageList = true;
      let creating!: Promise<void>;
      await act(async () => {
        creating = state!.newBoard();
      });
      let B: string;
      if (createCase === "lost create reply") {
        await listStarted;
        // A lost create reply must not publish a pair with the old generation.
        expect(state?.board).toBe(A.id);
        expect(state?.generation).toBe(0);
        releaseList();
        await act(async () => {
          await creating;
        });
        await vi.waitFor(() => expect(state?.board).not.toBe(A.id));
        B = state!.board!;
        expect(state?.generation).toBe(1);
      } else {
        await vi.waitFor(() => expect(state?.board).not.toBe(A.id));
        B = state!.board!;
        expect(state?.generation).toBe(1);
        await listStarted;
      }
      // The panel already switched to B while the list reconcile is delayed.
      await act(async () => {
        await trace!.control("start");
      });
      await vi.waitFor(() => expect(trace?.recording).toBeDefined());
      const recording = trace!.recording!;
      expect(recording.board).toBe(B);
      expect(recording.panel).toBe(state!.panel);
      await act(async () => {
        trace!.emit?.(
          "frame",
          { marker: "from-panel" },
          "info",
          "iVBORw0KGgo=",
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const rows = (await rpc("trace", {
        thread: "t1",
        board: B,
        session: recording.session,
      })) as { seq: number; name: string; image: boolean }[];
      const frame = rows.find((row) => row.name === "panel.frame");
      expect(frame).toMatchObject({ name: "panel.frame", image: true });
      await expect(
        rpc("traceImage", {
          thread: "t1",
          board: B,
          session: recording.session,
          seq: frame!.seq,
        }),
      ).resolves.toBe("iVBORw0KGgo=");
      if (createCase === "reply") {
        releaseList();
        await act(async () => {
          await creating;
        });
      }
      expect(trace?.owned).toEqual([expect.objectContaining({ board: B })]);
      expect(createCalls).toBe(1);
      expect(
        ((await rpc("boards", "t1")) as { id: string }[]).map(
          (item) => item.id,
        ),
      ).toEqual([A.id, B]);
      await act(async () => {
        await state!.switchBoard(A.id);
      });
      expect(state?.board).toBe(A.id);
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT id,ended FROM recordings WHERE board=?")
          .all(B),
      ).toEqual([{ id: recording.session, ended: expect.any(Number) }]);
      expect(trace?.owned).toEqual([]);
      await view.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test("a revision loaded before place is delivered is not confirmed until the map is shown", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let releasePlace!: () => void;
    let placeArrived!: () => void;
    const placeGate = new Promise<void>((resolve) => {
      releasePlace = resolve;
    });
    const placeStarted = new Promise<void>((resolve) => {
      placeArrived = resolve;
    });
    let releaseVisit!: () => void;
    let visitArrived!: () => void;
    const visitGate = new Promise<void>((resolve) => {
      releaseVisit = resolve;
    });
    const visitStarted = new Promise<void>((resolve) => {
      visitArrived = resolve;
    });
    let holdPlace = true;
    let holdVisit = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "place" && holdPlace) {
        holdPlace = false;
        const result = await rpc(method, input);
        placeArrived();
        await placeGate;
        return result;
      }
      if (method === "visitBoard" && holdVisit) {
        holdVisit = false;
        const result = await rpc(method, input);
        visitArrived();
        await visitGate;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await Promise.all([placeStarted, visitStarted]);
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "early",
            kind: "service",
            title: "Early",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(async () =>
      expect(
        board.parse(await rpc("read", { thread: "t1", board: A.id })).rev,
      ).toBe(1),
    );
    releaseVisit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(view.container.querySelector('[data-node="early"]')).toBeNull();
    const pending = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    expect(pending.summary!.ids).toEqual(["early"]);
    // Closing before place arrives must leave revision 1 unconfirmed.
    await view.cleanup();
    releasePlace();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const next = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        next.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 component added"),
    );
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await next.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a revision behind Node gallery is not confirmed until the map is visible again", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[aria-label="Choose map"]'),
      ).toBeTruthy(),
    );
    await clickLabel(view.container, "Node gallery");
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[aria-label="Back to map"]'),
      ).toBeTruthy(),
    );
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "hidden",
            kind: "service",
            title: "Hidden",
            color: "gold",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const pending = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    expect(pending.summary!.ids).toEqual(["hidden"]);
    await clickLabel(view.container, "Back to map");
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-node="hidden"]')).toBeTruthy(),
    );
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("delayed place still confirms a displayed revision once without repeating on another thread", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let releasePlace!: () => void;
    let placeArrived!: () => void;
    const placeGate = new Promise<void>((resolve) => {
      releasePlace = resolve;
    });
    const placeStarted = new Promise<void>((resolve) => {
      placeArrived = resolve;
    });
    let holdPlace = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "place" && holdPlace) {
        holdPlace = false;
        const result = await rpc(method, input);
        placeArrived();
        await placeGate;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await placeStarted;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "shown",
            kind: "service",
            title: "Shown",
            color: "mint",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    releasePlace();
    await vi.waitFor(() =>
      expect(first.container.querySelector('[data-node="shown"]')).toBeTruthy(),
    );
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(
        second.container.querySelector('[data-node="shown"]'),
      ).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(second.container.querySelector(".flux-visit")).toBeNull();
    await second.cleanup();
    await first.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("reconnect revalidates Show changes exclusions after missed notifications", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  let deliver = true;
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    if (!deliver) return;
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const base = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: base.head.rev,
      event: base.head.event,
    });
    const api = {
      id: "api",
      kind: "service",
      title: "API",
      color: "ice",
      x: 0,
      y: 0,
    };
    const stay = {
      id: "stay",
      kind: "service",
      title: "Stay",
      color: "gold",
      x: 200,
      y: 0,
    };
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev: 0, nodes: [api, stay] },
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(view.container.querySelector(".flux-visit")).toBeTruthy(),
    );
    await clickText(view.container, "Show changes");
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="api"]')
          ?.getAttribute("data-changes"),
      ).toBe("true"),
    );
    expect(
      view.container
        .querySelector('[data-node="stay"]')
        ?.getAttribute("data-changes"),
    ).toBe("true");
    // Notifications are lost while the realtime connection is down.
    deliver = false;
    hoisted.connection = "reconnecting";
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    let rev = board.parse(await rpc("read", { thread: "t1", board: A.id })).rev;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev, drop: ["api"] },
    });
    rev = board.parse(await rpc("read", { thread: "t1", board: A.id })).rev;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev, nodes: [api] },
    });
    hoisted.connection = "connected";
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="api"]')
          ?.getAttribute("data-changes"),
      ).toBeNull(),
    );
    await vi.waitFor(() =>
      expect(
        view.container
          .querySelector('[data-node="stay"]')
          ?.getAttribute("data-changes"),
      ).toBe("true"),
    );
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a revision shown before a gallery-covered delayed visit response is not repeated on return", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let holdVisit = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "visitBoard" && holdVisit) {
        holdVisit = false;
        const result = await rpc(method, input);
        arrived();
        await gate;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await started;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "early",
            kind: "service",
            title: "Early",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-node="early"]')).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await clickLabel(view.container, "Node gallery");
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[aria-label="Back to map"]'),
      ).toBeTruthy(),
    );
    release();
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await view.cleanup();
    const next = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        next.container.querySelector('[aria-label="Choose map"]'),
      ).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(next.container.querySelector(".flux-visit")).toBeNull();
    await next.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("visit confirmation waits for delayed ResizeObserver and camera place before closing", async () => {
  const resizeCallbacks: ((
    entries: {
      contentRect: { width: number; height: number };
    }[],
  ) => void)[] = [];
  class DelayedResizeObserver {
    constructor(
      callback: (
        entries: {
          contentRect: { width: number; height: number };
        }[],
      ) => void,
    ) {
      resizeCallbacks.push(callback);
    }
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", DelayedResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    await rpc("savePlace", {
      thread: "t1",
      board: A.id,
      place: { path: [], view: { x: 10, y: 20, k: 1 }, at: 100 },
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() => expect(resizeCallbacks.length).toBeGreaterThan(0));
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "unmeasured",
            kind: "service",
            title: "Unmeasured",
            color: "gold",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(
        view.container.querySelector('[data-node="unmeasured"]'),
      ).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const pending = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    expect(pending.summary!.ids).toEqual(["unmeasured"]);
    // Closing before the camera is measured keeps the change for the summary.
    await view.cleanup();
    resizeCallbacks.length = 0;
    vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
    const next = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        next.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 component added"),
    );
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await next.cleanup();

    // After measurement and camera place application the shown revision is
    // confirmed once and another thread does not repeat it.
    const B = await createMap(host.harness, "t1", "B");
    await rpc("openBoard", { thread: "t1", board: B.id });
    await rpc("markBoardSeen", {
      thread: "t1",
      board: B.id,
      rev: 0,
      event: 0,
    });
    await rpc("savePlace", {
      thread: "t1",
      board: B.id,
      place: { path: [], view: { x: 5, y: 5, k: 1 }, at: 100 },
    });
    resizeCallbacks.length = 0;
    vi.stubGlobal("ResizeObserver", DelayedResizeObserver);
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const shown = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() => expect(resizeCallbacks.length).toBeGreaterThan(0));
    await rpc("patch", {
      thread: "t1",
      board: B.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "measured",
            kind: "service",
            title: "Measured",
            color: "mint",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const beforeMeasure = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: B.id }),
    );
    expect(beforeMeasure.summary!.ids).toEqual(["measured"]);
    await act(async () => {
      for (const callback of resizeCallbacks)
        callback([{ contentRect: { width: 800, height: 600 } }]);
    });
    await vi.waitFor(() =>
      expect(
        shown.container.querySelector('[data-node="measured"]'),
      ).toBeTruthy(),
    );
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: B.id }),
      );
      expect(after.summary).toBeNull();
    });
    await rpc("openBoard", { thread: "t2", board: B.id });
    const other = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(
        other.container.querySelector('[data-node="measured"]'),
      ).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(other.container.querySelector(".flux-visit")).toBeNull();
    await other.cleanup();
    await shown.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a second panel opening before the first delayed visit response does not repeat its shown revision", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const calls: { method: string; thread?: string }[] = [];
    let holdT1 = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "visitBoard" || method === "markBoardSeen")
        calls.push({ method, thread: args.thread });
      if (method === "visitBoard" && args.thread === "t1" && holdT1) {
        holdT1 = false;
        const result = await rpc(method, input);
        arrived();
        await gate;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await started;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "early",
            kind: "service",
            title: "Early",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(first.container.querySelector('[data-node="early"]')).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // T2 opens the map while T1's already computed response is still pending.
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(
        second.container.querySelector('[data-node="early"]'),
      ).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      calls.filter(
        (call) => call.method === "visitBoard" && call.thread === "t2",
      ),
    ).toHaveLength(0);
    release();
    await vi.waitFor(() => {
      const mark = calls.findIndex(
        (call) => call.method === "markBoardSeen" && call.thread === "t1",
      );
      const visit = calls.findIndex(
        (call) => call.method === "visitBoard" && call.thread === "t2",
      );
      expect(mark).toBeGreaterThanOrEqual(0);
      expect(visit).toBeGreaterThan(mark);
    });
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(second.container.querySelector(".flux-visit")).toBeNull();
    expect(first.container.querySelector(".flux-visit")).toBeNull();
    await second.cleanup();
    await first.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("unmounting a panel with a pending visit read does not block the next panel", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let t1VisitCalled!: () => void;
    const t1Started = new Promise<void>((resolve) => {
      t1VisitCalled = resolve;
    });
    let t2Visited = false;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "visitBoard" && args.thread === "t1") {
        t1VisitCalled();
        await gate;
        return rpc(method, input);
      }
      if (method === "visitBoard" && args.thread === "t2") {
        const result = await rpc(method, input);
        t2Visited = true;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await t1Started;
    await first.cleanup();
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() => expect(t2Visited).toBe(true), { timeout: 1000 });
    release();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await second.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("failed visit read and failed confirmation do not hang the next panel on the same map", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let t2Visits = 0;
    let failVisit = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "visitBoard" && args.thread === "t1" && failVisit) {
        failVisit = false;
        throw Error("Visit reply lost");
      }
      if (method === "visitBoard" && args.thread === "t2") {
        const result = await rpc(method, input);
        t2Visits++;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        hoisted.rpc.call.mock.calls.some(
          ([method, input]) =>
            method === "visitBoard" &&
            (input as { thread?: string }).thread === "t1",
        ),
      ).toBe(true),
    );
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() => expect(t2Visits).toBeGreaterThan(0), {
      timeout: 1000,
    });
    await second.cleanup();
    await first.cleanup();

    const B = await createMap(host.harness, "t1", "B");
    await rpc("openBoard", { thread: "t1", board: B.id });
    let failedConfirm = false;
    let t2VisitB = false;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string; board?: string };
      if (
        method === "markBoardSeen" &&
        args.thread === "t1" &&
        args.board === B.id
      ) {
        failedConfirm = true;
        throw Error("Confirmation reply lost");
      }
      if (method === "visitBoard" && args.thread === "t2") {
        const result = await rpc(method, input);
        t2VisitB = true;
        return result;
      }
      return rpc(method, input);
    });
    const third = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() => expect(failedConfirm).toBe(true));
    await rpc("openBoard", { thread: "t2", board: B.id });
    const fourth = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() => expect(t2VisitB).toBe(true), { timeout: 1000 });
    await fourth.cleanup();
    await third.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("unmounting while confirmation is delayed waits for the boundary before the next panel", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markCalled!: () => void;
    const markStarted = new Promise<void>((resolve) => {
      markCalled = resolve;
    });
    let t2Visited = false;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "markBoardSeen" && args.thread === "t1") {
        markCalled();
        await gate;
        return rpc(method, input);
      }
      if (method === "visitBoard" && args.thread === "t2") {
        const result = await rpc(method, input);
        t2Visited = true;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await markStarted;
    await first.cleanup();
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(t2Visited).toBe(false);
    release();
    await vi.waitFor(() => expect(t2Visited).toBe(true), { timeout: 1000 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await second.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("closing after a displayed revision before the visit response flushes the boundary and keeps rev=2", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let releaseVisit!: () => void;
    let visitArrived!: () => void;
    const visitGate = new Promise<void>((resolve) => {
      releaseVisit = resolve;
    });
    const visitStarted = new Promise<void>((resolve) => {
      visitArrived = resolve;
    });
    let releaseMark!: () => void;
    let markArrived!: () => void;
    const markGate = new Promise<void>((resolve) => {
      releaseMark = resolve;
    });
    const markStarted = new Promise<void>((resolve) => {
      markArrived = resolve;
    });
    let holdVisit = true;
    let holdFlush = true;
    let t2Visits = 0;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "visitBoard" && args.thread === "t1" && holdVisit) {
        holdVisit = false;
        const result = await rpc(method, input);
        visitArrived();
        await visitGate;
        return result;
      }
      if (method === "markBoardSeen" && args.thread === "t1" && holdFlush) {
        holdFlush = false;
        markArrived();
        await markGate;
        return rpc(method, input);
      }
      if (method === "visitBoard" && args.thread === "t2") {
        const result = await rpc(method, input);
        t2Visits++;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await visitStarted;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "one",
            kind: "service",
            title: "One",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-node="one"]')).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await view.cleanup();
    await markStarted;
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(t2Visits).toBe(0);
    releaseMark();
    await vi.waitFor(() => expect(t2Visits).toBe(1), { timeout: 1000 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(second.container.querySelector(".flux-visit")).toBeNull();
    expect(
      boardVisit.parse(await rpc("visitBoard", { thread: "t1", board: A.id }))
        .summary,
    ).toBeNull();
    await second.cleanup();
    releaseVisit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 1,
        nodes: [
          {
            id: "two",
            kind: "service",
            title: "Two",
            color: "mint",
            x: 200,
            y: 0,
          },
        ],
      },
    });
    const pending = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    expect(pending.summary).toMatchObject({ nodesAdded: 1 });
    expect(pending.summary!.ids).toEqual(["two"]);
    await rpc("openBoard", { thread: "t3", board: A.id });
    const third = await mount(createElement(Panel, { threadId: "t3" }));
    await vi.waitFor(() =>
      expect(
        third.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 component added"),
    );
    await third.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each(["unmount", "hide"] as const)(
  "a shown summary boundary is written before the next panel reads after T1 %s",
  async (closing) => {
    vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    try {
      const A = await createMap(host.harness, "t1", "Auth");
      await rpc("openBoard", { thread: "t1", board: A.id });
      const baseline = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      await rpc("markBoardSeen", {
        thread: "t1",
        board: A.id,
        rev: baseline.head.rev,
        event: baseline.head.event,
      });
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "one",
              kind: "service",
              title: "One",
              color: "ice",
              x: 0,
              y: 0,
            },
          ],
        },
      });
      let releaseMark!: () => void;
      let markArrived!: () => void;
      const markGate = new Promise<void>((resolve) => {
        releaseMark = resolve;
      });
      const markStarted = new Promise<void>((resolve) => {
        markArrived = resolve;
      });
      let holdMark = true;
      let t2Visits = 0;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { thread?: string };
        if (method === "markBoardSeen" && args.thread === "t1" && holdMark) {
          holdMark = false;
          markArrived();
          await markGate;
          return rpc(method, input);
        }
        if (method === "visitBoard" && args.thread === "t2") {
          const result = await rpc(method, input);
          t2Visits++;
          return result;
        }
        return rpc(method, input);
      });
      const { default: Panel } = await import("../../src/app/panel");
      const view = await mount(createElement(Panel, { threadId: "t1" }));
      await vi.waitFor(() =>
        expect(
          view.container.querySelector(".flux-visit")?.textContent,
        ).toContain("1 component added"),
      );
      await markStarted;
      if (closing === "hide") {
        hoisted.visible = false;
        await view.rerender(createElement(Panel, { threadId: "t1" }));
        hoisted.visible = true;
      } else {
        await view.cleanup();
      }
      await rpc("openBoard", { thread: "t2", board: A.id });
      const second = await mount(createElement(Panel, { threadId: "t2" }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(t2Visits).toBe(0);
      releaseMark();
      await vi.waitFor(() => expect(t2Visits).toBe(1), { timeout: 1000 });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(second.container.querySelector(".flux-visit")).toBeNull();
      expect(
        boardVisit.parse(await rpc("visitBoard", { thread: "t1", board: A.id }))
          .summary,
      ).toBeNull();
      await second.cleanup();
      if (closing === "hide") {
        await view.cleanup();
      }
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 1,
          nodes: [
            {
              id: "two",
              kind: "service",
              title: "Two",
              color: "mint",
              x: 200,
              y: 0,
            },
          ],
        },
      });
      const pending = boardVisit.parse(
        await rpc("visitBoard", { thread: "t1", board: A.id }),
      );
      expect(pending.summary).toMatchObject({ nodesAdded: 1 });
      expect(pending.summary!.ids).toEqual(["two"]);
      await rpc("openBoard", { thread: "t3", board: A.id });
      const third = await mount(createElement(Panel, { threadId: "t3" }));
      await vi.waitFor(() =>
        expect(
          third.container.querySelector(".flux-visit")?.textContent,
        ).toContain("1 component added"),
      );
      await third.cleanup();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);

test("a failed boundary flush after closing a panel does not hang the next panel", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let holdVisit = true;
    let flushFailed = false;
    let t2Visited = false;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "visitBoard" && args.thread === "t1" && holdVisit) {
        holdVisit = false;
        await new Promise(() => {});
      }
      if (method === "markBoardSeen" && args.thread === "t1") {
        flushFailed = true;
        throw Error("Flush failed");
      }
      if (method === "visitBoard" && args.thread === "t2") {
        const result = await rpc(method, input);
        t2Visited = true;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "one",
            kind: "service",
            title: "One",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-node="one"]')).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await view.cleanup();
    await vi.waitFor(() => expect(flushFailed).toBe(true), { timeout: 1000 });
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() => expect(t2Visited).toBe(true), { timeout: 1000 });
    await second.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("first visit without a prior marker keeps the initial event baseline when closed before its response", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "old",
            kind: "service",
            title: "Old",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Old material",
        body: "Before the first visit",
        source: "synthetic",
        targets: [],
      },
    });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let holdVisit = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "visitBoard" && args.thread === "t1" && holdVisit) {
        holdVisit = false;
        const result = await rpc(method, input);
        arrived();
        await gate;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await started;
    await vi.waitFor(() =>
      expect(first.container.querySelector('[data-node="old"]')).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await first.cleanup();
    const db = host.bb.storage.database();
    await vi.waitFor(() =>
      expect(
        db
          .prepare("SELECT rev,event FROM board_visits WHERE board=?")
          .get(A.id),
      ).toEqual({ rev: 1, event: 1 }),
    );
    release();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(second.container.querySelector('[data-node="old"]')).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(second.container.querySelector(".flux-visit")).toBeNull();
    expect(
      boardVisit.parse(await rpc("visitBoard", { thread: "t2", board: A.id }))
        .summary,
    ).toBeNull();
    await second.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("first visit displaying an empty map records zero boundary so later changes appear once", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) =>
      rpc(method, input),
    );
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(first.container.querySelector(".flux-world")).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await first.cleanup();
    const db = host.bb.storage.database();
    await vi.waitFor(() =>
      expect(
        db
          .prepare("SELECT rev,event FROM board_visits WHERE board=?")
          .get(A.id),
      ).toEqual({ rev: 0, event: 0 }),
    );
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "one",
            kind: "service",
            title: "One",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(
        second.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 component added"),
    );
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t2", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await second.cleanup();
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "New material",
        body: "After the shown empty visit",
        source: "synthetic",
        targets: [],
      },
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 1,
        nodes: [
          {
            id: "two",
            kind: "service",
            title: "Two",
            color: "mint",
            x: 200,
            y: 0,
          },
        ],
      },
    });
    await rpc("openBoard", { thread: "t3", board: A.id });
    const third = await mount(createElement(Panel, { threadId: "t3" }));
    await vi.waitFor(() => {
      const text =
        third.container.querySelector(".flux-visit")?.textContent ?? "";
      expect(text).toContain("1 component added");
      expect(text).toContain("1 new material");
    });
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t3", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await third.cleanup();
    await rpc("openBoard", { thread: "t4", board: A.id });
    const fourth = await mount(createElement(Panel, { threadId: "t4" }));
    await vi.waitFor(() =>
      expect(fourth.container.querySelector(".flux-world")).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fourth.container.querySelector(".flux-visit")).toBeNull();
    await fourth.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a first panel that never displays the map creates no visit marker", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let delayRead = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "read" && delayRead) {
        delayRead = false;
        await gate;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const db = host.bb.storage.database();
    expect(
      db
        .prepare("SELECT count(*) AS n FROM board_visits WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
    await view.cleanup();
    release();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM board_visits WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("first visit read delayed before the server and markBoardSeen first keeps pre-existing material out of the next summary", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  let releaseVisit!: () => void;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "old",
            kind: "service",
            title: "Old",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Old material",
        body: "Before the first visit",
        source: "synthetic",
        targets: [],
      },
    });
    let visitArrived!: () => void;
    releaseVisit = () => {};
    const visitGate = new Promise<void>((resolve) => {
      releaseVisit = resolve;
    });
    const visitStarted = new Promise<void>((resolve) => {
      visitArrived = resolve;
    });
    let holdVisit = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "visitBoard" && args.thread === "t1" && holdVisit) {
        holdVisit = false;
        visitArrived();
        await visitGate;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await visitStarted;
    await vi.waitFor(() =>
      expect(first.container.querySelector('[data-node="old"]')).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await first.cleanup();
    const db = host.bb.storage.database();
    await vi.waitFor(() =>
      expect(
        db
          .prepare("SELECT rev,event FROM board_visits WHERE board=?")
          .get(A.id),
      ).toEqual({ rev: 1, event: 1 }),
    );
    releaseVisit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(second.container.querySelector('[data-node="old"]')).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(second.container.querySelector(".flux-visit")).toBeNull();
    expect(
      boardVisit.parse(await rpc("visitBoard", { thread: "t2", board: A.id }))
        .summary,
    ).toBeNull();
    await second.cleanup();
  } finally {
    releaseVisit();
    await host.harness.lifecycle.dispose();
  }
});

test("first visit read delayed before the server does not confirm a revision added after the shown empty map", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  let releaseVisit!: () => void;
  let releaseMark!: () => void;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let visitArrived!: () => void;
    let markArrived!: () => void;
    releaseVisit = () => {};
    releaseMark = () => {};
    const visitGate = new Promise<void>((resolve) => {
      releaseVisit = resolve;
    });
    const markGate = new Promise<void>((resolve) => {
      releaseMark = resolve;
    });
    const visitStarted = new Promise<void>((resolve) => {
      visitArrived = resolve;
    });
    const markStarted = new Promise<void>((resolve) => {
      markArrived = resolve;
    });
    let holdVisit = true;
    let holdMark = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "visitBoard" && args.thread === "t1" && holdVisit) {
        holdVisit = false;
        visitArrived();
        await visitGate;
      }
      if (method === "markBoardSeen" && args.thread === "t1" && holdMark) {
        holdMark = false;
        markArrived();
        await markGate;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await visitStarted;
    await vi.waitFor(() =>
      expect(first.container.querySelector(".flux-world")).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await first.cleanup();
    await markStarted;
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "one",
            kind: "service",
            title: "One",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    releaseVisit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    releaseMark();
    const db = host.bb.storage.database();
    await vi.waitFor(() =>
      expect(
        db
          .prepare("SELECT rev,event FROM board_visits WHERE board=?")
          .get(A.id),
      ).toEqual({ rev: 0, event: 0 }),
    );
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(
        second.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 component added"),
    );
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t2", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await second.cleanup();
    await rpc("openBoard", { thread: "t3", board: A.id });
    const third = await mount(createElement(Panel, { threadId: "t3" }));
    await vi.waitFor(() =>
      expect(third.container.querySelector(".flux-world")).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(third.container.querySelector(".flux-visit")).toBeNull();
    await third.cleanup();
  } finally {
    releaseVisit();
    releaseMark();
    await host.harness.lifecycle.dispose();
  }
});

test("a panel that cannot restore place releases the visit queue without confirming", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let placeFailed = false;
    let t1Marks = 0;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "place" && args.thread === "t1") {
        placeFailed = true;
        throw Error("Place failed");
      }
      if (method === "markBoardSeen" && args.thread === "t1") t1Marks++;
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() => expect(placeFailed).toBe(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(first.container.querySelector(".flux-visit")).toBeNull();
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "one",
            kind: "service",
            title: "One",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(
      () =>
        expect(
          second.container.querySelector(".flux-visit")?.textContent,
        ).toContain("1 component added"),
      { timeout: 1000 },
    );
    expect(t1Marks).toBe(0);
    expect(first.container.querySelector(".flux-visit")).toBeNull();
    await second.cleanup();
    await first.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test.each(["visit-first", "mark-first"] as const)(
  "first visit delayed before the server keeps material added after the shown empty map pending (%s)",
  async (order) => {
    vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    let releaseVisit!: () => void;
    let releaseMark!: () => void;
    try {
      const A = await createMap(host.harness, "t1", "Auth");
      await rpc("openBoard", { thread: "t1", board: A.id });
      let visitArrived!: () => void;
      let markArrived!: () => void;
      releaseVisit = () => {};
      releaseMark = () => {};
      const visitGate = new Promise<void>((resolve) => {
        releaseVisit = resolve;
      });
      const markGate = new Promise<void>((resolve) => {
        releaseMark = resolve;
      });
      const visitStarted = new Promise<void>((resolve) => {
        visitArrived = resolve;
      });
      const markStarted = new Promise<void>((resolve) => {
        markArrived = resolve;
      });
      let holdVisit = true;
      let holdMark = true;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { thread?: string };
        if (method === "visitBoard" && args.thread === "t1" && holdVisit) {
          holdVisit = false;
          visitArrived();
          await visitGate;
        }
        if (method === "markBoardSeen" && args.thread === "t1" && holdMark) {
          holdMark = false;
          markArrived();
          await markGate;
        }
        return rpc(method, input);
      });
      const { default: Panel } = await import("../../src/app/panel");
      const first = await mount(createElement(Panel, { threadId: "t1" }));
      await visitStarted;
      await vi.waitFor(() =>
        expect(first.container.querySelector(".flux-world")).toBeTruthy(),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await first.cleanup();
      await markStarted;
      await rpc("remember", {
        thread: "t1",
        board: A.id,
        entry: {
          title: "New material",
          body: "After the shown empty map",
          source: "synthetic",
          targets: [],
        },
      });
      if (order === "visit-first") {
        releaseVisit();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        releaseMark();
      } else {
        releaseMark();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        releaseVisit();
      }
      const db = host.bb.storage.database();
      await vi.waitFor(() =>
        expect(
          db
            .prepare("SELECT rev,event FROM board_visits WHERE board=?")
            .get(A.id),
        ).toEqual({ rev: 0, event: 0 }),
      );
      await rpc("openBoard", { thread: "t2", board: A.id });
      const second = await mount(createElement(Panel, { threadId: "t2" }));
      await vi.waitFor(() =>
        expect(
          second.container.querySelector(".flux-visit")?.textContent,
        ).toContain("1 new material"),
      );
      await vi.waitFor(async () => {
        const after = boardVisit.parse(
          await rpc("visitBoard", { thread: "t2", board: A.id }),
        );
        expect(after.summary).toBeNull();
      });
      await second.cleanup();
      await rpc("openBoard", { thread: "t3", board: A.id });
      const third = await mount(createElement(Panel, { threadId: "t3" }));
      await vi.waitFor(() =>
        expect(third.container.querySelector(".flux-world")).toBeTruthy(),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(third.container.querySelector(".flux-visit")).toBeNull();
      await third.cleanup();
    } finally {
      releaseVisit();
      releaseMark();
      await host.harness.lifecycle.dispose();
    }
  },
);

test.each(["visit-first", "mark-first"] as const)(
  "first visit delayed before the server keeps old material excluded when a new revision is added after close (%s)",
  async (order) => {
    vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    let releaseVisit!: () => void;
    let releaseMark!: () => void;
    try {
      const A = await createMap(host.harness, "t1", "Auth");
      await rpc("openBoard", { thread: "t1", board: A.id });
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "old",
              kind: "service",
              title: "Old",
              color: "ice",
              x: 0,
              y: 0,
            },
          ],
        },
      });
      await rpc("remember", {
        thread: "t1",
        board: A.id,
        entry: {
          title: "Old material",
          body: "Before the first visit",
          source: "synthetic",
          targets: [],
        },
      });
      let visitArrived!: () => void;
      let markArrived!: () => void;
      releaseVisit = () => {};
      releaseMark = () => {};
      const visitGate = new Promise<void>((resolve) => {
        releaseVisit = resolve;
      });
      const markGate = new Promise<void>((resolve) => {
        releaseMark = resolve;
      });
      const visitStarted = new Promise<void>((resolve) => {
        visitArrived = resolve;
      });
      const markStarted = new Promise<void>((resolve) => {
        markArrived = resolve;
      });
      let holdVisit = true;
      let holdMark = true;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { thread?: string };
        if (method === "visitBoard" && args.thread === "t1" && holdVisit) {
          holdVisit = false;
          visitArrived();
          await visitGate;
        }
        if (method === "markBoardSeen" && args.thread === "t1" && holdMark) {
          holdMark = false;
          markArrived();
          await markGate;
        }
        return rpc(method, input);
      });
      const { default: Panel } = await import("../../src/app/panel");
      const first = await mount(createElement(Panel, { threadId: "t1" }));
      await visitStarted;
      await vi.waitFor(() =>
        expect(first.container.querySelector('[data-node="old"]')).toBeTruthy(),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await first.cleanup();
      await markStarted;
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 1,
          nodes: [
            {
              id: "new",
              kind: "service",
              title: "New",
              color: "mint",
              x: 200,
              y: 0,
            },
          ],
        },
      });
      if (order === "visit-first") {
        releaseVisit();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        releaseMark();
      } else {
        releaseMark();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        releaseVisit();
      }
      const db = host.bb.storage.database();
      await vi.waitFor(() =>
        expect(
          db
            .prepare("SELECT rev,event FROM board_visits WHERE board=?")
            .get(A.id),
        ).toEqual({ rev: 1, event: 1 }),
      );
      await rpc("openBoard", { thread: "t2", board: A.id });
      const second = await mount(createElement(Panel, { threadId: "t2" }));
      await vi.waitFor(() => {
        const text =
          second.container.querySelector(".flux-visit")?.textContent ?? "";
        expect(text).toContain("1 component added");
        expect(text).not.toContain("material");
      });
      await vi.waitFor(async () => {
        const after = boardVisit.parse(
          await rpc("visitBoard", { thread: "t2", board: A.id }),
        );
        expect(after.summary).toBeNull();
      });
      await second.cleanup();
      await rpc("openBoard", { thread: "t3", board: A.id });
      const third = await mount(createElement(Panel, { threadId: "t3" }));
      await vi.waitFor(() =>
        expect(third.container.querySelector(".flux-world")).toBeTruthy(),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(third.container.querySelector(".flux-visit")).toBeNull();
      await third.cleanup();
    } finally {
      releaseVisit();
      releaseMark();
      await host.harness.lifecycle.dispose();
    }
  },
);

test.each(["visit-first", "mark-first"] as const)(
  "first visit delayed before the server leaves only later material and revision in the next summary (%s)",
  async (order) => {
    vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    let releaseVisit!: () => void;
    let releaseMark!: () => void;
    try {
      const A = await createMap(host.harness, "t1", "Auth");
      await rpc("openBoard", { thread: "t1", board: A.id });
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "old",
              kind: "service",
              title: "Old",
              color: "ice",
              x: 0,
              y: 0,
            },
          ],
        },
      });
      await rpc("remember", {
        thread: "t1",
        board: A.id,
        entry: {
          title: "Old material",
          body: "Before the first visit",
          source: "synthetic",
          targets: [],
        },
      });
      let visitArrived!: () => void;
      let markArrived!: () => void;
      releaseVisit = () => {};
      releaseMark = () => {};
      const visitGate = new Promise<void>((resolve) => {
        releaseVisit = resolve;
      });
      const markGate = new Promise<void>((resolve) => {
        releaseMark = resolve;
      });
      const visitStarted = new Promise<void>((resolve) => {
        visitArrived = resolve;
      });
      const markStarted = new Promise<void>((resolve) => {
        markArrived = resolve;
      });
      let holdVisit = true;
      let holdMark = true;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { thread?: string };
        if (method === "visitBoard" && args.thread === "t1" && holdVisit) {
          holdVisit = false;
          visitArrived();
          await visitGate;
        }
        if (method === "markBoardSeen" && args.thread === "t1" && holdMark) {
          holdMark = false;
          markArrived();
          await markGate;
        }
        return rpc(method, input);
      });
      const { default: Panel } = await import("../../src/app/panel");
      const first = await mount(createElement(Panel, { threadId: "t1" }));
      await visitStarted;
      await vi.waitFor(() =>
        expect(first.container.querySelector('[data-node="old"]')).toBeTruthy(),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await first.cleanup();
      await markStarted;
      await rpc("remember", {
        thread: "t1",
        board: A.id,
        entry: {
          title: "New material",
          body: "After the first close",
          source: "synthetic",
          targets: [],
        },
      });
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 1,
          nodes: [
            {
              id: "new",
              kind: "service",
              title: "New",
              color: "mint",
              x: 200,
              y: 0,
            },
          ],
        },
      });
      if (order === "visit-first") {
        releaseVisit();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        releaseMark();
      } else {
        releaseMark();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        releaseVisit();
      }
      const db = host.bb.storage.database();
      await vi.waitFor(() =>
        expect(
          db
            .prepare("SELECT rev,event FROM board_visits WHERE board=?")
            .get(A.id),
        ).toEqual({ rev: 1, event: 1 }),
      );
      await rpc("openBoard", { thread: "t2", board: A.id });
      const second = await mount(createElement(Panel, { threadId: "t2" }));
      await vi.waitFor(() => {
        const text =
          second.container.querySelector(".flux-visit")?.textContent ?? "";
        expect(text).toContain("1 component added");
        expect(text).toContain("1 new material");
        expect(text).not.toContain("2 new materials");
      });
      await vi.waitFor(async () => {
        const after = boardVisit.parse(
          await rpc("visitBoard", { thread: "t2", board: A.id }),
        );
        expect(after.summary).toBeNull();
      });
      await second.cleanup();
      await rpc("openBoard", { thread: "t3", board: A.id });
      const third = await mount(createElement(Panel, { threadId: "t3" }));
      await vi.waitFor(() =>
        expect(third.container.querySelector(".flux-world")).toBeTruthy(),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(third.container.querySelector(".flux-visit")).toBeNull();
      await third.cleanup();
    } finally {
      releaseVisit();
      releaseMark();
      await host.harness.lifecycle.dispose();
    }
  },
);

test("a scene read error in one panel releases the visit queue without confirming", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let readFailed = false;
    let t1Marks = 0;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "read" && args.thread === "t1") {
        readFailed = true;
        throw Error("Read failed");
      }
      if (method === "markBoardSeen" && args.thread === "t1") t1Marks++;
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() => expect(readFailed).toBe(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(first.container.querySelector(".flux-visit")).toBeNull();
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "New material",
        body: "After the failed scene read",
        source: "synthetic",
        targets: [],
      },
    });
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(
      () =>
        expect(
          second.container.querySelector(".flux-visit")?.textContent,
        ).toContain("1 new material"),
      { timeout: 1000 },
    );
    expect(t1Marks).toBe(0);
    expect(first.container.querySelector(".flux-visit")).toBeNull();
    await second.cleanup();
    await first.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("first visit confirmation snapshot is not overwritten by reopening the map in the same thread", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  let releaseMark!: () => void;
  let second:
    | { cleanup: () => Promise<void>; container: import("../dom").DomElement }
    | undefined;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let markArrived!: () => void;
    let secondPlaceArrived!: () => void;
    releaseMark = () => {};
    const markGate = new Promise<void>((resolve) => {
      releaseMark = resolve;
    });
    const markStarted = new Promise<void>((resolve) => {
      markArrived = resolve;
    });
    const secondPlace = new Promise<void>((resolve) => {
      secondPlaceArrived = resolve;
    });
    let holdMark = true;
    let places = 0;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "place" && args.thread === "t1") {
        const result = await rpc(method, input);
        places++;
        if (places === 2) secondPlaceArrived();
        return result;
      }
      if (method === "markBoardSeen" && args.thread === "t1" && holdMark) {
        holdMark = false;
        markArrived();
        await markGate;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(first.container.querySelector(".flux-world")).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await first.cleanup();
    await markStarted;
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Late material",
        body: "After the shown empty map",
        source: "synthetic",
        targets: [],
      },
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "late",
            kind: "service",
            title: "Late",
            color: "mint",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    second = await mount(createElement(Panel, { threadId: "t1" }));
    await secondPlace;
    releaseMark();
    await vi.waitFor(() => {
      const text =
        second!.container.querySelector(".flux-visit")?.textContent ?? "";
      expect(text).toContain("1 component added");
      expect(text).toContain("1 new material");
      expect(text).not.toContain("2 new materials");
    });
    const db = host.bb.storage.database();
    await vi.waitFor(() =>
      expect(
        db
          .prepare("SELECT rev,event FROM board_visits WHERE board=?")
          .get(A.id),
      ).toEqual({ rev: 1, event: 1 }),
    );
    await second.cleanup();
    second = undefined;
    await rpc("openBoard", { thread: "t2", board: A.id });
    const third = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(third.container.querySelector(".flux-world")).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(third.container.querySelector(".flux-visit")).toBeNull();
    await third.cleanup();
  } finally {
    releaseMark();
    await second?.cleanup();
    await host.harness.lifecycle.dispose();
  }
});

test("a gallery-covered panel releases the visit queue while another panel receives new material", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    let t1Visits = 0;
    let remembered = false;
    let t1MarksAfterRemember = 0;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "visitBoard" && args.thread === "t1") {
        const result = await rpc(method, input);
        t1Visits++;
        return result;
      }
      if (method === "markBoardSeen" && args.thread === "t1" && remembered) {
        t1MarksAfterRemember++;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        first.container.querySelector('[aria-label="Choose map"]'),
      ).toBeTruthy(),
    );
    await clickLabel(first.container, "Node gallery");
    await vi.waitFor(() =>
      expect(
        first.container.querySelector('[aria-label="Back to map"]'),
      ).toBeTruthy(),
    );
    const visitsBefore = t1Visits;
    hoisted.visible = false;
    await first.rerender(createElement(Panel, { threadId: "t1" }));
    hoisted.visible = true;
    await first.rerender(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() => expect(t1Visits).toBeGreaterThan(visitsBefore));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Gallery new material",
        body: "While the first panel stays in the gallery",
        source: "synthetic",
        targets: [],
      },
    });
    remembered = true;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(
      () =>
        expect(
          second.container.querySelector(".flux-visit")?.textContent,
        ).toContain("1 new material"),
      { timeout: 1000 },
    );
    expect(t1MarksAfterRemember).toBe(0);
    expect(first.container.querySelector(".flux-visit")).toBeNull();
    await second.cleanup();
    await first.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a delayed summary keeps the shown workspace event boundary without confirming unseen material", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  let releaseVisit!: () => void;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    const baseline = boardVisit.parse(
      await rpc("visitBoard", { thread: "t1", board: A.id }),
    );
    await rpc("markBoardSeen", {
      thread: "t1",
      board: A.id,
      rev: baseline.head.rev,
      event: baseline.head.event,
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "change",
            kind: "service",
            title: "Change",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    let visitArrived!: () => void;
    releaseVisit = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseVisit = resolve;
    });
    const started = new Promise<void>((resolve) => {
      visitArrived = resolve;
    });
    let holdVisit = true;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "visitBoard" && holdVisit) {
        holdVisit = false;
        const result = await rpc(method, input);
        visitArrived();
        await gate;
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const first = await mount(createElement(Panel, { threadId: "t1" }));
    await started;
    await clickLabel(first.container, "Tasks and memory");
    await vi.waitFor(() =>
      expect(first.container.textContent).toContain("Memory 0"),
    );
    const memoryTab = [...first.container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim().startsWith("Memory"),
    );
    expect(memoryTab).toBeTruthy();
    await act(async () => {
      memoryTab!.dispatchEvent(new dom.Event("click"));
    });
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Seen material",
        body: "Displayed in the workspace",
        source: "synthetic",
        targets: [],
      },
    });
    await vi.waitFor(() =>
      expect(first.container.textContent).toContain("Seen material"),
    );
    await clickLabel(first.container, "Close workspace");
    await vi.waitFor(() =>
      expect(
        first.container.querySelector('[aria-label="Map workspace"]'),
      ).toBeNull(),
    );
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Unseen material",
        body: "Published after closing the workspace",
        source: "synthetic",
        targets: [],
      },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    releaseVisit();
    await vi.waitFor(() =>
      expect(
        first.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 component added"),
    );
    const db = host.bb.storage.database();
    await vi.waitFor(() =>
      expect(
        db
          .prepare("SELECT rev,event FROM board_visits WHERE board=?")
          .get(A.id),
      ).toEqual({ rev: 1, event: 1 }),
    );
    await first.cleanup();
    await rpc("openBoard", { thread: "t2", board: A.id });
    const second = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() => {
      const text =
        second.container.querySelector(".flux-visit")?.textContent ?? "";
      expect(text).toContain("1 new material");
      expect(text).not.toContain("2 new materials");
    });
    await vi.waitFor(async () => {
      const after = boardVisit.parse(
        await rpc("visitBoard", { thread: "t2", board: A.id }),
      );
      expect(after.summary).toBeNull();
    });
    await second.cleanup();
  } finally {
    releaseVisit();
    await host.harness.lifecycle.dispose();
  }
});

test.each(["place-delayed", "visit-delayed", "both-delayed"] as const)(
  "first visit keeps its opening snapshot when Workspace is shown before delayed opening calls (%s)",
  async (order) => {
    vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      sdk: threadSdk(),
    });
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    let releasePlace!: () => void;
    let releaseVisit!: () => void;
    let releaseMark!: () => void;
    let second:
      | { cleanup: () => Promise<void>; container: import("../dom").DomElement }
      | undefined;
    try {
      const A = await createMap(host.harness, "t1", "Auth");
      await rpc("openBoard", { thread: "t1", board: A.id });
      let placeArrived!: () => void;
      let visitArrived!: () => void;
      let markArrived!: () => void;
      releasePlace = () => {};
      releaseVisit = () => {};
      releaseMark = () => {};
      const placeGate = new Promise<void>((resolve) => {
        releasePlace = resolve;
      });
      const visitGate = new Promise<void>((resolve) => {
        releaseVisit = resolve;
      });
      const markGate = new Promise<void>((resolve) => {
        releaseMark = resolve;
      });
      const placeStarted = new Promise<void>((resolve) => {
        placeArrived = resolve;
      });
      const visitStarted = new Promise<void>((resolve) => {
        visitArrived = resolve;
      });
      const markStarted = new Promise<void>((resolve) => {
        markArrived = resolve;
      });
      let held = 0;
      let heldDone = 0;
      let holdPlace = order !== "visit-delayed";
      let holdVisit = order !== "place-delayed";
      let holdMark = true;
      const done = () => {
        heldDone++;
      };
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const args = input as { thread?: string };
        if (method === "place" && args.thread === "t1" && holdPlace) {
          holdPlace = false;
          held++;
          placeArrived();
          await placeGate;
          const result = await rpc(method, input);
          done();
          return result;
        }
        if (method === "visitBoard" && args.thread === "t1" && holdVisit) {
          holdVisit = false;
          held++;
          visitArrived();
          await visitGate;
          const result = await rpc(method, input);
          done();
          return result;
        }
        if (method === "markBoardSeen" && args.thread === "t1" && holdMark) {
          holdMark = false;
          markArrived();
          await markGate;
        }
        return rpc(method, input);
      });
      const { default: Panel } = await import("../../src/app/panel");
      const first = await mount(createElement(Panel, { threadId: "t1" }));
      if (holdPlace) {
        await placeStarted;
      } else {
        await vi.waitFor(() =>
          expect(
            first.container.querySelector('[aria-label="Tasks and memory"]'),
          ).toBeTruthy(),
        );
      }
      if (holdVisit) await visitStarted;
      await vi.waitFor(() =>
        expect(
          first.container.querySelector('[aria-label="Tasks and memory"]'),
        ).toBeTruthy(),
      );
      await clickLabel(first.container, "Tasks and memory");
      await vi.waitFor(() =>
        expect(first.container.textContent).toContain("Memory 0"),
      );
      await first.cleanup();
      await markStarted;
      await rpc("remember", {
        thread: "t1",
        board: A.id,
        entry: {
          title: "Late material",
          body: "Saved after the shown empty workspace",
          source: "synthetic",
          targets: [],
        },
      });
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "late",
              kind: "service",
              title: "Late",
              color: "mint",
              x: 0,
              y: 0,
            },
          ],
        },
      });
      releasePlace();
      releaseVisit();
      await vi.waitFor(() => expect(heldDone).toBe(held));
      releaseMark();
      const db = host.bb.storage.database();
      await vi.waitFor(() =>
        expect(
          db
            .prepare("SELECT rev,event FROM board_visits WHERE board=?")
            .get(A.id),
        ).toEqual({ rev: 0, event: 0 }),
      );
      await rpc("openBoard", { thread: "t2", board: A.id });
      second = await mount(createElement(Panel, { threadId: "t2" }));
      await vi.waitFor(() => {
        const text =
          second!.container.querySelector(".flux-visit")?.textContent ?? "";
        expect(text).toContain("1 component added");
        expect(text).toContain("1 new material");
        expect(text).not.toContain("2 new materials");
      });
      await vi.waitFor(() =>
        expect(
          db
            .prepare("SELECT rev,event FROM board_visits WHERE board=?")
            .get(A.id),
        ).toEqual({ rev: 1, event: 1 }),
      );
      await second.cleanup();
      second = undefined;
    } finally {
      releasePlace();
      releaseVisit();
      releaseMark();
      await second?.cleanup();
      await host.harness.lifecycle.dispose();
    }
  },
);

test("a hidden panel does not capture the first visible visit snapshot before it is shown", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let placeCalls = 0;
    let firstPlace!: () => void;
    const placeDone = new Promise<void>((resolve) => {
      firstPlace = resolve;
    });
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "place" && args.thread === "t1") {
        const result = await rpc(method, input);
        placeCalls++;
        firstPlace();
        return result;
      }
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    hoisted.visible = false;
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await placeDone;
    expect(placeCalls).toBe(1);
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Before first show",
        body: "Saved while the panel was loaded hidden",
        source: "synthetic",
        targets: [],
      },
    });
    hoisted.visible = true;
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(view.container.querySelector(".flux-world")).toBeTruthy(),
    );
    const db = host.bb.storage.database();
    await vi.waitFor(() =>
      expect(
        db
          .prepare("SELECT rev,event FROM board_visits WHERE board=?")
          .get(A.id),
      ).toEqual({ rev: 0, event: 1 }),
    );
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "After first show",
        body: "Published after the first visible visit",
        source: "synthetic",
        targets: [],
      },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    hoisted.visible = false;
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    hoisted.visible = true;
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    await vi.waitFor(() =>
      expect(
        view.container.querySelector(".flux-visit")?.textContent,
      ).toContain("1 new material"),
    );
    await vi.waitFor(() =>
      expect(
        db
          .prepare("SELECT rev,event FROM board_visits WHERE board=?")
          .get(A.id),
      ).toEqual({ rev: 0, event: 2 }),
    );
    expect(placeCalls).toBe(1);
    await view.cleanup();
    await rpc("openBoard", { thread: "t2", board: A.id });
    const next = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(next.container.querySelector(".flux-world")).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(next.container.querySelector(".flux-visit")).toBeNull();
    await next.cleanup();
  } finally {
    hoisted.visible = true;
    await host.harness.lifecycle.dispose();
  }
});

test("an interrupted visit and late opening calls do not fixate the next visible visit snapshot", async () => {
  vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  let releasePlace!: () => void;
  let releaseVisit!: () => void;
  try {
    const A = await createMap(host.harness, "t1", "Auth");
    await rpc("openBoard", { thread: "t1", board: A.id });
    let placeArrived!: () => void;
    let visitArrived!: () => void;
    releasePlace = () => {};
    releaseVisit = () => {};
    const placeGate = new Promise<void>((resolve) => {
      releasePlace = resolve;
    });
    const visitGate = new Promise<void>((resolve) => {
      releaseVisit = resolve;
    });
    const placeStarted = new Promise<void>((resolve) => {
      placeArrived = resolve;
    });
    const visitStarted = new Promise<void>((resolve) => {
      visitArrived = resolve;
    });
    let holdPlace = true;
    let holdVisit = true;
    let heldDone = 0;
    let placeCalls = 0;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      const args = input as { thread?: string };
      if (method === "place" && args.thread === "t1" && holdPlace) {
        holdPlace = false;
        placeArrived();
        await placeGate;
        const result = await rpc(method, input);
        heldDone++;
        return result;
      }
      if (method === "visitBoard" && args.thread === "t1" && holdVisit) {
        holdVisit = false;
        visitArrived();
        await visitGate;
        const result = await rpc(method, input);
        heldDone++;
        return result;
      }
      if (method === "place" && args.thread === "t1") placeCalls++;
      return rpc(method, input);
    });
    const { default: Panel } = await import("../../src/app/panel");
    const view = await mount(createElement(Panel, { threadId: "t1" }));
    await Promise.all([placeStarted, visitStarted]);
    hoisted.visible = false;
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Before return",
        body: "Saved after the interrupted opening",
        source: "synthetic",
        targets: [],
      },
    });
    hoisted.visible = true;
    await view.rerender(createElement(Panel, { threadId: "t1" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    releasePlace();
    releaseVisit();
    await vi.waitFor(() => expect(heldDone).toBe(2));
    await vi.waitFor(() =>
      expect(view.container.querySelector(".flux-world")).toBeTruthy(),
    );
    const db = host.bb.storage.database();
    await vi.waitFor(() =>
      expect(
        db
          .prepare("SELECT rev,event FROM board_visits WHERE board=?")
          .get(A.id),
      ).toEqual({ rev: 0, event: 1 }),
    );
    expect(placeCalls).toBe(0);
    await view.cleanup();
    await rpc("openBoard", { thread: "t2", board: A.id });
    const next = await mount(createElement(Panel, { threadId: "t2" }));
    await vi.waitFor(() =>
      expect(next.container.querySelector(".flux-world")).toBeTruthy(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(next.container.querySelector(".flux-visit")).toBeNull();
    await next.cleanup();
  } finally {
    releasePlace();
    releaseVisit();
    await host.harness.lifecycle.dispose();
  }
});

test.each([true, false])(
  "guarded switch reconciles a lost openBoard reply without repeating the operation (applied = %s)",
  async (applied) => {
    let current = "A";
    let opens = 0;
    let reserves = 0;
    let tickets = 0;
    const stopped = vi.fn(async () => {});
    hoisted.rpc.call = vi.fn(async (method: string) => {
      if (method === "boardFor") return current;
      if (method === "reserveBoardSwitch") {
        reserves++;
        return { ticket: ++tickets, generation: 0 };
      }
      if (method === "boardState" || method === "confirmPanel") {
        const cards = ["A", "B"].map((id) => ({
          id,
          name: id,
          archived: false,
          selected: current === id,
          generation: 1,
          lease: 1,
          createdAt: 0,
          lastActivity: 0,
          thumbnail: { nodes: [], links: [] },
        }));
        return { board: current, generation: 1, lease: 1, boards: cards };
      }
      if (method === "openBoard") {
        opens++;
        if (applied) current = "B";
        throw Error("reply lost");
      }
      if (method === "boardSwitchStatus") {
        if (applied)
          return {
            status: "applied",
            board: "B",
            from: "A",
            sourceGeneration: 0,
            generation: 1,
            archived: false,
            name: "B",
            currentBoard: "B",
            currentGeneration: 1,
          };
        return {
          status: "failed",
          error: "reply lost",
          currentBoard: "A",
          currentGeneration: 0,
        };
      }
      throw Error("unexpected " + method);
    });
    let state: ReturnType<typeof usePanelBoards> | undefined;
    const stopRef = { current: stopped };
    const report = () => {};
    function App() {
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      return createElement("div", null, state.board ?? "");
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe("A"));
    let result: import("../../src/shared/boards").BoardSwitchResult | undefined;
    await act(async () => {
      result = await state!.switchBoardGuarded("B", {
        id: "voice-1",
        from: "A",
        generation: 0,
        call: "call-1",
      });
    });
    expect(opens).toBe(1);
    expect(reserves).toBe(1);
    expect(stopped).toHaveBeenCalledTimes(1);
    if (applied) {
      expect(result).toMatchObject({
        ok: true,
        board: "B",
        reconciled: true,
        generation: 1,
      });
      expect(state?.board).toBe("B");
    } else {
      expect(result).toMatchObject({
        ok: false,
        error: "reply lost",
      });
      expect(state?.board).toBe("A");
    }
    await view.cleanup();
  },
);

test("aborting a voice switch on hide/end revokes it before or after openBoard", async () => {
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  let stopStarted!: () => void;
  const stopEntered = new Promise<void>((resolve) => {
    stopStarted = resolve;
  });
  let releaseOpen!: () => void;
  const openGate = new Promise<void>((resolve) => {
    releaseOpen = resolve;
  });
  let openStarted!: () => void;
  const openEntered = new Promise<void>((resolve) => {
    openStarted = resolve;
  });
  const methods: string[] = [];
  hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
    methods.push(method);
    if (method === "boardFor") return "A";
    if (method === "reserveBoardSwitch") return { ticket: 1, generation: 0 };
    if (method === "boardState" || method === "confirmPanel")
      return { board: "A", generation: 0, lease: 1, boards: [] };
    if (method === "openBoard") {
      openStarted();
      await openGate;
      return {
        id: (input as { board: string }).board,
        name: "B",
        archived: false,
        selected: true,
        generation: 1,
        lease: 1,
        createdAt: 0,
        lastActivity: 0,
      };
    }
    throw Error("unexpected " + method);
  });
  const stopRef = {
    current: async () => {
      stopStarted();
      await stopGate;
    },
  };
  let state: ReturnType<typeof usePanelBoards> | undefined;
  const report = () => {};
  function App() {
    state = usePanelBoards(
      "t1",
      hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
      report,
      stopRef,
    );
    return createElement("div", null, state.board ?? "");
  }
  const view = await mount(createElement(App));
  await vi.waitFor(() => expect(state?.board).toBe("A"));
  // Hide/end during stopOwn: recording A stops, openBoard is never invoked.
  const first = new AbortController();
  let pending!: Promise<import("../../src/shared/boards").BoardSwitchResult>;
  await act(async () => {
    pending = state!.switchBoardGuarded(
      "B",
      { id: "voice-1", from: "A", generation: 0, call: "call-1" },
      first.signal,
    );
  });
  await stopEntered;
  first.abort();
  releaseStop();
  const cancelled = await pending;
  expect(cancelled).toMatchObject({
    ok: false,
    error: "Map switch cancelled.",
  });
  expect(methods).not.toContain("openBoard");
  expect(state?.board).toBe("A");
  // Hide/end after openBoard started: the late reply must not apply B.
  stopRef.current = async () => {};
  const second = new AbortController();
  await act(async () => {
    pending = state!.switchBoardGuarded(
      "B",
      { id: "voice-2", from: "A", generation: 0, call: "call-2" },
      second.signal,
    );
  });
  await openEntered;
  second.abort();
  releaseOpen();
  const abortedOpen = await pending;
  expect(abortedOpen).toMatchObject({
    ok: false,
    error: "Map switch cancelled.",
  });
  expect(state?.board).toBe("A");
  await view.cleanup();
});

test("a cross-map switch command and its rejected result stay out of the active A recording", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  const prefs = {
    ...defaultPreferences,
    model: "gpt-realtime-2.1" as const,
    mode: "canvas" as const,
  };
  hoisted.preferences = prefs;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.body instanceof FormData)
      return new Response("test-answer", {
        headers: {
          Location: "https://api.openai.com/v1/realtime/calls/rtc_test",
        },
      });
    return Response.json({
      session: { id: "live_test" },
      transport: { sdp: "test-answer" },
    });
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    settings: { openaiApiKey: "test-only-secret" },
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  try {
    const A = await createMap(host.harness, "t1", "A");
    const B = await createMap(host.harness, "t2", "B SECRET_6107");
    await rpc("openBoard", { thread: "t1", board: A.id });
    await rpc("saveVoiceSettings", prefs);
    hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
      rpc(method, input),
    );
    let state: ReturnType<typeof usePanelBoards> | undefined;
    let trace: ReturnType<typeof useTrace> | undefined;
    let call: ReturnType<typeof useConversation> | undefined;
    const report = () => {};
    function App() {
      const stopRef = useRef<() => Promise<void>>(async () => {});
      state = usePanelBoards(
        "t1",
        hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
        report,
        stopRef,
      );
      trace = useTrace(
        "t1",
        state.board ?? "",
        report,
        state.panel,
        state.switchingRef,
      );
      stopRef.current = trace.stopOwn;
      call = useConversation(
        true,
        "t1",
        state.board ?? "",
        trace,
        state.panel,
        state.switchBoardGuarded,
      );
      const canvas = call?.canvas;
      const current = state?.board;
      const generation = state?.generation;
      const opening = state?.opening;
      useEffect(() => {
        if (!canvas || !current) return;
        canvas.bind({
          key: current + ":root",
          context: {
            boardId: current,
            generation,
            ...(opening === undefined ? {} : { opening }),
            selected: null,
          },
          details: () => ({}),
          run: () => ({}),
          cancelCamera: vi.fn(),
          pause: vi.fn(),
          progress: vi.fn(),
        });
      }, [canvas, current, generation, opening]);
      return createElement("div");
    }
    const view = await mount(createElement(App));
    await vi.waitFor(() => expect(state?.board).toBe(A.id));
    await act(async () => {
      await trace!.control("start");
    });
    await vi.waitFor(() => expect(trace?.recording).toBeDefined());
    const session = trace!.recording!.session;
    await act(async () => {
      void call!.start({
        model: "gpt-realtime-2.1",
        voice: "marin",
        access: "map",
        work: "memory",
      });
    });
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const socket = FakeSocket.instances[0];
    const params = new URLSearchParams({
      ...voiceChoice(prefs),
      thread: "t1",
      panel: state!.panel,
    });
    const serverClient = await host.harness.behavior.experimental_openWebSocket(
      "/conversation?" + params,
    );
    await serverClient.receive(
      JSON.stringify({ type: "offer", sdp: "test-offer" }),
    );
    await vi.waitFor(() =>
      expect(
        serverClient.sent.map((text) => JSON.parse(String(text)).type),
      ).toContain("answer"),
    );
    await serverClient.receive(JSON.stringify({ type: "connected" }));
    const provider = FakeSocket.instances.find((item) =>
      item.url.startsWith("wss://api.openai.com/"),
    );
    expect(provider).toBeDefined();
    await act(async () => {
      provider!.onopen?.();
    });
    await vi.waitFor(() =>
      expect(
        serverClient.sent.map((text) => JSON.parse(String(text)).type),
      ).toContain("ready"),
    );
    const callId = serverClient.sent
      .map(
        (text) => JSON.parse(String(text)) as { type?: string; call?: string },
      )
      .find((message) => message.type === "ready")!.call!;
    expect(callId).toBeTruthy();
    await act(async () => {
      socket.onopen?.();
    });
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({ type: "ready", call: callId }),
      });
    });
    await vi.waitFor(() =>
      expect(
        socket.sent.some((text) => {
          const message = JSON.parse(text) as { type?: string; text?: string };
          return (
            message.type === "view" &&
            !!message.text &&
            message.text.includes(A.id)
          );
        }),
      ).toBe(true),
    );
    const viewMessage = socket.sent
      .map((text) => JSON.parse(text) as { type?: string; version?: number })
      .filter((message) => message.type === "view")
      .at(-1)!;
    const version = viewMessage.version!;
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "command",
          id: "control-a-command",
          version,
          boardId: A.id,
          command: { action: "fit", targets: [], option: "" },
        }),
      });
    });
    await vi.waitFor(() =>
      expect(
        socket.sent.some((text) => {
          const message = JSON.parse(text) as { type?: string; id?: string };
          return (
            message.type === "result" && message.id === "control-a-command"
          );
        }),
      ).toBe(true),
    );
    // A rejected cross-map switch must not add command or result events to A.
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "command",
          id: "rejected-switch-id",
          version,
          boardId: B.id,
          fromBoard: "other-map",
          fromGeneration: 0,
          callId,
          command: { action: "switch", targets: [], option: "" },
        }),
      });
    });
    await vi.waitFor(() =>
      expect(
        socket.sent.some((text) => {
          const message = JSON.parse(text) as { type?: string; id?: string };
          return (
            message.type === "result" && message.id === "rejected-switch-id"
          );
        }),
      ).toBe(true),
    );
    // A successful switch stops A's recording and still emits no switch events.
    // The command and its registered operation come from the real server bridge.
    await serverClient.receive(
      JSON.stringify({
        type: "view",
        version: 1,
        text: JSON.stringify({
          boardId: A.id,
          generation: 0,
          opening: 0,
          available: true,
        }),
      }),
    );
    const providerEvents = (events: object[]) => {
      for (const event of events)
        provider!.onmessage?.({ data: JSON.stringify(event) });
    };
    providerEvents([
      { type: "input_audio_buffer.speech_started" },
      { type: "response.created", response: { id: "success-response" } },
      {
        type: "response.output_item.done",
        response_id: "success-response",
        item: {
          type: "function_call",
          name: "canvas",
          call_id: "success-contract",
          arguments: JSON.stringify({
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          }),
        },
      },
      {
        type: "response.done",
        response: { id: "success-response", status: "completed" },
      },
    ]);
    let successfulSwitch:
      | {
          id: string;
          type: string;
          version: number;
          boardId: string;
          fromBoard: string;
          fromGeneration: number;
          fromOpening: number;
          callId: string;
          command: { action: string; targets: string[]; option: string };
        }
      | undefined;
    await vi.waitFor(() => {
      successfulSwitch = serverClient.sent
        .map((text) => JSON.parse(String(text)) as typeof successfulSwitch)
        .find(
          (message) =>
            message?.type === "command" &&
            message.command?.action === "switch" &&
            message.boardId === B.id,
        );
      expect(successfulSwitch).toBeDefined();
    });
    const successId = successfulSwitch!.id;
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify(successfulSwitch),
      });
    });
    await vi.waitFor(() =>
      expect(
        socket.sent.some((text) => {
          const message = JSON.parse(text) as { type?: string; id?: string };
          return message.type === "result" && message.id === successId;
        }),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(state?.board).toBe(B.id));
    await vi.waitFor(() =>
      expect(
        socket.sent.some((text) => {
          const message = JSON.parse(text) as {
            type?: string;
            id?: string;
            text?: string;
          };
          return (
            message.type === "result" &&
            message.id === successId &&
            message.text?.includes('"ok":true')
          );
        }),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(trace?.recording).toBeUndefined());
    const rows = host.bb.storage
      .database()
      .prepare("SELECT body FROM trace_events WHERE session=?")
      .all(session) as { body: string }[];
    const raw = rows.map((row) => row.body).join("\n");
    expect(rows.length).toBeGreaterThan(0);
    expect(raw).toContain("control-a-command");
    expect(raw).not.toContain("rejected-switch-id");
    expect(raw).not.toContain(successId);
    expect(raw).not.toContain(B.id);
    expect(raw).not.toContain("SECRET_6107");
    await act(async () => {
      call?.stop();
    });
    await serverClient.close();
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("hiding the panel or ending the call during stopOwn revokes an in-flight voice switch", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  hoisted.preferences = {
    ...defaultPreferences,
    model: "gpt-realtime-2.1",
    mode: "canvas",
  };
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  let stopStarted!: () => void;
  const stopEntered = new Promise<void>((resolve) => {
    stopStarted = resolve;
  });
  let opens = 0;
  const methods: string[] = [];
  hoisted.rpc.call = vi.fn(async (method: string) => {
    methods.push(method);
    if (method === "boardFor") return "A";
    if (method === "boardState" || method === "confirmPanel")
      return {
        board: "A",
        generation: 0,
        lease: 1,
        boards: [
          {
            id: "A",
            name: "A",
            archived: false,
            selected: true,
            generation: 0,
            lease: 1,
            createdAt: 0,
            lastActivity: 0,
            thumbnail: { nodes: [], links: [] },
          },
        ],
      };
    if (method === "reserveBoardSwitch") return { ticket: 1, generation: 0 };
    if (method === "openBoard") {
      opens++;
      return {
        id: "B",
        name: "B",
        archived: false,
        selected: true,
        generation: 1,
        lease: 1,
        createdAt: 0,
        lastActivity: 0,
      };
    }
    if (method === "voiceCall" || method === "voiceCallEnd") return null;
    throw Error("unexpected " + method);
  });
  const stopRef = {
    current: async () => {
      stopStarted();
      await stopGate;
    },
  };
  let state: ReturnType<typeof usePanelBoards> | undefined;
  let call: ReturnType<typeof useConversation> | undefined;
  const report = () => {};
  function App({ visible }: { visible: boolean }) {
    state = usePanelBoards(
      "t1",
      hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
      report,
      stopRef,
    );
    call = useConversation(
      visible,
      "t1",
      state.board ?? "",
      {
        emit: undefined,
        recording: undefined,
      } as unknown as import("../../src/app/trace/use-trace").Trace,
      state.panel,
      state.switchBoardGuarded,
    );
    const canvas = call?.canvas;
    const current = state?.board;
    const generation = state?.generation;
    useEffect(() => {
      if (!canvas || !current) return;
      canvas.bind({
        key: current + ":root",
        context: { boardId: current, generation, selected: null },
        details: () => ({}),
        run: () => ({}),
        cancelCamera: vi.fn(),
        pause: vi.fn(),
        progress: vi.fn(),
      });
    }, [canvas, current, generation]);
    return createElement("div");
  }
  const view = await mount(createElement(App, { visible: true }));
  await vi.waitFor(() => expect(state?.board).toBe("A"));
  await act(async () => {
    void call!.start({
      model: "gpt-realtime-2.1",
      voice: "marin",
      access: "map",
      work: "memory",
    });
  });
  await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
  const socket = FakeSocket.instances[0];
  await act(async () => {
    socket.onopen?.();
  });
  await act(async () => {
    socket.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
  });
  await vi.waitFor(() =>
    expect(
      socket.sent.some((text) => {
        const message = JSON.parse(text) as { type?: string; text?: string };
        return (
          message.type === "view" &&
          !!message.text &&
          message.text.includes('"boardId":"A"')
        );
      }),
    ).toBe(true),
  );
  const version = socket.sent
    .map((text) => JSON.parse(text) as { type?: string; version?: number })
    .filter((message) => message.type === "view")
    .at(-1)!.version!;
  await act(async () => {
    socket.onmessage?.({
      data: JSON.stringify({
        type: "command",
        id: "voice-hide",
        version,
        boardId: "B",
        fromBoard: "A",
        fromGeneration: 0,
        callId: "call-token",
        command: { action: "switch", targets: [], option: "" },
      }),
    });
  });
  await stopEntered;
  // Hiding the tab stops the call; the switch must not open B after stopOwn.
  await view.rerender(createElement(App, { visible: false }));
  releaseStop();
  await vi.waitFor(() => expect(call?.phase).toBe("off"));
  expect(opens).toBe(0);
  expect(methods).toContain("reserveBoardSwitch");
  expect(methods).not.toContain("openBoard");
  expect(state?.board).toBe("A");
  expect(
    socket.sent.some((text) => {
      const message = JSON.parse(text) as { type?: string; id?: string };
      return message.type === "result" && message.id === "voice-hide";
    }),
  ).toBe(false);
  await view.cleanup();
});

type RealModel = "gpt-realtime-2.1" | "gpt-live-1.2";
type RealMode = "canvas" | "agents";

async function realLiveHarness(options: {
  model: RealModel;
  mode?: RealMode;
  record?: boolean;
  parallel?: boolean;
  sdk?: Record<string, unknown>;
}) {
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.body instanceof FormData)
      return new Response("test-answer", {
        headers: {
          Location: "https://api.openai.com/v1/realtime/calls/rtc_test",
        },
      });
    return Response.json({
      session: { id: "live_test" },
      transport: { sdp: "test-answer" },
    });
  });
  const prefs = {
    ...defaultPreferences,
    model: options.model,
    mode: options.mode ?? "canvas",
    snapshots: true,
    ...(options.parallel === undefined ? {} : { parallel: options.parallel }),
  };
  hoisted.preferences = prefs;
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    settings: { openaiApiKey: "test-only-secret" },
    sdk: threadSdk(options.sdk),
  });
  const publish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = (channel: string, payload: unknown) => {
    publish(channel, payload);
    for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
      listener(payload);
  };
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const A = (await createMap(host.harness, "t1", "A")) as { id: string };
  const B = (await createMap(host.harness, "t1", "B")) as { id: string };
  const C = (await createMap(host.harness, "t1", "C")) as { id: string };
  const D = (await createMap(host.harness, "t1", "D")) as { id: string };
  await rpc("openBoard", { thread: "t1", board: A.id });
  await rpc("saveVoiceSettings", prefs);
  hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
    rpc(method, input),
  );
  let state: ReturnType<typeof usePanelBoards> | undefined;
  let trace: ReturnType<typeof useTrace> | undefined;
  let call: ReturnType<typeof useConversation> | undefined;
  const report = () => {};
  const viewModes = new Map<string, "ready" | "loading" | "failed">();
  let bumpView: (() => void) | undefined;
  function App({ visible }: { visible: boolean }) {
    const [viewTick, setViewTick] = useState(0);
    bumpView = () => setViewTick((tick) => tick + 1);
    const stopRef = useRef<() => Promise<void>>(async () => {});
    state = usePanelBoards(
      "t1",
      hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
      report,
      stopRef,
    );
    trace = useTrace(
      "t1",
      state.board ?? "",
      report,
      state.panel,
      state.switchingRef,
    );
    stopRef.current = trace.stopOwn;
    call = useConversation(
      visible,
      "t1",
      state.board ?? "",
      trace,
      state.panel,
      state.switchBoardGuarded,
    );
    const canvas = call?.canvas;
    const current = state?.board;
    const generation = state?.generation;
    const opening = state?.opening;
    useEffect(() => {
      if (!canvas || !current) return;
      const mode = viewModes.get(current) ?? "ready";
      const context =
        mode === "ready"
          ? {
              boardId: current,
              generation,
              ...(opening === undefined ? {} : { opening }),
              selected: null,
            }
          : {
              available: false,
              failed: mode === "failed",
              boardId: current,
              generation,
              ...(opening === undefined ? {} : { opening }),
            };
      canvas.bind({
        key: current + ":" + mode + ":" + generation,
        context,
        details: () => ({}),
        run: () => ({}),
        cancelCamera: vi.fn(),
        pause: vi.fn(),
        progress: vi.fn(),
      });
    }, [canvas, current, generation, opening, viewTick]);
    return createElement("div", null, state.board ?? "");
  }
  const view = await mount(createElement(App, { visible: true }));
  await vi.waitFor(() => expect(state?.board).toBe(A.id));
  let recording: { session: string } | undefined;
  if (options.record) {
    await act(async () => {
      await trace!.control("start");
    });
    await vi.waitFor(() => expect(trace?.recording).toBeDefined());
    recording = { session: trace!.recording!.session };
  }
  await act(async () => {
    void call!.start(voiceChoice(prefs));
  });
  await vi.waitFor(() =>
    expect(
      FakeSocket.instances.some((item) =>
        item.url.includes("/http/conversation"),
      ),
    ).toBe(true),
  );
  const appSocket = FakeSocket.instances.find((item) =>
    item.url.includes("/http/conversation"),
  )!;
  const params = new URLSearchParams({
    ...voiceChoice(prefs),
    thread: "t1",
    panel: state!.panel,
  });
  const serverClient = await host.harness.behavior.experimental_openWebSocket(
    "/conversation?" + params,
  );
  await serverClient.receive(
    JSON.stringify({ type: "offer", sdp: "test-offer" }),
  );
  await vi.waitFor(() =>
    expect(
      serverClient.sent.map((text) => JSON.parse(String(text)).type),
    ).toContain("answer"),
  );
  await serverClient.receive(JSON.stringify({ type: "connected" }));
  const provider = FakeSocket.instances.find((item) =>
    item.url.startsWith("wss://api.openai.com/"),
  )!;
  await act(async () => {
    provider.onopen?.();
  });
  await vi.waitFor(() =>
    expect(
      serverClient.sent.map((text) => JSON.parse(String(text)).type),
    ).toContain("ready"),
  );
  const callId = serverClient.sent
    .map((text) => JSON.parse(String(text)) as { type?: string; call?: string })
    .find((message) => message.type === "ready")!.call!;
  expect(callId).toBeTruthy();
  await act(async () => {
    appSocket.onopen?.();
  });
  await act(async () => {
    appSocket.onmessage?.({
      data: JSON.stringify({ type: "ready", call: callId }),
    });
  });
  await vi.waitFor(() =>
    expect(
      appSocket.sent.some((text) => JSON.parse(text).type === "view"),
    ).toBe(true),
  );
  let appCursor = 0;
  let sequence = 0;
  async function relayApp(results = true) {
    const next = appSocket.sent.slice(appCursor);
    appCursor = appSocket.sent.length;
    for (const text of next) {
      const message = JSON.parse(text) as { type?: string };
      if (message.type === "view" || (message.type === "result" && results))
        await serverClient.receive(text);
    }
  }
  function appMessages() {
    return appSocket.sent.map(
      (text) =>
        JSON.parse(text) as { type?: string; id?: string; text?: string },
    );
  }
  function serverMessages() {
    return serverClient.sent.map(
      (text) =>
        JSON.parse(String(text)) as {
          type?: string;
          id?: string;
          command?: { action?: string };
        },
    );
  }
  function emit(type: string, fields: Record<string, unknown> = {}) {
    provider.onmessage?.({ data: JSON.stringify({ type, ...fields }) });
  }
  function emitTool(
    calls: { name: string; callId: string; args: object }[],
    live: boolean,
  ) {
    sequence++;
    if (live) {
      const id = "realLive" + sequence;
      emit("response.event", {
        delegation_id: id,
        event_id: "realCreated" + sequence,
        event: {
          type: "response.created",
          response: { id: "realResponse" + sequence },
        },
      });
      for (const [i, callItem] of calls.entries())
        emit("response.event", {
          delegation_id: id,
          event_id: "realItem" + sequence + i,
          event: {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              name: callItem.name,
              call_id: callItem.callId,
              arguments: JSON.stringify(callItem.args),
            },
          },
        });
      emit("response.event", {
        delegation_id: id,
        event_id: "realDone" + sequence,
        event: {
          type: "response.completed",
          response: { id: "realResponse" + sequence, status: "completed" },
        },
      });
    } else {
      emit("response.created", {
        response: { id: "realResponse" + sequence },
      });
      for (const callItem of calls)
        emit("response.output_item.done", {
          response_id: "realResponse" + sequence,
          item: {
            type: "function_call",
            name: callItem.name,
            call_id: callItem.callId,
            arguments: JSON.stringify(callItem.args),
          },
        });
      emit("response.done", {
        response: { id: "realResponse" + sequence, status: "completed" },
      });
    }
  }
  function outputs() {
    return provider.sent
      .map(
        (text) =>
          JSON.parse(text) as {
            item?: { type?: string; call_id?: string; output?: string };
          },
      )
      .filter((message) => message.item?.type === "function_call_output")
      .map((message) => message.item!);
  }
  async function waitOutput(callItemId: string, previous: number) {
    await vi.waitFor(() => {
      const items = outputs().filter((item) => item.call_id === callItemId);
      expect(items.length).toBeGreaterThan(previous);
    });
    return outputs()
      .filter((item) => item.call_id === callItemId)
      .at(-1)!;
  }
  const forwardedIds = new Set<string>();
  async function forwardCommand(
    predicate: (message: {
      type?: string;
      id?: string;
      command?: { action?: string };
    }) => boolean = () => true,
  ) {
    let index = -1;
    await vi.waitFor(() => {
      index = serverMessages().findIndex(
        (message) =>
          !forwardedIds.has(message.id ?? "") &&
          message.type === "command" &&
          predicate(message),
      );
      expect(index).toBeGreaterThanOrEqual(0);
    });
    const message = serverMessages()[index]!;
    if (message.id) forwardedIds.add(message.id);
    await act(async () => {
      appSocket.onmessage?.({ data: JSON.stringify(message) });
    });
    return message;
  }
  return {
    host,
    rpc,
    prefs,
    A,
    B,
    C,
    D,
    view,
    App,
    state: () => state!,
    trace: () => trace!,
    call: () => call!,
    appSocket,
    serverClient,
    provider,
    callId,
    recording,
    relayApp,
    appMessages,
    serverMessages,
    emit,
    emitTool,
    outputs,
    waitOutput,
    forwardCommand,
    markForwarded: (id: string) => forwardedIds.add(id),
    setView(board: string, mode: "ready" | "loading" | "failed") {
      viewModes.set(board, mode);
      bumpView?.();
    },
  };
}

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "real panel and server confirm switches by operation ID across lost replies (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      // Phase 1: the panel result is lost after a successful A -> B switch.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "lostResult",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      const command1 = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      expect(command1.id).toBeTruthy();
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" && message.id === command1.id,
            ),
        ).toBe(true),
      );
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "view" &&
                !!message.text &&
                message.text.includes(h.B.id),
            ),
        ).toBe(true),
      );
      // Forward the ready B view but drop the panel result.
      await h.relayApp(false);
      const out1 = await h.waitOutput("lostResult", 0);
      expect(JSON.parse(out1.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
        ready: true,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().board).toBe(h.B.id);
      expect(h.state().generation).toBe(1);

      // Phase 2: the server applies B -> C, but the openBoard reply is lost.
      let loseOpen = true;
      const original = hoisted.rpc.call;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "openBoard" && loseOpen) {
          loseOpen = false;
          await original(method, input);
          throw Error("reply lost");
        }
        return original(method, input);
      });
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "lostOpenReply",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      const command2 = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      expect(command2.id).not.toBe(command1.id);
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" &&
                message.id === command2.id &&
                !!message.text?.includes('"ok":true'),
            ),
        ).toBe(true),
      );
      expect(h.state().board).toBe(h.C.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().generation).toBe(2);
      await h.relayApp(true);
      const out2 = await h.waitOutput("lostOpenReply", 0);
      expect(JSON.parse(out2.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.C.id,
      });
      await vi.waitFor(() =>
        expect(
          h.outputs().filter((item) => item.call_id === "lostOpenReply"),
        ).toHaveLength(1),
      );
      const state = (await h.rpc("boardState", {
        thread: "t1",
        panel: h.state().panel,
      })) as { generation: number; board: string | null };
      expect(state).toMatchObject({ board: h.C.id, generation: 2 });

      // Phase 3: another panel independently chooses B while this voice
      // command is pending; its lost result must not confirm this operation.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "foreignBoard",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      await vi.waitFor(() =>
        expect(
          h
            .serverMessages()
            .filter(
              (message) =>
                message.type === "command" &&
                message.command?.action === "switch",
            ),
        ).toHaveLength(3),
      );
      const command3 = h
        .serverMessages()
        .filter(
          (message) =>
            message.type === "command" && message.command?.action === "switch",
        )
        .at(-1)!;
      const otherPanel = crypto.randomUUID();
      const snapshot = (await h.rpc("boardState", {
        thread: "t1",
        panel: otherPanel,
      })) as { lease: number };
      await h.rpc("confirmPanel", {
        thread: "t1",
        panel: otherPanel,
        lease: snapshot.lease,
      });
      const reservation = (await h.rpc("reserveBoardSwitch", {
        thread: "t1",
        panel: otherPanel,
        generation: 1,
      })) as { ticket: number | null };
      expect(reservation.ticket).not.toBeNull();
      await h.rpc("openBoard", {
        thread: "t1",
        board: h.B.id,
        generation: 1,
        panel: otherPanel,
        ticket: reservation.ticket,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      expect(h.state().generation).toBe(3);
      await act(async () => {
        h.appSocket.onmessage?.({
          data: JSON.stringify(command3),
        });
      });
      await h.relayApp(false);
      const out3 = await h.waitOutput("foreignBoard", 0);
      expect(JSON.parse(out3.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed|cancel|unavailable/i),
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas"],
  ["gpt-realtime-2.1", "agents"],
  ["gpt-live-1.2", "canvas"],
  ["gpt-live-1.2", "agents"],
] as const)(
  "real panel keeps manual priority and recovers after a failed switch (%s, %s)",
  async (model, mode) => {
    let holdGet = false;
    let onEntered: () => void = () => {};
    let getGate = Promise.resolve();
    const sdk = {
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet) {
          holdGet = false;
          onEntered();
          await getGate;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    };
    function armGet() {
      let enteredResolve!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      let releaseResolve!: () => void;
      getGate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      onEntered = enteredResolve;
      holdGet = true;
      return { entered, release: () => releaseResolve() };
    }
    const h = await realLiveHarness({ model, mode, sdk });
    try {
      await h.relayApp();
      // Failure of the previous attempt: open D, delete it during the server check.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "failD",
            args: {
              action: "switch",
              boardId: h.D.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      await vi.waitFor(() =>
        expect(
          h
            .serverMessages()
            .filter(
              (message) =>
                message.type === "command" &&
                message.command?.action === "switch",
            ),
        ).toHaveLength(1),
      );
      const failCommand = h
        .serverMessages()
        .filter(
          (message) =>
            message.type === "command" && message.command?.action === "switch",
        )
        .at(-1)!;
      const firstGate = armGet();
      await act(async () => {
        h.appSocket.onmessage?.({
          data: JSON.stringify(failCommand),
        });
      });
      h.markForwarded(failCommand.id ?? "");
      await firstGate.entered;
      await h.rpc("deleteBoard", { thread: "t1", board: h.D.id });
      firstGate.release();
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" && message.id === failCommand.id,
            ),
        ).toBe(true),
      );
      await h.relayApp();
      const failed = await h.waitOutput("failD", 0);
      expect(JSON.parse(failed.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/unavailable|view changed/i),
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      expect(h.call().canvas).toBeDefined();

      // A later voice switch to C succeeds even though its reservation reply is
      // delayed while the unchanged A view is refreshed.
      let holdReserve = true;
      let reserveEnteredResolve!: () => void;
      const reserveEntered = new Promise<void>((resolve) => {
        reserveEnteredResolve = resolve;
      });
      let releaseReserve!: () => void;
      const reserveGate = new Promise<void>((resolve) => {
        releaseReserve = resolve;
      });
      const original = hoisted.rpc.call;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "reserveBoardSwitch" && holdReserve) {
          holdReserve = false;
          const result = await original(method, input);
          reserveEnteredResolve();
          await reserveGate;
          return result;
        }
        return original(method, input);
      });
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "switchC",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      const switchCommand = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await reserveEntered;
      await act(async () => {
        await h.state().refreshMaps();
      });
      releaseReserve();
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" &&
                message.id === switchCommand.id &&
                !!message.text?.includes('"ok":true'),
            ),
        ).toBe(true),
      );
      await h.relayApp();
      const switched = await h.waitOutput("switchC", 0);
      expect(JSON.parse(switched.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.C.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().board).toBe(h.C.id);
      expect(h.state().generation).toBe(1);

      // W4-02: the server already sent the late voice switch command; its
      // delivery to the panel is delayed. A manual C -> B open starts and is
      // held in its SDK check before the voice command is delivered.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "lateVoice",
            args: {
              action: "switch",
              boardId: h.A.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      await vi.waitFor(() =>
        expect(
          h
            .serverMessages()
            .filter(
              (message) =>
                message.type === "command" &&
                message.command?.action === "switch",
            ),
        ).toHaveLength(3),
      );
      const lateCommand = h
        .serverMessages()
        .filter(
          (message) =>
            message.type === "command" && message.command?.action === "switch",
        )
        .at(-1)!;
      const manualGate = armGet();
      let manual!: Promise<void>;
      await act(async () => {
        manual = h.state().switchBoard(h.B.id);
      });
      await manualGate.entered;
      h.markForwarded(lateCommand.id ?? "");
      await act(async () => {
        h.appSocket.onmessage?.({
          data: JSON.stringify(lateCommand),
        });
      });
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" && message.id === lateCommand.id,
            ),
        ).toBe(true),
      );
      expect(h.state().board).toBe(h.C.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      await h.relayApp();
      await vi.waitFor(() =>
        expect(
          h.outputs().filter((item) => item.call_id === "lateVoice"),
        ).toHaveLength(1),
      );
      const lateOutput = h
        .outputs()
        .filter((item) => item.call_id === "lateVoice")
        .at(-1)!;
      expect(JSON.parse(lateOutput.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed|cancel/i),
      });
      manualGate.release();
      await act(async () => {
        await manual;
      });
      expect(h.state().board).toBe(h.B.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().generation).toBe(2);
      hoisted.rpc.call = original;
      await h.relayApp();

      // A later manual choice wins over an earlier voice switch whose Open is
      // still in flight.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "voiceBeforeManual",
            args: {
              action: "switch",
              boardId: h.A.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      await vi.waitFor(() =>
        expect(
          h
            .serverMessages()
            .filter(
              (message) =>
                message.type === "command" &&
                message.command?.action === "switch",
            ),
        ).toHaveLength(4),
      );
      const earlyVoice = h
        .serverMessages()
        .filter(
          (message) =>
            message.type === "command" && message.command?.action === "switch",
        )
        .at(-1)!;
      const voiceGate = armGet();
      h.markForwarded(earlyVoice.id ?? "");
      await act(async () => {
        h.appSocket.onmessage?.({
          data: JSON.stringify(earlyVoice),
        });
      });
      await voiceGate.entered;
      let laterManual!: Promise<void>;
      await act(async () => {
        laterManual = h.state().switchBoard(h.C.id);
      });
      await act(async () => {
        await laterManual;
      });
      expect(h.state().board).toBe(h.C.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().generation).toBe(3);
      voiceGate.release();
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" && message.id === earlyVoice.id,
            ),
        ).toBe(true),
      );
      await h.relayApp();
      await vi.waitFor(() =>
        expect(
          h.outputs().filter((item) => item.call_id === "voiceBeforeManual"),
        ).toHaveLength(1),
      );
      expect(
        JSON.parse(
          h
            .outputs()
            .filter((item) => item.call_id === "voiceBeforeManual")
            .at(-1)!.output ?? "",
        ),
      ).toMatchObject({ ok: false });
      expect(h.state().board).toBe(h.C.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().generation).toBe(3);
      await h.relayApp();
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas"],
  ["gpt-realtime-2.1", "agents"],
  ["gpt-live-1.2", "canvas"],
  ["gpt-live-1.2", "agents"],
] as const)(
  "a call ended after the server commit reconciles the panel with the actual map (%s, %s)",
  async (model, mode) => {
    const h = await realLiveHarness({ model, mode });
    try {
      await h.relayApp();
      let replyEnteredResolve!: () => void;
      const replyEntered = new Promise<void>((resolve) => {
        replyEnteredResolve = resolve;
      });
      let releaseReply!: () => void;
      const replyGate = new Promise<void>((resolve) => {
        releaseReply = resolve;
      });
      let opens = 0;
      const original = hoisted.rpc.call;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "openBoard") {
          opens++;
          const result = await original(method, input);
          replyEnteredResolve();
          await replyGate;
          return result;
        }
        return original(method, input);
      });
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "cancelAfter",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await replyEntered;
      expect(h.state().switching).toBe(true);
      // Hide the tab and end the call without unmounting the panel.
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: false }));
      });
      await vi.waitFor(() => expect(h.call().phase).toBe("off"));
      releaseReply();
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      expect(h.state().generation).toBe(1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: h.B.id, generation: 1 });
      expect(opens).toBe(1);
      expect(
        h
          .outputs()
          .filter(
            (item) =>
              item.call_id === "cancelAfter" &&
              JSON.parse(item.output ?? "").ok === true,
          ),
      ).toHaveLength(0);
      // Return to the panel: the shown map and binding still agree.
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: true }));
      });
      expect(h.state().board).toBe(h.B.id);
      expect(h.state().generation).toBe(1);
      hoisted.rpc.call = original;
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each(["gpt-realtime-2.1", "gpt-live-1.2"] as const)(
  "cancelling before the server commit leaves no pending state and later updates apply (%s)",
  async (model) => {
    const h = await realLiveHarness({ model, mode: "canvas" });
    try {
      await h.relayApp();
      let openStartedResolve!: () => void;
      const openStarted = new Promise<void>((resolve) => {
        openStartedResolve = resolve;
      });
      let releaseOpen!: () => void;
      const openGate = new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      let endedResolve!: () => void;
      const ended = new Promise<void>((resolve) => {
        endedResolve = resolve;
      });
      const original = hoisted.rpc.call;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "openBoard") {
          openStartedResolve();
          await openGate;
          return original(method, input);
        }
        if (method === "voiceCallEnd") {
          const result = await original(method, input);
          endedResolve();
          return result;
        }
        return original(method, input);
      });
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "cancelBefore",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await openStarted;
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: false }));
      });
      await vi.waitFor(() => expect(h.call().phase).toBe("off"));
      await ended;
      releaseOpen();
      await vi.waitFor(() => expect(h.state().switching).toBe(false));
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: true }));
      });
      await act(async () => {
        await h.state().switchBoard(h.C.id);
      });
      expect(h.state().board).toBe(h.C.id);
      expect(h.state().generation).toBe(1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      hoisted.rpc.call = original;
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each(["gpt-realtime-2.1", "gpt-live-1.2"] as const)(
  "failed manual reservations do not block later voice switches without closing the panel (%s)",
  async (model) => {
    const h = await realLiveHarness({
      model,
      mode: "canvas",
      record: true,
    });
    try {
      await h.relayApp();
      let failStop = true;
      let loseReserve = false;
      const original = hoisted.rpc.call;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "stopTrace" && failStop) {
          failStop = false;
          throw Error("stop failed");
        }
        if (method === "reserveBoardSwitch" && loseReserve) {
          loseReserve = false;
          await original(method, input);
          throw Error("reserve reply lost");
        }
        return original(method, input);
      });
      // First manual Open reserves B, then stopOwn fails before Open.
      await act(async () => {
        await h.state().switchBoard(h.B.id);
      });
      expect(h.state().board).toBe(h.A.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      // The reservation is released: a voice switch is not blocked forever.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "afterStopError",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() =>
        expect(
          h.appMessages().some(
            (message) =>
              message.type === "result" &&
              message.id ===
                h
                  .serverMessages()
                  .filter(
                    (item) =>
                      item.type === "command" &&
                      item.command?.action === "switch",
                  )
                  .at(-1)?.id &&
              !!message.text?.includes('"ok":true'),
          ),
        ).toBe(true),
      );
      await h.relayApp();
      const first = await h.waitOutput("afterStopError", 0);
      expect(JSON.parse(first.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.C.id,
      });
      expect(h.state().board).toBe(h.C.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().generation).toBe(1);
      // A lost reservation reply is recovered even though the client never
      // received the ticket.
      loseReserve = true;
      await act(async () => {
        await h.state().switchBoard(h.B.id);
      });
      expect(h.state().board).toBe(h.C.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "afterLostReserve",
            args: {
              action: "switch",
              boardId: h.A.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() =>
        expect(
          h.appMessages().some(
            (message) =>
              message.type === "result" &&
              message.id ===
                h
                  .serverMessages()
                  .filter(
                    (item) =>
                      item.type === "command" &&
                      item.command?.action === "switch",
                  )
                  .at(-1)?.id &&
              !!message.text?.includes('"ok":true'),
          ),
        ).toBe(true),
      );
      await h.relayApp();
      const second = await h.waitOutput("afterLostReserve", 0);
      expect(JSON.parse(second.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.A.id,
      });
      expect(h.state().board).toBe(h.A.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().generation).toBe(2);
      hoisted.rpc.call = original;
      await act(async () => {
        await h.trace().stopOwn();
      });
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["open", "gpt-realtime-2.1", "canvas", false],
  ["open", "gpt-realtime-2.1", "agents", true],
  ["open", "gpt-live-1.2", "canvas", true],
  ["open", "gpt-live-1.2", "agents", false],
  ["new", "gpt-realtime-2.1", "canvas", true],
  ["new", "gpt-realtime-2.1", "agents", false],
  ["new", "gpt-live-1.2", "canvas", false],
  ["new", "gpt-live-1.2", "agents", true],
] as const)(
  "manual %s keeps priority while its reservation is delayed before the RPC (%s, %s, record=%s)",
  async (action, model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const before = (await h.rpc("boards", "t1")) as { id: string }[];
      let manualEnteredResolve!: () => void;
      const manualEntered = new Promise<void>((resolve) => {
        manualEnteredResolve = resolve;
      });
      let releaseManual!: () => void;
      const manualGate = new Promise<void>((resolve) => {
        releaseManual = resolve;
      });
      let holdManual = true;
      let guardedReserves = 0;
      const original = hoisted.rpc.call;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const request = input as { guard?: unknown };
        if (method === "reserveBoardSwitch" && request.guard) guardedReserves++;
        if (method === "reserveBoardSwitch" && !request.guard && holdManual) {
          holdManual = false;
          manualEnteredResolve();
          await manualGate;
        }
        return original(method, input);
      });
      let manual!: Promise<unknown>;
      await act(async () => {
        manual =
          action === "open"
            ? h.state().switchBoard(h.B.id)
            : h.state().newBoard();
      });
      await manualEntered;
      // The manual reservation has not reached the server yet.
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "voiceBeforeManualReservation",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        model === "gpt-live-1.2",
      );
      await vi.waitFor(() =>
        expect(
          h
            .serverMessages()
            .filter(
              (message) =>
                message.type === "command" &&
                message.command?.action === "switch",
            ),
        ).toHaveLength(1),
      );
      const voiceCommand = h
        .serverMessages()
        .filter(
          (message) =>
            message.type === "command" && message.command?.action === "switch",
        )
        .at(-1)!;
      h.markForwarded(voiceCommand.id ?? "");
      await act(async () => {
        h.appSocket.onmessage?.({ data: JSON.stringify(voiceCommand) });
      });
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" && message.id === voiceCommand.id,
            ),
        ).toBe(true),
      );
      expect(guardedReserves).toBe(0);
      await h.relayApp();
      const out = await h.waitOutput("voiceBeforeManualReservation", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed/i),
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      releaseManual();
      await act(async () => {
        await manual;
      });
      if (action === "open") {
        await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
        expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
        expect(h.state().generation).toBe(1);
      } else {
        await vi.waitFor(() => expect(h.state().board).not.toBe(h.A.id));
        const created = h.state().board!;
        expect(created).toBeTruthy();
        expect(await h.rpc("boardFor", "t1")).toBe(created);
        const after = (await h.rpc("boards", "t1")) as { id: string }[];
        expect(after).toHaveLength(before.length + 1);
        expect(after.filter((item) => item.id === created)).toHaveLength(1);
        expect(h.state().generation).toBe(1);
      }
      hoisted.rpc.call = original;
      await h.relayApp();
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["open", "gpt-realtime-2.1", "canvas", false],
  ["open", "gpt-realtime-2.1", "agents", true],
  ["open", "gpt-live-1.2", "canvas", true],
  ["open", "gpt-live-1.2", "agents", false],
  ["new", "gpt-realtime-2.1", "canvas", true],
  ["new", "gpt-realtime-2.1", "agents", false],
  ["new", "gpt-live-1.2", "canvas", false],
  ["new", "gpt-live-1.2", "agents", true],
] as const)(
  "failed manual %s releases its reservation and a revoked ticket never applies (%s, %s, record=%s)",
  async (action, model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const original = hoisted.rpc.call;
      const openMethod = action === "open" ? "openBoard" : "createBoard";
      let transport: "fail-before" | "fail-after" | "capture" | null = null;
      let captured: { method: string; input: unknown } | undefined;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === openMethod && transport === "fail-before") {
          transport = null;
          throw Error("transport rejected before handler");
        }
        if (method === openMethod && transport === "fail-after") {
          transport = null;
          await original(method, input);
          throw Error("reply lost after commit");
        }
        if (method === openMethod && transport === "capture") {
          transport = null;
          captured = { method, input };
          throw Error("transport rejected before handler");
        }
        return original(method, input);
      });
      async function boards() {
        return (await h.rpc("boards", "t1")) as { id: string }[];
      }
      async function manual() {
        await act(async () => {
          if (action === "open") await h.state().switchBoard(h.B.id);
          else await h.state().newBoard();
        });
      }
      async function voiceSwitch(
        target: string,
        callItem: string,
      ): Promise<void> {
        h.emit("input_audio_buffer.speech_started");
        h.emitTool(
          [
            {
              name: "canvas",
              callId: callItem,
              args: {
                action: "switch",
                boardId: target,
                targets: [],
                option: "",
              },
            },
          ],
          model === "gpt-live-1.2",
        );
        const command = await h.forwardCommand(
          (message) => message.command?.action === "switch",
        );
        await vi.waitFor(() =>
          expect(
            h
              .appMessages()
              .some(
                (message) =>
                  message.type === "result" &&
                  message.id === command.id &&
                  !!message.text?.includes('"ok":true'),
              ),
          ).toBe(true),
        );
        await h.relayApp();
        const out = await h.waitOutput(callItem, 0);
        expect(JSON.parse(out.output ?? "")).toMatchObject({
          ok: true,
          boardId: target,
        });
        await vi.waitFor(() => expect(h.state().board).toBe(target));
        expect(await h.rpc("boardFor", "t1")).toBe(target);
      }
      const initial = (await boards()).length;
      // (1) Transport rejects the manual Open/Create before the server handler.
      transport = "fail-before";
      await manual();
      expect(h.state().board).toBe(h.A.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect((await boards()).length).toBe(initial);
      await h.relayApp();
      await voiceSwitch(h.C.id, "afterTransportFail");
      expect(h.state().generation).toBe(1);
      expect((await boards()).length).toBe(initial);
      // (2) The server committed, but the reply was lost.
      transport = "fail-after";
      await manual();
      if (action === "open") {
        await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
        expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
        expect(h.state().generation).toBe(2);
        expect((await boards()).length).toBe(initial);
      } else {
        await vi.waitFor(() => expect(h.state().board).not.toBe(h.C.id));
        const created = h.state().board!;
        expect(created).toBeTruthy();
        expect(await h.rpc("boardFor", "t1")).toBe(created);
        expect(h.state().generation).toBe(2);
        expect((await boards()).length).toBe(initial + 1);
      }
      await h.relayApp();
      await voiceSwitch(h.A.id, "afterLostOpenReply");
      expect(h.state().generation).toBe(3);
      expect((await boards()).length).toBe(
        action === "new" ? initial + 1 : initial,
      );
      // (3) A late Open/Create carrying the revoked ticket does not apply.
      transport = "capture";
      await manual();
      expect(captured).toBeDefined();
      expect(h.state().board).toBe(h.A.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      const afterCancelled = (await boards()).length;
      if (action === "open") {
        const late = await original(captured!.method, captured!.input);
        expect(late).toMatchObject({ selected: false });
      } else {
        await expect(
          original(captured!.method, captured!.input),
        ).rejects.toThrow(/stale/i);
      }
      expect((await boards()).length).toBe(afterCancelled);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(3);
      hoisted.rpc.call = original;
      await h.relayApp();
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "a cancelled or failed owner release keeps the next voice switch working (%s, %s, record=%s)",
  async (model, mode, record) => {
    let holdGet = false;
    let gateForOpen = false;
    let onEntered: () => void = () => {};
    let getGate = Promise.resolve();
    const sdk = {
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet && gateForOpen) {
          holdGet = false;
          gateForOpen = false;
          onEntered();
          await getGate;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    };
    function armGet() {
      let enteredResolve!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      let releaseResolve!: () => void;
      getGate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      onEntered = enteredResolve;
      holdGet = true;
      return { entered, release: () => releaseResolve() };
    }
    const h = await realLiveHarness({ model, mode, record, sdk });
    const original = hoisted.rpc.call;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "openBoard") gateForOpen = true;
      return original(method, input);
    });
    try {
      await h.relayApp();
      async function voiceSwitch(target: string, callItem: string) {
        h.emit("input_audio_buffer.speech_started");
        h.emitTool(
          [
            {
              name: "canvas",
              callId: callItem,
              args: {
                action: "switch",
                boardId: target,
                targets: [],
                option: "",
              },
            },
          ],
          model === "gpt-live-1.2",
        );
        const command = await h.forwardCommand(
          (message) => message.command?.action === "switch",
        );
        await vi.waitFor(() =>
          expect(
            h
              .appMessages()
              .some(
                (message) =>
                  message.type === "result" &&
                  message.id === command.id &&
                  !!message.text?.includes('"ok":true'),
              ),
          ).toBe(true),
        );
        await h.relayApp();
        const out = await h.waitOutput(callItem, 0);
        expect(JSON.parse(out.output ?? "")).toMatchObject({
          ok: true,
          boardId: target,
        });
        await vi.waitFor(() => expect(h.state().board).toBe(target));
        expect(await h.rpc("boardFor", "t1")).toBe(target);
      }
      // Explicit cancellation by the owner while its Open handler is in flight.
      const cancelGate = armGet();
      let manual!: Promise<unknown>;
      await act(async () => {
        manual = h.state().switchBoard(h.B.id);
      });
      await cancelGate.entered;
      await act(async () => {
        await h.rpc("cancelBoardSwitch", {
          thread: "t1",
          panel: h.state().panel,
          generation: 1,
        });
      });
      cancelGate.release();
      await act(async () => {
        await manual;
      });
      expect(h.state().board).toBe(h.A.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      await voiceSwitch(h.C.id, "afterOwnerCancel");
      expect(h.state().generation).toBe(1);
      // A failed owner completion also releases its reservation.
      const failGate = armGet();
      await act(async () => {
        manual = h.state().switchBoard(h.B.id);
      });
      await failGate.entered;
      await act(async () => {
        await h.rpc("deleteBoard", { thread: "t1", board: h.B.id });
      });
      failGate.release();
      await act(async () => {
        await manual;
      });
      expect(h.state().board).toBe(h.C.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      await voiceSwitch(h.A.id, "afterOwnerFailure");
      expect(h.state().generation).toBe(2);
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-06 lost negative switch results finish once without waiting for another view (%s, %s, record=%s)",
  async (model, mode, record) => {
    let holdGet = false;
    let openActive = false;
    let onEntered: () => void = () => {};
    let getGate = Promise.resolve();
    const sdk = {
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet && openActive) {
          holdGet = false;
          openActive = false;
          onEntered();
          await getGate;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    };
    function armGet() {
      let enteredResolve!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      let releaseResolve!: () => void;
      getGate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      onEntered = enteredResolve;
      holdGet = true;
      openActive = false;
      return { entered, release: () => releaseResolve() };
    }
    const h = await realLiveHarness({ model, mode, record, sdk });
    const originalCall = hoisted.rpc.call;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "openBoard") openActive = true;
      return originalCall(method, input);
    });
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      const commands = () =>
        h
          .serverMessages()
          .filter(
            (message) =>
              message.type === "command" &&
              message.command?.action === "switch",
          );

      // (1) Target deleted before commit: the negative result is never relayed.
      const beforeDeleteResponses = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "deleteTarget",
            args: {
              action: "switch",
              boardId: h.D.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await vi.waitFor(() => expect(commands()).toHaveLength(1));
      const deleteCommand = commands().at(-1)!;
      const deleteGate = armGet();
      h.markForwarded(deleteCommand.id ?? "");
      await act(async () => {
        h.appSocket.onmessage?.({
          data: JSON.stringify(deleteCommand),
        });
      });
      await deleteGate.entered;
      await h.rpc("deleteBoard", { thread: "t1", board: h.D.id });
      deleteGate.release();
      const deleted = await h.waitOutput("deleteTarget", 0);
      expect(JSON.parse(deleted.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/unavailable|view changed/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "deleteTarget"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(beforeDeleteResponses + 1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      expect(commands()).toHaveLength(1);

      // (2) The target commits, then its place fails: a lost negative result
      // must still finish the wait once without rolling back the commit.
      h.setView(h.B.id, "loading");
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "displayFailure",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "view" &&
                !!message.text?.includes(h.B.id) &&
                !!message.text.includes('"available":false'),
            ),
        ).toBe(true),
      );
      await h.relayApp(false);
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        h.outputs().filter((item) => item.call_id === "displayFailure"),
      ).toHaveLength(0);
      h.setView(h.B.id, "failed");
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "view" &&
                !!message.text?.includes(h.B.id) &&
                !!message.text.includes('"failed":true'),
            ),
        ).toBe(true),
      );
      await h.relayApp(false);
      const failedView = await h.waitOutput("displayFailure", 0);
      expect(JSON.parse(failedView.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/unavailable|view changed/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "displayFailure"),
      ).toHaveLength(1);
      // The committed binding is not rolled back by the display failure.
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().board).toBe(h.B.id);
      expect(h.state().generation).toBe(1);

      // A later command still works after the terminal view failure.
      h.setView(h.B.id, "ready");
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "view" &&
                !!message.text?.includes(h.B.id) &&
                !message.text.includes('"available":false'),
            ),
        ).toBe(true),
      );
      await h.relayApp(false);
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "afterDisplayFailure",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.C.id));
      await h.relayApp();
      const afterDisplay = await h.waitOutput("afterDisplayFailure", 0);
      expect(JSON.parse(afterDisplay.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.C.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().generation).toBe(2);

      // (3) `already` requires a ready view and the matching generation.
      const forwardedBefore = commands().length;
      h.setView(h.C.id, "loading");
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "view" &&
                !!message.text?.includes(h.C.id) &&
                !!message.text.includes('"available":false'),
            ),
        ).toBe(true),
      );
      await h.relayApp(false);
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "alreadyLoading",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const loading = await h.waitOutput("alreadyLoading", 0);
      expect(JSON.parse(loading.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/not confirmed yet/i),
      });
      expect(commands()).toHaveLength(forwardedBefore);
      const beforeReadyView = h.appMessages().length;
      h.setView(h.C.id, "ready");
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .slice(beforeReadyView)
            .some(
              (message) =>
                message.type === "view" &&
                !!message.text?.includes(h.C.id) &&
                !message.text.includes('"available":false'),
            ),
        ).toBe(true),
      );
      await h.relayApp(false);
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "alreadyReady",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const already = await h.waitOutput("alreadyReady", 0);
      expect(JSON.parse(already.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.C.id,
        already: true,
      });
      expect(commands()).toHaveLength(forwardedBefore);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      hoisted.rpc.call = originalCall;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-06 a late positive result from an older generation of the same map does not confirm (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "lateOldResult",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      // Keep the panel result unrelayed; open a newer generation of the same
      // map through another panel.
      const oldResult = h
        .appMessages()
        .find(
          (message) =>
            message.type === "result" &&
            message.id === command.id &&
            !!message.text?.includes('"ok":true'),
        );
      expect(oldResult).toBeDefined();
      const otherPanel = crypto.randomUUID();
      const snapshot = (await h.rpc("boardState", {
        thread: "t1",
        panel: otherPanel,
      })) as { lease: number };
      await h.rpc("confirmPanel", {
        thread: "t1",
        panel: otherPanel,
        lease: snapshot.lease,
      });
      const toC = (await h.rpc("reserveBoardSwitch", {
        thread: "t1",
        panel: otherPanel,
        generation: 1,
      })) as { ticket: number };
      await h.rpc("openBoard", {
        thread: "t1",
        board: h.C.id,
        generation: 1,
        panel: otherPanel,
        ticket: toC.ticket,
      });
      const backB = (await h.rpc("reserveBoardSwitch", {
        thread: "t1",
        panel: otherPanel,
        generation: 2,
      })) as { ticket: number };
      await h.rpc("openBoard", {
        thread: "t1",
        board: h.B.id,
        generation: 2,
        panel: otherPanel,
        ticket: backB.ticket,
      });
      const current = (await h.rpc("boardState", {
        thread: "t1",
        panel: otherPanel,
      })) as { board: string; generation: number };
      expect(current).toMatchObject({ board: h.B.id, generation: 3 });
      await h.serverClient.receive(JSON.stringify(oldResult));
      const out = await h.waitOutput("lateOldResult", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed|unavailable/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "lateOldResult"),
      ).toHaveLength(1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-07 a confirmed move to a loading or failed map ends the earlier wait (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      h.setView(h.B.id, "loading");
      h.setView(h.C.id, "failed");
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "loadingB",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      expect(h.state().generation).toBe(1);
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "view" &&
                !!message.text?.includes(h.B.id) &&
                !!message.text.includes('"available":false'),
            ),
        ).toBe(true),
      );
      await h.relayApp(false);
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        h.outputs().filter((item) => item.call_id === "loadingB"),
      ).toHaveLength(0);
      // A manual move to C, whose place fails, still ends the wait for B.
      await act(async () => {
        await h.state().switchBoard(h.C.id);
      });
      await vi.waitFor(() => expect(h.state().board).toBe(h.C.id));
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().generation).toBe(2);
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "view" &&
                !!message.text?.includes(h.C.id) &&
                !!message.text.includes('"failed":true'),
            ),
        ).toBe(true),
      );
      await h.relayApp(false);
      const failedB = await h.waitOutput("loadingB", 0);
      expect(JSON.parse(failedB.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/interrupted|view changed/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "loadingB"),
      ).toHaveLength(1);
      // The committed C stays committed despite the display error.
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().board).toBe(h.C.id);
      // A later correct switch from the failed view still succeeds.
      h.setView(h.A.id, "ready");
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "afterFailedC",
            args: {
              action: "switch",
              boardId: h.A.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.A.id));
      await h.relayApp();
      const okA = await h.waitOutput("afterFailedC", 0);
      expect(JSON.parse(okA.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.A.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().generation).toBe(3);
      // A later open of B confirms only the new command, never the old wait.
      h.setView(h.B.id, "ready");
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "laterB",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      await h.relayApp();
      const later = await h.waitOutput("laterB", 0);
      expect(JSON.parse(later.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
      });
      expect(
        h.outputs().filter((item) => item.call_id === "loadingB"),
      ).toHaveLength(1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().generation).toBe(4);
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-07 deleting a high binding generation and opening a new binding keeps voice switches aligned (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      for (const board of [h.B, h.C, h.B, h.C, h.B]) {
        await act(async () => {
          await h.state().switchBoard(board.id);
        });
        await vi.waitFor(() => expect(h.state().board).toBe(board.id));
      }
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().generation).toBe(5);
      await act(async () => {
        await h.state().deleteBoard(h.B.id);
      });
      await vi.waitFor(() => expect(h.state().board).toBeNull());
      expect(h.state().generation).toBe(0);
      await act(async () => {
        await h.state().switchBoard(h.C.id);
      });
      await vi.waitFor(() => expect(h.state().board).toBe(h.C.id));
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().generation).toBe(1);
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: h.C.id, generation: 1 });
      await h.relayApp();
      // A delayed reservation response while the source view refreshes must
      // not cancel this valid command.
      let holdReserve = true;
      let reserveEntered!: () => void;
      const reserveEnteredPromise = new Promise<void>((resolve) => {
        reserveEntered = resolve;
      });
      let releaseReserve!: () => void;
      const reserveGate = new Promise<void>((resolve) => {
        releaseReserve = resolve;
      });
      const original = hoisted.rpc.call;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const request = input as { guard?: unknown };
        if (method === "reserveBoardSwitch" && request.guard && holdReserve) {
          holdReserve = false;
          const result = await original(method, input);
          reserveEntered();
          await reserveGate;
          return result;
        }
        return original(method, input);
      });
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "afterRebind",
            args: {
              action: "switch",
              boardId: h.A.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await reserveEnteredPromise;
      await act(async () => {
        await h.state().refreshMaps();
      });
      releaseReserve();
      await vi.waitFor(() => expect(h.state().board).toBe(h.A.id));
      await h.relayApp();
      const out = await h.waitOutput("afterRebind", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.A.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().generation).toBe(2);
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: h.A.id, generation: 2 });
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["open", "gpt-realtime-2.1", "canvas", false],
  ["open", "gpt-realtime-2.1", "agents", true],
  ["open", "gpt-live-1.2", "canvas", true],
  ["open", "gpt-live-1.2", "agents", false],
  ["new", "gpt-realtime-2.1", "canvas", true],
  ["new", "gpt-realtime-2.1", "agents", false],
  ["new", "gpt-live-1.2", "canvas", false],
  ["new", "gpt-live-1.2", "agents", true],
] as const)(
  "W4-12 recovered manual %s releases its own reservation without reopening (%s, %s, record=%s)",
  async (action, model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const openMethod = action === "open" ? "openBoard" : "createBoard";
      let transportDown = false;
      let captureNext = false;
      let loseCancelReply = false;
      let lostRefresh = false;
      let captured: { method: string; input: unknown } | undefined;
      let cancelSuccess = 0;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (
          transportDown &&
          (method === openMethod ||
            method === "cancelBoardSwitch" ||
            method === "boardState")
        )
          throw Error("transport unavailable");
        if (method === openMethod && captureNext) {
          captureNext = false;
          captured = { method, input };
          throw Error("transport rejected before handler");
        }
        if (method === "cancelBoardSwitch" && loseCancelReply) {
          loseCancelReply = false;
          await original(method, input);
          throw Error("cancel reply lost");
        }
        if (method === "boardState" && lostRefresh) {
          lostRefresh = false;
          await original(method, input);
          throw Error("refresh reply lost");
        }
        if (method === "cancelBoardSwitch") cancelSuccess++;
        return original(method, input);
      });
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map((b) => b.id);
      const initial: string[] = await boardIds();
      // (1) Open/New transport fails before the server handler and the cancel
      // and refresh requests are lost while the transport is down. Connection
      // restoration releases this attempt, so the first voice command works.
      transportDown = true;
      await act(async () => {
        if (action === "open") await h.state().switchBoard(h.B.id);
        else await h.state().newBoard();
      });
      expect(h.state().board).toBe(h.A.id);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(await boardIds()).toEqual(initial);
      transportDown = false;
      hoisted.connection = "reconnecting";
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: true }));
      });
      hoisted.connection = "connected";
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: true }));
      });
      await vi.waitFor(() => expect(cancelSuccess).toBeGreaterThan(0));
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "recoveredVoice",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.C.id));
      await h.relayApp();
      const voice = await h.waitOutput("recoveredVoice", 0);
      expect(JSON.parse(voice.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.C.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(await boardIds()).toEqual(initial);
      if (action === "new") {
        await act(async () => {
          await h.state().newBoard();
        });
        await vi.waitFor(() => expect(h.state().board).not.toBe(h.C.id));
        expect(await boardIds()).toHaveLength(initial.length + 1);
        expect(await h.rpc("boardFor", "t1")).toBe(h.state().board);
        await h.relayApp();
      }
      // (2) A lost reply of an already executed cancel and a lost refresh
      // reply still release the owner; a late old ticket never applies.
      const beforeBoard = (await h.rpc("boardFor", "t1")) as string;
      const beforeCards = await boardIds();
      captureNext = true;
      loseCancelReply = true;
      lostRefresh = true;
      await act(async () => {
        if (action === "open") await h.state().switchBoard(h.A.id);
        else await h.state().newBoard();
      });
      expect(captured).toBeDefined();
      expect(h.state().board).toBe(beforeBoard);
      expect(await h.rpc("boardFor", "t1")).toBe(beforeBoard);
      expect(await boardIds()).toEqual(beforeCards);
      if (action === "open")
        expect(await original(captured!.method, captured!.input)).toMatchObject(
          { selected: false },
        );
      else
        await expect(
          original(captured!.method, captured!.input),
        ).rejects.toThrow(/stale/i);
      expect(await h.rpc("boardFor", "t1")).toBe(beforeBoard);
      expect(await boardIds()).toEqual(beforeCards);
      expect(h.state().board).toBe(beforeBoard);
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "afterLateTicket",
            args: {
              action: "switch",
              boardId: h.A.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.A.id));
      await h.relayApp();
      const after = await h.waitOutput("afterLateTicket", 0);
      expect(JSON.parse(after.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.A.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(await boardIds()).toEqual(beforeCards);
      hoisted.connection = "connected";
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["cancel", "gpt-realtime-2.1", "canvas", false],
  ["boardState", "gpt-realtime-2.1", "agents", true],
  ["cancel", "gpt-live-1.2", "canvas", true],
  ["boardState", "gpt-live-1.2", "agents", false],
] as const)(
  "W4-06 revoking a voice ticket through %s finishes the wait once without a panel result (%s, %s, record=%s)",
  async (release, model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      let loseOpen = true;
      let captured: { method: string; input: unknown } | undefined;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "openBoard" && loseOpen) {
          loseOpen = false;
          captured = { method, input };
          throw Error("open lost before handler");
        }
        if (method === "cancelBoardSwitch" && release === "boardState")
          throw Error("cancel transport lost");
        return original(method, input);
      });
      const before = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "revokedTicket",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      const out = await h.waitOutput("revokedTicket", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed|cancel|unavailable/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "revokedTicket"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(before + 1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      const status = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(status.status).toBe("failed");
      expect(captured).toBeDefined();
      expect(await original(captured!.method, captured!.input)).toMatchObject({
        selected: false,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      // A following command still succeeds after the failed operation.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "afterRevoke",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.C.id));
      await h.relayApp();
      const next = await h.waitOutput("afterRevoke", 0);
      expect(JSON.parse(next.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.C.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().generation).toBe(1);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-06 a positive result without a server-applied operation fails and keeps the delegation (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      const before = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "unappliedResult",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await vi.waitFor(() =>
        expect(
          h
            .serverMessages()
            .filter(
              (message) =>
                message.type === "command" &&
                message.command?.action === "switch",
            ),
        ).toHaveLength(1),
      );
      const command = h
        .serverMessages()
        .filter(
          (message) =>
            message.type === "command" && message.command?.action === "switch",
        )
        .at(-1)!;
      h.markForwarded(command.id ?? "");
      // The panel never ran the command, but a positive result arrives anyway.
      await act(async () => {
        await h.serverClient.receive(
          JSON.stringify({
            type: "result",
            id: command.id,
            text: JSON.stringify({
              ok: true,
              boardId: h.B.id,
              ready: true,
              generation: 1,
            }),
          }),
        );
      });
      const out = await h.waitOutput("unappliedResult", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed|failed/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "unappliedResult"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(before + 1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      // A second/repeated positive result cannot change the final outcome.
      await act(async () => {
        await h.serverClient.receive(
          JSON.stringify({
            type: "result",
            id: command.id,
            text: JSON.stringify({
              ok: true,
              boardId: h.B.id,
              ready: true,
              generation: 1,
            }),
          }),
        );
      });
      expect(
        h.outputs().filter((item) => item.call_id === "unappliedResult"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(before + 1);
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["panel", "gpt-realtime-2.1", "canvas", false],
  ["call", "gpt-realtime-2.1", "agents", true],
  ["panel", "gpt-live-1.2", "canvas", true],
  ["call", "gpt-live-1.2", "agents", false],
] as const)(
  "W4-06 closing the %s ends a waiting switch and notifies subscribers (%s, %s, record=%s)",
  async (closer, model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "closedWait",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await vi.waitFor(() =>
        expect(
          h
            .serverMessages()
            .filter(
              (message) =>
                message.type === "command" &&
                message.command?.action === "switch",
            ),
        ).toHaveLength(1),
      );
      for (const message of h.serverMessages())
        if (message.id) h.markForwarded(message.id);
      // The command never applies and the panel sends no view or result.
      await act(async () => {
        await h.rpc(
          closer === "panel" ? "closePanel" : "voiceCallEnd",
          closer === "panel"
            ? { thread: "t1", panel: h.state().panel }
            : {
                thread: "t1",
                panel: h.state().panel,
                call: h.callId,
              },
        );
      });
      const out = await h.waitOutput("closedWait", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/panel is unavailable|voice call ended/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "closedWait"),
      ).toHaveLength(1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["open", "gpt-realtime-2.1", "canvas", false],
  ["open", "gpt-realtime-2.1", "agents", true],
  ["open", "gpt-live-1.2", "canvas", true],
  ["open", "gpt-live-1.2", "agents", false],
  ["new", "gpt-realtime-2.1", "canvas", true],
  ["new", "gpt-realtime-2.1", "agents", false],
  ["new", "gpt-live-1.2", "canvas", false],
  ["new", "gpt-live-1.2", "agents", true],
] as const)(
  "W4-12 recovered manual %s delivers the first voice switch before the client cancellation (%s, %s, record=%s)",
  async (action, model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const openMethod = action === "open" ? "openBoard" : "createBoard";
      let failTransport = true;
      let loseOpen = true;
      let cancelMode: "pass" | "fail" | "hold" = "pass";
      let cancelCalls = 0;
      let cancelEnteredResolve!: () => void;
      const cancelEntered = new Promise<void>((resolve) => {
        cancelEnteredResolve = resolve;
      });
      let releaseCancel!: () => void;
      const cancelGate = new Promise<void>((resolve) => {
        releaseCancel = resolve;
      });
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "cancelBoardSwitch") cancelCalls++;
        if (method === openMethod && loseOpen) {
          loseOpen = false;
          throw Error("transport rejected before handler");
        }
        if (
          failTransport &&
          (method === openMethod ||
            method === "cancelBoardSwitch" ||
            method === "boardState" ||
            method === "confirmPanel")
        )
          throw Error("transport unavailable");
        if (method === "cancelBoardSwitch") {
          if (cancelMode === "fail") throw Error("cancel transport lost");
          if (cancelMode === "hold") {
            cancelMode = "pass";
            cancelEnteredResolve();
            await cancelGate;
          }
        }
        return original(method, input);
      });
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map((b) => b.id);
      const initial = await boardIds();
      await act(async () => {
        if (action === "open") await h.state().switchBoard(h.B.id);
        else await h.state().newBoard();
      });
      await vi.waitFor(() => expect(cancelCalls).toBeGreaterThan(0));
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(await boardIds()).toEqual(initial);
      failTransport = false;
      cancelMode = "hold";
      hoisted.connection = "reconnecting";
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: true }));
      });
      hoisted.connection = "connected";
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: true }));
      });
      await cancelEntered;
      // The voice switch reaches the server while the client cancel is held.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "firstVoice",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.C.id));
      await h.relayApp();
      const out = await h.waitOutput("firstVoice", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.C.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().generation).toBe(1);
      expect(await boardIds()).toEqual(initial);
      releaseCancel();
      await act(async () => {
        await Promise.resolve();
      });
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.connection = "connected";
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["open", "gpt-realtime-2.1", "canvas", false],
  ["open", "gpt-live-1.2", "agents", true],
  ["new", "gpt-realtime-2.1", "agents", true],
  ["new", "gpt-live-1.2", "canvas", false],
] as const)(
  "W4-12 continuously connected transport reconciles the stale manual owner before the first voice command (%s, %s, %s, record=%s)",
  async (action, model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const openMethod = action === "open" ? "openBoard" : "createBoard";
      let failTransport = true;
      let loseOpen = true;
      let cancelCalls = 0;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "cancelBoardSwitch") cancelCalls++;
        if (method === openMethod && loseOpen) {
          loseOpen = false;
          throw Error("transport rejected before handler");
        }
        if (
          failTransport &&
          (method === openMethod ||
            method === "cancelBoardSwitch" ||
            method === "boardState" ||
            method === "confirmPanel")
        )
          throw Error("transport unavailable");
        if (method === "cancelBoardSwitch")
          throw Error("cancel transport lost");
        return original(method, input);
      });
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map((b) => b.id);
      const initial = await boardIds();
      await act(async () => {
        if (action === "open") await h.state().switchBoard(h.B.id);
        else await h.state().newBoard();
      });
      await vi.waitFor(() => expect(cancelCalls).toBeGreaterThan(0));
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      failTransport = false;
      // No reconnecting transition: the next voice switch must reconcile.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "constantConnection",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.C.id));
      await h.relayApp();
      const out = await h.waitOutput("constantConnection", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.C.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(h.state().generation).toBe(1);
      expect(await boardIds()).toEqual(initial);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.connection = "connected";
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["open", "gpt-realtime-2.1", "canvas", false],
  ["open", "gpt-realtime-2.1", "agents", true],
  ["open", "gpt-live-1.2", "canvas", true],
  ["open", "gpt-live-1.2", "agents", false],
  ["new", "gpt-realtime-2.1", "canvas", true],
  ["new", "gpt-realtime-2.1", "agents", false],
  ["new", "gpt-live-1.2", "canvas", false],
  ["new", "gpt-live-1.2", "agents", true],
] as const)(
  "W4-12 lost reply after a committed manual %s recovers the actual binding with a null cancel (%s, %s, record=%s)",
  async (action, model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const openMethod = action === "open" ? "openBoard" : "createBoard";
      let loseReads = false;
      let loseNextOpen = false;
      let openCalls = 0;
      let cancelCalls = 0;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === openMethod) openCalls++;
        if (method === "cancelBoardSwitch") cancelCalls++;
        if (loseReads && (method === "boardState" || method === "confirmPanel"))
          throw Error("binding update lost");
        if (method === openMethod && loseNextOpen) {
          loseNextOpen = false;
          await original(method, input);
          throw Error("reply lost after commit");
        }
        return original(method, input);
      });
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map((b) => b.id);
      const initial = await boardIds();
      loseReads = true;
      loseNextOpen = true;
      await act(async () => {
        if (action === "open") await h.state().switchBoard(h.B.id);
        else await h.state().newBoard();
      });
      expect(openCalls).toBe(1);
      expect(cancelCalls).toBeGreaterThan(0);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      const actual = (await h.rpc("boardFor", "t1")) as string;
      expect(actual).not.toBe(h.A.id);
      expect(await boardIds()).toHaveLength(
        action === "new" ? initial.length + 1 : initial.length,
      );
      loseReads = false;
      hoisted.connection = "reconnecting";
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: true }));
      });
      hoisted.connection = "connected";
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: true }));
      });
      await vi.waitFor(() => expect(h.state().board).toBe(actual));
      expect(h.state().generation).toBe(1);
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: actual, generation: 1 });
      expect(openCalls).toBe(1);
      expect(await boardIds()).toHaveLength(
        action === "new" ? initial.length + 1 : initial.length,
      );
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.connection = "connected";
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["open", "gpt-realtime-2.1", "canvas", false],
  ["open", "gpt-realtime-2.1", "agents", true],
  ["open", "gpt-live-1.2", "canvas", true],
  ["open", "gpt-live-1.2", "agents", false],
  ["new", "gpt-realtime-2.1", "canvas", true],
  ["new", "gpt-realtime-2.1", "agents", false],
  ["new", "gpt-live-1.2", "canvas", false],
  ["new", "gpt-live-1.2", "agents", true],
] as const)(
  "W4-07 a lost %s reply never publishes a nonexistent pair and the next already works (%s, %s, record=%s)",
  async (action, model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const openMethod = action === "open" ? "openBoard" : "createBoard";
      let loseReads = false;
      let loseNextOpen = false;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (loseReads && (method === "boardState" || method === "confirmPanel"))
          throw Error("binding update lost");
        if (method === openMethod && loseNextOpen) {
          loseNextOpen = false;
          await original(method, input);
          throw Error("reply lost after commit");
        }
        return original(method, input);
      });
      const initial = await h.rpc("boardFor", "t1");
      loseReads = true;
      loseNextOpen = true;
      await act(async () => {
        if (action === "open") await h.state().switchBoard(h.B.id);
        else await h.state().newBoard();
      });
      expect(h.state().board).toBe(initial);
      expect(h.state().generation).toBe(0);
      const actual = (await h.rpc("boardFor", "t1")) as string;
      expect(actual).not.toBe(initial);
      const server = (await h.rpc("boardState", {
        thread: "t1",
        panel: h.state().panel,
      })) as { board: string; generation: number };
      expect(server).toMatchObject({ board: actual, generation: 1 });
      loseReads = false;
      hoisted.connection = "reconnecting";
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: true }));
      });
      hoisted.connection = "connected";
      await act(async () => {
        await h.view.rerender(createElement(h.App, { visible: true }));
      });
      await vi.waitFor(() => expect(h.state().board).toBe(actual));
      expect(h.state().generation).toBe(1);
      await h.relayApp();
      // The pair matches a real server binding before an already result.
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: actual, generation: 1 });
      const commandsBefore = h
        .serverMessages()
        .filter(
          (message) =>
            message.type === "command" && message.command?.action === "switch",
        ).length;
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "alreadyAfterLostReply",
            args: {
              action: "switch",
              boardId: actual,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const out = await h.waitOutput("alreadyAfterLostReply", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: true,
        boardId: actual,
        already: true,
      });
      expect(
        h
          .serverMessages()
          .filter(
            (message) =>
              message.type === "command" &&
              message.command?.action === "switch",
          ),
      ).toHaveLength(commandsBefore);
      expect(await h.rpc("boardFor", "t1")).toBe(actual);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.connection = "connected";
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test("W4-07 a stale reservation response has no stopOwn, RPC or selection side effects", async () => {
  let resolveReserve!: (value: object) => void;
  let stopped = 0;
  const opened: string[] = [];
  const methods: string[] = [];
  hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
    methods.push(method);
    if (method === "reserveBoardSwitch") {
      const request = input as { generation: number };
      if (request.generation === 1)
        return new Promise((resolve) => {
          resolveReserve = resolve;
        });
      return { ticket: 2, generation: 1 };
    }
    if (method === "openBoard") {
      const request = input as { board: string };
      opened.push(request.board);
      return {
        id: request.board,
        name: request.board,
        archived: false,
        selected: true,
        generation: 1,
      };
    }
    if (method === "boardState" || method === "confirmPanel")
      return {
        board: "C",
        generation: 1,
        lease: 1,
        boards: [
          {
            id: "C",
            name: "C",
            archived: false,
            selected: true,
            generation: 1,
            lease: 1,
            createdAt: 0,
            lastActivity: 0,
            thumbnail: { nodes: [], links: [] },
          },
        ],
      };
    if (method === "cancelBoardSwitch") return null;
    throw Error("unexpected " + method);
  });
  let state: ReturnType<typeof usePanelBoards> | undefined;
  const stopRef = {
    current: async () => {
      stopped++;
    },
  };
  const report = () => {};
  function App() {
    state = usePanelBoards(
      "t1",
      hoisted.rpc as unknown as Parameters<typeof usePanelBoards>[1],
      report,
      stopRef,
    );
    return createElement("div", null, state.board ?? "");
  }
  const view = await mount(createElement(App));
  await vi.waitFor(() => expect(state?.board).toBe("C"));
  let first!: Promise<void>;
  let second!: Promise<void>;
  await act(async () => {
    first = state!.switchBoard("B");
  });
  await act(async () => {
    second = state!.switchBoard("C");
  });
  await act(async () => {
    await second;
  });
  expect(opened).toEqual(["C"]);
  expect(stopped).toBe(1);
  expect(state?.board).toBe("C");
  await act(async () => {
    resolveReserve({ ticket: 1, generation: 0 });
    await first;
  });
  expect(opened).toEqual(["C"]);
  expect(stopped).toBe(1);
  expect(state?.board).toBe("C");
  expect(methods).not.toContain("cancelBoardSwitch");
  await view.cleanup();
});

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-16 a rejected duplicate voice reservation leaves the owner operation applied once (%s, %s, record=%s)",
  async (model, mode, record) => {
    let holdGet = false;
    let enteredResolve!: () => void;
    let releaseGet!: () => void;
    let gateGet: Promise<void> = Promise.resolve();
    let entered: Promise<void> = Promise.resolve();
    function armGet() {
      entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      gateGet = new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      holdGet = true;
      return entered;
    }
    const sdk = {
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet) {
          holdGet = false;
          enteredResolve();
          await gateGet;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    };
    const h = await realLiveHarness({ model, mode, record, sdk });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      const initialBoards = ((await h.rpc("boards", "t1")) as { id: string }[])
        .length;
      let duplicateInput: unknown;
      let duplicateResult: { ticket: number | null } | undefined;
      let duplicateBeforeStatus: { status: string } | undefined;
      let inserted = false;
      let resolveOwnerReserved!: () => void;
      const ownerReserved = new Promise<void>((resolve) => {
        resolveOwnerReserved = resolve;
      });
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        const guard = (input as { guard?: unknown }).guard;
        if (method === "reserveBoardSwitch" && guard && !inserted) {
          inserted = true;
          duplicateInput = input;
          const owner = await original(method, input);
          duplicateResult = (await original(method, input)) as {
            ticket: number | null;
          };
          const guardInfo = guard as { id: string; call: string };
          duplicateBeforeStatus = (await original("boardSwitchStatus", {
            thread: "t1",
            panel: h.state().panel,
            id: guardInfo.id,
            call: guardInfo.call,
            boardId: h.B.id,
          })) as { status: string };
          resolveOwnerReserved();
          return owner;
        }
        if (method === "openBoard" && !sdkEntered) sdkEntered = armGet();
        return original(method, input);
      });
      const beforeResponses = responseCreates();
      let sdkEntered: Promise<void> | undefined;
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "duplicateReserve",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await ownerReserved;
      expect(duplicateResult).toBeDefined();
      expect(duplicateResult!.ticket).toBeNull();
      expect(duplicateBeforeStatus?.status).toBe("reserved");
      // Repeat the exact reservation while the owner's SDK check is pending.
      expect(sdkEntered).toBeDefined();
      await sdkEntered;
      const guardInfo = (
        duplicateInput as { guard: { id: string; call: string } }
      ).guard;
      const during = (await h.rpc("reserveBoardSwitch", duplicateInput)) as {
        ticket: number | null;
      };
      expect(during.ticket).toBeNull();
      const duringStatus = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: guardInfo.id,
        call: guardInfo.call,
        boardId: h.B.id,
      })) as { status: string };
      expect(duringStatus.status).toBe("reserved");
      releaseGet();
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      await h.relayApp();
      const out = await h.waitOutput("duplicateReserve", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
      });
      expect(
        h.outputs().filter((item) => item.call_id === "duplicateReserve"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(beforeResponses + 1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: h.B.id, generation: 1 });
      // A duplicate after commit still leaves the applied operation and user
      // visible state intact with no repeated application or result.
      const after = (await h.rpc("reserveBoardSwitch", duplicateInput)) as {
        ticket: number | null;
      };
      expect(after.ticket).toBeNull();
      const afterStatus = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: guardInfo.id,
        call: guardInfo.call,
        boardId: h.B.id,
      })) as { status: string };
      expect(afterStatus.status).toBe("applied");
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: h.B.id, generation: 1 });
      expect(((await h.rpc("boards", "t1")) as { id: string }[]).length).toBe(
        initialBoards,
      );
      expect(
        h.outputs().filter((item) => item.call_id === "duplicateReserve"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(beforeResponses + 1);
      expect(command.id).toBeTruthy();
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-17 a terminal failure during the SDK check and before reservation is never applied or reserved again (%s, %s, record=%s)",
  async (model, mode, record) => {
    let holdGet = false;
    let enteredResolve!: () => void;
    let releaseGet!: () => void;
    let getGate: Promise<void> = Promise.resolve();
    let entered: Promise<void> = Promise.resolve();
    function armGet() {
      entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      getGate = new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      holdGet = true;
      return {
        entered,
        release: () => releaseGet(),
      };
    }
    const sdk = {
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet) {
          holdGet = false;
          enteredResolve();
          await getGate;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    };
    const h = await realLiveHarness({ model, mode, record, sdk });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map(
          (board) => board.id,
        );
      const initialBoards = await boardIds();
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      // (1) The command owns a ticket and is held inside the SDK check after
      // beginAttempt. A new replica fails it before commit.
      let sdkGate: { entered: Promise<void>; release: () => void } | undefined;
      let openCalls = 0;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "openBoard") {
          openCalls++;
          if (!sdkGate) sdkGate = armGet();
        }
        return original(method, input);
      });
      const beforeResponses = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "failedDuringSdk",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await vi.waitFor(() => expect(sdkGate).toBeDefined());
      await sdkGate!.entered;
      h.emit("input_audio_buffer.speech_started");
      await act(async () => {
        h.appSocket.onmessage?.({
          data: JSON.stringify({ type: "interrupt" }),
        });
      });
      const failedStatus = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(failedStatus.status).toBe("failed");
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      sdkGate!.release();
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" && message.id === command.id,
            ),
        ).toBe(true),
      );
      await h.relayApp();
      const first = await h.waitOutput("failedDuringSdk", 0);
      expect(JSON.parse(first.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/interrupt|view changed|failed/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "failedDuringSdk"),
      ).toHaveLength(1);
      const expectedFirst = beforeResponses + (live ? 1 : 0);
      await vi.waitFor(() => expect(responseCreates()).toBe(expectedFirst));
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      expect(await boardIds()).toEqual(initialBoards);
      const afterOpen = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(afterOpen.status).toBe("failed");
      expect(openCalls).toBe(1);
      expect(responseCreates()).toBe(expectedFirst);

      // (2) A delayed reservation for the same command ID arrives after the
      // operation already failed; it must not replace it with a new ticket.
      let holdReserve = true;
      let reserveEnteredResolve!: () => void;
      const reserveEntered = new Promise<void>((resolve) => {
        reserveEnteredResolve = resolve;
      });
      let releaseReserve!: () => void;
      const reserveGate = new Promise<void>((resolve) => {
        releaseReserve = resolve;
      });
      let reserveResult: { ticket: number | null } | undefined;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (
          method === "reserveBoardSwitch" &&
          (input as { guard?: unknown }).guard &&
          holdReserve
        ) {
          holdReserve = false;
          reserveEnteredResolve();
          await reserveGate;
          const result = (await original(method, input)) as {
            ticket: number | null;
          };
          reserveResult = result;
          return result;
        }
        if (method === "openBoard") openCalls++;
        return original(method, input);
      });
      const beforeSecond = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "failedBeforeReserve",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command2 = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await reserveEntered;
      h.emit("input_audio_buffer.speech_started");
      const beforeReserveStatus = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command2.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(beforeReserveStatus.status).toBe("failed");
      releaseReserve();
      await vi.waitFor(() => expect(reserveResult).toBeDefined());
      expect(reserveResult!.ticket).toBeNull();
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" && message.id === command2.id,
            ),
        ).toBe(true),
      );
      await h.relayApp();
      const second = await h.waitOutput("failedBeforeReserve", 0);
      expect(JSON.parse(second.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/interrupt|view changed|failed/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "failedBeforeReserve"),
      ).toHaveLength(1);
      const expectedSecond = beforeSecond + (live ? 1 : 0);
      await vi.waitFor(() => expect(responseCreates()).toBe(expectedSecond));
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      expect(await boardIds()).toEqual(initialBoards);
      expect(openCalls).toBe(1);
      const afterReserve = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command2.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(afterReserve.status).toBe("failed");
      expect(responseCreates()).toBe(expectedSecond);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-17 an interruption after the server commit keeps the applied map once (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map(
          (board) => board.id,
        );
      const initialBoards = await boardIds();
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      const beforeResponses = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "afterCommit",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().generation).toBe(1);
      const applied = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(applied.status).toBe("applied");
      // The result is still unrelayed; a new replica interrupts the wait
      // after the commit already happened.
      h.emit("input_audio_buffer.speech_started");
      await act(async () => {
        h.appSocket.onmessage?.({
          data: JSON.stringify({ type: "interrupt" }),
        });
      });
      const output = await h.waitOutput("afterCommit", 0);
      expect(JSON.parse(output.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/interrupt|view changed|failed/i),
      });
      const expectedResponses = beforeResponses + (live ? 1 : 0);
      await vi.waitFor(() => expect(responseCreates()).toBe(expectedResponses));
      await h.relayApp();
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        h.outputs().filter((item) => item.call_id === "afterCommit"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(expectedResponses);
      const after = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string; generation?: number };
      expect(after).toMatchObject({ status: "applied", generation: 1 });
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().board).toBe(h.B.id);
      expect(h.state().generation).toBe(1);
      expect(await boardIds()).toEqual(initialBoards);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-18 deleting a binding invalidates an earlier opening with the same map and generation (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map(
          (board) => board.id,
        );
      const otherPanel = crypto.randomUUID();
      const confirmOther = async () => {
        const snapshot = (await h.rpc("boardState", {
          thread: "t1",
          panel: otherPanel,
        })) as { lease: number };
        await h.rpc("confirmPanel", {
          thread: "t1",
          panel: otherPanel,
          lease: snapshot.lease,
        });
      };
      const otherOpen = async (board: string, generation: number) => {
        const reservation = (await h.rpc("reserveBoardSwitch", {
          thread: "t1",
          panel: otherPanel,
          generation,
        })) as { ticket: number | null };
        expect(reservation.ticket).not.toBeNull();
        return h.rpc("openBoard", {
          thread: "t1",
          board,
          generation,
          panel: otherPanel,
          ticket: reservation.ticket,
        });
      };
      const holdRealtime = () => {
        const channels = ["board:t1", "boards"];
        return channels.map((channel) => {
          const listeners = hoisted.realtime.get(channel);
          const saved = [...(listeners ?? [])];
          listeners?.clear();
          return { listeners, saved };
        });
      };
      const releaseRealtime = (
        held: {
          listeners?: Set<(payload: unknown) => void>;
          saved: ((payload: unknown) => void)[];
        }[],
      ) => {
        for (const { listeners, saved } of held) {
          if (!listeners) continue;
          listeners.clear();
          for (const listener of saved) listeners.add(listener);
        }
      };
      await confirmOther();
      // Prepare A/1 as the older opening used by the first panel.
      let held = holdRealtime();
      await otherOpen(h.C.id, 1);
      await h.rpc("deleteBoard", { thread: "t1", board: h.C.id });
      await confirmOther();
      await otherOpen(h.A.id, 2);
      const initialBoards = await boardIds();
      releaseRealtime(held);
      await act(async () => {
        await h.state().refreshMaps();
      });
      await h.relayApp();
      await vi.waitFor(() => expect(h.state().board).toBe(h.A.id));
      expect(h.state().generation).toBe(1);
      // Start a voice replica on the older A/1 opening and delay its answer.
      h.emit("input_audio_buffer.speech_started");
      held = holdRealtime();
      await otherOpen(h.D.id, 3);
      await h.rpc("deleteBoard", { thread: "t1", board: h.D.id });
      await confirmOther();
      await otherOpen(h.A.id, 4);
      // Intermediate updates, including the unbound null, were withheld;
      // the first panel keeps its call and receives the final A/1 snapshot.
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(1);
      releaseRealtime(held);
      await act(async () => {
        await h.state().refreshMaps();
      });
      await h.relayApp();
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(
        (await h.rpc("boardState", {
          thread: "t1",
          panel: h.state().panel,
        })) as { board: string; generation: number },
      ).toMatchObject({ board: h.A.id, generation: 1 });
      const finalBoards = await boardIds();
      expect(finalBoards).toEqual(initialBoards.filter((id) => id !== h.D.id));
      // The old replica reply cannot cancel the later manual choice back to A.
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "oldReplica",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const old = await h.waitOutput("oldReplica", 0);
      expect(JSON.parse(old.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "oldReplica"),
      ).toHaveLength(1);
      expect(await boardIds()).toEqual(finalBoards);
      expect(
        h
          .serverMessages()
          .filter(
            (message) =>
              message.type === "command" &&
              message.command?.action === "switch",
          ),
      ).toHaveLength(0);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(1);
      // A new replica on the new A/1 opening switches successfully.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "newReplica",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      await h.relayApp();
      const next = await h.waitOutput("newReplica", 0);
      expect(JSON.parse(next.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
      });
      expect(
        h.outputs().filter((item) => item.call_id === "newReplica"),
      ).toHaveLength(1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().board).toBe(h.B.id);
      expect(h.state().generation).toBe(2);
      expect(await boardIds()).toEqual(finalBoards);
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-17 a terminal failure withdraws the real ticket for unguarded Open and New (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    let releaseReserve = () => {};
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map(
          (board) => board.id,
        );
      const initialBoards = await boardIds();
      let holdReserve = true;
      let reserveEnteredResolve!: () => void;
      const reserveEntered = new Promise<void>((resolve) => {
        reserveEnteredResolve = resolve;
      });
      const reserveGate = new Promise<void>((resolve) => {
        releaseReserve = resolve;
      });
      let reservedResult: { ticket: number | null } | undefined;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (
          method === "reserveBoardSwitch" &&
          (input as { guard?: unknown }).guard &&
          holdReserve
        ) {
          holdReserve = false;
          const result = (await original(method, input)) as {
            ticket: number | null;
          };
          reservedResult = result;
          reserveEnteredResolve();
          await reserveGate;
          return result;
        }
        return original(method, input);
      });
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      const beforeResponses = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "withdrawnTicket",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await reserveEntered;
      expect(reservedResult?.ticket).toEqual(expect.any(Number));
      const ticket = reservedResult!.ticket!;
      h.emit("input_audio_buffer.speech_started");
      const status = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(status.status).toBe("failed");
      // Before any client cancellation, the same panel presents the real
      // ticket without guard to Open and to New.
      const rawOpen = (await h.rpc("openBoard", {
        thread: "t1",
        board: h.B.id,
        generation: 1,
        panel: h.state().panel,
        ticket,
      })) as { id: string; selected: boolean };
      expect(rawOpen).toMatchObject({ id: h.B.id, selected: false });
      await expect(
        h.rpc("createBoard", {
          thread: "t1",
          name: "Should not exist",
          generation: 2,
          panel: h.state().panel,
          ticket,
        }),
      ).rejects.toThrow(/stale/i);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      expect(await boardIds()).toEqual(initialBoards);
      const after = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(after.status).toBe("failed");
      releaseReserve();
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" && message.id === command.id,
            ),
        ).toBe(true),
      );
      await h.relayApp();
      const output = await h.waitOutput("withdrawnTicket", 0);
      expect(JSON.parse(output.output ?? "")).toMatchObject({ ok: false });
      expect(
        h.outputs().filter((item) => item.call_id === "withdrawnTicket"),
      ).toHaveLength(1);
      const expectedResponses = beforeResponses + (live ? 1 : 0);
      await vi.waitFor(() => expect(responseCreates()).toBe(expectedResponses));
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      expect(await boardIds()).toEqual(initialBoards);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      releaseReserve();
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-17 local and repeated provider interruption revoke the unfinished attempt (%s, %s, record=%s)",
  async (model, mode, record) => {
    let holdGet = false;
    let enteredResolve!: () => void;
    let releaseGet!: () => void;
    let getGate: Promise<void> = Promise.resolve();
    let entered: Promise<void> = Promise.resolve();
    function armGet() {
      entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      getGate = new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      holdGet = true;
      return {
        entered,
        release: () => releaseGet(),
      };
    }
    const sdk = {
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet) {
          holdGet = false;
          enteredResolve();
          await getGate;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    };
    const h = await realLiveHarness({ model, mode, record, sdk });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map(
          (board) => board.id,
        );
      const initialBoards = await boardIds();
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      let sdkGate: { entered: Promise<void>; release: () => void } | undefined;
      let openCalls = 0;
      let cancelCalls = 0;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "openBoard") {
          openCalls++;
          if (!sdkGate) sdkGate = armGet();
        }
        if (method === "cancelBoardSwitch") cancelCalls++;
        return original(method, input);
      });
      // (1) Five loud local frames interrupt without any server speech_started.
      const beforeLocal = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "localInterrupt",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const localCommand = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await vi.waitFor(() => expect(sdkGate).toBeDefined());
      await sdkGate!.entered;
      await act(async () => {
        for (let i = 0; i < 5; i++) h.call().canvas!.frame(0.1, 0);
      });
      await vi.waitFor(() => expect(cancelCalls).toBeGreaterThan(0));
      const localStatus = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: localCommand.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(localStatus.status).toBe("failed");
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      sdkGate!.release();
      await vi.waitFor(() => expect(h.state().switching).toBe(false));
      // The negative channel result is never relayed to the server.
      await vi.waitFor(() =>
        expect(
          h
            .appMessages()
            .some(
              (message) =>
                message.type === "result" && message.id === localCommand.id,
            ),
        ).toBe(true),
      );
      const localOutput = await h.waitOutput("localInterrupt", 0);
      expect(JSON.parse(localOutput.output ?? "")).toMatchObject({
        ok: false,
      });
      expect(
        h.outputs().filter((item) => item.call_id === "localInterrupt"),
      ).toHaveLength(1);
      const localResponses = beforeLocal + 1;
      await vi.waitFor(() => expect(responseCreates()).toBe(localResponses));
      expect(openCalls).toBe(1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      expect(await boardIds()).toEqual(initialBoards);
      if (record) {
        const sessions = (await h.rpc("sessions", {
          thread: "t1",
          board: h.A.id,
        })) as { ended: number | null }[];
        expect(sessions.length).toBeGreaterThan(0);
        expect(sessions.every((session) => session.ended !== null)).toBe(true);
      }
      // (2) A repeated provider interrupt while audio is still marked as
      // speaking must cancel a new switch wait as well.
      sdkGate = undefined;
      const beforeProvider = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "providerInterrupt",
            args: {
              action: "switch",
              boardId: h.C.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const providerCommand = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await vi.waitFor(() => expect(sdkGate).toBeDefined());
      await sdkGate!.entered;
      const cancelsBefore = cancelCalls;
      await act(async () => {
        h.appSocket.onmessage?.({
          data: JSON.stringify({ type: "interrupt" }),
        });
      });
      await vi.waitFor(() =>
        expect(cancelCalls).toBeGreaterThan(cancelsBefore),
      );
      const providerStatus = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: providerCommand.id as string,
        call: h.callId,
        boardId: h.C.id,
      })) as { status: string };
      expect(providerStatus.status).toBe("failed");
      sdkGate!.release();
      await vi.waitFor(() => expect(h.state().switching).toBe(false));
      const providerOutput = await h.waitOutput("providerInterrupt", 0);
      expect(JSON.parse(providerOutput.output ?? "")).toMatchObject({
        ok: false,
      });
      expect(
        h.outputs().filter((item) => item.call_id === "providerInterrupt"),
      ).toHaveLength(1);
      const providerResponses = beforeProvider + 1;
      await vi.waitFor(() => expect(responseCreates()).toBe(providerResponses));
      expect(openCalls).toBe(2);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(0);
      expect(await boardIds()).toEqual(initialBoards);
      expect(h.call().canvas).toBeDefined();
      if (record) {
        await act(async () => {
          await h.trace().control("start");
        });
        await vi.waitFor(() => expect(h.trace().recording).toBeDefined());
      }
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-17 a local interruption after the server commit reconciles without reapplying (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    let releaseOpen = () => {};
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map(
          (board) => board.id,
        );
      const initialBoards = await boardIds();
      let holdOpen = true;
      let committedResolve!: () => void;
      const committed = new Promise<void>((resolve) => {
        committedResolve = resolve;
      });
      const openGate = new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      let openCalls = 0;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (method === "openBoard" && holdOpen) {
          holdOpen = false;
          openCalls++;
          const result = await original(method, input);
          committedResolve();
          await openGate;
          return result;
        }
        return original(method, input);
      });
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "localAfterCommit",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await committed;
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      const applied = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string; generation?: number };
      expect(applied).toMatchObject({ status: "applied", generation: 1 });
      await act(async () => {
        for (let i = 0; i < 5; i++) h.call().canvas!.frame(0.1, 0);
      });
      releaseOpen();
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      await vi.waitFor(() => expect(h.state().generation).toBe(1));
      await vi.waitFor(() => expect(h.state().switching).toBe(false));
      await h.relayApp();
      const output = await h.waitOutput("localAfterCommit", 0);
      expect(JSON.parse(output.output ?? "")).toMatchObject({ ok: false });
      expect(
        h.outputs().filter((item) => item.call_id === "localAfterCommit"),
      ).toHaveLength(1);
      const after = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string; generation?: number };
      expect(after).toMatchObject({ status: "applied", generation: 1 });
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().board).toBe(h.B.id);
      expect(h.state().generation).toBe(1);
      expect(openCalls).toBe(1);
      expect(await boardIds()).toEqual(initialBoards);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      releaseOpen();
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-18 a replica without an opening epoch is rejected after manual return (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map(
          (board) => board.id,
        );
      const otherPanel = crypto.randomUUID();
      const confirmOther = async () => {
        const snapshot = (await h.rpc("boardState", {
          thread: "t1",
          panel: otherPanel,
        })) as { lease: number };
        await h.rpc("confirmPanel", {
          thread: "t1",
          panel: otherPanel,
          lease: snapshot.lease,
        });
      };
      const otherOpen = async (board: string, generation: number) => {
        const reservation = (await h.rpc("reserveBoardSwitch", {
          thread: "t1",
          panel: otherPanel,
          generation,
        })) as { ticket: number | null };
        expect(reservation.ticket).not.toBeNull();
        return h.rpc("openBoard", {
          thread: "t1",
          board,
          generation,
          panel: otherPanel,
          ticket: reservation.ticket,
        });
      };
      const holdRealtime = () => {
        const channels = ["board:t1", "boards"];
        return channels.map((channel) => {
          const listeners = hoisted.realtime.get(channel);
          const saved = [...(listeners ?? [])];
          listeners?.clear();
          return { listeners, saved };
        });
      };
      const releaseRealtime = (
        held: {
          listeners?: Set<(payload: unknown) => void>;
          saved: ((payload: unknown) => void)[];
        }[],
      ) => {
        for (const { listeners, saved } of held) {
          if (!listeners) continue;
          listeners.clear();
          for (const listener of saved) listeners.add(listener);
        }
      };
      await confirmOther();
      let held = holdRealtime();
      await otherOpen(h.D.id, 1);
      await h.rpc("deleteBoard", { thread: "t1", board: h.D.id });
      await confirmOther();
      await otherOpen(h.A.id, 2);
      releaseRealtime(held);
      await act(async () => {
        await h.state().refreshMaps();
      });
      await h.relayApp();
      await vi.waitFor(() => expect(h.state().board).toBe(h.A.id));
      expect(h.state().generation).toBe(1);
      // The second panel opens C/2 while updates to the first panel are held.
      held = holdRealtime();
      await otherOpen(h.C.id, 3);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      expect(
        (await h.rpc("boardState", {
          thread: "t1",
          panel: otherPanel,
        })) as { board: string; generation: number },
      ).toMatchObject({ board: h.C.id, generation: 2 });
      // Speech starts while the database selects C/2, so the source opening
      // A/1 cannot be established and must not be filled later.
      h.emit("input_audio_buffer.speech_started");
      await h.rpc("deleteBoard", { thread: "t1", board: h.C.id });
      await confirmOther();
      await otherOpen(h.A.id, 4);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(1);
      releaseRealtime(held);
      await act(async () => {
        await h.state().refreshMaps();
      });
      await h.relayApp();
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(
        (await h.rpc("boardState", {
          thread: "t1",
          panel: h.state().panel,
        })) as { board: string; generation: number },
      ).toMatchObject({ board: h.A.id, generation: 1 });
      const finalBoards = await boardIds();
      expect(finalBoards).toEqual(expect.not.arrayContaining([h.C.id, h.D.id]));
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "missingEpoch",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const old = await h.waitOutput("missingEpoch", 0);
      expect(JSON.parse(old.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "missingEpoch"),
      ).toHaveLength(1);
      expect(
        h
          .serverMessages()
          .filter(
            (message) =>
              message.type === "command" &&
              message.command?.action === "switch",
          ),
      ).toHaveLength(0);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(h.state().board).toBe(h.A.id);
      expect(h.state().generation).toBe(1);
      expect(await boardIds()).toEqual(finalBoards);
      // A new replica on the confirmed A/1 opening switches successfully.
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "freshEpoch",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      await h.relayApp();
      const next = await h.waitOutput("freshEpoch", 0);
      expect(JSON.parse(next.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().board).toBe(h.B.id);
      expect(h.state().generation).toBe(2);
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  [true, "canvas", false],
  [true, "agents", true],
  [false, "canvas", true],
  [false, "agents", false],
] as const)(
  "W4-18 GPT-Live continuation checks the confirmed opening epoch (parallel=%s, %s, record=%s)",
  async (parallel, mode, record) => {
    const h = await realLiveHarness({
      model: "gpt-live-1.2",
      mode,
      record,
      parallel,
    });
    try {
      await h.relayApp();
      let eventSeq = 0;
      const liveTurn = (
        delegationId: string,
        calls: { callId: string; action: string; boardId: string }[],
      ) => {
        eventSeq++;
        const response = "resp" + eventSeq;
        h.emit("response.event", {
          delegation_id: delegationId,
          event_id: "created" + eventSeq,
          event: { type: "response.created", response: { id: response } },
        });
        for (const [index, call] of calls.entries())
          h.emit("response.event", {
            delegation_id: delegationId,
            event_id: "item" + eventSeq + index,
            event: {
              type: "response.output_item.done",
              item: {
                type: "function_call",
                name: "canvas",
                call_id: call.callId,
                arguments: JSON.stringify({
                  action: call.action,
                  boardId: call.boardId,
                  targets: [],
                  option: "",
                }),
              },
            },
          });
        h.emit("response.event", {
          delegation_id: delegationId,
          event_id: "done" + eventSeq,
          event: {
            type: "response.completed",
            response: { id: response, status: "completed" },
          },
        });
      };
      const delegation = "delegation-w4-18";
      h.emit("input_audio_buffer.speech_started");
      liveTurn(delegation, [
        { callId: "epochSwitch", action: "switch", boardId: h.B.id },
      ]);
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      await h.relayApp();
      const switched = await h.waitOutput("epochSwitch", 0);
      expect(JSON.parse(switched.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().generation).toBe(1);
      // Without an independent transition the same delegation navigates B.
      for (const action of ["fit", "point", "inspect"]) {
        const callId = "nav" + action;
        liveTurn(delegation, [{ callId, action, boardId: h.B.id }]);
        await h.forwardCommand((message) => message.command?.action === action);
        await h.relayApp();
        const output = await h.waitOutput(callId, 0);
        expect(JSON.parse(output.output ?? "")).toMatchObject({ ok: true });
      }
      // Another panel opens C/2, deletes C and manually returns to B/1; the
      // first panel skips all intermediate updates.
      const otherPanel = crypto.randomUUID();
      const confirmOther = async () => {
        const snapshot = (await h.rpc("boardState", {
          thread: "t1",
          panel: otherPanel,
        })) as { lease: number };
        await h.rpc("confirmPanel", {
          thread: "t1",
          panel: otherPanel,
          lease: snapshot.lease,
        });
      };
      const otherOpen = async (board: string, generation: number) => {
        const reservation = (await h.rpc("reserveBoardSwitch", {
          thread: "t1",
          panel: otherPanel,
          generation,
        })) as { ticket: number | null };
        expect(reservation.ticket).not.toBeNull();
        return h.rpc("openBoard", {
          thread: "t1",
          board,
          generation,
          panel: otherPanel,
          ticket: reservation.ticket,
        });
      };
      const channels = ["board:t1", "boards"];
      const held = channels.map((channel) => {
        const listeners = hoisted.realtime.get(channel);
        const saved = [...(listeners ?? [])];
        listeners?.clear();
        return { listeners, saved };
      });
      await confirmOther();
      await otherOpen(h.C.id, 1);
      await h.rpc("deleteBoard", { thread: "t1", board: h.C.id });
      await confirmOther();
      await otherOpen(h.B.id, 2);
      for (const { listeners, saved } of held) {
        if (!listeners) continue;
        listeners.clear();
        for (const listener of saved) listeners.add(listener);
      }
      await act(async () => {
        await h.state().refreshMaps();
      });
      await h.relayApp();
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(
        (await h.rpc("boardState", {
          thread: "t1",
          panel: h.state().panel,
        })) as { board: string; generation: number },
      ).toMatchObject({ board: h.B.id, generation: 1 });
      const commandsBefore = h
        .serverMessages()
        .filter(
          (message) =>
            message.type === "command" &&
            ["fit", "point"].includes(message.command?.action ?? ""),
        ).length;
      for (const action of ["fit", "point"]) {
        const callId = "stale" + action;
        liveTurn(delegation, [{ callId, action, boardId: h.B.id }]);
        const output = await h.waitOutput(callId, 0);
        expect(output.output ?? "").toMatch(/view changed|interrupted/i);
        expect(
          h.outputs().filter((item) => item.call_id === callId),
        ).toHaveLength(1);
      }
      expect(
        h
          .serverMessages()
          .filter(
            (message) =>
              message.type === "command" &&
              ["fit", "point"].includes(message.command?.action ?? ""),
          ),
      ).toHaveLength(commandsBefore);
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().board).toBe(h.B.id);
      expect(h.state().generation).toBe(1);
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-19 a rolled back deletion keeps the applied opening and a successful deletion invalidates it (%s, %s, record=%s)",
  async (model, mode, record) => {
    const sdk = {
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "p1" }),
    };
    const h = await realLiveHarness({ model, mode, record, sdk });
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const boardIds = async () =>
        ((await h.rpc("boards", "t1")) as { id: string }[]).map(
          (board) => board.id,
        );
      const initialBoards = await boardIds();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "rollbackSwitch",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().generation).toBe(1);
      const applied = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(applied.status).toBe("applied");
      // Fail the last DELETE FROM boards inside the deletion transaction.
      const db = h.host.bb.storage.database();
      const boardId = h.B.id.replaceAll("'", "''");
      db.exec(
        `CREATE TRIGGER w4_19_abort BEFORE DELETE ON boards WHEN OLD.id='${boardId}' BEGIN SELECT RAISE(ABORT,'w4-19 abort'); END`,
      );
      await expect(
        h.rpc("deleteBoard", { thread: "t2", board: h.B.id }),
      ).rejects.toThrow(/w4-19|abort/i);
      db.exec("DROP TRIGGER w4_19_abort");
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(
        (await h.rpc("boardState", {
          thread: "t1",
          panel: h.state().panel,
        })) as { board: string; generation: number },
      ).toMatchObject({ board: h.B.id, generation: 1 });
      expect(await boardIds()).toEqual(initialBoards);
      const afterRollback = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string; generation?: number };
      expect(afterRollback).toMatchObject({ status: "applied", generation: 1 });
      // The waiting command completes successfully with the delayed view.
      await h.relayApp();
      const output = await h.waitOutput("rollbackSwitch", 0);
      expect(JSON.parse(output.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
      });
      expect(
        h.outputs().filter((item) => item.call_id === "rollbackSwitch"),
      ).toHaveLength(1);
      expect(h.state().board).toBe(h.B.id);
      expect(h.state().generation).toBe(1);
      // A successful deletion bumps the epoch even when B later returns at the
      // same board and generation through manual choices.
      const otherPanel = crypto.randomUUID();
      const confirmOther = async () => {
        const snapshot = (await h.rpc("boardState", {
          thread: "t1",
          panel: otherPanel,
        })) as { lease: number };
        await h.rpc("confirmPanel", {
          thread: "t1",
          panel: otherPanel,
          lease: snapshot.lease,
        });
      };
      const otherOpen = async (board: string, generation: number) => {
        const reservation = (await h.rpc("reserveBoardSwitch", {
          thread: "t1",
          panel: otherPanel,
          generation,
        })) as { ticket: number | null };
        expect(reservation.ticket).not.toBeNull();
        return h.rpc("openBoard", {
          thread: "t1",
          board,
          generation,
          panel: otherPanel,
          ticket: reservation.ticket,
        });
      };
      const channels = ["board:t1", "boards"];
      const held = channels.map((channel) => {
        const listeners = hoisted.realtime.get(channel);
        const saved = [...(listeners ?? [])];
        listeners?.clear();
        return { listeners, saved };
      });
      await confirmOther();
      await otherOpen(h.C.id, 1);
      await h.rpc("deleteBoard", { thread: "t2", board: h.C.id });
      await confirmOther();
      await otherOpen(h.B.id, 2);
      for (const { listeners, saved } of held) {
        if (!listeners) continue;
        listeners.clear();
        for (const listener of saved) listeners.add(listener);
      }
      await act(async () => {
        await h.state().refreshMaps();
      });
      await h.relayApp();
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(
        (await h.rpc("boardState", {
          thread: "t1",
          panel: h.state().panel,
        })) as { board: string; generation: number },
      ).toMatchObject({ board: h.B.id, generation: 1 });
      const invalidated = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: command.id as string,
        call: h.callId,
        boardId: h.B.id,
      })) as { status: string };
      expect(invalidated.status).toBe("failed");
      expect(await boardIds()).toContain(h.B.id);
      expect(await boardIds()).not.toContain(h.C.id);
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-20 deleting a map from another thread finishes a waiting operation once (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    let releaseOpen = () => {};
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    let openCommitted!: () => void;
    const committed = new Promise<void>((resolve) => {
      openCommitted = resolve;
    });
    const channels = ["board:t1", "boards"];
    let held: Array<{
      listeners: Set<(payload: unknown) => void> | undefined;
      saved: Array<(payload: unknown) => void>;
    }> = [];
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      let intercepted = false;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (
          method === "openBoard" &&
          !intercepted &&
          (input as { guard?: unknown }).guard
        ) {
          intercepted = true;
          const result = await original(method, input);
          openCommitted();
          await openGate;
          return result;
        }
        return original(method, input);
      });
      const before = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "deleteWaiting",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await committed;
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      held = channels.map((channel) => {
        const listeners = hoisted.realtime.get(channel);
        const saved = [...(listeners ?? [])];
        listeners?.clear();
        return { listeners, saved };
      });
      const viewsBefore = h
        .appMessages()
        .filter((message) => message.type === "view").length;
      const resultsBefore = h
        .appMessages()
        .filter((message) => message.type === "result").length;
      // The bound map is deleted from another thread of the same project while
      // the ready view and the Open reply are still withheld.
      await h.rpc("deleteBoard", { thread: "t2", board: h.B.id });
      const out = await h.waitOutput("deleteWaiting", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed|cancel|unavailable/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "deleteWaiting"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(before + 1);
      expect(
        h.appMessages().filter((message) => message.type === "view").length,
      ).toBe(viewsBefore);
      expect(
        h.appMessages().filter((message) => message.type === "result").length,
      ).toBe(resultsBefore);
      expect(await h.rpc("boardFor", "t1")).toBeNull();
      expect(
        ((await h.rpc("boards", "t1")) as { id: string }[]).map(
          (board) => board.id,
        ),
      ).not.toContain(h.B.id);
      // Release the withheld reply and updates, then recover with a new map
      // and a successful following voice command.
      for (const { listeners, saved } of held) {
        if (!listeners) continue;
        listeners.clear();
        for (const listener of saved) listeners.add(listener);
      }
      releaseOpen();
      await act(async () => {
        await h.state().refreshMaps();
      });
      await h.relayApp();
      await h.rpc("openBoard", { thread: "t1", board: h.C.id });
      await act(async () => {
        await h.state().refreshMaps();
      });
      await vi.waitFor(() => expect(h.state().board).toBe(h.C.id));
      await h.relayApp();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "afterDelete",
            args: {
              action: "switch",
              boardId: h.A.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.A.id));
      await h.relayApp();
      const next = await h.waitOutput("afterDelete", 0);
      expect(JSON.parse(next.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.A.id,
      });
      expect(
        h.outputs().filter((item) => item.call_id === "afterDelete"),
      ).toHaveLength(1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      releaseOpen();
      for (const { listeners, saved } of held) {
        if (!listeners) continue;
        listeners.clear();
        for (const listener of saved) listeners.add(listener);
      }
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-21 repeating a reservation leaves the active owner's ticket intact (%s, %s, record=%s)",
  async (model, mode, record) => {
    let holdGet = false;
    let enteredResolve!: () => void;
    let releaseGet!: () => void;
    let gateGet: Promise<void> = Promise.resolve();
    let entered: Promise<void> = Promise.resolve();
    function armGet() {
      entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      gateGet = new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      holdGet = true;
      return entered;
    }
    const sdk = {
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "t1" && holdGet) {
          holdGet = false;
          enteredResolve();
          await gateGet;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
    };
    const h = await realLiveHarness({ model, mode, record, sdk });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      const initialBoards = ((await h.rpc("boards", "t1")) as { id: string }[])
        .length;
      let ownerInput:
        | {
            thread: string;
            panel: string;
            generation?: number;
            guard: { id: string; call: string };
          }
        | undefined;
      const duplicateResults: Array<{ ticket: number | null }> = [];
      const duplicateStatus: Array<{ status: string }> = [];
      const repeatReservation = async (expected: "reserved" | "applied") => {
        expect(ownerInput).toBeDefined();
        expect(ownerInput!.guard).toBeDefined();
        const base = ownerInput!;
        const { generation: omitted, ...rest } = base;
        void omitted;
        const larger = (base.generation ?? 0) + 5;
        for (const payload of [rest, { ...rest, generation: larger }]) {
          const result = (await h.rpc("reserveBoardSwitch", payload)) as {
            ticket: number | null;
          };
          duplicateResults.push(result);
          expect(result.ticket).toBeNull();
          const status = (await h.rpc("boardSwitchStatus", {
            thread: "t1",
            panel: base.panel,
            id: base.guard.id,
            call: base.guard.call,
            boardId: h.B.id,
          })) as { status: string };
          duplicateStatus.push(status);
          expect(status.status).toBe(expected);
        }
        expect(
          h.outputs().filter((item) => item.call_id === "reserveOwner"),
        ).toHaveLength(0);
      };
      let interceptedOwner = false;
      let interceptedOpen = false;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (
          method === "reserveBoardSwitch" &&
          (input as { guard?: unknown }).guard &&
          !ownerInput
        ) {
          ownerInput = input as typeof ownerInput;
          interceptedOwner = true;
          return original(method, input);
        }
        if (
          method === "openBoard" &&
          !interceptedOpen &&
          (input as { guard?: unknown }).guard
        ) {
          interceptedOpen = true;
          // (1) Repeat before the Open handler starts.
          await repeatReservation("reserved");
          const gate = armGet();
          const pending = original(method, input);
          await gate;
          // (2) Repeat while the SDK check holds the handler.
          await repeatReservation("reserved");
          releaseGet();
          const result = await pending;
          // (3) Repeat after the commit, before the command completes.
          await repeatReservation("applied");
          return result;
        }
        return original(method, input);
      });
      const before = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "reserveOwner",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      expect(interceptedOwner).toBe(true);
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      await h.relayApp();
      const out = await h.waitOutput("reserveOwner", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
      });
      expect(
        h.outputs().filter((item) => item.call_id === "reserveOwner"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(before + 1);
      expect(duplicateResults).toHaveLength(6);
      expect(duplicateStatus).toHaveLength(6);
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: h.B.id, generation: 1 });
      expect(((await h.rpc("boards", "t1")) as { id: string }[]).length).toBe(
        initialBoards,
      );
      const applied = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: h.state().panel,
        id: (ownerInput as { guard: { id: string } }).guard.id,
        call: (ownerInput as { guard: { call: string } }).guard.call,
        boardId: h.B.id,
      })) as { status: string };
      expect(applied.status).toBe("applied");
      expect(command.id).toBeTruthy();
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-22 a voice ticket pins its target map and refuses another map (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      const initialBoards = (
        (await h.rpc("boards", "t1")) as { id: string }[]
      ).map((board) => board.id);
      let guardInput:
        | {
            panel: string;
            guard: {
              id: string;
              call: string;
              from: string;
              generation: number;
            };
            ticket?: number;
          }
        | undefined;
      let redirectRejected = false;
      let interceptedOpen = false;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (
          method === "reserveBoardSwitch" &&
          (input as { guard?: unknown }).guard &&
          !guardInput
        ) {
          const result = await original(method, input);
          guardInput = {
            ...(input as {
              panel: string;
              guard: {
                id: string;
                call: string;
                from: string;
                generation: number;
              };
            }),
            ticket: (result as { ticket?: number }).ticket,
          };
          return result;
        }
        if (
          method === "openBoard" &&
          !interceptedOpen &&
          (input as { guard?: unknown }).guard
        ) {
          interceptedOpen = true;
          expect(guardInput?.ticket).toBeGreaterThan(0);
          // The same panel and guard present the owner's ticket for another
          // existing map of the same project.
          await expect(
            original("openBoard", { ...(input as object), board: h.C.id }),
          ).rejects.toThrow(/view changed/i);
          redirectRejected = true;
          expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
          expect(
            await h.rpc("boardState", {
              thread: "t1",
              panel: h.state().panel,
            }),
          ).toMatchObject({ board: h.A.id, generation: 0 });
          expect(
            ((await h.rpc("boards", "t1")) as { id: string }[]).length,
          ).toBe(initialBoards.length);
          const owner = guardInput!;
          const reservedForB = (await h.rpc("boardSwitchStatus", {
            thread: "t1",
            panel: owner.panel,
            id: owner.guard.id,
            call: owner.guard.call,
            boardId: h.B.id,
          })) as { status: string; board?: string; from?: string };
          expect(reservedForB).toMatchObject({
            status: "reserved",
            board: h.B.id,
            from: h.A.id,
          });
          const unknownForC = (await h.rpc("boardSwitchStatus", {
            thread: "t1",
            panel: owner.panel,
            id: owner.guard.id,
            call: owner.guard.call,
            boardId: h.C.id,
          })) as { status: string };
          expect(unknownForC.status).toBe("unknown");
          // The untouched ticket still opens its pinned target.
          return original(method, input);
        }
        return original(method, input);
      });
      const before = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "pinnedTarget",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      expect(redirectRejected).toBe(true);
      await h.relayApp();
      const out = await h.waitOutput("pinnedTarget", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
      });
      expect(
        h.outputs().filter((item) => item.call_id === "pinnedTarget"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(before + 1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: h.B.id, generation: 1 });
      const owner = guardInput!;
      const applied = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel: owner.panel,
        id: owner.guard.id,
        call: owner.guard.call,
        boardId: h.B.id,
      })) as { status: string; board?: string };
      expect(applied).toMatchObject({ status: "applied", board: h.B.id });
      expect(command.id).toBeTruthy();
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", true],
  ["gpt-realtime-2.1", false],
  ["gpt-live-1.2", true],
  ["gpt-live-1.2", false],
] as const)(
  "W4-18 delayed sent fit and point are invalidated by a new opening and work without it (%s, parallel=%s)",
  async (model, parallel) => {
    vi.stubGlobal("ResizeObserver", MeasuredResizeObserver);
    vi.stubGlobal("WebSocket", FakeSocket);
    const prefs = {
      ...defaultPreferences,
      model,
      mode: "canvas" as const,
      snapshots: true,
      parallel,
    };
    hoisted.preferences = prefs;
    const host = createFakePluginHost({
      pluginId: "flux",
      agentSkillIds: ["flux"],
      settings: { openaiApiKey: "test-only-secret" },
      sdk: threadSdk(),
    });
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    host.bb.realtime.publish = (channel: string, payload: unknown) => {
      publish(channel, payload);
      for (const listener of [...(hoisted.realtime.get(channel) ?? [])])
        listener(payload);
    };
    plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    let serverCall: Awaited<ReturnType<typeof openServerCall>> | undefined;
    let view: Awaited<ReturnType<typeof mount>> | undefined;
    const original = hoisted.rpc.call;
    try {
      const A = (await createMap(host.harness, "t1", "A")) as { id: string };
      const C = (await createMap(host.harness, "t1", "C")) as { id: string };
      const D = (await createMap(host.harness, "t1", "D")) as { id: string };
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "api",
              kind: "service",
              title: "API",
              color: "ice",
              x: 0,
              y: 0,
            },
          ],
        },
      });
      await rpc("openBoard", { thread: "t1", board: A.id });
      await rpc("saveVoiceSettings", prefs);
      hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
        rpc(method, input),
      );
      const { default: Panel } = await import("../../src/app/panel");
      view = await mount(createElement(Panel, { threadId: "t1" }));
      await vi.waitFor(() =>
        expect(view!.container.querySelector(".flux-world")).toBeTruthy(),
      );
      const trigger = [...view.container.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label")?.startsWith("Voice mode"),
      );
      expect(trigger).toBeTruthy();
      await act(async () => {
        trigger!.dispatchEvent(new dom.Event("click"));
      });
      await vi.waitFor(() =>
        expect(
          FakeSocket.instances.find((item) =>
            item.url.includes("/http/conversation"),
          ),
        ).toBeDefined(),
      );
      const appSocket = FakeSocket.instances.find((item) =>
        item.url.includes("/http/conversation"),
      )!;
      await vi.waitFor(() => expect(appSocket.onmessage).toBeDefined());
      const search = new URL(appSocket.url).search;
      serverCall = await openServerCall(host.harness, "/conversation" + search);
      await act(async () => {
        appSocket.onmessage?.({
          data: JSON.stringify({ type: "ready", call: serverCall!.call }),
        });
      });
      await vi.waitFor(() =>
        expect(
          appSocket.sent.some((text) => JSON.parse(text).type === "view"),
        ).toBe(true),
      );
      let appCursor = 0;
      async function relayApp() {
        const next = appSocket.sent.slice(appCursor);
        appCursor = appSocket.sent.length;
        for (const text of next) {
          const message = JSON.parse(text) as { type?: string };
          if (
            message.type === "view" ||
            message.type === "result" ||
            message.type === "activity"
          )
            await serverCall!.session.receive(text);
        }
      }
      const live = model === "gpt-live-1.2";
      const sendProvider = (event: object) => {
        serverCall!.upstream.onmessage?.({ data: JSON.stringify(event) });
      };
      let seq = 0;
      const providerTurn = (
        callItemId: string,
        action: "point" | "fit",
        targets: string[],
      ) => {
        seq++;
        const response = "panelResp" + seq;
        const delegation = "panelDelegation" + seq;
        sendProvider({ type: "input_audio_buffer.speech_started" });
        if (live) {
          sendProvider({
            type: "session.delegation.created",
            delegation: { id: delegation },
          });
          const event = (type: string, fields: object) =>
            sendProvider({
              type: "response.event",
              delegation_id: delegation,
              event_id: delegation + "-" + type + "-" + seq,
              event: { type, ...fields },
            });
          event("response.created", { response: { id: response } });
          event("response.output_item.done", {
            item: {
              type: "function_call",
              name: "canvas",
              call_id: callItemId,
              arguments: JSON.stringify({
                action,
                boardId: A.id,
                targets,
                option: "",
              }),
            },
          });
          event("response.completed", {
            response: { id: response, status: "completed" },
          });
        } else {
          sendProvider({
            type: "response.created",
            response: { id: response },
          });
          sendProvider({
            type: "response.output_item.done",
            response_id: response,
            item: {
              type: "function_call",
              name: "canvas",
              call_id: callItemId,
              arguments: JSON.stringify({
                action,
                boardId: A.id,
                targets,
                option: "",
              }),
            },
          });
          sendProvider({
            type: "response.done",
            response: { id: response, status: "completed" },
          });
        }
      };
      const consumedCommands = new Set<string>();
      const waitCommand = async (action: "point" | "fit") => {
        let found:
          | {
              type?: string;
              id?: string;
              boardId?: string;
              fromBoard?: string;
              fromOpening?: number;
              command?: { action?: string };
            }
          | undefined;
        await vi.waitFor(() => {
          found = serverCall!.session.sent
            .map((text) => JSON.parse(String(text)) as typeof found)
            .find(
              (message) =>
                message?.type === "command" &&
                typeof message.id === "string" &&
                !consumedCommands.has(message.id) &&
                message.command?.action === action &&
                message.boardId === A.id,
            );
          expect(found).toBeDefined();
        });
        consumedCommands.add(found!.id!);
        return found!;
      };
      const deliver = async (command: object) => {
        await act(async () => {
          appSocket.onmessage?.({ data: JSON.stringify(command) });
        });
      };
      const waitResult = async (id: string, ok: boolean) => {
        let message: { type?: string; id?: string; text?: string } | undefined;
        await vi.waitFor(() => {
          message = appSocket.sent
            .map((text) => JSON.parse(text) as typeof message)
            .find((item) => item?.type === "result" && item.id === id);
          expect(message).toBeDefined();
        });
        expect(JSON.parse(message!.text ?? "")).toMatchObject({ ok });
        return JSON.parse(message!.text ?? "") as {
          ok: boolean;
          error?: string;
        };
      };
      const camera = () => {
        const world = view!.container.querySelector(".flux-world");
        const layer = world?.childNodes.find(
          (node) => (node as { nodeType?: number }).nodeType === 1,
        ) as import("../dom").DomElement | undefined;
        return layer?.getAttribute("transform") ?? null;
      };
      const otherPanel = crypto.randomUUID();
      const confirmOther = async () => {
        const snapshot = (await rpc("boardState", {
          thread: "t1",
          panel: otherPanel,
        })) as { lease: number };
        await rpc("confirmPanel", {
          thread: "t1",
          panel: otherPanel,
          lease: snapshot.lease,
        });
      };
      const otherOpen = async (board: string, generation: number) => {
        const reservation = (await rpc("reserveBoardSwitch", {
          thread: "t1",
          panel: otherPanel,
          generation,
        })) as { ticket: number | null };
        expect(reservation.ticket).not.toBeNull();
        return rpc("openBoard", {
          thread: "t1",
          board,
          generation,
          panel: otherPanel,
          ticket: reservation.ticket,
        });
      };
      let otherAttempt = 0;
      const transition = async (generation: number, replacing: string) => {
        const first = ++otherAttempt;
        const second = ++otherAttempt;
        const held = ["board:t1", "boards"].map((channel) => {
          const listeners = hoisted.realtime.get(channel);
          const saved = [...(listeners ?? [])];
          listeners?.clear();
          return { listeners, saved };
        });
        await confirmOther();
        await otherOpen(replacing, first);
        await rpc("deleteBoard", { thread: "t1", board: replacing });
        await confirmOther();
        await otherOpen(A.id, second);
        for (const { listeners, saved } of held) {
          if (!listeners) continue;
          listeners.clear();
          for (const listener of saved) listeners.add(listener);
        }
        host.bb.realtime.publish("board:t1", null);
        await vi.waitFor(() =>
          expect(
            appSocket.sent
              .map(
                (text) => JSON.parse(text) as { type?: string; text?: string },
              )
              .some((message) => {
                if (message.type !== "view" || !message.text) return false;
                const context = JSON.parse(message.text) as {
                  boardId?: string;
                  opening?: number;
                };
                return (
                  context.boardId === A.id && context.opening === generation
                );
              }),
          ).toBe(true),
        );
        await relayApp();
        await vi.waitFor(() => expect(camera()).toBeTruthy(), {
          timeout: 3000,
        });
      };
      await relayApp();
      // (1) A point command is already sent but withheld from the panel.
      providerTurn("oldPoint", "point", ["api"]);
      const oldPoint = await waitCommand("point");
      expect(oldPoint.fromOpening).toBe(0);
      await transition(1, C.id);
      const beforeStalePoint = camera();
      await deliver(oldPoint);
      const stalePoint = await waitResult(oldPoint.id!, false);
      expect(stalePoint.error).toMatch(/view changed|stale/i);
      await relayApp();
      expect(view.container.querySelector('[data-action="point"]')).toBeNull();
      expect(camera()).toBe(beforeStalePoint);
      // (2) Without a transition the same point command applies.
      providerTurn("freshPoint", "point", ["api"]);
      const freshPoint = await waitCommand("point");
      expect(freshPoint.fromOpening).toBe(1);
      await deliver(freshPoint);
      await waitResult(freshPoint.id!, true);
      await relayApp();
      await vi.waitFor(() =>
        expect(
          view!.container.querySelector('[data-action="point"]'),
        ).toBeTruthy(),
      );
      // (3) A sent fit command is withheld while another opening replaces A/1.
      providerTurn("oldFit", "fit", []);
      const oldFit = await waitCommand("fit");
      expect(oldFit.fromOpening).toBe(1);
      await transition(2, D.id);
      const beforeStaleFit = camera();
      expect(beforeStaleFit).toBeTruthy();
      await deliver(oldFit);
      const staleFit = await waitResult(oldFit.id!, false);
      expect(staleFit.error).toMatch(/view changed|stale/i);
      await relayApp();
      expect(camera()).toBe(beforeStaleFit);
      // (4) A fresh fit applies to the latest opening.
      providerTurn("freshFit", "fit", []);
      const freshFit = await waitCommand("fit");
      expect(freshFit.fromOpening).toBe(2);
      const zoomIn = view.container.querySelector('[aria-label="Zoom in"]');
      if (zoomIn)
        await act(async () => {
          zoomIn.dispatchEvent(new dom.Event("click"));
        });
      const beforeFreshFit = camera();
      await deliver(freshFit);
      await waitResult(freshFit.id!, true);
      if (beforeFreshFit !== undefined)
        expect(camera()).not.toBe(beforeFreshFit);
      await relayApp();
    } finally {
      try {
        await view?.cleanup();
      } finally {
        if (serverCall) await serverCall.close();
        hoisted.rpc.call = original;
        await host.harness.lifecycle.dispose();
      }
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-01 speech before the first view keeps an unconfirmed snapshot and a new utterance works (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      const live = model === "gpt-live-1.2";
      // The first app view is withheld from the server conversation.
      h.emit("input_audio_buffer.speech_started");
      const otherPanel = crypto.randomUUID();
      const snapshot = (await h.rpc("boardState", {
        thread: "t1",
        panel: otherPanel,
      })) as { lease: number };
      await h.rpc("confirmPanel", {
        thread: "t1",
        panel: otherPanel,
        lease: snapshot.lease,
      });
      const reservation = (await h.rpc("reserveBoardSwitch", {
        thread: "t1",
        panel: otherPanel,
        generation: 1,
      })) as { ticket: number | null };
      expect(reservation.ticket).not.toBeNull();
      await h.rpc("openBoard", {
        thread: "t1",
        board: h.C.id,
        generation: 1,
        panel: otherPanel,
        ticket: reservation.ticket,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      // The delayed first view now arrives as C, but the earlier speech
      // snapshot stays unconfirmed and is not filled from this view.
      await act(async () => {
        await h.state().refreshMaps();
      });
      await vi.waitFor(() => expect(h.state().board).toBe(h.C.id));
      await h.relayApp();
      if (live)
        h.emit("session.delegation.created", {
          delegation: { id: "noFirstView" },
        });
      const switchTool = {
        action: "switch",
        boardId: h.B.id,
        targets: [],
        option: "",
      };
      if (live) {
        h.emit("response.event", {
          delegation_id: "noFirstView",
          event_id: "noFirstViewCreated",
          event: {
            type: "response.created",
            response: { id: "noFirstViewResponse" },
          },
        });
        h.emit("response.event", {
          delegation_id: "noFirstView",
          event_id: "noFirstViewItem",
          event: {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              name: "canvas",
              call_id: "speechBeforeView",
              arguments: JSON.stringify(switchTool),
            },
          },
        });
        h.emit("response.event", {
          delegation_id: "noFirstView",
          event_id: "noFirstViewDone",
          event: {
            type: "response.completed",
            response: { id: "noFirstViewResponse", status: "completed" },
          },
        });
      } else {
        h.emitTool(
          [{ name: "canvas", callId: "speechBeforeView", args: switchTool }],
          false,
        );
      }
      const refused = await h.waitOutput("speechBeforeView", 0);
      expect(refused.output ?? "").toMatch(/view changed|cancel/i);
      if ((refused.output ?? "").startsWith("{"))
        expect(JSON.parse(refused.output ?? "")).toMatchObject({
          ok: false,
          error: expect.stringMatching(/view changed/i),
        });
      expect(
        h
          .serverMessages()
          .filter(
            (message) =>
              message.type === "command" &&
              message.command?.action === "switch",
          ),
      ).toHaveLength(0);
      expect(await h.rpc("boardFor", "t1")).toBe(h.C.id);
      // A new utterance on the confirmed C view can switch.
      h.emit("input_audio_buffer.speech_started");
      if (live)
        h.emit("session.delegation.created", {
          delegation: { id: "freshView" },
        });
      if (live) {
        h.emit("response.event", {
          delegation_id: "freshView",
          event_id: "freshViewCreated",
          event: {
            type: "response.created",
            response: { id: "freshViewResponse" },
          },
        });
        h.emit("response.event", {
          delegation_id: "freshView",
          event_id: "freshViewItem",
          event: {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              name: "canvas",
              call_id: "afterFirstView",
              arguments: JSON.stringify(switchTool),
            },
          },
        });
        h.emit("response.event", {
          delegation_id: "freshView",
          event_id: "freshViewDone",
          event: {
            type: "response.completed",
            response: { id: "freshViewResponse", status: "completed" },
          },
        });
      } else {
        h.emitTool(
          [{ name: "canvas", callId: "afterFirstView", args: switchTool }],
          false,
        );
      }
      await h.forwardCommand((message) => message.command?.action === "switch");
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      await h.relayApp();
      const out = await h.waitOutput("afterFirstView", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-18 only switchBegin registers a voice operation and reserve/open never fill an unknown ID (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const A = h.A.id;
      const B = h.B.id;
      const panel = h.state().panel;
      const guard = {
        id: "unregistered-voice",
        from: A,
        generation: 0,
        call: h.callId,
      };
      const reservation = (await h.rpc("reserveBoardSwitch", {
        thread: "t1",
        panel,
        generation: 1,
        guard,
      })) as { ticket: number | null };
      expect(reservation.ticket).toBeNull();
      const status = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel,
        id: guard.id,
        call: guard.call,
        boardId: B,
      })) as { status: string };
      expect(status.status).toBe("unknown");
      await expect(
        h.rpc("openBoard", {
          thread: "t1",
          board: B,
          generation: 1,
          panel,
          guard,
        }),
      ).rejects.toThrow(/view changed/i);
      expect(await h.rpc("boardFor", "t1")).toBe(A);
      expect(await h.rpc("boardState", { thread: "t1", panel })).toMatchObject({
        board: A,
        generation: 0,
      });
      const unknownAgain = (await h.rpc("boardSwitchStatus", {
        thread: "t1",
        panel,
        id: guard.id,
        call: guard.call,
        boardId: B,
      })) as { status: string };
      expect(unknownAgain.status).toBe("unknown");
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-23 cleanup failure after deletion still finishes the waiting operation once (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    let releaseOpen = () => {};
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    let openCommitted!: () => void;
    const committed = new Promise<void>((resolve) => {
      openCommitted = resolve;
    });
    let held: Array<{
      listeners: Set<(payload: unknown) => void> | undefined;
      saved: Array<(payload: unknown) => void>;
    }> = [];
    const channels = ["board:t1", "boards"];
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      const responseCreates = () =>
        h.provider.sent.filter(
          (text) => JSON.parse(text).type === "response.create",
        ).length;
      let intercepted = false;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (
          method === "openBoard" &&
          !intercepted &&
          (input as { guard?: unknown }).guard
        ) {
          intercepted = true;
          const result = await original(method, input);
          openCommitted();
          await openGate;
          return result;
        }
        return original(method, input);
      });
      const before = responseCreates();
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "cleanupWaiting",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await h.forwardCommand((message) => message.command?.action === "switch");
      await committed;
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      held = channels.map((channel) => {
        const listeners = hoisted.realtime.get(channel);
        const saved = [...(listeners ?? [])];
        listeners?.clear();
        return { listeners, saved };
      });
      const viewsBefore = h
        .appMessages()
        .filter((message) => message.type === "view").length;
      const db = h.host.bb.storage.database();
      const boardId = h.B.id.replaceAll("'", "''");
      db.exec(
        `CREATE TRIGGER w4_23_cleanup BEFORE UPDATE OF cleaned ON board_tombstones WHEN OLD.board='${boardId}' BEGIN SELECT RAISE(ABORT,'w4-23 cleanup'); END`,
      );
      try {
        await expect(
          h.rpc("deleteBoard", { thread: "t2", board: h.B.id }),
        ).rejects.toThrow(/w4-23|cleanup/i);
      } finally {
        db.exec("DROP TRIGGER w4_23_cleanup");
      }
      expect(await h.rpc("boardFor", "t1")).toBeNull();
      expect(
        ((await h.rpc("boards", "t1")) as { id: string }[]).map(
          (board) => board.id,
        ),
      ).not.toContain(h.B.id);
      expect(
        db
          .prepare("SELECT cleaned FROM board_tombstones WHERE board=?")
          .get(h.B.id),
      ).toEqual({ cleaned: 0 });
      const out = await h.waitOutput("cleanupWaiting", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed|cancel|unavailable/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "cleanupWaiting"),
      ).toHaveLength(1);
      expect(responseCreates()).toBe(before + 1);
      expect(
        h.appMessages().filter((message) => message.type === "view").length,
      ).toBe(viewsBefore);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      releaseOpen();
      for (const { listeners, saved } of held) {
        if (!listeners) continue;
        listeners.clear();
        for (const listener of saved) listeners.add(listener);
      }
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-01 a delayed source replica keeps its own view generation and the new replica works (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    const original = hoisted.rpc.call;
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      let blockReads = true;
      hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
        if (
          blockReads &&
          (method === "boardState" || method === "confirmPanel")
        )
          throw Error("binding update lost");
        return original(method, input);
      });
      const mover = crypto.randomUUID();
      async function confirmServer(panel: string) {
        const state = (await h.rpc("boardState", {
          thread: "t1",
          panel,
        })) as { lease: number };
        await h.rpc("confirmPanel", {
          thread: "t1",
          panel,
          lease: state.lease,
        });
      }
      await confirmServer(mover);
      // The server already applied the manual A -> C/1 transition.
      const toC = (await h.rpc("reserveBoardSwitch", {
        thread: "t1",
        panel: mover,
        generation: 1,
      })) as { ticket: number };
      await h.rpc("openBoard", {
        thread: "t1",
        board: h.C.id,
        generation: 1,
        panel: mover,
        ticket: toC.ticket,
      });
      await confirmServer(h.state().panel);
      // The panel still shows A/0 and delivers a late view or empty invalidate.
      if (mode === "canvas") {
        h.call().canvas!.bind({
          key: "late-a0",
          context: { boardId: h.A.id, generation: 0, selected: null },
          details: () => ({}),
          run: () => ({}),
          cancelCamera: vi.fn(),
          pause: vi.fn(),
          progress: vi.fn(),
        });
      } else {
        h.call().canvas!.invalidate();
      }
      await h.relayApp();
      h.emit("input_audio_buffer.speech_started");
      if (live)
        h.emit("session.delegation.created", {
          delegation: { id: "oldReplica" },
        });
      // Manual return to A/2 while the utterance keeps A/0.
      const toA = (await h.rpc("reserveBoardSwitch", {
        thread: "t1",
        panel: mover,
        generation: 2,
      })) as { ticket: number };
      const openedA = (await h.rpc("openBoard", {
        thread: "t1",
        board: h.A.id,
        generation: 2,
        panel: mover,
        ticket: toA.ticket,
      })) as { generation: number };
      expect(openedA.generation).toBe(2);
      await confirmServer(h.state().panel);
      h.call().canvas!.bind({
        key: "actual-a2",
        context: { boardId: h.A.id, generation: 2, selected: null },
        details: () => ({}),
        run: () => ({}),
        cancelCamera: vi.fn(),
        pause: vi.fn(),
        progress: vi.fn(),
      });
      await h.relayApp();
      const switchCommands = () =>
        h
          .serverMessages()
          .filter(
            (message) =>
              message.type === "command" &&
              message.command?.action === "switch",
          );
      const toolArgs = {
        action: "switch",
        boardId: h.B.id,
        targets: [],
        option: "",
      };
      if (live) {
        h.emit("response.event", {
          delegation_id: "oldReplica",
          event_id: "oldReplicaCreated",
          event: {
            type: "response.created",
            response: { id: "oldReplicaResponse" },
          },
        });
        h.emit("response.event", {
          delegation_id: "oldReplica",
          event_id: "oldReplicaItem",
          event: {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              name: "canvas",
              call_id: "oldSwitchB",
              arguments: JSON.stringify(toolArgs),
            },
          },
        });
        h.emit("response.event", {
          delegation_id: "oldReplica",
          event_id: "oldReplicaDone",
          event: {
            type: "response.completed",
            response: { id: "oldReplicaResponse", status: "completed" },
          },
        });
      } else {
        h.emitTool(
          [{ name: "canvas", callId: "oldSwitchB", args: toolArgs }],
          false,
        );
      }
      const refused = await h.waitOutput("oldSwitchB", 0);
      expect(JSON.parse(refused.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed/i),
      });
      expect(switchCommands()).toHaveLength(0);
      expect(await h.rpc("boardFor", "t1")).toBe(h.A.id);
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: h.A.id, generation: 2 });
      blockReads = false;
      await act(async () => {
        await h.state().refreshMaps();
      });
      await vi.waitFor(() => expect(h.state().board).toBe(h.A.id));
      expect(h.state().generation).toBe(2);
      await h.relayApp();
      h.emit("input_audio_buffer.speech_started");
      if (live)
        h.emit("session.delegation.created", {
          delegation: { id: "newReplica" },
        });
      if (live) {
        h.emit("response.event", {
          delegation_id: "newReplica",
          event_id: "newReplicaCreated",
          event: {
            type: "response.created",
            response: { id: "newReplicaResponse" },
          },
        });
        h.emit("response.event", {
          delegation_id: "newReplica",
          event_id: "newReplicaItem",
          event: {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              name: "canvas",
              call_id: "newSwitchB",
              arguments: JSON.stringify(toolArgs),
            },
          },
        });
        h.emit("response.event", {
          delegation_id: "newReplica",
          event_id: "newReplicaDone",
          event: {
            type: "response.completed",
            response: { id: "newReplicaResponse", status: "completed" },
          },
        });
      } else {
        h.emitTool(
          [{ name: "canvas", callId: "newSwitchB", args: toolArgs }],
          false,
        );
      }
      const command = await h.forwardCommand(
        (message) => message.command?.action === "switch",
      );
      expect(command).toMatchObject({ fromGeneration: 2 });
      await vi.waitFor(() => expect(h.state().board).toBe(h.B.id));
      await h.relayApp();
      const allowed = await h.waitOutput("newSwitchB", 0);
      expect(JSON.parse(allowed.output ?? "")).toMatchObject({
        ok: true,
        boardId: h.B.id,
      });
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(h.state().generation).toBe(3);
      hoisted.rpc.call = original;
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      hoisted.rpc.call = original;
      await h.host.harness.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas", false],
  ["gpt-realtime-2.1", "agents", true],
  ["gpt-live-1.2", "canvas", true],
  ["gpt-live-1.2", "agents", false],
] as const)(
  "W4-06 an independent selection of the same target map ends the voice wait once (%s, %s, record=%s)",
  async (model, mode, record) => {
    const h = await realLiveHarness({ model, mode, record });
    try {
      await h.relayApp();
      const live = model === "gpt-live-1.2";
      h.emit("input_audio_buffer.speech_started");
      h.emitTool(
        [
          {
            name: "canvas",
            callId: "independentSameMap",
            args: {
              action: "switch",
              boardId: h.B.id,
              targets: [],
              option: "",
            },
          },
        ],
        live,
      );
      await vi.waitFor(() =>
        expect(
          h
            .serverMessages()
            .filter(
              (message) =>
                message.type === "command" &&
                message.command?.action === "switch",
            ),
        ).toHaveLength(1),
      );
      // Another panel independently selects the same target map first.
      const other = crypto.randomUUID();
      const state = (await h.rpc("boardState", {
        thread: "t1",
        panel: other,
      })) as { lease: number };
      await h.rpc("confirmPanel", {
        thread: "t1",
        panel: other,
        lease: state.lease,
      });
      const manual = (await h.rpc("reserveBoardSwitch", {
        thread: "t1",
        panel: other,
        generation: 1,
      })) as { ticket: number };
      await h.rpc("openBoard", {
        thread: "t1",
        board: h.B.id,
        generation: 1,
        panel: other,
        ticket: manual.ticket,
      });
      const out = await h.waitOutput("independentSameMap", 0);
      expect(JSON.parse(out.output ?? "")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed|superseded|unavailable/i),
      });
      expect(
        h.outputs().filter((item) => item.call_id === "independentSameMap"),
      ).toHaveLength(1);
      expect(await h.rpc("boardFor", "t1")).toBe(h.B.id);
      expect(
        await h.rpc("boardState", { thread: "t1", panel: h.state().panel }),
      ).toMatchObject({ board: h.B.id, generation: 1 });
      if (record) {
        await act(async () => {
          await h.trace().stopOwn();
        });
      }
      await act(async () => {
        h.call().stop();
      });
      await h.serverClient.close();
      await h.view.cleanup();
    } finally {
      await h.host.harness.lifecycle.dispose();
    }
  },
);
