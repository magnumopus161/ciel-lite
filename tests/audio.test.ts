import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeRecording, encodeWav, mouthLevel, speakableText, takeSentences, voiceName, wavStream } from "../src/audio.ts";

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

/** Feeds `full` in one character at a time, the way tokens arrive. */
function stream(full: string) {
  const spoken: string[] = [];
  let from = 0;
  for (let end = 1; end <= full.length; end++) {
    const step = takeSentences(full.slice(0, end), from, false);
    spoken.push(...step.sentences);
    from = step.next;
  }
  const early = spoken.length;
  spoken.push(...takeSentences(full, from, true).sentences);
  return { spoken, early };
}

test("sentences are spoken as they finish, not when the whole reply does", () => {
  assert.deepEqual(stream("Chào bạn. Khỏe không? Mình ổn"), { spoken: ["Chào bạn.", "Khỏe không?", "Mình ổn"], early: 2 });
  assert.deepEqual(stream("Một dòng\nhai dòng").spoken, ["Một dòng", "hai dòng"]);
  assert.deepEqual(stream("你好。再见！好").spoken, ["你好。", "再见！", "好"]);
});

test("decimals and code blocks are not cut apart", () => {
  assert.deepEqual(stream("Pi là 3.14 nhé. Hết").spoken, ["Pi là 3.14 nhé.", "Hết"]);
  const code = stream("Xem này.\n```\na. b\nc? d\n```\nXong. ");
  assert.deepEqual(code.spoken.map(speakableText).filter(Boolean), ["Xem này.", "Xong."]);
});

test("a WAV arriving in pieces yields every sample once", () => {
  const source = encodeWav(new Float32Array([0, 0.5, -0.5, 0.25]), 48000);
  source.fill(0xff, 40, 44); // streaming servers do not know the data size
  const wav = wavStream();
  const got: number[] = [];
  for (let at = 0; at < source.length; at += 3) {
    const pcm = wav.push(source.subarray(at, at + 3));
    if (pcm) got.push(...pcm.channels[0].map((s) => Math.round(s * 4) / 4));
  }
  assert.deepEqual(got, [0, 0.5, -0.5, 0.25]);
  assert.equal(wav.whole, false);
});

test("anything but PCM WAV is left to be decoded whole", () => {
  const wav = wavStream();
  assert.equal(wav.push(new TextEncoder().encode("ID3 not a wave file")), null);
  assert.equal(wav.whole, true);

  const shortFmt = new Uint8Array(24);
  shortFmt.set(new TextEncoder().encode("RIFF"), 0);
  shortFmt.set(new TextEncoder().encode("WAVE"), 8);
  shortFmt.set(new TextEncoder().encode("fmt "), 12);
  new DataView(shortFmt.buffer).setUint32(16, 4, true);
  const badFmt = wavStream();
  assert.equal(badFmt.push(shortFmt), null);
  assert.equal(badFmt.whole, true);

  const zeroRate = encodeWav(new Float32Array([0, 0.5]), 0);
  const badRate = wavStream();
  assert.equal(badRate.push(zeroRate), null);
  assert.equal(badRate.whole, true);
});

test("a clip's file name becomes an accepted voice name", () => {
  assert.equal(voiceName("Giọng của tôi (1).wav"), "Giọng của tôi 1");
  assert.equal(voiceName("__.wav"), "giong mau");
});

// A WebM recording stopped at once is only a container header, which the decoder rejects.
test("a recording with no audio in it is nothing, not an error", async () => {
  const reject = async () => {
    throw new DOMException("Unable to decode audio data", "EncodingError");
  };
  assert.equal(await decodeRecording(new Blob([new Uint8Array(110)]), reject), null);
  await assert.rejects(decodeRecording(new Blob([new Uint8Array(5000)]), reject), /EncodingError|decode/);
  assert.equal(await decodeRecording(new Blob([]), async () => "audio"), null);
});
