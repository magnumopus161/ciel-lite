import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeWav, mouthLevel, speakableText } from "../src/audio.ts";

test("mouth stays closed on silence and opens fully on loud audio", () => {
  assert.equal(mouthLevel(new Float32Array(256)), 0);
  assert.equal(mouthLevel(new Float32Array(256).fill(0.9)), 1);
  const quiet = mouthLevel(new Float32Array(256).fill(0.05));
  assert.ok(quiet > 0 && quiet < 1);
});

test("wav has a mono 16-bit header and clamps samples", () => {
  const view = new DataView(encodeWav(new Float32Array([0, 2, -2]), 16000).buffer);
  const text = (at: number) => String.fromCharCode(...new Uint8Array(view.buffer, at, 4));
  assert.equal(text(0), "RIFF");
  assert.equal(text(8), "WAVE");
  assert.equal(view.getUint32(4, true), view.byteLength - 8);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 6);
  assert.deepEqual([44, 46, 48].map((at) => view.getInt16(at, true)), [0, 32767, -32768]);
});

test("speech skips code blocks, markdown marks and emoji", () => {
  assert.equal(speakableText("**Chào** bạn 😀\n```js\nx()\n```\nxem `tệp` [đây](http://a.b)"), "Chào bạn xem tệp đây");
  assert.equal(speakableText("```\nchỉ code\n```"), "");
});
