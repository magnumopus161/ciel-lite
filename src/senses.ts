// Two opt-in senses: the computer's own audio, and desktop events.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { disclosure, sensePrompt, type Sense } from "./senses-core";
import "./senses.css";

type Host = {
  /** Free to speak: nothing in progress, being typed or being read out. */
  free(): boolean;
  /** One turn nobody typed; `keep` is asked before the reply is shown. */
  nudge(prompt: string, label: string, seeScreen: boolean, keep: () => boolean): Promise<void>;
  addLine(kind: "error", text: string): unknown;
};

/** Least time between two comments, whichever sense they come from. */
const MIN_GAP_MS = 60_000;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function startSenses({ free, nudge, addLine }: Host) {
  const hear = $<HTMLInputElement>("hear");
  const events = $<HTMLInputElement>("events");
  const hearState = $("hear-state");
  const eventsState = $("events-state");
  const note = $("senses-note");

  async function disclose() {
    const [stt, llm] = await invoke<[string, string]>("senses_targets");
    note.textContent = disclosure(stt, llm);
    return stt;
  }
  const report = (error: unknown) => void (note.textContent = `Error: ${error}`);
  void disclose().catch(report);
  // Settings are saved as the dialog closes; read them again just after.
  $("settings").addEventListener("close", () => setTimeout(() => void disclose().catch(report), 500));

  // Both are off on every start: listening is always a fresh choice.
  const senses = [
    { toggle: hear, state: hearState, command: "set_hearing", on: "Listening" },
    { toggle: events, state: eventsState, command: "set_desktop_events", on: "Watching" },
  ];
  for (const { toggle, state, command, on } of senses) {
    const apply = () => {
      state.textContent = toggle.checked ? on : "Off";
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
          state.textContent = "Speech recognition is not set up (Settings, Listen tab)";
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
    // Never talk over a chat or the microphone.
    const busy = !free() || $("talk").getAttribute("aria-pressed") === "true";
    if (!toggle.checked || busy || performance.now() - lastAsked < MIN_GAP_MS) return;
    lastAsked = performance.now();
    state.textContent = "Asking the model…";
    // Only a marker goes into history: sensed text must not reach a later turn that has tools.
    const marker = sense === "heard" ? "(heard computer audio)" : "(desktop event)";
    try {
      await nudge(sensePrompt(sense, text), marker, false, () => toggle.checked);
      state.textContent = toggle.checked ? on : "Off";
    } catch (error) {
      state.textContent = toggle.checked ? `Error: ${error}` : "Off";
    }
  }

  void listen<string>("heard", (event) => void comment("heard", event.payload));
  void listen<{ kind: "window" | "media"; text: string }>("desktop-event", ({ payload }) => {
    void comment(payload.kind, payload.text);
  });
  void listen<string>("hearing-error", (event) => {
    if (!hear.checked) return;
    hearState.textContent = `Error, will retry: ${event.payload}`;
    addLine("error", event.payload);
  });
}
