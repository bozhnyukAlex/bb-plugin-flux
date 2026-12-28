import { randomUUID } from "node:crypto";

import { type BbPluginApi, defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { vectors } from "../shared/examples/vectors";
import { type Patch, patch } from "../shared/scene";
import { voicePreferences } from "../shared/voice-settings";
import { material, memoryCommand, thread } from "../shared/work";
import { registerBrowser } from "./browser";
import { registerConversation } from "./conversation";
import { board, type HistoryStep, historyStep, sceneStore } from "./history";
import { createWork, workContract } from "./work";
export const rpcContract = defineRpcContract({
  ...workContract,
  voiceSettings: {
    input: z.null(),
    output: z.strictObject({
      configured: z.boolean(),
      preferences: voicePreferences,
    }),
  },
  saveVoiceSettings: { input: voicePreferences, output: z.null() },
  read: { input: thread, output: board },
  patch: {
    input: z.strictObject({ threadId: thread, edit: patch }),
    output: board,
  },
  history: {
    input: z.strictObject({ threadId: thread, edit: historyStep }),
    output: board,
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
  const { read, state, commit, remove } = sceneStore(bb.storage);
  bb.events.on("thread.deleted", ({ thread }) => remove(thread.id));
  const work = createWork(bb);
  registerBrowser(bb, read);
  const voice = registerConversation(bb);

  function write(threadId: string, edit: Patch | HistoryStep) {
    if ("addAnnotations" in edit)
      for (const group of edit.addAnnotations ?? [])
        for (const p of group.parts) {
          if (
            p.kind === "note" &&
            p.source.startsWith("memory:") &&
            !work.read(threadId, p.source.slice(7)).body.includes(p.quote)
          )
            throw Error("Quote does not match the saved material.");
        }
    const next = commit(threadId, edit);
    if (next.rev === edit.rev) return next;
    bb.realtime.publish("change:" + threadId, {
      rev: next.rev,
      speak: "say" in edit && Boolean(edit.say),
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
    ...work.rpc,
    ...voice,
    read: async (threadId) => state(threadId),
    history: async ({ threadId, edit }) => write(threadId, edit),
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
        name: "remember",
        summary: "Store a sourced material outside map history",
        usage: "bb flux remember '<JSON>'",
      },
      {
        name: "memory",
        summary: "Find or read this map’s materials",
        usage: "bb flux memory [query] | memory --id ID [offset]",
      },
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
      if (cmd === "remember" && argv.length === 2) {
        const id = work.publish(
          threadId,
          threadId,
          "agent",
          material.parse(JSON.parse(arg)),
        );
        return { exitCode: 0, stdout: JSON.stringify({ id }) };
      }
      if (cmd === "memory") {
        const result = work.memory(
          threadId,
          memoryCommand.parse(
            arg === "--id"
              ? { action: "read", id: argv[2], offset: Number(argv[3] ?? 0) }
              : { action: "search", query: arg, offset: Number(argv[2] ?? 0) },
          ),
        );
        return { exitCode: 0, stdout: JSON.stringify(result) };
      }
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
