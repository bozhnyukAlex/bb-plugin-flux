import { setImmediate } from "node:timers/promises";

import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { models, voicesFor } from "../../src/shared/conversation";
import {
  defaultPreferences,
  voiceChoice,
} from "../../src/shared/voice-settings";
import { createMap, threadSdk } from "../maps";

const sessions: object[] = [];
const offer = JSON.stringify({ type: "offer", sdp: "test-offer" });
const connected = JSON.stringify({ type: "connected" });
const key = "test-only-secret";
const path = "/conversation?model=gpt-realtime-2.1&voice=marin";
const sockets: Provider[] = [];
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
}

async function setup(secret = key, sdk = threadSdk()) {
  vi.stubGlobal("WebSocket", Provider);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("Authorization")).toBe(
      "Bearer " + key,
    );
    if (init.body instanceof FormData) {
      expect(url).toBe("https://api.openai.com/v1/realtime/calls");
      expect(init.body.get("sdp")).toBe("test-offer");
      sessions.push(JSON.parse(String(init.body.get("session"))));
      return new Response("test-answer", {
        headers: {
          Location: "https://api.openai.com/v1/realtime/calls/rtc_test",
        },
      });
    }
    expect(url).toBe("https://api.openai.com/v1/live/sessions");
    const { session, transport } = JSON.parse(String(init.body));
    expect(transport).toEqual({ type: "webrtc", sdp: "test-offer" });
    sessions.push(session);
    return Response.json({
      session: { id: "live_test" },
      transport: { sdp: "test-answer" },
    });
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    settings: { openaiApiKey: secret },
    sdk,
  });
  plugin(host.bb);
  const h = host.harness;
  const { id: boardId } = await createMap(h, "map");
  return {
    ...h,
    boardId,
    async open(route: string) {
      const local = route.includes("thread=") ? route : route + "&thread=map";
      const client = await h.behavior.experimental_openWebSocket(local);
      await client.receive(offer);
      await setImmediate();
      if (!client.closeCalls.length) {
        expect(JSON.parse(String(client.sent[0]))).toEqual({
          type: "answer",
          sdp: "test-answer",
        });
        await client.receive(connected);
      }
      return client;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sessions.length = 0;
  sockets.length = 0;
});

