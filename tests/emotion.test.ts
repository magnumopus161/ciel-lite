import { test } from "node:test";
import assert from "node:assert/strict";
import { createReactor, guessEmotion, guessGesture, readTags } from "../src/emotion.ts";

test("the mood tag is removed and reported", () => {
  assert.deepEqual(readTags("[mood:happy] Chào bạn!", true), { text: "Chào bạn!", emotion: "happy", gesture: null });
  assert.deepEqual(readTags("Chào [mood:sad]bạn", true), { text: "Chào bạn", emotion: "sad", gesture: null });
});

test("the last tag wins, unknown moods are removed but ignored", () => {
  assert.equal(readTags("[mood:sad] a [mood:angry] b", true).emotion, "angry");
  assert.deepEqual(readTags("[mood:excited] Yay", true), { text: "Yay", emotion: null, gesture: null });
});

test("ordinary brackets are left alone", () => {
  assert.equal(readTags("[im lặng]", true).text, "[im lặng]");
  assert.equal(readTags("xem [1] và [mo", true).text, "xem [1] và [mo");
});

test("a half-arrived tag never shows, and text only ever grows while streaming", () => {
  const full = "[mood:happy] Được. [mood:sad] Tiếc quá [1].";
  let shown = "";
  for (let end = 1; end <= full.length; end++) {
    const { text } = readTags(full.slice(0, end), false);
    assert.ok(!text.includes("[m"), text);
    assert.ok(text.startsWith(shown), `${JSON.stringify(shown)} then ${JSON.stringify(text)}`);
    shown = text;
  }
  assert.equal(shown, "Được. Tiếc quá [1].");
});

test("without a tag the mood is guessed from the words", () => {
  assert.equal(guessEmotion("Haha, vui quá đi 😄"), "happy");
  assert.equal(guessEmotion("Tiếc thật, mình buồn cho bạn."), "sad");
  assert.equal(guessEmotion("Ôi, thật sao?!"), "surprised");
  assert.equal(guessEmotion("Bực mình ghê 😠"), "angry");
  assert.equal(guessEmotion("Cứ từ từ, thư giãn nhé."), "relaxed");
  assert.equal(guessEmotion("Tệp nằm trong thư mục src."), null);
});

test("code blocks do not decide the mood", () => {
  assert.equal(guessEmotion("Đây:\n```\nprint('haha buồn')\n```"), null);
});

test("the gesture tag is read the same way", () => {
  assert.deepEqual(readTags("[mood:happy] [act:wave] Chào!", true), { text: "Chào!", emotion: "happy", gesture: "wave" });
  assert.equal(readTags("[act:moonwalk] ok", true).gesture, null);
  assert.equal(readTags("Được [act:no", false).text, "Được ");
});

test("without a tag the gesture is guessed from how the reply starts", () => {
  assert.equal(guessGesture("Chào bạn!"), "wave");
  assert.equal(guessGesture("Mình không biết nữa."), "shrug");
  assert.equal(guessGesture("Đúng rồi đó."), "nod");
  assert.equal(guessGesture("Không, chưa phải."), "shake");
  assert.equal(guessGesture("Cảm ơn bạn nhiều."), "bow");
  assert.equal(guessGesture("Bạn muốn xem gì?"), "tilt");
  assert.equal(guessGesture("Tệp nằm trong thư mục src."), null);
});

test("the reactor strips the reply and drives the avatar once, preferring the tags", () => {
  const calls: string[] = [];
  const react = createReactor({
    setEmotion: (e: string) => calls.push(`mood ${e}`),
    play: (g: string) => calls.push(`act ${g}`),
  });
  assert.equal(react("[mood:sad] [act:no", false), "");
  assert.equal(react("[mood:sad] [act:nod] Chào", false), "Chào");
  assert.equal(react("[mood:sad] [act:nod] Chào, vui quá", true), "Chào, vui quá");
  assert.deepEqual(calls, ["mood sad", "act nod"]);
});

test("the reactor guesses from the words only once an untagged reply is complete", () => {
  const calls: string[] = [];
  const react = createReactor({
    setEmotion: (e: string) => calls.push(`mood ${e}`),
    play: (g: string) => calls.push(`act ${g}`),
  });
  react("Chào bạn, vui", false);
  assert.deepEqual(calls, []);
  react("Chào bạn, vui quá!", true);
  assert.deepEqual(calls, ["mood happy", "act wave"]);
});
