import { test } from "node:test";
import assert from "node:assert/strict";
import { closedMouthControlY, eyeMetrics, faceRig, isRig, mouthMetrics, packRig, parseRig, type EyeSpec } from "../src/face-rig.ts";

const sampleEye: EyeSpec = {
  x: 100,
  y: 80,
  rx: 18,
  ry: 12,
  tilt: 0.05,
  rangeX: 4,
  rangeY: 2.5,
  irisOffsetX: 0,
  irisOffsetY: 0,
  iris: "iris",
  lidColor: "#f5d7c4",
  lashColor: "#3c1f22",
  lashWidth: 3.5,
};

function sampleManifest(overrides: Record<string, unknown> = {}) {
  return {
    version: 1 as const,
    name: "Synthetic Test Rig",
    width: 200,
    height: 240,
    faceRect: [40, 40, 120, 100] as [number, number, number, number],
    base: "base",
    frontHair: { asset: "hair", x: 40, y: 40 },
    eyes: [
      { ...sampleEye, x: 70, iris: "leftIris" },
      { ...sampleEye, x: 130, iris: "rightIris" },
    ] as [EyeSpec, EyeSpec],
    mouth: {
      x: 100,
      y: 112,
      tilt: 0,
      width: 16,
      height: 12,
      closed: "mouthClosed",
      closedX: 92,
      closedY: 106,
      lineColor: "#6f3c37",
      insideColor: "#8c353a",
      tongueColor: "#ea8883",
    },
    ...overrides,
  };
}

function sampleAssets() {
  return {
    base: { bytes: new Uint8Array([1, 2, 3]), type: "image/png" },
    leftIris: { bytes: new Uint8Array([4, 5]), type: "image/png" },
    rightIris: { bytes: new Uint8Array([6, 7]), type: "image/png" },
    hair: { bytes: new Uint8Array([8, 9, 10]), type: "image/webp" },
    mouthClosed: { bytes: new Uint8Array([11, 12]), type: "image/png" },
  };
}

function rawContainer(manifestJson: string, payload = new Uint8Array([1, 2, 3])): ArrayBuffer {
  const m = new TextEncoder().encode(manifestJson);
  const out = new Uint8Array(12 + m.byteLength + payload.byteLength);
  out.set(new TextEncoder().encode("CIEL2D01"), 0);
  new DataView(out.buffer).setUint32(8, m.byteLength, false);
  out.set(m, 12);
  out.set(payload, 12 + m.byteLength);
  return out.buffer;
}

test("isRig accepts CIEL2D01 headers with length bytes and rejects other buffers", () => {
  const packed = packRig(sampleManifest(), sampleAssets());
  assert.equal(isRig(packed), true);
  assert.equal(isRig(new TextEncoder().encode("RIFF0000WEBP").buffer), false);
  assert.equal(isRig(new TextEncoder().encode("CIEL2D020000").buffer), false);
  assert.equal(isRig(new TextEncoder().encode("CIEL2D01").buffer), false);
});

test("packRig and parseRig round-trip manifest and binary slices", () => {
  const packed = packRig(sampleManifest(), sampleAssets());
  const { manifest, slices } = parseRig(packed);
  assert.equal(manifest.name, "Synthetic Test Rig");
  assert.equal(manifest.width, 200);
  assert.equal(manifest.height, 240);
  assert.deepEqual(Array.from(slices.base.bytes), [1, 2, 3]);
  assert.equal(slices.base.type, "image/png");
  assert.deepEqual(Array.from(slices.hair.bytes), [8, 9, 10]);
  assert.equal(slices.hair.type, "image/webp");
  assert.deepEqual(Array.from(slices.mouthClosed.bytes), [11, 12]);
});

