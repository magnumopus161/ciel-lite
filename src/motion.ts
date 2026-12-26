// Frame-rate independent smoothing, gaze, idle drift and blinking.

/** Moves `from` toward `to`; `rate` is how quickly, per second. */
export const approach = (from: number, to: number, rate: number, dt: number) =>
  to + (from - to) * Math.exp(-rate * dt);

const DEPTH = 420; // how far in front of the screen the cursor seems to be, CSS px
const clamp = (v: number, max: number) => Math.max(-max, Math.min(max, v));

/** Where to look for a cursor `dx`, `dy` pixels from the head. Positive pitch is down. */
export function gazeFrom(dx: number, dy: number) {
  return { yaw: clamp(Math.atan(dx / DEPTH), 0.7), pitch: clamp(Math.atan(dy / DEPTH), 0.4) };
}

const wave = (t: number, a: number, b: number) => (Math.sin(t * a) + Math.sin(t * b + 1.7)) / 2;

/** Slow drift of the upper body; sums of unrelated periods, so it does not visibly loop. */
export function idlePose(t: number) {
  return {
    breathe: Math.sin(t * 1.6) * 0.022,
    sway: wave(t, 0.53, 0.31) * 0.05,
    lean: wave(t, 0.23, 0.41) * 0.025,
    headTilt: wave(t, 0.37, 0.71) * 0.09,
    headTurn: wave(t, 0.29, 0.47) * 0.08,
    headNod: wave(t, 0.43, 0.83) * 0.04,
    arms: wave(t, 0.8, 1.27) * 0.04,
  };
}

const BLINK = 0.16;

/** Eye closure (0..1) over time: uneven gaps, now and then twice in a row. */
export function createBlinker(random = Math.random) {
  let start = 2;
  return (t: number) => {
    if (t >= start + BLINK) start = t + (random() < 0.18 ? 0.12 : 1.8 + random() * 3.5);
    const u = (t - start) / BLINK;
    return u <= 0 || u >= 1 ? 0 : Math.min(1, 2 * Math.sin(u * Math.PI));
  };
}
