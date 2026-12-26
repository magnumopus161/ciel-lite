// Poking the character: it answers in a sentence, in character.
import { touchZone, type Rect } from "./zone";

const COOLDOWN_MS = 8000;

type Host = {
  avatar: { bounds(): Rect };
  free(): boolean;
  nudge(prompt: string, label: string): Promise<unknown>;
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function initTouch({ avatar, free, nudge }: Host) {
  const toggle = $<HTMLInputElement>("persona-touch");
  let last = -COOLDOWN_MS;
  // Each reply costs a model call, so it is something to switch on.
  toggle.checked = localStorage.getItem("touch") === "on";
  toggle.addEventListener("change", () => localStorage.setItem("touch", toggle.checked ? "on" : "off"));

  $("stage").addEventListener("click", (event) => {
    if (!toggle.checked || !free() || performance.now() - last < COOLDOWN_MS) return;
    const zone = touchZone(avatar.bounds(), event.clientX, event.clientY);
    if (!zone) return;
    last = performance.now();
    void nudge(
      `(Automatic message, the user typed nothing.) The user just touched your ${zone}. ` +
        "React with one short sentence, in character.",
      `(you touched the ${zone})`,
    );
  });
}
