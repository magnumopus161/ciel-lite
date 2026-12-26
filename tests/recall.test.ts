import test from "node:test";
import assert from "node:assert/strict";
import { Recall } from "../src/recall-core.ts";

test("only reads after opt-in and discards pending reads on pause, off or clear", async () => {
  const session = new Recall();
  let calls = 0;
  const read = async () => String(++calls);
  await session.sample(read);
  assert.equal(calls, 0);
  for (const action of ["Paused", "Off", "clear"] as const) {
    session.change("Active");
    const pending = session.sample(read);
    const overlapping = session.sample(read);
    if (action === "clear") session.remove();
    else session.change(action);
    await Promise.all([pending, overlapping]);
    assert.deepEqual(session.entries, []);
  }
  assert.equal(calls, 3);
});

test("deduplicates, searches, trims oldest and deletes individual entries", async () => {
  const session = new Recall();
  session.change("Active");
  for (let i = 0; i < 55; i++) await session.sample(async () => "Sample " + i);
  await session.sample(async () => "Sample 54");
  assert.equal(session.entries.length, 50);
  session.resize(10);
  assert.equal(session.entries.at(-1)?.text, "Sample 45");
  const matches = session.find(" SAMPLE 54 ");
  assert.equal(matches.length, 1);
  session.remove(matches[0]);
  assert.equal(session.find("54").length, 0);
  session.remove();
  assert.equal(session.entries.length, 0);
});

test("OCR failure pauses future reads", async () => {
  const session = new Recall();
  session.change("Active");
  await session.sample(async () => { throw new Error("unavailable"); });
  assert.equal(session.state, "Paused");
  assert.match(session.error, /unavailable/);
});
