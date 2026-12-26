// Two opt-in senses: the computer's own audio, and desktop events.
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { disclosure, isSilent, sensePrompt, type Sense } from "./senses-core";
import "./senses.css";

type Message = { role: "user" | "assistant"; content: string };

type Host = {
  avatar: { setTalking(value: boolean): void };
  history: Message[];
  historyLimit: number;
  send: HTMLButtonElement;
  addLine(kind: "assistant" | "error", text: string): unknown;
  idle(): void;
};

/** Least time between two comments, whichever sense they come from. */
const MIN_GAP_MS = 60_000;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function addToggle(id: string, icon: string, label: string, title: string) {
  const item = document.createElement("label");
  item.className = "toggle";
  item.title = title;
  // Fixed strings only; nothing sensed ever goes through innerHTML.
  item.innerHTML = `<input id="${id}" type="checkbox" /><svg class="tick" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.500l4.500 4.500L19 7.500"/></svg><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span>${label}</span>`;
  document.querySelector(".toggles")!.append(item);
  return item.querySelector("input")!;
}

function addText(id: string, parent: Element, role?: string) {
  const item = document.createElement("span");
  item.id = id;
  if (role) item.setAttribute("role", role);
  parent.append(item);
  return item;
}

export function startSenses({ avatar, history, historyLimit, send, addLine, idle }: Host) {
  const hear = addToggle("hear", '<path d="M7 16c0 4 6 5 7 1s4-4 4-9a6 6 0 0 0-12 0M9.500 9a2.500 2.500 0 0 1 5 0c0 2-2.500 2.500-2.500 4.500"/>', "Nghe máy", "Nghe âm thanh máy phát ra để bình luận video, game");
  const events = addToggle("events", '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.500 2h-15zM10 21h4"/>', "Sự kiện", "Để ý ứng dụng đang mở và bài đang phát");
  const box = document.createElement("div");
  box.className = "senses";
  document.querySelector(".states")!.after(box);
  const lines = document.createElement("p");
  box.append(lines);
  lines.append("Nghe máy: ");
  const hearState = addText("hear-state", lines, "status");
  lines.append(" · Sự kiện: ");
  const eventsState = addText("events-state", lines, "status");
  const note = addText("senses-note", box);

  async function disclose() {
    const [stt, llm] = await invoke<[string, string]>("senses_targets");
    note.textContent = disclosure(stt, llm);
    return stt;
  }
  const report = (error: unknown) => void (note.textContent = `Lỗi: ${error}`);
  void disclose().catch(report);
  // Settings are saved as the dialog closes; read them again just after.
  $("settings").addEventListener("close", () => setTimeout(() => void disclose().catch(report), 500));

  // Both are off on every start: listening is always a fresh choice.
  const senses = [
    { toggle: hear, state: hearState, command: "set_hearing", on: "đang nghe" },
    { toggle: events, state: eventsState, command: "set_desktop_events", on: "đang theo dõi" },
  ];
  for (const { toggle, state, command, on } of senses) {
    const apply = () => {
      state.textContent = toggle.checked ? on : "đang tắt";
      void invoke(command, { enabled: toggle.checked });
    };
    toggle.checked = false;
    toggle.addEventListener("change", async () => {
      apply();
      if (!toggle.checked) return;
      try {
        const stt = await disclose();
        if (toggle === hear && !stt.trim()) {
          toggle.checked = false;
          apply();
          state.textContent = "chưa cấu hình STT (Cài đặt, tab Nghe)";
        }
      } catch (error) {
        report(error);
      }
    });
    apply();
  }

  let lastAsked = -MIN_GAP_MS;
  async function comment(sense: Sense, text: string) {
    const { toggle, state, on } = senses[sense === "heard" ? 0 : 1];
    // Never talk over a chat, a message being typed or the microphone.
    const busy =
      send.disabled || $<HTMLInputElement>("message").value || $("talk").getAttribute("aria-pressed") === "true";
    if (!toggle.checked || busy || performance.now() - lastAsked < MIN_GAP_MS) return;
    lastAsked = performance.now();
    send.disabled = true;
    state.textContent = "đang hỏi model…";
    try {
      const reply = await invoke<string>("chat", {
        messages: [...history.slice(-historyLimit), { role: "user", content: sensePrompt(sense, text) }],
        seeScreen: false,
        onToken: new Channel<string>(),
        useTools: false,
        automatic: true,
        onTool: new Channel(),
      });
      if (!toggle.checked) return;
      if (!isSilent(reply)) {
        // Only a marker goes into history: sensed text must not reach a later turn that has tools.
        const marker = sense === "heard" ? "(nghe âm thanh máy)" : "(sự kiện trên máy)";
        history.push({ role: "user", content: marker }, { role: "assistant", content: reply });
        addLine("assistant", reply);
        avatar.setTalking(true);
        setTimeout(() => avatar.setTalking(false), 2000);
      }
      state.textContent = on;
    } catch (error) {
      if (toggle.checked) state.textContent = `lỗi: ${error}`;
    } finally {
      if (!toggle.checked) state.textContent = "đang tắt";
      send.disabled = false;
      idle();
    }
  }

  void listen<string>("heard", (event) => void comment("heard", event.payload));
  void listen<{ kind: "window" | "media"; text: string }>("desktop-event", ({ payload }) => {
    void comment(payload.kind, payload.text);
  });
  void listen<string>("hearing-error", (event) => {
    if (!hear.checked) return;
    hearState.textContent = `lỗi, sẽ thử lại: ${event.payload}`;
    addLine("error", event.payload);
  });
}
