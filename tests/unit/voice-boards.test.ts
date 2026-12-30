import { setImmediate } from "node:timers/promises";

import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { recording, traceRow } from "../../src/shared/trace";
import {
  defaultPreferences,
  voiceChoice,
} from "../../src/shared/voice-settings";
import { createMap, threadSdk } from "../maps";

const sessions: Record<string, unknown>[] = [];
const sockets: Provider[] = [];
const offer = JSON.stringify({ type: "offer", sdp: "test-offer" });
const connected = JSON.stringify({ type: "connected" });
const key = "test-only-secret";

class Provider {
  static OPEN = 1;
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor(
    readonly url: string,
    readonly init: { headers: Record<string, string> },
  ) {
    sockets.push(this);
  }
  close() {
    this.readyState = 3;
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  emit(type: string, fields: Record<string, unknown> = {}) {
    this.onmessage?.({ data: JSON.stringify({ type, ...fields }) });
  }
  outputs() {
    return this.sent.flatMap((m) => {
      const item = m.item as
        { type?: string; call_id?: string; output?: string } | undefined;
      return item?.type === "function_call_output"
        ? [{ callId: item.call_id, output: item.output ?? "" }]
        : [];
    });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  sessions.length = 0;
  sockets.length = 0;
});

async function setup() {
  vi.stubGlobal("WebSocket", Provider);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("Authorization")).toBe(
      "Bearer " + key,
    );
    if (init.body instanceof FormData) {
      sessions.push(JSON.parse(String(init.body.get("session"))));
      return new Response("test-answer", {
        headers: {
          Location: "https://api.openai.com/v1/realtime/calls/rtc_test",
        },
      });
    }
    expect(url).toBe("https://api.openai.com/v1/live/sessions");
    const { session } = JSON.parse(String(init.body));
    sessions.push(session);
    return Response.json({
      session: { id: "live_test" },
      transport: { sdp: "test-answer" },
    });
  });
  const projects: Record<string, string> = {
    t1: "p1",
    t2: "p1",
    other: "p1",
  };
  const host = createFakePluginHost({
    pluginId: "flux",
    settings: { openaiApiKey: key },
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          id: threadId,
          projectId:
            threadId === "foreign" ? "p2" : (projects[threadId] ?? "p1"),
        }),
      list: async ({ threadIds }: { threadIds?: string[] } = {}) =>
        (threadIds ?? []).map((id) =>
          makeThreadResponse({
            id,
            projectId: id === "foreign" ? "p2" : (projects[id] ?? "p1"),
          }),
        ),
    }),
  });
  plugin(host.bb);
  const h = host.harness;
  const rpc = h.behavior.callRpc;
  let current = { ...defaultPreferences };
  const A = await createMap(h, "t1", "A");
  const B = await createMap(h, "t2", "B");
  const seed = async (thread: string, boardId: string, title: string) =>
    board.parse(
      await rpc("patch", {
        thread,
        board: boardId,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "seed",
              kind: "service",
              title,
              color: "ice",
              x: 0,
              y: 0,
            },
          ],
        },
      }),
    );
  await seed("t1", A.id, "A seed");
  await seed("t2", B.id, "B seed SECRET_B_9281");
  async function open(
    thread: string,
    trace?: { board: string; panel: string; session: string },
  ) {
    const client = await h.behavior.experimental_openWebSocket(
      "/conversation?" +
        new URLSearchParams(voiceChoice(current)).toString() +
        (thread ? "&thread=" + thread : ""),
    );
    await client.receive(
      JSON.stringify({
        ...JSON.parse(offer),
        ...(trace ? { trace: { ...trace, call: crypto.randomUUID() } } : {}),
      }),
    );
    await setImmediate();
    if (!client.closeCalls.length) {
      expect(JSON.parse(String(client.sent[0]))).toEqual({
        type: "answer",
        sdp: "test-answer",
      });
      await client.receive(connected);
      sockets.at(-1)!.onopen!();
    }
    return client;
  }
  return {
    h,
    rpc,
    A,
    B,
    open,
    async choose(
      model: "gpt-realtime-2.1" | "gpt-live-1.2",
      mode: "audio" | "canvas" | "agents",
    ) {
      const saved = {
        ...defaultPreferences,
        model,
        mode,
        snapshots: true,
      };
      current = saved;
      await rpc("saveVoiceSettings", saved);
      return saved;
    },
  };
}

