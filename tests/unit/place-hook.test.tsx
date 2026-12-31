import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { act, createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { useCamera } from "../../src/app/canvas/use-camera";
import { useBoardPlace } from "../../src/app/canvas/use-place";
import plugin from "../../src/server";
import { board } from "../../src/server/history";
import type { Routes } from "../../src/shared/layout/routing";
import { placeState } from "../../src/shared/place";
import type { Scene } from "../../src/shared/scene";
import type { Item } from "../../src/shared/scene";
import { installDom } from "../dom";
import { createMap, threadSdk } from "../maps";

const dom = installDom();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

function setup() {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "p1" }),
      list: async (args: { threadIds?: string[] } = {}) =>
        (args.threadIds ?? []).map((id) =>
          makeThreadResponse({ id, projectId: "p1" }),
        ),
    }),
  });
  plugin(host.bb);
  return {
    host,
    rpc: (method: string, input: unknown) =>
      host.harness.behavior.callRpc(method, input),
  };
}

test("removing an open level rolls back one panel locally without overwriting another place", async () => {
  const { host, rpc } = setup();
  try {
    const A = await createMap(host.harness, "t1", "A");
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "X",
            kind: "service",
            title: "X",
            color: "ice",
            x: 0,
            y: 0,
          },
          {
            id: "childX",
            kind: "service",
            title: "Child X",
            color: "ice",
            x: 0,
            y: 0,
            parent: "X",
          },
          {
            id: "Y",
            kind: "service",
            title: "Y",
            color: "mint",
            x: 300,
            y: 0,
          },
          {
            id: "childY",
            kind: "service",
            title: "Child Y",
            color: "mint",
            x: 0,
            y: 0,
            parent: "Y",
          },
        ],
      },
    });
    await rpc("savePlace", {
      thread: "t1",
      board: A.id,
      place: { path: ["X"], view: { x: 0, y: 0, k: 1 }, at: 100 },
    });
    const rpcClient = { call: rpc } as never;
    const errors: string[] = [];
    const report = (error: unknown) => {
      errors.push(String(error));
    };
    let first: ReturnType<typeof useBoardPlace> | undefined;
    let updateScene: ((scene: Scene) => void) | undefined;
    function Panel() {
      const [scene, setScene] = useState<Scene>();
      updateScene = setScene;
      useEffect(() => {
        void rpc("read", { thread: "t1", board: A.id }).then((value) =>
          setScene(board.parse(value)),
        );
      }, []);
      first = useBoardPlace({
        thread: "t1",
        board: A.id,
        scene,
        rpc: rpcClient,
        report,
      });
      return null;
    }
    const firstView = await mount(createElement(Panel));
    await vi.waitFor(() => {
      expect(first?.ready).toBe(true);
      expect(first?.level.id).toBe("X");
    });
    // Another panel moves to Y after P1 opened X.
    await rpc("savePlace", {
      thread: "t1",
      board: A.id,
      place: { path: ["Y"], view: { x: 7, y: 8, k: 1.5 }, at: 200 },
    });
    // An agent deletes X and its child.
    const next = board.parse(
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: { rev: 1, drop: ["X"] },
      }),
    );
    await act(async () => {
      updateScene?.(next);
    });
    await vi.waitFor(() => expect(first?.level.id).toBeUndefined());
    expect(errors.some((e) => /removed/.test(e))).toBe(true);
    // The automatic rollback did not write a newer local place.
    expect(
      placeState.parse(await rpc("place", { thread: "t1", board: A.id })),
    ).toMatchObject({
      path: ["Y"],
      view: { x: 7, y: 8, k: 1.5 },
      at: 200,
    });
    let third: ReturnType<typeof useBoardPlace> | undefined;
    const ignore = () => {};
    function Third() {
      third = useBoardPlace({
        thread: "t1",
        board: A.id,
        scene: next,
        rpc: rpcClient,
        report: ignore,
      });
      return null;
    }
    const thirdView = await mount(createElement(Third));
    await vi.waitFor(() => {
      expect(third?.ready).toBe(true);
      expect(third?.level.id).toBe("Y");
    });
    expect(third?.level.place).toEqual({ x: 7, y: 8, k: 1.5 });
    await thirdView.cleanup();
    await firstView.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a delayed P1 animation does not overwrite P2 place saved after its action", async () => {
  const { host, rpc } = setup();
  try {
    const A = await createMap(host.harness, "t1", "A");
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
            x: 100,
            y: 100,
          },
        ],
      },
    });
    const current = board.parse(
      await rpc("read", { thread: "t1", board: A.id }),
    );
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const node: Item = {
      id: "api",
      kind: "service",
      title: "API",
      color: "ice",
      x: 100,
      y: 100,
    };
    const rpcClient = { call: rpc } as never;
    const report = () => {};
    const cameras: Record<"A" | "B", ReturnType<typeof useCamera> | undefined> =
      { A: undefined, B: undefined };
    let ready = 0;
    function Panel({ which }: { which: "A" | "B" }) {
      const place = useBoardPlace({
        thread: "t1",
        board: A.id,
        scene: current,
        rpc: rpcClient,
        report,
      });
      const camera = useCamera({
        svg: { current: null } as never,
        level: place.level,
        navigate: vi.fn(),
        onPlace: (view) => place.recordPlace(place.levelRef.current, view),
        fitRequest: 0,
        visible: [node],
        counts: new Map([["api", 1]]),
        routes: new Map() as Routes,
        roomForNotes: false,
      });
      cameras[which] = camera;
      if (place.ready) ready++;
      return null;
    }
    const view = await mount(
      createElement(
        "div",
        null,
        createElement(Panel, { which: "A" }),
        createElement(Panel, { which: "B" }),
      ),
    );
    await vi.waitFor(() => expect(ready).toBeGreaterThanOrEqual(2));
    await act(async () => {
      cameras.A!.frame([node], true);
    });
    await vi.waitFor(async () => {
      expect(
        placeState.parse(await rpc("place", { thread: "t1", board: A.id })),
      ).toMatchObject({ at: 1000 });
    });
    expect(frames.size).toBe(1);
    clock.mockReturnValue(2000);
    await act(async () => {
      cameras.B!.fitAll();
    });
    await vi.waitFor(async () => {
      expect(
        placeState.parse(await rpc("place", { thread: "t1", board: A.id })),
      ).toMatchObject({ at: 2000, view: null });
    });
    let guard = 0;
    while (frames.size && guard++ < 100) {
      const pending = [...frames.entries()];
      frames.clear();
      await act(async () => {
        for (const [, callback] of pending) callback(performance.now() + 1000);
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      placeState.parse(await rpc("place", { thread: "t1", board: A.id })),
    ).toMatchObject({ at: 2000, view: null });
    await view.cleanup();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
