import { test } from "node:test";
import assert from "node:assert/strict";
import { pageText } from "../src/pdftext.ts";

const item = (str: string, x: number, y: number, hasEOL = false) => ({ str, height: 10, transform: [10, 0, 0, 10, x, y], hasEOL });

test("lines keep their order and a wider gap starts a new paragraph", () => {
  const text = pageText([
    item("Chapter 1", 50, 700, true),
    item("The first line of a ", 50, 660),
    item("paragraph", 150, 660, true),
    item("and its second line.", 50, 648, true),
    item("Another paragraph.", 50, 620, true),
  ]);
  assert.equal(text, "Chapter 1\n\nThe first line of a paragraph\nand its second line.\n\nAnother paragraph.");
});

test("a line break is found from the position when the flag is missing", () => {
  assert.equal(pageText([item("one", 50, 700), item("two", 50, 688)]), "one\ntwo");
});

test("a superscript stays on its line and a blank page gives nothing", () => {
  assert.equal(pageText([item("x", 50, 700), item("2", 56, 704)]), "x2");
  assert.equal(pageText([item(" ", 50, 700)]), "");
});
