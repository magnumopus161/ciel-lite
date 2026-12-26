// Voice activity detection by loudness, kept pure so `node --test` can run it.

export type VadEvent = { type: "start" } | { type: "end"; samples: Float32Array } | { type: "discard" };

const PRE_ROLL_MS = 300; // the first syllable starts before it is loud enough to count
const START_MS = 150;
const STRICT_START_MS = 300; // while we are talking ourselves, to shrug off our own echo
const SILENCE_MS = 800;
const MIN_SPEECH_MS = 350;
const MAX_MS = 30_000;
const MIN_LEVEL = 0.015;

export function createVad(rate: number, strict: () => boolean = () => false) {
  let floor = 0.005; // loudness of the room, learned from the quiet stretches
  let frames: Float32Array[] = [];
  let speaking = false;
  let loud = 0; // ms in a row
  let quiet = 0; // ms in a row
  let voiced = 0;
  let length = 0;

  function reset() {
    frames = [];
    speaking = false;
    loud = quiet = voiced = length = 0;
  }

  function push(frame: Float32Array): VadEvent | null {
    const ms = (frame.length / rate) * 1000;
    let sum = 0;
    for (const s of frame) sum += s * s;
    const level = Math.sqrt(sum / (frame.length || 1));
    const careful = strict();
    const threshold = Math.max(MIN_LEVEL, floor * 3) * (careful ? 2 : 1);
    const isLoud = level >= (speaking ? threshold * 0.6 : threshold);
    frames.push(frame.slice());
    length += ms;

    if (!speaking) {
      loud = isLoud ? loud + ms : 0;
      if (!isLoud) floor = floor * 0.95 + level * 0.05;
      while (frames.length > 1 && length - ms > PRE_ROLL_MS + loud) length -= (frames.shift()!.length / rate) * 1000;
      if (loud < (careful ? STRICT_START_MS : START_MS)) return null;
      speaking = true;
      voiced = loud;
      return { type: "start" };
    }

    if (isLoud) voiced += ms;
    quiet = isLoud ? 0 : quiet + ms;
    if (quiet < SILENCE_MS && length < MAX_MS) return null;
    const enough = voiced >= MIN_SPEECH_MS;
    const samples = new Float32Array(frames.reduce((total, f) => total + f.length, 0));
    let at = 0;
    for (const f of frames) {
      samples.set(f, at);
      at += f.length;
    }
    reset();
    return enough ? { type: "end", samples } : { type: "discard" };
  }

  return { push, reset };
}
