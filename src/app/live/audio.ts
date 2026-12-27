// Adapted from Steve Frost's bb-plugin-voice-mode v0.4.1 (MIT).
// See THIRD_PARTY_NOTICES.md for copyright and permission.
import {
  frameSize,
  type FromProvider,
  sampleRate,
} from "../../shared/conversation";
import { JitterBuffer } from "./jitter";

function base64FromInt16(samples: Int16Array): string {
  const bytes = new Uint8Array(
    samples.buffer,
    samples.byteOffset,
    samples.byteLength,
  );
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function float32FromBase64Pcm16(base64: string): Float32Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const pcm = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 0x8000;
  return out;
}

// Both directions use the same device clock. A busy canvas cannot block the
// local interruption or make a delayed network packet restart a cut reply.
export function workletSource() {
  return `
 const JitterBuffer = ${JitterBuffer.toString()};
 class FluxDuplex extends AudioWorkletProcessor {
   constructor() {
     super();
     this.playout = new JitterBuffer(sampleRate, 0.004);
     this.frame = new Int16Array(${frameSize});
     this.index = 0;
     this.energy = 0;
     this.output = 0;
     this.loud = 0;
     this.quiet = 0;
     this.muted = false;
     this.interrupted = false;
     this.item = "";
     this.cut = "";
     this.port.onmessage = ({ data }) => {
       if (data.type === "mute") {
         this.muted = data.muted;
         this.frame.fill(0);
         this.energy = 0;
       } else if (data.type === "interrupt") {
         this.interrupt();
       } else if (!data.samples.length && data.pts !== undefined) {
         this.playout.end(data.pts, currentFrame);
       } else if (!this.interrupted && (!data.item || data.item !== this.cut)) {
         if (data.item && data.item !== this.item) {
           this.item = data.item;
           this.start = this.playout.lastEnd ?? 0;
         }
         this.playout.push(data.samples, data.pts ?? null, currentFrame);
       }
     };
   }
   interrupt(){
     const p = this.playout;
     if (this.item) {
       this.cut = this.item;
       if (p.lastEnd > p.readPts) {
         const ms = Math.max(0, Math.floor((p.readPts - this.start) * 1000 / sampleRate));
         this.port.postMessage({type:"cut", item:this.item, ms});
       }
       this.item = "";
     }
     p.flush();
     this.output = 0;
   }
   capture(){
     const rms = Math.sqrt(this.energy / this.frame.length);
     this.loud = rms > 0.04 ? this.loud + 1 : 0;
     this.quiet = this.loud ? 0 : this.quiet + 1;
     if (!this.interrupted && this.loud >= 5 && (this.playout.hasQueuedSpeech || this.output > 0.004)) {
       this.interrupted = true;
       this.interrupt();
     }
     if (this.quiet >= 3) this.interrupted = false;
     this.port.postMessage({type:"frame", samples:this.frame, rms, output:this.output});
     this.output = 0;
     this.energy = 0;
     this.index = 0;
   }
   process(inputs,outputs){
     const out = outputs[0][0];
     this.playout.render(out, currentFrame);
     this.output = Math.max(this.output, this.playout.level);
     const mic = inputs[0][0];
     for(let i=0;i<out.length;i++){
       const x = this.muted || !mic ? 0 : Math.max(-1,Math.min(1,mic[i]));
       this.frame[this.index++] = x < 0 ? x * 32768 : x * 32767;
       this.energy += x*x;
       if(this.index === this.frame.length) this.capture();
     }
     return true;
   }
 }
 registerProcessor("flux-duplex",FluxDuplex);
 `;
}

type AudioEvent =
  | { type: "frame"; samples: Int16Array; rms: number; output: number }
  | { type: "cut"; item: string; ms: number };

export async function openAudio(
  signal: AbortSignal,
  receive: (frame: AudioEvent) => void,
  lost: () => void,
) {
  if (!navigator.mediaDevices?.getUserMedia)
    throw Error("Microphone access is unavailable in this window.");
  const context = new AudioContext({ sampleRate, latencyHint: "interactive" });
  signal.addEventListener("abort", () => void context.close(), { once: true });
  await context.resume();
  signal.throwIfAborted();
  const url = URL.createObjectURL(
    new Blob([workletSource()], { type: "text/javascript" }),
  );
  try {
    await context.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  signal.throwIfAborted();
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  const tracks = mic.getAudioTracks();
  const release = () => tracks.forEach((track) => track.stop());
  if (signal.aborted) release();
  signal.throwIfAborted();
  signal.addEventListener("abort", release, { once: true });
  for (const track of tracks) track.addEventListener("ended", lost, { signal });
  const node = new AudioWorkletNode(context, "flux-duplex", {
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: "explicit",
  });
  const source = context.createMediaStreamSource(mic);
  node.port.onmessage = ({ data }: MessageEvent<AudioEvent>) => {
    if (signal.aborted) return;
    if (data.type === "cut")
      data.ms = Math.max(
        0,
        data.ms - Math.round(1000 * (context.outputLatency || 0)),
      );
    receive(data);
  };
  node.onprocessorerror = lost;
  source.connect(node).connect(context.destination);
  signal.addEventListener(
    "abort",
    () => {
      source.disconnect();
      node.disconnect();
      node.port.close();
    },
    { once: true },
  );
  return {
    mute(muted: boolean) {
      for (const track of tracks) track.enabled = !muted;
      node.port.postMessage({ type: "mute", muted });
    },
    play(data: Extract<FromProvider, { type: "audio" | "interrupt" }>) {
      if (data.type === "interrupt") return node.port.postMessage(data);
      const samples = float32FromBase64Pcm16(data.pcm);
      node.port.postMessage({ samples, item: data.item, pts: data.pts }, [
        samples.buffer,
      ]);
    },
  };
}

export { base64FromInt16 };
