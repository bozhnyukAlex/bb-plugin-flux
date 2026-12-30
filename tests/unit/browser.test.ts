import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { scene } from "../../src/shared/scene";
import { createMap, threadSdk } from "../maps";

const oldMigrations = [
  "CREATE TABLE scenes (thread TEXT PRIMARY KEY, body TEXT NOT NULL)",
  `CREATE TABLE history (
       thread TEXT NOT NULL, stack TEXT NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL,
       PRIMARY KEY(thread, stack, rev)
     )`,
  "CREATE TABLE watching (board TEXT NOT NULL, worker TEXT NOT NULL, targets TEXT NOT NULL, PRIMARY KEY(board,worker))",
  "CREATE INDEX watching_worker ON watching(worker)",
  "CREATE TABLE materials (board TEXT NOT NULL, id TEXT PRIMARY KEY, header TEXT NOT NULL, body TEXT NOT NULL, previous TEXT UNIQUE)",
  "CREATE INDEX materials_board ON materials(board)",
  `CREATE TABLE runs (
     id TEXT PRIMARY KEY, board TEXT NOT NULL, request TEXT NOT NULL, project TEXT NOT NULL,
     worker TEXT, title TEXT NOT NULL, targets TEXT NOT NULL, created INTEGER NOT NULL,
     state TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', UNIQUE(board,request)
  )`,
  "CREATE INDEX runs_worker ON runs(worker)",
  "CREATE TABLE recordings (id TEXT PRIMARY KEY, board TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, reason TEXT, bytes INTEGER NOT NULL DEFAULT 0, events INTEGER NOT NULL DEFAULT 0)",
  "CREATE INDEX recordings_board ON recordings(board,started)",
  "CREATE TABLE trace_events (session TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, name TEXT NOT NULL, level TEXT NOT NULL, summary TEXT NOT NULL, worker TEXT, image INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(session,seq))",
  `CREATE TABLE changes (
      thread TEXT NOT NULL, rev INTEGER NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL,
      inverse TEXT NOT NULL, PRIMARY KEY(thread,rev)
    )`,
  "ALTER TABLE changes ADD COLUMN ids TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE changes ADD COLUMN operation TEXT NOT NULL DEFAULT 'edit'",
];

function browserNode(id: string, url = "https://example.test/") {
  return {
    id,
    kind: "browser" as const,
    title: "Page",
    url,
    width: 800,
    height: 640,
    x: 0,
    y: 0,
    color: "ice" as const,
  };
}

function windowsStub() {
  const connect = vi.fn((...args: unknown[]) => {
    void args;
    const handlers = {
      onOpen: vi.fn(async () => {}),
      onMessage: vi.fn(),
      onClose: vi.fn(),
      onError: vi.fn(),
    };
    return handlers;
  });
  return { connect, dispose: vi.fn(async () => {}) };
}

async function openBrowser(
  h: ReturnType<typeof createFakePluginHost>["harness"],
  query: string,
  origin = "http://localhost",
) {
  return h.behavior.experimental_openWebSocket("/browser?" + query, {
    headers: origin ? { origin } : {},
  });
}

test("registered browser sockets open nodes on new and migrated maps after access checks", async () => {
  const projects: Record<string, string> = {
    t1: "p1",
    "new-thread": "p1",
    foreign: "p2",
  };
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          id: threadId,
          projectId: projects[threadId] ?? "p1",
        }),
      list: async ({ threadIds }: { threadIds?: string[] }) =>
        (threadIds ?? ["old-key"]).map((id) =>
          makeThreadResponse({
            id,
            projectId: projects[id] ?? "p1",
          }),
        ),
    }),
  });
  const db = bb.storage.database();
  bb.storage.migrate(db, oldMigrations);
  const legacyScene = scene.parse({
    title: "Old browser map",
    source: "legacy",
    say: "",
    rev: 0,
    nodes: [browserNode("old-web", "https://old.example.test/")],
    links: [],
  });
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "old-key",
    JSON.stringify(legacyScene),
  );
  const browsers = windowsStub();
  plugin(bb, {
    browsers: browsers as never,
  });
  try {
    const created = await createMap(h, "t1", "New");
    await h.behavior.callRpc("patch", {
      thread: "t1",
      board: created.id,
      edit: { rev: 0, nodes: [browserNode("web")] },
    });
    const fresh = await openBrowser(
      h,
      "thread=t1&board=" + created.id + "&node=web",
    );
    expect(browsers.connect).toHaveBeenCalledTimes(1);
    expect(browsers.connect.mock.calls[0][0]).toMatchObject({
      id: "web",
      url: "https://example.test/",
    });
    expect(fresh.closeCalls).toEqual([]);

    const list = (await h.behavior.callRpc("boards", "new-thread")) as {
      id: string;
    }[];
    const migrated = list.find((item) => item.id !== created.id)!;
    const old = await openBrowser(
      h,
      "thread=new-thread&board=" + migrated.id + "&node=old-web",
    );
    expect(browsers.connect).toHaveBeenCalledTimes(2);
    expect(browsers.connect.mock.calls[1][0]).toMatchObject({
      id: "old-web",
      url: "https://old.example.test/",
    });
    expect(old.closeCalls).toEqual([]);

    // Foreign project, old key and missing origin are refused before connect.
    const foreign = await openBrowser(
      h,
      "thread=foreign&board=" + migrated.id + "&node=old-web",
    );
    expect(foreign.closeCalls[0]).toMatchObject({ code: 1008 });
    const stale = await openBrowser(
      h,
      "thread=new-thread&board=old-key&node=old-web",
    );
    expect(stale.closeCalls[0]).toMatchObject({ code: 1008 });
    const noOrigin = await openBrowser(
      h,
      "thread=t1&board=" + created.id + "&node=web",
      "",
    );
    expect(noOrigin.closeCalls[0]).toMatchObject({ code: 1008 });
    const missing = await openBrowser(
      h,
      "thread=t1&board=" + created.id + "&node=absent",
    );
    expect(missing.closeCalls[0]).toMatchObject({ code: 1008 });
    expect(browsers.connect).toHaveBeenCalledTimes(2);
  } finally {
    await h.lifecycle.dispose();
  }
});
