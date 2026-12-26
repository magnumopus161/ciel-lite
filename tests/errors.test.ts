import { test } from "node:test";
import assert from "node:assert/strict";
import { shortError } from "../src/errors.ts";

test("an API error is one short line, not the whole response body", () => {
  const quota = 'Could not read aloud: TTS returned 429 Too Many Requests: {\n "error": { "code": 429 } }';
  assert.equal(shortError(quota), "Could not read aloud: TTS returned 429 Too Many Requests (quota used up, try later or change the provider in Settings)");
  assert.equal(shortError('The LLM returned 400 Bad Request: [{"error":1}]'), "The LLM returned 400 Bad Request");
  assert.equal(shortError("Cannot use the microphone: denied"), "Cannot use the microphone: denied");
  assert.ok(shortError("x".repeat(900)).length <= 201);
});
