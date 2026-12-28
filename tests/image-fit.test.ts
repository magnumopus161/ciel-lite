import { test } from "node:test";
import assert from "node:assert/strict";
import { fit, isPicture, zoomOrigin } from "../src/image-fit.ts";

const bytes = (...values: number[]) => new Uint8Array([...values, 0, 0, 0, 0, 0, 0, 0, 0]).buffer;

test("tells pictures from model files by their first bytes", () => {
  assert.equal(isPicture(bytes(0x89, 0x50, 0x4e, 0x47)), true); // PNG
  assert.equal(isPicture(bytes(0xff, 0xd8, 0xff)), true); // JPEG
  assert.equal(isPicture(bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50)), true); // WebP
  assert.equal(isPicture(bytes(0x67, 0x6c, 0x54, 0x46)), false); // glTF, so VRM
  assert.equal(isPicture(new ArrayBuffer(0)), false);
});

test("a picture fills the space without changing its shape", () => {
  assert.deepEqual(fit(100, 400, 2, 1), { width: 0.25, height: 1 });
  assert.deepEqual(fit(400, 100, 2, 1), { width: 2, height: 0.5 });
});

test("zoomOrigin anchors at bottom up to 100% and clamps around the head above 100%", () => {
  assert.equal(zoomOrigin(80, 0.2), "bottom");
  assert.equal(zoomOrigin(100, 0.7), "bottom");
  assert.equal(zoomOrigin(150, 0.23), "23%");
  assert.equal(zoomOrigin(200, 0.67), "67%");
  assert.equal(zoomOrigin(120, 0.01), "15%");
  assert.equal(zoomOrigin(120, 0.99), "85%");
});
