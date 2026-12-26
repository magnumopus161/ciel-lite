import { test } from "node:test";
import assert from "node:assert/strict";
import { zipSync, strToU8 } from "fflate";
import { unpack, parameters } from "../src/cubism.ts";

function archive(texture = "./textures/a.png") {
  return zipSync({
    "a/model.model3.json": strToU8(JSON.stringify({
      FileReferences: { Moc: "a.moc3", Textures: [texture] },
    })),
    "a/a.moc3": strToU8("MOC3"),
    "a/textures/a.png": new Uint8Array([1]),
  }).slice().buffer;
}

test("resolve model assets relative to the manifest and reject nonlocal or missing textures", () => {
  assert.equal(unpack(archive()).textures[0][0], 1);
  for (const path of ["../a.png", "https://example.org/a.png", "missing.png"])
    assert.throws(() => unpack(archive(path)));
  assert.throws(() => unpack(zipSync({}).slice().buffer), /one .model3/);
});

test("blink closes both eyes, screen down maps to negative Y and audio drives the mouth", () => {
  const p = parameters(1, 0.7, 0.4, 0.6);
  assert.equal(p.ParamEyeLOpen, 0);
  assert.equal(p.ParamEyeROpen, 0);
  assert.equal(p.ParamEyeBallX, 1);
  assert.equal(p.ParamEyeBallY, -1);
  assert.equal(p.ParamMouthOpenY, 0.6);
  assert.equal(parameters(0, 0, 0, 0).ParamMouthOpenY, 0);
});
