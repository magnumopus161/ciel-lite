import { test } from "node:test";
import assert from "node:assert/strict";
import { GESTURES, gesturePose, SIT_POSE } from "../src/gestures.ts";

test("every gesture starts and ends at rest and is finite", () => {
  for (const name of GESTURES) {
    for (const u of [0, 1]) {
      for (const angle of Object.values(gesturePose(name, u)).flat()) assert.ok(Math.abs(angle) < 1e-9, name);
    }
    for (const angle of Object.values(gesturePose(name, 0.5)).flat()) assert.ok(Number.isFinite(angle), name);
  }
});

const peak = (name: (typeof GESTURES)[number], bone: string, axis: number) =>
  Array.from({ length: 101 }, (_, i) => gesturePose(name, i / 100)[bone]?.[axis] ?? 0).reduce((a, b) =>
    Math.abs(b) > Math.abs(a) ? b : a,
  );

test("gestures move the bones they are named for", () => {
  assert.ok(peak("nod", "head", 0) > 0.1);
  assert.ok(Math.abs(peak("shake", "head", 1)) > 0.1);
  assert.ok(Math.abs(peak("tilt", "head", 2)) > 0.1);
  assert.ok(peak("bow", "spine", 0) > 0.1);
  assert.ok(peak("wave", "rightLowerArm", 2) < -2); // folds the forearm up from the hanging arm
  assert.ok(peak("shrug", "leftShoulder", 2) > 0.1 && peak("shrug", "rightShoulder", 2) < -0.1);
});

test("sitting brings the thighs forward and lets the shins hang", () => {
  for (const side of ["left", "right"]) {
    const thigh = SIT_POSE[`${side}UpperLeg`][0];
    const shin = SIT_POSE[`${side}LowerLeg`][0];
    assert.ok(thigh < -1.2);
    assert.ok(Math.abs(thigh + shin) < 0.4);
  }
});
