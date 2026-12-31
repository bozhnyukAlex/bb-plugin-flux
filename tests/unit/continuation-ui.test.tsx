import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { act, createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { empty, type Scene } from "../../src/shared/scene";
import { workspace } from "../../src/shared/work";
import { installDom } from "../dom";
import { createMap, threadSdk } from "../maps";

const hoisted = vi.hoisted(() => ({
  rpc: { call: vi.fn() },
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => hoisted.rpc,
  useRealtime: () => {},
  useRealtimeConnectionState: () => "connected",
  useBbNavigate: () => ({ toThread: vi.fn() }),
}));

const dom = installDom();
const { useWork } = await import("../../src/app/work");

afterEach(() => {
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
    container: container as unknown as import("../dom").DomElement,
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

test("workspace UI exposes history selective undo, material versions and task actors through real RPC", async () => {
  const workers: ReturnType<typeof makeThreadResponse>[] = [];
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "p1" }),
      list: async (
        args: { threadIds?: string[]; parentThreadId?: string } = {},
      ) => {
        if (args.threadIds)
          return args.threadIds.map((id) =>
            makeThreadResponse({ id, projectId: "p1" }),
          );
        if (args.parentThreadId)
          return workers.filter(
            (w) => w.parentThreadId === args.parentThreadId,
          );
        return [makeThreadResponse({ id: "t1", projectId: "p1" })];
      },
      spawn: async (args: { parentThreadId?: string }) => {
        const thread = makeThreadResponse({
          id: "worker" + workers.length,
          projectId: "p1",
          parentThreadId: args.parentThreadId,
          originPluginId: "flux",
        });
        workers.push(thread);
        return thread;
      },
      getPluginMetadata: async () => ({}),
      send: async () => ({
        ok: true,
        delivery: "sent" as const,
        messageSequence: 1,
      }),
      stop: async () => ({ ok: true }),
    }),
  });
  plugin(host.bb);
  let rpc = host.harness.behavior.callRpc;
  hoisted.rpc.call = vi.fn((method: string, input: unknown) =>
    rpc(method, input),
  );
  try {
    const A = await createMap(host.harness, "t1", "Authorization");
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
            x: 400,
            y: 120,
          },
        ],
      },
    });
    await rpc("patch", {
      thread: "t1",
      board: A.id,
      edit: { rev: 1, move: [{ id: "api", x: 450, y: 120 }] },
    });
    const first = (await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Auth v1",
        body: "v1 body",
        source: "synthetic",
        targets: ["api"],
      },
    })) as { id: string };
    await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "Auth v2",
        body: "v2 body",
        source: "synthetic",
        targets: ["api"],
        previous: first.id,
      },
    });
    const completeRun = (await rpc("tasks", {
      thread: "t1",
      board: A.id,
      request: "complete-ui",
      command: { action: "start", prompt: "Complete", targets: ["api"] },
    })) as { run: string };
    await vi.waitFor(async () => {
      const w = workspace.parse(
        await rpc("workspace", { thread: "t1", board: A.id }),
      );
      expect(w.tasks.some((t) => t.run === completeRun.run && t.bound)).toBe(
        true,
      );
    });
    const worker0 = workers[0].id;
    const publishedResult = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "flux_publish",
          {
            run: completeRun.run,
            boardId: A.id,
            final: true,
            entry: {
              title: "Task result",
              body: "done",
              source: "synthetic",
              targets: ["api"],
            },
          },
          { threadId: worker0, projectId: "p1" },
        ),
      ),
    ) as { id: string };
    const userRevision = (await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "User note",
        body: "user edited result",
        source: "local",
        targets: ["api"],
        previous: publishedResult.id,
      },
    })) as { id: string };
    const interruptedRun = (await rpc("tasks", {
      thread: "t1",
      board: A.id,
      request: "interrupt-ui",
      command: { action: "start", prompt: "Interrupted", targets: ["api"] },
    })) as { run: string };
    await vi.waitFor(async () => {
      const w = workspace.parse(
        await rpc("workspace", { thread: "t1", board: A.id }),
      );
      expect(w.tasks.some((t) => t.run === interruptedRun.run && t.bound)).toBe(
        true,
      );
    });
    const worker1 = workers[1].id;
    await host.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: worker1, projectId: "p1" }),
    });

    let current: ReturnType<typeof useWork> | undefined;
    function App() {
      const [rev, setRev] = useState(0);
      const [scene, setScene] = useState<Scene>(empty);
      useEffect(() => {
        void rpc("read", { thread: "t1", board: A.id }).then((next) => {
          const state = board.parse(next);
          setScene(state);
          setRev(state.rev);
        });
      }, []);
      const work = useWork({
        thread: "t1",
        board: A.id,
        rev,
        scene,
        send: async () => undefined,
        revert: async (target) => {
          const state = board.parse(
            await rpc("read", { thread: "t1", board: A.id }),
          );
          const next = board.parse(
            await rpc("history", {
              thread: "t1",
              board: A.id,
              edit: { rev: state.rev, direction: "undo", target },
            }),
          );
          setScene(next);
          setRev(next.rev);
        },
        visible: true,
        workspaceShown: true,
        channel: undefined,
        focus: undefined,
        nodes: ["api"],
        select: () => {},
        ink: {} as never,
      });
      current = work;
      return createElement("div", null, work.trigger, work.tray);
    }
    const view = await mount(createElement(App));
    const button = (text: string, starts = false) =>
      view.container
        .querySelectorAll("button")
        .find((b) =>
          starts
            ? (b.textContent ?? "").trim().startsWith(text)
            : (b.textContent ?? "").trim() === text,
        );
    await act(async () => {
      view.container
        .querySelector(".flux-activity")!
        .dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(view.container.querySelector(".flux-work")).toBeTruthy(),
    );
    await vi.waitFor(() => {
      const text = view.container.textContent;
      expect(text).toContain("Started by t1");
      expect(text).toContain("Agent " + worker0);
      expect(text).toContain("complete");
      expect(text).toContain("interrupted");
    });
    // The completed task keeps its published result after a user revision.
    const resultButton = button("Result");
    expect(resultButton).toBeTruthy();
    await act(async () => {
      resultButton!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain("Task result"),
    );
    const resultTitle = view.container
      .querySelectorAll("button")
      .find((b) => (b.textContent ?? "").trim().startsWith("Task result"));
    expect(resultTitle).toBeTruthy();
    await act(async () => {
      resultTitle!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() => {
      expect(button("Save material")).toBeTruthy();
      expect(
        hoisted.rpc.call.mock.calls.some(([method, input]) => {
          const args = input as {
            command?: { action?: string; id?: string };
          };
          return (
            method === "memory" &&
            args.command?.action === "read" &&
            args.command.id === publishedResult.id
          );
        }),
      ).toBe(true);
    });
    // History and selective undo.
    await act(async () => {
      button("History", true)!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() => expect(view.container.textContent).toContain("#2"));
    expect(view.container.textContent).toContain("bb:t1");
    const undo = button("Undo this");
    expect(undo).toBeTruthy();
    await act(async () => {
      undo!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain("undo #2"),
    );
    const undone = board.parse(
      await rpc("read", { thread: "t1", board: A.id }),
    );
    expect(undone.rev).toBe(3);
    expect(undone.nodes.find((n) => n.id === "api")).toMatchObject({
      x: 400,
      y: 120,
    });
    // Material versions are available and open older content for a new revision.
    await act(async () => {
      button("Memory", true)!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain("Auth v2"),
    );
    const versions = view.container.querySelector(
      '[aria-label="Versions of Auth v2"]',
    );
    expect(versions).toBeTruthy();
    await act(async () => {
      versions!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain("Versions · Auth v2"),
    );
    const older = view.container
      .querySelectorAll("button")
      .find((b) => (b.textContent ?? "").includes("v1 · Auth v1"));
    expect(older).toBeTruthy();
    await act(async () => {
      older!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() => {
      expect(button("Save material")).toBeTruthy();
      expect(
        hoisted.rpc.call.mock.calls.some(([method, input]) => {
          const args = input as {
            command?: { action?: string; id?: string };
          };
          return (
            method === "memory" &&
            args.command?.action === "read" &&
            args.command.id === first.id
          );
        }),
      ).toBe(true);
    });
    expect(current).toBeTruthy();
    // Worker v1 -> user v2 -> Result -> Versions -> v1 -> Save creates v3.
    await act(async () => {
      button("Tasks", true)!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() => expect(button("Result")).toBeTruthy());
    await act(async () => {
      button("Result")!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain("Task result"),
    );
    const resultVersions = view.container.querySelector(
      '[aria-label="Versions of Task result"]',
    );
    expect(resultVersions).toBeTruthy();
    await act(async () => {
      resultVersions!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain("Versions · Task result"),
    );
    const originalVersion = view.container
      .querySelectorAll("button")
      .find((b) => (b.textContent ?? "").startsWith("v1 · Task result"));
    expect(originalVersion).toBeTruthy();
    await act(async () => {
      originalVersion!.dispatchEvent(new dom.Event("click"));
    });
    await vi.waitFor(() => expect(button("Save material")).toBeTruthy());
    const form = view.container.querySelector("form");
    expect(form).toBeTruthy();
    await act(async () => {
      form!.dispatchEvent(new dom.Event("submit"));
    });
    await vi.waitFor(async () => {
      const page = (await rpc("memory", {
        thread: "t1",
        board: A.id,
        command: { action: "versions", id: publishedResult.id },
      })) as { items: { id: string }[] };
      expect(page.items.map((item) => item.id)).toEqual([
        publishedResult.id,
        userRevision.id,
        expect.any(String),
      ]);
    });
    const original = (await rpc("memory", {
      thread: "t1",
      board: A.id,
      command: { action: "read", id: publishedResult.id },
    })) as { body: string };
    expect(original.body).toBe("done");
    expect(current).toBeTruthy();
    await view.cleanup();
    // The original Result and the new version survive a plugin restart.
    const reloaded = await host.harness.lifecycle.reload(plugin);
    rpc = reloaded.harness.behavior.callRpc;
    const after = workspace.parse(
      await rpc("workspace", { thread: "t1", board: A.id }),
    );
    expect(
      after.tasks.find((task) => task.run === completeRun.run)?.materialId,
    ).toBe(publishedResult.id);
    expect(
      (
        (await rpc("memory", {
          thread: "t1",
          board: A.id,
          command: { action: "read", id: publishedResult.id },
        })) as { body: string }
      ).body,
    ).toBe("done");
    const versionsAfter = (await rpc("memory", {
      thread: "t1",
      board: A.id,
      command: { action: "versions", id: publishedResult.id },
    })) as { items: { id: string }[] };
    expect(versionsAfter.items.map((item) => item.id)).toEqual([
      publishedResult.id,
      userRevision.id,
      expect.any(String),
    ]);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
