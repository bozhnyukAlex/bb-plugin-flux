import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { expect, test } from "vitest";

import plugin from "../../src/server";
import {
  boardMigrations,
  initializeLegacySnapshot,
  migrateLegacy,
} from "../../src/server/boards";
import { vectors } from "../../src/shared/examples/vectors";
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

function legacyDb() {
  const dir = mkdtempSync(join(tmpdir(), "flux-legacy-"));
  const db = new Database(join(dir, "data.db"));
  for (const statement of oldMigrations) db.exec(statement);
  for (const statement of boardMigrations) db.exec(statement);
  return { dir, db };
}

test("the seven legacy key tables migrate once to independent board IDs without rewriting content", async () => {
  const { dir, db } = legacyDb();
  const title = "Legacy <map>";
  const sceneBody = JSON.stringify({
    title,
    source: "synthetic",
    rev: 7,
    nodes: [vectors[0]],
    links: [],
  });
  const materialHeader = JSON.stringify({
    id: "00000000-0000-4000-8000-000000000001",
    title: "Price",
    source: "here",
    targets: ["model"],
    author: "old-key",
    origin: "agent",
    time: 10,
  });
  const materialBody = "synthetic body";
  const runId = "00000000-0000-4000-8000-000000000002";
  const recId = "00000000-0000-4000-8000-000000000003";
  db.prepare("INSERT INTO scenes VALUES(?,?)").run("old-key", sceneBody);
  db.prepare("INSERT INTO history VALUES(?,?,?,?)").run(
    "old-key",
    "undo",
    6,
    "{}",
  );
  db.prepare(
    "INSERT INTO changes(thread,rev,actor,at,inverse,ids,operation) VALUES(?,?,?,?,?,?,?)",
  ).run("old-key", 7, "bb:old-key", 20, "{}", '["n1"]', "edit");
  db.prepare("INSERT INTO materials VALUES(?,?,?,?,?)").run(
    "old-key",
    "00000000-0000-4000-8000-000000000001",
    materialHeader,
    materialBody,
    null,
  );
  db.prepare("INSERT INTO watching VALUES(?,?,?)").run(
    "old-key",
    "worker",
    '["n1"]',
  );
  db.prepare(
    "INSERT INTO runs(id,board,request,project,worker,title,targets,created,state) VALUES(?,?,?,?,?,?,?,?,?)",
  ).run(
    runId,
    "old-key",
    "req",
    "p1",
    "worker",
    "Task",
    '["n1"]',
    30,
    "complete",
  );
  db.prepare(
    "INSERT INTO recordings(id,board,started,ended,reason,bytes,events) VALUES(?,?,?,?,?,?,?)",
  ).run(recId, "old-key", 40, 50, "Stopped", 12, 3);
  db.prepare("INSERT INTO trace_events VALUES(?,?,?,?,?,?,?,?,?)").run(
    recId,
    1,
    41,
    "map.initial",
    "info",
    "map",
    null,
    0,
    "{}",
  );
  // A key without any scene row must still be captured and migrated.
  db.prepare("INSERT INTO materials VALUES(?,?,?,?,?)").run(
    "old-no-scene",
    "00000000-0000-4000-8000-000000000004",
    materialHeader,
    materialBody,
    null,
  );

  initializeLegacySnapshot(db);
  const legacyCount = db
    .prepare("SELECT count(*) AS n FROM board_legacy")
    .get() as { n: number };
  expect(legacyCount.n).toBe(2);
  // The snapshot is fixed once; later rows are not imported as legacy keys.
  db.prepare("INSERT INTO materials VALUES(?,?,?,?,?)").run(
    "late-key",
    "00000000-0000-4000-8000-000000000005",
    materialHeader,
    materialBody,
    null,
  );
  initializeLegacySnapshot(db);
  expect(
    (
      db.prepare("SELECT count(*) AS n FROM board_legacy").get() as {
        n: number;
      }
    ).n,
  ).toBe(2);

  const listed = [
    makeThreadResponse({ id: "old-key", projectId: "p1" }),
    makeThreadResponse({
      id: "old-no-scene",
      projectId: "p1",
      visibility: "hidden",
    }),
  ];
  const bb = {
    sdk: {
      threads: {
        list: async ({ threadIds }: { threadIds: string[] }) =>
          listed.filter((t) => threadIds.includes(t.id)),
      },
    },
    log: { warn() {}, error() {} },
  } as unknown as BbPluginApi;
  await migrateLegacy(bb, db);

  const rows = db
    .prepare("SELECT key,project,board,state FROM board_legacy ORDER BY key")
    .all() as { key: string; project: string; board: string; state: string }[];
  expect(rows.every((r) => r.state === "migrated" && r.project === "p1")).toBe(
    true,
  );
  const [a, b] = rows.map((r) => r.board);
  expect(a).toMatch(/^b_/);
  expect(b).toMatch(/^b_/);
  expect(new Set([a, b]).size).toBe(2);
  expect(a).not.toBe("old-key");
  // Only the live visible ordinary key is bound.
  expect(
    db.prepare("SELECT board FROM board_bindings WHERE thread='old-key'").get(),
  ).toEqual({ board: a });
  expect(
    db
      .prepare("SELECT board FROM board_bindings WHERE thread='old-no-scene'")
      .get(),
  ).toBeUndefined();
  // Content, IDs, bodies and history are unchanged; only key columns moved.
  expect(db.prepare("SELECT body FROM scenes WHERE thread=?").get(a)).toEqual({
    body: sceneBody,
  });
  expect(
    db
      .prepare("SELECT rev,actor,ids,operation FROM changes WHERE thread=?")
      .get(a),
  ).toEqual({
    rev: 7,
    actor: "bb:old-key",
    ids: '["n1"]',
    operation: "edit",
  });
  expect(
    db.prepare("SELECT stack,rev FROM history WHERE thread=?").get(a),
  ).toEqual({
    stack: "undo",
    rev: 6,
  });
  expect(
    db
      .prepare("SELECT board,id,header,body,previous FROM materials WHERE id=?")
      .get("00000000-0000-4000-8000-000000000001"),
  ).toEqual({
    board: a,
    id: "00000000-0000-4000-8000-000000000001",
    header: materialHeader,
    body: materialBody,
    previous: null,
  });
  expect(db.prepare("SELECT board,worker,targets FROM watching").get()).toEqual(
    {
      board: a,
      worker: "worker",
      targets: '["n1"]',
    },
  );
  expect(
    db
      .prepare("SELECT board,worker,initiator,state FROM runs WHERE id=?")
      .get(runId),
  ).toEqual({
    board: a,
    worker: "worker",
    initiator: "old-key",
    state: "complete",
  });
  expect(
    db
      .prepare("SELECT board,id,started,ended FROM recordings WHERE id=?")
      .get(recId),
  ).toEqual({
    board: a,
    id: recId,
    started: 40,
    ended: 50,
  });
  expect(db.prepare("SELECT session,seq,body FROM trace_events").get()).toEqual(
    {
      session: recId,
      seq: 1,
      body: "{}",
    },
  );
  const boardRow = db
    .prepare("SELECT name,project FROM boards WHERE id=?")
    .get(a);
  expect(boardRow).toEqual({ name: title, project: "p1" });
  expect(
    db.prepare("SELECT key FROM board_legacy WHERE key='late-key'").get(),
  ).toBeUndefined();
  // Repeating the migration is idempotent and creates no duplicates.
  const before = db.prepare("SELECT count(*) AS n FROM boards").get() as {
    n: number;
  };
  await migrateLegacy(bb, db);
  expect(
    (db.prepare("SELECT count(*) AS n FROM boards").get() as { n: number }).n,
  ).toBe(before.n);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a transaction failure keeps a key pending and retry migrates it once", async () => {
  const { dir, db } = legacyDb();
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "key-a",
    JSON.stringify({
      title: "A",
      source: "legacy",
      say: "",
      rev: 0,
      nodes: [],
      links: [],
    }),
  );
  db.prepare("INSERT INTO materials VALUES(?,?,?,?,?)").run(
    "key-a",
    "00000000-0000-4000-8000-000000000011",
    "{}",
    "body",
    null,
  );
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "key-b",
    JSON.stringify({
      title: "B",
      source: "legacy",
      say: "",
      rev: 0,
      nodes: [],
      links: [],
    }),
  );
  initializeLegacySnapshot(db);
  db.exec(
    "CREATE TRIGGER fail_a BEFORE UPDATE ON materials WHEN OLD.board='key-a' BEGIN SELECT RAISE(ABORT,'injected'); END",
  );
  const bb = {
    sdk: {
      threads: {
        list: async ({ threadIds }: { threadIds: string[] }) =>
          threadIds.map((id) => makeThreadResponse({ id, projectId: "p1" })),
      },
    },
    log: { warn() {}, error() {} },
  } as unknown as BbPluginApi;
  await expect(migrateLegacy(bb, db)).rejects.toThrow(/injected/);
  // The failed key rolled back: no board, no binding, data still on the old key.
  expect(
    (db.prepare("SELECT count(*) AS n FROM boards").get() as { n: number }).n,
  ).toBe(0);
  expect(
    db
      .prepare(
        "SELECT board FROM materials WHERE id='00000000-0000-4000-8000-000000000011'",
      )
      .get(),
  ).toEqual({ board: "key-a" });
  expect(
    db.prepare("SELECT state FROM board_legacy WHERE key='key-a'").get(),
  ).toEqual({
    state: "pending",
  });
  db.exec("DROP TRIGGER fail_a");
  await migrateLegacy(bb, db);
  expect(
    (db.prepare("SELECT count(*) AS n FROM boards").get() as { n: number }).n,
  ).toBe(2);
  expect(
    (
      db
        .prepare(
          "SELECT count(*) AS n FROM board_legacy WHERE state='migrated'",
        )
        .get() as {
        n: number;
      }
    ).n,
  ).toBe(2);
  await migrateLegacy(bb, db);
  expect(
    (db.prepare("SELECT count(*) AS n FROM boards").get() as { n: number }).n,
  ).toBe(2);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("loading the plugin migrates legacy data before operations and thread.deleted keeps a confirmed map", async () => {
  const projects: Record<string, string> = {
    "old-thread": "p1",
    "new-thread": "p1",
    "other-project": "p2",
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "flux",
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          id: threadId,
          projectId: projects[threadId] ?? "p1",
        }),
      list: async ({ threadIds }: { threadIds?: string[] }) =>
        (threadIds ?? ["old-thread", "new-thread"]).map((id) =>
          makeThreadResponse({
            id,
            projectId: projects[id] ?? "p1",
          }),
        ),
    }),
  });
  const db = bb.storage.database();
  bb.storage.migrate(db, oldMigrations);
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "deleted-old",
    JSON.stringify({
      title: "Gone thread map",
      source: "legacy",
      say: "",
      rev: 2,
      nodes: [],
      links: [],
    }),
  );
  db.prepare("INSERT INTO materials VALUES(?,?,?,?,?)").run(
    "deleted-old",
    "00000000-0000-4000-8000-000000000021",
    JSON.stringify({
      id: "00000000-0000-4000-8000-000000000021",
      title: "Kept",
      source: "s",
      targets: [],
      author: "old",
      origin: "agent",
      time: 1,
    }),
    "kept body",
    null,
  );
  plugin(bb);
  try {
    // The thread deletion event arrives before the async reconciliation finishes.
    await harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "deleted-old", projectId: "p1" }),
    });
    await expect(
      harness.behavior.callRpc("read", {
        thread: "new-thread",
        board: "deleted-old",
      }),
    ).rejects.toThrow(/unavailable/);
    const migrated = await harness.behavior.callRpc("boardFor", "new-thread");
    expect(migrated).toBeNull();
    const list = (await harness.behavior.callRpc("boards", "new-thread")) as {
      id: string;
      name: string;
      selected: boolean;
    }[];
    expect(list).toContainEqual(
      expect.objectContaining({ name: "Gone thread map", selected: false }),
    );
    const boardId = list.find((b) => b.name === "Gone thread map")!.id;
    expect(boardId).toMatch(/^b_/);
    // A confirmed deleted thread migrates the map, but no binding is revived.
    expect(
      await harness.behavior.callRpc("boardFor", "deleted-old"),
    ).toBeNull();
    await expect(
      harness.behavior.callRpc("memory", {
        thread: "other-project",
        board: boardId,
        command: { action: "search" },
      }),
    ).rejects.toThrow(/unavailable/);
    expect(
      await harness.behavior.callRpc("read", {
        thread: "new-thread",
        board: boardId,
      }),
    ).toMatchObject({ rev: 2, title: "Gone thread map" });
    // The late binding is not recreated and old keys are closed addresses.
    await expect(
      harness.behavior.callRpc("read", {
        thread: "new-thread",
        board: "deleted-old",
      }),
    ).rejects.toThrow(/unavailable/);
    const next = await createMap(harness, "new-thread", "Fresh");
    expect(next.id).not.toBe(boardId);
    expect(
      (
        (await harness.behavior.callRpc("boards", "new-thread")) as {
          id: string;
        }[]
      ).map((b) => b.id),
    ).toEqual(expect.arrayContaining([boardId, next.id]));
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("an unconfirmed legacy key stays closed with anonymous diagnostics", async () => {
  const logs: string[] = [];
  const { dir, db } = legacyDb();
  const content = JSON.stringify({
    title: "Secret title",
    source: "legacy",
    say: "",
    rev: 1,
    nodes: [vectors[0]],
    links: [],
  });
  db.prepare("INSERT INTO scenes VALUES(?,?)").run("mystery", content);
  db.prepare("INSERT INTO materials VALUES(?,?,?,?,?)").run(
    "mystery",
    "00000000-0000-4000-8000-000000000031",
    "{}",
    "secret material body",
    null,
  );
  initializeLegacySnapshot(db);
  const bb = {
    sdk: {
      threads: {
        // Absence from the listing is not proof of deletion or project identity.
        list: async () => [],
      },
    },
    log: { warn: (message: string) => logs.push(message), error() {} },
  } as unknown as BbPluginApi;
  await migrateLegacy(bb, db);
  expect(
    db
      .prepare("SELECT state,reason FROM board_legacy WHERE key='mystery'")
      .get(),
  ).toEqual({
    state: "closed",
    reason: "unconfirmed",
  });
  expect(
    db.prepare("SELECT thread,body FROM scenes WHERE thread='mystery'").get(),
  ).toEqual({
    thread: "mystery",
    body: content,
  });
  expect(db.prepare("SELECT board FROM materials").get()).toEqual({
    board: "mystery",
  });
  expect(db.prepare("SELECT count(*) AS n FROM boards").get()).toEqual({
    n: 0,
  });
  const text = logs.join("\n");
  expect(text).toContain("closed");
  expect(text).not.toContain("Secret");
  expect(text).not.toContain("mystery");
  expect(text).not.toContain("secret material");
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
