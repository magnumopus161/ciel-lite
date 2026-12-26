import { test } from "node:test";
import assert from "node:assert/strict";
import { touchZone } from "../src/zone.ts";

test("a click lands on the head, the body or nothing", () => {
  const bounds = { x: 100, y: 100, width: 50, height: 100 };
  assert.equal(touchZone(bounds, 125, 110), "head");
  assert.equal(touchZone(bounds, 125, 180), "body");
  assert.equal(touchZone(bounds, 99, 110), null);
  assert.equal(touchZone(bounds, 125, 201), null);
});
