import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { workspace } from "../../src/shared/work";
import { createMap, threadSdk } from "../maps";

test("a Delete that started first waits out SDK lookup and rejects later worker access", async () => {
  const children: {
    parent: string | undefined;
    thread: ReturnType<typeof makeThreadResponse>;
  }[] = [];
  let blockOwner = false;
  let releaseOwner: (() => void) | undefined;
  let ownerLookupStarted: (() => void) | undefined;
  const ownerStarted = new Promise<void>((resolve) => {
    ownerLookupStarted = resolve;
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "owner" && blockOwner) {
          ownerLookupStarted?.();
          await new Promise<void>((resolve) => {
            releaseOwner = resolve;
          });
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
      list: async (
        args: { threadIds?: string[]; parentThreadId?: string } = {},
      ) => {
        if (args.threadIds)
          return children
            .filter((child) => args.threadIds!.includes(child.thread.id))
            .map((child) => child.thread);
        if (args.parentThreadId)
          return children
            .filter((child) => child.parent === args.parentThreadId)
            .map((child) => child.thread);
        return children.map((child) => child.thread);
      },
      spawn: async (args: { parentThreadId?: string }) => {
        const child = makeThreadResponse({
          id: "worker0",
          projectId: "p1",
          parentThreadId: args.parentThreadId,
          originPluginId: "flux",
        });
        children.push({ parent: args.parentThreadId, thread: child });
        return child;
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
  const h = host.harness;
  const rpc = h.behavior.callRpc;
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "owner", "B");
    await rpc("patch", {
      thread: "owner",
      board: B.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "seed",
            kind: "service",
            title: "Seed",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    const { run } = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Work" },
    })) as { run: string };
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks;
      expect(tasks[0]?.bound).toBe(true);
    });
    blockOwner = true;
    const deletion = rpc("deleteBoard", { thread: "owner", board: B.id });
    await ownerStarted;
    let accessSettled = false;
    const access = h.behavior
      .callAgentTool(
        "flux_canvas",
        { run, boardId: B.id, action: "inspect" },
        { threadId: "worker0", projectId: "p1" },
      )
      .finally(() => {
        accessSettled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(accessSettled).toBe(false);
    releaseOwner?.();
    await expect(deletion).resolves.toBeNull();
    await expect(access).rejects.toThrow(/unavailable/);
    const db = host.bb.storage.database();
    expect(
      db.prepare("SELECT count(*) AS n FROM boards WHERE id=?").get(B.id),
    ).toEqual({ n: 0 });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM board_run_access WHERE board=?")
        .get(B.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM scenes WHERE thread=?").get(B.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM changes WHERE thread=?").get(B.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM history WHERE thread=?").get(B.id),
    ).toEqual({ n: 0 });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("an ordinary edit authorized before Delete cannot commit a late scene", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "p1" }),
      getPluginMetadata: async () => ({}),
    }),
  });
  plugin(host.bb);
  const h = host.harness;
  const rpc = h.behavior.callRpc;
  try {
    const E = await createMap(h, "owner", "E");
    let releaseCatalog!: () => void;
    let catalogStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      catalogStarted = resolve;
    });
    const kv = host.bb.storage.kv;
    const original = kv.list.bind(kv);
    (kv as { list: typeof kv.list }).list = async (prefix?: string) => {
      catalogStarted();
      await new Promise<void>((resolve) => {
        releaseCatalog = resolve;
      });
      return original(prefix);
    };
    const edit = h.behavior.callAgentTool(
      "flux_edit_graph",
      {
        boardId: E.id,
        rev: 0,
        nodes: [{ id: "late", template: "service", title: "Late" }],
      },
      { threadId: "owner", projectId: "p1" },
    );
    await started;
    await rpc("deleteBoard", { thread: "owner", board: E.id });
    releaseCatalog();
    await expect(edit).rejects.toThrow(/unavailable/);
    const db = host.bb.storage.database();
    expect(
      db.prepare("SELECT count(*) AS n FROM boards WHERE id=?").get(E.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM scenes WHERE thread=?").get(E.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM changes WHERE thread=?").get(E.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM history WHERE thread=?").get(E.id),
    ).toEqual({ n: 0 });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("a worker edit paused after accessing B cannot commit after stop and Delete", async () => {
  const children: ReturnType<typeof makeThreadResponse>[] = [];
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
          return children.filter((child) => args.threadIds!.includes(child.id));
        if (args.parentThreadId)
          return children.filter(
            (child) => child.parentThreadId === args.parentThreadId,
          );
        return children;
      },
      spawn: async (args: { parentThreadId?: string }) => {
        const child = makeThreadResponse({
          id: "worker0",
          projectId: "p1",
          parentThreadId: args.parentThreadId,
          originPluginId: "flux",
        });
        children.push(child);
        return child;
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
  const h = host.harness;
  const rpc = h.behavior.callRpc;
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "owner", "B");
    const { run } = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Work on B" },
    })) as { run: string };
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks;
      expect(tasks[0]?.bound).toBe(true);
    });
    let releaseCatalog!: () => void;
    let catalogStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      catalogStarted = resolve;
    });
    const kv = host.bb.storage.kv;
    const original = kv.list.bind(kv);
    (kv as { list: typeof kv.list }).list = async (prefix?: string) => {
      catalogStarted();
      await new Promise<void>((resolve) => {
        releaseCatalog = resolve;
      });
      return original(prefix);
    };
    const edit = h.behavior.callAgentTool(
      "flux_edit_graph",
      {
        run,
        boardId: B.id,
        rev: 0,
        nodes: [{ id: "late", template: "service", title: "Late worker" }],
      },
      { threadId: "worker0", projectId: "p1" },
    );
    await started;
    await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "stop", run },
    });
    await rpc("deleteBoard", { thread: "owner", board: B.id });
    releaseCatalog();
    await expect(edit).rejects.toThrow(/no longer active|unavailable/);
    const db = host.bb.storage.database();
    expect(
      db.prepare("SELECT count(*) AS n FROM boards WHERE id=?").get(B.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM scenes WHERE thread=?").get(B.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM changes WHERE thread=?").get(B.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM history WHERE thread=?").get(B.id),
    ).toEqual({ n: 0 });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM board_run_access WHERE board=?")
        .get(B.id),
    ).toEqual({ n: 0 });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("flux_publish on a new map waits for a Delete that started first", async () => {
  const children: ReturnType<typeof makeThreadResponse>[] = [];
  let blockOwner = false;
  let releaseOwner: (() => void) | undefined;
  let arrived: (() => void) | undefined;
  const ownerStarted = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "owner" && blockOwner) {
          arrived?.();
          await new Promise<void>((resolve) => {
            releaseOwner = resolve;
          });
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
      list: async (
        args: { threadIds?: string[]; parentThreadId?: string } = {},
      ) => {
        if (args.threadIds)
          return children.filter((child) => args.threadIds!.includes(child.id));
        if (args.parentThreadId)
          return children.filter(
            (child) => child.parentThreadId === args.parentThreadId,
          );
        return children;
      },
      spawn: async (args: { parentThreadId?: string }) => {
        const child = makeThreadResponse({
          id: "worker0",
          projectId: "p1",
          parentThreadId: args.parentThreadId,
          originPluginId: "flux",
        });
        children.push(child);
        return child;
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
  const h = host.harness;
  const rpc = h.behavior.callRpc;
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "owner", "B");
    const { run } = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Work" },
    })) as { run: string };
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks;
      expect(tasks[0]?.bound).toBe(true);
    });
    blockOwner = true;
    const deletion = rpc("deleteBoard", { thread: "owner", board: B.id });
    await ownerStarted;
    let publicationSettled = false;
    const publication = h.behavior
      .callAgentTool(
        "flux_publish",
        {
          run,
          boardId: B.id,
          final: false,
          entry: {
            title: "Interim B",
            body: "Body",
            source: "synthetic",
            targets: [],
          },
        },
        { threadId: "worker0", projectId: "p1" },
      )
      .finally(() => {
        publicationSettled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(publicationSettled).toBe(false);
    releaseOwner?.();
    await expect(deletion).resolves.toBeNull();
    await expect(publication).rejects.toThrow(/unavailable/);
    const db = host.bb.storage.database();
    expect(
      db.prepare("SELECT count(*) AS n FROM boards WHERE id=?").get(B.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM materials WHERE board=?").get(B.id),
    ).toEqual({ n: 0 });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM board_run_access WHERE board=?")
        .get(B.id),
    ).toEqual({ n: 0 });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("a delayed rejected Delete does not let a superseded run access its target map", async () => {
  const children: ReturnType<typeof makeThreadResponse>[] = [];
  let gateOwner = false;
  let releaseOwner: (() => void) | undefined;
  let arrived: (() => void) | undefined;
  const ownerStarted = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "owner" && gateOwner) {
          gateOwner = false;
          arrived?.();
          await new Promise<void>((resolve) => {
            releaseOwner = resolve;
          });
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
      list: async (
        args: { threadIds?: string[]; parentThreadId?: string } = {},
      ) => {
        if (args.threadIds)
          return children.filter((child) => args.threadIds!.includes(child.id));
        if (args.parentThreadId)
          return children.filter(
            (child) => child.parentThreadId === args.parentThreadId,
          );
        return children;
      },
      spawn: async (args: { parentThreadId?: string }) => {
        const child = makeThreadResponse({
          id: "worker" + children.length,
          projectId: "p1",
          parentThreadId: args.parentThreadId,
          originPluginId: "flux",
        });
        children.push(child);
        return child;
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
  const h = host.harness;
  const rpc = h.behavior.callRpc;
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "owner", "B");
    await rpc("patch", {
      thread: "owner",
      board: B.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "seed",
            kind: "service",
            title: "Seed",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    const first = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Work A" },
    })) as { run: string };
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks;
      expect(tasks[0]?.bound).toBe(true);
    });
    await rpc("tasks", {
      thread: "owner",
      board: B.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Work B" },
    });
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: B.id }),
      ).tasks;
      expect(tasks[0]?.bound).toBe(true);
    });
    gateOwner = true;
    const deletion = rpc("deleteBoard", { thread: "owner", board: B.id });
    await ownerStarted;
    let inspectionSettled = false;
    const inspection = h.behavior
      .callAgentTool(
        "flux_canvas",
        { run: first.run, boardId: B.id, action: "inspect" },
        { threadId: "worker0", projectId: "p1" },
      )
      .finally(() => {
        inspectionSettled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inspectionSettled).toBe(false);
    const follow = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: {
        action: "send_message",
        run: first.run,
        prompt: "Continue",
      },
    })) as { run: string };
    expect(follow.run).not.toBe(first.run);
    const db = host.bb.storage.database();
    await vi.waitFor(() => {
      expect(
        db.prepare("SELECT state FROM runs WHERE id=?").get(first.run),
      ).toEqual({ state: "superseded" });
    });
    releaseOwner?.();
    await expect(deletion).rejects.toThrow(/Stop active tasks/);
    await expect(inspection).rejects.toThrow(/active run/);
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM board_run_access WHERE run=? AND board=?",
        )
        .get(first.run, B.id),
    ).toEqual({ n: 0 });
    expect(
      board
        .parse(await rpc("read", { thread: "owner", board: B.id }))
        .nodes.map((node) => node.id),
    ).toEqual(["seed"]);
  } finally {
    await h.lifecycle.dispose();
  }
});
