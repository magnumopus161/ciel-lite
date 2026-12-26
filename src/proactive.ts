// The assistant speaks first after a quiet stretch.

const PROMPT =
  "(Automatic message, the user typed nothing.) The user has been quiet for a while. Start a conversation with one short, natural sentence, " +
  "in character, without repeating what you already said.";
/** It gives up after this many unanswered openings, rather than talk to an empty room. */
const MAX_UNANSWERED = 2;

type Host = {
  /** Free to speak: nothing in progress and nothing being typed. */
  free(): boolean;
  nudge(): Promise<unknown>;
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function initProactive(host: Host) {
  const toggle = $<HTMLInputElement>("proactive");
  const options = $("proactive-options");
  const minutes = $<HTMLSelectElement>("proactive-minutes");
  const state = $("proactive-state");
  let quietSince = Date.now();
  let unanswered = 0;

  function apply() {
    quietSince = Date.now();
    unanswered = 0;
    options.hidden = !toggle.checked;
    state.textContent = toggle.checked ? "On" : "Off";
  }

  minutes.value = localStorage.getItem("proactive-minutes") ?? "5";
  minutes.addEventListener("change", () => {
    localStorage.setItem("proactive-minutes", minutes.value);
    apply();
  });
  toggle.checked = false;
  toggle.addEventListener("change", apply);
  apply();

  setInterval(async () => {
    if (!toggle.checked || unanswered >= MAX_UNANSWERED || !host.free()) return;
    if (Date.now() - quietSince < Number(minutes.value) * 60_000) return;
    quietSince = Date.now();
    unanswered++;
    await host.nudge();
    if (unanswered >= MAX_UNANSWERED) state.textContent = "On · waiting for your answer";
  }, 5000);

  return {
    prompt: PROMPT,
    /** The user did something: the quiet stretch starts over. */
    active() {
      quietSince = Date.now();
      unanswered = 0;
      if (toggle.checked) state.textContent = "On";
    },
  };
}