function emitTool(
  api: Provider,
  live: boolean,
  calls: { name: string; callId: string; args: object }[],
  sequence: number,
) {
  if (live) {
    const id = "d" + sequence;
    api.emit("response.event", {
      delegation_id: id,
      event_id: "created" + sequence,
      event: { type: "response.created", response: { id: "r" + sequence } },
    });
    for (const [i, call] of calls.entries())
      api.emit("response.event", {
        delegation_id: id,
        event_id: "item" + sequence + i,
        event: {
          type: "response.output_item.done",
          item: {
            type: "function_call",
            name: call.name,
            call_id: call.callId,
            arguments: JSON.stringify(call.args),
          },
        },
      });
    api.emit("response.event", {
      delegation_id: id,
      event_id: "done" + sequence,
      event: {
        type: "response.completed",
        response: { id: "r" + sequence, status: "completed" },
      },
    });
  } else {
    api.emit("response.created", { response: { id: "r" + sequence } });
    for (const call of calls)
      api.emit("response.output_item.done", {
        response_id: "r" + sequence,
        item: {
          type: "function_call",
          name: call.name,
          call_id: call.callId,
          arguments: JSON.stringify(call.args),
        },
      });
    api.emit("response.done", {
      response: { id: "r" + sequence, status: "completed" },
    });
  }
}

async function outputsAfter(api: Provider, previous: number, count: number) {
  await vi.waitFor(() =>
    expect(api.outputs().length).toBeGreaterThanOrEqual(previous + count),
  );
  return api.outputs().slice(previous);
}

