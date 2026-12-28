// Pure audio helpers, kept free of DOM and Tauri so `node --test` can run them.

/** Mouth opening (0..1) from the loudness of one block of samples. */
export function mouthLevel(samples: Float32Array): number {
  let sum = 0;
  for (const s of samples) sum += s * s;
  const rms = Math.sqrt(sum / (samples.length || 1));
  return rms < 0.01 ? 0 : Math.min(1, rms * 5);
}

/** Mono 16-bit PCM WAV, the one format every whisper server accepts. */
export function encodeWav(samples: Float32Array, rate: number): Uint8Array<ArrayBuffer> {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const tag = (at: number, text: string) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  tag(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => {
    const c = Math.max(-1, Math.min(1, s));
    view.setInt16(44 + i * 2, c < 0 ? c * 0x8000 : c * 0x7fff, true);
  });
  return new Uint8Array(view.buffer);
}

export type Pcm = { rate: number; channels: Float32Array<ArrayBuffer>[] };

/**
 * Reads a WAV that is still arriving. Each push returns the samples completed
 * by those bytes, or null if there are none yet. `whole` turns true when the
 * data is not 16-bit PCM WAV and has to be decoded in one piece.
 */
export function wavStream() {
  let pending = new Uint8Array(0);
  let format: { rate: number; count: number } | null = null;
  let inData = false;
  const stream = { whole: false, push };

  function giveUp() {
    stream.whole = true;
    return false;
  }

  function header(): boolean {
    if (pending.length < 12) return false;
    const view = new DataView(pending.buffer, pending.byteOffset, pending.length);
    const tag = (at: number) => String.fromCharCode(...pending.subarray(at, at + 4));
    if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return giveUp();
    for (let at = 12; at + 8 <= pending.length; ) {
      // The data size is not read: a streaming server does not know it yet.
      if (tag(at) === "data") {
        if (!format) return giveUp();
        pending = pending.slice(at + 8);
        return (inData = true);
      }
      const size = view.getUint32(at + 4, true);
      if (at + 8 + size > pending.length) return false;
      if (tag(at) === "fmt ") {
        if (size < 16) return giveUp();
        const [code, count] = [view.getUint16(at + 8, true), view.getUint16(at + 10, true)];
        const rate = view.getUint32(at + 12, true);
        if (
          (code !== 1 && code !== 0xfffe) ||
          view.getUint16(at + 22, true) !== 16 ||
          !count ||
          rate < 3000 ||
          rate > 768000
        ) {
          return giveUp();
        }
        format = { rate, count };
      }
      at += 8 + size + (size % 2);
    }
    return false;
  }

  function push(chunk: Uint8Array): Pcm | null {
    if (stream.whole) return null;
    const joined = new Uint8Array(pending.length + chunk.length);
    joined.set(pending);
    joined.set(chunk, pending.length);
    pending = joined;
    if (!inData && !header()) return null;
    const { rate, count } = format!;
    const frames = Math.floor(pending.length / (2 * count));
    if (!frames) return null;
    const view = new DataView(pending.buffer, pending.byteOffset, pending.length);
    const channels = Array.from({ length: count }, (_, c) =>
      Float32Array.from({ length: frames }, (_, i) => view.getInt16((i * count + c) * 2, true) / 32768),
    );
    pending = pending.slice(frames * 2 * count);
    return { rate, channels };
  }

  return stream;
}

/** A voice name the cloning server accepts, made from the clip's file name. */
export function voiceName(fileName: string): string {
  const stem = fileName.replace(/\.[^.]*$/, "").normalize("NFC");
  const clean = stem.replace(/[^\p{L}\p{N} .\-_]/gu, " ").replace(/\s+/g, " ");
  return clean.replace(/^[^\p{L}\p{N}]+/u, "").slice(0, 64).trim() || "giong mau";
}

/** What should be read aloud: no code blocks, link targets, markdown marks or emoji. */
export function speakableText(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>~|]/g, "")
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Cuts the finished sentences off a reply that is still arriving, starting at
 * `from`. A full stop counts only once something follows it, so "3.14" stays
 * whole, and nothing inside a code fence ends a sentence.
 */
export function takeSentences(text: string, from: number, final: boolean): { sentences: string[]; next: number } {
  const sentences: string[] = [];
  const marks = /```|[.!?…]+["'”’)\]]*(?=\s)|[。！？]+|\n/g;
  marks.lastIndex = from;
  let next = from;
  let fenced = false;
  const cut = (end: number) => {
    const sentence = text.slice(next, end).trim();
    if (sentence) sentences.push(sentence);
    next = end;
  };
  for (let mark = marks.exec(text); mark; mark = marks.exec(text)) {
    if (mark[0] === "```") fenced = !fenced;
    else if (!fenced) cut(marks.lastIndex);
  }
  if (final) cut(text.length);
  return { sentences, next };
}

/** Below this a recording is a container header and nothing else. */
const EMPTY_RECORDING_BYTES = 1000;

/**
 * Decodes a microphone recording; null when nothing was recorded. A button let go
 * at once leaves a header the decoder rejects, which is not worth an error.
 */
export async function decodeRecording<T>(blob: Blob, decode: (data: ArrayBuffer) => Promise<T>): Promise<T | null> {
  if (!blob.size) return null;
  try {
    return await decode(await blob.arrayBuffer());
  } catch (error) {
    if (blob.size < EMPTY_RECORDING_BYTES) return null;
    throw error;
  }
}
