// The assistant speaks first after a quiet stretch.

const PROMPT =
  "(Tin tự động, người dùng không gõ gì.) Người dùng im lặng đã lâu. Hãy mở lời một câu ngắn, tự nhiên, " +
  "đúng tính cách của bạn, không lặp lại câu đã nói.";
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
    state.textContent = toggle.checked ? "Đang bật" : "Đang tắt";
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
    if (unanswered >= MAX_UNANSWERED) state.textContent = "Đang bật · chờ bạn trả lời";
  }, 5000);

  return {
    prompt: PROMPT,
    /** The user did something: the quiet stretch starts over. */
    active() {
      quietSince = Date.now();
      unanswered = 0;
      if (toggle.checked) state.textContent = "Đang bật";
    },
  };
}
