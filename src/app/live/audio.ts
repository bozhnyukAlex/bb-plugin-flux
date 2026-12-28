function meter(context: AudioContext, stream: MediaStream) {
  const analyser = context.createAnalyser();
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return () => {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.sqrt(sum / samples.length);
  };
}

export async function openAudio(
  signal: AbortSignal,
  fail: (message: string) => void,
) {
  const context = new AudioContext();
  signal.addEventListener("abort", () => void context.close(), { once: true });
  await context.resume();
  signal.throwIfAborted();
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  const [track] = mic.getAudioTracks();
  if (signal.aborted) track.stop();
  signal.throwIfAborted();
  // Don't transmit microphone audio until the server can handle tools.
  track.enabled = false;
  track.onended = () =>
    fail("Microphone disconnected. Check your audio device.");
  signal.addEventListener("abort", () => track.stop(), { once: true });
  const peer = new RTCPeerConnection();
  const speaker = new Audio();
  signal.addEventListener(
    "abort",
    () => {
      peer.close();
      speaker.pause();
      speaker.srcObject = null;
    },
    { once: true },
  );
  const input = meter(context, mic);
  let output: (() => number) | undefined;
  peer.ontrack = ({ track }) => {
    if (signal.aborted) return;
    const stream = new MediaStream([track]);
    output = meter(context, stream);
    speaker.srcObject = stream;
    void speaker.play().catch(() => fail("Could not play voice audio."));
  };
  peer.addTrack(track, mic);
  const events = peer.createDataChannel("oai-events");
  events.onclose = () =>
    fail("Voice connection ended. Start a new conversation.");
  return {
    peer,
    events,
    async offer() {
      await peer.setLocalDescription(await peer.createOffer());
      if (peer.iceGatheringState !== "complete") {
        await new Promise<void>((resolve, reject) => {
          signal.throwIfAborted();
          peer.onicegatheringstatechange = () => {
            if (peer.iceGatheringState === "complete") resolve();
          };
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      }
      return peer.localDescription!.sdp;
    },
    mute(muted: boolean) {
      track.enabled = !muted;
    },
    monitor(levels: (input: number, output: number) => void) {
      // The guide uses 20 ms ticks. Only meter levels, never buffer audio.
      const timer = setInterval(
        () => levels(track.enabled ? input() : 0, output?.() ?? 0),
        20,
      );
      signal.addEventListener("abort", () => clearInterval(timer), {
        once: true,
      });
    },
  };
}
