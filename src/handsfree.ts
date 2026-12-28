// Hands-free conversation: the microphone stays open, a pause sends what was said,
// and (when allowed) speaking over the assistant stops it.
import { invoke } from "@tauri-apps/api/core";
import { encodeWav } from "./audio";
import { createVad } from "./vad";

const RATE = 16000;

type Host = {
  /** A reply is being written or read aloud. */
  answering(): boolean;
  interrupt(): void;
  /** Sends the words once the assistant is free. */
  submit(text: string, live: () => boolean): Promise<void>;
  onError(message: string): void;
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function initHandsFree({ answering, interrupt, submit, onError }: Host) {
  const toggle = $<HTMLInputElement>("handsfree");
  const bargeIn = $<HTMLInputElement>("barge-in");
  const options = $("handsfree-options");
  const state = $("handsfree-state");
  let close: (() => void) | null = null;
  let session = 0; // bumped on every switch, so a slow start or transcript is dropped
  let queue = Promise.resolve();

  const show = (text: string) => (state.textContent = text);

  bargeIn.checked = localStorage.getItem("barge-in") === "on";
  bargeIn.addEventListener("change", () => localStorage.setItem("barge-in", bargeIn.checked ? "on" : "off"));

  async function start(mine: number) {
    const config = await invoke<{ stt_enabled: boolean }>("get_voice_config");
    if (!config.stt_enabled) throw new Error("turn on speech recognition in Settings, Listen tab");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    let context: AudioContext;
    try {
      context = new AudioContext({ sampleRate: RATE });
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      throw error;
    }
    const release = () => {
      stream.getTracks().forEach((track) => track.stop());
      void context.close();
    };
    try {
      await context.audioWorklet.addModule("/pcm-worklet.js");
      await context.resume();
    } catch (error) {
      release();
      throw error;
    }
    if (mine !== session) return release();
    close = release;

    const vad = createVad(RATE, answering);
    const node = new AudioWorkletNode(context, "pcm", { numberOfOutputs: 0 });
    node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      if (mine !== session) return;
      // Without barge-in the microphone is deaf while the assistant answers.
      if (answering() && !bargeIn.checked) {
        vad.reset();
        return show("Waiting for the reply to finish");
      }
      if (state.textContent === "Waiting for the reply to finish") show("Listening");
      const event = vad.push(data);
      if (!event) return;
      if (event.type === "start") {
        if (answering()) interrupt();
        show("Recording what you say");
      } else {
        show("Listening");
        if (event.type === "end") send(event.samples, mine);
      }
    };
    context.createMediaStreamSource(stream).connect(node);
    show("Listening");
  }

  function send(samples: Float32Array, mine: number) {
    // Transcribed one at a time, so sentences arrive in the order they were said.
    queue = queue.then(async () => {
      if (mine !== session) return;
      try {
        const text = await invoke<string>("transcribe", encodeWav(samples, RATE));
        if (mine === session && text) await submit(text, () => mine === session);
      } catch (error) {
        onError(`Could not recognize speech: ${error}`);
      }
    });
  }

  function stop() {
    session++;
    close?.();
    close = null;
  }

  function apply() {
    stop();
    options.hidden = !toggle.checked;
    if (!toggle.checked) return show("Off");
    const mine = session;
    show("Opening the microphone");
    start(mine).catch((error) => {
      if (mine !== session) return;
      toggle.checked = false;
      options.hidden = true;
      show("Off");
      onError(`Hands-free could not start: ${error instanceof Error ? error.message : error}`);
    });
  }

  // Off on every start: an open microphone is always a fresh choice.
  toggle.checked = false;
  toggle.addEventListener("change", apply);
  apply();
}
