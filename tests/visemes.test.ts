import { test } from "node:test";
import assert from "node:assert/strict";
import { flapShape, VOWELS, vowelShape } from "../src/visemes.ts";

const BIN = 48000 / 1024;

/** A voiced sound as the analyser reports it: harmonics of f0 shaped by two formants, in dB. */
function spectrum(f1: number, f2: number, f0 = 180) {
  const db = new Float32Array(512).fill(-100);
  for (let f = f0; f < 4000; f += f0) {
    const bump = (center: number) => Math.exp(-(((f - center) / 150) ** 2));
    db[Math.round(f / BIN)] = -70 + 50 * Math.max(bump(f1), 0.8 * bump(f2));
  }
  return db;
}

const strongest = (shape: Record<string, number>) => VOWELS.reduce((a, b) => (shape[a] >= shape[b] ? a : b));

test("each vowel's formants open the matching lip shape", () => {
  const formants = { aa: [800, 1300], ih: [300, 2300], ou: [350, 800], ee: [500, 1900], oh: [550, 950] };
  for (const [vowel, [f1, f2]] of Object.entries(formants)) {
    assert.equal(strongest(vowelShape(spectrum(f1, f2), BIN, 1)), vowel);
  }
});

test("loudness scales the mouth and silence closes it", () => {
  const sum = (shape: Record<string, number>) => Object.values(shape).reduce((a, b) => a + b);
  assert.equal(sum(vowelShape(spectrum(800, 1300), BIN, 0)), 0);
  const quiet = sum(vowelShape(spectrum(800, 1300), BIN, 0.3));
  assert.ok(Math.abs(quiet - 0.3) < 1e-6);
});

test("an empty spectrum still gives finite weights", () => {
  for (const value of Object.values(vowelShape(new Float32Array(512).fill(-Infinity), BIN, 1))) {
    assert.ok(Number.isFinite(value));
  }
});

test("without audio the mouth cycles through several vowels", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 90; i++) seen.add(strongest(flapShape(1, i / 30)));
  assert.ok(seen.size >= 3);
});
