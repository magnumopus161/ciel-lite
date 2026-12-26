import test from "node:test";
import assert from "node:assert/strict";
import { Narration, passages } from "../src/narration.ts";

function fixture() {
  const spoken: string[] = [];
  const ends: (() => void)[] = [];
  const reader = new Narration((text, end) => {
    spoken.push(text);
    ends.push(end);
  }, () => {}, () => {});
  reader.load(["First", "", "Second", "Third"], 0);
  return { reader, spoken, ends };
}

test("continues through nonempty paragraphs and finishes once", () => {
  const { reader, spoken, ends } = fixture();
  reader.play();
  ends[0]();
  ends[1]();
  ends[2]();
  assert.deepEqual(spoken, ["First", "Second", "Third"]);
  assert.equal(reader.state, "Ready");
});

test("pause, skip, resume and stop discard stale callbacks", () => {
  const { reader, spoken, ends } = fixture();
  reader.play();
  reader.stop(true);
  ends[0]();
  reader.move(1);
  assert.equal(reader.state, "Paused");
  reader.play();
  reader.move(-1);
  ends[1]();
  reader.stop();
  ends[2]();
  assert.deepEqual(spoken, ["First", "Second", "First"]);
});

test("loading a new chapter invalidates the previous voice", () => {
  const { reader, ends, spoken } = fixture();
  reader.play();
  reader.load(["New"], 0);
  ends[0]();
  assert.deepEqual(spoken, ["First"]);
  assert.equal(reader.state, "Ready");
});

test("long paragraphs retain their paragraph index", () => {
  const chunks = passages(["", "a".repeat(501)]);
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every(p => p.index === 1));
  assert.equal(chunks.map(p => p.text).join(""), "a".repeat(501));
});
