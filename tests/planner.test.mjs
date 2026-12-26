import test from "node:test";
import assert from "node:assert/strict";
import { draft, execute, validate } from "../src/planner-core.ts";

const fresh = () => ({ goal: "report", steps: ["read", "summarize"], results: [], tries: 0 });
const success = JSON.stringify({ ok: true, result: "sample" });
const noop = () => {};
const active = () => false;

test("draft never enables tools or executes steps", async () => {
  const plan = await draft("report", async (_, enabled) => {
    assert.equal(enabled, false);
    return JSON.stringify(fresh().steps);
  });
  assert.deepEqual(plan, fresh());
  assert.throws(() => validate({ ...plan, steps: Array(9).fill("x") }));
  assert.throws(() => validate({ ...plan, tries: -1 }));
  await assert.rejects(draft("report", async () => "bad JSON"));
});

test("checkpoint before dispatch, pass actual results and resume only unfinished work", async () => {
  const plan = fresh();
  let checkpoint;
  await execute(plan, async (prompt, tools) => {
    assert.equal(tools, true);
    assert.equal(checkpoint.tries, 1);
    assert.doesNotMatch(prompt, /summarize/);
    return success;
  }, () => { checkpoint = structuredClone(plan); }, () => plan.results.length === 1);
  assert.deepEqual(checkpoint.results, ["sample"]);
  await execute(validate(checkpoint), async prompt => {
    assert.match(prompt, /sample.*summarize/);
    return success;
  }, noop, active);
  assert.equal(checkpoint.results.length, 2);
});

test("stop discards late success, failures require explicit retry and stop at three", async () => {
  const plan = fresh();
  let stopped = false;
  await execute(plan, async () => { stopped = true; return success; }, noop, () => stopped);
  await assert.rejects(execute(plan, async () => '{"ok":false,"result":"denied"}', noop, active), /denied/);
  await assert.rejects(execute(plan, async () => "partial", noop, active), /Invalid/);
  await assert.rejects(execute(plan, async () => assert.fail(), noop, active), /limit/);
  assert.deepEqual(plan.results, []);
  assert.equal(plan.tries, 3);
});

test("failed checkpoint prevents dispatch", async () => {
  await assert.rejects(execute(fresh(), async () => assert.fail(), () => {
    throw new Error("storage full");
  }, active), /storage full/);
});
