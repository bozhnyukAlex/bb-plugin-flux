import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, test, vi } from "vitest";

import plugin from "../../src/server";
import {
  audioBacklog,
  frameSize,
  models,
  voicesFor,
} from "../../src/shared/conversation";
import {
  defaultPreferences,
  voiceChoice,
} from "../../src/shared/voice-settings";

const pcm = Buffer.alloc(frameSize * 2, 15).toString("base64");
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

function setup(secret = key) {
  vi.stubGlobal("WebSocket", Provider);
  const host = createFakePluginHost({
    pluginId: "flux",
    settings: { openaiApiKey: secret },
  });
  plugin(host.bb);
  return host.harness;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sockets.length = 0;
});

test("a missing key and unknown models fail before connecting", async () => {
  const h = setup("");
  try {
    expect(await h.behavior.callRpc("voiceSettings", null)).toEqual({
      configured: false,
      preferences: defaultPreferences,
    });
    const missing = await h.behavior.experimental_openWebSocket(path);
    expect(missing.sent.join("")).toContain("OpenAI API key");
    expect(missing.closeCalls).toHaveLength(1);
    const unknown = await h.behavior.experimental_openWebSocket(
      path.replace("gpt-realtime-2.1", "other"),
    );
    expect(unknown.closeCalls).toHaveLength(1);
    expect(sockets).toHaveLength(0);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("rejects unknown and Live-only voices before connecting to Realtime", async () => {
  const h = setup();
  try {
    for (const voice of ["yomna", "unknown"]) {
      const client = await h.behavior.experimental_openWebSocket(
        path.replace("marin", voice),
      );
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
    const h = setup();
    try {
      const voices = voicesFor(model);
      expect(new Set(voices).size).toBe(model === "gpt-live-1.2" ? 48 : 10);
      for (const voice of voices) {
        await h.behavior.callRpc("saveVoiceSettings", {
          ...defaultPreferences,
          model,
          voices: { ...defaultPreferences.voices, [model]: voice },
        });
        const client = await h.behavior.experimental_openWebSocket(
          "/conversation?model=" + model + "&voice=" + voice,
        );
        const api = sockets.at(-1)!;
        api.onopen!();
        expect(JSON.stringify(api.sent[0])).not.toContain('"name":"draw"');
        expect(api.sent[0]).toMatchObject({
          session: {
            instructions: expect.stringMatching(
              /нейтральное литературное русское произношение.*короткие паузы/,
            ),
            audio: { output: { voice } },
          },
        });
        await client.close();
      }
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("Realtime waits for session.updated, truncates playback and ignores late audio", async () => {
  const h = setup();
  try {
    expect(await h.behavior.callRpc("voiceSettings", null)).toEqual({
      configured: true,
      preferences: defaultPreferences,
    });
    const client = await h.behavior.experimental_openWebSocket(path);
    const [api] = sockets;
    expect(api.url).toBe(
      "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
    );
    expect(api.init.headers.Authorization).toBe("Bearer " + key);
    api.onopen!();
    api.emit("session.created");
    const input = JSON.stringify({ type: "audio", pcm });
    await client.receive(input);
    expect(client.sent).toHaveLength(0);
    expect(api.sent).toMatchObject([
      {
        type: "session.update",
        session: {
          type: "realtime",
          audio: {
            input: { turn_detection: { interrupt_response: true } },
            output: { voice: "marin" },
          },
        },
      },
    ]);
    api.emit("session.updated");
    await client.receive(input);
    expect(api.sent[1]).toEqual({
      type: "input_audio_buffer.append",
      audio: pcm,
    });
    api.emit("response.output_audio.delta", { delta: pcm, item_id: "a" });
    api.emit("input_audio_buffer.speech_started");
    await client.receive(JSON.stringify({ type: "cut", item: "a", ms: 13 }));
    expect(api.sent[2]).toEqual({
      type: "conversation.item.truncate",
      item_id: "a",
      audio_end_ms: 13,
      content_index: 0,
    });
    api.emit("response.output_audio.delta", { delta: pcm, item_id: "a" });
    api.emit("response.output_audio.delta", { delta: pcm, item_id: "b" });
    expect(client.sent.map((v) => JSON.parse(String(v)))).toEqual([
      { type: "ready" },
      { type: "audio", pcm, item: "a" },
      { type: "interrupt" },
      { type: "audio", pcm, item: "b" },
    ]);
    await client.close();
    expect(api.readyState).toBe(3);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("GPT-Live streams its own protocol and closes the paid session", async () => {
  const h = setup();
  try {
    await h.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      model: "gpt-live-1.2",
      voices: { ...defaultPreferences.voices, "gpt-live-1.2": "cedar" },
    });
    const client = await h.behavior.experimental_openWebSocket(
      "/conversation?model=gpt-live-1.2&voice=cedar",
    );
    const [api] = sockets;
    expect(api.url).toBe("wss://api.openai.com/v1/live/sessions");
    api.onopen!();
    expect(api.sent[0]).toMatchObject({
      type: "session.start",
      session: { model: "gpt-live-1.2", audio: { output: { voice: "cedar" } } },
    });
    api.emit("session.started");
    await client.receive(JSON.stringify({ type: "audio", pcm }));
    expect(api.sent[1]).toEqual({
      type: "session.input_audio.append",
      audio: pcm,
    });
    api.emit("session.output_audio.delta", { delta: pcm });
    api.emit("session.output_audio.delta", { delta: pcm });
    expect(client.sent.map((v) => JSON.parse(String(v)))).toEqual([
      { type: "ready" },
      { type: "audio", pcm, pts: 0 },
      { type: "audio", pcm, pts: frameSize },
    ]);
    const silence = Buffer.alloc(frameSize * 2).toString("base64");
    for (let i = 0; i < 100; i++)
      api.emit("session.output_audio.delta", { delta: silence });
    expect(JSON.parse(String(client.sent.at(-1)))).toEqual({
      type: "audio",
      pcm: "",
      pts: 22 * frameSize,
    });
    expect(client.sent).toHaveLength(24);
    api.emit("session.output_audio.delta", { delta: pcm });
    expect(JSON.parse(String(client.sent.at(-1))).pts).toBe(102 * frameSize);
    await client.receive('{"type":"end"}');
    expect(api.sent.at(-1)).toEqual({ type: "session.close" });
    api.emit("session.closed");
    expect(api.readyState).toBe(3);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("provider failures are sanitized and never cause a second connection", async () => {
  const h = setup();
  try {
    const client = await h.behavior.experimental_openWebSocket(path);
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
  const h = setup();
  try {
    vi.useFakeTimers();
    const settings = { ...defaultPreferences, model };
    await h.behavior.callRpc("saveVoiceSettings", settings);
    const client = await h.behavior.experimental_openWebSocket(
      "/conversation?" + new URLSearchParams(voiceChoice(settings)),
    );
    sockets[0].emit(
      model === "gpt-live-1.2" ? "session.started" : "session.updated",
    );
    for (let i = 0; i < 31; i++) {
      await client.receive(JSON.stringify({ type: "audio", pcm }));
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
  const h = setup();
  try {
    vi.useFakeTimers();
    const first = await h.behavior.experimental_openWebSocket(path);
    vi.advanceTimersByTime(16000);
    expect(first.closeCalls).toHaveLength(1);
    expect(sockets[0].readyState).toBe(3);
    const client = await h.behavior.experimental_openWebSocket(path);
    sockets[1].emit("session.updated");
    vi.advanceTimersByTime(310000);
    expect(client.closeCalls).toHaveLength(1);
    expect(sockets[1].readyState).toBe(3);
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each([true, false])(
  "returns a tool result before the next response (Live = %s)",
  async (live) => {
    const h = setup();
    try {
      await h.behavior.callRpc("saveVoiceSettings", {
        ...defaultPreferences,
        model: live ? models[1] : models[0],
        mode: "agents",
        snapshots: true,
      });
      const client = await h.behavior.experimental_openWebSocket(
        (live ? path.replace("gpt-realtime-2.1", "gpt-live-1.2") : path) +
          "&access=on-warning&work=agents",
      );
      const [api] = sockets;
      api.onopen!();
      const tools = [
        { name: "canvas" },
        {
          name: "draw",
          parameters: { type: "object", additionalProperties: false },
        },
        {
          name: "draft_map",
          parameters: { type: "object", additionalProperties: false },
        },
        {
          name: "memory",
          parameters: { type: "object", additionalProperties: false },
        },
        {
          name: "tasks",
          parameters: { type: "object", additionalProperties: false },
        },
      ];
      const instructions = expect.stringContaining("shared whiteboard");
      expect(api.sent[0]).toMatchObject({
        session: live
          ? { instructions, delegation: { responses: { tools, instructions } } }
          : { tools, instructions },
      });
      api.emit(live ? "session.started" : "session.updated");
      await client.receive(
        JSON.stringify({ type: "view", version: 7, text: "map here" }),
      );
      expect(api.sent[1].type).toBe(
        live ? "session.thinking.append" : "conversation.item.create",
      );
      const emit = (type: string, fields: object) =>
        live
          ? api.emit("response.event", {
              delegation_id: "d",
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
            arguments: JSON.stringify(command),
          },
        });
      expect(client.sent.length).toBe(1);
      emit(live ? "response.completed" : "response.done", {
        response: { id: "r", status: "completed", output: [] },
      });
      expect(client.sent.length).toBe(2);
      const msg = JSON.parse(String(client.sent[1]));
      expect(msg).toMatchObject({ type: "command", version: 7, command });
      await client.receive(
        JSON.stringify({ type: "result", id: "other", text: "invalid" }),
      );
      expect(api.sent.length).toBe(2);
      await client.receive(
        JSON.stringify({
          type: "result",
          id: msg.id,
          text: "ok",
          image: png,
        }),
      );
      const create = live ? "response.item.create" : "conversation.item.create";
      expect(api.sent.slice(2)).toMatchObject([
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
  const h = setup();
  try {
    await h.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      mode: "canvas",
    });
    const client = await h.behavior.experimental_openWebSocket(
      path + "&access=map&work=memory",
    );
    const [api] = sockets;
    api.onopen!();
    api.emit("session.updated");
    const view = (version: number) =>
      client.receive(
        JSON.stringify({ type: "view", version, text: "current" }),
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
          arguments: JSON.stringify({ action, targets: [], option: "" }),
        },
      });
      api.emit("response.done", {
        response: { id: action, status: "completed" },
      });
      await Promise.resolve();
    }
    expect(client.sent).toHaveLength(1);
    expect(JSON.stringify(api.sent)).toContain("Permission denied");
    expect(JSON.stringify(api.sent)).toContain("View changed");
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("an image does not trip the audio guard but a stalled stream does", () => {
  const overloaded = audioBacklog();
  expect(overloaded(4000000)).toBe(false);
  expect(overloaded(0)).toBe(false);
  for (let i = 0; i < 99; i++) expect(overloaded(4000000)).toBe(false);
  expect(overloaded(4000000)).toBe(true);
  expect(overloaded(0)).toBe(false);
});

test("settings keep the API key private and reject invalid combinations", async () => {
  const h = setup();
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
    const h = setup();
    try {
      const saved = { ...defaultPreferences, model, mode: "canvas" as const };
      const route = "/conversation?" + new URLSearchParams(voiceChoice(saved));
      await h.behavior.callRpc("saveVoiceSettings", saved);
      for (const url of [
        route.replace("memory", "agents"),
        route.replace("map", "on-warning"),
        route.replace("marin", "ash"),
      ]) {
        const stale = await h.behavior.experimental_openWebSocket(url);
        expect(stale.sent.join("")).toContain("Voice settings changed");
      }
      expect(sockets).toHaveLength(0);
      const client = await h.behavior.experimental_openWebSocket(route);
      const api = sockets[0];
      api.onopen!();
      const session = JSON.stringify(api.sent[0]);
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
  const h = setup();
  try {
    await h.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      snapshots: true,
    });
    const client = await h.behavior.experimental_openWebSocket(path);
    sockets[0].onopen!();
    sockets[0].emit("session.updated");
    await h.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      mode: "agents",
      snapshots: true,
    });
    await client.receive(
      JSON.stringify({ type: "view", version: 1, text: "private map" }),
    );
    expect(sockets[0].sent).toHaveLength(1);
    expect(JSON.stringify(sockets[0].sent)).not.toContain("private map");
    await client.close();
    const next = await h.behavior.experimental_openWebSocket(
      path + "&access=on-warning&work=agents",
    );
    sockets[1].onopen!();
    expect(JSON.stringify(sockets[1].sent)).toContain('"name":"tasks"');
    await next.close();
  } finally {
    await h.lifecycle.dispose();
  }
});
