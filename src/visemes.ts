// Vowel lip shapes from a voice spectrum: find the two formants, pick the nearest vowels.

export const VOWELS = ["aa", "ih", "ou", "ee", "oh"] as const;
export type Shape = Record<(typeof VOWELS)[number], number>;

// First and second formant in Hz, between typical male and female voices.
const FORMANTS: Record<keyof Shape, [number, number]> = {
  aa: [800, 1300],
  ih: [300, 2300],
  ou: [350, 800],
  ee: [500, 1900],
  oh: [550, 950],
};

const closed = (): Shape => ({ aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 });

/** Frequency with the most energy in `from..to`, smoothed wide enough to hide the pitch harmonics. */
function peak(power: Float32Array, binHz: number, from: number, to: number) {
  const reach = Math.round(150 / binHz);
  let best = from;
  let most = -1;
  for (let i = Math.round(from / binHz); i <= Math.round(to / binHz); i++) {
    let sum = 0;
    for (let d = -reach; d <= reach; d++) sum += (power[i + d] ?? 0) * (1 - Math.abs(d) / (reach + 1));
    if (sum > most) {
      most = sum;
      best = i * binHz;
    }
  }
  return best;
}

let power = new Float32Array(0); // reused, this runs every frame

/** `db` as `AnalyserNode.getFloatFrequencyData` fills it; `level` is the loudness, 0..1. */
export function vowelShape(db: Float32Array, binHz: number, level: number): Shape {
  const shape = closed();
  if (level <= 0) return shape;
  if (power.length !== db.length) power = new Float32Array(db.length);
  for (let i = 0; i < db.length; i++) power[i] = 10 ** (Math.max(db[i], -120) / 10);
  const f1 = peak(power, binHz, 220, 1000);
  const f2 = peak(power, binHz, Math.max(f1 + 300, 750), 2800);
  let total = 0;
  for (const vowel of VOWELS) {
    const [a, b] = FORMANTS[vowel];
    const distance = Math.log(f1 / a) ** 2 + Math.log(f2 / b) ** 2;
    shape[vowel] = Math.exp(-distance / 0.04);
    total += shape[vowel];
  }
  // Nothing close: just open the mouth.
  if (total < 1e-6) return { ...closed(), aa: level };
  for (const vowel of VOWELS) shape[vowel] *= level / total;
  return shape;
}

/** A believable mouth for speech we cannot hear: a new vowel about six times a second. */
export function flapShape(level: number, t: number): Shape {
  const shape = closed();
  const step = Math.floor(t * 6);
  shape[VOWELS[(step * 7 + (step >> 2)) % VOWELS.length]] = level * Math.abs(Math.sin(t * 6 * Math.PI));
  return shape;
}
