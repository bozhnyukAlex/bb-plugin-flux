import { registerBrowser } from "./browser";
import { randomUUID } from "node:crypto";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { apply, empty, patch, scene, type Patch } from "./scene";
import { vectors } from "./vectors";

const thread = z.string().regex(/^[A-Za-z0-9_-]{1,120}$/);
export const rpcContract = defineRpcContract({
  read: { input: thread, output: scene },
  patch: {
    input: z.strictObject({ threadId: thread, edit: patch }),
    output: scene,
  },
  frame: {
    input: z.strictObject({
      threadId: thread,
      ticket: z.uuid(),
      png: z
        .string()
        .max(2500000)
        .regex(/^iVBORw0KGgo[A-Za-z0-9+/=]+$/),
    }),
    output: z.null(),
  },
});

export default function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    "CREATE TABLE scenes (thread TEXT PRIMARY KEY, body TEXT NOT NULL)",
  ]);
  const get = db.prepare<[string], { body: string }>(
    "SELECT body FROM scenes WHERE thread=?",
  );
  const save = db.prepare(
    "INSERT OR REPLACE INTO scenes(thread,body) VALUES (?,?)",
  );
  const remove = db.prepare("DELETE FROM scenes WHERE thread=?");
  bb.events.on("thread.deleted", ({ thread }) => {
    remove.run(thread.id);
  });

  function read(threadId: string) {
    const row = get.get(threadId);
    return row ? scene.parse(JSON.parse(row.body)) : empty;
  }
  registerBrowser(bb, read);
  const commit = db.transaction((threadId: string, edit: Patch) => {
    const next = apply(read(threadId), edit);
    save.run(threadId, JSON.stringify(next));
    return next;
  });
  function write(threadId: string, edit: Patch) {
    const next = commit(threadId, edit);
    bb.realtime.publish("change:" + threadId, {
      rev: next.rev,
      speak: Boolean(edit.say),
    });
    return next;
  }

  // The visible panel renders its own SVG. No screen capture, no stored images.
  const pending = new Map<
    string,
    { threadId: string; finish: (png?: string) => void }
  >();
  function snapshot(threadId: string) {
    return new Promise<string>((resolve, reject) => {
      const ticket = randomUUID();
      const timer = setTimeout(() => finish(), 5000);
      function finish(png?: string) {
        clearTimeout(timer);
        pending.delete(ticket);
        if (png) resolve(png);
        else
          reject(
            Error("No snapshot received. Open the Flux tab in this thread."),
          );
      }
      pending.set(ticket, { threadId, finish });
      bb.realtime.publish("capture:" + threadId, ticket);
    });
  }
  bb.onDispose(() => {
    for (const task of pending.values()) task.finish();
  });
  bb.rpc.register(rpcContract, {
    read: async (threadId) => read(threadId),
    patch: async ({ threadId, edit }) => write(threadId, edit),
    frame: async ({ threadId, ticket, png }) => {
      const task = pending.get(ticket);
      if (task?.threadId === threadId) task.finish(png);
      return null;
    },
  });
  bb.cli.register({
    name: "flux",
    summary: "Manage the shared canvas for this thread. See the Flux skill.",
    commands: [
      {
        name: "vector",
        summary:
          "List vector examples or pass an ID to get the full node as JSON",
        usage: "bb flux vector [id]",
      },
      {
        name: "read",
        summary: "Read the scene and its revision as JSON",
        usage: "bb flux read",
      },
      {
        name: "patch",
        summary: "Edit objects by ID",
        usage: 'bb flux patch \'{"rev":1,"move":[{"id":"api","x":20,"y":0}]}\'',
      },
      {
        name: "snapshot",
        summary: "Capture the visible map as a Base64-encoded PNG",
        usage: "bb flux snapshot | base64 -D > scene.png",
      },
    ],
    async run(argv, ctx) {
      const threadId = thread.parse(ctx.threadId);
      const [cmd, arg] = argv;
      if (cmd === "vector" && argv.length <= 2) {
        const result = arg
          ? vectors.find((v) => v.id === arg)
          : vectors.map(({ id, title, detail }) => ({ id, title, detail }));
        if (!result)
          return {
            exitCode: 1,
            stderr:
              "Unknown example " +
              arg +
              ". Run bb flux vector to list examples.",
          };
        return { exitCode: 0, stdout: JSON.stringify(result) };
      }
      if (cmd === "read" && argv.length === 1)
        return { exitCode: 0, stdout: JSON.stringify(read(threadId)) };
      if (cmd === "patch" && argv.length === 2) {
        const s = write(threadId, patch.parse(JSON.parse(arg)));
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            rev: s.rev,
            nodes: s.nodes.length,
            links: s.links.length,
          }),
        };
      }
      if (cmd === "snapshot" && argv.length === 1)
        return { exitCode: 0, stdout: await snapshot(threadId) };
      return {
        exitCode: 1,
        stderr: "bb flux read | patch '<JSON>' | snapshot | vector [id]",
      };
    },
  });
}