test("parseRig rejects corrupt JSON, wrong version, missing assets, bad slices, MIME, and dimensions", () => {
  assert.throws(() => parseRig(rawContainer("{broken")), /JSON/);

  const badVersion = { ...sampleManifest(), version: 2, assets: {} };
  assert.throws(() => parseRig(rawContainer(JSON.stringify(badVersion))), /version/);

  const badDims = { ...sampleManifest({ width: 5000 }), assets: {} };
  assert.throws(() => parseRig(rawContainer(JSON.stringify(badDims))), /width/);

  const missingAsset = { ...sampleManifest(), assets: { base: { offset: 0, length: 1, type: "image/png" } } };
  assert.throws(() => parseRig(rawContainer(JSON.stringify(missingAsset))), /Missing rig asset/);

  const oobAssets = {
    base: { offset: 0, length: 99, type: "image/png" },
    leftIris: { offset: 0, length: 1, type: "image/png" },
    rightIris: { offset: 0, length: 1, type: "image/png" },
    hair: { offset: 0, length: 1, type: "image/png" },
    mouthClosed: { offset: 0, length: 1, type: "image/png" },
  };
  assert.throws(() => parseRig(rawContainer(JSON.stringify({ ...sampleManifest(), assets: oobAssets }))), /Out-of-bounds/);

  const badMime = {
    ...oobAssets,
    base: { offset: 0, length: 1, type: "image/svg+xml" },
  };
  assert.throws(() => parseRig(rawContainer(JSON.stringify({ ...sampleManifest(), assets: badMime }))), /MIME/);
});

test("faceRig closes previously decoded bitmaps when a later asset fails to decode", async (t) => {
  let calls = 0;
  let closed = 0;
  const old = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {
    configurable: true,
    value: async () => {
      calls++;
      if (calls === 2) throw new Error("decode failed");
      return {
        width: 10,
        height: 10,
        close() {
          closed++;
        },
      };
    },
  });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, "createImageBitmap", old);
    else Reflect.deleteProperty(globalThis, "createImageBitmap");
  });

  await assert.rejects(faceRig(packRig(sampleManifest(), sampleAssets())), /decode failed/);
  assert.equal(calls, 2);
  assert.equal(closed, 1);
});

test("eyeMetrics computes blink closure, clamped gaze, happy squint, and surprised widen", () => {
  const closed = eyeMetrics(1, 0, 0, sampleEye);
  assert.equal(closed.open, 0);

  const clamped = eyeMetrics(0, 5, -5, sampleEye);
  assert.equal(clamped.dx, sampleEye.rangeX);
  assert.equal(clamped.dy, -sampleEye.rangeY);

  const happy = eyeMetrics(0, 0, 0, sampleEye, { happy: 1 });
  assert.ok(happy.happyArc > 0.9);
  assert.ok(happy.open < 0.2);

  const surprised = eyeMetrics(0, 0, 0, sampleEye, { surprised: 1 });
  assert.ok(surprised.wide > 0.1);
});

test("mouthMetrics differentiates vowel shapes and emotional smile curvature", () => {
  assert.equal(mouthMetrics(0).open, 0);
  const aa = mouthMetrics({ aa: 0.8 });
  const ih = mouthMetrics({ ih: 0.8 });
  const ou = mouthMetrics({ ou: 0.8 });

  assert.ok(ih.wideFactor > aa.wideFactor);
  assert.ok(aa.wideFactor > ou.wideFactor);
  assert.ok(aa.tallFactor > ih.tallFactor);
  assert.ok(ou.roundFactor > aa.roundFactor);

  assert.ok(mouthMetrics(0, { happy: 1 }).smile > 0.5);
  assert.ok(mouthMetrics(0, { sad: 1 }).smile < -0.5);
});

test("closedMouthControlY curves downward for happy smiles and upward for frowns", () => {
  assert.ok(closedMouthControlY(mouthMetrics(0, { happy: 1 }).smile, 12) > 0);
  assert.ok(closedMouthControlY(mouthMetrics(0, { sad: 1 }).smile, 12) < 0);
  assert.ok(closedMouthControlY(mouthMetrics(0, { angry: 1 }).smile, 12) < 0);
  assert.equal(closedMouthControlY(0, 12), 0);
});
