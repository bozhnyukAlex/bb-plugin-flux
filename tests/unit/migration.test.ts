import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import {
  boardMigrations,
  initializeLegacySnapshot,
  migrateLegacy,
} from "../../src/server/boards";
import { board as boardScene } from "../../src/server/history";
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

test("an unconfirmed legacy key stays pending with anonymous diagnostics", async () => {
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
    state: "pending",
    reason: null,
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
  expect(text).toContain("unconfirmed");
  expect(text).not.toContain("Secret");
  expect(text).not.toContain("mystery");
  expect(text).not.toContain("secret material");
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const listedScene = (title: string, rev = 0) =>
  JSON.stringify({
    title,
    source: "legacy",
    say: "",
    rev,
    nodes: [],
    links: [],
  });

const serviceNode = (title: string) => ({
  id: "n1",
  kind: "service",
  title,
  color: "ice",
  x: 0,
  y: 0,
});

function legacyHost(
  list: (args: {
    threadIds?: string[];
    includeHidden?: boolean;
    limit?: number;
  }) => Promise<ReturnType<typeof makeThreadResponse>[]>,
  projects: Record<string, string> = {},
) {
  return createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          id: threadId,
          projectId: projects[threadId] ?? "p1",
        }),
      list,
    }),
  });
}

test("large legacy snapshots migrate in bounded batches with archived threads and material versions", async () => {
  const { dir, db } = legacyDb();
  const header = (id: string, version: number) =>
    JSON.stringify({
      id,
      title: "Versioned " + version,
      source: "synthetic",
      targets: [],
      author: "old-key",
      origin: "agent",
      time: 10 + version,
      previous: version ? "00000000-0000-4000-8000-000000000101" : undefined,
    });
  const keys = Array.from(
    { length: 205 },
    (_, i) => "k" + String(i).padStart(3, "0"),
  );
  for (const [i, key] of keys.entries())
    db.prepare("INSERT INTO scenes VALUES(?,?)").run(
      key,
      listedScene("Map " + i),
    );
  // Version chain on k000: two linked rows with different headers/bodies.
  db.prepare("INSERT INTO materials VALUES(?,?,?,?,?)").run(
    "k000",
    "00000000-0000-4000-8000-000000000101",
    header("00000000-0000-4000-8000-000000000101", 0),
    "first body",
    null,
  );
  db.prepare("INSERT INTO materials VALUES(?,?,?,?,?)").run(
    "k000",
    "00000000-0000-4000-8000-000000000102",
    header("00000000-0000-4000-8000-000000000102", 1),
    "second body",
    "00000000-0000-4000-8000-000000000101",
  );
  initializeLegacySnapshot(db);
  const batches: number[] = [];
  const bb = {
    sdk: {
      threads: {
        list: async ({
          threadIds,
          includeHidden,
          limit,
        }: {
          threadIds: string[];
          includeHidden?: boolean;
          limit?: number;
        }) => {
          expect(includeHidden).toBe(true);
          expect(limit).toBe(threadIds.length);
          batches.push(threadIds.length);
          return threadIds.map((id) =>
            makeThreadResponse({
              id,
              projectId: "p1",
              archivedAt: id === "k001" ? 42 : null,
            }),
          );
        },
      },
    },
    log: { warn() {}, error() {} },
  } as unknown as BbPluginApi;
  await migrateLegacy(bb, db);
  expect(Math.max(...batches)).toBeLessThanOrEqual(200);
  expect(batches.reduce((sum, n) => sum + n, 0)).toBe(205);
  const rows = db
    .prepare("SELECT key,board,state FROM board_legacy ORDER BY key")
    .all() as { key: string; board: string; state: string }[];
  expect(rows).toHaveLength(205);
  expect(rows.every((row) => row.state === "migrated")).toBe(true);
  expect(new Set(rows.map((row) => row.board)).size).toBe(205);
  expect(
    (db.prepare("SELECT count(*) AS n FROM boards").get() as { n: number }).n,
  ).toBe(205);
  // An archived BB thread keeps its map unarchived.
  const archivedBoard = rows.find((row) => row.key === "k001")!.board;
  expect(
    db.prepare("SELECT archived FROM boards WHERE id=?").get(archivedBoard),
  ).toEqual({ archived: 0 });
  expect(
    db.prepare("SELECT board FROM board_bindings WHERE thread='k001'").get(),
  ).toEqual({ board: archivedBoard });
  // Material version links and rows moved together without rewriting IDs/bodies.
  const materialRows = db
    .prepare(
      "SELECT board,id,header,body,previous FROM materials ORDER BY rowid",
    )
    .all() as {
    board: string;
    id: string;
    header: string;
    body: string;
    previous: string | null;
  }[];
  expect(materialRows).toHaveLength(2);
  expect(new Set(materialRows.map((row) => row.board))).toEqual(
    new Set([rows.find((row) => row.key === "k000")!.board]),
  );
  expect(materialRows[1].previous).toBe(materialRows[0].id);
  expect(materialRows[1].body).toBe("second body");
  expect(materialRows[1].header).toBe(
    header("00000000-0000-4000-8000-000000000102", 1),
  );
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("migrated scenes support real Undo and Redo bodies", async () => {
  const { bb, harness } = legacyHost(async ({ threadIds }) =>
    (threadIds ?? []).map((id) => makeThreadResponse({ id, projectId: "p1" })),
  );
  const db = bb.storage.database();
  bb.storage.migrate(db, oldMigrations);
  const oldNode = serviceNode("Old title");
  const newNode = serviceNode("New title");
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "undo-key",
    JSON.stringify({
      title: "Undo map",
      source: "legacy",
      say: "",
      rev: 2,
      nodes: [newNode],
      links: [],
    }),
  );
  db.prepare("INSERT INTO history VALUES(?,?,?,?)").run(
    "undo-key",
    "undo",
    1,
    JSON.stringify({ nodes: [oldNode], links: [] }),
  );
  plugin(bb);
  try {
    const boards = (await harness.behavior.callRpc("boards", "undo-key")) as {
      id: string;
    }[];
    expect(boards).toHaveLength(1);
    const boardId = boards[0].id;
    const undone = await harness.behavior.callRpc("history", {
      thread: "undo-key",
      board: boardId,
      edit: { rev: 2, direction: "undo" },
    });
    expect(undone).toMatchObject({
      boardId,
      rev: 3,
      canUndo: false,
      canRedo: true,
      nodes: [{ id: "n1", title: "Old title" }],
    });
    const redone = await harness.behavior.callRpc("history", {
      thread: "undo-key",
      board: boardId,
      edit: { rev: 3, direction: "redo" },
    });
    expect(redone).toMatchObject({
      boardId,
      rev: 4,
      canUndo: true,
      canRedo: false,
      nodes: [{ id: "n1", title: "New title" }],
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("migrated recordings keep PNG bytes and trace rows readable", async () => {
  const session = "00000000-0000-4000-8000-000000000201";
  const legacyPng = Buffer.from("iVBORw0KGgoSYNTHETICBYTES");
  const { bb, harness } = legacyHost(async ({ threadIds }) =>
    (threadIds ?? []).map((id) => makeThreadResponse({ id, projectId: "p1" })),
  );
  const db = bb.storage.database();
  bb.storage.migrate(db, oldMigrations);
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "png-key",
    listedScene("PNG map"),
  );
  db.prepare(
    "INSERT INTO recordings(id,board,started,ended,reason,bytes,events) VALUES(?,?,?,?,?,?,?)",
  ).run(session, "png-key", 10, 20, "Stopped", 3, 1);
  db.prepare("INSERT INTO trace_events VALUES(?,?,?,?,?,?,?,?,?)").run(
    session,
    1,
    11,
    "frame",
    "info",
    "frame",
    null,
    1,
    JSON.stringify({ text: "kept" }),
  );
  const directory = join(
    bb.storage.experimental_directory(),
    "traces",
    session,
  );
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "1.png"), legacyPng);
  plugin(bb);
  try {
    const boards = (await harness.behavior.callRpc("boards", "png-key")) as {
      id: string;
    }[];
    expect(boards).toHaveLength(1);
    const boardId = boards[0].id;
    const image = await harness.behavior.callRpc("traceImage", {
      thread: "png-key",
      board: boardId,
      session,
      seq: 1,
    });
    expect(Buffer.from(String(image), "base64")).toEqual(legacyPng);
    expect(existsSync(join(directory, "1.png"))).toBe(true);
    expect(
      db
        .prepare("SELECT board,started,ended FROM recordings WHERE id=?")
        .get(session),
    ).toEqual({ board: boardId, started: 10, ended: 20 });
    expect(
      db
        .prepare("SELECT session,seq,body FROM trace_events WHERE session=?")
        .get(session),
    ).toEqual({ session, seq: 1, body: JSON.stringify({ text: "kept" }) });
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("a failure after the first committed key resumes without re-importing it", async () => {
  const { dir, db } = legacyDb();
  for (const key of ["key-a", "key-b"]) {
    db.prepare("INSERT INTO scenes VALUES(?,?)").run(key, listedScene(key));
    db.prepare("INSERT INTO materials VALUES(?,?,?,?,?)").run(
      key,
      "00000000-0000-4000-8000-00000000030" + (key === "key-a" ? "1" : "2"),
      "{}",
      "body " + key,
      null,
    );
  }
  initializeLegacySnapshot(db);
  db.exec(
    "CREATE TRIGGER fail_b BEFORE UPDATE ON materials WHEN OLD.board='key-b' BEGIN SELECT RAISE(ABORT,'injected second key'); END",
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
  await expect(migrateLegacy(bb, db)).rejects.toThrow(/injected second key/);
  const first = db
    .prepare("SELECT board,state FROM board_legacy WHERE key='key-a'")
    .get() as { board: string; state: string };
  expect(first.state).toBe("migrated");
  expect(
    db.prepare("SELECT state FROM board_legacy WHERE key='key-b'").get(),
  ).toEqual({ state: "pending" });
  expect(
    (db.prepare("SELECT count(*) AS n FROM boards").get() as { n: number }).n,
  ).toBe(1);
  expect(
    db
      .prepare("SELECT board FROM materials WHERE id=?")
      .get("00000000-0000-4000-8000-000000000302"),
  ).toEqual({ board: "key-b" });
  db.exec("DROP TRIGGER fail_b");
  await migrateLegacy(bb, db);
  expect(
    db.prepare("SELECT board,state FROM board_legacy WHERE key='key-a'").get(),
  ).toEqual({ board: first.board, state: "migrated" });
  const second = db
    .prepare("SELECT board,state FROM board_legacy WHERE key='key-b'")
    .get() as { board: string; state: string };
  expect(second.state).toBe("migrated");
  expect(second.board).not.toBe(first.board);
  expect(
    (db.prepare("SELECT count(*) AS n FROM boards").get() as { n: number }).n,
  ).toBe(2);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("late confirmation does not reopen a conflicting key and sources stay closed", async () => {
  const { dir, db } = legacyDb();
  for (const key of ["conflict-runs", "conflict-fact"]) {
    db.prepare("INSERT INTO scenes VALUES(?,?)").run(key, listedScene(key));
  }
  for (const [request, project] of [
    ["r1", "p1"],
    ["r2", "p2"],
  ])
    db.prepare(
      "INSERT INTO runs(id,board,request,project,worker,title,targets,created,state) VALUES(?,?,?,?,?,?,?,?,?)",
    ).run(
      "00000000-0000-4000-8000-00000000040" + (request === "r1" ? "1" : "2"),
      "conflict-runs",
      request,
      project,
      null,
      "Task",
      "[]",
      1,
      "complete",
    );
  db.prepare(
    "INSERT INTO board_facts(thread,project,deleted,at) VALUES(?,?,?,?)",
  ).run("conflict-fact", "p2", 0, 1);
  initializeLegacySnapshot(db);
  const logs: string[] = [];
  let listed = true;
  const bb = {
    sdk: {
      threads: {
        list: async ({ threadIds }: { threadIds: string[] }) =>
          listed
            ? threadIds.map((id) => makeThreadResponse({ id, projectId: "p1" }))
            : [],
      },
    },
    log: {
      warn: (message: string) => logs.push(message),
      error() {},
    },
  } as unknown as BbPluginApi;
  await migrateLegacy(bb, db);
  const closed = db
    .prepare("SELECT key,state,reason FROM board_legacy ORDER BY key")
    .all();
  expect(closed).toEqual([
    { key: "conflict-fact", state: "closed", reason: "conflict" },
    { key: "conflict-runs", state: "closed", reason: "conflict" },
  ]);
  expect(
    (db.prepare("SELECT count(*) AS n FROM boards").get() as { n: number }).n,
  ).toBe(0);
  // A later confirming listing cannot reopen the closed keys or import them.
  await migrateLegacy(bb, db);
  listed = false;
  await migrateLegacy(bb, db);
  expect(
    db.prepare("SELECT key,state,reason FROM board_legacy ORDER BY key").all(),
  ).toEqual(closed);
  expect(
    (db.prepare("SELECT count(*) AS n FROM boards").get() as { n: number }).n,
  ).toBe(0);
  expect(
    db.prepare("SELECT thread FROM scenes WHERE thread='conflict-runs'").get(),
  ).toEqual({ thread: "conflict-runs" });
  expect(logs.join("\n")).not.toContain("conflict-runs");
  expect(logs.join("\n")).not.toContain("conflict-fact");
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("late deletion fact and successful restart after an SDK error recover pending keys once", async () => {
  const mode = { list: "empty" as "empty" | "ok" | "error" };
  const listing = async () => {
    if (mode.list === "error") throw Error("SDK temporary failure");
    if (mode.list === "empty") return [];
    return [
      makeThreadResponse({ id: "late-deleted", projectId: "p1" }),
      makeThreadResponse({ id: "sdk-error-map", projectId: "p1" }),
    ];
  };
  let host = legacyHost(async () => listing(), { "other-project": "p2" });
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, oldMigrations);
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "late-deleted",
    listedScene("Late deleted map"),
  );
  let second = legacyHost(async () => listing());
  const secondDb = second.bb.storage.database();
  second.bb.storage.migrate(secondDb, oldMigrations);
  secondDb
    .prepare("INSERT INTO scenes VALUES(?,?)")
    .run("sdk-error-map", listedScene("SDK error map"));
  plugin(host.bb);
  plugin(second.bb);
  try {
    // Empty listing leaves the key pending with no map or binding.
    expect(await host.harness.behavior.callRpc("boards", "new-thread")).toEqual(
      [],
    );
    expect(
      db
        .prepare("SELECT state FROM board_legacy WHERE key='late-deleted'")
        .get(),
    ).toEqual({ state: "pending" });
    // A later deletion fact carries the proven project without reviving the thread.
    await host.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "late-deleted", projectId: "p1" }),
    });
    let boards: { id: string; name: string }[] = [];
    await vi.waitFor(async () => {
      boards = (await host.harness.behavior.callRpc(
        "boards",
        "new-thread",
      )) as { id: string; name: string }[];
      expect(boards).toHaveLength(1);
    });
    expect(boards[0].name).toBe("Late deleted map");
    expect(
      await host.harness.behavior.callRpc("boardFor", "late-deleted"),
    ).toBeNull();
    expect(
      await host.harness.behavior.callRpc("read", {
        thread: "new-thread",
        board: boards[0].id,
      }),
    ).toMatchObject({ title: "Late deleted map" });
    await expect(
      host.harness.behavior.callRpc("read", {
        thread: "new-thread",
        board: "late-deleted",
      }),
    ).rejects.toThrow(/unavailable/);
    // A contradictory deletion fact closes the migrated map without re-import.
    await host.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "late-deleted", projectId: "p2" }),
    });
    expect(
      (db.prepare("SELECT count(*) AS n FROM boards").get() as { n: number }).n,
    ).toBe(1);
    expect(
      db
        .prepare(
          "SELECT state,reason,board FROM board_legacy WHERE key='late-deleted'",
        )
        .get(),
    ).toEqual({
      state: "closed",
      reason: "conflict",
      board: boards[0].id,
    });
    expect(
      db.prepare("SELECT body FROM scenes WHERE thread=?").get(boards[0].id),
    ).toEqual({
      body: listedScene("Late deleted map"),
    });
    const logs = host.harness.logEntries
      .map((entry: { message: string }) => entry.message)
      .join("\n");
    expect(logs).toContain("conflicting project facts");
    expect(logs).not.toContain("late-deleted");
    expect(logs).not.toContain("Late deleted map");
    for (const threadId of ["new-thread", "other-project"]) {
      await expect(
        host.harness.behavior.callRpc("read", {
          thread: threadId,
          board: boards[0].id,
        }),
      ).rejects.toThrow(/unavailable/);
      expect(await host.harness.behavior.callRpc("boards", threadId)).toEqual(
        [],
      );
    }
    // The conflict and closed access persist across a plugin restart.
    host = await host.harness.lifecycle.reload(plugin);
    await expect(
      host.harness.behavior.callRpc("read", {
        thread: "new-thread",
        board: boards[0].id,
      }),
    ).rejects.toThrow(/unavailable/);
    await expect(
      host.harness.behavior.callRpc("read", {
        thread: "other-project",
        board: boards[0].id,
      }),
    ).rejects.toThrow(/unavailable/);
    expect(await host.harness.behavior.callRpc("boards", "new-thread")).toEqual(
      [],
    );
    const freshDb = host.bb.storage.database();
    expect(
      (
        freshDb.prepare("SELECT count(*) AS n FROM boards").get() as {
          n: number;
        }
      ).n,
    ).toBe(1);
    expect(
      freshDb
        .prepare("SELECT thread FROM scenes WHERE thread=?")
        .get(boards[0].id),
    ).toEqual({ thread: boards[0].id });
    expect(
      freshDb
        .prepare(
          "SELECT state,reason FROM board_legacy WHERE key='late-deleted'",
        )
        .get(),
    ).toEqual({ state: "closed", reason: "conflict" });

    // SDK failure closes nothing; a successful plugin restart imports once.
    mode.list = "error";
    second = await second.harness.lifecycle.reload(plugin);
    expect(
      await second.harness.behavior.callRpc("boards", "new-thread"),
    ).toEqual([]);
    expect(
      second.bb.storage
        .database()
        .prepare("SELECT state FROM board_legacy WHERE key='sdk-error-map'")
        .get(),
    ).toEqual({ state: "pending" });
    mode.list = "ok";
    second = await second.harness.lifecycle.reload(plugin);
    let recovered: { id: string; name: string }[] = [];
    await vi.waitFor(async () => {
      recovered = (await second.harness.behavior.callRpc(
        "boards",
        "new-thread",
      )) as { id: string; name: string }[];
      expect(recovered).toHaveLength(1);
    });
    expect(recovered[0].name).toBe("SDK error map");
    expect(
      second.bb.storage
        .database()
        .prepare("SELECT state FROM board_legacy WHERE key='sdk-error-map'")
        .get(),
    ).toEqual({ state: "migrated" });
  } finally {
    await host.harness.lifecycle.dispose();
    await second.harness.lifecycle.dispose();
  }
});

test("a successful migration does not overwrite an explicit board choice or generation", async () => {
  let mode: "error" | "ok" = "error";
  const host = legacyHost(async ({ threadIds }) => {
    if (mode === "error") throw Error("SDK temporary failure");
    return (threadIds ?? ["open-key"]).map((id) =>
      makeThreadResponse({ id, projectId: "p1" }),
    );
  });
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, oldMigrations);
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "open-key",
    listedScene("Legacy A"),
  );
  plugin(host.bb);
  let current = host;
  try {
    const rpc = host.harness.behavior.callRpc;
    expect(await rpc("boards", "open-key")).toEqual([]);
    expect(
      db.prepare("SELECT state FROM board_legacy WHERE key='open-key'").get(),
    ).toEqual({ state: "pending" });
    const chosen = await createMap(host.harness, "other", "Chosen B");
    await rpc("openBoard", {
      thread: "open-key",
      board: chosen.id,
      generation: 5,
    });
    expect(await rpc("boardFor", "open-key")).toBe(chosen.id);
    mode = "ok";
    current = await host.harness.lifecycle.reload(plugin);
    let legacyBoard = "";
    await vi.waitFor(async () => {
      const fresh = current.bb.storage.database();
      const row = fresh
        .prepare("SELECT state,board FROM board_legacy WHERE key='open-key'")
        .get() as { state: string; board: string };
      expect(row.state).toBe("migrated");
      legacyBoard = row.board;
    });
    expect(legacyBoard).not.toBe(chosen.id);
    const fresh = current.bb.storage.database();
    expect(
      fresh
        .prepare(
          "SELECT board,generation FROM board_bindings WHERE thread='open-key'",
        )
        .get(),
    ).toEqual({ board: chosen.id, generation: 5 });
    const boards = (await current.harness.behavior.callRpc(
      "boards",
      "open-key",
    )) as { id: string; name: string; selected: boolean; generation: number }[];
    expect(boards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: legacyBoard,
          name: "Legacy A",
          selected: false,
        }),
        expect.objectContaining({
          id: chosen.id,
          name: "Chosen B",
          selected: true,
        }),
      ]),
    );
    expect(boards).toHaveLength(2);
    expect(await current.harness.behavior.callRpc("boardFor", "open-key")).toBe(
      chosen.id,
    );
    expect(
      boardScene.parse(
        await current.harness.behavior.callRpc("read", {
          thread: "open-key",
          board: legacyBoard,
        }),
      ),
    ).toMatchObject({ boardId: legacyBoard, title: "Legacy A" });
    expect(
      boardScene.parse(
        await current.harness.behavior.callRpc("read", {
          thread: "open-key",
          board: chosen.id,
        }),
      ),
    ).toMatchObject({ boardId: chosen.id });
    await expect(
      current.harness.behavior.callRpc("read", {
        thread: "open-key",
        board: "open-key",
      }),
    ).rejects.toThrow(/unavailable/);
    const trace = await current.harness.behavior.callRpc("startTrace", {
      thread: "open-key",
      board: chosen.id,
      panel: crypto.randomUUID(),
    });
    await current.harness.behavior.callRpc("stopTrace", {
      thread: "open-key",
      board: chosen.id,
      session: (trace as { session: string }).session,
    });
  } finally {
    await current.harness.lifecycle.dispose();
  }
});

