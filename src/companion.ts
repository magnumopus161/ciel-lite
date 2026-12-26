// Click-through regions, window perching and proactive observation.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Emotion } from "./emotion";
import type { GestureName } from "./gestures";

type Rect = { x: number; y: number; width: number; height: number };

type Host = {
  avatar: {
    bounds(): Rect;
    anchor(): [number, number];
    lookAt(x: number, y: number): void;
    setSitting(value: boolean): void;
    setTalking(value: boolean): void;
    setEmotion(emotion: Emotion): void;
    play(gesture: GestureName): void;
  };
  /** Free to speak: nothing in progress and nothing being typed. */
  free(): boolean;
  /** One turn nobody typed; `keep` is asked before the reply is shown. */
  nudge(prompt: string, label: string, seeScreen: boolean, keep: () => boolean): Promise<void>;
};

const PROMPT =
  "(Tin tự động, người dùng không gõ gì.) Màn hình vừa đổi. Nếu có điều đáng nói thì nói một câu ngắn. " +
  "Nếu không, trả lời đúng [im lặng].";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// Rust needs to know which parts of the window should take the mouse.
function reportLayout(avatar: Host["avatar"]) {
  let sent = "";
  setInterval(() => {
    const regions: Rect[] = document.querySelector("dialog[open]")
      ? [{ x: 0, y: 0, width: innerWidth, height: innerHeight }]
      : [
          ...[document.querySelector("header")!, $("log"), $("tool-card"), $("chat")].map((element) => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return { x, y, width, height };
          }),
          avatar.bounds(),
        ];
    const layout = { regions, anchor: avatar.anchor() };
    const next = JSON.stringify(layout);
    if (next === sent) return;
    sent = next;
    void invoke("set_layout", layout);
  }, 200);
}

function setUpPerch(avatar: Host["avatar"]) {
  const toggle = $<HTMLInputElement>("perch");
  const state = $("perch-state");
  const idle = "Thả gần mép cửa sổ";
  const apply = () => {
    state.textContent = toggle.checked ? idle : "Đang tắt";
    void invoke("set_perch", { enabled: toggle.checked });
  };
  toggle.checked = localStorage.getItem("perch") !== "off";
  toggle.addEventListener("change", () => {
    localStorage.setItem("perch", toggle.checked ? "on" : "off");
    apply();
  });
  void listen<boolean>("perch", (event) => {
    if (toggle.checked) state.textContent = event.payload ? "Đang bám" : idle;
    avatar.setSitting(event.payload);
  });
  apply();
}

// Off on every start: watching the screen is always a fresh choice.
function setUpObserve({ free, nudge }: Host) {
  const toggle = $<HTMLInputElement>("observe");
  const state = $("observe-state");
  const apply = () => {
    state.textContent = toggle.checked ? "Đang theo dõi" : "Đang tắt";
    void invoke("set_observe", { enabled: toggle.checked });
  };
  toggle.checked = false;
  toggle.addEventListener("change", apply);
  apply();

  void listen<string>("observe-error", (event) => {
    if (toggle.checked) state.textContent = `Lỗi: ${event.payload}`;
  });
  void listen("screen-changed", async () => {
    // Never talk over a chat in progress or a message being typed.
    if (!toggle.checked || !free()) return;
    state.textContent = "Đang hỏi model…";
    const time = new Date().toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
    try {
      await nudge(PROMPT, "(quan sát màn hình)", true, () => toggle.checked);
      if (toggle.checked) state.textContent = `Đang theo dõi · hỏi model lúc ${time}`;
    } catch (error) {
      if (toggle.checked) state.textContent = `Lỗi: ${error}`;
    }
  });
}

export function startCompanion(host: Host) {
  reportLayout(host.avatar);
  setUpPerch(host.avatar);
  // Eyes follow the mouse even outside the window.
  void listen<[number, number]>("cursor", (event) => host.avatar.lookAt(...event.payload));
  setUpObserve(host);
}
