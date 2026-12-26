// Text-to-speech with lip-sync, and push-to-talk speech-to-text.
import { invoke } from "@tauri-apps/api/core";
import { encodeWav, mouthLevel, speakableText, takeSentences } from "./audio";
import { clearedKeys, showKey } from "./keys";
import { type Shape, vowelShape } from "./visemes";

type VoiceConfig = {
  tts_enabled: boolean;
  tts_url: string;
  tts_model: string;
  tts_voice: string;
  tts_key: string;
  stt_enabled: boolean;
  stt_url: string;
  stt_model: string;
  stt_key: string;
  stt_language: string;
  tts_key_set: boolean;
  stt_key_set: boolean;
};
type Mouth = { setMouth(source: (() => number | Shape) | null): void };

const STT_RATE = 16000;
const MIN_RECORDING_S = 0.3;
const MAX_RECORDING_MS = 60_000;

export function initVoice(
  avatar: Mouth,
  onError: (message: string) => void,
  /** Language code to speak in; empty reads the text as it is. */
  language: () => string,
) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const form = $<HTMLFormElement>("settings-form");
  const talk = $<HTMLButtonElement>("talk");
  const status = $("status");
  const input = $<HTMLInputElement>("message");
  let config: VoiceConfig | undefined;

  const context = new AudioContext();
  let turn = 0; // bumped by stop(), so late audio is dropped
  let waiting = 0; // sentences of this turn still to be read
  let source: AudioBufferSourceNode | null = null;
  let utterance: SpeechSynthesisUtterance | null = null;

  function stop() {
    turn++;
    waiting = 0;
    source?.stop();
    source = null;
    utterance = null;
    speechSynthesis.cancel();
    avatar.setMouth(null);
  }

  // speechSynthesis gives no samples, so the mouth just flaps while it talks.
  function sayLocally(text: string, lang: string, mine: number) {
    return new Promise<void>((resolve) => {
      utterance = new SpeechSynthesisUtterance(text);
      const match = speechSynthesis.getVoices().find((v) => v.lang.startsWith(lang));
      if (match) utterance.voice = match;
      utterance.lang = match?.lang ?? lang;
      utterance.onstart = () => {
        if (mine === turn) avatar.setMouth(() => Math.abs(Math.sin(performance.now() * 0.012)));
      };
      utterance.onend = utterance.onerror = () => resolve();
      speechSynthesis.speak(utterance);
    });
  }

  async function play(data: ArrayBuffer, mine: number) {
    await context.resume();
    const buffer = await context.decodeAudioData(data);
    if (mine !== turn) return;
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    const samples = new Float32Array(analyser.fftSize);
    const spectrum = new Float32Array(analyser.frequencyBinCount);
    analyser.smoothingTimeConstant = 0.4; // vowels change quickly
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(analyser).connect(context.destination);
    await new Promise<void>((resolve) => {
      node.onended = () => resolve();
      source = node;
      node.start();
      avatar.setMouth(() => {
        analyser.getFloatTimeDomainData(samples);
        analyser.getFloatFrequencyData(spectrum);
        return vowelShape(spectrum, context.sampleRate / analyser.fftSize, mouthLevel(samples));
      });
    });
  }

  /** Reads a reply aloud sentence by sentence while it is still being written. */
  function reply() {
    stop();
    const mine = turn;
    let queue = Promise.resolve();
    let from = 0;
    let ended = false;
    let failed = false;

    function say(sentence: string) {
      const text = speakableText(sentence);
      if (!text) return;
      // Ask for the audio now, so it is ready when the sentence before it ends.
      const lang = language();
      const spoken = lang ? invoke<string>("translate", { text, language: lang }) : Promise.resolve(text);
      const audio = config!.tts_url.trim()
        ? spoken.then((words) => invoke<ArrayBuffer>("speak", { text: words }))
        : null;
      // Both are reported when the sentence's turn to play comes.
      spoken.catch(() => {});
      audio?.catch(() => {});
      waiting++;
      queue = queue.then(async () => {
        if (mine !== turn) return;
        if (failed) return void waiting--;
        try {
          if (audio) await play(await audio, mine);
          else await sayLocally(await spoken, lang || "vi", mine);
          if (mine === turn) avatar.setMouth(null);
        } catch (error) {
          failed = true;
          if (mine !== turn) return;
          avatar.setMouth(null);
          onError(`Không đọc được: ${error}`);
        } finally {
          if (mine === turn) waiting--;
        }
      });
    }

    function feed(textSoFar: string, final: boolean) {
      if (ended || mine !== turn || !config?.tts_enabled) return;
      ended = final;
      const step = takeSentences(textSoFar, from, final);
      from = step.next;
      step.sentences.forEach(say);
    }

    return {
      update: (textSoFar: string) => feed(textSoFar, false),
      end: (full: string) => feed(full, true),
    };
  }

  // The reader window has no microphone or settings UI: only reading aloud, always on.
  if (!talk) {
    const load = () => invoke<VoiceConfig>("get_voice_config").then((c) => (config = { ...c, tts_enabled: true }));
    load().catch((error) => onError(String(error)));
    window.addEventListener("focus", () => void load());
    document.addEventListener("keydown", (event) => event.key === "Escape" && stop());
    return { reply, stop, speaking: () => waiting > 0 };
  }

  // ---- push-to-talk ----
  let held = false;
  let busy = false;
  let recorder: MediaRecorder | null = null;
  let limit = 0;

  function idle() {
    talk.textContent = "Giữ để nói";
    talk.setAttribute("aria-pressed", "false");
  }

  async function toWav(blob: Blob) {
    const audio = await context.decodeAudioData(await blob.arrayBuffer());
    if (audio.duration < MIN_RECORDING_S) return null;
    const offline = new OfflineAudioContext(1, Math.ceil(audio.duration * STT_RATE), STT_RATE);
    const node = offline.createBufferSource();
    node.buffer = audio;
    node.connect(offline.destination);
    node.start();
    return encodeWav((await offline.startRendering()).getChannelData(0), STT_RATE);
  }

  async function transcribe(chunks: Blob[]) {
    status.textContent = "Đang nhận giọng nói";
    try {
      const wav = await toWav(new Blob(chunks));
      const text = wav && (await invoke<string>("transcribe", wav));
      if (text) {
        // Left in the box so a mis-heard sentence is not sent by itself.
        input.value = input.value ? `${input.value} ${text}` : text;
        input.focus();
      }
      status.textContent = "Sẵn sàng";
    } catch (error) {
      status.textContent = "Lỗi";
      onError(`Không nhận được giọng nói: ${error}`);
    } finally {
      busy = false;
    }
  }

  async function press() {
    if (held || busy) return;
    held = true;
    busy = true;
    stop();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const release = () => stream.getTracks().forEach((track) => track.stop());
      // Released while the microphone (or its permission prompt) was still opening.
      if (!held) {
        release();
        busy = false;
        return;
      }
      const chunks: Blob[] = [];
      recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (event) => chunks.push(event.data);
      recorder.onstop = () => {
        release();
        void transcribe(chunks);
      };
      recorder.start();
      limit = window.setTimeout(letGo, MAX_RECORDING_MS);
      talk.textContent = "Đang nghe, thả để dừng";
      talk.setAttribute("aria-pressed", "true");
      status.textContent = "Đang nghe";
    } catch (error) {
      held = false;
      busy = false;
      onError(`Không dùng được micro: ${error}`);
    }
  }

  function letGo() {
    held = false;
    clearTimeout(limit);
    if (recorder?.state === "recording") recorder.stop();
    recorder = null;
    idle();
  }

  talk.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    talk.setPointerCapture(event.pointerId);
    void press();
  });
  talk.addEventListener("pointerup", letGo);
  talk.addEventListener("pointercancel", letGo);
  talk.addEventListener("blur", letGo);
  const isHoldKey = (event: KeyboardEvent) => event.key === " " || event.key === "Enter";
  talk.addEventListener("keydown", (event) => {
    if (!isHoldKey(event)) return;
    event.preventDefault();
    if (!event.repeat) void press();
  });
  talk.addEventListener("keyup", (event) => isHoldKey(event) && letGo());
  document.addEventListener("keydown", (event) => event.key === "Escape" && stop());

  // ---- settings ----
  function apply(next: VoiceConfig) {
    config = next;
    talk.hidden = !next.stt_enabled;
    if (!next.tts_enabled) stop();
  }
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const report = (error: unknown) => onError(String(error));
  const load = () => invoke<VoiceConfig>("get_voice_config").then(apply);

  // One press fills a working cloud setup; nothing is saved until "Lưu".
  const gemini = "https://generativelanguage.googleapis.com/v1beta";
  function preset(button: string, values: Record<string, string>) {
    $(button).addEventListener("click", () => {
      for (const [name, value] of Object.entries(values)) field(name).value = value;
    });
  }
  // A preset for another server drops that server's key, visibly, before saving.
  for (const kind of ["tts", "stt"]) {
    $(`${kind}-gemini`).addEventListener("click", () => {
      if (!field(`${kind}_url`).value.startsWith(gemini)) field(`${kind}_key_clear`).checked = true;
    });
  }
  preset("tts-gemini", { tts_url: gemini, tts_model: "gemini-3.8-flash-lite-tts", tts_voice: "Kore", tts_key: "" });
  preset("stt-gemini", { stt_url: gemini, stt_model: "gemini-3.1-flash-lite", stt_key: "" });
  $("tts-gemini").addEventListener("click", () => (field("tts_enabled").checked = true));
  $("stt-gemini").addEventListener("click", () => (field("stt_enabled").checked = true));

  $("settings-open").addEventListener("click", () => {
    load().then(() => {
      const { tts_key_set, stt_key_set, ...shown } = config!;
      for (const [name, value] of Object.entries(shown)) {
        if (typeof value === "boolean") field(name).checked = value;
        else field(name).value = value;
      }
      showKey(form, "tts_key", tts_key_set);
      showKey(form, "stt_key", stt_key_set);
    }, report);
  });
  form.addEventListener("submit", () => {
    if (!config) return; // never loaded: do not overwrite the file with blank fields
    const { tts_key_set, stt_key_set, ...shown } = config;
    const next = Object.fromEntries(
      Object.entries(shown).map(([name, value]) => [
        name,
        typeof value === "boolean" ? field(name).checked : field(name).value,
      ]),
    ) as VoiceConfig;
    const clear = clearedKeys(form, ["tts_key", "stt_key"]);
    invoke("set_voice_config", { config: next, clear }).then(load).catch(report);
  });

  idle();
  load().catch(report);
  /** A reply is being read aloud. */
  const speaking = () => waiting > 0;

  return { reply, stop, speaking };
}
