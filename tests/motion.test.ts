import { test } from "node:test";
import assert from "node:assert/strict";
import { approach, createBlinker, gazeFrom, idlePose } from "../src/motion.ts";

test("approach moves toward the target without overshooting, at any frame rate", () => {
  const one = approach(0, 1, 8, 1 / 15);
  const two = approach(approach(0, 1, 8, 1 / 30), 1, 8, 1 / 30);
  assert.ok(one > 0 && one < 1);
  assert.ok(Math.abs(one - two) < 1e-9);
  assert.ok(approach(0, 1, 8, 100) <= 1);
});

test("gaze turns toward the cursor and stays within a natural range", () => {
  assert.deepEqual(gazeFrom(0, 0), { yaw: 0, pitch: 0 });
  assert.ok(gazeFrom(200, 0).yaw > 0);
  assert.ok(gazeFrom(-200, 0).yaw < 0);
  assert.ok(gazeFrom(0, 200).pitch > 0); // below the head: look down
  const far = gazeFrom(1e6, -1e6);
  assert.ok(far.yaw <= 0.7 && far.pitch >= -0.4);
});

test("idle motion stays small and keeps changing", () => {
  const poses = Array.from({ length: 600 }, (_, i) => idlePose(i / 10));
  for (const pose of poses) for (const value of Object.values(pose)) assert.ok(Math.abs(value) <= 0.12);
  assert.ok(new Set(poses.map((p) => p.headTilt.toFixed(3))).size > 100);
});

test("blinks are short, close the eyes fully and come at uneven intervals", () => {
  let n = 0;
  const values = [0.1, 0.9, 0.5, 0.3, 0.7];
  const blink = createBlinker(() => values[n++ % values.length]);
  const starts: number[] = [];
  let closed = 0;
  let peak = 0;
  let was = 0;
  const frames = 30 * 60;
  for (let i = 0; i < frames; i++) {
    const value = blink(i / 30);
    assert.ok(value >= 0 && value <= 1);
    peak = Math.max(peak, value);
    if (value > 0 && was === 0) starts.push(i / 30);
    if (value > 0) closed++;
    was = value;
  }
  const gaps = starts.slice(1).map((s, i) => Math.round((s - starts[i]) * 10));
  assert.equal(peak, 1);
  assert.ok(starts.length >= 8 && closed < frames * 0.1);
  assert.ok(new Set(gaps).size > 2);
});