test("a missing key and unknown models fail before connecting", async () => {
  const h = await setup("");
  try {
    expect(await h.behavior.callRpc("voiceSettings", null)).toEqual({
      configured: false,
      preferences: defaultPreferences,
    });
    const missing = await h.open(path);
    expect(missing.sent.join("")).toContain("OpenAI API key");
    expect(missing.closeCalls).toHaveLength(1);
    const unknown = await h.open(path.replace("gpt-realtime-2.1", "other"));
    expect(unknown.closeCalls).toHaveLength(1);
    expect(sockets).toHaveLength(0);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("rejects unknown and Live-only voices before connecting to Realtime", async () => {
  const h = await setup();
  try {
    for (const voice of ["yomna", "unknown"]) {
      const client = await h.open(path.replace("marin", voice));
      expect(client.closeCalls).toHaveLength(1);
    }
    expect(sockets).toHaveLength(0);
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(models)(
  "passes each built-in voice and Russian style instructions to %s",
  async (model) => {
    const h = await setup();
    try {
      const voices = voicesFor(model);
      expect(new Set(voices).size).toBe(model === "gpt-live-1.2" ? 48 : 10);
      for (const voice of voices) {
        await h.behavior.callRpc("saveVoiceSettings", {
          ...defaultPreferences,
          model,
          voices: { ...defaultPreferences.voices, [model]: voice },
        });
        const client = await h.open(
          "/conversation?model=" + model + "&voice=" + voice,
        );
        const api = sockets.at(-1)!;
        api.onopen!();
        expect(JSON.stringify(sessions.at(-1))).not.toContain('"name":"draw"');
        expect(sessions.at(-1)).toMatchObject({
          instructions: expect.stringMatching(
            /нейтральное литературное русское произношение.*короткие паузы/,
          ),
          audio: { output: { voice } },
        });
        await client.close();
      }
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test.each(models)(
  "attaches once to the negotiated %s session without relaying audio",
  async (model) => {
    const h = await setup();
    try {
      await h.behavior.callRpc("saveVoiceSettings", {
        ...defaultPreferences,
        model,
      });
      const client = await h.open(path.replace(models[0], model));
      const [api] = sockets;
      const live = model === models[1];
      expect(api.url).toBe(
        live
          ? "wss://api.openai.com/v1/live/sessions/live_test/attach"
          : "wss://api.openai.com/v1/realtime?call_id=rtc_test",
      );
      expect(api.init.headers.Authorization).toBe("Bearer " + key);
      expect(sessions[0]).toMatchObject({
        model,
        audio: { output: { voice: "marin" } },
      });
      expect(JSON.stringify(sessions[0])).not.toContain("format");
      expect(JSON.stringify(sessions[0])).not.toContain("gpt-transcribe");
      expect(JSON.stringify(sessions[0])).not.toContain("shared whiteboard");
      if (!live)
        expect(sessions[0]).toMatchObject({
          type: "realtime",
          audio: { input: { turn_detection: { interrupt_response: true } } },
        });
      expect(client.sent).toHaveLength(1);
      api.onopen!();
      api.emit("session.input_audio.delta", { delta: "ignored" });
      api.emit("session.output_audio.delta", { delta: "ignored" });
      api.emit("input_audio_buffer.speech_started");
      expect(client.sent.map((x) => JSON.parse(String(x)))).toEqual([
        { type: "answer", sdp: "test-answer" },
        { type: "ready" },
        { type: "interrupt" },
      ]);
      expect(api.sent).toEqual([]);
      await client.receive('{"type":"end"}');
      if (live) {
        expect(api.sent).toEqual([{ type: "session.close" }]);
        api.emit("session.closed");
      }
      expect(api.readyState).toBe(3);
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("aborts pending negotiation when the panel disconnects", async () => {
  const h = await setup();
  try {
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      (_: string, init: RequestInit) =>
        new Promise((_, reject) => {
          signal = init.signal!;
          signal.addEventListener("abort", () => reject(signal!.reason));
        }),
    );
    const client = await h.behavior.experimental_openWebSocket(
      path + "&thread=map",
    );
    const pending = client.receive(offer);
    await vi.waitFor(() => expect(signal).toBeDefined());
    await client.close();
    await pending;
    expect(signal!.aborted).toBe(true);
    expect(sockets).toHaveLength(0);
    expect(client.sent).toHaveLength(0);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("rejects a second offer without creating a second paid session", async () => {
  const h = await setup();
  try {
    const client = await h.open(path);
    await client.receive(offer);
    expect(sessions).toHaveLength(1);
    expect(sockets).toHaveLength(1);
    expect(client.closeCalls).toHaveLength(1);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("HTTP errors never disclose the key or start a sideband", async () => {
  const h = await setup();
  try {
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { error: { code: "invalid_api_key", message: key } },
        { status: 401 },
      ),
    );
    const client = await h.open(path);
    expect(client.sent.join("")).toContain("rejected");
    expect(client.sent.join("")).not.toContain(key);
    expect(client.closeCalls).toHaveLength(1);
    expect(sockets).toHaveLength(0);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("provider failures are sanitized and never cause a second connection", async () => {
  const h = await setup();
  try {
    const client = await h.open(path);
    sockets[0].emit("error", {
      error: { code: "invalid_api_key", message: key },
    });
    expect(client.sent.join("")).toContain("rejected");
    expect(client.sent.join("")).not.toContain(key);
    expect(client.closeCalls).toHaveLength(1);
    expect(sockets).toHaveLength(1);
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(models)("an active %s call survives 30 minutes", async (model) => {
  const h = await setup();
  try {
    vi.useFakeTimers();
    const settings = { ...defaultPreferences, model };
    await h.behavior.callRpc("saveVoiceSettings", settings);
    const client = await h.open(
      "/conversation?" + new URLSearchParams(voiceChoice(settings)),
    );
    sockets[0].onopen!();
    for (let i = 0; i < 31; i++) {
      await client.receive(JSON.stringify({ type: "activity" }));
      vi.advanceTimersByTime(60000);
    }
    expect(client.closeCalls).toHaveLength(0);
    expect(sockets[0].readyState).toBe(1);
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("timeout and silence release the upstream socket", async () => {
  const h = await setup();
  try {
    vi.useFakeTimers();
    const first = await h.open(path);
    vi.advanceTimersByTime(16000);
    expect(first.closeCalls).toHaveLength(1);
    expect(sockets[0].readyState).toBe(3);
    const client = await h.open(path);
    sockets[1].onopen!();
    vi.advanceTimersByTime(299999);
    expect(client.closeCalls).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(client.sent.join("")).toContain("5 minutes of silence");
    expect(client.closeCalls).toHaveLength(1);
    expect(sockets[1].readyState).toBe(3);
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each([true, false])(
  "returns a tool result before the next response (Live = %s)",
  async (live) => {
    const h = await setup();
    try {
      await h.behavior.callRpc("saveVoiceSettings", {
        ...defaultPreferences,
        model: live ? models[1] : models[0],
        mode: "agents",
        snapshots: true,
      });
      const client = await h.open(
        (live ? path.replace("gpt-realtime-2.1", "gpt-live-1.2") : path) +
          "&access=on-warning&work=agents",
      );
      const [api] = sockets;
      api.onopen!();
      const tools = [
        { name: "canvas" },
        {
          name: "edit_graph",
          parameters: { type: "object", additionalProperties: false },
        },
        {
          name: "update_objects",
          parameters: { type: "object", additionalProperties: false },
        },
        { name: "draw_vector" },
        { name: "annotate" },
        { name: "organize" },

        {
          name: "memory",
          parameters: { type: "object", additionalProperties: false },
        },
        {
          name: "tasks",
          parameters: { type: "object", additionalProperties: false },
        },
      ];
      const instructions = expect.stringMatching(
        /shared whiteboard.*first useful relationship.*materialId.*first picture/,
      );
      expect(sessions[0]).toMatchObject(
        live
          ? { instructions, delegation: { responses: { tools, instructions } } }
          : { tools, instructions },
      );
      await client.receive(
        JSON.stringify({
          type: "view",
          version: 7,
          text: JSON.stringify({ boardId: h.boardId, sceneRevision: 1 }),
        }),
      );
      expect(api.sent[0].type).toBe(
        live ? "session.thinking.append" : "conversation.item.create",
      );
      const emit = (type: string, fields: object) =>
        live
          ? api.emit("response.event", {
              delegation_id: "d",
              event_id: "event_" + type,
              event: { type, ...fields },
            })
          : api.emit(type, { ...fields, response_id: "r" });
      const command = { action: "snapshot", targets: [], option: "" };
      const png = "iVBORw0KGgo" + "A".repeat(2400000) + "=";
      emit("response.created", { response: { id: "r" } });
      for (let i = 0; i < 2; i++)
        emit("response.output_item.done", {
          item: {
            type: "function_call",
            name: "canvas",
            call_id: "read",
            arguments: JSON.stringify({ ...command, boardId: h.boardId }),
          },
        });
      expect(client.sent.length).toBe(2);
      emit(live ? "response.completed" : "response.done", {
        response: { id: "r", status: "completed", output: [] },
      });
      if (live) {
        // Replayed completion while the panel is still working.
        emit("response.completed", {
          response: { id: "r", status: "completed" },
        });
      }
      expect(client.sent.length).toBe(3);
      const msg = JSON.parse(String(client.sent[2]));
      expect(msg).toMatchObject({ type: "command", version: 7, command });
      await client.receive(
        JSON.stringify({ type: "result", id: "other", text: "invalid" }),
      );
      expect(api.sent.length).toBe(1);
      await client.receive(
        JSON.stringify({
          type: "result",
          id: msg.id,
          text: "ok",
          image: png,
        }),
      );
      const create = live ? "response.item.create" : "conversation.item.create";
      expect(api.sent.slice(1)).toMatchObject([
        {
          type: create,
          item: { type: "function_call_output", call_id: "read", output: "ok" },
        },
        {
          type: create,
          item: {
            type: "message",
            content: [
              {
                type: "input_image",
                image_url: "data:image/png;base64," + png,
              },
            ],
          },
        },
        { type: "response.create" },
      ]);
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("rejects images without permission and discards a route after the view changes", async () => {
  const h = await setup();
  try {
    await h.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      mode: "canvas",
    });
    const client = await h.open(path + "&access=map&work=memory");
    expect(sessions[0]).toMatchObject({
      instructions: expect.stringMatching(
        /materialId.*cannot start, message or stop/,
      ),
    });
    expect(JSON.stringify(sessions[0])).not.toContain("send_message");
    const [api] = sockets;
    api.onopen!();

    const view = (version: number) =>
      client.receive(
        JSON.stringify({
          type: "view",
          version,
          text: JSON.stringify({ boardId: h.boardId, sceneRevision: 1 }),
        }),
      );
    await view(1);
    for (const action of ["snapshot", "trace"]) {
      api.emit("response.created", { response: { id: action } });
      if (action === "trace") await view(2);
      api.emit("response.output_item.done", {
        response_id: action,
        item: {
          type: "function_call",
          name: "canvas",
          call_id: action,
          arguments: JSON.stringify({
            action,
            targets: [],
            option: "",
            boardId: h.boardId,
          }),
        },
      });
      api.emit("response.done", {
        response: { id: action, status: "completed" },
      });
      await Promise.resolve();
    }
    expect(client.sent).toHaveLength(2);
    expect(JSON.stringify(api.sent)).toContain("Permission denied");
    expect(JSON.stringify(api.sent)).toContain("View changed");
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("settings keep the API key private and reject invalid combinations", async () => {
  const h = await setup();
  try {
    const saved = {
      ...defaultPreferences,
      mode: "agents",
      snapshots: true,
      voices: { "gpt-live-1.2": "yomna", "gpt-realtime-2.1": "ash" },
    };
    await h.behavior.callRpc("saveVoiceSettings", saved);
    expect(h.inspection.realtimeSignals.at(-1)).toMatchObject({
      channel: "voice-settings",
      payload: null,
    });
    for (const bad of [
      { mode: "other" },
      { snapshots: 1 },
      { voices: { ...saved.voices, "gpt-realtime-2.1": "yomna" } },
      { openaiApiKey: "new" },
    ]) {
      await expect(
        h.behavior.callRpc("saveVoiceSettings", { ...saved, ...bad }),
      ).rejects.toThrow();
    }
    expect(await h.behavior.callRpc("voiceSettings", null)).toEqual({
      configured: true,
      preferences: saved,
    });
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(models)(
  "saved canvas mode exposes memory and read-only task listing to %s",
  async (model) => {
    const h = await setup();
    try {
      const saved = { ...defaultPreferences, model, mode: "canvas" as const };
      const route = "/conversation?" + new URLSearchParams(voiceChoice(saved));
      await h.behavior.callRpc("saveVoiceSettings", saved);
      for (const url of [
        route.replace("memory", "agents"),
        route.replace("map", "on-warning"),
        route.replace("marin", "ash"),
      ]) {
        const stale = await h.open(url);
        expect(stale.sent.join("")).toContain("Voice settings changed");
      }
      expect(sockets).toHaveLength(0);
      const client = await h.open(route);
      const api = sockets[0];
      api.onopen!();
      const session = JSON.stringify(sessions.at(-1));
      expect(session).toContain('"name":"memory"');
      expect(session).toContain('"name":"tasks"');
      expect(session).toContain('"const":"list"');
      expect(session).not.toContain('"send_message"');
      expect(session).not.toContain('"snapshot"');
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("changes apply to the next call only and audio only never sends map data", async () => {
  const h = await setup();
  try {
    await h.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      snapshots: true,
    });
    const client = await h.open(path);
    sockets[0].onopen!();

    await h.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      mode: "agents",
      snapshots: true,
    });
    await client.receive(
      JSON.stringify({ type: "view", version: 1, text: "private map" }),
    );
    expect(sockets[0].sent).toHaveLength(0);
    expect(JSON.stringify(sockets[0].sent)).not.toContain("private map");
    await client.close();
    const next = await h.open(path + "&access=on-warning&work=agents");
    sockets[1].onopen!();
    expect(JSON.stringify(sessions[1])).toContain('"name":"tasks"');
    await next.close();
  } finally {
    await h.lifecycle.dispose();
  }
});
test.each([true, false])(
  "GPT-Live passes the independent executor and parallel flag (%s) to delegation",
  async (parallel) => {
    const h = await setup();
    try {
      const saved = {
        ...defaultPreferences,
        model: models[1],
        mode: "canvas" as const,
        executor: "test-executor",
        parallel,
      };
      await h.behavior.callRpc("saveVoiceSettings", saved);
      const client = await h.open(
        "/conversation?" + new URLSearchParams(voiceChoice(saved)),
      );
      expect(sessions[0]).toMatchObject({
        model: models[1],
        delegation: {
          responses: { model: "test-executor", parallel_tool_calls: parallel },
        },
      });
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);
test("a rejected executor fails the active delegation without substituting a model", async () => {
  const h = await setup();
  try {
    const saved = {
      ...defaultPreferences,
      model: models[1],
      mode: "canvas" as const,
      executor: "missing-executor",
    };
    await h.behavior.callRpc("saveVoiceSettings", saved);
    const client = await h.open(
      "/conversation?" + new URLSearchParams(voiceChoice(saved)),
    );
    sockets[0].onopen!();
    sockets[0].emit("response.event", {
      event: {
        type: "response.failed",
        response: { error: { code: "model_not_allowed" } },
      },
    });
    expect(client.sent.join("")).toContain("isn't available");
    expect(client.closeCalls).toHaveLength(1);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      delegation: { responses: { model: "missing-executor" } },
    });
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(models)(
  "only opt-in %s recordings persist transcripts, never SDP, audio or credentials",
  async (model) => {
    const h = await setup();
    const thread = "map",
      board = h.boardId,
      panel = crypto.randomUUID();
    try {
      await h.behavior.callRpc("saveVoiceSettings", {
        ...defaultPreferences,
        model,
      });
      const binding = (await h.behavior.callRpc("startTrace", {
        thread,
        board,
        panel,
      })) as { session: string };
      const client = await h.behavior.experimental_openWebSocket(
        path.replace(models[0], model) + "&thread=map",
      );
      await client.receive(
        JSON.stringify({
          ...JSON.parse(offer),
          trace: { ...binding, call: crypto.randomUUID() },
        }),
      );
      await setImmediate();
      await client.receive(connected);
      const [api] = sockets;
      api.onopen!();
      api.emit("session.input_audio.delta", { delta: "RAW_AUDIO" });
      if (model === models[1]) {
        api.emit("session.input_transcript.delta", {
          event_id: "u",
          delta: "вопрос",
          start_ms: 20,
          end_ms: 100,
        });
        api.emit("session.input_transcript.delta", {
          event_id: "u",
          delta: "DUPLICATE",
        });
        api.emit("session.output_transcript.delta", { delta: "ответ" });
      } else {
        expect(sessions[0]).toMatchObject({
          audio: { input: { transcription: { model: "gpt-transcribe" } } },
        });
        api.emit("conversation.item.input_audio_transcription.completed", {
          transcript: "вопрос",
        });
        api.emit("response.output_audio_transcript.done", {
          transcript: "ответ",
        });
      }
      const query = { thread, board, session: binding.session };
      await h.behavior.callRpc("stopTrace", query);
      api.emit("session.output_transcript.delta", { delta: "AFTER" });
      await client.close();
      const events = (await h.behavior.callRpc("trace", query)) as {
        seq: number;
      }[];
      const raw = JSON.stringify(
        await Promise.all(
          events.map(({ seq }) =>
            h.behavior.callRpc("traceEvent", { ...query, seq }),
          ),
        ),
      );
      expect(raw).toContain("вопрос");
      expect(raw).toContain("ответ");
      for (const forbidden of [
        key,
        "test-offer",
        "test-answer",
        "RAW_AUDIO",
        "DUPLICATE",
        "AFTER",
      ])
        expect(raw).not.toContain(forbidden);
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

async function w4Open(
  h: Awaited<ReturnType<typeof setup>>,
  saved: typeof defaultPreferences,
  thread: string,
  panel?: string,
) {
  await h.behavior.callRpc("saveVoiceSettings", saved);
  const params = new URLSearchParams({
    ...voiceChoice(saved),
    thread,
    ...(panel ? { panel } : {}),
  });
  const client = await h.behavior.experimental_openWebSocket(
    "/conversation?" + params,
  );
  await client.receive(offer);
  await setImmediate();
  if (!client.closeCalls.length) {
    expect(JSON.parse(String(client.sent[0]))).toEqual({
      type: "answer",
      sdp: "test-answer",
    });
    await client.receive(connected);
    sockets.at(-1)!.onopen!();
  }
  return { client, api: sockets.at(-1)! };
}

async function w4Panel(h: Awaited<ReturnType<typeof setup>>, thread: string) {
  const panel = crypto.randomUUID();
  const state = (await h.behavior.callRpc("boardState", {
    thread,
    panel,
  })) as { lease: number };
  await h.behavior.callRpc("confirmPanel", {
    thread,
    panel,
    lease: state.lease,
  });
  return panel;
}

type W4Command = {
  type?: string;
  id?: string;
  boardId?: string;
  fromBoard?: string;
  fromGeneration?: number;
  callId?: string;
  version?: number;
  command?: { action?: string; targets?: string[]; option?: string };
};

function w4Commands(client: { sent: readonly unknown[] }) {
  return client.sent
    .map((item) => JSON.parse(String(item)) as W4Command)
    .filter((message) => message.type === "command");
}

function w4EmitTool(
  api: Provider,
  live: boolean,
  calls: { name: string; callId: string; args: object }[],
  sequence: number,
) {
  if (live) {
    const id = "w4d" + sequence;
    api.emit("response.event", {
      delegation_id: id,
      event_id: "w4created" + sequence,
      event: { type: "response.created", response: { id: "w4r" + sequence } },
    });
    for (const [i, call] of calls.entries())
      api.emit("response.event", {
        delegation_id: id,
        event_id: "w4item" + sequence + i,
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
      event_id: "w4done" + sequence,
      event: {
        type: "response.completed",
        response: { id: "w4r" + sequence, status: "completed" },
      },
    });
  } else {
    api.emit("response.created", { response: { id: "w4r" + sequence } });
    for (const call of calls)
      api.emit("response.output_item.done", {
        response_id: "w4r" + sequence,
        item: {
          type: "function_call",
          name: call.name,
          call_id: call.callId,
          arguments: JSON.stringify(call.args),
        },
      });
    api.emit("response.done", {
      response: { id: "w4r" + sequence, status: "completed" },
    });
  }
}

function w4Outputs(api: Provider) {
  return api.sent.flatMap((message) => {
    const item = message.item as
      { type?: string; call_id?: string; output?: string } | undefined;
    return item?.type === "function_call_output"
      ? [{ callId: item.call_id, output: item.output ?? "" }]
      : [];
  });
}

async function w4OutputsAfter(api: Provider, previous: number, count: number) {
  await vi.waitFor(() =>
    expect(w4Outputs(api).length).toBeGreaterThanOrEqual(previous + count),
  );
  return w4Outputs(api).slice(previous);
}

async function w4View(
  client: { receive: (data: string) => Promise<void> },
  version: number,
  boardId: string,
  extra: Record<string, unknown> = {},
) {
  await client.receive(
    JSON.stringify({
      type: "view",
      version,
      text: JSON.stringify({
        boardId,
        sceneRevision: 1,
        opening: 0,
        ...extra,
      }),
    }),
  );
}

async function w4ApplySwitch(
  h: Awaited<ReturnType<typeof setup>>,
  client: {
    sent: readonly unknown[];
    receive: (data: string) => Promise<void>;
  },
  panel: string,
  thread: string,
  attempt: number,
  nextVersion: number,
  expectedBoard: string,
) {
  await vi.waitFor(() =>
    expect(
      w4Commands(client).filter(
        (message) => message.command?.action === "switch",
      ),
    ).not.toHaveLength(0),
  );
  const command = w4Commands(client)
    .filter((message) => message.command?.action === "switch")
    .at(-1)!;
  expect(command.boardId).toBe(expectedBoard);
  const target = command.boardId!;
  const guard = {
    id: command.id as string,
    from: command.fromBoard as string,
    generation: command.fromGeneration as number,
    call: command.callId as string,
  };
  const reservation = (await h.behavior.callRpc("reserveBoardSwitch", {
    thread,
    panel,
    generation: attempt,
    guard,
  })) as { ticket: number | null };
  expect(reservation.ticket).not.toBeNull();
  const opened = (await h.behavior.callRpc("openBoard", {
    thread,
    board: target,
    generation: attempt,
    panel,
    ticket: reservation.ticket,
    guard,
  })) as { id: string; selected: boolean; generation: number };
  expect(opened).toMatchObject({ id: target, selected: true });
  await w4View(client, nextVersion, target, {
    generation: opened.generation,
  });
  await client.receive(
    JSON.stringify({
      type: "result",
      id: command.id,
      text: JSON.stringify({
        ok: true,
        boardId: target,
        ready: true,
        generation: opened.generation,
      }),
    }),
  );
  return command;
}

test.each([
  ["gpt-realtime-2.1", "canvas"],
  ["gpt-realtime-2.1", "agents"],
  ["gpt-live-1.2", "canvas"],
  ["gpt-live-1.2", "agents"],
] as const)(
  "voice %s / %s switches the visible map through the manual switcher without a new offer",
  async (model, mode) => {
    const h = await setup();
    try {
      const A = (await createMap(h, "map", "A")) as { id: string };
      const B = (await createMap(h, "other", "Авторизация")) as {
        id: string;
      };
      const panel = await w4Panel(h, "map");
      const saved = {
        ...defaultPreferences,
        model,
        mode,
        snapshots: true,
      };
      const { client, api } = await w4Open(h, saved, "map", panel);
      expect(HasSwitchTool(sessions, saved)).toBe(true);
      const live = model === "gpt-live-1.2";
      const session = sessions.at(-1) as {
        instructions?: string;
        delegation?: { responses: { instructions: string; tools: object[] } };
        tools?: object[];
      };
      const tools = (
        live ? session.delegation!.responses.tools : session.tools!
      ) as {
        name: string;
        description: string;
        parameters: {
          properties: Record<string, { enum?: string[] }>;
        };
      }[];
      const instructions = live
        ? session.delegation!.responses.instructions
        : session.instructions!;
      const canvas = tools.find((tool) => tool.name === "canvas")!;
      expect(canvas.parameters.properties.action.enum).toContain("switch");
      expect(canvas.description).toMatch(/manual switcher|visible panel/);
      expect(instructions).toMatch(/directly asks to switch|duplicate names/i);
      await w4View(client, 1, A.id, { generation: 0 });

      // Working with another map by request never switches the visible panel.
      w4EmitTool(
        api,
        live,
        [
          {
            name: "edit_graph",
            callId: "editB",
            args: {
              boardId: B.id,
              rev: 0,
              nodes: [
                {
                  id: "bnode",
                  template: "service",
                  title: "B CONTENT",
                  placement: { x: 0, y: 0 },
                },
              ],
            },
          },
        ],
        1,
      );
      let out = await w4OutputsAfter(api, 0, 1);
      let seen = 1;
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: true,
        boardId: B.id,
      });
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);
      expect(w4Commands(client)).toHaveLength(0);

      // An explicit voice switch uses the common panel switcher and waits for
      // the new view; one WebRTC/offer and one provider session stay in place.
      await h.behavior.callRpc("archiveBoard", {
        thread: "map",
        board: B.id,
        archived: true,
      });
      api.emit("input_audio_buffer.speech_started");
      w4EmitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "switchB",
            args: {
              action: "switch",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        2,
      );
      const command = await w4ApplySwitch(h, client, panel, "map", 1, 2, B.id);
      expect(command).toMatchObject({
        boardId: B.id,
        fromBoard: A.id,
        fromGeneration: 0,
        version: 1,
        command: { action: "switch", targets: [], option: "" },
      });
      out = await w4OutputsAfter(api, seen, 1);
      seen += 1;
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: true,
        boardId: B.id,
        ready: true,
      });
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(B.id);
      const listed = (await h.behavior.callRpc("boards", {
        thread: "map",
        panel,
      })) as { id: string; archived: boolean; selected: boolean }[];
      expect(listed.find((item) => item.id === B.id)).toMatchObject({
        archived: true,
        selected: true,
      });
      expect(sockets).toHaveLength(1);
      expect(
        client.sent.filter(
          (item) => JSON.parse(String(item)).type === "answer",
        ),
      ).toHaveLength(1);

      // The next navigation operates on the confirmed B view and old addressed
      // work on A still completes without moving the panel back.
      w4EmitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "fitB",
            args: { action: "fit", boardId: B.id, targets: [], option: "" },
          },
          {
            name: "edit_graph",
            callId: "lateA",
            args: {
              boardId: A.id,
              rev: 0,
              nodes: [
                {
                  id: "anode",
                  template: "service",
                  title: "A AFTER SWITCH",
                  placement: { x: 40, y: 40 },
                },
              ],
            },
          },
        ],
        3,
      );
      await vi.waitFor(() =>
        expect(
          w4Commands(client).filter(
            (message) => message.command?.action === "fit",
          ),
        ).toHaveLength(1),
      );
      const fit = w4Commands(client).find(
        (message) => message.command?.action === "fit",
      )!;
      expect(fit).toMatchObject({ boardId: B.id, version: 2 });
      await client.receive(
        JSON.stringify({
          type: "result",
          id: fit.id,
          text: JSON.stringify({
            ok: true,
            boardId: B.id,
            sceneRevision: 1,
          }),
        }),
      );
      out = await w4OutputsAfter(api, seen, 2);
      seen += 2;
      const byCall = new Map(
        out.map((item) => [item.callId, JSON.parse(item.output)]),
      );
      expect(byCall.get("fitB")).toMatchObject({ ok: true, boardId: B.id });
      expect(byCall.get("lateA")).toMatchObject({ ok: true, boardId: A.id });
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(B.id);
      const sceneA = (await h.behavior.callRpc("read", {
        thread: "map",
        board: A.id,
      })) as { nodes: { title?: string }[] };
      expect(sceneA.nodes.map((node) => node.title)).toContain(
        "A AFTER SWITCH",
      );
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

function HasSwitchTool(
  recorded: object[],
  saved: { model: (typeof models)[number] },
) {
  const session = recorded.at(-1) as
    | {
        delegation?: { responses: { tools: object[] } };
        tools?: object[];
      }
    | undefined;
  const live = saved.model === "gpt-live-1.2";
  const tools = (
    live ? session?.delegation?.responses.tools : session?.tools
  ) as
    | {
        name?: string;
        parameters?: { properties?: { action?: { enum?: string[] } } };
      }[]
    | undefined;
  return (
    tools?.some(
      (tool) =>
        tool.name === "canvas" &&
        tool.parameters?.properties?.action?.enum?.includes("switch"),
    ) ?? false
  );
}

test("audio only never declares map switching or tools", async () => {
  const h = await setup();
  try {
    const saved = { ...defaultPreferences, mode: "audio" as const };
    const { client } = await w4Open(h, saved, "map");
    const session = JSON.stringify(sessions.at(-1));
    expect(session).not.toContain('"switch"');
    expect(session).not.toContain('"name":"canvas"');
    expect(session).toMatch(/You only have this voice conversation/);
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(models)(
  "voice %s rejects late, closed-panel and invalid switches without changing the map",
  async (model) => {
    const h = await setup();
    try {
      const A = (await createMap(h, "map", "A")) as { id: string };
      const B = (await createMap(h, "other", "B")) as { id: string };
      const C = (await createMap(h, "third", "C")) as { id: string };
      const panel = await w4Panel(h, "map");
      const saved = {
        ...defaultPreferences,
        model,
        mode: "canvas" as const,
        snapshots: true,
      };
      const { client, api } = await w4Open(h, saved, "map", panel);
      const live = model === "gpt-live-1.2";
      await w4View(client, 1, A.id, { generation: 0 });
      api.emit("input_audio_buffer.speech_started");
      // Original utterance view generation: A binding generation 0.
      const reserve = async (board: string, generation: number) => {
        const reservation = (await h.behavior.callRpc("reserveBoardSwitch", {
          thread: "map",
          panel,
          generation,
        })) as { ticket: number | null };
        expect(reservation.ticket).not.toBeNull();
        await h.behavior.callRpc("openBoard", {
          thread: "map",
          board,
          generation,
          panel,
          ticket: reservation.ticket,
        });
      };
      // A -> C -> A by hand while the utterance is delayed.
      await reserve(C.id, 1);
      await w4View(client, 2, C.id, { generation: 1 });
      await reserve(A.id, 2);
      await w4View(client, 3, A.id, { generation: 2 });
      w4EmitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "lateSwitch",
            args: {
              action: "switch",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        1,
      );
      let out = await w4OutputsAfter(api, 0, 1);
      let seen = 1;
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed/i),
      });
      expect(w4Commands(client)).toHaveLength(0);
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);

      // Missing or deleted targets are refused without switching.
      api.emit("input_audio_buffer.speech_started");
      const missing = "b_missing_target";
      w4EmitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "missingSwitch",
            args: {
              action: "switch",
              boardId: missing,
              targets: [],
              option: "",
            },
          },
        ],
        2,
      );
      out = await w4OutputsAfter(api, seen, 1);
      seen += 1;
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/unavailable/i),
      });
      expect(w4Commands(client)).toHaveLength(0);
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);

      // Invalid names are not parsed as targets.
      w4EmitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "nameSwitch",
            args: {
              action: "switch",
              boardId: "Авторизация",
              targets: [],
              option: "",
            },
          },
        ],
        3,
      );
      out = await w4OutputsAfter(api, seen, 1);
      seen += 1;
      expect(out[0].output).toMatch(/boardId/);
      expect(w4Commands(client)).toHaveLength(0);

      // Closing the visible panel prevents a later switch.
      api.emit("input_audio_buffer.speech_started");
      await h.behavior.callRpc("closePanel", { thread: "map", panel });
      w4EmitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "closedSwitch",
            args: {
              action: "switch",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        4,
      );
      out = await w4OutputsAfter(api, seen, 1);
      seen += 1;
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/panel is unavailable/i),
      });
      expect(w4Commands(client)).toHaveLength(0);
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("a lost switch result reconciles the applied ready B view without repeating the command and stays out of A's trace", async () => {
  const h = await setup();
  try {
    const A = (await createMap(h, "map", "A")) as { id: string };
    const B = (await createMap(h, "other", "B SECRET_8821")) as { id: string };
    const panel = await w4Panel(h, "map");
    const recording = (await h.behavior.callRpc("startTrace", {
      thread: "map",
      board: A.id,
      panel,
    })) as { session: string };
    const saved = {
      ...defaultPreferences,
      model: models[0],
      mode: "canvas" as const,
      snapshots: true,
    };
    await h.behavior.callRpc("saveVoiceSettings", saved);
    const params = new URLSearchParams({
      ...voiceChoice(saved),
      thread: "map",
      panel,
    });
    const client = await h.behavior.experimental_openWebSocket(
      "/conversation?" + params,
    );
    await client.receive(
      JSON.stringify({
        ...JSON.parse(offer),
        trace: { ...recording, call: crypto.randomUUID() },
      }),
    );
    await setImmediate();
    await client.receive(connected);
    const api = sockets.at(-1)!;
    api.onopen!();
    await w4View(client, 1, A.id, { generation: 0 });
    api.emit("input_audio_buffer.speech_started");
    w4EmitTool(
      api,
      false,
      [
        {
          name: "canvas",
          callId: "switchLost",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      1,
    );
    await vi.waitFor(() =>
      expect(
        w4Commands(client).filter(
          (message) => message.command?.action === "switch",
        ),
      ).toHaveLength(1),
    );
    const first = w4Commands(client)[0];
    const guard = {
      id: first.id as string,
      from: first.fromBoard as string,
      generation: first.fromGeneration as number,
      call: first.callId as string,
    };
    const reservation = (await h.behavior.callRpc("reserveBoardSwitch", {
      thread: "map",
      panel,
      generation: 1,
      guard,
    })) as { ticket: number | null };
    // The owning panel finishes its local A recording before opening B.
    await h.behavior.callRpc("stopTrace", {
      thread: "map",
      board: A.id,
      session: recording.session,
      panel,
    });
    await h.behavior.callRpc("openBoard", {
      thread: "map",
      board: B.id,
      generation: 1,
      panel,
      ticket: reservation.ticket,
      guard,
    });
    // The loading placeholder for B is not readiness and must not confirm.
    await client.receive(
      JSON.stringify({
        type: "view",
        version: 2,
        text: JSON.stringify({ boardId: B.id, available: false }),
      }),
    );
    await setImmediate();
    expect(w4Outputs(api)).toHaveLength(0);
    // The ready B view confirms the applied operation even though the panel
    // result itself is lost.
    await w4View(client, 3, B.id, { generation: 1 });
    const out = await w4OutputsAfter(api, 0, 1);
    expect(JSON.parse(out[0].output)).toMatchObject({
      ok: true,
      boardId: B.id,
      ready: true,
    });
    expect(
      w4Commands(client).filter(
        (message) => message.command?.action === "switch",
      ),
    ).toHaveLength(1);
    expect(await h.behavior.callRpc("boardFor", "map")).toBe(B.id);
    await h.behavior.callRpc("openBoard", {
      thread: "reader",
      board: A.id,
    });
    const rows = (await h.behavior.callRpc("trace", {
      thread: "reader",
      board: A.id,
      session: recording.session,
    })) as { seq: number }[];
    const details = await Promise.all(
      rows.map((row) =>
        h.behavior.callRpc("traceEvent", {
          thread: "reader",
          board: A.id,
          session: recording.session,
          seq: row.seq,
        }),
      ),
    );
    const raw = JSON.stringify(details);
    expect(raw).toContain("map.initial");
    expect(raw).not.toContain(B.id);
    expect(raw).not.toContain("SECRET_8821");
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("switch refuses deleted and foreign maps without changing the binding", async () => {
  const sdk = threadSdk({
    get: async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({
        id: threadId,
        projectId: threadId === "foreign" ? "p2" : "p1",
      }),
    list: async ({ threadIds }: { threadIds?: string[] } = {}) =>
      (threadIds ?? []).map((id) =>
        makeThreadResponse({
          id,
          projectId: id === "foreign" ? "p2" : "p1",
        }),
      ),
  });
  const h = await setup(key, sdk);
  try {
    const A = (await createMap(h, "map", "A")) as { id: string };
    const deleted = (await createMap(h, "other", "Deleted")) as { id: string };
    const foreign = (await createMap(h, "foreign", "Foreign SECRET_77")) as {
      id: string;
    };
    await h.behavior.callRpc("deleteBoard", {
      thread: "map",
      board: deleted.id,
    });
    const panel = await w4Panel(h, "map");
    const saved = {
      ...defaultPreferences,
      model: models[0],
      mode: "canvas" as const,
      snapshots: true,
    };
    const { client, api } = await w4Open(h, saved, "map", panel);
    await w4View(client, 1, A.id, { generation: 0 });
    let seen = 0;
    for (const [i, target] of [deleted.id, foreign.id].entries()) {
      api.emit("input_audio_buffer.speech_started");
      w4EmitTool(
        api,
        false,
        [
          {
            name: "canvas",
            callId: "refused" + i,
            args: {
              action: "switch",
              boardId: target,
              targets: [],
              option: "",
            },
          },
        ],
        i + 1,
      );
      const out = await w4OutputsAfter(api, seen, 1);
      seen += 1;
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/unavailable/i),
      });
    }
    expect(w4Commands(client)).toHaveLength(0);
    expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

function w4LiveResponse(
  api: Provider,
  delegation: string,
  calls: { name: string; callId: string; args: object }[],
) {
  const id = "live" + crypto.randomUUID();
  api.emit("response.event", {
    delegation_id: delegation,
    event_id: id + "c",
    event: { type: "response.created", response: { id } },
  });
  for (const call of calls)
    api.emit("response.event", {
      delegation_id: delegation,
      event_id: id + call.callId,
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
    delegation_id: delegation,
    event_id: id + "d",
    event: {
      type: "response.completed",
      response: { id, status: "completed" },
    },
  });
}

async function w4WaitCommand(
  client: { sent: readonly unknown[] },
  action: string,
  count = 1,
) {
  await vi.waitFor(() =>
    expect(
      w4Commands(client).filter((message) => message.command?.action === action)
        .length,
    ).toBeGreaterThanOrEqual(count),
  );
  return w4Commands(client)
    .filter((message) => message.command?.action === action)
    .at(-1)!;
}

test.each([
  ["gpt-realtime-2.1", "canvas"],
  ["gpt-realtime-2.1", "agents"],
  ["gpt-live-1.2", "canvas"],
  ["gpt-live-1.2", "agents"],
] as const)(
  "voice %s / %s keeps the original utterance generation across views and invalidate",
  async (model, mode) => {
    const h = await setup();
    try {
      const A = (await createMap(h, "map", "A")) as { id: string };
      const B = (await createMap(h, "other", "B")) as { id: string };
      const C = (await createMap(h, "third", "C")) as { id: string };
      const panel = await w4Panel(h, "map");
      const saved = {
        ...defaultPreferences,
        model,
        mode,
        snapshots: true,
      };
      const { client, api } = await w4Open(h, saved, "map", panel);
      const live = model === "gpt-live-1.2";
      await w4View(client, 1, A.id, { generation: 0 });
      api.emit("input_audio_buffer.speech_started");
      // Manual A -> C -> A advances the binding generation to 2.
      const toC = (await h.behavior.callRpc("reserveBoardSwitch", {
        thread: "map",
        panel,
        generation: 1,
      })) as { ticket: number };
      await h.behavior.callRpc("openBoard", {
        thread: "map",
        board: C.id,
        generation: 1,
        panel,
        ticket: toC.ticket,
      });
      await w4View(client, 2, C.id, { generation: 1 });
      const toA = (await h.behavior.callRpc("reserveBoardSwitch", {
        thread: "map",
        panel,
        generation: 2,
      })) as { ticket: number };
      await h.behavior.callRpc("openBoard", {
        thread: "map",
        board: A.id,
        generation: 2,
        panel,
        ticket: toA.ticket,
      });
      await w4View(client, 3, A.id, { generation: 2 });
      // A plain invalidation view must not replace the utterance generation.
      await client.receive(
        JSON.stringify({ type: "view", version: 4, text: "" }),
      );
      const recording = (await h.behavior.callRpc("startTrace", {
        thread: "map",
        board: A.id,
        panel,
      })) as { session: string };
      let seen = 0;
      if (live) {
        api.emit("session.delegation.created", {
          delegation: { id: "old-delegation" },
        });
        w4LiveResponse(api, "old-delegation", [
          {
            name: "canvas",
            callId: "listBeforeSwitch",
            args: {
              action: "list",
              boardId: A.id,
              targets: [],
              option: "",
            },
          },
        ]);
        await w4OutputsAfter(api, seen, 1);
        seen += 1;
        w4LiveResponse(api, "old-delegation", [
          {
            name: "canvas",
            callId: "lateSwitch",
            args: {
              action: "switch",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ]);
      } else {
        w4EmitTool(
          api,
          false,
          [
            {
              name: "canvas",
              callId: "lateSwitch",
              args: {
                action: "switch",
                boardId: B.id,
                targets: [],
                option: "",
              },
            },
          ],
          1,
        );
      }
      const out = await w4OutputsAfter(api, seen, 1);
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed/i),
      });
      expect(w4Commands(client)).toHaveLength(0);
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);
      const sessionsA = (await h.behavior.callRpc("sessions", {
        thread: "map",
        board: A.id,
      })) as { id: string; ended: number | null }[];
      expect(sessionsA).toContainEqual(
        expect.objectContaining({
          id: recording.session,
          ended: null,
        }),
      );

      // A new utterance on the current A generation allows switching.
      await h.behavior.callRpc("stopTrace", {
        thread: "map",
        board: A.id,
        session: recording.session,
        panel,
      });
      api.emit("input_audio_buffer.speech_started");
      if (live)
        api.emit("session.delegation.created", { delegation: { id: "new" } });
      if (live)
        w4LiveResponse(api, "new", [
          {
            name: "canvas",
            callId: "switchNow",
            args: {
              action: "switch",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ]);
      else
        w4EmitTool(
          api,
          false,
          [
            {
              name: "canvas",
              callId: "switchNow",
              args: {
                action: "switch",
                boardId: B.id,
                targets: [],
                option: "",
              },
            },
          ],
          2,
        );
      const command = await w4WaitCommand(client, "switch");
      expect(command.fromGeneration).toBe(2);
      await w4ApplySwitch(h, client, panel, "map", 3, 5, B.id);
      const done = await w4OutputsAfter(api, seen + 1, 1);
      expect(JSON.parse(done[0].output)).toMatchObject({
        ok: true,
        boardId: B.id,
      });
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(B.id);
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test.each(models)(
  "voice %s stops a delayed switch when the utterance is interrupted during the server check",
  async (model) => {
    let holdGet = false;
    let entered!: () => void;
    let release!: () => void;
    let enteredPromise = Promise.resolve();
    let gatePromise = Promise.resolve();
    const sdk = threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (holdGet) {
          holdGet = false;
          entered();
          await gatePromise;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
      list: async ({ threadIds }: { threadIds?: string[] } = {}) =>
        (threadIds ?? []).map((id) =>
          makeThreadResponse({ id, projectId: "p1" }),
        ),
    });
    const h = await setup(key, sdk);
    try {
      const A = (await createMap(h, "map", "A")) as { id: string };
      const B = (await createMap(h, "other", "B")) as { id: string };
      const panel = await w4Panel(h, "map");
      const saved = {
        ...defaultPreferences,
        model,
        mode: "canvas" as const,
        snapshots: true,
      };
      const { client, api } = await w4Open(h, saved, "map", panel);
      const live = model === "gpt-live-1.2";
      await w4View(client, 1, A.id, { generation: 0 });
      const recording = (await h.behavior.callRpc("startTrace", {
        thread: "map",
        board: A.id,
        panel,
      })) as { session: string };
      api.emit("input_audio_buffer.speech_started");
      holdGet = true;
      enteredPromise = new Promise((resolve) => (entered = resolve));
      gatePromise = new Promise((resolve) => (release = resolve));
      if (live)
        w4LiveResponse(api, "d1", [
          {
            name: "canvas",
            callId: "switchDelay",
            args: {
              action: "switch",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ]);
      else
        w4EmitTool(
          api,
          false,
          [
            {
              name: "canvas",
              callId: "switchDelay",
              args: {
                action: "switch",
                boardId: B.id,
                targets: [],
                option: "",
              },
            },
          ],
          1,
        );
      await enteredPromise;
      api.emit("input_audio_buffer.speech_started");
      release();
      const out = await w4OutputsAfter(api, 0, 1);
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/interrupted|view changed/i),
      });
      expect(w4Commands(client)).toHaveLength(0);
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);
      const sessionsA = (await h.behavior.callRpc("sessions", {
        thread: "map",
        board: A.id,
      })) as { id: string; ended: number | null }[];
      expect(sessionsA).toContainEqual(
        expect.objectContaining({
          id: recording.session,
          ended: null,
        }),
      );
      await h.behavior.callRpc("stopTrace", {
        thread: "map",
        board: A.id,
        session: recording.session,
        panel,
      });
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test.each(["open", "new"] as const)(
  "voice late switch does not displace an earlier manual %s waiting on the SDK",
  async (action) => {
    let holdGet = false;
    let entered!: () => void;
    let release!: () => void;
    let enteredPromise = Promise.resolve();
    let gatePromise = Promise.resolve();
    const sdk = threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (holdGet) {
          holdGet = false;
          entered();
          await gatePromise;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
      list: async ({ threadIds }: { threadIds?: string[] } = {}) =>
        (threadIds ?? []).map((id) =>
          makeThreadResponse({ id, projectId: "p1" }),
        ),
    });
    const h = await setup(key, sdk);
    try {
      const A = (await createMap(h, "map", "A")) as { id: string };
      const B = (await createMap(h, "other", "B")) as { id: string };
      const C = (await createMap(h, "third", "C")) as { id: string };
      const panel = await w4Panel(h, "map");
      const saved = {
        ...defaultPreferences,
        model: models[0],
        mode: "canvas" as const,
        snapshots: true,
      };
      const { client, api } = await w4Open(h, saved, "map", panel);
      await w4View(client, 1, A.id, { generation: 0 });
      api.emit("input_audio_buffer.speech_started");
      const reservation = (await h.behavior.callRpc("reserveBoardSwitch", {
        thread: "map",
        panel,
        generation: 1,
      })) as { ticket: number };
      holdGet = true;
      enteredPromise = new Promise((resolve) => (entered = resolve));
      gatePromise = new Promise((resolve) => (release = resolve));
      const manual =
        action === "open"
          ? h.behavior.callRpc("openBoard", {
              thread: "map",
              board: C.id,
              generation: 1,
              panel,
              ticket: reservation.ticket,
            })
          : h.behavior.callRpc("createBoard", {
              thread: "map",
              name: "Manual New",
              generation: 1,
              panel,
              ticket: reservation.ticket,
            });
      await enteredPromise;
      // The late voice command must be refused while manual open/new is in flight.
      w4EmitTool(
        api,
        false,
        [
          {
            name: "canvas",
            callId: "lateVoice",
            args: {
              action: "switch",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        1,
      );
      const out = await w4OutputsAfter(api, 0, 1);
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/view changed/i),
      });
      expect(w4Commands(client)).toHaveLength(0);
      release();
      const manualResult = (await manual) as { id: string; name: string };
      const expected = action === "open" ? C.id : manualResult.id;
      expect(manualResult.id).toBe(expected);
      if (action === "new") expect(manualResult.name).toBe("Manual New");
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(expected);
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("voice earlier than manual leaves the later manual choice applied", async () => {
  const h = await setup();
  try {
    const A = (await createMap(h, "map", "A")) as { id: string };
    const B = (await createMap(h, "other", "B")) as { id: string };
    const C = (await createMap(h, "third", "C")) as { id: string };
    const panel = await w4Panel(h, "map");
    const saved = {
      ...defaultPreferences,
      model: models[0],
      mode: "canvas" as const,
      snapshots: true,
    };
    const { client, api } = await w4Open(h, saved, "map", panel);
    await w4View(client, 1, A.id, { generation: 0 });
    api.emit("input_audio_buffer.speech_started");
    w4EmitTool(
      api,
      false,
      [
        {
          name: "canvas",
          callId: "voiceFirst",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      1,
    );
    const command = await w4WaitCommand(client, "switch");
    // Manual C is reserved and committed before the panel applies the voice command.
    const manual = (await h.behavior.callRpc("reserveBoardSwitch", {
      thread: "map",
      panel,
      generation: 1,
    })) as { ticket: number };
    await h.behavior.callRpc("openBoard", {
      thread: "map",
      board: C.id,
      generation: 1,
      panel,
      ticket: manual.ticket,
    });
    await w4View(client, 2, C.id, { generation: 1 });
    const guard = {
      id: command.id as string,
      from: command.fromBoard as string,
      generation: command.fromGeneration as number,
      call: command.callId as string,
    };
    const late = (await h.behavior.callRpc("reserveBoardSwitch", {
      thread: "map",
      panel,
      generation: 2,
      guard,
    })) as { ticket: number | null };
    expect(late.ticket).toBeNull();
    expect(await h.behavior.callRpc("boardFor", "map")).toBe(C.id);
    await client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        text: JSON.stringify({
          ok: true,
          boardId: B.id,
          ready: true,
        }),
      }),
    );
    await w4OutputsAfter(api, 0, 1);
    expect(await h.behavior.callRpc("boardFor", "map")).toBe(C.id);
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("voice switch requires a live registered panel and call, and call end revokes commit", async () => {
  let holdGet = false;
  let entered!: () => void;
  let release!: () => void;
  let enteredPromise = Promise.resolve();
  let gatePromise = Promise.resolve();
  const sdk = threadSdk({
    get: async ({ threadId }: { threadId: string }) => {
      if (holdGet) {
        holdGet = false;
        entered();
        await gatePromise;
      }
      return makeThreadResponse({ id: threadId, projectId: "p1" });
    },
    list: async ({ threadIds }: { threadIds?: string[] } = {}) =>
      (threadIds ?? []).map((id) =>
        makeThreadResponse({ id, projectId: "p1" }),
      ),
  });
  const h = await setup(key, sdk);
  try {
    const A = (await createMap(h, "map", "A")) as { id: string };
    const B = (await createMap(h, "other", "B")) as { id: string };
    const saved = {
      ...defaultPreferences,
      model: models[0],
      mode: "canvas" as const,
      snapshots: true,
    };
    // Without a live panel/call token, switching is refused.
    const bare = await w4Open(h, saved, "map");
    await w4View(bare.client, 1, A.id, { generation: 0 });
    bare.api.emit("input_audio_buffer.speech_started");
    w4EmitTool(
      bare.api,
      false,
      [
        {
          name: "canvas",
          callId: "noPanel",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      1,
    );
    const refused = await w4OutputsAfter(bare.api, 0, 1);
    expect(JSON.parse(refused[0].output)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/panel is unavailable/i),
    });
    expect(w4Commands(bare.client)).toHaveLength(0);
    await bare.client.close();

    const panel = await w4Panel(h, "map");
    const { client, api } = await w4Open(h, saved, "map", panel);
    await w4View(client, 2, A.id, { generation: 0 });
    api.emit("input_audio_buffer.speech_started");
    w4EmitTool(
      api,
      false,
      [
        {
          name: "canvas",
          callId: "endedCall",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      2,
    );
    const command = await w4WaitCommand(client, "switch");
    const guard = {
      id: command.id as string,
      from: command.fromBoard as string,
      generation: command.fromGeneration as number,
      call: command.callId as string,
    };
    const reservation = (await h.behavior.callRpc("reserveBoardSwitch", {
      thread: "map",
      panel,
      generation: 3,
      guard,
    })) as { ticket: number };
    holdGet = true;
    enteredPromise = new Promise((resolve) => (entered = resolve));
    gatePromise = new Promise((resolve) => (release = resolve));
    const opening = h.behavior.callRpc("openBoard", {
      thread: "map",
      board: B.id,
      generation: 3,
      panel,
      ticket: reservation.ticket,
      guard,
    });
    await enteredPromise;
    // Hiding/ending the call releases its token before the SDK check finishes.
    await client.receive(JSON.stringify({ type: "end" }));
    release();
    await expect(opening).rejects.toThrow(/panel is unavailable/i);
    expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("closing and reopening a panel does not confirm a revoked voice switch", async () => {
  const h = await setup();
  try {
    const A = (await createMap(h, "map", "A")) as { id: string };
    const B = (await createMap(h, "other", "B")) as { id: string };
    const panel = await w4Panel(h, "map");
    const saved = {
      ...defaultPreferences,
      model: models[0],
      mode: "canvas" as const,
      snapshots: true,
    };
    const { client, api } = await w4Open(h, saved, "map", panel);
    await w4View(client, 1, A.id, { generation: 0 });
    api.emit("input_audio_buffer.speech_started");
    w4EmitTool(
      api,
      false,
      [
        {
          name: "canvas",
          callId: "closedPanel",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      1,
    );
    const command = await w4WaitCommand(client, "switch");
    const guard = {
      id: command.id as string,
      from: command.fromBoard as string,
      generation: command.fromGeneration as number,
      call: command.callId as string,
    };
    await h.behavior.callRpc("closePanel", { thread: "map", panel });
    const reopened = crypto.randomUUID();
    const state = (await h.behavior.callRpc("boardState", {
      thread: "map",
      panel: reopened,
    })) as { lease: number };
    await h.behavior.callRpc("confirmPanel", {
      thread: "map",
      panel: reopened,
      lease: state.lease,
    });
    const refused = (await h.behavior.callRpc("reserveBoardSwitch", {
      thread: "map",
      panel: reopened,
      generation: 1,
      guard,
    })) as { ticket: number | null };
    expect(refused.ticket).toBeNull();
    expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each([
  [true, "canvas"],
  [true, "agents"],
  [false, "canvas"],
  [false, "agents"],
] as const)(
  "GPT-Live keeps navigation in the same delegation after switch (parallel = %s, mode = %s)",
  async (parallel, mode) => {
    const h = await setup();
    try {
      const A = (await createMap(h, "map", "A")) as { id: string };
      const B = (await createMap(h, "other", "B")) as { id: string };
      const panel = await w4Panel(h, "map");
      const saved = {
        ...defaultPreferences,
        model: models[1],
        mode,
        snapshots: true,
        parallel,
      };
      const { client, api } = await w4Open(h, saved, "map", panel);
      await w4View(client, 1, A.id, { generation: 0 });
      api.emit("input_audio_buffer.speech_started");
      api.emit("session.delegation.created", {
        delegation: { id: "delegation-1" },
      });
      w4LiveResponse(api, "delegation-1", [
        {
          name: "canvas",
          callId: "switchDelegated",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ]);
      const switchCommand = await w4WaitCommand(client, "switch");
      const guard = {
        id: switchCommand.id as string,
        from: switchCommand.fromBoard as string,
        generation: switchCommand.fromGeneration as number,
        call: switchCommand.callId as string,
      };
      const reservation = (await h.behavior.callRpc("reserveBoardSwitch", {
        thread: "map",
        panel,
        generation: 1,
        guard,
      })) as { ticket: number };
      const opened = (await h.behavior.callRpc("openBoard", {
        thread: "map",
        board: B.id,
        generation: 1,
        panel,
        ticket: reservation.ticket,
        guard,
      })) as { generation: number };
      // Unavailable placeholder first, then the ready B view and result.
      await client.receive(
        JSON.stringify({
          type: "view",
          version: 2,
          text: JSON.stringify({
            boardId: B.id,
            available: false,
            generation: opened.generation,
          }),
        }),
      );
      await w4View(client, 3, B.id, { generation: opened.generation });
      await client.receive(
        JSON.stringify({
          type: "result",
          id: switchCommand.id,
          text: JSON.stringify({
            ok: true,
            boardId: B.id,
            ready: true,
            generation: opened.generation,
          }),
        }),
      );
      let out = await w4OutputsAfter(api, 0, 1);
      let seen = 1;
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: true,
        boardId: B.id,
      });
      // Navigation in the same delegation runs on the confirmed B view.
      for (const [index, action] of ["fit", "inspect", "point"].entries()) {
        const targets = action === "point" ? ["node"] : [];
        w4LiveResponse(api, "delegation-1", [
          {
            name: "canvas",
            callId: "nav" + index,
            args: { action, boardId: B.id, targets, option: "" },
          },
        ]);
        const command = await w4WaitCommand(client, action);
        expect(command).toMatchObject({
          boardId: B.id,
          version: 3,
          command: { action, targets, option: "" },
        });
        await client.receive(
          JSON.stringify({
            type: "result",
            id: command.id,
            text: JSON.stringify({
              ok: true,
              boardId: B.id,
              sceneRevision: 1,
            }),
          }),
        );
        out = await w4OutputsAfter(api, seen, 1);
        seen += 1;
        expect(JSON.parse(out[0].output)).toMatchObject({
          ok: true,
          boardId: B.id,
        });
      }
      // An independent manual transition makes the old delegation stale even
      // for addressed inspect-like calls.
      const manual = (await h.behavior.callRpc("reserveBoardSwitch", {
        thread: "map",
        panel,
        generation: 2,
      })) as { ticket: number };
      const returned = (await h.behavior.callRpc("openBoard", {
        thread: "map",
        board: A.id,
        generation: 2,
        panel,
        ticket: manual.ticket,
      })) as { generation: number };
      await w4View(client, 4, A.id, { generation: returned.generation });
      const before = w4Commands(client).length;
      w4LiveResponse(api, "delegation-1", [
        {
          name: "canvas",
          callId: "staleFit",
          args: {
            action: "fit",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
        {
          name: "canvas",
          callId: "staleInspect",
          args: {
            action: "inspect",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ]);
      out = await w4OutputsAfter(api, seen, 2);
      for (const item of out) {
        expect(item.output).toMatch(/View changed|Stale/);
      }
      expect(w4Commands(client)).toHaveLength(before);
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("voice switch never reports success for a loading placeholder or a stale generation", async () => {
  const h = await setup();
  try {
    const A = (await createMap(h, "map", "A")) as { id: string };
    const B = (await createMap(h, "other", "B")) as { id: string };
    const panel = await w4Panel(h, "map");
    const saved = {
      ...defaultPreferences,
      model: models[0],
      mode: "canvas" as const,
      snapshots: true,
    };
    const { client, api } = await w4Open(h, saved, "map", panel);
    await w4View(client, 1, A.id, { generation: 0 });
    api.emit("input_audio_buffer.speech_started");
    w4EmitTool(
      api,
      false,
      [
        {
          name: "canvas",
          callId: "switchToB",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      1,
    );
    await w4ApplySwitch(h, client, panel, "map", 1, 2, B.id);
    await w4OutputsAfter(api, 0, 1);
    let seen = 1;
    // The placeholder is not readiness even when the selected ID matches.
    await client.receive(
      JSON.stringify({
        type: "view",
        version: 3,
        text: JSON.stringify({
          boardId: B.id,
          available: false,
          generation: 1,
          opening: 0,
        }),
      }),
    );
    api.emit("input_audio_buffer.speech_started");
    w4EmitTool(
      api,
      false,
      [
        {
          name: "canvas",
          callId: "placeholderSwitch",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      2,
    );
    let out = await w4OutputsAfter(api, seen, 1);
    seen += 1;
    expect(JSON.parse(out[0].output)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not confirmed yet/i),
    });
    expect(w4Commands(client)).toHaveLength(1);
    const readyState = (await h.behavior.callRpc("boardState", {
      thread: "map",
      panel,
    })) as { generation: number };
    await w4View(client, 4, B.id, { generation: readyState.generation });
    api.emit("input_audio_buffer.speech_started");
    w4EmitTool(
      api,
      false,
      [
        {
          name: "canvas",
          callId: "alreadyReady",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      3,
    );
    out = await w4OutputsAfter(api, seen, 1);
    seen += 1;
    expect(JSON.parse(out[0].output)).toMatchObject({
      ok: true,
      boardId: B.id,
      already: true,
    });
    expect(w4Commands(client)).toHaveLength(1);
    // An old utterance captured on A cannot reuse the already-selected B.
    const C = (await createMap(h, "third", "C")) as { id: string };
    const openedA = (await h.behavior.callRpc("openBoard", {
      thread: "map",
      board: A.id,
      generation: 3,
      panel,
    })) as { generation: number };
    await w4View(client, 5, A.id, { generation: openedA.generation });
    api.emit("input_audio_buffer.speech_started");
    // Manual return to B while the old utterance's generation is stale.
    const openedB = (await h.behavior.callRpc("openBoard", {
      thread: "map",
      board: B.id,
      generation: 4,
      panel,
    })) as { generation: number };
    await w4View(client, 6, B.id, { generation: openedB.generation });
    expect(C.id).toBeTruthy();
    w4EmitTool(
      api,
      false,
      [
        {
          name: "canvas",
          callId: "staleAlready",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      4,
    );
    out = await w4OutputsAfter(api, seen, 1);
    expect(JSON.parse(out[0].output)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/view changed/i),
    });
    expect(w4Commands(client)).toHaveLength(1);
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(models)(
  "voice %s does not send an already result when interrupted during the server check",
  async (model) => {
    let holdGet = false;
    let entered!: () => void;
    let release!: () => void;
    let enteredPromise = Promise.resolve();
    let gatePromise = Promise.resolve();
    const sdk = threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (holdGet) {
          holdGet = false;
          entered();
          await gatePromise;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
      list: async ({ threadIds }: { threadIds?: string[] } = {}) =>
        (threadIds ?? []).map((id) =>
          makeThreadResponse({ id, projectId: "p1" }),
        ),
    });
    const h = await setup(key, sdk);
    try {
      const A = (await createMap(h, "map", "A")) as { id: string };
      const B = (await createMap(h, "other", "B")) as { id: string };
      const panel = await w4Panel(h, "map");
      const saved = {
        ...defaultPreferences,
        model,
        mode: "canvas" as const,
        snapshots: true,
      };
      const { client, api } = await w4Open(h, saved, "map", panel);
      await w4View(client, 1, A.id, { generation: 0 });
      api.emit("input_audio_buffer.speech_started");
      await h.behavior.callRpc("openBoard", {
        thread: "map",
        board: B.id,
        generation: 1,
        panel,
      });
      await w4View(client, 2, B.id, { generation: 1 });
      api.emit("input_audio_buffer.speech_started");
      holdGet = true;
      enteredPromise = new Promise((resolve) => (entered = resolve));
      gatePromise = new Promise((resolve) => (release = resolve));
      w4EmitTool(
        api,
        model === models[1],
        [
          {
            name: "canvas",
            callId: "alreadyDelay",
            args: {
              action: "switch",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        1,
      );
      await enteredPromise;
      api.emit("input_audio_buffer.speech_started");
      release();
      const out = await w4OutputsAfter(api, 0, 1);
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/interrupted|view changed/i),
      });
      expect(w4Commands(client)).toHaveLength(0);
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(B.id);
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

function w4ReadyCall(client: { sent: readonly unknown[] }) {
  return client.sent
    .map((text) => JSON.parse(String(text)) as { type?: string; call?: string })
    .find((message) => message.type === "ready")?.call;
}

test("ending an old voice connection revokes only its call, not a new call on the same panel", async () => {
  const h = await setup();
  try {
    const A = (await createMap(h, "map", "A")) as { id: string };
    const B = (await createMap(h, "other", "B")) as { id: string };
    const panel = await w4Panel(h, "map");
    const saved = {
      ...defaultPreferences,
      model: models[0],
      mode: "canvas" as const,
      snapshots: true,
    };
    const first = await w4Open(h, saved, "map", panel);
    const firstCall = w4ReadyCall(first.client);
    expect(firstCall).toBeTruthy();
    const second = await w4Open(h, saved, "map", panel);
    const secondCall = w4ReadyCall(second.client);
    expect(secondCall).toBeTruthy();
    expect(secondCall).not.toBe(firstCall);
    await w4View(second.client, 1, A.id, { generation: 0 });
    await first.client.close();
    // The finished call cannot authorize another switch.
    const oldCall = (await h.behavior.callRpc("reserveBoardSwitch", {
      thread: "map",
      panel,
      generation: 1,
      guard: {
        id: "old-call",
        from: A.id,
        generation: 0,
        call: firstCall!,
      },
    })) as { ticket: number | null };
    expect(oldCall.ticket).toBeNull();
    // The second connection of the same panel still switches.
    second.api.emit("input_audio_buffer.speech_started");
    w4EmitTool(
      second.api,
      false,
      [
        {
          name: "canvas",
          callId: "afterOldClose",
          args: {
            action: "switch",
            boardId: B.id,
            targets: [],
            option: "",
          },
        },
      ],
      1,
    );
    await w4ApplySwitch(h, second.client, panel, "map", 1, 2, B.id);
    const out = await w4OutputsAfter(second.api, 0, 1);
    expect(JSON.parse(out[0].output)).toMatchObject({
      ok: true,
      boardId: B.id,
    });
    expect(await h.behavior.callRpc("boardFor", "map")).toBe(B.id);
    await second.client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("a late voiceCall registration does not revive an ended call and audio only has no call", async () => {
  let holdGet = false;
  let entered!: () => void;
  let enteredPromise = Promise.resolve();
  let release!: () => void;
  let gatePromise = Promise.resolve();
  const sdk = threadSdk({
    get: async ({ threadId }: { threadId: string }) => {
      if (threadId === "map" && holdGet) {
        holdGet = false;
        entered();
        await gatePromise;
      }
      return makeThreadResponse({ id: threadId, projectId: "p1" });
    },
  });
  const h = await setup(key, sdk);
  try {
    const A = (await createMap(h, "map", "A")) as { id: string };
    const panel = await w4Panel(h, "map");
    const saved = {
      ...defaultPreferences,
      model: models[0],
      mode: "canvas" as const,
      snapshots: true,
    };
    const { client, api } = await w4Open(h, saved, "map", panel);
    const call = w4ReadyCall(client);
    expect(call).toBeTruthy();
    await w4View(client, 1, A.id, { generation: 0 });
    holdGet = true;
    enteredPromise = new Promise((resolve) => (entered = resolve));
    gatePromise = new Promise((resolve) => (release = resolve));
    const late = h.behavior.callRpc("voiceCall", {
      thread: "map",
      panel,
      call,
    });
    await enteredPromise;
    await h.behavior.callRpc("voiceCallEnd", {
      thread: "map",
      panel,
      call,
    });
    release();
    await expect(late).rejects.toThrow(/unavailable/i);
    const reservation = (await h.behavior.callRpc("reserveBoardSwitch", {
      thread: "map",
      panel,
      generation: 1,
      guard: {
        id: "late-registration",
        from: A.id,
        generation: 0,
        call: call!,
      },
    })) as { ticket: number | null };
    expect(reservation.ticket).toBeNull();
    await client.close();
    // Audio only never creates a call ID or accepts tool registration.
    api.emit("input_audio_buffer.speech_started");
    const audioOnly = await w4Open(
      h,
      { ...saved, mode: "audio" as const },
      "map",
      panel,
    );
    expect(w4ReadyCall(audioOnly.client)).toBeUndefined();
    await expect(
      h.behavior.callRpc("voiceCall", {
        thread: "map",
        panel,
        call: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/unavailable/i);
    await audioOnly.client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(["gpt-realtime-2.1", "gpt-live-1.2"] as const)(
  "interrupted, late and duplicate cross-map switch events stay out of A's server recording (%s)",
  async (model) => {
    const h = await setup();
    try {
      const A = (await createMap(h, "map", "A")) as { id: string };
      const B = (await createMap(h, "other", "B SECRET_8821")) as {
        id: string;
      };
      const panel = await w4Panel(h, "map");
      const recording = (await h.behavior.callRpc("startTrace", {
        thread: "map",
        board: A.id,
        panel,
      })) as { session: string };
      const saved = {
        ...defaultPreferences,
        model,
        mode: "canvas" as const,
        snapshots: true,
      };
      await h.behavior.callRpc("saveVoiceSettings", saved);
      const params = new URLSearchParams({
        ...voiceChoice(saved),
        thread: "map",
        panel,
      });
      const client = await h.behavior.experimental_openWebSocket(
        "/conversation?" + params,
      );
      await client.receive(
        JSON.stringify({
          ...JSON.parse(offer),
          trace: { ...recording, call: crypto.randomUUID() },
        }),
      );
      await setImmediate();
      await client.receive(connected);
      const api = sockets.at(-1)!;
      api.onopen!();
      await w4View(client, 1, A.id, { generation: 0 });
      api.emit("input_audio_buffer.speech_started");
      const live = model === "gpt-live-1.2";
      w4EmitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "switchPending",
            args: {
              action: "switch",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        1,
      );
      const command = await w4WaitCommand(client, "switch");
      // A new utterance interrupts the pending switch command.
      api.emit("input_audio_buffer.speech_started");
      // The late panel result arrives after the interruption.
      await client.receive(
        JSON.stringify({
          type: "result",
          id: command.id,
          text: JSON.stringify({
            ok: true,
            boardId: B.id,
            ready: true,
          }),
        }),
      );
      await setImmediate();
      // A repeated function call and a rejected cross-map call of B.
      w4EmitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "switchPending",
            args: {
              action: "switch",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        2,
      );
      w4EmitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "otherMapCall",
            args: {
              action: "inspect",
              boardId: B.id,
              targets: ["a", "b"],
              option: "",
            },
          },
        ],
        3,
      );
      await setImmediate();
      await h.behavior.callRpc("stopTrace", {
        thread: "map",
        board: A.id,
        session: recording.session,
        panel,
      });
      const rows = (await h.behavior.callRpc("trace", {
        thread: "map",
        board: A.id,
        session: recording.session,
      })) as { seq: number }[];
      const details = await Promise.all(
        rows.map((row) =>
          h.behavior.callRpc("traceEvent", {
            thread: "map",
            board: A.id,
            session: recording.session,
            seq: row.seq,
          }),
        ),
      );
      const raw = JSON.stringify(details);
      expect(rows.length).toBeGreaterThan(0);
      expect(raw).toContain("model.interrupted");
      expect(raw).not.toContain(command.id as string);
      expect(raw).not.toContain("switchPending");
      expect(raw).not.toContain("otherMapCall");
      expect(raw).not.toContain(B.id);
      expect(raw).not.toContain("SECRET_8821");
      expect(await h.behavior.callRpc("boardFor", "map")).toBe(A.id);
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);
