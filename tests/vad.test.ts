import { test } from "node:test";
import assert from "node:assert/strict";
import { createVad, type VadEvent } from "../src/vad.ts";

const RATE = 16000;
const FRAME = 512; // 32 ms

/** Feeds `ms` of a constant level and returns the events. */
function feed(vad: ReturnType<typeof createVad>, ms: number, level: number) {
  const events: VadEvent[] = [];
  for (let at = 0; at < ms; at += 32) {
    const event = vad.push(new Float32Array(FRAME).fill(level));
    if (event) events.push(event);
  }
  return events;
}

test("a sentence starts, ends after a pause and keeps its first syllable", () => {
  const vad = createVad(RATE);
  assert.deepEqual(feed(vad, 2000, 0.001), []);
  assert.deepEqual(feed(vad, 1000, 0.1), [{ type: "start" }]);
  const [end, ...rest] = feed(vad, 1000, 0.001);
  assert.equal(rest.length, 0);
  assert.equal(end.type, "end");
  const seconds = end.type === "end" ? end.samples.length / RATE : 0;
  // 0.3 s before, 1 s of speech and the 0.8 s pause.
  assert.ok(seconds > 1.9 && seconds < 2.4, String(seconds));
});

test("a click or a cough is not sent", () => {
  const vad = createVad(RATE);
  assert.deepEqual(feed(vad, 90, 0.5), []);
  assert.deepEqual(feed(vad, 1000, 0.001), []);
  assert.deepEqual(feed(vad, 200, 0.1), [{ type: "start" }]);
  assert.deepEqual(feed(vad, 1000, 0.001), [{ type: "discard" }]);
});

test("while we are talking it takes a longer, louder voice to break in", () => {
  let talking = true;
  const vad = createVad(RATE, () => talking);
  assert.deepEqual(feed(vad, 1000, 0.02), []);
  vad.reset();
  assert.deepEqual(feed(vad, 250, 0.2), []);
  assert.deepEqual(feed(vad, 100, 0.2), [{ type: "start" }]);
  talking = false;
});

test("endless noise is cut off", () => {
  const vad = createVad(RATE);
  const events = feed(vad, 31_000, 0.3);
  assert.equal(events[0].type, "start");
  assert.equal(events[1].type, "end");
});
