// Procedural poses: bone rotations in radians, in VRM 1.0 normalised bone space.
export type GestureName = "nod" | "shake" | "wave" | "shrug" | "tilt" | "bow";
export type Pose = Record<string, [number, number, number]>;

export const GESTURES: readonly GestureName[] = ["nod", "shake", "wave", "shrug", "tilt", "bow"];
export const GESTURE_SECONDS: Record<GestureName, number> = {
  nod: 1.1,
  shake: 1.2,
  wave: 2.2,
  shrug: 1.6,
  tilt: 1.8,
  bow: 1.6,
};

/** Offsets from the rest pose at `u` (0..1) through the gesture; zero at both ends. */
export function gesturePose(name: GestureName, u: number): Pose {
  if (u <= 0 || u >= 1) return {};
  // Ease in over the first fifth and out over the last.
  const e = Math.min(1, u * 5, (1 - u) * 5);
  const w = e * e * (3 - 2 * e);
  const swing = (times: number) => Math.sin(u * Math.PI * 2 * times);
  switch (name) {
    case "nod":
      return { head: [w * 0.22 * Math.abs(swing(1)), 0, 0] };
    case "shake":
      return { head: [0, w * 0.3 * swing(2), 0] };
    case "tilt":
      return { head: [0, 0, w * 0.25], neck: [0, 0, w * 0.06] };
    case "bow":
      return { spine: [w * 0.25, 0, 0], head: [w * 0.2, 0, 0] };
    case "wave":
      return {
        rightLowerArm: [0, 0, w * (-2.7 + 0.35 * swing(4))],
        head: [0, 0, w * -0.08],
      };
    case "shrug":
      // Shoulders up, elbows in, forearms forward and out.
      return {
        leftShoulder: [0, 0, w * 0.18],
        rightShoulder: [0, 0, w * -0.18],
        leftUpperArm: [0, 0, w * -0.18],
        rightUpperArm: [0, 0, w * 0.18],
        leftLowerArm: [0, w * -1.5, w * 0.6],
        rightLowerArm: [0, w * 1.5, w * -0.6],
        head: [0, 0, w * 0.15],
      };
  }
}

/** Sitting on an edge: thighs forward, shins hanging. */
export const SIT_POSE: Pose = {
  leftUpperLeg: [-1.45, 0, 0.07],
  rightUpperLeg: [-1.45, 0, -0.07],
  leftLowerLeg: [1.5, 0, 0],
  rightLowerLeg: [1.5, 0, 0],
};
