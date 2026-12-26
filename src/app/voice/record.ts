export interface Recording {
  analyser: AnalyserNode;
  started: number;
  finish: () => void;
}

export async function record(
  signal: AbortSignal,
  onReady: (recording: Recording) => void,
) {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
    throw Error("Microphone recording is unavailable in this window.");

  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const stop = () => stream.getTracks().forEach((track) => track.stop());
  let audio: AudioContext | undefined;
  try {
    // The permission prompt can outlive the panel.
    signal.throwIfAborted();
    signal.addEventListener("abort", stop, { once: true });
    audio = new AudioContext();
    const analyser = audio.createAnalyser();
    audio.createMediaStreamSource(stream).connect(analyser);
    await audio.resume();
    signal.throwIfAborted();

    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    let confirmed = false;
    await new Promise<void>((resolve, reject) => {
      recorder.ondataavailable = ({ data }) => chunks.push(data);
      recorder.onerror = () => reject(Error("Voice recording failed."));
      recorder.onstop = () => resolve();
      recorder.start();
      onReady({
        analyser,
        started: performance.now(),
        finish() {
          if (recorder.state !== "recording") return;
          confirmed = true;
          recorder.stop();
        },
      });
    });
    signal.throwIfAborted();
    if (!confirmed) throw Error("The microphone disconnected.");
    const type = recorder.mimeType;
    const extension = type.split(";")[0].split("/")[1];
    const file = new File(chunks, "voice." + extension, { type });
    if (!file.size) throw Error("No audio recorded. Please try again.");
    return file;
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    void audio?.close();
  }
}
