// Text-to-speech with lip-sync, and push-to-talk speech-to-text.
import { Channel, invoke } from "@tauri-apps/api/core";
import { decodeRecording, encodeWav, mouthLevel, speakableText, takeSentences, voiceName, wavStream, type Pcm } from "./audio";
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
  let turn = Date.now(); // bumped by stop(), so late audio is dropped; Rust compares it too
  const sources = new Set<AudioBufferSourceNode>();
  let wake = () => {}; // ends the wait of the sentence being played
  let waiting = 0; // sentences of this turn still to be read
  let utterance: SpeechSynthesisUtterance | null = null;

  function stop() {
    turn++;
    waiting = 0;
    void invoke("hush", { turn });
    for (const node of sources) node.stop();
    sources.clear();
    wake();
    utterance = null;
    speechSynthesis.cancel();
    avatar.setMouth(null);
  }

  // speechSynthesis gives no samples, so the mouth just flaps while it talks.
  function sayLocally(text: string, lang: string, mine: number) {
    return new Promise<void>((resolve) => {
      if (mine !== turn) return resolve();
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

  /** One sentence's audio, collected while Rust downloads it. */
  function download(text: string, lang: string, mine: number, cancelled: () => boolean, onFail: () => void) {
    const audio = { chunks: [] as ArrayBuffer[], done: false, error: null as unknown, changed: () => {}, start };
    function start() {
      return new Promise<void>((resolve) => {
        const finish = (error?: unknown) => {
          if (error !== undefined) onFail();
          audio.error ??= error;
          audio.done = true;
          audio.changed();
          resolve();
        };
        if (mine !== turn || cancelled()) return finish();
        const onChunk = new Channel<ArrayBuffer>((data) => {
          if (!data.byteLength) return finish(); // the empty message ends the audio
          audio.chunks.push(data);
          audio.changed();
        });
        const words = lang ? invoke<string>("translate", { text, language: lang }) : Promise.resolve(text);
        words
          .then((spoken) => {
            if (mine !== turn || cancelled()) return finish();
            return invoke("speak", { text: spoken, turn: mine, onChunk });
          })
          .catch(finish);
      });
    }
    return audio;
  }

  /** Plays a sentence while it downloads, each piece right after the one before. */
  async function play(audio: ReturnType<typeof download>, mine: number) {
    await context.resume();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    analyser.connect(context.destination);
    const samples = new Float32Array(analyser.fftSize);
    const spectrum = new Float32Array(analyser.frequencyBinCount);
    analyser.smoothingTimeConstant = 0.4; // vowels change quickly
    const wav = wavStream();
    let read = 0;
    let at = 0;
    let playing = 0;
    let decoded = false;

    function schedule(buffer: AudioBuffer) {
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(analyser);
      at = Math.max(at, context.currentTime + 0.03);
      node.start(at);
      at += buffer.duration;
      playing++;
      sources.add(node);
      node.onended = () => {
        sources.delete(node);
        playing--;
        wake();
      };
      avatar.setMouth(() => {
        analyser.getFloatTimeDomainData(samples);
        analyser.getFloatFrequencyData(spectrum);
        return vowelShape(spectrum, context.sampleRate / analyser.fftSize, mouthLevel(samples));
      });
    }
    function queuePcm({ rate, channels }: Pcm) {
      const buffer = context.createBuffer(channels.length, channels[0].length, rate);
      channels.forEach((data, i) => buffer.copyToChannel(data, i));
      schedule(buffer);
    }

    try {
      while (mine === turn) {
        if (read < audio.chunks.length) {
          const pcm = wav.push(new Uint8Array(audio.chunks[read++]));
          if (pcm) queuePcm(pcm);
        } else if (audio.done && wav.whole && !decoded && !audio.error) {
          decoded = true;
          const buffer = await context.decodeAudioData(await new Blob(audio.chunks).arrayBuffer());
          if (mine === turn) schedule(buffer);
        } else if (audio.done && !playing) {
          break;
        } else {
          await new Promise<void>((resolve) => (wake = audio.changed = resolve));
        }
      }
    } finally {
      analyser.disconnect();
    }
    if (audio.error) throw audio.error;
  }

  /** Reads a reply aloud sentence by sentence while it is still being written. */
  function reply() {
    stop();
    const mine = turn;
    let queue = Promise.resolve();
    let downloads = Promise.resolve();
    let from = 0;
    let ended = false;
    let failed = false;

    function say(sentence: string) {
      const text = speakableText(sentence);
      if (!text) return;
      // One download at a time, each starting when the one before it ends: a
      // local server slows down when asked for two sentences at once.
      const lang = language();
      const audio = config!.tts_url.trim()
        ? download(text, lang, mine, () => failed, () => { failed = true; })
        : null;
      if (audio) downloads = downloads.then(audio.start);
      waiting++;
      queue = queue.then(async () => {
        if (mine !== turn) return;
        if (failed) return void waiting--;
        try {
          if (audio) await play(audio, mine);
          else {
            const spoken = lang ? await invoke<string>("translate", { text, language: lang }) : text;
            if (mine !== turn) return;
            await sayLocally(spoken, lang || "en", mine);
          }
          if (mine === turn) avatar.setMouth(null);
        } catch (error) {
          failed = true;
          if (mine !== turn) return;
          avatar.setMouth(null);
          onError(`Could not read aloud: ${error}`);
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
    window.addEventListener("focus", () => void load().catch((error) => onError(String(error))));
    document.addEventListener("keydown", (event) => event.key === "Escape" && stop());
    return { reply, stop, speaking: () => waiting > 0, recording: () => false, save: async () => {}, loadForm: async () => {} };
  }

  // ---- push-to-talk ----
  let held = false;
  let busy = false;
  let recorder: MediaRecorder | null = null;
  let limit = 0;

  function idle() {
    talk.textContent = "Hold to talk";
    talk.setAttribute("aria-pressed", "false");
  }

  async function toWav(blob: Blob) {
    const audio = await decodeRecording(blob, (data) => context.decodeAudioData(data));
    if (!audio || audio.duration < MIN_RECORDING_S) return null;
    const offline = new OfflineAudioContext(1, Math.ceil(audio.duration * STT_RATE), STT_RATE);
    const node = offline.createBufferSource();
    node.buffer = audio;
    node.connect(offline.destination);
    node.start();
    return encodeWav((await offline.startRendering()).getChannelData(0), STT_RATE);
  }

  async function transcribe(chunks: Blob[]) {
    status.textContent = "Recognizing speech";
    try {
      const wav = await toWav(new Blob(chunks));
      const text = wav && (await invoke<string>("transcribe", wav));
      if (text) {
        // Left in the box so a mis-heard sentence is not sent by itself.
        input.value = input.value ? `${input.value} ${text}` : text;
        input.focus();
      }
      status.textContent = wav ? "Ready" : "No sound recorded: hold the button while you speak";
    } catch (error) {
      status.textContent = "Error";
      onError(`Could not recognize speech: ${error}`);
    } finally {
      busy = false;
    }
  }

  async function press() {
    if (held || busy) return;
    held = true;
    busy = true;
    stop();
    let release = () => {};
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      release = () => stream.getTracks().forEach((track) => track.stop());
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
      talk.textContent = "Listening, release to stop";
      talk.setAttribute("aria-pressed", "true");
      status.textContent = "Listening";
    } catch (error) {
      release();
      held = false;
      busy = false;
      onError(`Cannot use the microphone: ${error}`);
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

  // ---- settings ----
  function apply(next: VoiceConfig) {
    config = next;
    talk.hidden = !next.stt_enabled;
    if (!next.tts_enabled) stop();
  }
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const report = (error: unknown) => onError(String(error));
  const load = () => invoke<VoiceConfig>("get_voice_config").then(apply);

  // Presets only change the form until "Save".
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
  preset("tts-local", { tts_url: "http://127.0.0.1:8123/v1", tts_model: "vieneu-v3-turbo", tts_voice: "Mai Anh", tts_key: "" });
  $("tts-local").addEventListener("click", () => (field("tts_key_clear").checked = true));
  for (const id of ["tts-gemini", "tts-local"]) $(id).addEventListener("click", () => (field("tts_enabled").checked = true));
  preset("stt-local", { stt_url: "http://127.0.0.1:8081/v1", stt_model: "whisper-1", stt_language: "", stt_key: "" });
  $("stt-local").addEventListener("click", () => (field("stt_key_clear").checked = true));
  for (const id of ["stt-gemini", "stt-local"]) $(id).addEventListener("click", () => (field("stt_enabled").checked = true));

  // A reference clip becomes a new voice on the server, used once "Save" is pressed.
  const clip = $<HTMLInputElement>("voice-clip");
  const note = $("voice-clip-note");
  clip.addEventListener("change", async () => {
    const file = clip.files?.[0];
    if (!file) return;
    const name = voiceName(file.name);
    note.textContent = "Cloning the voice…";
    try {
      const audio = Array.from(new Uint8Array(await file.arrayBuffer()));
      const [url, key] = [field("tts_url").value, field("tts_key").value];
      await invoke("clone_voice", { url, key, clear: field("tts_key_clear").checked, name, fileName: file.name, audio });
      field("tts_voice").value = name;
      note.textContent = `Added the voice "${name}". Press Save to use it.`;
    } catch (error) {
      note.textContent = `Could not clone: ${error}`;
    }
    clip.value = "";
  });

  async function loadForm() {
    note.textContent = "";
    await load();
    const { tts_key_set, stt_key_set, ...shown } = config!;
    for (const [name, value] of Object.entries(shown)) {
      if (typeof value === "boolean") field(name).checked = value;
      else field(name).value = value;
    }
    showKey(form, "tts_key", tts_key_set);
    showKey(form, "stt_key", stt_key_set);
  }

  async function save() {
    if (!config) return; // never loaded: do not overwrite the file with blank fields
    const { tts_key_set, stt_key_set, ...shown } = config;
    const next = Object.fromEntries(
      Object.entries(shown).map(([name, value]) => [
        name,
        typeof value === "boolean" ? field(name).checked : field(name).value,
      ]),
    ) as VoiceConfig;
    const clear = clearedKeys(form, ["tts_key", "stt_key"]);
    await invoke("set_voice_config", { config: next, clear });
    await load();
  }

  idle();
  load().catch(report);
  /** A reply is being read aloud. */
  const speaking = () => waiting > 0;
  const recording = () => held || busy;

  return { reply, stop, speaking, recording, save, loadForm };
}
