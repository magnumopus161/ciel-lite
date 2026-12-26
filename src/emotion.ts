// Which expression and gesture a reply asks for. Pure, so `node --test` can run it.
import { speakableText } from "./audio.ts";
import type { GestureName } from "./gestures.ts";

export type Emotion = "happy" | "sad" | "angry" | "surprised" | "relaxed";
const EMOTIONS: readonly string[] = ["happy", "sad", "angry", "surprised", "relaxed"];
const ACTS: readonly string[] = ["nod", "shake", "wave", "shrug", "tilt", "bow"];
// The start of a tag that has not fully arrived.
const PARTIAL = /^\[(m(o(o(d(:[a-z]*)?)?)?)?|a(c(t(:[a-z]*)?)?)?)?$/;

/**
 * Takes the `[mood:x]` and `[act:y]` tags out of a reply. While the reply is
 * still arriving (`final` false), a tag only half there is held back, so it is
 * never shown or read aloud and the text only ever grows.
 */
export function readTags(reply: string, final: boolean) {
  let emotion: string | null = null;
  let gesture: string | null = null;
  let text = reply.replace(/\[(mood|act):([a-z]*)\][ \t]*/g, (_, kind: string, value: string) => {
    if (kind === "mood" && EMOTIONS.includes(value)) emotion = value;
    if (kind === "act" && ACTS.includes(value)) gesture = value;
    return "";
  });
  const open = text.lastIndexOf("[");
  if (!final && open >= 0 && PARTIAL.test(text.slice(open))) text = text.slice(0, open);
  return { text, emotion: emotion as Emotion | null, gesture: gesture as GestureName | null };
}

// Fallbacks for a model that ignores the tags. \b is ASCII-only, hence the letter lookarounds.
const words = (list: string) => new RegExp(`(?<!\\p{L})(${list})(?!\\p{L})`, "iu");
const FEELINGS: [Emotion, RegExp, RegExp][] = [
  ["angry", words("bực|tức|giận|khó chịu|angry|annoying"), /[😠😡🤬]/u],
  ["sad", words("buồn|tiếc|xin lỗi|chia buồn|sorry|sad|huhu"), /[😢😭😞😔🥺]/u],
  ["surprised", words("ôi|wow|ồ|thật sao|bất ngờ|không ngờ|surprising"), /[😮😲😱🤯]|\?!|!\?/u],
  ["happy", words("vui|haha|hihi|tuyệt|chúc mừng|thích quá|yay|great|awesome|glad"), /[😀😁😄😊😆🥰😍🎉]/u],
  ["relaxed", words("thư giãn|từ từ|yên tâm|không sao|nghỉ ngơi|relax"), /[😌😴🍵]/u],
];

export function guessEmotion(reply: string): Emotion | null {
  const text = reply.replace(/```[\s\S]*?(```|$)/g, " ");
  return FEELINGS.find(([, said, shown]) => said.test(text) || shown.test(text))?.[0] ?? null;
}

const OPENINGS: [GestureName, RegExp][] = [
  ["wave", words("chào|tạm biệt|bye|hello|hi")],
  ["bow", words("cảm ơn|cám ơn|xin lỗi|thank you|thanks|sorry")],
  ["shrug", words("không biết|chả biết|chẳng biết|không chắc|chịu thôi|not sure|no idea")],
  ["nod", /^(vâng|dạ|ừ|đúng|được|ok|yes|sure)(?!\p{L})/iu],
  ["shake", /^(không|chưa|đừng|no)(?!\p{L})/iu],
];

/** From how the reply opens, or a head tilt when it ends by asking. */
export function guessGesture(reply: string): GestureName | null {
  const text = speakableText(reply);
  const first = text.split(/[.!?…]/)[0];
  return OPENINGS.find(([, pattern]) => pattern.test(first))?.[0] ?? (text.endsWith("?") ? "tilt" : null);
}

type Actor = { setEmotion(emotion: Emotion): void; play(gesture: GestureName): void };

/**
 * One per reply: give it the reply so far, get back the text to show. Tags act
 * as they arrive; an untagged reply is judged by its words once it is complete.
 */
export function createReactor(avatar: Actor) {
  let felt: Emotion | null = null;
  let acted: GestureName | null = null;
  return (reply: string, final: boolean) => {
    const read = readTags(reply, final);
    const emotion = read.emotion ?? (final && !felt ? guessEmotion(read.text) : null);
    const gesture = read.gesture ?? (final && !acted ? guessGesture(read.text) : null);
    if (emotion && emotion !== felt) avatar.setEmotion((felt = emotion));
    if (gesture && gesture !== acted) avatar.play((acted = gesture));
    return read.text;
  };
}
