import { expect, type Page, type WebSocketRoute } from "@playwright/test";

export { openServerCall, switchCommand } from "./server-call";

type VoicePeerOptions = {
  /** Server-issued call ID, or a provider that waits for the real server call. */
  call?: string | (() => Promise<string | undefined> | string | undefined);
};

// Stand in for OpenAI with a second peer in the browser. The panel still
// negotiates real ICE, receives an audio track and waits for server readiness.
export async function voicePeer(page: Page, options: VoicePeerOptions = {}) {
  const remote = await page.evaluateHandle(async () => {
    const peer = new RTCPeerConnection({ iceServers: [] });
    const context = new AudioContext();
    const dest = context.createMediaStreamDestination();
    const tone = context.createOscillator();
    const volume = context.createGain();
    volume.gain.value = 0;
    tone.connect(volume).connect(dest);
    tone.start();
    peer.addTrack(dest.stream.getAudioTracks()[0], dest.stream);
    const player = new Audio();
    peer.ontrack = ({ track }) => {
      player.srcObject = new MediaStream([track]);
      void player.play();
    };
    peer.ondatachannel = ({ channel }) => {
      channel.onclose = () => {
        player.srcObject = null;
        peer.close();
        void context.close();
      };
    };
    return { peer, volume, context };
  });
  return {
    listen(
      ws: WebSocketRoute,
      receive?: (message: string | Buffer) => void,
      call?: () => Promise<string | undefined> | string | undefined,
    ) {
      ws.onMessage(async (data) => {
        const m = JSON.parse(String(data));
        expect(["audio", "cut"]).not.toContain(m.type);
        if (m.type === "offer") {
          const sdp = await remote.evaluate(async ({ peer }, offer: string) => {
            await peer.setRemoteDescription({ type: "offer", sdp: offer });
            await peer.setLocalDescription(await peer.createAnswer());
            if (peer.iceGatheringState !== "complete")
              await new Promise<void>((resolve) => {
                peer.onicegatheringstatechange = () => {
                  if (peer.iceGatheringState === "complete") resolve();
                };
              });
            return peer.localDescription!.sdp;
          }, m.sdp);
          ws.send(JSON.stringify({ type: "answer", sdp }));
        } else if (m.type === "connected") {
          const value =
            typeof call === "function" ? await call() : (call ?? options.call);
          ws.send(
            JSON.stringify({
              type: "ready",
              ...(typeof value === "string" && value ? { call: value } : {}),
            }),
          );
        } else receive?.(data);
      });
    },
    speak: (seconds: number) =>
      remote.evaluate(async ({ context, volume }, duration) => {
        await context.resume();
        volume.gain.setValueAtTime(0.1, context.currentTime);
        volume.gain.setValueAtTime(0, context.currentTime + duration);
      }, seconds),
    state: () => remote.evaluate(({ peer }) => peer.connectionState),
    energy: () =>
      remote.evaluate(async ({ peer }) => {
        const stats = await peer.getStats();
        let energy = 0;
        stats.forEach((s) => {
          if (s.type === "inbound-rtp") energy = s.totalAudioEnergy;
        });
        return energy;
      }),
  };
}
