import test from "node:test";
import assert from "node:assert/strict";
import { initial, restore, toggle, advance, reset } from "../src/focus-core.ts";

const reload = s => restore(JSON.stringify(s));

test("paused sessions survive reload and resume from remaining time", () => {
  const s = initial();
  toggle(s, 100);
  toggle(s, 10100);
  const resumed = reload(s);
  assert.equal(resumed.remaining, 1490000);
  toggle(resumed, 30000);
  assert.equal(resumed.end, 1520000);
  reset(resumed);
  assert.equal(resumed.end, 0);
  assert.equal(resumed.remaining, 1500000);
});

test("expired sessions announce once and alternate with five-minute breaks", () => {
  const s = initial();
  toggle(s, 100);
  const loaded = reload(s);
  assert.equal(advance(loaded, 1500099), false);
  assert.equal(advance(loaded, 1500100), true);
  assert.equal(loaded.remaining, 300000);
  assert.equal(advance(reload(loaded), 2000000), false);
  toggle(loaded, 2000000);
  advance(loaded, 2300000);
  assert.equal(loaded.rest, false);
  assert.equal(loaded.notices.length, 2);
});

test("overdue reminders queue once, skipping completed tasks", () => {
  const s = initial();
  s.tasks = [1, 2, 3, 4].map(i => ({title: String(i), done: i === 2, due: i}));
  const loaded = reload(s);
  advance(loaded, 3);
  assert.deepEqual(loaded.notices, ["Reminder: 1", "Reminder: 3"]);
  assert.equal(advance(reload(loaded), 3), false);
  assert.equal(advance(loaded, 4), true);
});

test("reject damaged storage", () => {
  assert.throws(() => restore("{}"));
  assert.throws(() => restore("{"));
});