test.each([
  ["gpt-realtime-2.1", "canvas"],
  ["gpt-realtime-2.1", "agents"],
  ["gpt-live-1.2", "canvas"],
  ["gpt-live-1.2", "agents"],
] as const)(
  "voice %s / %s declares board tools and reaches another map through saved data",
  async (model, mode) => {
    const { h, rpc, A, B, choose, open } = await setup();
    try {
      await choose(model, mode);
      const client = await open("t1");
      const live = model === "gpt-live-1.2";
      const api = sockets[0];
      const session = sessions.at(-1) as {
        instructions?: string;
        delegation?: { responses: { instructions: string; tools: object[] } };
        tools?: object[];
      };
      const tools = (
        live ? session.delegation!.responses.tools : session.tools!
      ) as {
        name: string;
        parameters: {
          properties: Record<string, unknown>;
          required: string[];
        };
      }[];
      const instructions = live
        ? session.delegation!.responses.instructions
        : session.instructions!;
      expect(instructions).toContain("boardId");
      const canvasTool = tools.find((t) => t.name === "canvas")!;
      expect(canvasTool.parameters.properties).toHaveProperty("boardId");
      expect(canvasTool.parameters.required).toContain("boardId");
      expect(canvasTool.parameters.properties.action).toBeTruthy();
      expect(JSON.stringify(canvasTool.parameters)).toContain('"list"');
      for (const name of [
        "edit_graph",
        "update_objects",
        "annotate",
        "draw_vector",
        "organize",
        "memory",
        "tasks",
      ]) {
        if (name === "tasks" && mode === "canvas") continue;
        const tool = tools.find((t) => t.name === name);
        if (!tool) continue;
        expect(tool.parameters.properties).toHaveProperty("boardId");
        expect(tool.parameters.required).toContain("boardId");
      }
      await client.receive(
        JSON.stringify({
          type: "view",
          version: 1,
          text: JSON.stringify({ boardId: A.id, sceneRevision: 1 }),
        }),
      );
      const commands = () =>
        client.sent
          .map((s) => JSON.parse(String(s)))
          .filter((m) => m.type === "command");
      let seq = 0;
      let seen = 0;
      // list works without panel dispatch.
      emitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "list",
            args: { action: "list", boardId: A.id, targets: [], option: "" },
          },
        ],
        ++seq,
      );
      let out = await outputsAfter(api, seen, 1);
      seen += 1;
      const parsed = JSON.parse(out[0].output);
      expect(parsed.ok).toBe(true);
      expect(parsed.boards).toHaveLength(2);
      expect(parsed.boards).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: A.id, selected: true }),
          expect.objectContaining({ id: B.id, selected: false }),
        ]),
      );
      expect(commands()).toHaveLength(0);

      // Inspect B through saved data: marker comes from the saved scene.
      emitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "inspectB",
            args: {
              action: "inspect",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        ++seq,
      );
      out = await outputsAfter(api, seen, 1);
      seen += 1;
      const inspectText = out[0].output;
      expect(JSON.parse(inspectText)).toMatchObject({
        ok: true,
        boardId: B.id,
        rev: 1,
      });
      expect(inspectText).toContain("SECRET_B_9281");
      expect(commands()).toHaveLength(0);

      // Snapshots of a hidden map are refused and never request a panel image.
      emitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "snapB",
            args: {
              action: "snapshot",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        ++seq,
      );
      out = await outputsAfter(api, seen, 1);
      seen += 1;
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/visible panel/),
      });
      expect(commands()).toHaveLength(0);

      // A and B edits in one response use the same local node ID and revision;
      // A goes to the panel, B to saved data, with separate results.
      emitTool(
        api,
        live,
        [
          {
            name: "edit_graph",
            callId: "editA",
            args: {
              boardId: A.id,
              nodes: [
                {
                  id: "same",
                  template: "service",
                  title: "A same",
                  placement: { x: 40, y: 40 },
                },
              ],
            },
          },
          {
            name: "edit_graph",
            callId: "editB",
            args: {
              boardId: B.id,
              nodes: [
                {
                  id: "same",
                  template: "service",
                  title: "B same",
                  placement: { x: 40, y: 40 },
                },
              ],
            },
          },
        ],
        ++seq,
      );
      await vi.waitFor(() => expect(commands()).toHaveLength(1));
      const command = commands()[0];
      // The fake panel applies A's command locally before acknowledging.
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 1,
          nodes: [
            {
              id: "same",
              kind: "service",
              title: "A same",
              color: "ice",
              x: 40,
              y: 40,
            },
          ],
        },
      });
      await client.receive(
        JSON.stringify({
          type: "result",
          id: command.id,
          text: JSON.stringify({ ok: true, boardId: A.id, rev: 2 }),
        }),
      );
      out = await outputsAfter(api, seen, 2);
      seen += 2;
      const byCall = new Map(out.map((o) => [o.callId, o.output]));
      expect(JSON.parse(byCall.get("editA")!)).toMatchObject({
        ok: true,
        boardId: A.id,
        rev: 2,
      });
      expect(JSON.parse(byCall.get("editB")!)).toMatchObject({
        ok: true,
        boardId: B.id,
        rev: 2,
      });
      const sceneA = board.parse(
        await rpc("read", { thread: "t1", board: A.id }),
      );
      const sceneB = board.parse(
        await rpc("read", { thread: "t1", board: B.id }),
      );
      expect(sceneA.nodes.map((n) => n.title)).toContain("A same");
      expect(sceneB.nodes.map((n) => n.title)).toContain("B same");
      expect(sceneA.nodes.map((n) => n.title)).not.toContain("B same");
      expect(sceneB.nodes.map((n) => n.title)).not.toContain("A same");

      // A B failure stays independent from A's dispatch in the same response.
      emitTool(
        api,
        live,
        [
          {
            name: "edit_graph",
            callId: "editA2",
            args: {
              boardId: A.id,
              nodes: [
                {
                  id: "second",
                  template: "service",
                  title: "A second",
                  placement: { x: 200, y: 40 },
                },
              ],
            },
          },
          {
            name: "update_objects",
            callId: "badB",
            args: {
              boardId: B.id,
              objects: [{ id: "missing", title: "bad" }],
            },
          },
        ],
        ++seq,
      );
      await vi.waitFor(() => expect(commands()).toHaveLength(2));
      const secondCommand = commands()[1];
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 2,
          nodes: [
            {
              id: "second",
              kind: "service",
              title: "A second",
              color: "ice",
              x: 200,
              y: 40,
            },
          ],
        },
      });
      await client.receive(
        JSON.stringify({
          type: "result",
          id: secondCommand.id,
          text: JSON.stringify({ ok: true, boardId: A.id, rev: 3 }),
        }),
      );
      out = await outputsAfter(api, seen, 2);
      seen += 2;
      const byCall2 = new Map(out.map((o) => [o.callId, o.output]));
      expect(JSON.parse(byCall2.get("editA2")!)).toMatchObject({ ok: true });
      expect(JSON.parse(byCall2.get("badB")!)).toMatchObject({
        ok: false,
        error: expect.any(String),
      });
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("voice B requests do not leak into A's recording and thread identity is required even without recording", async () => {
  const { h, rpc, A, B, choose, open } = await setup();
  try {
    await choose("gpt-realtime-2.1", "canvas");
    // Missing thread identity closes before reaching the provider.
    const missing = await h.behavior.experimental_openWebSocket(
      "/conversation?" +
        new URLSearchParams(
          voiceChoice({
            ...defaultPreferences,
            mode: "canvas",
            snapshots: true,
          }),
        ),
    );
    await missing.receive(offer);
    await setImmediate();
    expect(missing.closeCalls).toHaveLength(1);
    expect(sockets).toHaveLength(0);

    const panel = crypto.randomUUID();
    const trace = recording.parse(
      await rpc("startTrace", { thread: "t1", board: A.id, panel }),
    );
    const client = await open("t1", trace);
    const api = sockets[0];
    await client.receive(
      JSON.stringify({
        type: "view",
        version: 1,
        text: JSON.stringify({ boardId: A.id, sceneRevision: 1 }),
      }),
    );
    emitTool(
      api,
      false,
      [
        {
          name: "canvas",
          callId: "b-inspect",
          args: {
            action: "inspect",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
        {
          name: "edit_graph",
          callId: "b-edit",
          args: {
            boardId: B.id,
            nodes: [
              {
                id: "hidden",
                template: "service",
                title: "SECRET_B_PAYLOAD_4411",
                placement: { x: 0, y: 0 },
              },
            ],
          },
        },
      ],
      1,
    );
    const out = await outputsAfter(api, 0, 2);
    expect(JSON.parse(out[0].output)).toMatchObject({
      ok: true,
      boardId: B.id,
    });
    expect(JSON.parse(out[1].output)).toMatchObject({
      ok: true,
      boardId: B.id,
    });
    await client.close();
    await rpc("stopTrace", {
      thread: "t1",
      board: A.id,
      session: trace.session,
    });
    const rows = traceRow.array().parse(
      await rpc("trace", {
        thread: "t1",
        board: A.id,
        session: trace.session,
      }),
    );
    const detail = await Promise.all(
      rows.map((r) =>
        rpc("traceEvent", {
          thread: "t1",
          board: A.id,
          session: trace.session,
          seq: r.seq,
        }),
      ),
    );
    const raw = JSON.stringify(detail);
    expect(raw).not.toContain("SECRET_B");
    expect(raw).not.toContain("SECRET_B_PAYLOAD_4411");
    expect(raw).not.toContain(B.id);
    expect(raw).not.toContain("b-inspect");
    expect(raw).not.toContain("b-edit");
    // A foreign-project thread identity cannot reach B either.
    const foreign = await h.behavior.experimental_openWebSocket(
      "/conversation?" +
        new URLSearchParams(
          voiceChoice({
            ...defaultPreferences,
            mode: "canvas",
            snapshots: true,
          }),
        ).toString() +
        "&thread=foreign",
    );
    await foreign.receive(offer);
    await setImmediate();
    expect(foreign.closeCalls).toHaveLength(0);
    expect(JSON.parse(String(foreign.sent[0]))).toMatchObject({
      type: "answer",
    });
    await foreign.receive(connected);
    const foreignApi = sockets.at(-1)!;
    foreignApi.onopen!();
    await foreign.receive(
      JSON.stringify({
        type: "view",
        version: 1,
        text: JSON.stringify({ boardId: A.id, sceneRevision: 1 }),
      }),
    );
    emitTool(
      foreignApi,
      false,
      [
        {
          name: "canvas",
          callId: "foreignB",
          args: {
            action: "inspect",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      2,
    );
    const foreignOut = await outputsAfter(foreignApi, 0, 1);
    expect(JSON.parse(foreignOut[0].output)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/unavailable/),
    });
  } finally {
    await h.lifecycle.dispose();
  }
});