test("operations wait for an in-flight asynchronous migration barrier", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "p1" }),
      list: async ({ threadIds }: { threadIds?: string[] }) => {
        await gate;
        return (threadIds ?? ["wait-key"]).map((id) =>
          makeThreadResponse({ id, projectId: "p1" }),
        );
      },
    }),
  });
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, oldMigrations);
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "wait-key",
    listedScene("Waiting map"),
  );
  plugin(host.bb);
  try {
    let finished = false;
    const pending = host.harness.behavior
      .callRpc("boards", "new-thread")
      .then((list) => {
        finished = true;
        return list as { name: string }[];
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finished).toBe(false);
    release();
    const list = await pending;
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("Waiting map");
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("deleting a migrated map does not re-import it after restart", async () => {
  const mode = { list: true };
  let host = legacyHost(async ({ threadIds }) =>
    mode.list
      ? (threadIds ?? ["keep-deleted"]).map((id) =>
          makeThreadResponse({ id, projectId: "p1" }),
        )
      : [],
  );
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, oldMigrations);
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "keep-deleted",
    listedScene("Deleted once"),
  );
  plugin(host.bb);
  try {
    let boards: { id: string }[] = [];
    await vi.waitFor(async () => {
      boards = (await host.harness.behavior.callRpc(
        "boards",
        "keep-deleted",
      )) as { id: string }[];
      expect(boards).toHaveLength(1);
    });
    const boardId = boards[0].id;
    await host.harness.behavior.callRpc("deleteBoard", {
      thread: "keep-deleted",
      board: boardId,
    });
    mode.list = false;
    host = await host.harness.lifecycle.reload(plugin);
    expect(
      await host.harness.behavior.callRpc("boards", "keep-deleted"),
    ).toEqual([]);
    await expect(
      host.harness.behavior.callRpc("read", {
        thread: "keep-deleted",
        board: boardId,
      }),
    ).rejects.toThrow(/unavailable/);
    expect(
      host.bb.storage
        .database()
        .prepare(
          "SELECT state,board FROM board_legacy WHERE key='keep-deleted'",
        )
        .get(),
    ).toEqual({ state: "migrated", board: boardId });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a migrated map with an old running run and a completed latest run is deletable after restart", async () => {
  const host = legacyHost(async ({ threadIds }) =>
    (threadIds ?? ["stale-runs"]).map((id) =>
      makeThreadResponse({ id, projectId: "p1" }),
    ),
  );
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, oldMigrations);
  db.prepare("INSERT INTO scenes VALUES(?,?)").run(
    "stale-runs",
    listedScene("Stale runs"),
  );
  const insert = db.prepare(
    "INSERT INTO runs(id,board,request,project,worker,title,targets,created,state) VALUES(?,?,?,?,?,?,?,?,?)",
  );
  insert.run(
    "00000000-0000-4000-8000-000000000501",
    "stale-runs",
    "r1",
    "p1",
    "worker",
    "Old",
    "[]",
    10,
    "running",
  );
  insert.run(
    "00000000-0000-4000-8000-000000000502",
    "stale-runs",
    "r2",
    "p1",
    "worker",
    "Latest",
    "[]",
    20,
    "complete",
  );
  plugin(host.bb);
  let current = host;
  try {
    let board = "";
    await vi.waitFor(async () => {
      const fresh = current.bb.storage.database();
      const row = fresh
        .prepare("SELECT state,board FROM board_legacy WHERE key='stale-runs'")
        .get() as { state: string; board: string };
      expect(row.state).toBe("migrated");
      board = row.board;
    });
    current = await host.harness.lifecycle.reload(plugin);
    const fresh = current.bb.storage.database();
    expect(
      fresh.prepare("SELECT board,state,worker FROM runs ORDER BY rowid").all(),
    ).toEqual([
      { board, state: "running", worker: "worker" },
      { board, state: "complete", worker: "worker" },
    ]);
    await expect(
      current.harness.behavior.callRpc("deleteBoard", {
        thread: "stale-runs",
        board,
      }),
    ).resolves.toBeNull();
    await expect(
      current.harness.behavior.callRpc("read", {
        thread: "stale-runs",
        board,
      }),
    ).rejects.toThrow(/unavailable/);
  } finally {
    await current.harness.lifecycle.dispose();
  }
});
